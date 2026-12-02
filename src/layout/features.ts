/**
 * FEATURES: label / tray recesses, hole arrays and slot arrays -> cutouts in the bin frame.
 *
 * Every feature is first built in its own LOCAL frame (origin = feature centre, y UP), then mapped
 * to the bin frame with
 *
 *     M = [placementToAffine(parent.placement) *] T(feature.x, feature.y) * R(feature.rotationDeg)
 *
 * (the parent factor only when `parentToolId` is set). Analytic profiles stay analytic (circles,
 * rounded rectangles) because M is a similarity; ellipses (leaning round holes) and hexagons are
 * polygons.
 *
 * LEANING (tiltDeg = t > 0): the stored item's axis leans towards local +y as it rises. Its true
 * cross-section S (perpendicular to the axis) shows up in a horizontal plane stretched by 1/cos t
 * along local y. Arrays are therefore laid out in the TRUE cross-section plane (where the requested
 * gaps are the real, perpendicular wall thicknesses between neighbouring leaning cuts) and the
 * whole layout is then stretched by 1/cos t along local y. Columns (local x) are perpendicular to
 * the lean and keep their spacing; rows / slots get `gap / cos t` of plan-view material, which is
 * exactly `gap` of wall measured perpendicular to the leaning walls. The bottom of a cut of
 * vertical depth d is displaced by d * tan t towards local -y (`bottomOffsetMm`).
 */
import {
  arcSegments,
  composeAffine,
  convexHull,
  placementToAffine,
  profileToPoly,
  rotationDeg,
  transformPoly,
  transformProfile,
  translation,
} from '@/core/geometry2d';
import type {
  Affine,
  Feature,
  HoleArrayFeature,
  MultiPoly,
  PlacedCutout,
  Poly,
  Profile2D,
  RecessFeature,
  Ring,
  SlotArrayFeature,
  ToolItem,
  Vec2,
} from '@/core/types';
import { unionPolys } from '@/outline';

/** Shallowest hole / slot the layout ever emits (mm), whatever depth / step the user entered. */
export const MIN_FEATURE_DEPTH_MM = 1;
/** Shallowest recess (label / tray) the layout ever emits (mm): one or two layers. */
export const MIN_RECESS_DEPTH_MM = 0.2;
/** Smallest hole / slot dimension (mm) after clearance. */
export const MIN_FEATURE_SIZE_MM = 0.2;
/**
 * Largest lean used (degrees from vertical): steeper leans make the low wall of the cut an overhang
 * flatter than 45 degrees. Larger stored values are clamped (checkLayout warns about them).
 */
export const MAX_TILT_DEG = 45;
/** Upper bounds that keep a typo from freezing the UI. */
export const MAX_FEATURE_ROWS = 100;
export const MAX_FEATURE_COLUMNS = 200;
export const MAX_SLOTS = 200;

/** Corner radius of a square hole of side w (after clearance): 0.5 mm, at most 15 % of the side. */
export function squareHoleCornerRadiusMm(w: number): number {
  return Math.min(0.5, 0.15 * w);
}

/** Chord tolerance (mm) for sampled ellipses (leaning round holes). */
const ELLIPSE_TOL_MM = 0.01;

function num(v: unknown, def: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : def;
}
function clampInt(v: unknown, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.round(num(v, lo))));
}
/** Lean angle in [0, MAX_TILT_DEG]. */
export function featureTiltDeg(f: Feature): number {
  if (f.kind === 'recess') return 0;
  return Math.min(MAX_TILT_DEG, Math.max(0, num(f.tiltDeg, 0)));
}

// ------------------------------------------------------------------------------------------
// Local geometry
// ------------------------------------------------------------------------------------------

export interface LocalCut {
  kind: PlacedCutout['kind'];
  /** feature-local profile at the top face */
  profile: Profile2D;
  depthMm: number;
  /** feature-local bottom displacement (zero vector for vertical cuts) */
  offset: Vec2;
  /** feature-local plan-view shadow (mouth, bottom and the sweep between; convex) */
  swept: Poly;
}

export interface LocalGeom {
  cuts: LocalCut[];
  /** union of every cut's swept shadow, feature-local */
  footprint: MultiPoly;
}

/** Ellipse (semi-axes a along x, b along y) centred on (cx, cy) as a CCW ring, vertices on the curve. */
export function ellipseRing(cx: number, cy: number, a: number, b: number): Ring {
  const q = Math.max(12, arcSegments(Math.max(a, b), Math.PI / 2, ELLIPSE_TOL_MM));
  const n = 4 * q;
  const out: Ring = [];
  for (let i = 0; i < n; i++) {
    const k = i % q;
    const quarter = Math.floor(i / q);
    const ang = ((quarter * 90 + (k * 90) / q) * Math.PI) / 180;
    let c = Math.cos(ang);
    let s = Math.sin(ang);
    if (k === 0) {
      c = [1, 0, -1, 0][quarter]!;
      s = [0, 1, 0, -1][quarter]!;
    }
    out.push({ x: cx + a * c, y: cy + b * s });
  }
  return out;
}

/**
 * Regular hexagon with `w` across flats, flats facing +-x (vertices at +-y), centred on (cx, cy),
 * stretched by `sy` along y. CCW.
 */
export function hexRing(cx: number, cy: number, w: number, sy = 1): Ring {
  const R = w / Math.sqrt(3);
  const out: Ring = [];
  for (let k = 0; k < 6; k++) {
    const ang = ((30 + 60 * k) * Math.PI) / 180;
    out.push({ x: cx + R * Math.cos(ang), y: cy + R * Math.sin(ang) * sy });
  }
  return out;
}

function sweptPoly(profile: Profile2D, offset: Vec2): Poly {
  const mouth = profileToPoly(profile);
  if (offset.x === 0 && offset.y === 0) return mouth;
  const pts: Vec2[] = [];
  for (const p of mouth.outer) pts.push(p, { x: p.x + offset.x, y: p.y + offset.y });
  return { outer: convexHull(pts), holes: [] };
}

function mkCut(kind: PlacedCutout['kind'], profile: Profile2D, depthMm: number, offset: Vec2): LocalCut {
  return { kind, profile, depthMm, offset, swept: sweptPoly(profile, offset) };
}

function recessLocal(f: RecessFeature): LocalCut[] {
  const w = Math.max(MIN_FEATURE_SIZE_MM, num(f.widthMm, 0));
  const h = Math.max(MIN_FEATURE_SIZE_MM, num(f.heightMm, 0));
  const r = Math.min(Math.max(0, num(f.cornerRadiusMm, 0)), w / 2, h / 2);
  const d = Math.max(MIN_RECESS_DEPTH_MM, num(f.depthMm, MIN_RECESS_DEPTH_MM));
  return [mkCut(f.use === 'tray' ? 'tray' : 'label', { kind: 'roundedRect', cx: 0, cy: 0, w, h, r, rotationDeg: 0 }, d, { x: 0, y: 0 })];
}

// ---- spacing solver (true cross-section plane) ----

type TrueShape = { kind: 'circle'; r: number } | { kind: 'poly'; ring: Ring; hh: number };

function convexOverlap(a: Ring, b: Ring): boolean {
  for (const ring of [a, b]) {
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const p = ring[i]!;
      const q = ring[(i + 1) % n]!;
      const nx = q.y - p.y;
      const ny = p.x - q.x;
      let minA = Infinity;
      let maxA = -Infinity;
      let minB = Infinity;
      let maxB = -Infinity;
      for (const v of a) {
        const d = v.x * nx + v.y * ny;
        if (d < minA) minA = d;
        if (d > maxA) maxA = d;
      }
      for (const v of b) {
        const d = v.x * nx + v.y * ny;
        if (d < minB) minB = d;
        if (d > maxB) maxB = d;
      }
      if (maxA < minB || maxB < minA) return false;
    }
  }
  return true;
}

function ptSeg(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

/** Distance between two convex rings (0 when they overlap). */
export function convexDistance(a: Ring, b: Ring): number {
  if (convexOverlap(a, b)) return 0;
  let best = Infinity;
  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as const) {
    const n = to.length;
    for (const p of from) for (let i = 0; i < n; i++) best = Math.min(best, ptSeg(p, to[i]!, to[(i + 1) % n]!));
  }
  return best;
}

/**
 * Smallest dy >= 0 so that shape B centred at (dx, dy) keeps at least `gap` of material to shape A
 * centred at the origin. Every shape used here is symmetric about the x axis, so the distance is
 * an even, convex function of dy and grows for dy >= 0 (bisection is exact up to 1e-9 mm).
 */
function minRowOffset(A: TrueShape, B: TrueShape, dx: number, gap: number): number {
  if (A.kind === 'circle' && B.kind === 'circle') {
    const rr = A.r + B.r + gap;
    return Math.abs(dx) >= rr ? 0 : Math.sqrt(rr * rr - dx * dx);
  }
  const ringOf = (s: TrueShape, cx: number, cy: number): Ring =>
    s.kind === 'poly' ? s.ring.map((p) => ({ x: p.x + cx, y: p.y + cy })) : ellipseRing(cx, cy, s.r, s.r);
  const ra = ringOf(A, 0, 0);
  const dist = (dy: number): number => convexDistance(ra, ringOf(B, dx, dy));
  if (dist(0) >= gap) return 0;
  const hA = A.kind === 'circle' ? A.r : A.hh;
  const hB = B.kind === 'circle' ? B.r : B.hh;
  let lo = 0;
  let hi = hA + hB + gap + 1;
  while (dist(hi) < gap) hi *= 2;
  for (let it = 0; it < 60 && hi - lo > 1e-10; it++) {
    const mid = (lo + hi) / 2;
    if (dist(mid) >= gap) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** Column centres (true plane, before centring) and the derived layout of a hole array. */
export interface HoleArrayLayout {
  /** hole widths after clearance, per column */
  widths: number[];
  /** column centre x, centred on 0 (before the stagger correction) */
  xs: number[];
  /** row pitch in the TRUE plane (perpendicular to the lean); plan pitch = rowPitch / cos t */
  rowPitchTrue: number;
  rows: number;
  /** stagger actually applied */
  stagger: boolean;
  /** stagger shift of the shifted rows (mm, local x): the odd rows, or the even ones with `staggerPhase` 1 */
  staggerShift: number;
  /** 0 = odd rows shifted, 1 = even rows shifted (see HoleArrayFeature.staggerPhase) */
  staggerPhase: 0 | 1;
}

export function holeArrayLayout(f: HoleArrayFeature): HoleArrayLayout {
  const clearance = num(f.clearanceMm, 0);
  const widths = (Array.isArray(f.sizesMm) ? f.sizesMm : [])
    .filter((s) => typeof s === 'number' && Number.isFinite(s))
    .slice(0, MAX_FEATURE_COLUMNS)
    .map((s) => Math.max(MIN_FEATURE_SIZE_MM, s + clearance));
  const rows = clampInt(f.rows, 1, MAX_FEATURE_ROWS);
  const gap = Math.max(0, num(f.gapMm, 0));
  const rowGap = Math.max(0, num(f.rowGapMm, 0));
  const n = widths.length;
  const xs: number[] = [];
  for (let i = 0; i < n; i++) xs.push(i === 0 ? 0 : xs[i - 1]! + (widths[i - 1]! + widths[i]!) / 2 + gap);
  if (n > 0) {
    const mid = (xs[0]! - widths[0]! / 2 + xs[n - 1]! + widths[n - 1]! / 2) / 2;
    for (let i = 0; i < n; i++) xs[i] = xs[i]! - mid;
  }
  const equal = n > 0 && widths.every((w) => Math.abs(w - widths[0]!) < 1e-9);
  const stagger = !!f.stagger && equal && rows >= 2;
  const pitchX = n > 1 ? xs[1]! - xs[0]! : n === 1 ? widths[0]! + gap : 0;
  const staggerShift = stagger ? pitchX / 2 : 0;

  const shapes: TrueShape[] = widths.map((w) => {
    if (f.shape === 'round') return { kind: 'circle', r: w / 2 };
    if (f.shape === 'hex') return { kind: 'poly', ring: hexRing(0, 0, w), hh: w / Math.sqrt(3) };
    // square: the sharp square; its rounded corners only add material
    const h = w / 2;
    return { kind: 'poly', ring: [{ x: h, y: -h }, { x: h, y: h }, { x: -h, y: h }, { x: -h, y: -h }], hh: h };
  });
  let pitch = 0;
  if (rows >= 2) {
    const constrain = (shift: number, divisor: number): void => {
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          const dx = xs[j]! + shift - xs[i]!;
          if (Math.abs(dx) - (widths[i]! + widths[j]!) / 2 >= rowGap) continue;
          pitch = Math.max(pitch, minRowOffset(shapes[i]!, shapes[j]!, dx, rowGap) / divisor);
        }
      }
    };
    constrain(staggerShift, 1); // row r vs row r + 1
    if (stagger) constrain(0, 2); // row r vs row r + 2 (same columns again)
  }
  const staggerPhase: 0 | 1 = f.staggerPhase === 1 ? 1 : 0;
  return { widths, xs, rowPitchTrue: pitch, rows, stagger, staggerShift, staggerPhase };
}

function holesLocal(f: HoleArrayFeature): LocalCut[] {
  const L = holeArrayLayout(f);
  const t = (featureTiltDeg(f) * Math.PI) / 180;
  const cosT = Math.cos(t);
  const tanT = Math.tan(t);
  const sy = 1 / cosT;
  const step = num(f.rowDepthStepMm, 0);
  const base = num(f.depthMm, MIN_FEATURE_DEPTH_MM);
  const out: LocalCut[] = [];
  const xShift = L.stagger ? -L.staggerShift / 2 : 0;
  for (let r = 0; r < L.rows; r++) {
    const yTrue = (r - (L.rows - 1) / 2) * L.rowPitchTrue;
    const cy = yTrue * sy;
    const depth = Math.max(MIN_FEATURE_DEPTH_MM, base + r * step);
    const offset: Vec2 = { x: 0, y: t > 0 ? -depth * tanT : 0 };
    const rowShift = xShift + ((r + L.staggerPhase) % 2 === 1 ? L.staggerShift : 0);
    for (let i = 0; i < L.widths.length; i++) {
      const w = L.widths[i]!;
      const cx = L.xs[i]! + rowShift;
      let profile: Profile2D;
      if (f.shape === 'hex') profile = { kind: 'polygon', poly: { outer: hexRing(cx, cy, w, sy), holes: [] }, smooth: false };
      else if (f.shape === 'square') profile = { kind: 'roundedRect', cx, cy, w, h: w * sy, r: squareHoleCornerRadiusMm(w), rotationDeg: 0 };
      else if (t > 0) profile = { kind: 'polygon', poly: { outer: ellipseRing(cx, cy, w / 2, (w / 2) * sy), holes: [] }, smooth: true };
      else profile = { kind: 'circle', cx, cy, r: w / 2 };
      out.push(mkCut('hole', profile, depth, offset));
    }
  }
  return out;
}

function slotsLocal(f: SlotArrayFeature): LocalCut[] {
  const count = clampInt(f.count, 1, MAX_SLOTS);
  const len = Math.max(MIN_FEATURE_SIZE_MM, num(f.slotLengthMm, 0));
  const wid = Math.max(MIN_FEATURE_SIZE_MM, num(f.slotWidthMm, 0));
  const r = Math.min(Math.max(0, num(f.endRadiusMm, 0)), len / 2, wid / 2);
  const gap = Math.max(0, num(f.gapMm, 0));
  const t = (featureTiltDeg(f) * Math.PI) / 180;
  const sy = 1 / Math.cos(t);
  const tanT = Math.tan(t);
  const step = num(f.rowDepthStepMm, 0);
  const base = num(f.depthMm, MIN_FEATURE_DEPTH_MM);
  const pitchTrue = wid + gap;
  const out: LocalCut[] = [];
  for (let k = 0; k < count; k++) {
    const cy = (k - (count - 1) / 2) * pitchTrue * sy;
    const depth = Math.max(MIN_FEATURE_DEPTH_MM, base + k * step);
    // r stays the true end radius: the stretched (elliptical) corners lie inside these circular ones
    out.push(mkCut('slot', { kind: 'roundedRect', cx: 0, cy, w: len, h: wid * sy, r, rotationDeg: 0 }, depth, { x: 0, y: t > 0 ? -depth * tanT : 0 }));
  }
  return out;
}

/** Everything about a feature except its identity and placement, as a cache key. */
function shapeKey(f: Feature): string {
  const { id: _i, name: _n, x: _x, y: _y, rotationDeg: _r, parentToolId: _p, ...rest } = f as Feature & { presetId?: string };
  delete (rest as { presetId?: string }).presetId;
  // the stagger phase is part of the shape: 0 and absent are the same shape, 1 another one
  if (f.kind === 'holes') {
    const r = rest as { staggerPhase?: 0 | 1 };
    if (f.staggerPhase === 1) r.staggerPhase = 1;
    else delete r.staggerPhase;
  }
  return JSON.stringify(rest);
}

const localCache = new Map<string, LocalGeom>();
const LOCAL_CACHE_MAX = 256;

/** The feature's cuts and swept footprint in its own local frame (memoised on its shape). */
export function featureLocalGeom(f: Feature): LocalGeom {
  const key = shapeKey(f);
  const hit = localCache.get(key);
  if (hit) {
    // refresh LRU position
    localCache.delete(key);
    localCache.set(key, hit);
    return hit;
  }
  const cuts = f.kind === 'recess' ? recessLocal(f) : f.kind === 'holes' ? holesLocal(f) : f.kind === 'slots' ? slotsLocal(f) : [];
  const polys = cuts.map((c) => c.swept);
  const footprint = polys.length <= 1 ? polys : unionPolys(polys, []);
  const geom: LocalGeom = { cuts, footprint };
  localCache.set(key, geom);
  if (localCache.size > LOCAL_CACHE_MAX) localCache.delete(localCache.keys().next().value!);
  return geom;
}

// ------------------------------------------------------------------------------------------
// Bin frame
// ------------------------------------------------------------------------------------------

/** Feature-local -> bin transform, or null when the parent tool is missing or unplaced. */
export function featureToBinAffine(f: Feature, tools: readonly ToolItem[]): Affine | null {
  const own = composeAffine(translation(num(f.x, 0), num(f.y, 0)), rotationDeg(num(f.rotationDeg, 0)));
  if (!f.parentToolId) return own;
  const parent = tools.find((t) => t.id === f.parentToolId);
  if (!parent?.placement) return null;
  return composeAffine(placementToAffine(parent.placement), own);
}

export interface FeatureBinGeom {
  cuts: PlacedCutout[];
  /** per cut (same order): swept plan-view shadow, bin frame */
  swept: Poly[];
  footprint: MultiPoly;
}

const EMPTY: FeatureBinGeom = Object.freeze({ cuts: [], swept: [], footprint: [] }) as unknown as FeatureBinGeom;

interface BinCacheEntry {
  m: Affine | null;
  local: LocalGeom;
  geom: FeatureBinGeom;
}
const binCache = new WeakMap<object, BinCacheEntry>();

function sameAffine(a: Affine | null, b: Affine | null): boolean {
  if (a === null || b === null) return a === b;
  for (let i = 0; i < 6; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Cutouts, per-cut swept shadows and the footprint of a feature in the bin frame. Memoised per
 * feature object (validated against the resolved transform, so a moving parent tool is handled).
 * Do not mutate the result.
 */
export function featureBinGeom(f: Feature, tools: readonly ToolItem[]): FeatureBinGeom {
  const m = featureToBinAffine(f, tools);
  const local = featureLocalGeom(f);
  const hit = binCache.get(f);
  if (hit && hit.local === local && sameAffine(hit.m, m)) return hit.geom;
  let geom: FeatureBinGeom;
  if (!m) geom = EMPTY;
  else {
    const cuts: PlacedCutout[] = [];
    const swept: Poly[] = [];
    for (const c of local.cuts) {
      const pc: PlacedCutout = { toolId: f.id, kind: c.kind, profile: transformProfile(m, c.profile), depthMm: c.depthMm };
      if (c.offset.x !== 0 || c.offset.y !== 0) {
        pc.bottomOffsetMm = { x: m[0] * c.offset.x + m[2] * c.offset.y, y: m[1] * c.offset.x + m[3] * c.offset.y };
      }
      cuts.push(pc);
      swept.push(transformPoly(m, c.swept));
    }
    geom = { cuts, swept, footprint: local.footprint.map((p) => transformPoly(m, p)) };
  }
  binCache.set(f, { m, local, geom });
  return geom;
}
