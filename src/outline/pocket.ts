/**
 * Raw traced outline -> clean printable pocket boundary (tool-local mm).
 *
 * Pipeline (see computePocket):
 *   clean -> uniform resample -> circular Gaussian low-pass (smoothingMm)       ['outline' shape]
 *   or convex hull / minimum-area rectangle                                      ['hull' / 'box']
 *   -> outward round offset by clearance, united with the RAW outline grown by a small margin
 *      (guaranteeFit), done as one dilation by (clearance + r) / (margin + r)
 *   -> erosion by r = max(cornerRadius, gapFill / 2)  (together: a morphological closing)
 *   -> islands for tool holes (keepHoles) filtered by printable width
 *   -> RDP simplification + final clipper cleanup into valid simple polygons.
 */
import { convexHull, ensureCCW, ensureCW, minAreaRect, perimeter, rdpSimplifyClosed, resampleClosed, roundedRectRing, signedArea } from '@/core/geometry2d';
import type { MultiPoly, OutlineParams, Ring } from '@/core/types';
import {
  FILL,
  clipPaths,
  clipToMultiPoly,
  cleanPaths,
  offsetOpenPaths,
  offsetPaths,
  pathAreaMm2,
  pathToRing,
  ringToPath,
  type Paths,
} from './clipper';

/**
 * Minimum margin by which the pocket clears the raw outline when guaranteeFit is on (capped by the
 * clearance). The actual fit margin follows the clearance: see `fitMarginMm`.
 */
export const FIT_MARGIN_MM = 0.15;
/**
 * Most clearance that smoothing may shave off anywhere (absolute cap, mm, and fraction of the
 * clearance). Smoothing removes pixel-scale noise; it never removes more than this from the
 * requested clearance, at tips and corners included.
 */
export const NOISE_ALLOWANCE_MM = 0.12;
export const NOISE_ALLOWANCE_FRACTION = 0.25;

/**
 * Clearance the fit guarantee enforces between the raw outline and the pocket boundary:
 * max(min(c, FIT_MARGIN_MM), c - min(NOISE_ALLOWANCE_MM, NOISE_ALLOWANCE_FRACTION * c)).
 */
export function fitMarginMm(clearanceMm: number): number {
  const c = Math.max(0, clearanceMm);
  return Math.max(Math.min(c, FIT_MARGIN_MM), c - Math.min(NOISE_ALLOWANCE_MM, NOISE_ALLOWANCE_FRACTION * c));
}
/** Islands (plastic left inside tool holes) narrower than this are dropped. */
export const MIN_ISLAND_WIDTH_MM = 2;
/** Pieces of the result smaller than this (mm^2) are discarded as noise. */
const MIN_PIECE_AREA_MM2 = 0.5;
/** Target resample spacing (mm) and maximum number of samples per ring. */
const RESAMPLE_MM = 0.25;
const MAX_SAMPLES = 6000;
/** Chord tolerance used when simplifying intermediate and final rings (mm). */
const SIMPLIFY_TOL_MM = 0.01;
/** Extra internal margin so that the simplification steps cannot eat into the fit margin. */
const INTERNAL_SLACK_MM = 0.06;
/** Extra growth of hull / box pockets so they contain the raw tool through arc chords + simplification (mm). */
export const HULL_SLACK_MM = 0.045;
/** Micro-geometry cleanup distance applied around the offsets (mm). */
const MICRO_CLEAN_MM = 0.012;
/** Regularisation radius: notches and slivers narrower than twice this are removed (mm). */
export const REG_RADIUS_MM = 0.1;
const REG_ARC_TOL_MM = 0.004;
/** RDP tolerance applied to the dilated shape before the erosion (mm). */
const DILATED_TOL_MM = 0.004;
/** Width (mm) given to zero-area spikes of the raw trace so the fit region keeps them. */
const SPIKE_SHELL_MM = 0.01;
/** Final cleanup: vertices closer than this (mm) to the previous one are merged. */
const MIN_EDGE_MM = 0.005;
/** Arc tolerance for the generated round joins (mm). */
const ARC_TOL_MM = 0.01;
const MAX_VERTICES = 1500;
/** Simplification tolerance applied to the raw outline when smoothing is off (mm). */
const RAW_TOL_MM = 0.1;

/** Remove non-finite points, consecutive duplicates and a repeated closing point. */
export function cleanRing(ring: readonly { x: number; y: number }[]): Ring {
  const out: Ring = [];
  for (const p of ring) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 1e-9 && Math.abs(last.y - p.y) < 1e-9) continue;
    out.push({ x: p.x, y: p.y });
  }
  while (out.length > 1) {
    const a = out[0]!;
    const b = out[out.length - 1]!;
    if (Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9) out.pop();
    else break;
  }
  return out;
}

/**
 * Circular Gaussian low-pass of a closed, uniformly sampled ring (sigma in samples). The kernel is
 * truncated at 3 sigma and wraps around the ring. Returns a new ring.
 */
export function gaussianSmoothClosed(ring: Ring, sigmaSamples: number): Ring {
  const n = ring.length;
  if (n < 3 || !(sigmaSamples > 0.05)) return ring.map((p) => ({ x: p.x, y: p.y }));
  const K = Math.min(Math.ceil(3 * sigmaSamples), Math.floor((n - 1) / 2));
  const w = new Float64Array(2 * K + 1);
  let sum = 0;
  for (let k = -K; k <= K; k++) {
    const v = Math.exp(-(k * k) / (2 * sigmaSamples * sigmaSamples));
    w[k + K] = v;
    sum += v;
  }
  for (let i = 0; i < w.length; i++) w[i]! /= sum;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  // work relative to the first point for numerical stability
  const x0 = ring[0]!.x;
  const y0 = ring[0]!.y;
  for (let i = 0; i < n; i++) {
    xs[i] = ring[i]!.x - x0;
    ys[i] = ring[i]!.y - y0;
  }
  const out: Ring = new Array(n);
  for (let i = 0; i < n; i++) {
    let sx = 0;
    let sy = 0;
    for (let k = -K; k <= K; k++) {
      let j = i + k;
      if (j < 0) j += n;
      else if (j >= n) j -= n;
      const wk = w[k + K]!;
      sx += wk * xs[j]!;
      sy += wk * ys[j]!;
    }
    out[i] = { x: sx + x0, y: sy + y0 };
  }
  return out;
}

/**
 * Resample uniformly, then low-pass with sigma = smoothingMm. Uses "twicing" (2 G - G*G): the same
 * noise suppression as a Gaussian, but far less shrinkage of tips and corners (the bias drops from
 * O(sigma^2 curvature) to O(sigma^4)), so smoothing eats much less of the clearance.
 */
function smoothRing(ring: Ring, smoothingMm: number, envelope: boolean): Ring {
  // Unsmoothed: keep the raw vertices, only drop those within RAW_TOL_MM (sub-pixel) of the
  // polyline. This removes the pixel staircase that makes round offsets slow; the fit guarantee
  // restores anything the decimation cut off.
  if (!(smoothingMm > 0)) return rdpSimplifyClosed(ring, RAW_TOL_MM);
  const per = perimeter(ring);
  const step = Math.max(RESAMPLE_MM, per / MAX_SAMPLES);
  const rs = resampleClosed(ring, step);
  const n = rs.length;
  const sig = smoothingMm / (per / n);
  const g1 = gaussianSmoothClosed(rs, sig);
  const g2 = gaussianSmoothClosed(g1, sig);
  const tw: Ring = g1.map((p, i) => ({ x: 2 * p.x - g2[i]!.x, y: 2 * p.y - g2[i]!.y }));
  if (!envelope || n < 8) return rdpSimplifyClosed(tw, SIMPLIFY_TOL_MM / 2);

  // Upper envelope: push the smooth curve outwards by the (smoothed running maximum of the) amount
  // the raw trace sticks out of it. Noise peaks and the tips / corners that low-pass filtering
  // shrinks are then covered by a smooth curve, so the clearance offset on top of it gives the
  // full clearance there too, and the fit guarantee (raw grown by the fit margin) rarely has to
  // add jagged raw pieces.
  const sign = signedArea(tw) >= 0 ? 1 : -1; // outward normal = right of the direction for CCW
  const nx = new Float64Array(n);
  const ny = new Float64Array(n);
  const res = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = tw[(i + n - 1) % n]!;
    const b = tw[(i + 1) % n]!;
    let tx = b.x - a.x;
    let ty = b.y - a.y;
    const len = Math.hypot(tx, ty) || 1;
    tx /= len;
    ty /= len;
    nx[i] = sign * ty;
    ny[i] = -sign * tx;
    res[i] = Math.max(0, (rs[i]!.x - tw[i]!.x) * nx[i]! + (rs[i]!.y - tw[i]!.y) * ny[i]!);
  }
  const W = Math.max(1, Math.round(sig));
  const mx = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let k = -W; k <= W; k++) {
      const v = res[(i + k + n) % n]!;
      if (v > m) m = v;
    }
    mx[i] = m;
  }
  const envRing: Ring = Array.from(mx, (v) => ({ x: v, y: 0 }));
  const env = gaussianSmoothClosed(envRing, sig / 2);
  const out: Ring = tw.map((p, i) => ({ x: p.x + nx[i]! * env[i]!.x, y: p.y + ny[i]! * env[i]!.x }));
  return rdpSimplifyClosed(out, SIMPLIFY_TOL_MM / 2);
}

/** Region of a ring as clean, simple, positively oriented paths (self-intersections resolved, nonzero fill). */
function regionPaths(ring: Ring): Paths {
  if (ring.length < 3) return [];
  return clipPaths('union', [ringToPath(ensureCCW(ring))], [], FILL.pftNonZero);
}

/** outer minus holes, as clipper paths. */
function toolRegion(outer: Ring, holes: Ring[]): Paths {
  const o = regionPaths(outer);
  if (holes.length === 0) return o;
  const hp: Paths = [];
  for (const h of holes) hp.push(...regionPaths(h));
  if (hp.length === 0) return o;
  return clipPaths('difference', o, hp, FILL.pftNonZero);
}

function numOr(v: unknown, d: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}

function countVertices(mp: MultiPoly): number {
  let n = 0;
  for (const p of mp) {
    n += p.outer.length;
    for (const h of p.holes) n += h.length;
  }
  return n;
}

/** RDP-simplify clipper paths (orientation kept). */
function simplifyPaths(paths: Paths, tol: number): Paths {
  return paths.map((p) => (p.length > 8 ? ringToPath(rdpSimplifyClosed(pathToRing(p), tol)) : p));
}

function simplifyMultiPoly(mp: MultiPoly, tol: number): Paths {
  const paths: Paths = [];
  for (const p of mp) {
    paths.push(ringToPath(ensureCCW(rdpSimplifyClosed(p.outer, tol))));
    for (const h of p.holes) paths.push(ringToPath(ensureCW(rdpSimplifyClosed(h, tol))));
  }
  return paths;
}

/**
 * The uncached pocket computation. If clipper fails internally on a pathological trace the pocket
 * falls back to the convex hull grown by the clearance (never an exception, never empty for a ring
 * with positive area).
 */
export function computePocketUncached(outlineIn: Ring, holesIn: Ring[], params: OutlineParams): MultiPoly {
  try {
    return pocketPipeline(outlineIn, holesIn, params);
  } catch {
    const outline = cleanRing(outlineIn);
    if (outline.length < 3) return [];
    try {
      return fallbackPocket(ensureCCW(outline), Math.max(0, numOr(params.clearanceMm, 0)));
    } catch {
      const hull = convexHull(outline);
      return hull.length >= 3 ? [{ outer: hull, holes: [] }] : [];
    }
  }
}

function pocketPipeline(outlineIn: Ring, holesIn: Ring[], params: OutlineParams): MultiPoly {
  const outline = cleanRing(outlineIn);
  if (outline.length < 3) return [];
  const raw = ensureCCW(outline);
  const clearance = Math.max(0, numOr(params.clearanceMm, 0));
  const smoothing = Math.max(0, numOr(params.smoothingMm, 0));
  const r = Math.max(0, numOr(params.cornerRadiusMm, 0), numOr(params.gapFillMm, 0) / 2);
  const keepHoles = !!params.keepHoles;
  const rawHoles = keepHoles
    ? holesIn.map(cleanRing).filter((h) => h.length >= 3).map(ensureCW)
    : [];

  // ---- base shape ----
  // hull / box (minus the raw holes) already contain the raw tool, so the clearance offset alone
  // satisfies the fit guarantee there; only the smoothed outline needs the explicit union.
  let base: Paths;
  let fitNeeded = false;
  if (params.shape === 'hull') {
    base = toolRegion(convexHull(raw), rawHoles);
  } else if (params.shape === 'box') {
    const rect = minAreaRect(raw);
    base = toolRegion(roundedRectRing(rect.cx, rect.cy, rect.w, rect.h, 0, rect.rotationDeg), rawHoles);
  } else {
    base = toolRegion(
      smoothRing(raw, smoothing, !!params.guaranteeFit),
      rawHoles.map((h) => smoothRing(h, smoothing, !!params.guaranteeFit)),
    );
    // Smoothing off: the base is the raw trace decimated to RAW_TOL_MM; growing it by that
    // tolerance (miter joins: no new vertices) makes it contain the raw trace again, so the
    // clearance is c .. c + 2 * RAW_TOL_MM and the fit union below has (almost) nothing to add.
    if (!(smoothing > 0) && params.guaranteeFit) base = offsetPaths(base, RAW_TOL_MM, ARC_TOL_MM, 'miter');
    fitNeeded = !!params.guaranteeFit;
  }

  // ---- clearance + fit guarantee + dilation part of the closing ----
  // m = fitMarginMm(c) (+ slack) follows the clearance, so smoothing can shave at most the noise
  // allowance off the clearance anywhere.
  // We need  D = base (+) (c + r)  U  raw (+) (m + r).  Since m <= c,
  //   base (+) (c + r) = (base (+) (c - m)) (+) (m + r),   so   D = (base (+) (c - m)  U  raw) (+) (m + r).
  // The union swallows most of the jagged raw outline (it lies inside the clearance band, and the
  // smoothed base is an upper envelope of the raw trace), so the round offset stays cheap and smooth.
  let dilated: Paths;
  if (fitNeeded) {
    // internal margin includes slack for arc chords and the later simplification; for tiny
    // clearances it may exceed the clearance by that slack
    const margin = fitMarginMm(clearance) + INTERNAL_SLACK_MM;
    const inner = clearance > margin ? offsetPaths(base, clearance - margin, ARC_TOL_MM) : base;
    const rawOuter = rdpSimplifyClosed(raw, SIMPLIFY_TOL_MM / 4);
    const rawHolesS = rawHoles.map((h) => rdpSimplifyClosed(h, SIMPLIFY_TOL_MM / 4));
    // A contour tracer emits a 1 px wide tip as a zero-area out-and-back spike, which a boolean
    // union silently drops: such spikes are added as thin round bands (see findSpikes).
    const rawPaths = [ringToPath(rawOuter), ...rawHolesS.map((h) => ringToPath(h))];
    const spikes = [raw, ...rawHoles].flatMap(findSpikes).map(ringToPath);
    const shell = offsetOpenPaths(spikes, SPIKE_SHELL_MM, ARC_TOL_MM);
    let merged = clipPaths('union', inner, shell.length ? [...rawPaths, ...shell] : rawPaths, FILL.pftNonZero);
    // drop near-collinear vertices before the expensive offset (covered by INTERNAL_SLACK_MM)
    merged = simplifyPaths(merged, SIMPLIFY_TOL_MM / 4);
    dilated = offsetPaths(merged, margin + r, ARC_TOL_MM);
  } else {
    // hull / box contain the raw tool already: a little slack keeps it contained through the arc
    // chords and simplification below (the fit contract holds at clearance 0 too)
    const slack = params.guaranteeFit && params.shape !== 'outline' ? HULL_SLACK_MM : 0;
    dilated = offsetPaths(base, clearance + r + slack, ARC_TOL_MM);
  }
  // ---- erosion part of the closing ----
  // Clipper's round offset occasionally leaves a ~10 um back-step (a zero-width zigzag) at a
  // nearly straight concave join. The erosion below would turn that reflex point into a sliver
  // spike as deep as r (seen: 1.4 mm deep, 0.08 mm wide at clearance 3). Remove such micro
  // geometry before eroding.
  dilated = cleanPaths(simplifyPaths(dilated, DILATED_TOL_MM), MICRO_CLEAN_MM);
  let closed = r > 0 ? offsetPaths(dilated, -r, ARC_TOL_MM) : dilated;

  // ---- regularisation: no feature narrower than 2 * REG_RADIUS_MM ----
  // closing (fills inward notches / slits) then opening (removes outward slivers). The opening
  // radius never exceeds the fit margin, so it cannot uncover the raw tool. Micro geometry is
  // cleaned before every erosion (see above).
  const openR = Math.min(REG_RADIUS_MM, fitNeeded || params.shape !== 'outline' ? fitMarginMm(clearance) : REG_RADIUS_MM);
  closed = offsetPaths(cleanPaths(offsetPaths(closed, REG_RADIUS_MM, REG_ARC_TOL_MM), MICRO_CLEAN_MM), -REG_RADIUS_MM, REG_ARC_TOL_MM);
  if (openR > 0.005) {
    closed = offsetPaths(offsetPaths(cleanPaths(closed, MICRO_CLEAN_MM), -openR, REG_ARC_TOL_MM), openR, REG_ARC_TOL_MM);
  }
  let mp = clipToMultiPoly('union', closed, [], FILL.pftNonZero);

  // ---- holes / islands ----
  mp = dropSpecks(mp).map((p) => ({
    outer: p.outer,
    holes: keepHoles ? p.holes.filter(islandPrintable) : [],
  }));

  // ---- final simplification + validity ----
  let tol = SIMPLIFY_TOL_MM;
  let result = clipToMultiPoly('union', simplifyMultiPoly(mp, tol), [], FILL.pftNonZero);
  while (countVertices(result) > MAX_VERTICES && tol < 0.08) {
    // Very jagged pockets (smoothing off): simplify harder, and grow by the extra tolerance with
    // miter joins (no new vertices) so the simplification cannot cut into the fit margin.
    tol *= 2;
    const grown = offsetPaths(simplifyMultiPoly(mp, tol), tol - SIMPLIFY_TOL_MM, ARC_TOL_MM, 'miter');
    result = clipToMultiPoly('union', grown, [], FILL.pftNonZero);
  }
  if (!keepHoles) result = result.map((p) => ({ outer: p.outer, holes: [] }));
  result = dropSpecks(cleanupMultiPoly(result));
  if (result.length === 0) result = fallbackPocket(raw, clearance);
  return result;
}

/**
 * Zero-area out-and-back spikes of a traced ring (a 1 px wide tip traced as "out along the pixels
 * and back along the same pixels"), as open polylines. A polygon union drops them, so they are
 * added back as thin bands. Found at direction reversals (> ~179.7 deg turn), extended along the
 * shaft while the outgoing and returning sides stay within 0.02 mm of each other.
 */
export function findSpikes(ring: Ring): Ring[] {
  const n = ring.length;
  const out: Ring[] = [];
  if (n < 3) return out;
  const EPS = 0.02;
  const d = (i: number, j: number): number => {
    const a = ring[((i % n) + n) % n]!;
    const b = ring[((j % n) + n) % n]!;
    return Math.hypot(a.x - b.x, a.y - b.y);
  };
  for (let i = 0; i < n; i++) {
    const p = ring[(i + n - 1) % n]!;
    const q = ring[i]!;
    const r = ring[(i + 1) % n]!;
    const ax = q.x - p.x;
    const ay = q.y - p.y;
    const bx = r.x - q.x;
    const by = r.y - q.y;
    const la = Math.hypot(ax, ay);
    const lb = Math.hypot(bx, by);
    if (!(la > 0 && lb > 0)) continue;
    if ((ax * bx + ay * by) / (la * lb) > -0.99999) continue;
    let a = i - 1;
    let b = i + 1;
    for (let guard = 0; guard < n && b - a < n - 1; guard++) {
      if (d(a - 1, b + 1) < EPS) {
        a--;
        b++;
      } else if (d(a - 1, b) < EPS) a--;
      else if (d(a, b + 1) < EPS) b++;
      else break;
    }
    const path: Ring = [];
    for (let k = a; k <= b; k++) path.push(ring[((k % n) + n) % n]!);
    out.push(path);
  }
  return out;
}

/** Drop pieces smaller than MIN_PIECE_AREA_MM2, but always keep the largest piece. */
function dropSpecks(mp: MultiPoly): MultiPoly {
  if (mp.length <= 1) return mp;
  let largest = 0;
  for (let i = 1; i < mp.length; i++) if (polyAbsArea(mp[i]!.outer) > polyAbsArea(mp[largest]!.outer)) largest = i;
  return mp.filter((p, i) => i === largest || polyAbsArea(p.outer) >= MIN_PIECE_AREA_MM2);
}

/** Tiny tools that the pipeline lost entirely: convex hull grown by the clearance. */
function fallbackPocket(raw: Ring, clearance: number): MultiPoly {
  const hull = convexHull(raw);
  if (hull.length < 3 || polyAbsArea(hull) <= 0) return [];
  const grown = clipToMultiPoly('union', offsetPaths([ringToPath(hull)], clearance + INTERNAL_SLACK_MM, ARC_TOL_MM), [], FILL.pftNonZero);
  const cleaned = cleanupMultiPoly(grown);
  return cleaned.length > 0 ? cleaned : [{ outer: hull, holes: [] }];
}

/**
 * Final ring cleanup for the spline fitter / mesher: merge vertices closer than MIN_EDGE_MM and
 * drop (nearly) collinear vertices. Rings that collapse below 3 vertices are removed.
 */
function cleanupRing(ring: Ring): Ring {
  let pts = ring.slice();
  for (let pass = 0; pass < 3; pass++) {
    const out: Ring = [];
    for (const p of pts) {
      const last = out[out.length - 1];
      if (last && Math.hypot(p.x - last.x, p.y - last.y) < MIN_EDGE_MM) continue;
      out.push(p);
    }
    while (out.length > 1 && Math.hypot(out[0]!.x - out[out.length - 1]!.x, out[0]!.y - out[out.length - 1]!.y) < MIN_EDGE_MM) out.pop();
    // collinear micro-steps: vertex within 0.1 um of the chord of its neighbours
    const res: Ring = [];
    const n = out.length;
    for (let i = 0; i < n; i++) {
      const a = res.length ? res[res.length - 1]! : out[(i + n - 1) % n]!;
      const b = out[i]!;
      const c = out[(i + 1) % n]!;
      const dx = c.x - a.x;
      const dy = c.y - a.y;
      const len = Math.hypot(dx, dy);
      const cross = len > 0 ? Math.abs((b.x - a.x) * dy - (b.y - a.y) * dx) / len : 0;
      const dot = (b.x - a.x) * dx + (b.y - a.y) * dy;
      if (n - (i - res.length) > 3 && len > 0 && cross < 1e-4 && dot > 0 && dot < len * len) continue;
      res.push(b);
    }
    const changed = res.length !== pts.length;
    pts = res;
    if (!changed) break;
  }
  return pts;
}

function cleanupMultiPoly(mp: MultiPoly): MultiPoly {
  const out: MultiPoly = [];
  for (const p of mp) {
    const outer = cleanupRing(p.outer);
    if (outer.length < 3) continue;
    out.push({ outer, holes: p.holes.map(cleanupRing).filter((h) => h.length >= 3) });
  }
  return out;
}

function polyAbsArea(ring: Ring): number {
  let a = 0;
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const p = ring[i]!;
    const q = ring[(i + 1) % n]!;
    a += p.x * q.y - q.x * p.y;
  }
  return Math.abs(a / 2);
}

/** An island (a hole of the pocket) is printable if it survives an erosion by half the minimum width. */
function islandPrintable(hole: Ring): boolean {
  const eroded = offsetPaths([ringToPath(ensureCCW(hole))], -MIN_ISLAND_WIDTH_MM / 2, 0.02);
  return eroded.some((p) => pathAreaMm2(p) > 1e-4);
}

// ---------------------------------------------------------------------------------------------
// Memoisation: outline identity -> holes identity -> params key -> result
// ---------------------------------------------------------------------------------------------

const MAX_ENTRIES_PER_SHAPE = 24;
const cache = new WeakMap<object, WeakMap<object, Map<string, MultiPoly>>>();

function paramsKey(p: OutlineParams): string {
  return [p.clearanceMm, p.smoothingMm, p.gapFillMm, p.cornerRadiusMm, p.guaranteeFit ? 1 : 0, p.keepHoles ? 1 : 0, p.shape].join('|');
}

function deepFreeze(mp: MultiPoly): MultiPoly {
  for (const p of mp) {
    for (const v of p.outer) Object.freeze(v);
    Object.freeze(p.outer);
    for (const h of p.holes) {
      for (const v of h) Object.freeze(v);
      Object.freeze(h);
    }
    Object.freeze(p.holes);
    Object.freeze(p);
  }
  return Object.freeze(mp) as MultiPoly;
}

/**
 * Memoised pocket. The returned MultiPoly is deeply frozen and shared between callers with the same
 * (outline identity, holes identity, params values); never mutate it.
 */
export function computePocketMemo(outline: Ring, holes: Ring[], params: OutlineParams): MultiPoly {
  let byHoles = cache.get(outline);
  if (!byHoles) {
    byHoles = new WeakMap();
    cache.set(outline, byHoles);
  }
  let byParams = byHoles.get(holes);
  if (!byParams) {
    byParams = new Map();
    byHoles.set(holes, byParams);
  }
  const key = paramsKey(params);
  const hit = byParams.get(key);
  if (hit) {
    // refresh LRU position
    byParams.delete(key);
    byParams.set(key, hit);
    return hit;
  }
  const res = deepFreeze(computePocketUncached(outline, holes, params));
  byParams.set(key, res);
  if (byParams.size > MAX_ENTRIES_PER_SHAPE) {
    const oldest = byParams.keys().next().value;
    if (oldest !== undefined) byParams.delete(oldest);
  }
  return res;
}

