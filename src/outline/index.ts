/**
 * OUTLINE: raw tool outline -> pocket shape, finger cutouts, 2D boolean helpers.
 *
 * Everything here is in a mm frame (x right, y UP); rings follow the convention outer CCW /
 * holes CW (see '@/core/types'). Pure and synchronous (clipper-lib).
 */
import { centroid, minAreaRect, normalizeAxisAngleDeg } from '@/core/geometry2d';
import type { FingerCutout, MultiPoly, OutlineParams, Profile2D, Ring, Vec2 } from '@/core/types';
import { FILL, clipToMultiPoly, multiPolyToPaths, offsetPaths } from './clipper';
import { cleanRing, computePocketMemo, computePocketUncached } from './pocket';

export { FIT_MARGIN_MM, MIN_ISLAND_WIDTH_MM, NOISE_ALLOWANCE_FRACTION, NOISE_ALLOWANCE_MM, findSpikes, fitMarginMm, gaussianSmoothClosed } from './pocket';

/**
 * Compute the pocket (tool-local mm) for a raw outline: clearance offset, smoothing, gap fill,
 * inside-corner radius, optional islands for holes, or hull / box replacement shapes.
 *
 * Memoised on (outline identity, holes identity, params values): the result is deeply frozen and
 * shared, never mutate it. Normally a single Poly; several if the pocket genuinely splits.
 */
export function computePocket(outline: Ring, holes: Ring[], params: OutlineParams): MultiPoly {
  return computePocketMemo(outline, holes, params);
}

/** Same as computePocket without the cache (fresh, mutable result). Mainly for tests / benchmarks. */
export { computePocketUncached };

/** The 2D profile of a finger cutout, in the tool-local frame. */
export function fingerCutoutProfile(c: FingerCutout): Profile2D {
  const d = Math.max(0, c.diameterMm);
  if (c.shape === 'circle') return { kind: 'circle', cx: c.x, cy: c.y, r: d / 2 };
  return {
    kind: 'roundedRect',
    cx: c.x,
    cy: c.y,
    w: Math.max(c.lengthMm, d),
    h: d,
    r: d / 2,
    rotationDeg: c.rotationDeg,
  };
}

/** Parameters t where the line p + t*u crosses the boundary of a ring. */
function lineRingCrossings(p: Vec2, u: Vec2, ring: Ring, out: number[]): void {
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const den = u.x * ey - u.y * ex;
    if (Math.abs(den) < 1e-12) continue;
    const wx = a.x - p.x;
    const wy = a.y - p.y;
    const t = (wx * ey - wy * ex) / den;
    const s = (wx * u.y - wy * u.x) / den;
    if (s >= 0 && s <= 1) out.push(t);
  }
}

/** Finger slot width (mm) for a normal-sized tool. */
export const FINGER_SLOT_WIDTH_MM = 21;
/** How far a suggested slot extends beyond the pocket on each side (mm). */
export const FINGER_SLOT_OVERHANG_MM = 10.5;

/**
 * Propose finger cutouts (tool-local mm) that make the tool easy to grab: one slot across the tool,
 * perpendicular to its long axis, through the outline centroid, extending
 * FINGER_SLOT_OVERHANG_MM beyond the pocket on both sides over the whole slot width (so it spans
 * both handles of open pliers). Small tools get a proportionally narrower slot.
 */
export function suggestFingerCutouts(outline: Ring, pocket: MultiPoly): FingerCutout[] {
  const raw = cleanRing(outline);
  if (raw.length < 3) return [];
  const rect = minAreaRect(raw);
  const L = rect.w;
  const alpha = (rect.rotationDeg * Math.PI) / 180;
  const a: Vec2 = { x: Math.cos(alpha), y: Math.sin(alpha) }; // long axis
  const u: Vec2 = { x: -a.y, y: a.x }; // across the tool
  const d = Math.min(FINGER_SLOT_WIDTH_MM, Math.max(8, 0.45 * L));
  const overhang = Math.min(FINGER_SLOT_OVERHANG_MM, Math.max(5, 0.5 * d));
  const s = centroid(raw);

  const rings: Ring[] = pocket.length > 0 ? pocket.map((p) => p.outer) : [raw];
  const ts: number[] = [];
  for (const frac of [-0.45, -0.3, -0.15, 0, 0.15, 0.3, 0.45]) {
    const p = { x: s.x + a.x * frac * d, y: s.y + a.y * frac * d };
    for (const r of rings) lineRingCrossings(p, u, r, ts);
  }
  let tmin: number;
  let tmax: number;
  if (ts.length >= 2) {
    tmin = Math.min(...ts);
    tmax = Math.max(...ts);
  } else {
    // the band misses the pocket (odd shapes): use the projection of the whole pocket
    tmin = Infinity;
    tmax = -Infinity;
    for (const r of rings)
      for (const q of r) {
        const t = (q.x - s.x) * u.x + (q.y - s.y) * u.y;
        tmin = Math.min(tmin, t);
        tmax = Math.max(tmax, t);
      }
  }
  const mid = (tmin + tmax) / 2;
  const length = Math.max(d, tmax - tmin + 2 * overhang);
  return [
    {
      id: crypto.randomUUID(),
      shape: 'slot',
      x: s.x + u.x * mid,
      y: s.y + u.y * mid,
      diameterMm: d,
      lengthMm: length,
      rotationDeg: normalizeAxisAngleDeg(rect.rotationDeg + 90),
      depthMm: null,
    },
  ];
}

/**
 * Rotation (degrees, CCW) that aligns the outline's long axis with the grid when applied as
 * `Placement.rotationDeg` (unflipped): the long side of the minimum-area rectangle becomes
 * parallel to +x. Result in (-90, 90].
 */
export function autoAlignRotationDeg(outline: Ring): number {
  const raw = cleanRing(outline);
  if (raw.length < 3) return 0;
  return normalizeAxisAngleDeg(-minAreaRect(raw).rotationDeg);
}

/** Union of two polygon sets. */
export function unionPolys(a: MultiPoly, b: MultiPoly): MultiPoly {
  return clipToMultiPoly('union', multiPolyToPaths(a), multiPolyToPaths(b), FILL.pftNonZero);
}

/** `a` minus `b`. */
export function differencePolys(a: MultiPoly, b: MultiPoly): MultiPoly {
  return clipToMultiPoly('difference', multiPolyToPaths(a), multiPolyToPaths(b), FILL.pftNonZero);
}

/** Intersection of two polygon sets. */
export function intersectPolys(a: MultiPoly, b: MultiPoly): MultiPoly {
  return clipToMultiPoly('intersection', multiPolyToPaths(a), multiPolyToPaths(b), FILL.pftNonZero);
}

/** Offset (round joins): positive `deltaMm` grows the shapes, negative shrinks them. */
export function offsetPolys(mp: MultiPoly, deltaMm: number): MultiPoly {
  return clipToMultiPoly('union', offsetPaths(multiPolyToPaths(mp), deltaMm), [], FILL.pftNonZero);
}

/** Total area (mm^2) of a MultiPoly (outer minus holes). */
export function multiPolyArea(mp: MultiPoly): number {
  let a = 0;
  for (const p of mp) {
    a += Math.abs(ringArea(p.outer));
    for (const h of p.holes) a -= Math.abs(ringArea(h));
  }
  return a;
}

function ringArea(r: Ring): number {
  let s = 0;
  for (let i = 0, n = r.length; i < n; i++) {
    const p = r[i]!;
    const q = r[(i + 1) % n]!;
    s += p.x * q.y - q.x * p.y;
  }
  return s / 2;
}
