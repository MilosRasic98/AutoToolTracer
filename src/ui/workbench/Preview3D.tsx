/**
 * Live 3D preview of the bin: the meshes come from the Manifold worker (the same kernel that
 * writes the 3MF / STL), drawn with creased normals and edge lines for a crisp CAD look.
 * Rendering is on demand (no animation loop).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { BASE_PROFILE_HEIGHT_MM, BIN_CLEARANCE_MM, BIN_CORNER_RADIUS_MM, GRID_PITCH_MM } from '@/core/constants';
import { applyAffine, invertAffine, placementToAffine } from '@/core/geometry2d';
import type { BinPiece, BinPlan, MeshData, ToolItem } from '@/core/types';
import { getToolCutout, toolImageSource } from '@/state/imageCache';
import { usePreview } from '@/state/previewMeshes';
import { useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';
import { useElementSize, useLatest } from '../hooks';

const FOAM = new THREE.Color('#2b2c30');
const UNDERLAY = new THREE.Color('#f26a1b');
const PLAIN = new THREE.Color('#c9c5bd');
/** regular bins are plain plastic, not two-tone foam */
const BIN_PLASTIC = new THREE.Color('#7b8794');
const EXPLODE_MM = 14;

/** Signed distance to a rounded rectangle centred at (cx, cy); negative inside. */
function roundedRectSdf(x: number, y: number, cx: number, cy: number, w: number, h: number, r: number): number {
  const qx = Math.abs(x - cx) - (w / 2 - r);
  const qy = Math.abs(y - cy) - (h / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/**
 * Geometry for one piece. In the "foam" look every surface that belongs to a pocket (strictly
 * inside the body outline, above the feet, below the top face) is tinted like the orange
 * under-layer of two-tone tool foam.
 */
function buildPieceGeometry(mesh: MeshData, piece: BinPiece, plan: BinPlan, foamLook: boolean): THREE.BufferGeometry {
  const base = new THREE.BufferGeometry();
  base.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
  base.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
  const geo = toCreasedNormals(base, Math.PI / 5.5);
  base.dispose();
  const pos = geo.getAttribute('position') as THREE.BufferAttribute;
  const colors = new Float32Array(pos.count * 3);
  const w = piece.cell.nx * GRID_PITCH_MM - 2 * BIN_CLEARANCE_MM;
  const h = piece.cell.ny * GRID_PITCH_MM - 2 * BIN_CLEARANCE_MM;
  const cx = (piece.cell.nx * GRID_PITCH_MM) / 2;
  const cy = (piece.cell.ny * GRID_PITCH_MM) / 2;
  const top = plan.heightMm;
  const regularBin = piece.kind === 'bin';
  const body = !foamLook ? PLAIN : regularBin ? BIN_PLASTIC : FOAM;
  for (let i = 0; i < pos.count; i += 3) {
    // the inside of a regular bin is the bin, not a pocket for a tool
    let pocket = foamLook && !regularBin;
    if (pocket) {
      let zSum = 0;
      for (let k = 0; k < 3; k++) {
        const x = pos.getX(i + k);
        const y = pos.getY(i + k);
        const z = pos.getZ(i + k);
        zSum += z;
        if (z > top + 1e-3 || roundedRectSdf(x, y, cx, cy, w, h, BIN_CORNER_RADIUS_MM) > -0.2) {
          pocket = false;
          break;
        }
      }
      const zc = zSum / 3;
      if (pocket && (zc >= top - 1e-3 || zc <= BASE_PROFILE_HEIGHT_MM + 1e-3)) pocket = false;
    }
    const c = pocket ? UNDERLAY : body;
    for (let k = 0; k < 3; k++) {
      colors[(i + k) * 3] = c.r;
      colors[(i + k) * 3 + 1] = c.g;
      colors[(i + k) * 3 + 2] = c.b;
    }
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geo;
}

interface SlabEntry {
  /** identity of what the slab's geometry and texture were built from */
  key: string;
  mesh: THREE.Mesh;
}

interface SceneState {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  bin: THREE.Group;
  slabs: THREE.Group;
  /** one cached slab per tool id: only its matrix changes while the tool is dragged */
  slabCache: Map<string, SlabEntry>;
  /** latest build request per tool id; an async build that is no longer the latest is discarded */
  slabPending: Map<string, number>;
  bodyMat: THREE.MeshStandardMaterial;
  edgeMat: THREE.LineBasicMaterial;
  render: () => void;
  /** the user has orbited / zoomed since the last automatic fit */
  userMoved: boolean;
  /** size signature of the bin the view was last fitted to */
  fitKey: string;
  disposed: boolean;
}

function disposeObject(obj: THREE.Object3D): void {
  obj.traverse((o) => {
    const m = o as THREE.Mesh;
    m.geometry?.dispose();
    const mats = Array.isArray(m.material) ? m.material : m.material ? [m.material] : [];
    for (const mat of mats) {
      if (!(mat as THREE.Material).userData.owned) continue; // shared materials outlive the object
      const tex = (mat as THREE.MeshStandardMaterial).map;
      if (tex) tex.dispose();
      (mat as THREE.Material).dispose();
    }
  });
}

function disposeGroup(group: THREE.Group): void {
  for (const child of [...group.children]) {
    group.remove(child);
    disposeObject(child);
  }
}

function cssColor(name: string, fallback: string): THREE.Color {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  try {
    return new THREE.Color(v || fallback);
  } catch {
    return new THREE.Color(fallback);
  }
}

const SLAB_SIDE = new THREE.MeshStandardMaterial({ color: 0x4a4d52, roughness: 0.7, side: THREE.DoubleSide });
const SLAB_PLAIN = new THREE.MeshStandardMaterial({ color: 0x9aa1a9, roughness: 0.45, metalness: 0.35, side: THREE.DoubleSide });

const identities = new WeakMap<object, number>();
let identitySeq = 1;
function identity(o: object): number {
  let id = identities.get(o);
  if (!id) {
    id = identitySeq++;
    identities.set(o, id);
  }
  return id;
}

/** What a slab's geometry and texture depend on. Placement and pocket depth are NOT part of it. */
function slabKey(tool: ToolItem): string {
  return `${toolImageSource(tool)}|${identity(tool.outline)}|${identity(tool.holes)}|${tool.pxToLocal.join(',')}`;
}

/**
 * A unit-thickness slab shaped like the tool's raw outline (tool-local mm, z from 0 to 1),
 * textured with its photo cut-out. Position, rotation and thickness come from the mesh matrix.
 */
async function buildSlab(tool: ToolItem): Promise<THREE.Mesh | null> {
  if (tool.outline.length < 3) return null;
  const cutout = await getToolCutout(tool);
  const shape = new THREE.Shape(tool.outline.map((p) => new THREE.Vector2(p.x, p.y)));
  for (const h of tool.holes) {
    if (h.length >= 3) shape.holes.push(new THREE.Path(h.map((p) => new THREE.Vector2(p.x, p.y))));
  }
  let topMat: THREE.Material = SLAB_PLAIN;
  let uvGenerator: THREE.ExtrudeGeometryOptions['UVGenerator'] | undefined;
  if (cutout) {
    const tex = new THREE.CanvasTexture(cutout.canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    const mat = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.6, metalness: 0.05, side: THREE.DoubleSide });
    mat.userData.owned = true;
    topMat = mat;
    const localToPx = invertAffine(tool.pxToLocal);
    const { x: rx, y: ry, w: rw, h: rh } = cutout.pxRect;
    const uv = (x: number, y: number) => {
      const p = applyAffine(localToPx, { x, y });
      return new THREE.Vector2((p.x - rx) / rw, 1 - (p.y - ry) / rh);
    };
    uvGenerator = {
      generateTopUV: (_g, v, a, b, c) => [
        uv(v[a * 3]!, v[a * 3 + 1]!),
        uv(v[b * 3]!, v[b * 3 + 1]!),
        uv(v[c * 3]!, v[c * 3 + 1]!),
      ],
      generateSideWallUV: () => [new THREE.Vector2(0, 0), new THREE.Vector2(0, 0), new THREE.Vector2(0, 0), new THREE.Vector2(0, 0)],
    };
  }
  let geo: THREE.ExtrudeGeometry;
  try {
    geo = new THREE.ExtrudeGeometry(shape, { depth: 1, bevelEnabled: false, curveSegments: 1, UVGenerator: uvGenerator });
  } catch {
    if (topMat !== SLAB_PLAIN) {
      (topMat as THREE.MeshStandardMaterial).map?.dispose();
      topMat.dispose();
    }
    return null;
  }
  const mesh = new THREE.Mesh(geo, [topMat, SLAB_SIDE]);
  mesh.matrixAutoUpdate = false;
  return mesh;
}

/** Put a slab where its tool lies: in its pocket, from the pocket floor up to just below the top. */
function placeSlab(mesh: THREE.Mesh, tool: ToolItem, topZ: number): void {
  if (!tool.placement) return;
  const m = placementToAffine(tool.placement);
  const thickness = Math.max(0.6, tool.pocketDepthMm - 0.5);
  mesh.matrix.set(m[0], m[2], 0, m[4], m[1], m[3], 0, m[5], 0, 0, thickness, topZ - tool.pocketDepthMm + 0.02, 0, 0, 0, 1);
  mesh.matrixWorldNeedsUpdate = true;
}

export function Preview3D() {
  const hostRef = useRef<HTMLDivElement>(null);
  const state = useRef<SceneState | null>(null);
  const size = useElementSize(hostRef);
  const tools = useProjectStore((s) => s.project.tools);
  const toolsRef = useLatest(tools);
  const showTools = useUi((s) => s.showToolsIn3d);
  const foamLook = useUi((s) => s.foamLook);
  const explode = useUi((s) => s.explode);
  const fitNonce = useUi((s) => s.fitNonce);
  const camPreset = useUi((s) => s.camPreset);
  const previewPlan = usePreview((s) => s.plan);
  const previewMeshes = usePreview((s) => s.meshes);
  const busy = usePreview((s) => s.busy);
  const error = usePreview((s) => s.error);
  const meshes = useMemo(
    () => (previewPlan ? { plan: previewPlan, meshes: previewMeshes } : null),
    [previewPlan, previewMeshes],
  );
  const [webglError, setWebglError] = useState<string | null>(null);

  // ---- scene set-up (once per mount) ----
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // The canvas belongs to this mount: its WebGL context is released on unmount, and a remount
    // (switching view modes, React StrictMode) gets a fresh one instead of a lost context.
    const canvas = document.createElement('canvas');
    host.prepend(canvas);
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
    } catch (e) {
      canvas.remove();
      setWebglError(e instanceof Error ? e.message : 'WebGL is not available.');
      return;
    }
    setWebglError(null);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    const scene = new THREE.Scene();
    scene.background = cssColor('--stage', '#d9d6cf');
    const camera = new THREE.PerspectiveCamera(32, 1, 1, 5000);
    camera.up.set(0, 0, 1);
    camera.position.set(-120, -220, 200);
    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = false;
    controls.zoomSpeed = 1.1;
    controls.rotateSpeed = 0.9;
    controls.maxPolarAngle = Math.PI * 0.95;

    scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f99, 1.15));
    const key = new THREE.DirectionalLight(0xffffff, 1.9);
    const fill = new THREE.DirectionalLight(0xffffff, 0.55);
    // Lights ride with the camera so shading stays readable from every side.
    camera.add(key);
    camera.add(fill);
    key.position.set(-0.6, 0.9, 0.6);
    fill.position.set(0.9, -0.2, 0.5);
    scene.add(camera);

    const bin = new THREE.Group();
    const slabs = new THREE.Group();
    scene.add(bin, slabs);
    const bodyMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0.02 });
    const edgeMat = new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.38 });

    let queued = false;
    const s: SceneState = {
      renderer,
      scene,
      camera,
      controls,
      bin,
      slabs,
      slabCache: new Map(),
      slabPending: new Map(),
      bodyMat,
      edgeMat,
      render: () => {
        if (queued || s.disposed) return;
        queued = true;
        requestAnimationFrame(() => {
          queued = false;
          if (!s.disposed) renderer.render(scene, camera);
        });
      },
      userMoved: false,
      fitKey: '',
      disposed: false,
    };
    controls.addEventListener('change', s.render);
    controls.addEventListener('start', () => {
      s.userMoved = true;
    });
    state.current = s;
    if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).__gtt3d = s;

    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onScheme = () => {
      scene.background = cssColor('--stage', '#d9d6cf');
      s.render();
    };
    mq.addEventListener('change', onScheme);
    s.render();

    return () => {
      s.disposed = true; // pending slab builds see this and dispose what they made
      mq.removeEventListener('change', onScheme);
      controls.dispose();
      disposeGroup(bin);
      disposeGroup(slabs);
      s.slabCache.clear();
      s.slabPending.clear();
      bodyMat.dispose();
      edgeMat.dispose();
      renderer.dispose();
      renderer.forceContextLoss(); // browsers allow only a handful of live WebGL contexts
      canvas.remove();
      if (state.current === s) state.current = null;
    };
  }, []);

  const fitView = (preset?: 'iso' | 'top') => {
    const s = state.current;
    if (!s) return;
    s.bin.updateMatrixWorld(true); // freshly added pieces have not been through a render yet
    const box = new THREE.Box3().setFromObject(s.bin);
    if (box.isEmpty()) return;
    const centre = box.getCenter(new THREE.Vector3());
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const fov = (s.camera.fov * Math.PI) / 180;
    const fitH = sphere.radius / Math.sin(fov / 2);
    const fitW = sphere.radius / Math.sin(Math.atan(Math.tan(fov / 2) * s.camera.aspect));
    const dist = Math.max(fitH, fitW);
    let dir: THREE.Vector3;
    if (preset === 'top') dir = new THREE.Vector3(0, -0.0001, 1);
    else if (preset === 'iso') dir = new THREE.Vector3(-0.42, -0.86, 0.78);
    else dir = s.camera.position.clone().sub(s.controls.target);
    dir.normalize();
    s.controls.target.copy(centre);
    s.camera.position.copy(centre).addScaledVector(dir, dist);
    s.camera.near = Math.max(0.5, dist / 200);
    s.camera.far = dist * 20;
    s.camera.updateProjectionMatrix();
    s.controls.update();
    s.render();
  };

  // ---- resize ----
  useEffect(() => {
    const s = state.current;
    if (!s || size.w < 2 || size.h < 2) return;
    s.renderer.setSize(size.w, size.h, false);
    s.camera.aspect = size.w / size.h;
    s.camera.updateProjectionMatrix();
    if (!s.userMoved && s.fitKey !== '') fitView();
    else s.render();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size.w, size.h]);

  // ---- rebuild the bin meshes ----
  const sized = size.w > 2 && size.h > 2;
  useEffect(() => {
    const s = state.current;
    if (!s) return;
    disposeGroup(s.bin);
    if (meshes) {
      const { plan } = meshes;
      const centre = new THREE.Vector2(0, 0);
      for (const p of plan.pieces) {
        centre.x += p.originMm.x + (p.cell.nx * GRID_PITCH_MM) / 2;
        centre.y += p.originMm.y + (p.cell.ny * GRID_PITCH_MM) / 2;
      }
      centre.multiplyScalar(1 / plan.pieces.length);
      plan.pieces.forEach((piece, i) => {
        const data = meshes.meshes[i];
        if (!data || data.positions.length === 0) return;
        const geo = buildPieceGeometry(data, piece, plan, foamLook);
        const mesh = new THREE.Mesh(geo, s.bodyMat);
        const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo, 32), s.edgeMat);
        const g = new THREE.Group();
        g.add(mesh, edges);
        let ox = piece.originMm.x;
        let oy = piece.originMm.y;
        if (explode && plan.pieces.length > 1) {
          const dx = piece.originMm.x + (piece.cell.nx * GRID_PITCH_MM) / 2 - centre.x;
          const dy = piece.originMm.y + (piece.cell.ny * GRID_PITCH_MM) / 2 - centre.y;
          const len = Math.hypot(dx, dy) || 1;
          ox += (dx / len) * EXPLODE_MM;
          oy += (dy / len) * EXPLODE_MM;
        }
        g.position.set(ox, oy, 0);
        g.userData.pieceId = piece.id;
        s.bin.add(g);
      });
      s.edgeMat.color.set(foamLook ? 0x000000 : 0x3a3833);
      s.edgeMat.opacity = foamLook ? 0.55 : 0.4;
    }
    // Keep the bin framed while its size changes, until the user takes over the camera.
    if (meshes && sized) {
      const key = `${meshes.plan.pieces.map((p) => `${p.cell.i0},${p.cell.j0},${p.cell.nx},${p.cell.ny}`).join('|')}|${meshes.plan.heightMm}|${explode}`;
      if (s.fitKey === '') {
        s.fitKey = key;
        fitView('iso');
      } else if (key !== s.fitKey) {
        s.fitKey = key;
        if (!s.userMoved) fitView();
      }
    }
    s.render();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meshes, foamLook, explode, sized]);

  // ---- tool slabs: each tool's photo cut-out lying in its pocket ----
  // A slab (geometry + texture upload) is built once per tool and cached; moving, rotating or
  // changing the depth of a tool only rewrites that slab's matrix.
  const planHeight = meshes?.plan.heightMm ?? null;
  const pieceCount = meshes?.plan.pieces.length ?? 0;
  useEffect(() => {
    const s = state.current;
    if (!s) return;
    const wanted = new Map<string, ToolItem>();
    if (showTools && planHeight !== null && !(explode && pieceCount > 1)) {
      for (const tool of tools) if (tool.placement) wanted.set(tool.id, tool);
    }
    for (const [id, entry] of s.slabCache) {
      if (wanted.has(id)) continue;
      s.slabs.remove(entry.mesh);
      disposeObject(entry.mesh);
      s.slabCache.delete(id);
    }
    for (const id of [...s.slabPending.keys()]) if (!wanted.has(id)) s.slabPending.delete(id);
    for (const [id, tool] of wanted) {
      const key = slabKey(tool);
      const entry = s.slabCache.get(id);
      if (entry && entry.key === key) {
        placeSlab(entry.mesh, tool, planHeight as number);
        continue;
      }
      if (entry) placeSlab(entry.mesh, tool, planHeight as number); // keep showing the old one meanwhile
      const seq = (s.slabPending.get(id) ?? 0) + 1;
      s.slabPending.set(id, seq);
      void buildSlab(tool).then((mesh) => {
        const current = state.current;
        const latest = toolsRef.current.find((t) => t.id === id);
        // Discard the result if this scene is gone, a newer build was started, or the tool has
        // changed shape / left the bin in the meantime.
        if (current !== s || s.disposed || s.slabPending.get(id) !== seq || !latest?.placement || slabKey(latest) !== key) {
          if (mesh) disposeObject(mesh);
          return;
        }
        s.slabPending.delete(id);
        const old = s.slabCache.get(id);
        if (old) {
          s.slabs.remove(old.mesh);
          disposeObject(old.mesh);
          s.slabCache.delete(id);
        }
        if (mesh) {
          placeSlab(mesh, latest, planHeight as number);
          s.slabs.add(mesh);
          s.slabCache.set(id, { key, mesh });
        }
        s.render();
      });
    }
    s.render();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tools, showTools, explode, planHeight, pieceCount]);

  useEffect(() => {
    if (state.current) state.current.userMoved = false;
    fitView();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitNonce]);

  useEffect(() => {
    if (camPreset.nonce === 0) return;
    if (state.current) state.current.userMoved = false;
    fitView(camPreset.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camPreset]);

  return (
    <div className="canvas-host" ref={hostRef}>
      {webglError && (
        <div className="stage-empty">
          <div className="welcome">
            <h2>3D preview unavailable</h2>
            <p>This browser could not start WebGL ({webglError}). The 2D view and the exports still work.</p>
          </div>
        </div>
      )}
      {!webglError && !meshes && !error && (
        <div className="stage-chip top">
          <span className="spinner" /> Building the 3D preview…
        </div>
      )}
      {!webglError && error && (
        <div className="stage-chip top interactive" style={{ color: 'var(--danger)', maxWidth: 'calc(100% - 16px)' }}>
          {meshes ? 'The preview could not be updated' : 'There is nothing to preview'}: {error}
        </div>
      )}
      {busy && meshes && !error && (
        <div className="stage-chip top right">
          <span className="spinner" />
        </div>
      )}
      {meshes && (
        <div className="stage-chip">
          {meshes.plan.pieces.length > 1 ? `${meshes.plan.pieces.length} pieces · ` : ''}
          {meshes.plan.heightMm} mm tall · drag to orbit, right-drag to pan, wheel to zoom
        </div>
      )}
    </div>
  );
}
