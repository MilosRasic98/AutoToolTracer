/**
 * Features (label spots, trays, hole and slot arrays) as items of the project: the pure rules.
 * The store actions are in './features'.
 *
 * FRAMES. A free feature's (x, y, rotationDeg) is in the BIN frame. An attached feature
 * (`parentToolId`) stores them in its parent's TOOL-LOCAL frame, so it moves, rotates and flips
 * with the tool: feature-local -> bin is `placementToAffine(parent.placement) * T(x, y) * R(rot)`
 * (see `featureToBinAffine` in '@/layout'). Attaching and detaching convert between the two so
 * that the cuts stay exactly where they are:
 *
 *     parent not flipped:  bin rot = parent rot + local rot
 *     parent flipped:      bin rot = parent rot - local rot, and the feature's own shape is
 *                          mirrored left-right, which for a hole array means the column sizes
 *                          run the other way (`sizesMm` reversed) and a staggered array shifts
 *                          the other rows (`staggerPhase` toggled), so every hole stays exactly
 *                          where it was. Recesses and slots are symmetric.
 */
import { applyAffine, bbox, invertAffine, placementToAffine, type BBox } from '@/core/geometry2d';
import type { BinSpec, Feature, GridRegion, HoleArrayFeature, Project, ToolItem, Vec2 } from '@/core/types';
import { featureBinGeom, featureLocalGeom, toolFootprint, usableInsetMm } from '@/layout';
import { cleanAngleDeg, clampUnits, hasFixedGrid, round3 } from './limits';

// ------------------------------------------------------------------------------------------
// Frames: attach / detach (pure)
// ------------------------------------------------------------------------------------------

/** The feature's own shape mirrored left-right (x -> -x in its local frame). */
function mirrorShape<T extends Feature>(f: T): T {
  if (f.kind !== 'holes') return f;
  const h = f as HoleArrayFeature;
  const sizes = h.sizesMm;
  let out: HoleArrayFeature = h;
  if (!sizes.every((s) => s === sizes[0])) out = { ...out, sizesMm: [...sizes].reverse() };
  if (h.stagger) {
    // mirrored, the shifted rows become the unshifted ones and the other way round
    const { staggerPhase: _old, ...rest } = out;
    out = h.staggerPhase === 1 ? rest : { ...rest, staggerPhase: 1 };
  }
  return out as unknown as T;
}

/**
 * A free feature (bin frame) as a feature attached to `parent`, cutting exactly the same plastic.
 * Returns null when the parent is not on the bin (it has no frame to convert into).
 */
export function attachedPose<T extends Feature>(f: T, parent: ToolItem): T | null {
  if (!parent.placement) return null;
  const pl = parent.placement;
  const local = applyAffine(invertAffine(placementToAffine(pl)), { x: f.x, y: f.y });
  const rot = pl.flipped ? pl.rotationDeg - f.rotationDeg : f.rotationDeg - pl.rotationDeg;
  const shaped = pl.flipped ? mirrorShape(f) : f;
  return { ...shaped, x: round3(local.x), y: round3(local.y), rotationDeg: cleanAngleDeg(rot), parentToolId: parent.id };
}

/**
 * An attached feature as a free one (bin frame), cutting exactly the same plastic. When the
 * parent is missing or in the tray there is nothing to convert: the feature keeps its numbers
 * and lands at `fallback` (the middle of the bin).
 */
export function detachedPose<T extends Feature>(f: T, parent: ToolItem | undefined, fallback: Vec2): T {
  const { parentToolId: _drop, ...rest } = f;
  const free = rest as T;
  const pl = parent?.placement;
  if (!pl) return { ...free, x: round3(fallback.x), y: round3(fallback.y) };
  const p = applyAffine(placementToAffine(pl), { x: f.x, y: f.y });
  const rot = pl.flipped ? pl.rotationDeg - f.rotationDeg : pl.rotationDeg + f.rotationDeg;
  const shaped = pl.flipped ? mirrorShape(free) : free;
  return { ...shaped, x: round3(p.x), y: round3(p.y), rotationDeg: cleanAngleDeg(rot) };
}

/** True when the feature's parent tool is mirrored (a turn on screen is then the other way in its own numbers). */
export function parentIsFlipped(f: Feature, tools: readonly ToolItem[]): boolean {
  if (!f.parentToolId) return false;
  return !!tools.find((t) => t.id === f.parentToolId)?.placement?.flipped;
}

/** Where the feature's centre is in the bin frame, or null when its parent is missing / in the tray. */
export function featureBinPosition(f: Feature, tools: readonly ToolItem[]): Vec2 | null {
  if (!f.parentToolId) return { x: f.x, y: f.y };
  const pl = tools.find((t) => t.id === f.parentToolId)?.placement;
  return pl ? applyAffine(placementToAffine(pl), { x: f.x, y: f.y }) : null;
}

/** The stored (x, y) that puts the feature's centre at `binPos` (its parent's frame when attached). */
export function storedPositionFor(f: Feature, tools: readonly ToolItem[], binPos: Vec2): Vec2 | null {
  if (!f.parentToolId) return { x: round3(binPos.x), y: round3(binPos.y) };
  const pl = tools.find((t) => t.id === f.parentToolId)?.placement;
  if (!pl) return null;
  const local = applyAffine(invertAffine(placementToAffine(pl)), binPos);
  return { x: round3(local.x), y: round3(local.y) };
}

/** The features attached to a tool, in project order. */
export function attachedFeatures(features: readonly Feature[], toolId: string): Feature[] {
  return features.filter((f) => f.parentToolId === toolId);
}

/** Size of a feature's plan-view footprint (mouths, bottoms and the sweep between) in its own frame. */
export function featureFootprintSize(f: Feature): { w: number; h: number; box: BBox } {
  const pts: Vec2[] = [];
  for (const poly of featureLocalGeom(f).footprint) for (const v of poly.outer) pts.push(v);
  const box = bbox(pts.length ? pts : [{ x: 0, y: 0 }]);
  return { w: box.w, h: box.h, box };
}

// ------------------------------------------------------------------------------------------
// A free spot for a new item (pure)
// ------------------------------------------------------------------------------------------

export interface Rect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const hits = (a: Rect, b: Rect): boolean => a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;

/** Everything a new item must keep clear of, as boxes in the bin frame (already grown by the wall). */
export function obstacleBoxes(project: Pick<Project, 'tools' | 'features' | 'regions' | 'bin' | 'kind'>, skipFeatureId?: string): Rect[] {
  const wall = Math.max(0, Number.isFinite(project.bin.wallMm) ? project.bin.wallMm : 0);
  const out: Rect[] = [];
  const grow = (b: BBox, g: number): Rect => ({ minX: b.minX - g, minY: b.minY - g, maxX: b.maxX + g, maxY: b.maxY + g });
  for (const t of project.tools) {
    if (!t.placement) continue;
    const pts = toolFootprint(t).flatMap((p) => p.outer);
    if (pts.length) out.push(grow(bbox(pts), wall));
  }
  for (const f of project.features) {
    if (f.id === skipFeatureId) continue;
    const pts = featureBinGeom(f, project.tools).footprint.flatMap((p) => p.outer);
    if (pts.length) out.push(grow(bbox(pts), wall));
  }
  if (hasFixedGrid(project)) {
    const edge = usableInsetMm(project.bin) + wall;
    for (const r of project.regions) {
      out.push({ minX: r.cell.i0 * 42 - edge, minY: r.cell.j0 * 42 - edge, maxX: (r.cell.i0 + r.cell.nx) * 42 + edge, maxY: (r.cell.j0 + r.cell.ny) * 42 + edge });
    }
  }
  return out;
}

/**
 * A place for a `w` x `h` box (its centre is returned) inside the bin where it touches nothing:
 * the usable area inset by the wall, scanned row by row from the top-left. Null when the bin has
 * no such place.
 */
export function findFreeSpot(size: { w: number; h: number }, bin: Pick<BinSpec, 'unitsX' | 'unitsY' | 'stackingLip' | 'wallMm'>, obstacles: readonly Rect[]): Vec2 | null {
  const inset = usableInsetMm(bin as BinSpec) + Math.max(0, bin.wallMm || 0);
  const W = clampUnits(bin.unitsX) * 42;
  const H = clampUnits(bin.unitsY) * 42;
  const x0 = inset + size.w / 2;
  const x1 = W - inset - size.w / 2;
  const y0 = inset + size.h / 2;
  const y1 = H - inset - size.h / 2;
  if (x1 < x0 - 1e-9 || y1 < y0 - 1e-9) return null;
  const step = Math.max(2, Math.min(size.w, size.h) / 4);
  for (let y = y1; y >= y0 - 1e-9; y -= step) {
    for (let x = x0; x <= x1 + 1e-9; x += step) {
      const box: Rect = { minX: x - size.w / 2, minY: y - size.h / 2, maxX: x + size.w / 2, maxY: y + size.h / 2 };
      if (!obstacles.some((o) => hits(box, o))) return { x: round3(x), y: round3(y) };
    }
  }
  return null;
}

/**
 * Where a new free feature goes, and the grid it needs. In a single holder that has no room the
 * grid grows by one unit (a row on top, or a column on the right, whichever keeps the bin
 * squarer) and the item goes into the new strip; a drawer's grid is fixed, so there the item is
 * put in the middle and `crowded` says so.
 */
export function placeNewFeature(project: Pick<Project, 'tools' | 'features' | 'regions' | 'bin' | 'kind'>, f: Feature): { at: Vec2; units?: { unitsX: number; unitsY: number }; crowded: boolean } {
  const size = featureFootprintSize(f);
  // the footprint need not be centred on the feature's origin (a leaning array)
  const off = { x: (size.box.minX + size.box.maxX) / 2, y: (size.box.minY + size.box.maxY) / 2 };
  const obstacles = obstacleBoxes(project);
  const at = (c: Vec2) => ({ x: round3(c.x - off.x), y: round3(c.y - off.y) });
  const here = findFreeSpot(size, project.bin, obstacles);
  if (here) return { at: at(here), crowded: false };
  if (!hasFixedGrid(project)) {
    const ux = clampUnits(project.bin.unitsX);
    const uy = clampUnits(project.bin.unitsY);
    const grown = ux * 42 >= uy * 42 ? [{ unitsX: ux, unitsY: uy + 1 }, { unitsX: ux + 1, unitsY: uy }] : [{ unitsX: ux + 1, unitsY: uy }, { unitsX: ux, unitsY: uy + 1 }];
    for (let extra = 0; extra < 4; extra++) {
      for (const g of grown) {
        const units = { unitsX: clampUnits(g.unitsX + (g.unitsX > ux ? extra : 0)), unitsY: clampUnits(g.unitsY + (g.unitsY > uy ? extra : 0)) };
        const spot = findFreeSpot(size, { ...project.bin, ...units }, obstacles);
        if (spot) return { at: at(spot), units, crowded: false };
      }
    }
  }
  return { at: at({ x: (clampUnits(project.bin.unitsX) * 42) / 2, y: (clampUnits(project.bin.unitsY) * 42) / 2 }), crowded: true };
}

// ------------------------------------------------------------------------------------------
// Features and their tool (called from the tool actions, inside the tool's own update)
// ------------------------------------------------------------------------------------------

/** Remove every feature whose parent tool no longer exists. Call inside a store update. */
export function dropOrphanFeatures(p: Project): void {
  if (!p.features.some((f) => f.parentToolId)) return;
  const ids = new Set(p.tools.map((t) => t.id));
  if (p.features.every((f) => !f.parentToolId || ids.has(f.parentToolId))) return;
  p.features = p.features.filter((f) => !f.parentToolId || ids.has(f.parentToolId));
}

/** Copies of the features attached to `fromToolId`, attached to `toToolId` (fresh ids, same local pose). */
export function copiesForTool(features: readonly Feature[], fromToolId: string, toToolId: string, newId: () => string = () => crypto.randomUUID()): Feature[] {
  return attachedFeatures(features, fromToolId).map((f) => ({ ...(JSON.parse(JSON.stringify(f)) as Feature), id: newId(), parentToolId: toToolId }));
}

/**
 * The tool's frame was rescaled about its origin by `k` (a new real size, a corrected coin): what
 * is attached to it keeps its place on the tool. Sizes stay as they are. Call inside a store update.
 */
export function scaleAttachedFeatures(p: Project, toolId: string, map: (v: Vec2) => Vec2): void {
  for (const f of p.features) {
    if (f.parentToolId !== toolId) continue;
    const q = map({ x: f.x, y: f.y });
    if (!Number.isFinite(q.x) || !Number.isFinite(q.y)) continue;
    f.x = round3(q.x);
    f.y = round3(q.y);
  }
}

/** Regions only exist in drawer projects: what the planner and the checks should be given. */
export function activeRegions(project: Pick<Project, 'kind' | 'regions'>): GridRegion[] {
  return project.kind === 'drawer' ? project.regions : NO_REGIONS;
}
const NO_REGIONS: GridRegion[] = [];
