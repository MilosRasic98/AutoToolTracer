/**
 * LAYOUT: placing tools on the bin, collecting cutouts in the bin frame, validation, auto-fit.
 *
 * Bin frame: origin at the lower-left corner of the grid footprint (`unitsX*42 x unitsY*42`),
 * x right, y UP. Placement: `p_bin = T(x,y) * R(rotationDeg) * (flipped ? mirrorX : I) * p_local`
 * -> always use `placementToAffine` / `transformProfile` from '@/core/geometry2d'.
 */
import {
  BIN_CLEARANCE_MM,
  BIN_CORNER_RADIUS_MM,
  GRID_PITCH_MM,
  HEIGHT_UNIT_MM,
  LIP_PROFILE,
} from '@/core/constants';
import {
  bbox,
  centroid,
  composeAffine,
  convexHull,
  minAreaRect,
  normalizeAngleDeg,
  normalizeAxisAngleDeg,
  placementToAffine,
  profileToPoly,
  rotationDeg,
  roundedRectRing,
  transformMultiPoly,
  transformPoly,
  transformProfile,
  translation,
  type BBox,
} from '@/core/geometry2d';
import type { BinSpec, Feature, GridRegion, MultiPoly, PlacedCutout, Placement, Poly, ToolItem, Vec2 } from '@/core/types';
import { MAX_GRID_UNITS, MIN_FLOOR_MM, baseTopMm, sanitizeBinSpec, validateRegions } from '@/gridfinity';
import {
  computePocket,
  differencePolys,
  fingerCutoutProfile,
  intersectPolys,
  multiPolyArea,
  offsetPolys,
  unionPolys,
} from '@/outline';
import { MAX_TILT_DEG, featureBinGeom, featureLocalGeom } from './features';

export {
  MAX_FEATURE_COLUMNS,
  MAX_FEATURE_ROWS,
  MAX_SLOTS,
  MAX_TILT_DEG,
  MIN_FEATURE_DEPTH_MM,
  MIN_RECESS_DEPTH_MM,
  convexDistance,
  ellipseRing,
  featureBinGeom,
  featureLocalGeom,
  featureTiltDeg,
  featureToBinAffine,
  hexRing,
  holeArrayLayout,
  squareHoleCornerRadiusMm,
  type FeatureBinGeom,
  type HoleArrayLayout,
} from './features';

/** Areas below this (mm^2) are treated as numerical noise in the checks. */
const AREA_EPS_MM2 = 0.01;
/** Distances are compared with this slack (mm). */
const DIST_EPS_MM = 1e-3;

// ------------------------------------------------------------------------------------------
// Cutouts / footprints
// ------------------------------------------------------------------------------------------

/** The tool's pocket in tool-local mm (memoised in the outline module). */
export function toolPocketLocal(tool: ToolItem): MultiPoly {
  return computePocket(tool.outline, tool.holes, tool.outlineParams);
}

/** Features and drawer regions that the layout functions take into account besides the tools. */
export interface LayoutExtras {
  features?: Feature[];
  regions?: GridRegion[];
}

/**
 * All pocket + finger cutouts of the PLACED tools, transformed to the bin frame, followed by the
 * cutouts of every feature (in order; features whose parent tool is missing / unplaced add none).
 */
export function collectCutouts(tools: ToolItem[], features?: Feature[]): PlacedCutout[] {
  const out: PlacedCutout[] = [];
  for (const tool of tools) out.push(...toolCutouts(tool));
  if (features) for (const f of features) out.push(...featureCutouts(f, tools));
  return out;
}

/**
 * Cutouts of one feature in the bin frame (empty when its parent tool is missing or unplaced).
 * Recess -> one 'label' / 'tray' cut; hole array -> one 'hole' per hole; slot array -> one 'slot'
 * per slot. Leaning cuts carry `bottomOffsetMm` (bin frame). See ./features.ts for the geometry.
 */
export function featureCutouts(feature: Feature, tools: ToolItem[]): PlacedCutout[] {
  return featureBinGeom(feature, tools).cuts.map((c) => ({ ...c }));
}

/**
 * Plan-view shadow of all of a feature's cuts (mouth and bottom sections and the sweep between
 * them), bin frame. Empty when the parent tool is missing or unplaced. Do not mutate the result.
 */
export function featureFootprint(feature: Feature, tools: ToolItem[]): MultiPoly {
  return featureBinGeom(feature, tools).footprint;
}

/** Cutouts of one placed tool in the bin frame (empty if it is not placed). */
export function toolCutouts(tool: ToolItem): PlacedCutout[] {
  if (!tool.placement) return [];
  const m = placementToAffine(tool.placement);
  const out: PlacedCutout[] = [];
  for (const poly of toolPocketLocal(tool)) {
    out.push({
      toolId: tool.id,
      kind: 'pocket',
      profile: transformProfile(m, { kind: 'polygon', poly, smooth: true }),
      depthMm: tool.pocketDepthMm,
    });
  }
  for (const c of tool.fingerCutouts) {
    out.push({
      toolId: tool.id,
      kind: 'finger',
      profile: transformProfile(m, fingerCutoutProfile(c)),
      depthMm: c.depthMm ?? tool.pocketDepthMm,
    });
  }
  return out;
}

function freezeMP(mp: MultiPoly): MultiPoly {
  for (const p of mp) {
    for (const r of [p.outer, ...p.holes]) {
      for (const v of r) Object.freeze(v);
      Object.freeze(r);
    }
    Object.freeze(p.holes);
    Object.freeze(p);
  }
  return Object.freeze(mp) as MultiPoly;
}

const localFootprintCache = new WeakMap<object, WeakMap<object, MultiPoly>>();

/** Pocket united with the finger cutouts, tool-local (memoised on pocket + fingerCutouts identity). */
export function toolFootprintLocal(tool: ToolItem): MultiPoly {
  const pocket = toolPocketLocal(tool);
  let byFingers = localFootprintCache.get(pocket);
  if (!byFingers) {
    byFingers = new WeakMap();
    localFootprintCache.set(pocket, byFingers);
  }
  const hit = byFingers.get(tool.fingerCutouts);
  if (hit) return hit;
  const fingers: MultiPoly = tool.fingerCutouts.map((c) => profileToPoly(fingerCutoutProfile(c)));
  const res = fingers.length ? freezeMP(unionPolys(pocket, fingers)) : pocket;
  byFingers.set(tool.fingerCutouts, res);
  return res;
}

/**
 * The footprint (pocket united with the finger cutouts) of a placed tool in the bin frame
 * (tool-local if it is not placed). Do not mutate the result.
 */
export function toolFootprint(tool: ToolItem): MultiPoly {
  const local = toolFootprintLocal(tool);
  return tool.placement ? transformMultiPoly(placementToAffine(tool.placement), local) : local;
}

function multiBBox(mp: MultiPoly): BBox {
  const pts: Vec2[] = [];
  for (const p of mp) for (const v of p.outer) pts.push(v);
  return bbox(pts);
}

// ------------------------------------------------------------------------------------------
// Bin geometry
// ------------------------------------------------------------------------------------------

/** Inset (mm) of the usable area from the grid footprint edge, per side. */
export function usableInsetMm(bin: BinSpec): number {
  const lip = bin.stackingLip ? Math.max(...LIP_PROFILE.map((s) => s.inset)) : 0;
  return BIN_CLEARANCE_MM + lip;
}

/**
 * Usable area of the bin (bin frame): the bin body (grid footprint inset by 0.25 mm per side,
 * corner radius 3.75 mm) further inset by the stacking-lip depth when the bin has a lip.
 * `extraInsetMm` insets it further (exact inward offset of a rounded rectangle).
 */
export function usableArea(bin: Pick<BinSpec, 'unitsX' | 'unitsY' | 'stackingLip'>, extraInsetMm = 0): Poly {
  const W = bin.unitsX * GRID_PITCH_MM;
  const H = bin.unitsY * GRID_PITCH_MM;
  const lip = bin.stackingLip ? Math.max(...LIP_PROFILE.map((s) => s.inset)) : 0;
  const inset = BIN_CLEARANCE_MM + lip + extraInsetMm;
  const r = Math.max(0, BIN_CORNER_RADIUS_MM - lip - extraInsetMm);
  return { outer: roundedRectRing(W / 2, H / 2, Math.max(0, W - 2 * inset), Math.max(0, H - 2 * inset), r, 0), holes: [] };
}

/** The bin as the gridfinity module will build it (non-finite / out-of-range values replaced). */
function sane(bin: BinSpec): BinSpec {
  return sanitizeBinSpec(bin).bin;
}

/**
 * Material depth available for cutouts above the base (same rule as the bin plan: top face minus
 * `baseTopMm` minus the floor, at least MIN_FLOOR_MM), or null when the height is 'auto'.
 */
export function maxCutoutDepthMm(binIn: BinSpec): number | null {
  const bin = sane(binIn);
  if (typeof bin.heightUnits !== 'number') return null;
  return bin.heightUnits * HEIGHT_UNIT_MM - baseTopMm(bin) - Math.max(MIN_FLOOR_MM, bin.floorMm);
}

// ------------------------------------------------------------------------------------------
// Checks
// ------------------------------------------------------------------------------------------

export interface LayoutIssue {
  severity: 'error' | 'warning';
  kind: 'overlap' | 'thin-wall' | 'outside-bin' | 'near-edge' | 'too-deep' | 'in-region' | 'steep-lean';
  toolIds: string[];
  message: string;
  at?: Vec2;
}

interface CutPoly {
  toolId: string;
  kind: PlacedCutout['kind'];
  poly: Poly;
  box: BBox;
  depth: number;
  /** leaning feature cuts: the mouth section and the full-depth bottom offset (bin frame) */
  mouth?: Poly;
  offset?: Vec2;
}

/**
 * The cut's plan-view shadow when it only matters down to `depth` (a leaning cut swept only to
 * that depth); the cut itself when it is vertical or not deeper than `depth`.
 */
function sweptTo(c: CutPoly, depth: number): CutPoly {
  if (!c.mouth || !c.offset || !(depth < c.depth - 1e-9)) return c;
  const k = Math.max(0, depth) / c.depth;
  const dx = c.offset.x * k;
  const dy = c.offset.y * k;
  const pts: Vec2[] = [];
  for (const p of c.mouth.outer) pts.push(p, { x: p.x + dx, y: p.y + dy });
  const poly: Poly = { outer: convexHull(pts), holes: [] };
  return { ...c, poly, box: bbox(poly.outer) };
}

function boxGap(a: BBox, b: BBox): number {
  const dx = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
  const dy = Math.max(0, a.minY - b.maxY, b.minY - a.maxY);
  return Math.hypot(dx, dy);
}

function segDist(p: Vec2, a: Vec2, b: Vec2): { d: number; q: Vec2 } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const q = { x: a.x + t * dx, y: a.y + t * dy };
  return { d: Math.hypot(p.x - q.x, p.y - q.y), q };
}

/** Min distance between the boundaries of two polygons (vertex-to-edge both ways, pruned to `limit`). */
function boundaryDistance(a: Poly, b: Poly, limit: number): { d: number; at: Vec2 } {
  let best = Infinity;
  let at: Vec2 = { x: 0, y: 0 };
  const ringsA = [a.outer, ...a.holes];
  const ringsB = [b.outer, ...b.holes];
  const pass = (from: Vec2[][], to: Vec2[][], toBox: BBox): void => {
    for (const ring of from) {
      for (const p of ring) {
        if (p.x < toBox.minX - limit || p.x > toBox.maxX + limit || p.y < toBox.minY - limit || p.y > toBox.maxY + limit) continue;
        for (const r2 of to) {
          const n = r2.length;
          for (let i = 0; i < n; i++) {
            const s = segDist(p, r2[i]!, r2[(i + 1) % n]!);
            if (s.d < best) {
              best = s.d;
              at = { x: (p.x + s.q.x) / 2, y: (p.y + s.q.y) / 2 };
            }
          }
        }
      }
    }
  };
  pass(ringsA, ringsB, bbox(b.outer));
  pass(ringsB, ringsA, bbox(a.outer));
  return { d: best, at };
}

function largestPieceCentroid(mp: MultiPoly): Vec2 | undefined {
  let best: Poly | undefined;
  let bestA = -1;
  for (const p of mp) {
    const a = multiPolyArea([p]);
    if (a > bestA) {
      bestA = a;
      best = p;
    }
  }
  return best ? centroid(best.outer) : undefined;
}

function fmt(n: number): string {
  return (Math.round(n * 10) / 10).toString();
}
/** Rounded DOWN to 0.01 (for "only X" values, so they never print as large as the limit). */
function fmtDown(n: number): string {
  return (Math.floor(n * 100 + 1e-9) / 100).toString();
}
/** Rounded UP to 0.01 (for values that exceed a limit). */
function fmtUp(n: number): string {
  return (Math.ceil(n * 100 - 1e-9) / 100).toString();
}
/** A limit as entered (up to 2 decimals). */
function fmtLimit(n: number): string {
  return (Math.round(n * 100) / 100).toString();
}

/** Thin plastic between two tools must cover at least this area (mm^2) to be reported. */
const THIN_AREA_EPS_MM2 = 0.05;

const FEATURE_KINDS: ReadonlySet<PlacedCutout['kind']> = new Set(['label', 'tray', 'hole', 'slot']);
const isFeatureCut = (c: CutPoly): boolean => FEATURE_KINDS.has(c.kind);

/** Pockets of two different tools overlap. */
const toolOverlapRule = (a: CutPoly, b: CutPoly): boolean => a.kind === 'pocket' && b.kind === 'pocket';

/**
 * Overlap rule when at least one side is a feature: a hole / slot / tray overlapping a tool pocket
 * or any cut of another feature, or a label overlapping anything (finger cutouts included) deeper
 * than itself. A finger cutout overlapping a hole / slot / tray is a shared slot and fine.
 */
function featureOverlapRule(a: CutPoly, b: CutPoly): boolean {
  const one = (x: CutPoly, y: CutPoly): boolean =>
    ((x.kind === 'hole' || x.kind === 'slot' || x.kind === 'tray') && (y.kind === 'pocket' || isFeatureCut(y))) ||
    (x.kind === 'label' && y.depth > x.depth + 1e-9);
  return one(a, b) || one(b, a);
}

function cutKindLabel(kind: PlacedCutout['kind']): string {
  switch (kind) {
    case 'pocket':
      return 'pocket';
    case 'finger':
      return 'finger cutout';
    case 'label':
      return 'label recess';
    case 'tray':
      return 'tray';
    case 'hole':
      return 'hole';
    case 'slot':
      return 'slot';
  }
}

/** One checked item: a placed tool or a feature with geometry. */
interface Entity {
  id: string;
  name: string;
  isFeature: boolean;
  cuts: CutPoly[];
  footprint: MultiPoly;
  fpBox: BBox;
}

const featureCutPolyCache = new WeakMap<object, CutPoly[]>();
function featureCutPolys(f: Feature, tools: ToolItem[]): { cuts: CutPoly[]; footprint: MultiPoly } {
  const geom = featureBinGeom(f, tools);
  let cuts = featureCutPolyCache.get(geom);
  if (!cuts) {
    cuts = geom.cuts.map((c, k) => {
      const poly = geom.swept[k]!;
      const cut: CutPoly = { toolId: f.id, kind: c.kind, poly, box: bbox(poly.outer), depth: c.depthMm };
      if (c.bottomOffsetMm) {
        cut.mouth = profileToPoly(c.profile);
        cut.offset = c.bottomOffsetMm;
      }
      return cut;
    });
    featureCutPolyCache.set(geom, cuts);
  }
  return { cuts, footprint: geom.footprint };
}

/** Bin-frame rectangle of a region's cells, grown by `grow` per side. */
function regionRect(r: GridRegion, grow = 0): Poly {
  const x0 = r.cell.i0 * GRID_PITCH_MM - grow;
  const y0 = r.cell.j0 * GRID_PITCH_MM - grow;
  const x1 = (r.cell.i0 + r.cell.nx) * GRID_PITCH_MM + grow;
  const y1 = (r.cell.j0 + r.cell.ny) * GRID_PITCH_MM + grow;
  return { outer: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }], holes: [] };
}

/**
 * Validate the layout: overlaps, thin walls, pockets outside / too close to the edge, too deep.
 *
 * - 'overlap' (warning): pockets of two different tools overlap; or a hole / slot / tray overlaps
 *   a tool pocket or another feature; or a label recess overlaps anything deeper than itself.
 * - 'thin-wall' (warning): there is actual plastic narrower than bin.wallMm between cutouts of
 *   two different items (tools / features): the region within wallMm/2 of both cutouts, minus
 *   everything any footprint removes anyway, is not empty. A finger cutout overlapping another
 *   tool's pocket or finger cutout (or a feature's hole / slot / tray) is a shared slot and fine.
 *   The spacing inside one feature (its own gaps) is never reported.
 * - 'outside-bin' (error) / 'near-edge' (warning): a footprint leaves the usable area / is within
 *   bin.wallMm of its edge.
 * - 'too-deep' (error): a cutout is deeper than the material above the base and floor.
 * - 'in-region' (error) / 'near-edge' (warning), for `extras.regions` (validated and clipped
 *   exactly like the planner does, `validateRegions`): a footprint reaches past
 *   the holder's edge at a region (the region's cells grown by the bin clearance / lip inset, the
 *   same inset the bin edge uses) / comes within bin.wallMm of that edge.
 * - 'steep-lean' (warning): a feature's stored tiltDeg is above MAX_TILT_DEG (45); the cut uses 45.
 * Bin-edge, region and depth checks use a feature's full swept plan-view footprint (mouth, bottom
 * and the sweep between) and its vertical depth. In the pairwise overlap / thin-wall checks a
 * leaning cut is swept only down to the shallower of the two cuts' depths (below that it runs
 * under solid plastic). `toolIds` lists the items involved (tool ids, feature ids).
 * Unplaced tools and features without geometry (missing / unplaced parent) are ignored.
 */
export function checkLayout(tools: ToolItem[], binIn: BinSpec, extras?: LayoutExtras): LayoutIssue[] {
  const bin = sane(binIn);
  const issues: LayoutIssue[] = [];
  const placed = tools.filter((t) => t.placement);
  const wall = bin.wallMm;

  const ents: Entity[] = [];
  for (const t of placed) {
    const footprint = toolFootprint(t);
    const cuts = toolCutouts(t).map((c) => {
      const poly = profileToPoly(c.profile);
      return { toolId: t.id, kind: c.kind, poly, box: bbox(poly.outer), depth: c.depthMm };
    });
    ents.push({ id: t.id, name: `"${t.name || 'tool'}"`, isFeature: false, cuts, footprint, fpBox: multiBBox(footprint) });
  }
  for (const f of extras?.features ?? []) {
    const { cuts, footprint } = featureCutPolys(f, tools);
    if (cuts.length === 0) continue;
    ents.push({ id: f.id, name: `"${f.name || 'feature'}"`, isFeature: true, cuts, footprint, fpBox: multiBBox(footprint) });
  }

  // ---- pairwise: overlap / thin wall ----
  for (let i = 0; i < ents.length; i++) {
    for (let j = i + 1; j < ents.length; j++) {
      const A = ents[i]!;
      const B = ents[j]!;
      if (boxGap(A.fpBox, B.fpBox) >= wall - DIST_EPS_MM) continue;
      const rule = A.isFeature || B.isFeature ? featureOverlapRule : toolOverlapRule;
      let overlapAt: Vec2 | undefined;
      let overlapArea = 0;
      let thin: { d: number; at: Vec2; area: number } | undefined;
      for (const a0 of A.cuts) {
        for (const b0 of B.cuts) {
          if (boxGap(a0.box, b0.box) >= wall - DIST_EPS_MM) continue;
          // a leaning cut only matters down to the shallower of the two depths
          const dMin = Math.min(a0.depth, b0.depth);
          const a = sweptTo(a0, dMin);
          const b = sweptTo(b0, dMin);
          const gap = boxGap(a.box, b.box);
          if (gap >= wall - DIST_EPS_MM) continue;
          const inter = gap > 0 ? [] : intersectPolys([a.poly], [b.poly]);
          const area = multiPolyArea(inter);
          if (area > AREA_EPS_MM2) {
            if (rule(a, b)) {
              overlapArea += area;
              overlapAt ??= largestPieceCentroid(inter);
            }
            continue; // overlapping cutouts never form a thin wall
          }
          const dd = boundaryDistance(a.poly, b.poly, wall);
          if (!(dd.d < wall - DIST_EPS_MM)) continue;
          // is there actual plastic in the narrow gap? (another cutout may remove it anyway)
          const band = intersectPolys(offsetPolys([a.poly], wall / 2), offsetPolys([b.poly], wall / 2));
          const bb = multiBBox(band);
          const removers: MultiPoly = [];
          for (const e of ents) if (boxGap(e.fpBox, bb) <= 0) removers.push(...e.footprint);
          const plastic = differencePolys(band, removers);
          const plasticArea = multiPolyArea(plastic);
          if (plasticArea > THIN_AREA_EPS_MM2 && (!thin || dd.d < thin.d)) thin = { d: dd.d, at: largestPieceCentroid(plastic) ?? dd.at, area: plasticArea };
        }
      }
      if (overlapAt || overlapArea > 0) {
        issues.push({
          severity: 'warning',
          kind: 'overlap',
          toolIds: [A.id, B.id],
          message: `${A.name} and ${B.name} overlap (${fmt(overlapArea)} mm²)`,
          at: overlapAt,
        });
      }
      if (thin) {
        issues.push({
          severity: 'warning',
          kind: 'thin-wall',
          toolIds: [A.id, B.id],
          message: `Thin wall between ${A.name} and ${B.name}: ${fmtDown(thin.d)} mm, less than the ${fmtLimit(wall)} mm minimum`,
          at: thin.at,
        });
      }
    }
  }

  // ---- bin edge ----
  const usable = [usableArea(bin)];
  const inner = [usableArea(bin, wall)];
  for (const e of ents) {
    const fp = e.footprint;
    const outside = differencePolys(fp, usable);
    if (multiPolyArea(outside) > AREA_EPS_MM2) {
      issues.push({
        severity: 'error',
        kind: 'outside-bin',
        toolIds: [e.id],
        message: `${e.name} sticks out of the bin`,
        at: largestPieceCentroid(outside),
      });
      continue;
    }
    if (wall > 0) {
      const near = differencePolys(fp, inner);
      if (multiPolyArea(near) > AREA_EPS_MM2) {
        issues.push({
          severity: 'warning',
          kind: 'near-edge',
          toolIds: [e.id],
          message: `${e.name} is closer than ${fmtLimit(wall)} mm to the bin wall`,
          at: largestPieceCentroid(near),
        });
      }
    }
  }

  // ---- depth ----
  const maxDepth = maxCutoutDepthMm(bin);
  if (maxDepth !== null) {
    for (const e of ents) {
      let worst: CutPoly | undefined;
      for (const c of e.cuts) if (c.depth > maxDepth + 1e-9 && (!worst || c.depth > worst.depth)) worst = c;
      if (worst) {
        const what = e.isFeature ? cutKindLabel(worst.kind) : worst.kind === 'pocket' ? 'pocket' : 'finger cutout';
        issues.push({
          severity: 'error',
          kind: 'too-deep',
          toolIds: [e.id],
          message: `${e.name}: ${what} is ${fmtUp(worst.depth)} mm deep, only ${fmtDown(Math.max(0, maxDepth))} mm available at this bin height`,
          at: centroid(worst.poly.outer),
        });
      }
    }
  }

  // ---- lean steeper than printable ----
  for (const f of extras?.features ?? []) {
    if (f.kind === 'recess' || !(typeof f.tiltDeg === 'number' && f.tiltDeg > MAX_TILT_DEG + 1e-9)) continue;
    const fp = featureBinGeom(f, tools).footprint;
    issues.push({
      severity: 'warning',
      kind: 'steep-lean',
      toolIds: [f.id],
      message: `"${f.name || 'feature'}" leans ${fmt(f.tiltDeg)}°: more than ${MAX_TILT_DEG}° leaves an overhang that sags when printed, so it is cut at ${MAX_TILT_DEG}°. Set the lean to ${MAX_TILT_DEG}° or less.`,
      at: largestPieceCentroid(fp),
    });
  }

  // ---- drawer regions ----
  const regions = validateRegions(extras?.regions, bin.unitsX, bin.unitsY);
  if (regions.length > 0) {
    const inset = usableInsetMm(bin);
    for (const r of regions) {
      const what = r.kind === 'bin' ? `the regular bin "${r.name || 'bin'}"` : `the empty cells "${r.name || 'empty'}"`;
      const hard = [regionRect(r, inset)];
      const soft = wall > 0 ? offsetPolys(hard, wall) : hard;
      const softBox = multiBBox(soft);
      for (const e of ents) {
        if (boxGap(e.fpBox, softBox) > 0) continue;
        const into = intersectPolys(e.footprint, hard);
        if (multiPolyArea(into) > AREA_EPS_MM2) {
          issues.push({
            severity: 'error',
            kind: 'in-region',
            toolIds: [e.id],
            message: `${e.name} reaches into ${what}`,
            at: largestPieceCentroid(into),
          });
          continue;
        }
        if (wall > 0) {
          const near = intersectPolys(e.footprint, soft);
          if (multiPolyArea(near) > AREA_EPS_MM2) {
            issues.push({
              severity: 'warning',
              kind: 'near-edge',
              toolIds: [e.id],
              message: `${e.name} is closer than ${fmtLimit(wall)} mm to ${what}`,
              at: largestPieceCentroid(near),
            });
          }
        }
      }
    }
  }
  return issues;
}

// ------------------------------------------------------------------------------------------
// Fit / arrange
// ------------------------------------------------------------------------------------------

/** Grid units needed for a span, never more than the planner accepts (MAX_GRID_UNITS). */
function unitsFor(sizeMm: number, marginMm: number): number {
  const u = Math.ceil((sizeMm + 2 * marginMm) / GRID_PITCH_MM - 1e-9);
  return Number.isFinite(u) ? Math.min(MAX_GRID_UNITS, Math.max(1, u)) : MAX_GRID_UNITS;
}

/** True if every footprint lies inside the usable area inset by the wall. */
function fitsInside(footprints: MultiPoly[], bin: Pick<BinSpec, 'unitsX' | 'unitsY' | 'stackingLip'>, wall: number): boolean {
  const inner = [usableArea(bin, wall)];
  for (const fp of footprints) if (multiPolyArea(differencePolys(fp, inner)) > AREA_EPS_MM2) return false;
  return true;
}

function shiftMP(mp: MultiPoly, dx: number, dy: number): MultiPoly {
  return transformMultiPoly([1, 0, 0, 1, dx, dy], mp);
}

/**
 * Smallest grid that contains all placed tools with `bin.wallMm` margin, plus the shift to apply
 * to every placement so the tools sit inside it, centred. With no placed tools the current size
 * and a zero shift are returned.
 *
 * `extras.features`: every feature with geometry counts in the extent (its swept footprint). The
 * shift applies to the tools and to FREE features (no parent); features attached to a tool move
 * with their tool. `extras.regions` are ignored (a drawer grid is fixed, not fitted).
 */
export function fitBinToTools(tools: ToolItem[], bin: BinSpec, extras?: LayoutExtras): { unitsX: number; unitsY: number; shift: Vec2 } {
  const footprints = tools.filter((t) => t.placement).map(toolFootprint);
  for (const f of extras?.features ?? []) {
    const fp = featureBinGeom(f, tools).footprint;
    if (fp.length) footprints.push(fp);
  }
  return fitFootprints(footprints, sane(bin));
}

function fitFootprints(footprints: MultiPoly[], bin: BinSpec): { unitsX: number; unitsY: number; shift: Vec2 } {
  const pts: Vec2[] = [];
  for (const fp of footprints) for (const p of fp) for (const v of p.outer) pts.push(v);
  if (pts.length === 0) return { unitsX: bin.unitsX, unitsY: bin.unitsY, shift: { x: 0, y: 0 } };
  const b = bbox(pts);
  const wall = bin.wallMm;
  const margin = usableInsetMm(bin) + wall;
  let ux = unitsFor(b.w, margin);
  let uy = unitsFor(b.h, margin);
  const shiftFor = (): Vec2 => ({
    x: (ux * GRID_PITCH_MM) / 2 - (b.minX + b.maxX) / 2,
    y: (uy * GRID_PITCH_MM) / 2 - (b.minY + b.maxY) / 2,
  });
  // the bounding-box estimate ignores the rounded bin corners: verify exactly, grow if needed
  for (let iter = 0; iter < 4; iter++) {
    const s = shiftFor();
    if (fitsInside(footprints.map((fp) => shiftMP(fp, s.x, s.y)), { unitsX: ux, unitsY: uy, stackingLip: bin.stackingLip }, wall)) break;
    const slackX = ux * GRID_PITCH_MM - 2 * margin - b.w;
    const slackY = uy * GRID_PITCH_MM - 2 * margin - b.h;
    if (slackX <= slackY && ux < MAX_GRID_UNITS) ux++;
    else if (uy < MAX_GRID_UNITS) uy++;
    else if (ux < MAX_GRID_UNITS) ux++;
    else break; // already the largest grid there is: whatever sticks out is reported by checkLayout
  }
  return { unitsX: ux, unitsY: uy, shift: shiftFor() };
}

interface ArrangeItem {
  tool: ToolItem;
  rotationDeg: number;
  flipped: boolean;
  /** footprint at (0,0) with the chosen rotation */
  fp: MultiPoly;
  box: BBox;
}

interface Packed {
  pos: { item: ArrangeItem; x: number; y: number }[];
  w: number;
  h: number;
}

/**
 * Free axis-aligned containers (mm) inside `inner` that avoid every obstacle box: maximal empty
 * rectangles on the grid spanned by the box edges, largest first (ties: lower y, lower x), at
 * most `limit`.
 */
function freeContainers(inner: BBox, obstacles: BBox[], limit = 24): BBox[] {
  const clampX = (v: number): number => Math.min(inner.maxX, Math.max(inner.minX, v));
  const clampY = (v: number): number => Math.min(inner.maxY, Math.max(inner.minY, v));
  const uniq = (vs: number[]): number[] => [...new Set(vs.map((v) => Math.round(v * 1e6) / 1e6))].sort((a, b) => a - b);
  const xs = uniq([inner.minX, inner.maxX, ...obstacles.flatMap((o) => [clampX(o.minX), clampX(o.maxX)])]);
  const ys = uniq([inner.minY, inner.maxY, ...obstacles.flatMap((o) => [clampY(o.minY), clampY(o.maxY)])]);
  const n = xs.length - 1;
  const m = ys.length - 1;
  if (n < 1 || m < 1) return [];
  const S: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let j = 0; j < m; j++) {
    const cy = (ys[j]! + ys[j + 1]!) / 2;
    for (let i = 0; i < n; i++) {
      const cx = (xs[i]! + xs[i + 1]!) / 2;
      const blocked = obstacles.some((o) => cx > o.minX && cx < o.maxX && cy > o.minY && cy < o.maxY) ? 1 : 0;
      S[j + 1]![i + 1] = blocked + S[j]![i + 1]! + S[j + 1]![i]! - S[j]![i]!;
    }
  }
  const count = (i0: number, j0: number, i1: number, j1: number): number =>
    i0 < 0 || j0 < 0 || i1 > n || j1 > m ? 1 : S[j1]![i1]! - S[j0]![i1]! - S[j1]![i0]! + S[j0]![i0]!;
  const out: BBox[] = [];
  for (let j0 = 0; j0 < m; j0++) {
    for (let i0 = 0; i0 < n; i0++) {
      for (let j1 = j0 + 1; j1 <= m; j1++) {
        if (count(i0, j0, i0 + 1, j1) > 0) break;
        for (let i1 = i0 + 1; i1 <= n; i1++) {
          if (count(i0, j0, i1, j1) > 0) break;
          // maximal only: cannot grow by one elementary cell in any direction
          if (count(i0 - 1, j0, i0, j1) === 0 || count(i1, j0, i1 + 1, j1) === 0 || count(i0, j0 - 1, i1, j0) === 0 || count(i0, j1, i1, j1 + 1) === 0) continue;
          out.push({ minX: xs[i0]!, minY: ys[j0]!, maxX: xs[i1]!, maxY: ys[j1]!, w: xs[i1]! - xs[i0]!, h: ys[j1]! - ys[j0]! });
        }
      }
    }
  }
  out.sort((a, b) => b.w * b.h - a.w * a.h || a.minY - b.minY || a.minX - b.minX);
  return out.slice(0, limit);
}

/** Shelf packing (items pre-sorted by height) into rows of at most `maxW`; gaps = `gap`. */
function shelfPack(items: ArrangeItem[], maxW: number, gap: number): Packed {
  const pos: Packed['pos'] = [];
  let x = 0;
  let y = 0;
  let rowH = 0;
  let w = 0;
  for (const it of items) {
    const iw = it.box.w;
    const ih = it.box.h;
    if (x > 0 && x + iw > maxW + 1e-9) {
      y += rowH + gap;
      x = 0;
      rowH = 0;
    }
    pos.push({ item: it, x, y });
    x += iw;
    w = Math.max(w, x);
    x += gap;
    rowH = Math.max(rowH, ih);
  }
  return { pos, w, h: y + rowH };
}

/**
 * A tool's packing footprint, tool-local: its pocket + finger cutouts united with the swept
 * footprints of the features attached to it (those move with the tool).
 */
function packingFootprintLocal(tool: ToolItem, attached: Feature[]): MultiPoly {
  const own = toolFootprintLocal(tool);
  if (attached.length === 0) return own;
  const extra: MultiPoly = [];
  for (const f of attached) {
    const local = featureLocalGeom(f);
    const m = composeAffine(translation(Number.isFinite(f.x) ? f.x : 0, Number.isFinite(f.y) ? f.y : 0), rotationDeg(Number.isFinite(f.rotationDeg) ? f.rotationDeg : 0));
    for (const p of local.footprint) extra.push(transformPoly(m, p));
  }
  return extra.length ? unionPolys(own, extra) : own;
}

/**
 * Pack ALL tools (placed or not) on the bin; returns a placement per tool id.
 *
 * Each tool is aligned to the grid (its minimum-area rectangle axis-aligned, flip state kept), in
 * two variants: every long side along x, or every long side along y (for tall bins). Each variant
 * is shelf-packed in rows (tallest first) with bin.wallMm gaps, for every grid width between "one
 * column" and "one row". A tool is packed together with the features attached to it (their swept
 * footprints are part of its packing footprint).
 *
 * Without obstacles (no regions, no free features): the most compact candidate that fits the
 * CURRENT bin wins and is centred in it (fewest cells, then squarer, then wider, then long sides
 * along x). If none fits, the most compact candidate overall is centred in its own grid (call
 * fitBinToTools afterwards to resize the bin; the shift will then be ~0).
 *
 * With obstacles (`extras.regions`, validated like the planner does, and FREE features, which are
 * never moved): the free space is the usable area inset by bin.wallMm minus every obstacle grown
 * by bin.wallMm (regions also by the bin-edge inset), split into maximal free rectangles.
 * 1. All tools together: the most compact candidate that fits one free rectangle (largest first),
 *    centred in it.
 * 2. Otherwise, greedily: fill the largest free rectangle with as many tools as fit (smallest
 *    footprints first), treat them as obstacles, repeat. Tools that fit nowhere are LEFT OUT of the
 *    result (no placement returned for them): the caller keeps them where they were (or unplaced)
 *    and checkLayout reports whatever still collides.
 * Deterministic. The bin is sanitised first.
 */
export function autoArrange(tools: ToolItem[], binIn: BinSpec, extras?: LayoutExtras): Record<string, Placement> {
  const bin = sane(binIn);
  const wall = bin.wallMm;
  const gap = wall + 0.05;
  const margin = usableInsetMm(bin) + wall + 0.025;
  const result: Record<string, Placement> = {};
  const features = extras?.features ?? [];
  const toolIds = new Set(tools.map((t) => t.id));
  const attachedTo = new Map<string, Feature[]>();
  for (const f of features) {
    if (f.parentToolId && toolIds.has(f.parentToolId)) {
      const list = attachedTo.get(f.parentToolId) ?? [];
      list.push(f);
      attachedTo.set(f.parentToolId, list);
    }
  }
  const localFp = new Map(tools.map((t) => [t.id, packingFootprintLocal(t, attachedTo.get(t.id) ?? [])]));

  interface Cand {
    ux: number;
    uy: number;
    packed: Packed;
    orient: number;
  }
  const itemsByOrient: ArrangeItem[][] = [];
  for (const orient of [0, 1]) {
    const items: ArrangeItem[] = tools.map((tool) => {
      const flipped = tool.placement?.flipped ?? false;
      const r0 = longSideAlongXRotation(tool, flipped);
      const rotationDeg = orient === 0 ? r0 : normalizeAngleDeg(r0 + 90) || 0;
      const fp = transformMultiPoly(placementToAffine({ x: 0, y: 0, rotationDeg, flipped }), localFp.get(tool.id)!);
      return { tool, rotationDeg, flipped, fp, box: multiBBox(fp) };
    });
    const valid = items.filter((it) => Number.isFinite(it.box.w) && it.box.w > 0);
    if (orient === 0) for (const it of items) if (!valid.includes(it)) result[it.tool.id] = { x: 0, y: 0, rotationDeg: it.rotationDeg, flipped: it.flipped };
    valid.sort((a, b) => b.box.h - a.box.h || b.box.w - a.box.w || (a.tool.id < b.tool.id ? -1 : a.tool.id > b.tool.id ? 1 : 0));
    itemsByOrient.push(valid);
  }

  const score = (c: Cand): number[] => [c.ux * c.uy, Math.max(c.ux, c.uy), -c.ux, c.orient];
  const cmp = (a: Cand, b: Cand): number => {
    const sa = score(a);
    const sb = score(b);
    for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return sa[i]! - sb[i]!;
    return 0;
  };
  /** Packing candidates for a subset of the tools (all when null), most compact first. */
  const candidates = (subset: Set<string> | null, extraWidths: number[] = []): Cand[] => {
    const cands: Cand[] = [];
    itemsByOrient.forEach((all, orient) => {
      const valid = subset ? all.filter((it) => subset.has(it.tool.id)) : all;
      if (valid.length === 0) return;
      const maxItemW = Math.max(...valid.map((it) => it.box.w));
      const rowW = valid.reduce((acc, it) => acc + it.box.w, 0) + gap * (valid.length - 1);
      const uxMin = unitsFor(maxItemW, margin);
      const uxMax = Math.max(uxMin, unitsFor(rowW, margin));
      for (let ux = uxMin; ux <= uxMax; ux++) {
        const packed = shelfPack(valid, ux * GRID_PITCH_MM - 2 * margin, gap);
        cands.push({ ux, uy: unitsFor(packed.h, margin), packed, orient });
      }
      for (const w of extraWidths) {
        if (w < maxItemW) continue;
        const packed = shelfPack(valid, w, gap);
        cands.push({ ux: unitsFor(packed.w, margin), uy: unitsFor(packed.h, margin), packed, orient });
      }
    });
    return cands.sort(cmp);
  };

  /** Placements + bin-frame footprints of a candidate whose packed box starts at (ox, oy). */
  const placeAt = (c: Cand, ox: number, oy: number): { placements: Record<string, Placement>; fps: MultiPoly[] } => {
    const placements: Record<string, Placement> = {};
    const fps: MultiPoly[] = [];
    for (const { item, x, y } of c.packed.pos) {
      const dx = ox + x - item.box.minX;
      const dy = oy + y - item.box.minY;
      placements[item.tool.id] = { x: dx, y: dy, rotationDeg: item.rotationDeg, flipped: item.flipped };
      fps.push(shiftMP(item.fp, dx, dy));
    }
    return { placements, fps };
  };
  const place = (c: Cand, gridX: number, gridY: number): { placements: Record<string, Placement>; fps: MultiPoly[] } =>
    placeAt(c, (gridX * GRID_PITCH_MM - c.packed.w) / 2, (gridY * GRID_PITCH_MM - c.packed.h) / 2);

  if (itemsByOrient.every((v) => v.length === 0)) return result;

  // ---- obstacles: regions and free features ----
  const obstacles: Poly[] = [];
  const regions = validateRegions(extras?.regions, bin.unitsX, bin.unitsY);
  const inset = usableInsetMm(bin);
  for (const r of regions) obstacles.push(regionRect(r, inset + wall));
  for (const f of features) {
    if (f.parentToolId) continue; // attached: moves with its tool (or has no geometry)
    const fp = featureBinGeom(f, tools).footprint;
    if (fp.length) obstacles.push(...(wall > 0 ? offsetPolys(fp, wall) : fp));
  }

  if (obstacles.length === 0) {
    const ordered = candidates(null);
    // 1) the most compact arrangement that fits the current bin, centred in it
    for (const c of ordered) {
      if (c.ux > bin.unitsX || c.uy > bin.unitsY) continue;
      const { placements, fps } = place(c, bin.unitsX, bin.unitsY);
      if (fitsInside(fps, bin, wall)) return Object.assign(result, placements);
    }
    // 2) otherwise the most compact arrangement overall, centred in its own (possibly grown) grid
    for (const c of ordered) {
      for (let grow = 0; grow < 3; grow++) {
        const gx = c.ux + grow;
        const gy = c.uy + grow;
        const { placements, fps } = place(c, gx, gy);
        if (fitsInside(fps, { unitsX: gx, unitsY: gy, stackingLip: bin.stackingLip }, wall)) return Object.assign(result, placements);
      }
    }
    return Object.assign(result, place(ordered[0]!, ordered[0]!.ux, ordered[0]!.uy).placements);
  }

  const innerBox = bbox(usableArea(bin, wall).outer);
  const SLACK = 0.025;
  const clear = (fps: MultiPoly[], obst: Poly[]): boolean => {
    if (!fitsInside(fps, bin, wall)) return false;
    for (const fp of fps) {
      const fb = multiBBox(fp);
      for (const o of obst) {
        if (boxGap(fb, bbox(o.outer)) > 0) continue;
        if (multiPolyArea(intersectPolys(fp, [o])) > AREA_EPS_MM2) return false;
      }
    }
    return true;
  };
  /** Most compact candidate of `subset` that fits one of the free containers, centred in it. */
  const tryFit = (subset: Set<string> | null, containers: BBox[], obst: Poly[]): { placements: Record<string, Placement>; fps: MultiPoly[] } | null => {
    const ordered = candidates(subset, containers.map((k) => k.w - 2 * SLACK));
    for (const k of containers) {
      const cw = k.w - 2 * SLACK;
      const ch = k.h - 2 * SLACK;
      for (const c of ordered) {
        if (c.packed.w > cw + 1e-9 || c.packed.h > ch + 1e-9) continue;
        const got = placeAt(c, k.minX + (k.w - c.packed.w) / 2, k.minY + (k.h - c.packed.h) / 2);
        if (clear(got.fps, obst)) return got;
      }
    }
    return null;
  };

  // 1) everything in one free rectangle
  const all = tryFit(null, freeContainers(innerBox, obstacles.map((o) => bbox(o.outer))), obstacles);
  if (all) return Object.assign(result, all.placements);

  // 2) greedy: as many tools as fit, rectangle by rectangle; the rest are left out
  const area = new Map(itemsByOrient[0]!.map((it) => [it.tool.id, multiPolyArea(it.fp)]));
  let remaining = [...area.keys()].sort((a, b) => area.get(a)! - area.get(b)! || (a < b ? -1 : a > b ? 1 : 0));
  const obst = [...obstacles];
  for (let guard = 0; remaining.length > 0 && guard < tools.length; guard++) {
    const containers = freeContainers(innerBox, obst.map((o) => bbox(o.outer)));
    let got: { placements: Record<string, Placement>; fps: MultiPoly[] } | null = null;
    for (let k = remaining.length; k >= 1 && !got; k--) got = tryFit(new Set(remaining.slice(0, k)), containers, obst);
    if (!got) break;
    Object.assign(result, got.placements);
    for (const fp of got.fps) obst.push(...(wall > 0 ? offsetPolys(fp, wall) : fp));
    remaining = remaining.filter((id) => !(id in got!.placements));
  }
  return result;
}

// ------------------------------------------------------------------------------------------
// Rotation helpers
// ------------------------------------------------------------------------------------------

/**
 * Snap an angle to multiples of `stepDeg` when within `toleranceDeg` of one (default: always snap,
 * i.e. tolerance = stepDeg / 2). Returns `deg` unchanged when it is not close to a multiple or
 * `stepDeg` <= 0. The result is not wrapped (snapping 359 to 15 deg steps gives 360).
 */
export function snapRotationDeg(deg: number, stepDeg: number, toleranceDeg?: number): number {
  if (!(stepDeg > 0) || !Number.isFinite(deg)) return deg;
  const tol = toleranceDeg ?? stepDeg / 2;
  const snapped = Math.round(deg / stepDeg) * stepDeg;
  if (Math.abs(snapped - deg) <= tol + 1e-9) return snapped === 0 ? 0 : snapped;
  return deg;
}

/** Rotation that puts the long side of the tool's min-area rect along the bin x axis, in (-90, 90]. */
function longSideAlongXRotation(tool: ToolItem, flipped: boolean): number {
  const rect = minAreaRect(tool.outline);
  // the rect's long side points along rot + a in the bin frame (a mirror maps axis angle a -> -a)
  const a = flipped ? -rect.rotationDeg : rect.rotationDeg;
  return normalizeAxisAngleDeg(-a);
}

/**
 * The rotation nearest to the tool's current rotation at which its minimum-area rectangle is
 * axis-aligned in the bin frame (backs the UI's "auto-align" button). Respects the flip state.
 * Result in (-180, 180]; continuity with the current rotation is kept (difference <= 45 deg).
 */
export function alignToGridRotationDeg(tool: ToolItem): number {
  const cur = tool.placement?.rotationDeg ?? 0;
  const flipped = tool.placement?.flipped ?? false;
  const rect = minAreaRect(tool.outline);
  const a = flipped ? -rect.rotationDeg : rect.rotationDeg;
  const k = Math.round((cur + a) / 90);
  const n = normalizeAngleDeg(k * 90 - a);
  return n === 0 ? 0 : n;
}
