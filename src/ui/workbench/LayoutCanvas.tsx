/**
 * Top-down 2D layout canvas (mm, y up): the grid, the bin body and its pieces, every placed tool
 * as its photo cut-out lying in its pocket, the features (label spots, trays, hole and slot
 * arrays), the drawer regions (regular bins, empty areas), and all direct manipulation (move,
 * rotate, snap, finger-cutout handles, outline nodes, drawing and resizing regions).
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { BIN_CLEARANCE_MM, BIN_CORNER_RADIUS_MM, GRID_PITCH_MM, LIP_DEPTH_MM } from '@/core/constants';
import { MAX_GRID_UNITS } from '@/gridfinity';
import {
  applyAffine,
  bbox,
  composeAffine,
  invertAffine,
  normalizeAngleDeg,
  placementToAffine,
  profileToPoly,
  translation,
} from '@/core/geometry2d';
import type { Affine, FingerCutout, Placement, Ring, ToolItem, Vec2 } from '@/core/types';
import { snapRotationDeg, toolFootprint, toolPocketLocal, usableInsetMm, type LayoutIssue } from '@/layout';
import { fingerCutoutProfile } from '@/outline';
import { patchFingerCutout, placeTool, setManualOutline } from '@/state/actions';
import { useDerived } from '@/state/derived';
import { pieceDisplayName } from '@/state/exportFiles';
import { featureBinPosition, parentIsFlipped } from '@/state/featureGeometry';
import { hasToolImage } from '@/state/imageCache';
import { itemPosition, moveItemTo, setItemRotation } from '@/state/items';
import { cleanAngleDeg } from '@/state/limits';
import { deleteHandle, dragHandle, handleIndices, insertVertex, nearestVertex } from '@/state/outlineEdit';
import { usePrefs } from '@/state/prefs';
import { addRegion, cellRectFromPoints, movedCell, regionCellValid, resizedCell, setRegionCell, type Cell, type Corner } from '@/state/regions';
import { snapMove, type Box } from '@/state/snap';
import { outlineSpan } from '@/state/toolGeometry';
import { getProject, useProjectStore } from '@/state/store';
import { useUi, type ItemRef } from '@/state/ui';
import { useElementSize, useLatest, useToolCutout } from '../hooks';
import { cachedPath, multiPolyPath, polyPath, ringPath, svgMatrix } from '../svgPaths';
import { FeatureGlyph, RegionGlyphs, featureBox, parentList, regionRect, type IssueLevel } from './canvasItems';

interface View {
  s: number; // px per mm
  tx: number;
  ty: number;
}

const toScreen = (v: View, p: Vec2): Vec2 => ({ x: p.x * v.s + v.tx, y: v.ty - p.y * v.s });
const toWorld = (v: View, sx: number, sy: number): Vec2 => ({ x: (sx - v.tx) / v.s, y: (v.ty - sy) / v.s });

const MIN_SCALE = 0.4;
const MAX_SCALE = 60;
/** Custom DOM event the tray dispatches on the canvas <svg> to drop a tool at a screen position. */
export const PLACE_TOOL_EVENT = 'gtt-place-tool';
/** Snap step for the long axis of a finger slot while its end is dragged, degrees. */
const SLOT_ROT_STEP = 15;
/** Dragging an outline handle reshapes at least this much outline on each side of it, mm. */
const NODE_REACH_MM = 6;

const NO_REGIONS: never[] = [];

function footprintBox(tool: ToolItem): Box | null {
  const fp = toolFootprint(tool);
  const pts: Vec2[] = [];
  for (const p of fp) for (const v of p.outer) pts.push(v);
  if (pts.length === 0) return null;
  const b = bbox(pts);
  return { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY };
}

/**
 * The drag handles shown in outline-edit mode: a subset of the outline's own vertices whose
 * polygon stays within 0.25 mm of the full outline (see '@/state/outlineEdit'). They are only what
 * the user grabs; editing always works on the full-resolution outline.
 */
export function editNodes(tool: Pick<ToolItem, 'outline'>): Ring {
  return handleIndices(tool.outline).map((i) => tool.outline[i]!);
}

/** Outline vertex indices of the handles the user added (points that still sit on a vertex). */
function extraIndices(outline: Ring, extra: readonly Vec2[]): number[] {
  const out: number[] = [];
  for (const p of extra) {
    const hit = nearestVertex(outline, p);
    if (hit.index >= 0 && hit.dist < 0.05) out.push(hit.index);
  }
  return out;
}

// ------------------------------------------------------------------------------------------
// One placed tool
// ------------------------------------------------------------------------------------------

const ToolGlyph = memo(function ToolGlyph(props: {
  tool: ToolItem;
  selected: boolean;
  level: IssueLevel;
  dragging: boolean;
  editing: boolean;
}) {
  const { tool, selected, level } = props;
  const cutout = useToolCutout(tool);
  const placement = tool.placement as Placement;
  const m = placementToAffine(placement);
  const pocket = toolPocketLocal(tool);
  const pocketD = cachedPath(pocket, multiPolyPath);
  const outlineD = cachedPath(tool.outline, ringPath) + tool.holes.map((h) => cachedPath(h, ringPath)).join('');
  const fingers = useMemo(
    () => tool.fingerCutouts.map((c) => ({ id: c.id, d: polyPath(profileToPoly(fingerCutoutProfile(c), 0.05)) })),
    [tool.fingerCutouts],
  );
  const stroke = level === 'error' ? 'var(--danger)' : level === 'warning' ? '#f0b429' : selected ? '#ffffff' : 'rgba(255,255,255,0.28)';
  const imgM: Affine | null = cutout ? composeAffine(tool.pxToLocal, translation(cutout.pxRect.x, cutout.pxRect.y)) : null;
  return (
    <g
      transform={svgMatrix(m)}
      data-role="tool"
      data-id={tool.id}
      className={props.dragging ? 'wb-tool dragging' : 'wb-tool'}
    >
      {fingers.map((f) => (
        <path key={f.id} d={f.d} fill="var(--underlay-deep)" />
      ))}
      <path d={pocketD} fill="var(--underlay)" fillRule="evenodd" />
      {cutout && imgM ? (
        <image
          href={cutout.url}
          x={0}
          y={0}
          width={cutout.pxRect.w}
          height={cutout.pxRect.h}
          preserveAspectRatio="none"
          transform={svgMatrix(imgM)}
          style={{ pointerEvents: 'none' }}
          opacity={props.editing ? 0.55 : 1}
        />
      ) : hasToolImage(tool) ? null /* its photo cut-out is still being prepared */ : (
        <path d={outlineD} fill="#9aa1a9" fillRule="evenodd" stroke="#5f656d" strokeWidth={1} vectorEffect="non-scaling-stroke" />
      )}
      <path
        d={pocketD}
        fill="none"
        fillRule="evenodd"
        stroke={stroke}
        strokeWidth={selected || level ? 1.6 : 1}
        vectorEffect="non-scaling-stroke"
        style={{ pointerEvents: 'none' }}
      />
      {props.editing && (
        <path
          d={outlineD}
          fill="none"
          stroke="#7fd4ff"
          strokeWidth={1.2}
          strokeDasharray="4 3"
          vectorEffect="non-scaling-stroke"
          style={{ pointerEvents: 'none' }}
        />
      )}
    </g>
  );
});

// ------------------------------------------------------------------------------------------
// Gestures
// ------------------------------------------------------------------------------------------

type Gesture =
  | { kind: 'pan'; sx: number; sy: number; view0: View; moved: boolean; clearOnClick: boolean }
  | {
      /** a tool or a feature dragged over the bin */
      kind: 'move';
      item: ItemRef;
      start: Vec2;
      pos0: Vec2;
      box0: Box | null;
      others: Box[];
      moved: boolean;
      sx: number;
      sy: number;
    }
  /**
   * `bin0` is the angle as seen on the bin when the drag began; the stored angle is
   * `sign * (seen - base)` (a feature on a tool stores its angle relative to the tool, and the
   * other way round when the tool is flipped).
   */
  | { kind: 'rotate'; item: ItemRef; centre: Vec2; angle0: number; bin0: number; base: number; sign: 1 | -1 }
  | { kind: 'region-move'; id: string; cell0: Cell; start: Vec2; moved: boolean }
  | { kind: 'region-size'; id: string; cell0: Cell; corner: Corner }
  | { kind: 'region-draw'; start: Vec2; regionKind: 'bin' | 'empty' }
  | { kind: 'cut-move'; toolId: string; cutoutId: string; start: Vec2; c0: FingerCutout; inv: Affine }
  | { kind: 'cut-size'; toolId: string; cutoutId: string; c0: FingerCutout; inv: Affine }
  | { kind: 'cut-end'; toolId: string; cutoutId: string; c0: FingerCutout; inv: Affine; sign: 1 | -1 }
  | { kind: 'node'; toolId: string; index: number; ring0: Ring; handles0: number[]; inv: Affine; extraSlot: number };

export function LayoutCanvas() {
  const tools = useProjectStore((s) => s.project.tools);
  const bin = useProjectStore((s) => s.project.bin);
  const features = useProjectStore((s) => s.project.features);
  // regions only exist in a drawer project
  const regions = useProjectStore((s) => (s.project.kind === 'drawer' ? s.project.regions : NO_REGIONS));
  const derived = useDerived();
  const selection = useUi((s) => s.selection);
  const regionDraw = useUi((s) => s.regionDraw);
  const selectedToolId = useUi((s) => s.selectedToolId);
  const selectedCutoutId = useUi((s) => s.selectedCutoutId);
  const editOutlineToolId = useUi((s) => s.editOutlineToolId);
  const snapEnabled = useUi((s) => s.snapEnabled);
  const fitNonce = useUi((s) => s.fitNonce);
  const rotateSnapDeg = usePrefs((s) => s.rotateSnapDeg);

  const hostRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const size = useElementSize(hostRef);
  const [view, setView] = useState<View>({ s: 4, tx: 40, ty: 400 });
  const viewRef = useLatest(view);
  const userView = useRef(false);
  const gesture = useRef<Gesture | null>(null);
  const [dragKind, setDragKind] = useState<Gesture['kind'] | null>(null);
  const [guides, setGuides] = useState<{ x: number[]; y: number[] }>({ x: [], y: [] });
  const [readout, setReadout] = useState<string | null>(null);
  /** the cells the region being drawn would cover, and whether they are free */
  const [drawPreview, setDrawPreview] = useState<{ cell: Cell; ok: boolean } | null>(null);
  useEffect(() => {
    if (!regionDraw) setDrawPreview(null);
  }, [regionDraw]);
  /** handles the user added by double-clicking an edge (tool-local points), for this edit session */
  const [extraNodes, setExtraNodes] = useState<Vec2[]>([]);
  const extraRef = useLatest(extraNodes);
  const spanToolId = useUi((s) => s.spanToolId);
  useEffect(() => setExtraNodes([]), [editOutlineToolId]);

  // Never trust the store blindly for loop bounds: the same limit as the planner applies here.
  const unitsX = Math.min(MAX_GRID_UNITS, Math.max(1, Math.round(Number.isFinite(bin.unitsX) ? bin.unitsX : 1)));
  const unitsY = Math.min(MAX_GRID_UNITS, Math.max(1, Math.round(Number.isFinite(bin.unitsY) ? bin.unitsY : 1)));
  const W = unitsX * GRID_PITCH_MM;
  const H = unitsY * GRID_PITCH_MM;

  const fit = useCallback(() => {
    if (size.w < 10 || size.h < 10) return;
    const margin = 26; // mm around the bin: dimension labels, rotate handle
    const s = Math.max(MIN_SCALE, Math.min(MAX_SCALE, Math.min(size.w / (W + 2 * margin), size.h / (H + 2 * margin))));
    setView({ s, tx: size.w / 2 - (s * W) / 2, ty: size.h / 2 + (s * H) / 2 });
  }, [size.w, size.h, W, H]);

  // Auto-fit until the user pans / zooms; always on an explicit request.
  useEffect(() => {
    if (!userView.current) fit();
  }, [fit]);
  useEffect(() => {
    userView.current = false;
    fit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitNonce]);

  // Wheel zoom about the cursor (non-passive listener so the page never scrolls / zooms).
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const v = viewRef.current;
      const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016));
      const s = Math.max(MIN_SCALE, Math.min(MAX_SCALE, v.s * factor));
      const w = toWorld(v, sx, sy);
      userView.current = true;
      setView({ s, tx: sx - w.x * s, ty: sy + w.y * s });
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, [viewRef]);

  // A tool dropped from the tray (see Workbench.Tray): place it where the pointer was released.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onPlace = (e: Event) => {
      const d = (e as CustomEvent<{ toolId: string; clientX: number; clientY: number }>).detail;
      const rect = svg.getBoundingClientRect();
      placeTool(d.toolId, toWorld(viewRef.current, d.clientX - rect.left, d.clientY - rect.top));
    };
    svg.addEventListener(PLACE_TOOL_EVENT, onPlace);
    return () => svg.removeEventListener(PLACE_TOOL_EVENT, onPlace);
  }, [viewRef]);

  const issueLevels = useMemo(() => {
    const map = new Map<string, IssueLevel>();
    for (const issue of derived.issues) {
      for (const id of issue.toolIds) {
        if (issue.severity === 'error') map.set(id, 'error');
        else if (!map.has(id)) map.set(id, 'warning');
      }
    }
    // A tool or feature lying on a region: the region is marked too, so it is clear which one.
    for (const issue of derived.issues) {
      if (issue.kind !== 'in-region' || !issue.at) continue;
      const i = Math.floor(issue.at.x / GRID_PITCH_MM);
      const j = Math.floor(issue.at.y / GRID_PITCH_MM);
      for (const r of regions) {
        const c = r.cell;
        const near = issue.at.x >= c.i0 * GRID_PITCH_MM - 1 && issue.at.x <= (c.i0 + c.nx) * GRID_PITCH_MM + 1 && issue.at.y >= c.j0 * GRID_PITCH_MM - 1 && issue.at.y <= (c.j0 + c.ny) * GRID_PITCH_MM + 1;
        const inside = i >= c.i0 && i < c.i0 + c.nx && j >= c.j0 && j < c.j0 + c.ny;
        if (inside || near) map.set(r.id, 'error');
      }
    }
    return map;
  }, [derived.issues, regions]);

  const placed = useMemo(() => tools.filter((t) => t.placement), [tools]);
  const selected = placed.find((t) => t.id === selectedToolId) ?? null;

  const pointerWorld = (e: { clientX: number; clientY: number }): Vec2 => {
    const rect = (svgRef.current as SVGSVGElement).getBoundingClientRect();
    return toWorld(viewRef.current, e.clientX - rect.left, e.clientY - rect.top);
  };

  // ---- pointer handling ----------------------------------------------------------------

  const onPointerDown = (e: RPointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    const svg = svgRef.current as SVGSVGElement;
    const target = (e.target as Element).closest('[data-role]') as SVGElement | null;
    const role = e.button === 1 ? null : target?.getAttribute('data-role') ?? null;
    const world = pointerWorld(e);
    const store = useProjectStore.getState();
    const ui = useUi.getState();
    const project = getProject();
    svg.setPointerCapture(e.pointerId);

    const toolOf = (id: string | null | undefined) => project.tools.find((t) => t.id === id && t.placement) ?? null;
    const drawer = project.kind === 'drawer';
    const ux = unitsX;
    const uy = unitsY;

    // The region tool: this drag marks the cells of a new regular bin / empty area.
    if (ui.regionDraw && e.button === 0 && drawer) {
      gesture.current = { kind: 'region-draw', start: world, regionKind: ui.regionDraw };
      const cell = cellRectFromPoints(world, world, ux, uy);
      setDrawPreview(cell ? { cell, ok: regionCellValid(cell, project.regions, ux, uy) } : null);
      setDragKind('region-draw');
      return;
    }

    /** What a dragged tool / feature snaps to: everything else that is cut into the bin. */
    const snapOthers = (item: ItemRef): Box[] => {
      const others: Box[] = [];
      const movingTool = item.kind === 'tool' ? item.id : null;
      for (const t of project.tools) {
        if (t.id === movingTool || !t.placement) continue;
        const b = footprintBox(t);
        if (b) others.push(b);
      }
      for (const f of project.features) {
        // what is attached to the dragged tool moves with it
        if (f.id === item.id || (movingTool && f.parentToolId === movingTool)) continue;
        const b = featureBox(f, project.tools);
        if (b) others.push(b);
      }
      return others;
    };

    if (role === 'tool') {
      const tool = toolOf(target?.getAttribute('data-id'));
      if (tool?.placement) {
        ui.selectTool(tool.id);
        if (ui.editOutlineToolId && ui.editOutlineToolId !== tool.id) ui.set({ editOutlineToolId: null });
        const item: ItemRef = { kind: 'tool', id: tool.id };
        gesture.current = {
          kind: 'move',
          item,
          start: world,
          pos0: { x: tool.placement.x, y: tool.placement.y },
          box0: footprintBox(tool),
          others: snapOthers(item),
          moved: false,
          sx: e.clientX,
          sy: e.clientY,
        };
        setDragKind('move');
        return;
      }
    }
    if (role === 'feature') {
      const feature = project.features.find((f) => f.id === target?.getAttribute('data-id'));
      const pos0 = feature ? featureBinPosition(feature, project.tools) : null;
      if (feature && pos0) {
        const item: ItemRef = { kind: 'feature', id: feature.id };
        ui.select(item);
        gesture.current = { kind: 'move', item, start: world, pos0, box0: featureBox(feature, project.tools), others: snapOthers(item), moved: false, sx: e.clientX, sy: e.clientY };
        setDragKind('move');
        return;
      }
    }
    if (role === 'region' && drawer) {
      const region = project.regions.find((r) => r.id === target?.getAttribute('data-id'));
      if (region) {
        ui.select({ kind: 'region', id: region.id });
        gesture.current = { kind: 'region-move', id: region.id, cell0: region.cell, start: world, moved: false };
        setDragKind('region-move');
        return;
      }
    }
    if (role === 'region-corner' && drawer) {
      const region = project.regions.find((r) => r.id === ui.selection?.id);
      const corner = target?.getAttribute('data-corner') as Corner | null;
      if (region && corner) {
        store.beginGesture();
        gesture.current = { kind: 'region-size', id: region.id, cell0: region.cell, corner };
        setDragKind('region-size');
        return;
      }
    }
    if (role === 'rotate') {
      const item = ui.selection;
      const centre = item ? itemPosition(item) : null;
      if (item && centre && item.kind !== 'region') {
        let base = 0;
        let sign: 1 | -1 = 1;
        let stored = 0;
        if (item.kind === 'tool') stored = toolOf(item.id)?.placement?.rotationDeg ?? 0;
        else {
          const feature = project.features.find((f) => f.id === item.id);
          const parent = feature?.parentToolId ? toolOf(feature.parentToolId) : null;
          stored = feature?.rotationDeg ?? 0;
          base = parent?.placement?.rotationDeg ?? 0;
          if (feature && parentIsFlipped(feature, project.tools)) sign = -1;
        }
        store.beginGesture();
        gesture.current = { kind: 'rotate', item, centre, angle0: Math.atan2(world.y - centre.y, world.x - centre.x), bin0: base + sign * stored, base, sign };
        setDragKind('rotate');
        return;
      }
    }
    if (role === 'cut-move' || role === 'cut-size' || role === 'cut-end') {
      const tool = toolOf(ui.selectedToolId);
      const cutoutId = target?.getAttribute('data-id') ?? '';
      const c0 = tool?.fingerCutouts.find((c) => c.id === cutoutId);
      if (tool?.placement && c0) {
        const inv = invertAffine(placementToAffine(tool.placement));
        ui.set({ selectedCutoutId: cutoutId });
        store.beginGesture();
        if (role === 'cut-move') gesture.current = { kind: 'cut-move', toolId: tool.id, cutoutId, start: applyAffine(inv, world), c0, inv };
        else if (role === 'cut-size') gesture.current = { kind: 'cut-size', toolId: tool.id, cutoutId, c0, inv };
        else gesture.current = { kind: 'cut-end', toolId: tool.id, cutoutId, c0, inv, sign: target?.getAttribute('data-sign') === '-1' ? -1 : 1 };
        setDragKind(role);
        return;
      }
    }
    if (role === 'node') {
      const tool = toolOf(ui.editOutlineToolId);
      const index = Number(target?.getAttribute('data-index'));
      if (tool?.placement && Number.isInteger(index) && index >= 0 && index < tool.outline.length) {
        const extraIdx = extraIndices(tool.outline, extraRef.current);
        store.beginGesture();
        gesture.current = {
          kind: 'node',
          toolId: tool.id,
          index,
          ring0: tool.outline,
          handles0: handleIndices(tool.outline, undefined, extraIdx),
          inv: invertAffine(placementToAffine(tool.placement)),
          extraSlot: extraIdx.indexOf(index),
        };
        setDragKind('node');
        return;
      }
    }
    gesture.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, view0: viewRef.current, moved: false, clearOnClick: e.button === 0 };
    setDragKind('pan');
  };

  const onPointerMove = (e: RPointerEvent<SVGSVGElement>) => {
    const g = gesture.current;
    if (!g) return;
    const world = pointerWorld(e);
    const v = viewRef.current;
    switch (g.kind) {
      case 'pan': {
        const dx = e.clientX - g.sx;
        const dy = e.clientY - g.sy;
        if (!g.moved && Math.hypot(dx, dy) < 3) return;
        g.moved = true;
        userView.current = true;
        setView({ s: g.view0.s, tx: g.view0.tx + dx, ty: g.view0.ty + dy });
        return;
      }
      case 'move': {
        if (!g.moved) {
          if (Math.hypot(e.clientX - g.sx, e.clientY - g.sy) < 3) return;
          g.moved = true;
          useProjectStore.getState().beginGesture();
        }
        let dx = world.x - g.start.x;
        let dy = world.y - g.start.y;
        let gx: number[] = [];
        let gy: number[] = [];
        if (useUi.getState().snapEnabled && !e.altKey && g.box0) {
          const b = getProject().bin;
          const inset = usableInsetMm(b) + Math.max(0, Number.isFinite(b.wallMm) ? b.wallMm : 0);
          const area: Box = {
            minX: inset,
            minY: inset,
            maxX: b.unitsX * GRID_PITCH_MM - inset,
            maxY: b.unitsY * GRID_PITCH_MM - inset,
          };
          const moved: Box = {
            minX: g.box0.minX + dx,
            maxX: g.box0.maxX + dx,
            minY: g.box0.minY + dy,
            maxY: g.box0.maxY + dy,
          };
          const snap = snapMove(moved, g.others, area, Math.max(0, b.wallMm || 0), 7 / v.s);
          dx += snap.dx;
          dy += snap.dy;
          gx = snap.guidesX;
          gy = snap.guidesY;
        }
        setGuides((old) => (old.x.length || old.y.length || gx.length || gy.length ? { x: gx, y: gy } : old));
        moveItemTo(g.item, { x: g.pos0.x + dx, y: g.pos0.y + dy });
        return;
      }
      case 'rotate': {
        const a = Math.atan2(world.y - g.centre.y, world.x - g.centre.x);
        let rot = g.bin0 + ((a - g.angle0) * 180) / Math.PI;
        // The step is the user's choice (toolbar); Alt turns freely, as does "off". Free turns
        // are kept to 0.1 degrees so the number in the inspector stays readable.
        const step = usePrefs.getState().rotateSnapDeg;
        rot = !e.altKey && step > 0 ? snapRotationDeg(rot, step) : Math.round(rot * 10) / 10;
        rot = normalizeAngleDeg(rot);
        setItemRotation(g.item, cleanAngleDeg(g.sign * (rot - g.base)));
        setReadout(`${Math.round(rot * 10) / 10}°`);
        return;
      }
      case 'region-move': {
        const di = Math.floor(world.x / GRID_PITCH_MM) - Math.floor(g.start.x / GRID_PITCH_MM);
        const dj = Math.floor(world.y / GRID_PITCH_MM) - Math.floor(g.start.y / GRID_PITCH_MM);
        if (!g.moved) {
          if (di === 0 && dj === 0) return;
          g.moved = true;
          useProjectStore.getState().beginGesture();
        }
        // whole cells; a position that would overlap another region is simply not taken
        setRegionCell(g.id, movedCell(g.cell0, di, dj, unitsX, unitsY));
        return;
      }
      case 'region-size': {
        const target = resizedCell(g.cell0, g.corner, Math.floor(world.x / GRID_PITCH_MM), Math.floor(world.y / GRID_PITCH_MM), unitsX, unitsY);
        if (setRegionCell(g.id, target)) setReadout(`${target.nx} × ${target.ny}`);
        return;
      }
      case 'region-draw': {
        const cell = cellRectFromPoints(g.start, world, unitsX, unitsY);
        setDrawPreview(cell ? { cell, ok: regionCellValid(cell, getProject().regions, unitsX, unitsY) } : null);
        return;
      }
      case 'cut-move': {
        const p = applyAffine(g.inv, world);
        patchFingerCutout(g.toolId, g.cutoutId, { x: g.c0.x + p.x - g.start.x, y: g.c0.y + p.y - g.start.y });
        return;
      }
      case 'cut-size': {
        const p = applyAffine(g.inv, world);
        const vx = p.x - g.c0.x;
        const vy = p.y - g.c0.y;
        let d: number;
        if (g.c0.shape === 'circle') d = 2 * Math.hypot(vx, vy);
        else {
          const a = (g.c0.rotationDeg * Math.PI) / 180;
          d = 2 * Math.abs(-Math.sin(a) * vx + Math.cos(a) * vy);
        }
        d = Math.max(4, Math.min(120, Math.round(d * 2) / 2));
        patchFingerCutout(g.toolId, g.cutoutId, { diameterMm: d });
        setReadout(`⌀ ${d} mm`);
        return;
      }
      case 'cut-end': {
        const p = applyAffine(g.inv, world);
        const vx = (p.x - g.c0.x) * g.sign;
        const vy = (p.y - g.c0.y) * g.sign;
        const len = Math.max(g.c0.diameterMm, Math.min(400, Math.round(2 * Math.hypot(vx, vy))));
        let rot = (Math.atan2(vy, vx) * 180) / Math.PI;
        if (!e.altKey) rot = snapRotationDeg(rot, SLOT_ROT_STEP, 5);
        patchFingerCutout(g.toolId, g.cutoutId, { lengthMm: len, rotationDeg: normalizeAngleDeg(rot) });
        setReadout(`${len} mm`);
        return;
      }
      case 'node': {
        // Always from the outline as it was when the drag began: only the vertices between the
        // neighbouring handles move, with a smooth fall-off.
        const p = applyAffine(g.inv, world);
        setManualOutline(g.toolId, dragHandle(g.ring0, g.handles0, g.index, p, NODE_REACH_MM));
        if (g.extraSlot >= 0) setExtraNodes((old) => old.map((q, i) => (i === g.extraSlot ? { x: p.x, y: p.y } : q)));
        return;
      }
    }
  };

  const endGesture = (e: RPointerEvent<SVGSVGElement>) => {
    const g = gesture.current;
    gesture.current = null;
    setDragKind(null);
    setGuides((old) => (old.x.length || old.y.length ? { x: [], y: [] } : old));
    setReadout(null);
    try {
      (svgRef.current as SVGSVGElement).releasePointerCapture(e.pointerId);
    } catch {
      /* not captured */
    }
    if (!g) return;
    if (g.kind === 'pan') {
      if (!g.moved && g.clearOnClick) {
        const ui = useUi.getState();
        if (ui.editOutlineToolId) ui.set({ editOutlineToolId: null });
        else if (ui.selectedCutoutId) ui.set({ selectedCutoutId: null });
        else ui.select(null);
      }
      return;
    }
    if (g.kind === 'region-draw') {
      const ui = useUi.getState();
      setDrawPreview(null);
      if (e.type === 'pointercancel') return;
      const cell = cellRectFromPoints(g.start, pointerWorld(e), unitsX, unitsY);
      if (!cell) {
        ui.toast('Drag over cells of the grid.');
        return;
      }
      // one region per activation; a drag over taken cells leaves the tool on for another try
      if (addRegion(g.regionKind, cell)) ui.set({ regionDraw: null });
      else ui.toast('Those cells already belong to another bin or empty area: regions cannot overlap.');
      return;
    }
    useProjectStore.getState().endGesture();
  };

  const onDoubleClick = (e: React.MouseEvent<SVGSVGElement>) => {
    const ui = useUi.getState();
    const tool = getProject().tools.find((t) => t.id === ui.editOutlineToolId && t.placement);
    if (!tool?.placement) return;
    const target = (e.target as Element).closest('[data-role]');
    const role = target?.getAttribute('data-role');
    const extraIdx = extraIndices(tool.outline, extraRef.current);
    if (role === 'node') {
      // Remove this corner: the outline runs straight between its two neighbours.
      const index = Number(target?.getAttribute('data-index'));
      if (!Number.isInteger(index)) return;
      const ring = deleteHandle(tool.outline, handleIndices(tool.outline, undefined, extraIdx), index);
      if (ring !== tool.outline) setManualOutline(tool.id, ring);
      return;
    }
    // Add a handle on the nearest edge (a new vertex of the outline: the shape does not change yet).
    const p = applyAffine(invertAffine(placementToAffine(tool.placement)), pointerWorld(e));
    const ins = insertVertex(tool.outline, p);
    if (ins && ins.dist < 10 / viewRef.current.s) {
      setManualOutline(tool.id, ins.ring);
      setExtraNodes((old) => [...old, ins.ring[ins.index]!]);
    }
  };

  // ---- drawing -------------------------------------------------------------------------

  const pieces = derived.plan?.pieces ?? [];
  const cells = useMemo(() => {
    const out: { x: number; y: number }[] = [];
    for (let j = 0; j < unitsY; j++) for (let i = 0; i < unitsX; i++) out.push({ x: i * GRID_PITCH_MM, y: j * GRID_PITCH_MM });
    return out;
  }, [unitsX, unitsY]);

  const selBox = selected ? footprintBox(selected) : null;
  const selM = selected?.placement ? placementToAffine(selected.placement) : null;
  const selFeature = selection?.kind === 'feature' ? features.find((f) => f.id === selection.id) ?? null : null;
  const selFeatureBox = selFeature ? featureBox(selFeature, tools) : null;
  const selRegion = selection?.kind === 'region' ? regions.find((r) => r.id === selection.id) ?? null : null;
  const holderPieces = pieces.filter((p) => p.kind !== 'bin');
  const heightMm = derived.plan?.heightMm ?? 0;
  const editing = !!selected && editOutlineToolId === selected.id;
  const handles = useMemo(
    () => (editing && selected ? handleIndices(selected.outline, undefined, extraIndices(selected.outline, extraNodes)) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editing, selected?.outline, extraNodes],
  );
  const spanTool = spanToolId ? placed.find((t) => t.id === spanToolId) ?? null : null;
  const span = spanTool ? outlineSpan(spanTool.outline) : null;

  const o = toScreen(view, { x: 0, y: 0 });
  const far = toScreen(view, { x: W, y: H });
  const handleR = 5.5;

  return (
    <div className="canvas-host" ref={hostRef}>
      <svg
        ref={svgRef}
        className={regionDraw ? 'wb-svg drawing' : dragKind === 'pan' ? 'wb-svg panning' : 'wb-svg'}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endGesture}
        onPointerCancel={endGesture}
        onDoubleClick={onDoubleClick}
      >
        <g transform={`matrix(${view.s} 0 0 ${-view.s} ${view.tx} ${view.ty})`}>
          {/* the baseplate grid the bin sits on */}
          {cells.map((c) => (
            <rect
              key={`${c.x}:${c.y}`}
              x={c.x}
              y={c.y}
              width={GRID_PITCH_MM}
              height={GRID_PITCH_MM}
              rx={4}
              fill="none"
              stroke="var(--stage-grid)"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {/* the tool holder, one rounded block per printable piece */}
          {holderPieces.map((p) => (
            <rect
              key={p.id}
              x={p.originMm.x + BIN_CLEARANCE_MM}
              y={p.originMm.y + BIN_CLEARANCE_MM}
              width={p.cell.nx * GRID_PITCH_MM - 2 * BIN_CLEARANCE_MM}
              height={p.cell.ny * GRID_PITCH_MM - 2 * BIN_CLEARANCE_MM}
              rx={BIN_CORNER_RADIUS_MM}
              fill="var(--foam)"
              stroke="var(--foam-edge)"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {/* regular bins with their compartments, and the empty areas */}
          {regions.length > 0 && (
            <RegionGlyphs regions={regions} pieces={pieces} bin={bin} heightMm={heightMm} selectedId={selRegion?.id ?? null} levels={issueLevels} />
          )}
          {bin.stackingLip &&
            pieces.map((p) => (
              <rect
                key={`lip-${p.id}`}
                x={p.originMm.x + BIN_CLEARANCE_MM + LIP_DEPTH_MM}
                y={p.originMm.y + BIN_CLEARANCE_MM + LIP_DEPTH_MM}
                width={Math.max(0, p.cell.nx * GRID_PITCH_MM - 2 * (BIN_CLEARANCE_MM + LIP_DEPTH_MM))}
                height={Math.max(0, p.cell.ny * GRID_PITCH_MM - 2 * (BIN_CLEARANCE_MM + LIP_DEPTH_MM))}
                rx={Math.max(0.2, BIN_CORNER_RADIUS_MM - LIP_DEPTH_MM)}
                fill="none"
                stroke="rgba(255,255,255,0.22)"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
                pointerEvents="none"
              />
            ))}
          {/* grid lines on the foam so the 42 mm pitch stays readable */}
          {Array.from({ length: unitsX - 1 }, (_, i) => (
            <line
              key={`vx${i}`}
              x1={(i + 1) * GRID_PITCH_MM}
              x2={(i + 1) * GRID_PITCH_MM}
              y1={1}
              y2={H - 1}
              stroke="rgba(255,255,255,0.07)"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
              pointerEvents="none"
            />
          ))}
          {Array.from({ length: unitsY - 1 }, (_, j) => (
            <line
              key={`hy${j}`}
              y1={(j + 1) * GRID_PITCH_MM}
              y2={(j + 1) * GRID_PITCH_MM}
              x1={1}
              x2={W - 1}
              stroke="rgba(255,255,255,0.07)"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
              pointerEvents="none"
            />
          ))}
          {placed.map((tool) => (
            <ToolGlyph
              key={tool.id}
              tool={tool}
              selected={tool.id === selectedToolId}
              level={issueLevels.get(tool.id) ?? null}
              dragging={dragKind === 'move' && tool.id === selectedToolId}
              editing={editOutlineToolId === tool.id}
            />
          ))}
          {features.map((f) => (
            <FeatureGlyph
              key={f.id}
              feature={f}
              parents={parentList(f, tools)}
              selected={selFeature?.id === f.id}
              level={issueLevels.get(f.id) ?? null}
              dragging={dragKind === 'move' && selFeature?.id === f.id}
            />
          ))}
          {drawPreview &&
            (() => {
              const r = regionRect(drawPreview.cell);
              const col = drawPreview.ok ? '#39c5ff' : 'var(--danger)';
              return <rect x={r.x} y={r.y} width={r.w} height={r.h} rx={4} fill={col} fillOpacity={0.22} stroke={col} strokeWidth={2} vectorEffect="non-scaling-stroke" pointerEvents="none" />;
            })()}
        </g>

        {/* ---- screen-space overlay ---- */}
        {holderPieces.length > 1 &&
          holderPieces.map((p) => {
            const tl = toScreen(view, { x: p.originMm.x + 3, y: p.originMm.y + p.cell.ny * GRID_PITCH_MM - 3 });
            return (
              <text key={`pl-${p.id}`} className="wb-label on-foam" x={tl.x + 2} y={tl.y + 11}>
                {pieceDisplayName(p, regions)} · {p.cell.nx}×{p.cell.ny}
              </text>
            );
          })}
        {regions.map((r) => {
          const tl = toScreen(view, { x: r.cell.i0 * GRID_PITCH_MM + 3, y: (r.cell.j0 + r.cell.ny) * GRID_PITCH_MM - 3 });
          return (
            <text key={`rl-${r.id}`} className={r.kind === 'empty' ? 'wb-label region empty' : 'wb-label region'} x={tl.x + 2} y={tl.y + 11}>
              {r.name} · {r.cell.nx}×{r.cell.ny}
              {r.kind === 'empty' && (
                <tspan x={tl.x + 2} dy={13}>
                  nothing printed here
                </tspan>
              )}
            </text>
          );
        })}
        <text className="wb-label" x={(o.x + far.x) / 2} y={o.y + 17} textAnchor="middle">
          {(W - 0.5).toFixed(1)} mm · {unitsX} {unitsX === 1 ? 'unit' : 'units'}
        </text>
        <text
          className="wb-label"
          textAnchor="middle"
          transform={`translate(${o.x - 9} ${(o.y + far.y) / 2}) rotate(-90)`}
        >
          {(H - 0.5).toFixed(1)} mm · {unitsY} {unitsY === 1 ? 'unit' : 'units'}
        </text>

        {guides.x.map((x) => {
          const sx = toScreen(view, { x, y: 0 }).x;
          return <line key={`gx${x}`} x1={sx} x2={sx} y1={far.y - 14} y2={o.y + 14} stroke="#39c5ff" strokeWidth={1} strokeDasharray="5 3" pointerEvents="none" />;
        })}
        {guides.y.map((y) => {
          const sy = toScreen(view, { x: 0, y }).y;
          return <line key={`gy${y}`} x1={o.x - 14} x2={far.x + 14} y1={sy} y2={sy} stroke="#39c5ff" strokeWidth={1} strokeDasharray="5 3" pointerEvents="none" />;
        })}

        {derived.issues.map((issue, i) => {
          if (!issue.at) return null;
          const p = toScreen(view, issue.at);
          const col = issue.severity === 'error' ? 'var(--danger)' : '#f0b429';
          return (
            <g key={`is${i}`} transform={`translate(${p.x} ${p.y})`} pointerEvents="none">
              <circle r={9} fill="rgba(0,0,0,0.55)" stroke={col} strokeWidth={1.5} />
              <path d="M0 -4.5v5M0 3.4v.4" stroke={col} strokeWidth={1.8} strokeLinecap="round" />
            </g>
          );
        })}

        {selected && selBox && selM && !editing && (
          <SelectionOverlay
            view={view}
            tool={selected}
            box={selBox}
            m={selM}
            selectedCutoutId={selectedCutoutId}
            handleR={handleR}
            readout={readout}
            hideRotate={dragKind === 'move'}
          />
        )}
        {selFeature && selFeatureBox && (
          <SelectionOverlay view={view} tool={null} box={selFeatureBox} m={null} selectedCutoutId={null} handleR={handleR} readout={readout} hideRotate={dragKind === 'move'} />
        )}
        {selRegion &&
          !regionDraw &&
          (() => {
            const r = regionRect(selRegion.cell);
            const corners: { corner: Corner; p: Vec2; cursor: string }[] = [
              { corner: 'sw', p: toScreen(view, { x: r.x, y: r.y }), cursor: 'nesw-resize' },
              { corner: 'se', p: toScreen(view, { x: r.x + r.w, y: r.y }), cursor: 'nwse-resize' },
              { corner: 'nw', p: toScreen(view, { x: r.x, y: r.y + r.h }), cursor: 'nwse-resize' },
              { corner: 'ne', p: toScreen(view, { x: r.x + r.w, y: r.y + r.h }), cursor: 'nesw-resize' },
            ];
            const ne = corners[3]!.p;
            return (
              <g>
                {corners.map((c) => (
                  <rect key={c.corner} className="wb-handle" data-role="region-corner" data-corner={c.corner} x={c.p.x - 5} y={c.p.y - 5} width={10} height={10} rx={2} style={{ cursor: c.cursor }} />
                ))}
                {readout && dragKind === 'region-size' && (
                  <text x={ne.x + 10} y={ne.y - 6} className="wb-label" style={{ fill: '#fff', paintOrder: 'stroke', stroke: 'rgba(0,0,0,0.7)', strokeWidth: 3 }}>
                    {readout} units
                  </text>
                )}
              </g>
            );
          })()}

        {editing && selected && selM && handles && (
          <g>
            <path
              d={ringPath(selected.outline.map((q) => toScreen(view, applyAffine(selM, q))))}
              fill="none"
              stroke="#39c5ff"
              strokeWidth={1.4}
              pointerEvents="none"
            />
            {handles.map((i) => {
              const p = toScreen(view, applyAffine(selM, selected.outline[i]!));
              return (
                <rect
                  key={i}
                  data-role="node"
                  data-index={i}
                  x={p.x - 4}
                  y={p.y - 4}
                  width={8}
                  height={8}
                  fill="#fff"
                  stroke="#0b84c6"
                  strokeWidth={1.5}
                  style={{ cursor: 'move' }}
                />
              );
            })}
          </g>
        )}

        {spanTool?.placement && span && (
          <g pointerEvents="none">
            {(() => {
              const m = placementToAffine(spanTool.placement);
              const a = toScreen(view, applyAffine(m, span.a));
              const b = toScreen(view, applyAffine(m, span.b));
              return (
                <>
                  <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#000" strokeOpacity={0.65} strokeWidth={4.5} />
                  <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#ffe066" strokeWidth={1.8} strokeDasharray="7 4" />
                  <circle cx={a.x} cy={a.y} r={5} fill="#ffe066" stroke="#000" strokeWidth={1.2} />
                  <circle cx={b.x} cy={b.y} r={5} fill="#ffe066" stroke="#000" strokeWidth={1.2} />
                  <text
                    x={(a.x + b.x) / 2}
                    y={(a.y + b.y) / 2 - 10}
                    textAnchor="middle"
                    className="wb-label"
                    style={{ fill: '#ffe066', fontSize: 13, fontWeight: 600, paintOrder: 'stroke', stroke: 'rgba(0,0,0,0.8)', strokeWidth: 3.5 }}
                  >
                    {span.lengthMm.toFixed(1)} mm
                  </text>
                </>
              );
            })()}
          </g>
        )}
      </svg>

      {regionDraw ? (
        <div className="stage-chip top">
          Drag over the grid cells for the new {regionDraw === 'bin' ? 'regular bin' : 'empty area'} · Esc to cancel
        </div>
      ) : (
        placed.length === 0 && tools.length > 0 && <div className="stage-chip top">Drag a tool from the tray below onto the bin, or use Auto-arrange.</div>
      )}
      {editing && (
        <div className="stage-chip top">
          Editing outline: drag nodes · double-click an edge to add · double-click a node to delete · click empty space to finish
        </div>
      )}
      <div className="stage-chip right">
        {snapEnabled ? 'Snap on' : 'Snap off'} · rotate {rotateSnapDeg > 0 ? `${rotateSnapDeg}°` : 'free'} · {view.s.toFixed(1)} px/mm
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------
// Selection overlay: bounds, rotate handle, finger-cutout handles (screen space)
// ------------------------------------------------------------------------------------------

function SelectionOverlay(props: {
  view: View;
  /** the selected tool (its finger-cutout handles are shown); null for a feature */
  tool: ToolItem | null;
  box: Box;
  m: Affine | null;
  selectedCutoutId: string | null;
  handleR: number;
  readout: string | null;
  hideRotate: boolean;
}) {
  const { view, tool, box, m, handleR } = props;
  const a = toScreen(view, { x: box.minX, y: box.maxY });
  const b = toScreen(view, { x: box.maxX, y: box.minY });
  const cx = (a.x + b.x) / 2;
  const rotY = a.y - 24;
  return (
    <g>
      {/* dark under-stroke + light dashes: readable on the foam and on a light stage */}
      <rect x={a.x - 3} y={a.y - 3} width={b.x - a.x + 6} height={b.y - a.y + 6} fill="none" stroke="rgba(0,0,0,0.45)" strokeWidth={1} pointerEvents="none" />
      <rect
        x={a.x - 3}
        y={a.y - 3}
        width={b.x - a.x + 6}
        height={b.y - a.y + 6}
        fill="none"
        stroke="rgba(255,255,255,0.9)"
        strokeWidth={1}
        strokeDasharray="4 3"
        pointerEvents="none"
      />
      {!props.hideRotate && (
        <>
          <line x1={cx} y1={a.y - 3} x2={cx} y2={rotY} stroke="rgba(0,0,0,0.45)" strokeWidth={3} pointerEvents="none" />
          <line x1={cx} y1={a.y - 3} x2={cx} y2={rotY} stroke="rgba(255,255,255,0.9)" strokeWidth={1} pointerEvents="none" />
          <circle className="wb-handle rot" data-role="rotate" cx={cx} cy={rotY} r={handleR + 1} />
          <path
            d={`M${cx - 2.6} ${rotY + 0.6}a2.6 2.6 0 1 1 1 2`}
            fill="none"
            stroke="var(--accent)"
            strokeWidth={1.2}
            pointerEvents="none"
          />
        </>
      )}
      {props.readout && (
        <text x={cx + 14} y={rotY + 4} className="wb-label" style={{ fill: '#fff', paintOrder: 'stroke', stroke: 'rgba(0,0,0,0.7)', strokeWidth: 3 }}>
          {props.readout}
        </text>
      )}
      {(tool && m ? tool.fingerCutouts : []).map((c) => {
        if (!m) return null;
        const active = c.id === props.selectedCutoutId;
        const centre = toScreen(view, applyAffine(m, { x: c.x, y: c.y }));
        const ang = (c.rotationDeg * Math.PI) / 180;
        const u = { x: Math.cos(ang), y: Math.sin(ang) };
        const n = { x: -u.y, y: u.x };
        const r = c.diameterMm / 2;
        const half = Math.max(c.lengthMm, c.diameterMm) / 2;
        const local = (dx: number, dy: number) => toScreen(view, applyAffine(m, { x: c.x + dx, y: c.y + dy }));
        const size = c.shape === 'circle' ? local(r, 0) : local(n.x * r, n.y * r);
        const e1 = local(u.x * half, u.y * half);
        const e2 = local(-u.x * half, -u.y * half);
        return (
          <g key={c.id}>
            <circle
              className={active ? 'wb-handle solid' : 'wb-handle'}
              data-role="cut-move"
              data-id={c.id}
              cx={centre.x}
              cy={centre.y}
              r={handleR}
              style={{ cursor: 'move' }}
            />
            {active && (
              <>
                <circle className="wb-handle" data-role="cut-size" data-id={c.id} cx={size.x} cy={size.y} r={handleR - 1} style={{ cursor: 'nesw-resize' }} />
                {c.shape === 'slot' && (
                  <>
                    <circle className="wb-handle" data-role="cut-end" data-sign="1" data-id={c.id} cx={e1.x} cy={e1.y} r={handleR - 1} style={{ cursor: 'crosshair' }} />
                    <circle className="wb-handle" data-role="cut-end" data-sign="-1" data-id={c.id} cx={e2.x} cy={e2.y} r={handleR - 1} style={{ cursor: 'crosshair' }} />
                  </>
                )}
              </>
            )}
          </g>
        );
      })}
    </g>
  );
}

export type { LayoutIssue };
