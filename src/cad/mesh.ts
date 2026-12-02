/**
 * CAD / mesh backend: executes a piece's `PlanOp`s with manifold-3d (`loadManifold()` from
 * '@/core/wasm/loadManifold') and returns a triangle mesh for the 3D preview and STL / 3MF export.
 * Profiles are discretised with `profileToPoly` from '@/core/geometry2d'.
 *
 * Execution: consecutive ops of the same mode are batched (one n-ary union per run), each run of
 * adds is unioned into the result and each run of cuts is subtracted as one union. With the plans
 * from `buildBinPlan` (all adds, then all cuts) that is exactly two batch booleans.
 * - prism: `CrossSection(profileToPoly(profile, tol), 'Positive')` extruded from z0 to z1
 *   (convex analytic profiles: hull of the ring at z0 and at z1). With `shearMm` the extrusion is
 *   sheared by the affine map (x, y, z) -> (x + sx t, y + sy t, z), t = (z - z0) / (z1 - z0): an
 *   exact oblique prism (only the two cap rings carry vertices, so the map is applied exactly),
 *   still a closed 2-manifold of volume area x height (a shear has determinant 1).
 * - loft:  convex hull of the bottom ring at z0 and the top ring at z1
 * Every WASM object (including intermediates) is deleted before returning.
 */
import { DEFAULT_CURVE_TOL_MM, profileToPoly, rdpSimplifyClosed, roundedRectRing } from '@/core/geometry2d';
import type { BinPiece, MeshData, PlanOp, Ring, RoundedRectProfile } from '@/core/types';
import { loadManifold, polyToManifold, type ManifoldToplevel } from '@/core/wasm/loadManifold';

type Manifold = InstanceType<ManifoldToplevel['Manifold']>;

export interface MeshOptions {
  /** chord tolerance for curved profiles, mm (default 0.02) */
  tolMm?: number;
  /**
   * Preview only: if > 0, polygon profiles are Douglas-Peucker simplified with this tolerance
   * before extrusion (much faster booleans for dense traced outlines). Default 0 = exact. Leave it
   * at 0 for export so the mesh matches the STEP kernel.
   */
  polygonTolMm?: number;
}

function rrRing3(p: RoundedRectProfile, z: number, tol: number): [number, number, number][] {
  return roundedRectRing(p.cx, p.cy, p.w, p.h, p.r, p.rotationDeg, tol).map((q) => [q.x, q.y, z]);
}

function opToManifold(
  wasm: ManifoldToplevel,
  op: PlanOp,
  tol: number,
  polyTol: number,
  garbage: { delete(): void }[],
): Manifold | null {
  const { Manifold, CrossSection } = wasm;
  if (!(op.z1 - op.z0 > 1e-9)) return null;
  if (op.type === 'loft') {
    const pts = [...rrRing3(op.bottom, op.z0, tol), ...rrRing3(op.top, op.z1, tol)];
    return Manifold.hull(pts);
  }
  if (op.profile.kind !== 'polygon') {
    // Convex analytic profile: build the prism as the hull of the two rings, exactly like a loft.
    // That keeps the ring vertices bit-identical to an adjacent loft's ring (CrossSection would
    // snap them to Clipper2's integer grid, leaving slivers where a prism meets a loft).
    // A sheared prism of a convex profile is the hull of the ring and its translate.
    const ring = profileToPoly(op.profile, tol).outer;
    const sx = op.shearMm?.x ?? 0;
    const sy = op.shearMm?.y ?? 0;
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) return null;
    const pts: [number, number, number][] = [];
    for (const q of ring) pts.push([q.x, q.y, op.z0]);
    for (const q of ring) pts.push([q.x + sx, q.y + sy, op.z1]);
    return Manifold.hull(pts);
  }
  let poly = profileToPoly(op.profile, tol);
  if (polyTol > 0) poly = { outer: rdpSimplifyClosed(poly.outer, polyTol), holes: poly.holes.map((h) => rdpSimplifyClosed(h, polyTol)) };
  const finite = (r: Ring) => r.every((q) => Number.isFinite(q.x) && Number.isFinite(q.y));
  if (poly.outer.length < 3 || !finite(poly.outer)) return null;
  poly = { outer: poly.outer, holes: poly.holes.filter((h) => h.length >= 3 && finite(h)) };
  const cs = new CrossSection(polyToManifold(poly), 'Positive');
  garbage.push(cs);
  // Degenerate (zero-area) outline: Clipper2 returns an empty section whose extrusion would be
  // InvalidConstruction and poison the whole boolean. Treat it as "nothing".
  if (cs.isEmpty() || !(cs.area() > 1e-9)) return null;
  const h = op.z1 - op.z0;
  const ex = cs.extrude(h);
  const sx = op.shearMm?.x ?? 0;
  const sy = op.shearMm?.y ?? 0;
  if (!Number.isFinite(sx) || !Number.isFinite(sy)) return null;
  if (sx !== 0 || sy !== 0) {
    garbage.push(ex);
    // column-major 4x4: x' = x + (sx / h) z, y' = y + (sy / h) z, z' = z + z0
    return ex.transform([1, 0, 0, 0, 0, 1, 0, 0, sx / h, sy / h, 1, 0, 0, 0, op.z0, 1]);
  }
  if (op.z0 === 0) return ex;
  garbage.push(ex);
  return ex.translate([0, 0, op.z0]);
}

/**
 * Execute the ops of a piece and return the resulting Manifold. The caller owns (and must delete)
 * the returned object; everything else is deleted here.
 */
export function pieceToManifold(wasm: ManifoldToplevel, piece: BinPiece, opts?: MeshOptions): Manifold {
  const tol = opts?.tolMm ?? DEFAULT_CURVE_TOL_MM;
  const polyTol = opts?.polygonTolMm ?? 0;
  const garbage: { delete(): void }[] = [];
  let result: Manifold | null = null;
  try {
    let i = 0;
    const ops = piece.ops;
    while (i < ops.length) {
      const mode = ops[i]!.mode;
      const run: Manifold[] = [];
      while (i < ops.length && ops[i]!.mode === mode) {
        const m = opToManifold(wasm, ops[i]!, tol, polyTol, garbage);
        i++;
        if (!m) continue;
        garbage.push(m);
        // Degenerate input (e.g. hull of collinear points) -> empty or invalid: skip the op.
        if (m.status() !== 'NoError' || m.isEmpty()) continue;
        run.push(m);
      }
      if (run.length === 0) continue;
      if (mode === 'add' && result === null) {
        result = wasm.Manifold.union(run);
        continue;
      }
      if (result === null) continue; // cuts before any add: nothing to cut from
      const runUnion = wasm.Manifold.union(run);
      garbage.push(runUnion);
      const next: Manifold = mode === 'add' ? result.add(runUnion) : result.subtract(runUnion);
      result.delete();
      result = next;
    }
    if (result === null) {
      result = new wasm.Manifold(
        new wasm.Mesh({ numProp: 3, vertProperties: new Float32Array(0), triVerts: new Uint32Array(0) }),
      );
    }
    const status = result.status();
    if (status !== 'NoError') throw new Error(`manifold error: ${status}`);
    const out = result;
    result = null;
    return out;
  } finally {
    for (const g of garbage) g.delete();
    if (result) result.delete();
  }
}

function toMeshData(m: Manifold): MeshData {
  const mesh = m.getMesh();
  const np = mesh.numProp;
  const nv = mesh.vertProperties.length / np;
  let positions: Float32Array;
  if (np === 3) positions = new Float32Array(mesh.vertProperties);
  else {
    positions = new Float32Array(nv * 3);
    for (let v = 0; v < nv; v++) {
      positions[v * 3] = mesh.vertProperties[v * np]!;
      positions[v * 3 + 1] = mesh.vertProperties[v * np + 1]!;
      positions[v * 3 + 2] = mesh.vertProperties[v * np + 2]!;
    }
  }
  return { positions, indices: new Uint32Array(mesh.triVerts) };
}

/** Mesh one piece (piece-local mm). `tolMm` = chord tolerance for curved profiles. */
export async function meshPiece(piece: BinPiece, opts?: MeshOptions): Promise<MeshData> {
  const wasm = await loadManifold();
  const m = pieceToManifold(wasm, piece, opts);
  try {
    return toMeshData(m);
  } finally {
    m.delete();
  }
}

export interface PieceMeasure {
  /** mm^3 */
  volume: number;
  /** mm^2 */
  surfaceArea: number;
  bbox: { min: [number, number, number]; max: [number, number, number] };
  genus: number;
  triangles: number;
}

/** Volume, surface area, bounding box and genus of a piece, as computed by the Manifold kernel. */
export async function measurePiece(piece: BinPiece, opts?: MeshOptions): Promise<PieceMeasure> {
  const wasm = await loadManifold();
  const m = pieceToManifold(wasm, piece, opts);
  try {
    const box = m.boundingBox();
    return {
      volume: m.volume(),
      surfaceArea: m.surfaceArea(),
      bbox: { min: [box.min[0], box.min[1], box.min[2]], max: [box.max[0], box.max[1], box.max[2]] },
      genus: m.genus(),
      triangles: m.numTri(),
    };
  } finally {
    m.delete();
  }
}
