/**
 * Geometry of a tool's own frame (pure).
 *
 * A tool's local frame is ANCHORED TO THE PHOTO: its origin is a fixed photo pixel (the blob
 * centroid at the moment the tool was created). Everything stored in tool-local mm - the raw
 * outline, its holes, the finger cutouts - is therefore tied to physical spots on the tool, and a
 * later detection, a corrected coin size or a real-size correction can change the outline without
 * anything sliding along the tool or jumping on the bin.
 *
 *   pxToLocal = scale(sizeCorrection) * translate(-pxToMm(anchorPx)) * pxToMm
 *
 * Whenever pxToLocal changes from A to B, the map M = B * inverse(A) (old local -> new local)
 * is applied to whatever is not rebuilt from the photo: hand-edited outlines and finger cutouts.
 * Cutouts keep their finger-sized width; their centre moves with M and a slot's length follows
 * the tool's scale (a slot spans the tool, so it has to grow and shrink with it).
 */
import {
  applyAffine,
  composeAffine,
  convexHull,
  ensureCCW,
  ensureCW,
  invertAffine,
  scaling,
  signedArea,
  transformRing,
  translation,
} from '@/core/geometry2d';
import type { Affine, Calibration, FingerCutout, Ring, ToolItem, Vec2 } from '@/core/types';

export const SIZE_CORRECTION_MIN = 0.7;
export const SIZE_CORRECTION_MAX = 1.3;

export function clampSizeCorrection(k: number | undefined | null): number {
  if (typeof k !== 'number' || !Number.isFinite(k)) return 1;
  return Math.min(SIZE_CORRECTION_MAX, Math.max(SIZE_CORRECTION_MIN, k));
}

/** The photo pixel that is the tool-local origin. */
export function toolAnchorPx(pxToLocal: Affine): Vec2 {
  return applyAffine(invertAffine(pxToLocal), { x: 0, y: 0 });
}

/** pxToLocal of a tool anchored at `anchorPx` under a calibration, with a size correction. */
export function anchoredPxToLocal(cal: Pick<Calibration, 'pxToMm'>, anchorPx: Vec2, sizeCorrection = 1): Affine {
  const o = applyAffine(cal.pxToMm, anchorPx);
  return composeAffine(scaling(clampSizeCorrection(sizeCorrection)), translation(-o.x, -o.y), cal.pxToMm);
}

/** True when two affines differ by more than rounding noise (linear part 1e-9, offset 1e-7 mm). */
export function affineDiffers(a: Affine, b: Affine): boolean {
  for (let i = 0; i < 4; i++) if (Math.abs(a[i]! - b[i]!) > 1e-9) return true;
  return Math.abs(a[4] - b[4]) > 1e-7 || Math.abs(a[5] - b[5]) > 1e-7;
}

/** Uniform scale factor of an affine (sqrt of |det|). */
export function affineScale(m: Affine): number {
  return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
}

/** Move finger cutouts with a change of the tool frame (see the header for the rule). */
export function mapCutouts(cutouts: readonly FingerCutout[], m: Affine): FingerCutout[] {
  const s = affineScale(m);
  return cutouts.map((c) => {
    const p = applyAffine(m, { x: c.x, y: c.y });
    const next: FingerCutout = { ...c, x: p.x, y: p.y };
    if (c.shape === 'slot') next.lengthMm = Math.max(c.diameterMm, c.lengthMm * s);
    return next;
  });
}

/** A ring mapped by an affine, kept CCW (outer) or CW (hole). */
export function mapRing(m: Affine, ring: Ring, hole = false): Ring {
  const r = transformRing(m, ring);
  return hole ? ensureCW(r) : ensureCCW(r);
}

/**
 * Everything that changes when a tool's size correction goes from its current value to `k`:
 * outline, holes, pxToLocal and cutouts are scaled about the tool-local origin, so the photo
 * cut-out stays registered with the outline and the tool stays where it is on the bin.
 */
export function sizeCorrectionPatch(tool: ToolItem, k: number): Partial<ToolItem> {
  const next = clampSizeCorrection(k);
  const cur = clampSizeCorrection(tool.sizeCorrection);
  if (Math.abs(next - cur) < 1e-9) return {};
  const m = scaling(next / cur);
  return {
    sizeCorrection: next,
    outline: mapRing(m, tool.outline),
    holes: tool.holes.map((h) => mapRing(m, h, true)).filter((h) => Math.abs(signedArea(h)) > 1e-9),
    pxToLocal: composeAffine(m, tool.pxToLocal),
    fingerCutouts: mapCutouts(tool.fingerCutouts, m),
  };
}

export interface Span {
  a: Vec2;
  b: Vec2;
  lengthMm: number;
}

const spanCache = new WeakMap<object, Span | null>();

/**
 * The longest dimension of an outline: the two points furthest apart (what calipers measure
 * across the tool's extremes). Null for degenerate rings. Cached per ring identity.
 */
export function outlineSpan(outline: Ring): Span | null {
  const hit = spanCache.get(outline);
  if (hit !== undefined) return hit;
  let best: Span | null = null;
  const pts = outline.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  if (pts.length >= 2) {
    const hull = pts.length > 3 ? convexHull(pts) : pts;
    for (let i = 0; i < hull.length; i++) {
      const p = hull[i]!;
      for (let j = i + 1; j < hull.length; j++) {
        const q = hull[j]!;
        const d = Math.hypot(p.x - q.x, p.y - q.y);
        if (!best || d > best.lengthMm) best = { a: p, b: q, lengthMm: d };
      }
    }
  }
  spanCache.set(outline, best);
  return best;
}

/** Longest dimension as the photo shows it, i.e. before the tool's size correction. */
export function measuredSpanMm(tool: Pick<ToolItem, 'outline' | 'sizeCorrection'>): number | null {
  const span = outlineSpan(tool.outline);
  if (!span || !(span.lengthMm > 0)) return null;
  return span.lengthMm / clampSizeCorrection(tool.sizeCorrection);
}

/** The size correction that makes the longest dimension equal to `realMm` (clamped). */
export function sizeCorrectionForRealSpan(tool: Pick<ToolItem, 'outline' | 'sizeCorrection'>, realMm: number): number | null {
  const measured = measuredSpanMm(tool);
  if (measured === null || !(realMm > 0) || !Number.isFinite(realMm)) return null;
  return clampSizeCorrection(realMm / measured);
}
