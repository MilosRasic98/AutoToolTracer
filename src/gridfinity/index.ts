/**
 * GRIDFINITY: bin spec + placed cutouts -> printable pieces as backend-independent `PlanOp`s.
 *
 * Dimensions live in '@/core/constants'. Bin frame: origin at the lower-left corner of the grid
 * footprint, z = 0 at the very bottom of the feet. Each `BinPiece` has its ops in PIECE-LOCAL
 * coordinates (origin = the piece's lower-left grid corner, `p_piece = p_bin - originMm`).
 *
 * ================================ OP SEQUENCE OF A PIECE ================================
 * (H = plan.heightMm, W x D = piece body size = n*42 - 0.5, body centre (nx*21, ny*21))
 * ALL 'add' ops come first, then ALL 'cut' ops, so "union of all adds minus union of all cuts"
 * is exactly equal to executing the ops one by one.
 *
 *  adds, per grid cell (row-major: j outer, i inner), cell centre (cx, cy) = ((i+.5)*42, (j+.5)*42):
 *    1. loft  RR(35.6 sq, r 0.8) @ z 0      -> RR(37.2 sq, r 1.6) @ z 0.8
 *    2. prism RR(37.2 sq, r 1.6)              z 0.8 .. 2.6
 *    3. loft  RR(37.2 sq, r 1.6) @ z 2.6    -> RR(41.5 sq, r 3.75) @ z 4.75
 *  then
 *    4. prism body RR(W x D, r 3.75)          z 4.75 .. H
 *    5. (lip)  prism RR(W x D, r 3.75)        z H .. H + LIP_TOP (3.9)
 *  cuts:
 *    6. (lip)  loft  inner(2.6) @ H        -> inner(1.9) @ H + 0.7
 *              prism inner(1.9)               H + 0.7 .. H + 2.5
 *              loft  inner(1.9) @ H + 2.5  -> inner(0.5) @ H + 3.9
 *              prism inner(0.5)               H + 3.9 .. H + 3.9 + 1
 *       where inner(d) = RR(W - 2d x D - 2d, r 3.75 - d) centred on the body.
 *    7. per cell, per hole (HOLE_OFFSETS_MM order): magnet circle r 3.25, z -1 .. 2.4
 *    8. per cell, per hole: screw circle r 1.5, z -1 .. 6
 *    9. per cutout touching the piece (input order): prism(profile - origin), z H - depth .. top + 1
 *       (top = H, or H + 3.9 with a lip). A leaning cutout (`bottomOffsetMm`, lean clamped to 45
 *       degrees) is a sheared prism from profile + offset at z0 = H - depth up to H + 0.01 (section
 *       at the top face exactly `profile`), followed by a VERTICAL prism of `profile` from H to the
 *       overshoot top, so the lean never cuts into the stacking lip.
 * Regular bins (GridRegion kind 'bin') use the same ops 1-8 and then the compartment cuts of
 * ./standardBin (all cuts, after all adds).
 *
 * ================================ DRAWERS (regions) ================================
 * Without regions the plan is exactly the classic one (ids "piece-i-j", names "bin-kofN", no
 * `kind`). With regions: cells in a region are not holder; holder cells are every other cell
 * (coverage 'full'), or ('used-cells') the bounding rectangles of the clusters of cells that a
 * cutout grown by wall + 0.25 mm clearance (+ 2.6 mm lip depth) touches, merged while they
 * overlap or share an edge, minus region cells. Seams: 'avoid-cutouts' uses at most the balanced
 * count + 1 pieces per axis (irregular sets: at most 2 more pieces than 'balanced', else the
 * fewest pieces with seam cost as the tie-break). The holder
 * cells are split into rectangles by ./cells (`decomposeCells`); holder pieces are named
 * "holder-kofN" (id "holder-i-j"), bins "bin-<region name>" (+ "-kofN" if a bin region exceeds the
 * piece cap; id "bin-<region id>[-i-j]"), and every piece has `kind` (+ `regionId` for bins).
 * Holder pieces come first (row-major), then the bins in region order.
 * ======================================================================================
 */
import {
  BASE_PROFILE_HEIGHT_MM,
  BASE_PROFILE_SECTIONS,
  BIN_CLEARANCE_MM,
  BIN_CORNER_RADIUS_MM,
  GRID_PITCH_MM,
  HEIGHT_UNIT_MM,
  HOLE_OFFSETS_MM,
  LIP_DEPTH_MM,
  LIP_PROFILE,
  MAGNET_HOLE_DEPTH_MM,
  MAGNET_HOLE_DIAMETER_MM,
  SCREW_HOLE_DEPTH_MM,
  SCREW_HOLE_DIAMETER_MM,
} from '@/core/constants';
import { DEFAULT_BIN_SPEC } from '@/core/defaults';
import { degToRad, pointInRing, profileToPoly, signedArea, transformProfile, translation } from '@/core/geometry2d';
import type { BinPiece, BinPlan, BinSpec, GridRegion, PlacedCutout, PlanOp, Profile2D, Ring, RoundedRectProfile, Vec2 } from '@/core/types';
import { balancedSplit, decomposeCells, type CellRect, type SeamCosts } from './cells';
import { compartmentCuts, sanitizeBinParams, type BinGeometry } from './standardBin';

export { balancedSplit, cheapestSplit, clearDecomposeCache, decomposeCells, type CellRect, type SeamCosts, type SeamMode } from './cells';
export { compartmentCuts, compartmentSize, sanitizeBinParams, MIN_BIN_WALL_MM, MIN_COMPARTMENT_MM, type BinGeometry } from './standardBin';

/** How far every cut prism extends past the surface it opens on (top face / lip top / z = 0). */
export const CUT_OVERSHOOT_MM = 1;
/**
 * Width of the flat left at the top of the stacking lip instead of LIP_PROFILE's zero-width
 * knife edge. The upper 45 degree chamfer is simply truncated where its inset reaches this value,
 * so the lip top sits at 4.4 - 0.5 = 3.9 mm above the body top. Truncation only removes material
 * from the tip, so stacking compatibility is unchanged.
 */
export const LIP_TIP_FLAT_MM = 0.5;
/** Height of the (truncated) lip top above the bin body top face: 3.9 mm. */
export const LIP_TOP_MM = LIP_PROFILE[LIP_PROFILE.length - 1]!.z - LIP_TIP_FLAT_MM;

const EPS = 1e-9;

/**
 * Effective minimum floor (mm of solid material between the deepest pocket floor and the top of
 * the feet / screw holes). Thinner floors make the pocket floor coincide with the underside of the
 * bridge between feet (z = 4.75) or with the screw-hole tops (z = 6) and open holes through the
 * bin. 0.8 mm = 4 layers at 0.2 mm.
 */
export const MIN_FLOOR_MM = 0.8;
/** Largest height 'auto' will pick (and the largest numeric height accepted): 30 units = 210 mm. */
export const MAX_HEIGHT_UNITS = 30;
/**
 * Largest accepted grid size per axis: 30 units = 1.26 m. This is THE limit shared by the planner,
 * the layout helpers (fit / arrange) and every UI input, so that what the canvas draws, what
 * "Fit bin" proposes and what gets exported can never disagree.
 */
export const MAX_GRID_UNITS = 30;

/** Lowest allowed z of any pocket floor minus floorMm: top of the feet, or the screw-hole top. */
export function baseTopMm(bin: Pick<BinSpec, 'screwHoles'>): number {
  return bin.screwHoles ? Math.max(BASE_PROFILE_HEIGHT_MM, SCREW_HOLE_DEPTH_MM) : BASE_PROFILE_HEIGHT_MM;
}

/**
 * Sanitise every field of a BinSpec: non-finite numbers -> the default from '@/core/defaults',
 * out-of-range values -> clamped, integers rounded. Pushes one human-readable warning per value
 * that was replaced. Never mutates the input.
 */
export function sanitizeBinSpec(bin: BinSpec): { bin: BinSpec; warnings: string[] } {
  const warnings: string[] = [];
  const d = DEFAULT_BIN_SPEC;
  const num = (label: string, v: unknown, def: number, min: number, max: number, int: 'round' | 'floor' | null): number => {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      warnings.push(`Invalid ${label} (${String(v)}); using the default ${def}.`);
      return def;
    }
    let x = int === 'round' ? Math.round(v) : int === 'floor' ? Math.floor(v + EPS) : v;
    if (x < min || x > max) {
      const c = Math.min(max, Math.max(min, x));
      warnings.push(`${label} ${fmt(v)} is out of range (${min}..${max}); using ${fmt(c)}.`);
      x = c;
    } else if (int && x !== v) {
      warnings.push(`${label} ${fmt(v)} is not a whole number; using ${x}.`);
    }
    return x;
  };
  let heightUnits: number | 'auto';
  if (bin.heightUnits === 'auto') heightUnits = 'auto';
  else if (typeof bin.heightUnits === 'number' && Number.isFinite(bin.heightUnits)) {
    heightUnits = num('Bin height (units)', bin.heightUnits, 3, 1, MAX_HEIGHT_UNITS, 'round');
  } else {
    warnings.push(`Invalid bin height (${String(bin.heightUnits)}); using 'auto'.`);
    heightUnits = 'auto';
  }
  let floorMm = num('Floor thickness (mm)', bin.floorMm, d.floorMm, 0, 100, null);
  if (floorMm < MIN_FLOOR_MM) {
    warnings.push(`Floor thickness ${fmt(floorMm)} mm is too thin to print without holes; using the minimum ${MIN_FLOOR_MM} mm.`);
    floorMm = MIN_FLOOR_MM;
  }
  const bedIn = bin.bedSizeMm ?? d.bedSizeMm;
  const out: BinSpec = {
    unitsX: num('Bin width (units)', bin.unitsX, d.unitsX, 1, MAX_GRID_UNITS, 'round'),
    unitsY: num('Bin depth (units)', bin.unitsY, d.unitsY, 1, MAX_GRID_UNITS, 'round'),
    heightUnits,
    floorMm,
    wallMm: num('Wall thickness (mm)', bin.wallMm, d.wallMm, 0, 100, null),
    stackingLip: !!bin.stackingLip,
    magnetHoles: !!bin.magnetHoles,
    screwHoles: !!bin.screwHoles,
    bedSizeMm: {
      x: num('Bed size X (mm)', bedIn.x, d.bedSizeMm.x, 1, 10000, null),
      y: num('Bed size Y (mm)', bedIn.y, d.bedSizeMm.y, 1, 10000, null),
    },
    maxPieceUnitsX: num('Max piece width (units)', bin.maxPieceUnitsX, d.maxPieceUnitsX, 1, MAX_GRID_UNITS, 'floor'),
    maxPieceUnitsY: num('Max piece depth (units)', bin.maxPieceUnitsY, d.maxPieceUnitsY, 1, MAX_GRID_UNITS, 'floor'),
    coverage: bin.coverage === 'full' || bin.coverage === 'used-cells' ? bin.coverage : d.coverage,
    seams: bin.seams === 'balanced' || bin.seams === 'avoid-cutouts' ? bin.seams : d.seams,
  };
  return { bin: out, warnings };
}

/** Per-axis piece cap: min(maxPieceUnits, floor((bed + 0.5) / 42)), at least 1. */
export function pieceCapUnits(maxPieceUnits: number, bedMm: number): number {
  return Math.max(1, Math.min(maxPieceUnits, Math.floor((bedMm + 2 * BIN_CLEARANCE_MM) / GRID_PITCH_MM + EPS)));
}

/** Height (units) 'auto' needs for the deepest cutout, before the MAX_HEIGHT_UNITS cap. */
function autoHeightUnits(bin: BinSpec, cutouts: PlacedCutout[]): number {
  let deepest = 0;
  for (const c of cutouts) if (Number.isFinite(c.depthMm) && c.depthMm > deepest) deepest = c.depthMm;
  const needed = baseTopMm(bin) + bin.floorMm + deepest;
  return Math.max(1, Math.ceil(needed / HEIGHT_UNIT_MM - EPS));
}

/** Resolve `bin.heightUnits` ('auto' = the smallest height that fits the deepest cutout + floor). */
export function resolveHeightUnits(bin: BinSpec, cutouts: PlacedCutout[]): number {
  const b = sanitizeBinSpec(bin).bin;
  if (typeof b.heightUnits === 'number') return b.heightUnits;
  return Math.min(MAX_HEIGHT_UNITS, autoHeightUnits(b, cutouts));
}

const finiteOr = (v: number, def: number): number => (Number.isFinite(v) ? v : def);

/**
 * Split a `unitsX x unitsY` grid into pieces of at most `maxX x maxY` units, along grid lines.
 * Fewest pieces, balanced sizes. Order: row-major from the lower-left (j outer, i inner).
 * Non-finite arguments fall back to the defaults (use `sanitizeBinSpec` for warnings).
 */
export function splitGrid(
  unitsX: number,
  unitsY: number,
  maxX: number,
  maxY: number,
): { i0: number; j0: number; nx: number; ny: number }[] {
  const d = DEFAULT_BIN_SPEC;
  const ux = Math.min(MAX_GRID_UNITS, Math.max(1, Math.round(finiteOr(unitsX, d.unitsX))));
  const uy = Math.min(MAX_GRID_UNITS, Math.max(1, Math.round(finiteOr(unitsY, d.unitsY))));
  const xs = balancedSplit(ux, Math.max(1, Math.floor(finiteOr(maxX, d.maxPieceUnitsX))));
  const ys = balancedSplit(uy, Math.max(1, Math.floor(finiteOr(maxY, d.maxPieceUnitsY))));
  const out: { i0: number; j0: number; nx: number; ny: number }[] = [];
  let j0 = 0;
  for (const ny of ys) {
    let i0 = 0;
    for (const nx of xs) {
      out.push({ i0, j0, nx, ny });
      i0 += nx;
    }
    j0 += ny;
  }
  return out;
}

/**
 * Validate / normalise a cutout profile: rounded rects get |w|, |h| and r clamped to
 * [0, min(w, h) / 2] (exactly what the ring builder cuts), circles |r|. Returns null (with a
 * reason) for non-finite values or zero area, so the plan, the bbox test and both kernels agree.
 */
export function normalizeProfile(p: Profile2D): { profile: Profile2D } | { reason: string } {
  const fin = (...v: number[]) => v.every(Number.isFinite);
  switch (p.kind) {
    case 'circle': {
      if (!fin(p.cx, p.cy, p.r)) return { reason: 'non-finite circle' };
      const r = Math.abs(p.r);
      if (r <= EPS) return { reason: 'zero-size circle' };
      return { profile: r === p.r ? { ...p } : { ...p, r } };
    }
    case 'roundedRect': {
      if (!fin(p.cx, p.cy, p.w, p.h, p.r, p.rotationDeg)) return { reason: 'non-finite rectangle' };
      const w = Math.abs(p.w);
      const h = Math.abs(p.h);
      if (w <= EPS || h <= EPS) return { reason: 'zero-size rectangle' };
      const r = Math.max(0, Math.min(p.r, w / 2, h / 2));
      return { profile: { ...p, w, h, r } };
    }
    case 'polygon': {
      const rings = [p.poly.outer, ...p.poly.holes];
      if (p.poly.outer.length < 3) return { reason: 'polygon with fewer than 3 points' };
      for (const ring of rings) for (const q of ring) if (!fin(q.x, q.y)) return { reason: 'non-finite polygon point' };
      if (!(Math.abs(signedArea(p.poly.outer)) > 1e-6)) return { reason: 'zero-area polygon' };
      return { profile: p };
    }
  }
}

function rr(cx: number, cy: number, w: number, h: number, r: number): RoundedRectProfile {
  return { kind: 'roundedRect', cx, cy, w, h, r, rotationDeg: 0 };
}

/** Conservative axis-aligned bounding box of a profile. */
export function profileBBox(p: Profile2D): { minX: number; minY: number; maxX: number; maxY: number } {
  switch (p.kind) {
    case 'circle':
      return { minX: p.cx - Math.abs(p.r), minY: p.cy - Math.abs(p.r), maxX: p.cx + Math.abs(p.r), maxY: p.cy + Math.abs(p.r) };
    case 'roundedRect': {
      const a = degToRad(p.rotationDeg);
      const c = Math.abs(Math.cos(a));
      const s = Math.abs(Math.sin(a));
      const hw = Math.abs(p.w) / 2;
      const hh = Math.abs(p.h) / 2;
      const hx = hw * c + hh * s;
      const hy = hw * s + hh * c;
      return { minX: p.cx - hx, minY: p.cy - hy, maxX: p.cx + hx, maxY: p.cy + hy };
    }
    case 'polygon': {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const q of p.poly.outer) {
        if (q.x < minX) minX = q.x;
        if (q.y < minY) minY = q.y;
        if (q.x > maxX) maxX = q.x;
        if (q.y > maxY) maxY = q.y;
      }
      return { minX, minY, maxX, maxY };
    }
  }
}

/**
 * Translate a profile by (dx, dy). Analytic profiles keep every other field bit-for-bit
 * (`transformProfile` would recompute rotationDeg through atan2 and add float noise).
 */
export function translateProfile(p: Profile2D, dx: number, dy: number): Profile2D {
  if (p.kind === 'polygon') return transformProfile(translation(dx, dy), p);
  return { ...p, cx: p.cx + dx, cy: p.cy + dy };
}

function fmt(n: number): string {
  return String(Math.round(n * 100) / 100);
}


// ------------------------------------------------------------------------------------------
// drawer helpers
// ------------------------------------------------------------------------------------------

/** Steepest lean accepted (degrees from vertical); steeper `bottomOffsetMm` is scaled down with a warning. */
export const MAX_LEAN_DEG = 45;
const MAX_LEAN_TAN = 1;
/**
 * A leaning cut is sheared only up to the top face (+ this overlap with its vertical mouth prism,
 * drift <= 0.01 mm at 45 degrees); above it the mouth goes straight up through the overshoot.
 */
export const LEAN_TOP_OVERLAP_MM = 0.01;

/** 'auto' height in a drawer (regions given) when there is no cutout to size it from: 3 units = 21 mm. */
export const DRAWER_DEFAULT_HEIGHT_UNITS = 3;

const KIND_LABEL: Record<PlacedCutout['kind'], string> = {
  pocket: 'Pocket',
  finger: 'Finger cutout',
  label: 'Label recess',
  tray: 'Tray',
  hole: 'Hole',
  slot: 'Slot',
};
const KIND_PLURAL: Record<PlacedCutout['kind'], string> = {
  pocket: 'pockets',
  finger: 'finger cutouts',
  label: 'label recesses',
  tray: 'trays',
  hole: 'holes',
  slot: 'slots',
};

function cutoutLabel(c: PlacedCutout, idx: number): string {
  // pockets / finger cutouts keep their historical wording
  if (c.kind === 'pocket' || c.kind === 'finger' || !(c.kind in KIND_LABEL)) {
    return `${c.kind === 'pocket' ? 'Pocket' : 'Finger cutout'} ${idx + 1} (tool ${c.toolId})`;
  }
  return `${KIND_LABEL[c.kind]} ${idx + 1} (feature ${c.toolId})`;
}

/**
 * Validate drawer regions against a ux x uy grid: whole cells (rounded), clipped to the grid,
 * regions overlapping an earlier region dropped, bad kinds dropped. Returns sanitised copies.
 */
export function validateRegions(regions: GridRegion[] | undefined, ux: number, uy: number, warnings: string[] = []): GridRegion[] {
  const out: GridRegion[] = [];
  const taken: (number | null)[][] = Array.from({ length: uy }, () => Array.from({ length: ux }, () => null));
  (regions ?? []).forEach((r, k) => {
    const name = r && typeof r.name === 'string' && r.name.trim() ? r.name.trim() : `region ${k + 1}`;
    const label = `Region "${name}"`;
    if (!r || (r.kind !== 'bin' && r.kind !== 'empty')) {
      warnings.push(`${label} has an unknown kind (${String(r?.kind)}); region ignored.`);
      return;
    }
    const c = r.cell;
    if (!c || ![c.i0, c.j0, c.nx, c.ny].every((v) => typeof v === 'number' && Number.isFinite(v))) {
      warnings.push(`${label} has invalid cells; region ignored.`);
      return;
    }
    let i0 = Math.round(c.i0);
    let j0 = Math.round(c.j0);
    let i1 = i0 + Math.round(c.nx);
    let j1 = j0 + Math.round(c.ny);
    if (i1 <= i0 || j1 <= j0) {
      warnings.push(`${label} covers no cells; region ignored.`);
      return;
    }
    const ci0 = Math.max(0, i0), cj0 = Math.max(0, j0), ci1 = Math.min(ux, i1), cj1 = Math.min(uy, j1);
    if (ci1 <= ci0 || cj1 <= cj0) {
      warnings.push(`${label} lies outside the ${ux} x ${uy} grid; region ignored.`);
      return;
    }
    if (ci0 !== i0 || cj0 !== j0 || ci1 !== i1 || cj1 !== j1) {
      warnings.push(`${label} extends past the ${ux} x ${uy} grid; clipped to ${ci1 - ci0} x ${cj1 - cj0} cells.`);
    }
    [i0, j0, i1, j1] = [ci0, cj0, ci1, cj1];
    for (let j = j0; j < j1; j++)
      for (let i = i0; i < i1; i++) {
        const t = taken[j]![i];
        if (t !== null && t !== undefined) {
          warnings.push(`${label} overlaps region "${out[t]!.name}"; region ignored.`);
          return;
        }
      }
    for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) taken[j]![i] = out.length;
    out.push({ ...r, name, cell: { i0, j0, nx: i1 - i0, ny: j1 - j0 }, ...(r.bin ? { bin: { ...r.bin } } : {}) });
  });
  return out;
}

/** Does segment ab intersect the axis-aligned rectangle (Liang-Barsky)? */
function segmentHitsRect(a: Vec2, b: Vec2, x0: number, y0: number, x1: number, y1: number): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-15) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return clip(-dx, a.x - x0) && clip(dx, x1 - a.x) && clip(-dy, a.y - y0) && clip(dy, y1 - a.y) && t0 <= t1;
}

/** Does the closed ring (as a filled region) intersect the rectangle? */
function ringHitsRect(ring: Ring, x0: number, y0: number, x1: number, y1: number): boolean {
  for (let k = 0; k < ring.length; k++) if (segmentHitsRect(ring[k]!, ring[(k + 1) % ring.length]!, x0, y0, x1, y1)) return true;
  return pointInRing({ x: (x0 + x1) / 2, y: (y0 + y1) / 2 }, ring);
}

/** Inside intervals (y ranges) of a ring on the vertical line x = X (even-odd). */
function ringIntervalsAtX(ring: Ring, X: number): [number, number][] {
  const ys: number[] = [];
  for (let k = 0; k < ring.length; k++) {
    const a = ring[k]!;
    const b = ring[(k + 1) % ring.length]!;
    if (a.x > X !== b.x > X) ys.push(a.y + ((X - a.x) * (b.y - a.y)) / (b.x - a.x));
  }
  ys.sort((p, q) => p - q);
  const out: [number, number][] = [];
  for (let k = 0; k + 1 < ys.length; k += 2) out.push([ys[k]!, ys[k + 1]!]);
  return out;
}

function unionIntervals(iv: [number, number][]): [number, number][] {
  iv.sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [a, b] of iv) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

interface Box2 {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface EffectiveCutout {
  idx: number;
  c: PlacedCutout;
  profile: Profile2D;
  depth: number;
  /** horizontal offset of the section at the bottom of the cut (already scaled); null = vertical */
  off: Vec2 | null;
  /** swept bounding box over the whole op (z0 .. cut top) */
  box: Box2;
  /** sampled outer rings of the swept cross-sections within the body (bin frame), lazily built */
  rings?: Ring[];
  skip?: boolean;
}

function sweptRings(e: EffectiveCutout): Ring[] {
  if (e.rings) return e.rings;
  const base = profileToPoly(e.profile, 0.05).outer;
  const rings: Ring[] = [base];
  if (e.off) {
    const n = Math.min(32, Math.max(1, Math.ceil(Math.hypot(e.off.x, e.off.y) / 0.5)));
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      rings.push(base.map((q) => ({ x: q.x + e.off!.x * t, y: q.y + e.off!.y * t })));
    }
  }
  e.rings = rings;
  return rings;
}

function boxUnion(a: Box2, b: Box2): Box2 {
  return { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) };
}

/**
 * Seam costs for 'avoid-cutouts': for every interior grid line, per cell it crosses, the length
 * (mm) of that line segment that runs through a cutout or within `gap` of one (sampled at offsets
 * -gap .. +gap, every <= 0.5 mm).
 */
export function seamCosts(ux: number, uy: number, cutRings: { rings: Ring[]; box: Box2 }[], gap: number): SeamCosts {
  const P = GRID_PITCH_MM;
  const n = Math.max(1, Math.ceil((2 * gap) / 0.5));
  const offsets = Array.from({ length: n + 1 }, (_, k) => -gap + (2 * gap * k) / n);
  const lineCost = (X: number, swap: boolean, cells: number): number[] => {
    const iv: [number, number][] = [];
    for (const c of cutRings) {
      const lo = swap ? c.box.minY : c.box.minX;
      const hi = swap ? c.box.maxY : c.box.maxX;
      if (hi < X - gap || lo > X + gap) continue;
      for (const r0 of c.rings) {
        const r = swap ? r0.map((q) => ({ x: q.y, y: q.x })) : r0;
        for (const dx of offsets) iv.push(...ringIntervalsAtX(r, X + dx));
      }
    }
    const u = unionIntervals(iv);
    return Array.from({ length: cells }, (_, j) => {
      const a = j * P;
      const b = (j + 1) * P;
      let len = 0;
      for (const [p, q] of u) len += Math.max(0, Math.min(b, q) - Math.max(a, p));
      return len;
    });
  };
  const v = Array.from({ length: ux + 1 }, (_, x) => (x > 0 && x < ux ? lineCost(x * P, false, uy) : Array.from({ length: uy }, () => 0)));
  const h = Array.from({ length: uy + 1 }, (_, y) => (y > 0 && y < uy ? lineCost(y * P, true, ux) : Array.from({ length: ux }, () => 0)));
  return { v, h };
}

/**
 * 'used-cells' blocks: bounding rectangles of the 4-connected clusters of `used`, merged while
 * any two overlap or share an edge (corner contact does not merge).
 */
export function usedBlocks(used: boolean[][], ux: number, uy: number): CellRect[] {
  const seen = used.map((r) => r.map(() => false));
  let rects: CellRect[] = [];
  for (let j = 0; j < uy; j++)
    for (let i = 0; i < ux; i++) {
      if (!used[j]?.[i] || seen[j]![i]) continue;
      let i0 = i, i1 = i, j0 = j, j1 = j;
      const stack: [number, number][] = [[i, j]];
      seen[j]![i] = true;
      while (stack.length) {
        const [a, b] = stack.pop()!;
        i0 = Math.min(i0, a); i1 = Math.max(i1, a); j0 = Math.min(j0, b); j1 = Math.max(j1, b);
        for (const [x, y] of [[a + 1, b], [a - 1, b], [a, b + 1], [a, b - 1]] as const)
          if (x >= 0 && y >= 0 && x < ux && y < uy && used[y]![x] && !seen[y]![x]) {
            seen[y]![x] = true;
            stack.push([x, y]);
          }
      }
      rects.push({ i0, j0, nx: i1 - i0 + 1, ny: j1 - j0 + 1 });
    }
  const touch = (a: CellRect, b: CellRect) => {
    const ox = Math.min(a.i0 + a.nx, b.i0 + b.nx) - Math.max(a.i0, b.i0);
    const oy = Math.min(a.j0 + a.ny, b.j0 + b.ny) - Math.max(a.j0, b.j0);
    return (ox >= 0 && oy > 0) || (ox > 0 && oy >= 0);
  };
  for (let changed = true; changed; ) {
    changed = false;
    outer: for (let a = 0; a < rects.length; a++)
      for (let b = a + 1; b < rects.length; b++) {
        const A = rects[a]!, B = rects[b]!;
        if (!touch(A, B)) continue;
        const i0 = Math.min(A.i0, B.i0), j0 = Math.min(A.j0, B.j0);
        rects[a] = { i0, j0, nx: Math.max(A.i0 + A.nx, B.i0 + B.nx) - i0, ny: Math.max(A.j0 + A.ny, B.j0 + B.ny) - j0 };
        rects = rects.filter((_, k) => k !== b);
        changed = true;
        break outer;
      }
  }
  return rects;
}

/** URL/file-friendly short form of a region name. */
function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

// ------------------------------------------------------------------------------------------
// plan
// ------------------------------------------------------------------------------------------

/**
 * Build the full plan: every printable piece with its ordered add / cut operations.
 * `regions` (drawer regions: regular bins, empty cells) take their cells out of the tool holder.
 */
export function buildBinPlan(binIn: BinSpec, cutouts: PlacedCutout[], regionsIn?: GridRegion[]): BinPlan {
  return planInternal(binIn, cutouts, regionsIn).plan;
}

/**
 * A cutout near a seam between two holder pieces. 'crosses' = the cut continues across the seam
 * into the next piece (by design for tools longer than a piece; show as information); 'crowds' =
 * it stays on one side but comes within wall + clearance (+ lip depth) of the seam, leaving a thin
 * wall at the piece face (show as a warning). Never part of `plan.warnings`.
 */
export interface SeamNote {
  /** id of the tool or feature (`PlacedCutout.toolId`) */
  ownerId: string;
  kind: 'crosses' | 'crowds';
  message: string;
  /** axis 'x' = the vertical grid line x = positionMm; 'y' = the horizontal line y = positionMm */
  seam: { axis: 'x' | 'y'; positionMm: number; pieces: [string, string] };
}

/** Seam notes of the plan `buildBinPlan(bin, cutouts, regions)` would build: one per owner and seam. */
export function seamNotes(binIn: BinSpec, cutouts: PlacedCutout[], regionsIn?: GridRegion[]): SeamNote[] {
  return planInternal(binIn, cutouts, regionsIn).notes;
}

function planInternal(binIn: BinSpec, cutouts: PlacedCutout[], regionsIn: GridRegion[] | undefined): { plan: BinPlan; notes: SeamNote[] } {
  const { bin, warnings } = sanitizeBinSpec(binIn);
  const drawer = (regionsIn?.length ?? 0) > 0;
  const regions = drawer ? validateRegions(regionsIn, bin.unitsX, bin.unitsY, warnings) : [];
  const hasBins = regions.some((r) => r.kind === 'bin');

  let heightUnits: number;
  if (typeof bin.heightUnits === 'number') heightUnits = bin.heightUnits;
  else {
    const need = autoHeightUnits(bin, cutouts);
    heightUnits = Math.min(MAX_HEIGHT_UNITS, need);
    if (need > MAX_HEIGHT_UNITS) {
      warnings.push(`The deepest cutout needs a ${need}-unit bin; the automatic height is capped at ${MAX_HEIGHT_UNITS} units (${MAX_HEIGHT_UNITS * HEIGHT_UNIT_MM} mm).`);
    }
    if (drawer) {
      const anyCut = cutouts.some((c) => Number.isFinite(c.depthMm) && c.depthMm > 0);
      const D = DRAWER_DEFAULT_HEIGHT_UNITS;
      if (!anyCut && heightUnits < D) {
        warnings.push(`No cutouts to size the automatic height from; using ${D} units (${D * HEIGHT_UNIT_MM} mm). Set the height to change it.`);
        heightUnits = D;
      } else if (hasBins && heightUnits < D) {
        warnings.push(`Automatic height raised from ${heightUnits} to ${D} units (${D * HEIGHT_UNIT_MM} mm) so the regular bins have room inside.`);
        heightUnits = D;
      }
    }
  }
  const H = heightUnits * HEIGHT_UNIT_MM;
  const floorMm = bin.floorMm;
  const minFloorZ = baseTopMm(bin) + floorMm;
  const maxDepth = H - minFloorZ;
  const topZ = bin.stackingLip ? H + LIP_TOP_MM : H;
  const cutTopZ = topZ + CUT_OVERSHOOT_MM;

  // ---- cutouts: validate, clamp once (so each warning appears once) ----
  // hole / slot warnings are merged per feature and kind (an array can have dozens of holes)
  const grouped = new Map<string, { at: number; n: number; c: PlacedCutout; idx: number; make: (subject: string, plural: boolean) => string }>();
  const warnCut = (c: PlacedCutout, idx: number, type: string, make: (subject: string, plural: boolean) => string) => {
    if (c.kind === 'hole' || c.kind === 'slot') {
      const k = `${c.toolId}|${c.kind}|${type}`;
      const g = grouped.get(k);
      if (g) g.n++;
      else {
        grouped.set(k, { at: warnings.length, n: 1, c, idx, make });
        warnings.push('');
      }
      return;
    }
    warnings.push(make(cutoutLabel(c, idx), false));
  };
  const effective: EffectiveCutout[] = [];
  const binW = bin.unitsX * GRID_PITCH_MM - BIN_CLEARANCE_MM;
  const binD = bin.unitsY * GRID_PITCH_MM - BIN_CLEARANCE_MM;
  cutouts.forEach((c, idx) => {
    if (!Number.isFinite(c.depthMm) || c.depthMm <= 0) {
      warnCut(c, idx, 'nodepth', (l) => `${l} has no depth (${String(c.depthMm)} mm); cutout skipped.`);
      return;
    }
    const norm = normalizeProfile(c.profile);
    if ('reason' in norm) {
      warnCut(c, idx, 'invalid', (l) => `${l}: invalid outline (${norm.reason}); cutout skipped.`);
      return;
    }
    let off: Vec2 | null = null;
    const bo = c.bottomOffsetMm;
    if (bo && (bo.x !== 0 || bo.y !== 0)) {
      if (!Number.isFinite(bo.x) || !Number.isFinite(bo.y)) {
        warnCut(c, idx, 'badoffset', (l) => `${l}: invalid lean (non-finite bottom offset); cut vertically.`);
      } else off = { x: bo.x, y: bo.y };
    }
    // steeper than 45 degrees from vertical prints as an overhang: clamp the lean, keep its direction
    if (off) {
      const len = Math.hypot(off.x, off.y);
      if (len > c.depthMm * MAX_LEAN_TAN + EPS) {
        const deg = (Math.atan(len / c.depthMm) * 180) / Math.PI;
        warnCut(c, idx, 'lean', (l, plural) =>
          plural
            ? `${l} lean more than ${MAX_LEAN_DEG} degrees from vertical (steeper leans print as overhangs); clamped to ${MAX_LEAN_DEG} degrees.`
            : `${l} leans ${fmt(deg)} degrees from vertical; steeper than ${MAX_LEAN_DEG} degrees prints as an overhang, so the lean is clamped to ${MAX_LEAN_DEG} degrees.`,
        );
        const k = (c.depthMm * MAX_LEAN_TAN) / len;
        off = { x: off.x * k, y: off.y * k };
      }
    }
    let depth = c.depthMm;
    if (depth > maxDepth + EPS) {
      if (maxDepth <= EPS) {
        warnCut(c, idx, 'noroom', (l) =>
          `${l}: the ${fmt(H)} mm bin has no room for a pocket above the ${fmt(floorMm)} mm floor; cutout skipped. Increase the bin height.`,
        );
        return;
      }
      const d0 = depth;
      warnCut(c, idx, 'clamped', (l, plural) =>
        plural
          ? `${l} are deeper than the ${fmt(H)} mm bin allows with a ${fmt(floorMm)} mm floor; depths clamped to ${fmt(maxDepth)} mm.`
          : `${l} is ${fmt(d0)} mm deep, but the ${fmt(H)} mm bin only allows ${fmt(maxDepth)} mm with a ${fmt(floorMm)} mm floor; depth clamped to ${fmt(maxDepth)} mm.`,
      );
      // keep the lean angle: the bottom offset shrinks with the depth
      if (off) off = { x: (off.x * maxDepth) / depth, y: (off.y * maxDepth) / depth };
      depth = maxDepth;
    }
    // swept extent: from the bottom section (profile + off) to the mouth (profile); above the top
    // face the cut is vertical (the LEAN_TOP_OVERLAP_MM drift is negligible and included)
    let box: Box2 = profileBBox(norm.profile);
    if (off) {
      const b = box;
      const k = -LEAN_TOP_OVERLAP_MM / depth;
      box = boxUnion(
        { minX: b.minX + off.x, minY: b.minY + off.y, maxX: b.maxX + off.x, maxY: b.maxY + off.y },
        { minX: b.minX + off.x * k, minY: b.minY + off.y * k, maxX: b.maxX + off.x * k, maxY: b.maxY + off.y * k },
      );
      box = boxUnion(box, b);
    }
    if (box.maxX <= BIN_CLEARANCE_MM || box.minX >= binW || box.maxY <= BIN_CLEARANCE_MM || box.minY >= binD) {
      warnCut(c, idx, 'outside', (l, plural) => `${l} ${plural ? 'lie' : 'lies'} entirely outside the bin; cutout skipped.`);
      return;
    }
    effective.push({ idx, c, profile: norm.profile, depth, off, box });
  });

  const capX = pieceCapUnits(bin.maxPieceUnitsX, bin.bedSizeMm.x);
  const capY = pieceCapUnits(bin.maxPieceUnitsY, bin.bedSizeMm.y);
  for (const [axis, bed] of [['X', bin.bedSizeMm.x], ['Y', bin.bedSizeMm.y]] as const) {
    if (GRID_PITCH_MM - 2 * BIN_CLEARANCE_MM > bed + EPS) {
      warnings.push(`The print bed (${fmt(bed)} mm in ${axis}) is smaller than a single 41.5 mm grid unit; pieces will not fit.`);
    }
  }
  const P = GRID_PITCH_MM;
  const ux = bin.unitsX;
  const uy = bin.unitsY;

  /** usable inset at a piece edge: body clearance + wall (+ the lip's 2.6 mm depth) */
  const edgeMarginMm = BIN_CLEARANCE_MM + bin.wallMm + (bin.stackingLip ? LIP_DEPTH_MM : 0);

  // ---- holder cells ----
  const regionAt: number[][] = Array.from({ length: uy }, () => Array.from({ length: ux }, () => -1));
  regions.forEach((r, k) => {
    for (let j = r.cell.j0; j < r.cell.j0 + r.cell.ny; j++) for (let i = r.cell.i0; i < r.cell.i0 + r.cell.nx; i++) regionAt[j]![i] = k;
  });
  /** cells whose square (shrunk by `shrinkMm`, grown by `growMm`) the cutout's swept section touches */
  const touchedCells = (e: EffectiveCutout, growMm: number, shrinkMm: number): [number, number][] => {
    const out: [number, number][] = [];
    const g = growMm - shrinkMm;
    const i0 = Math.max(0, Math.floor((e.box.minX - growMm) / P));
    const i1 = Math.min(ux - 1, Math.floor((e.box.maxX + growMm) / P));
    const j0 = Math.max(0, Math.floor((e.box.minY - growMm) / P));
    const j1 = Math.min(uy - 1, Math.floor((e.box.maxY + growMm) / P));
    const rings = sweptRings(e);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const x0 = i * P - g, y0 = j * P - g, x1 = (i + 1) * P + g, y1 = (j + 1) * P + g;
        if (rings.some((r) => ringHitsRect(r, x0, y0, x1, y1))) out.push([i, j]);
      }
    return out;
  };
  const holder: boolean[][] = Array.from({ length: uy }, (_, j) => Array.from({ length: ux }, (_, i) => regionAt[j]![i]! < 0));
  if (bin.coverage === 'used-cells') {
    for (const row of holder) row.fill(false);
    // a printed piece must keep its full wall (and lip) around every cut: grow by wall + body
    // clearance (+ lip depth)
    const used: boolean[][] = Array.from({ length: uy }, () => Array.from({ length: ux }, () => false));
    for (const e of effective) for (const [i, j] of touchedCells(e, edgeMarginMm, 0)) if (regionAt[j]![i]! < 0) used[j]![i] = true;
    // compact blocks, not a cell-exact silhouette: each 4-connected cluster of used cells grows to
    // its bounding rectangle; rectangles that overlap or share an edge merge (until stable); the
    // holder is their union minus region cells (a region inside a rectangle leaves an L-shape)
    for (const r of usedBlocks(used, ux, uy))
      for (let j = r.j0; j < r.j0 + r.ny; j++) for (let i = r.i0; i < r.i0 + r.nx; i++) if (regionAt[j]![i]! < 0) holder[j]![i] = true;
  }
  if (drawer || bin.coverage === 'used-cells') {
    const describe = (k: number) => `${regions[k]!.kind === 'bin' ? 'the bin' : 'the empty area'} "${regions[k]!.name}"`;
    for (const e of effective) {
      const hit = touchedCells(e, 0, BIN_CLEARANCE_MM);
      const regs = [...new Set(hit.map(([i, j]) => regionAt[j]![i]!).filter((k) => k >= 0))];
      const onHolder = hit.some(([i, j]) => holder[j]![i]);
      const where = regs.map(describe).join(' and ');
      if (!onHolder && hit.length > 0) {
        e.skip = true;
        warnCut(e.c, e.idx, 'onregion', (l, plural) =>
          regs.length ? `${l} ${plural ? 'lie' : 'lies'} on ${where}, not on the tool holder; cutout skipped.` : `${l} ${plural ? 'lie' : 'lies'} outside the tool holder; cutout skipped.`,
        );
      } else if (regs.length) {
        warnCut(e.c, e.idx, 'overregion', (l, plural) =>
          `${l} ${plural ? 'reach' : 'reaches'} into ${where}; ${plural ? 'they are' : 'it is'} only cut into the tool holder, so the part over the region is missing.`,
        );
      }
    }
  }

  for (const g of grouped.values()) {
    const subject = g.n === 1 ? cutoutLabel(g.c, g.idx) : `${g.n} ${KIND_PLURAL[g.c.kind]} of feature ${g.c.toolId}`;
    warnings[g.at] = g.make(subject, g.n > 1);
  }

  // ---- holder decomposition ----
  const fullGrid = holder.every((row) => row.every(Boolean));
  let rects: CellRect[];
  if (fullGrid && bin.seams === 'balanced') rects = splitGrid(ux, uy, capX, capY);
  else {
    let costs: SeamCosts | undefined;
    if (bin.seams === 'avoid-cutouts') {
      const live = effective.filter((e) => !e.skip).map((e) => ({ rings: sweptRings(e), box: e.box }));
      costs = seamCosts(ux, uy, live, edgeMarginMm);
    }
    rects = decomposeCells(holder, ux, uy, capX, capY, bin.seams, costs);
  }

  // ---- seams that a cutout crosses or crowds: one note per owner (tool / feature) and seam ----
  const pieceName = (k: number) => (drawer ? `holder-${k + 1}of${rects.length}` : `bin-${k + 1}of${rects.length}`);
  const seams: { x0: number; y0: number; x1: number; y1: number; axis: 'x' | 'y'; pos: number; pieces: [string, string] }[] = [];
  rects.forEach((a, ka) =>
    rects.forEach((b, kb) => {
      if (a.i0 + a.nx === b.i0) {
        const y0 = Math.max(a.j0, b.j0), y1 = Math.min(a.j0 + a.ny, b.j0 + b.ny);
        if (y1 > y0) seams.push({ x0: b.i0 * P, y0: y0 * P, x1: b.i0 * P, y1: y1 * P, axis: 'x', pos: b.i0 * P, pieces: [pieceName(ka), pieceName(kb)] });
      }
      if (a.j0 + a.ny === b.j0) {
        const x0 = Math.max(a.i0, b.i0), x1 = Math.min(a.i0 + a.nx, b.i0 + b.nx);
        if (x1 > x0) seams.push({ x0: x0 * P, y0: b.j0 * P, x1: x1 * P, y1: b.j0 * P, axis: 'y', pos: b.j0 * P, pieces: [pieceName(ka), pieceName(kb)] });
      }
    }),
  );
  const notes: SeamNote[] = [];
  if (seams.length) {
    const byKey = new Map<string, { c: PlacedCutout; seam: number; cross: boolean }>();
    const m = edgeMarginMm;
    for (const e of effective) {
      if (e.skip) continue;
      const rings = sweptRings(e);
      seams.forEach((sm, k) => {
        if (e.box.maxX < sm.x0 - m || e.box.minX > sm.x1 + m || e.box.maxY < sm.y0 - m || e.box.minY > sm.y1 + m) return;
        if (!rings.some((r) => ringHitsRect(r, sm.x0 - m, sm.y0 - m, sm.x1 + m, sm.y1 + m))) return;
        const cross = rings.some((r) => ringHitsRect(r, sm.x0 - 1e-6, sm.y0 - 1e-6, sm.x1 + 1e-6, sm.y1 + 1e-6));
        const key = `${e.c.toolId}|${k}`;
        const g = byKey.get(key);
        if (g) g.cross ||= cross;
        else byKey.set(key, { c: e.c, seam: k, cross });
      });
    }
    for (const g of byKey.values()) {
      const sm = seams[g.seam]!;
      const tool = g.c.kind === 'pocket' || g.c.kind === 'finger';
      const subject = tool ? `Tool ${g.c.toolId}` : `Feature ${g.c.toolId}`;
      const where = `the seam between ${sm.pieces[0]} and ${sm.pieces[1]} (${sm.axis} = ${fmt(sm.pos)} mm)`;
      notes.push({
        ownerId: g.c.toolId,
        kind: g.cross ? 'crosses' : 'crowds',
        message: g.cross
          ? `${subject} runs across ${where}.`
          : `${subject} is within ${fmt(m)} mm of ${where}: thin wall at the piece face.`,
        seam: { axis: sm.axis, positionMm: sm.pos, pieces: [...sm.pieces] },
      });
    }
  }

  if (rects.length === 0 && bin.coverage === 'used-cells' && regionAt.some((row) => row.some((k) => k < 0))) {
    warnings.push(
      effective.some((e) => !e.skip)
        ? "No cutout touches a holder cell; with coverage 'used-cells' no tool holder is printed."
        : "There are no cutouts; with coverage 'used-cells' no tool holder is printed.",
    );
  }

  const sec = BASE_PROFILE_SECTIONS;
  /** ops 1-8 of a piece covering nx x ny cells (piece-local) */
  const baseOps = (nx: number, ny: number): { adds: PlanOp[]; cuts: PlanOp[]; W: number; D: number; bcx: number; bcy: number } => {
    const W = nx * P - 2 * BIN_CLEARANCE_MM;
    const D = ny * P - 2 * BIN_CLEARANCE_MM;
    const bcx = (nx * P) / 2;
    const bcy = (ny * P) / 2;
    const adds: PlanOp[] = [];
    const cuts: PlanOp[] = [];
    // feet
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const cx = (i + 0.5) * P;
        const cy = (j + 0.5) * P;
        const s = sec.map((q) => rr(cx, cy, q.size, q.size, q.radius));
        adds.push({ type: 'loft', mode: 'add', bottom: s[0]!, top: s[1]!, z0: sec[0]!.z, z1: sec[1]!.z });
        adds.push({ type: 'prism', mode: 'add', profile: s[1]!, z0: sec[1]!.z, z1: sec[2]!.z });
        adds.push({ type: 'loft', mode: 'add', bottom: s[2]!, top: s[3]!, z0: sec[2]!.z, z1: sec[3]!.z });
      }
    }
    // body
    adds.push({ type: 'prism', mode: 'add', profile: rr(bcx, bcy, W, D, BIN_CORNER_RADIUS_MM), z0: BASE_PROFILE_HEIGHT_MM, z1: H });
    // stacking lip
    if (bin.stackingLip) {
      adds.push({ type: 'prism', mode: 'add', profile: rr(bcx, bcy, W, D, BIN_CORNER_RADIUS_MM), z0: H, z1: H + LIP_TOP_MM });
      const inner = (d: number): RoundedRectProfile => rr(bcx, bcy, W - 2 * d, D - 2 * d, BIN_CORNER_RADIUS_MM - d);
      const L = LIP_PROFILE;
      cuts.push({ type: 'loft', mode: 'cut', bottom: inner(L[0]!.inset), top: inner(L[1]!.inset), z0: H + L[0]!.z, z1: H + L[1]!.z });
      cuts.push({ type: 'prism', mode: 'cut', profile: inner(L[1]!.inset), z0: H + L[1]!.z, z1: H + L[2]!.z });
      cuts.push({ type: 'loft', mode: 'cut', bottom: inner(L[2]!.inset), top: inner(LIP_TIP_FLAT_MM), z0: H + L[2]!.z, z1: H + LIP_TOP_MM });
      cuts.push({ type: 'prism', mode: 'cut', profile: inner(LIP_TIP_FLAT_MM), z0: H + LIP_TOP_MM, z1: cutTopZ });
    }
    // magnet / screw holes
    const holes = (diameter: number, depth: number): void => {
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          for (const o of HOLE_OFFSETS_MM) {
            cuts.push({
              type: 'prism',
              mode: 'cut',
              profile: { kind: 'circle', cx: (i + 0.5) * P + o.x, cy: (j + 0.5) * P + o.y, r: diameter / 2 },
              z0: -CUT_OVERSHOOT_MM,
              z1: depth,
            });
          }
        }
      }
    };
    if (bin.magnetHoles) holes(MAGNET_HOLE_DIAMETER_MM, MAGNET_HOLE_DEPTH_MM);
    if (bin.screwHoles) holes(SCREW_HOLE_DIAMETER_MM, SCREW_HOLE_DEPTH_MM);
    return { adds, cuts, W, D, bcx, bcy };
  };

  const pieces: BinPiece[] = rects.map((cell, k) => {
    const ox = cell.i0 * P;
    const oy = cell.j0 * P;
    const { adds, cuts, W, D } = baseOps(cell.nx, cell.ny);
    // cutouts (bin frame -> piece frame); keep analytic profiles analytic
    const bodyMinX = ox + BIN_CLEARANCE_MM;
    const bodyMinY = oy + BIN_CLEARANCE_MM;
    const bodyMaxX = bodyMinX + W;
    const bodyMaxY = bodyMinY + D;
    for (const e of effective) {
      if (e.skip) continue;
      const b = e.box;
      if (b.maxX <= bodyMinX || b.minX >= bodyMaxX || b.maxY <= bodyMinY || b.minY >= bodyMaxY) continue;
      const z0 = H - e.depth;
      if (!e.off) {
        cuts.push({ type: 'prism', mode: 'cut', profile: translateProfile(e.profile, -ox, -oy), z0, z1: cutTopZ });
      } else {
        // leaning part up to the top face (overlapping the mouth prism by LEAN_TOP_OVERLAP_MM so the
        // two cut tools never meet in a coincident face), then the mouth straight up through the
        // overshoot so the lean never reaches into the stacking lip
        const zt = H + LEAN_TOP_OVERLAP_MM;
        const f = (zt - z0) / e.depth;
        cuts.push({
          type: 'prism',
          mode: 'cut',
          profile: translateProfile(e.profile, e.off.x - ox, e.off.y - oy),
          z0,
          z1: zt,
          shearMm: { x: -e.off.x * f, y: -e.off.y * f },
        });
        cuts.push({ type: 'prism', mode: 'cut', profile: translateProfile(e.profile, -ox, -oy), z0: H, z1: cutTopZ });
      }
    }
    const piece: BinPiece = {
      id: drawer ? `holder-${cell.i0}-${cell.j0}` : `piece-${cell.i0}-${cell.j0}`,
      name: drawer ? `holder-${k + 1}of${rects.length}` : `bin-${k + 1}of${rects.length}`,
      cell: { ...cell },
      originMm: { x: ox, y: oy },
      sizeMm: { x: W, y: D, z: topZ },
      ops: [...adds, ...cuts],
    };
    if (drawer) piece.kind = 'holder';
    return piece;
  });

  // ---- regular bins ----
  const usedNames = new Set<string>(pieces.map((p) => p.name));
  const unique = (base: string) => {
    let n = base;
    for (let k = 2; usedNames.has(n); k++) n = `${base}-${k}`;
    usedNames.add(n);
    return n;
  };
  for (const r of regions) {
    if (r.kind !== 'bin') continue;
    const xs = balancedSplit(r.cell.nx, capX);
    const ys = balancedSplit(r.cell.ny, capY);
    const n = xs.length * ys.length;
    const label = `Bin "${r.name}"`;
    if (n > 1) {
      warnings.push(`${label} (${r.cell.nx} x ${r.cell.ny}) is larger than the ${capX} x ${capY} piece limit; printed as ${n} separate bins.`);
    }
    const base = slug(r.name) || slug(r.id) || 'bin';
    const binWarnings = new Set<string>();
    let k = 0;
    let j0 = r.cell.j0;
    for (const ny of ys) {
      let i0 = r.cell.i0;
      for (const nx of xs) {
        k++;
        const { adds, cuts, W, D, bcx, bcy } = baseOps(nx, ny);
        const g: BinGeometry = { W, D, cx: bcx, cy: bcy, H, cutTopZ, lip: bin.stackingLip, minFloorTopMm: baseTopMm(bin) + MIN_FLOOR_MM };
        // compartments are shared out in proportion to the split
        const params = r.bin && n > 1
          ? {
              ...r.bin,
              compartmentsX: Math.max(1, Math.round((r.bin.compartmentsX * nx) / r.cell.nx)),
              compartmentsY: Math.max(1, Math.round((r.bin.compartmentsY * ny) / r.cell.ny)),
            }
          : r.bin;
        const w: string[] = [];
        const { p, cavity } = sanitizeBinParams(params, g, label, w);
        for (const m of w) binWarnings.add(m);
        if (cavity) cuts.push(...compartmentCuts(p, g));
        pieces.push({
          id: n > 1 ? `bin-${r.id}-${i0}-${j0}` : `bin-${r.id}`,
          name: unique(n > 1 ? `bin-${base}-${k}of${n}` : `bin-${base}`),
          cell: { i0, j0, nx, ny },
          originMm: { x: i0 * P, y: j0 * P },
          sizeMm: { x: W, y: D, z: topZ },
          ops: [...adds, ...cuts],
          kind: 'bin',
          regionId: r.id,
        });
        i0 += nx;
      }
      j0 += ny;
    }
    warnings.push(...binWarnings);
  }

  return { plan: { pieces, heightUnits, heightMm: H, warnings }, notes };
}
