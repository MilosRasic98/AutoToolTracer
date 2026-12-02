/**
 * Kernel-independent curve fitting for the STEP backend (pure TypeScript, no WASM).
 *
 * Turns a densely sampled smooth closed ring (`PolygonProfile.smooth`) into a few exact curve
 * segments (cubic B-splines / lines) and VERIFIES the result before it is handed to OpenCascade:
 *
 *   level 'spline'      ONE periodic cubic B-spline (C2 everywhere, including the seam).
 *                       Least-squares fit with chord-length parameters, Hoschek parameter
 *                       correction and adaptive knot insertion where the residual is too large.
 *   level 'multiSpline' the ring is split at sharp corners (or, without corners, into a few
 *                       chunks); each chunk is an open clamped cubic B-spline whose end points
 *                       interpolate the break vertices and whose end tangents are prescribed
 *                       (shared central-difference tangent at smooth breaks = G1 joints, one-sided
 *                       tangents at real corners). Straight chunks become lines.
 *   level 'polyline'    the input polygon itself (always valid; used as the last resort).
 *
 * Input handling: real outlines (computePocket) are RDP-simplified, i.e. long straight chords
 * next to dense arcs. Before fitting, every chord longer than 0.4 mm gets low-weight points
 * inserted along it, so every knot span has data and straight runs stay straight. A light,
 * scale-aware bending-energy fairing is added (several strengths are tried).
 *
 * Checks for a spline level (all must pass, else the next level is tried):
 *   - vertexDeviation: max distance from every input vertex to the curve <= tolMm;
 *   - polygon deviation: max distance from the curve (sampled every 0.1 mm) to the input
 *     polygon <= tolMm + a sagitta allowance that is only granted on chords that look like samples
 *     of a curve (gentle turning at both ends, not much longer than the neighbours) and is capped
 *     at SAG_CAP_MM, so an accepted curve is always within tolMm + SAG_CAP_MM of the polygon;
 *   - no self-intersection of the sampled curve (and rings of a profile disjoint, see occ.ts);
 *   - same orientation as the input and the seam / joints tangent-continuous (except at
 *     detected corners).
 */
import type { Ring, Vec2 } from '@/core/types';

// ------------------------------------------------------------------------------------------
// Curve representation
// ------------------------------------------------------------------------------------------

/** Cubic B-spline. periodic: `knots` = M distinct values in [knots[0], knots[0] + period), M poles.
 *  open (clamped): `knots` = distinct breakpoints k0 < ... < kn (end multiplicity 4), n + 3 poles. */
export interface BSpline2 {
  kind: 'bspline';
  periodic: boolean;
  knots: number[];
  period: number;
  poles: Vec2[];
}

export interface LineSeg {
  kind: 'line';
  a: Vec2;
  b: Vec2;
}

export type CurveSeg = BSpline2 | LineSeg;

export type FitLevel = 'spline' | 'multiSpline' | 'polyline';

export interface RingFit {
  level: FitLevel;
  /** Segments in ring order, end of one = start of the next, last ends at the start of the first. */
  segments: CurveSeg[];
  /** max distance input vertex -> curve (0 for polyline) */
  vertexDeviationMm: number;
  /** max distance curve -> input polygon (raw, before the sagitta allowance) */
  polygonDeviationMm: number;
  /** max (distance curve -> polygon - sagitta allowance); must be <= tol */
  polygonExcessMm: number;
  /** largest tangent angle jump (degrees) at a joint that is not a detected input corner */
  maxJointKinkDeg: number;
  poleCount: number;
  /** reasons why higher levels were rejected */
  notes: string[];
}

export interface FitOptions {
  /** acceptance tolerance, mm (default 0.03) */
  tolMm?: number;
  /** target tolerance used while fitting (default 0.5 * tolMm) */
  fitTolMm?: number;
  /** skip levels above this one (testing / fallback) */
  maxLevel?: FitLevel;
}

export const DEFAULT_FIT_TOL_MM = 0.03;
const MAX_POLES = 2500;
const MAX_REFINE = 22;
/**
 * Fairing weights (relative to the mean data weight per pole), tried in order: the lighter one
 * gives fewer poles on clean outlines, the stronger one keeps noisy outlines (smoothing 0) from
 * wiggling between the samples.
 */
const FAIRINGS = [1e-4, 1e-3, 1e-2];
const CORNER_DEG = 35;
const SHARP_DEG = 60;

function mod(a: number, m: number): number {
  return ((a % m) + m) % m;
}

/** Flat knot accessor for a spline. */
function flatKnot(s: BSpline2, k: number): number {
  if (s.periodic) {
    const M = s.knots.length;
    const q = Math.floor(k / M);
    return s.knots[k - q * M]! + q * s.period;
  }
  // clamped: flat index 0..3 = k0, 4.. = interior, last 4 = kn
  const n = s.knots.length - 1;
  if (k <= 3) return s.knots[0]!;
  if (k >= n + 3) return s.knots[n]!;
  return s.knots[k - 3]!;
}

function paramRange(s: BSpline2): [number, number] {
  if (s.periodic) return [s.knots[0]!, s.knots[0]! + s.period];
  return [s.knots[0]!, s.knots[s.knots.length - 1]!];
}

/** Span: flat index i with flatKnot(i) <= t < flatKnot(i+1); for periodic t is wrapped first. */
function findSpan(s: BSpline2, t: number): { span: number; t: number } {
  if (s.periodic) {
    const k0 = s.knots[0]!;
    const tt = k0 + mod(t - k0, s.period);
    const M = s.knots.length;
    // binary search in knots
    let lo = 0;
    let hi = M - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (s.knots[mid]! <= tt) lo = mid;
      else hi = mid - 1;
    }
    return { span: lo, t: tt };
  }
  const n = s.knots.length - 1;
  const tt = Math.min(Math.max(t, s.knots[0]!), s.knots[n]!);
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s.knots[mid]! <= tt) lo = mid;
    else hi = mid - 1;
  }
  return { span: lo + 3, t: tt };
}

/** Cubic basis values N[0..3] for flat span i (functions B_{i-3} .. B_i). */
function basis(s: BSpline2, i: number, t: number, out: Float64Array): void {
  const left = [0, 0, 0, 0];
  const right = [0, 0, 0, 0];
  out[0] = 1;
  for (let j = 1; j <= 3; j++) {
    left[j] = t - flatKnot(s, i + 1 - j);
    right[j] = flatKnot(s, i + j) - t;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      const temp = out[r]! / (right[r + 1]! + left[j - r]!);
      out[r] = saved + right[r + 1]! * temp;
      saved = left[j - r]! * temp;
    }
    out[j] = saved;
  }
}

function poleIndex(s: BSpline2, j: number): number {
  return s.periodic ? mod(j, s.poles.length) : j;
}

const scratchN = new Float64Array(4);

export function evalSpline(s: BSpline2, t: number): Vec2 {
  const { span, t: tt } = findSpan(s, t);
  basis(s, span, tt, scratchN);
  let x = 0;
  let y = 0;
  for (let r = 0; r < 4; r++) {
    const p = s.poles[poleIndex(s, span - 3 + r)]!;
    x += scratchN[r]! * p.x;
    y += scratchN[r]! * p.y;
  }
  return { x, y };
}

/** First derivative by central differences (clamped to the range for open splines). */
export function evalTangent(s: BSpline2, t: number): Vec2 {
  const [a, b] = paramRange(s);
  const h = 1e-4 * Math.max(1, b - a) * 0.01;
  let t0 = t - h;
  let t1 = t + h;
  if (!s.periodic) {
    t0 = Math.max(a, t0);
    t1 = Math.min(b, t1);
  }
  const p0 = evalSpline(s, t0);
  const p1 = evalSpline(s, t1);
  return { x: (p1.x - p0.x) / (t1 - t0), y: (p1.y - p0.y) / (t1 - t0) };
}

// ------------------------------------------------------------------------------------------
// Small linear algebra
// ------------------------------------------------------------------------------------------

/**
 * In-place skyline Cholesky solve of SPD A (n x n, row-major, symmetric) for two right-hand
 * sides. B-spline normal matrices are banded (plus a few wrap-around rows for periodic splines),
 * so only entries right of each row's first non-zero are touched. Returns false if not PD.
 */
function choleskySolve2(A: Float64Array, n: number, bx: Float64Array, by: Float64Array): boolean {
  const fnz = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    let f = i;
    for (let k = 0; k < i; k++) {
      if (A[i * n + k] !== 0) {
        f = k;
        break;
      }
    }
    fnz[i] = f;
  }
  for (let j = 0; j < n; j++) {
    let d = A[j * n + j]!;
    for (let k = fnz[j]!; k < j; k++) d -= A[j * n + k]! * A[j * n + k]!;
    if (!(d > 0)) return false;
    const ljj = Math.sqrt(d);
    A[j * n + j] = ljj;
    for (let i = j + 1; i < n; i++) {
      if (fnz[i]! > j) continue;
      let v = A[i * n + j]!;
      for (let k = Math.max(fnz[i]!, fnz[j]!); k < j; k++) v -= A[i * n + k]! * A[j * n + k]!;
      A[i * n + j] = v / ljj;
    }
  }
  for (const b of [bx, by]) {
    for (let i = 0; i < n; i++) {
      let v = b[i]!;
      for (let k = fnz[i]!; k < i; k++) v -= A[i * n + k]! * b[k]!;
      b[i] = v / A[i * n + i]!;
    }
    for (let i = n - 1; i >= 0; i--) {
      let v = b[i]!;
      for (let k = i + 1; k < n; k++) if (fnz[k]! <= i) v -= A[k * n + i]! * b[k]!;
      b[i] = v / A[i * n + i]!;
    }
  }
  return true;
}

// ------------------------------------------------------------------------------------------
// Geometry helpers
// ------------------------------------------------------------------------------------------

function sub(a: Vec2, b: Vec2): Vec2 {
  return { x: a.x - b.x, y: a.y - b.y };
}
function len(v: Vec2): number {
  return Math.hypot(v.x, v.y);
}
function norm(v: Vec2): Vec2 {
  const l = len(v) || 1;
  return { x: v.x / l, y: v.y / l };
}

function distPointSeg(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

function signedAreaPts(pts: Vec2[]): number {
  let s = 0;
  for (let i = 0, n = pts.length; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    s += a.x * b.y - b.x * a.y;
  }
  return s / 2;
}

/** Remove consecutive (and closing) duplicates closer than eps. */
export function cleanRing(ring: Ring, eps = 1e-6): Ring {
  const out: Ring = [];
  for (const p of ring) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) <= eps && Math.abs(last.y - p.y) <= eps) continue;
    out.push({ x: p.x, y: p.y });
  }
  while (out.length > 1) {
    const a = out[0]!;
    const b = out[out.length - 1]!;
    if (Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps) out.pop();
    else break;
  }
  return out;
}

/** Curvature of the circle through three points (0 if collinear). */
function circumCurvature(a: Vec2, b: Vec2, c: Vec2): number {
  const ab = len(sub(b, a));
  const bc = len(sub(c, b));
  const ca = len(sub(a, c));
  const cross = Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
  const d = ab * bc * ca;
  return d > 0 ? (2 * cross) / d : 0;
}

/** Absolute cap on the extra deviation allowed from one chord (on top of the tolerance). */
export const SAG_CAP_MM = 0.03;
/** Curvature is only estimated at vertices turning less than this (sharp corners are corners). */
const SMOOTH_TURN_DEG = 25;
/** A chord much longer than a neighbour is a straight run, not a sample of a curve. */
const CHORD_RATIO = 2.5;

/**
 * Extra deviation a smooth curve through the samples may legitimately have from chord i
 * (Q_i -> Q_i+1): the sagitta of the local circle, k*L^2/8, but
 *   - only where the samples look like a sampled curve: both end vertices turn gently and the
 *     chord is not much longer than its neighbours (a long chord is a straight run: 0);
 *   - capped at SAG_CAP_MM.
 * So the accepted curve is always within tol + SAG_CAP_MM of the input polygon.
 */
function chordAllowance(Q: Vec2[], closed: boolean): Float64Array {
  const n = Q.length;
  const nseg = closed ? n : n - 1;
  const out = new Float64Array(nseg);
  const has = (i: number) => closed || (i >= 0 && i < n);
  const at = (i: number) => Q[closed ? mod(i, n) : i]!;
  const segLen = (i: number) => (has(i) && has(i + 1) ? len(sub(at(i + 1), at(i))) : Infinity);
  for (let i = 0; i < nseg; i++) {
    const l = segLen(i);
    if (!has(i - 1) || !has(i + 2)) continue;
    const turnA = turningAt(at(i - 1), at(i), at(i + 1));
    const turnB = turningAt(at(i), at(i + 1), at(i + 2));
    if (turnA > SMOOTH_TURN_DEG || turnB > SMOOTH_TURN_DEG) continue;
    if (l > CHORD_RATIO * Math.min(segLen(i - 1), segLen(i + 1))) continue;
    const k = Math.max(circumCurvature(at(i - 1), at(i), at(i + 1)), circumCurvature(at(i), at(i + 1), at(i + 2)));
    out[i] = Math.min((k * l * l) / 8, l / 2, SAG_CAP_MM);
  }
  return out;
}

function turningAt(a: Vec2, b: Vec2, c: Vec2): number {
  const u = sub(b, a);
  const v = sub(c, b);
  return (Math.abs(Math.atan2(u.x * v.y - u.y * v.x, u.x * v.x + u.y * v.y)) * 180) / Math.PI;
}

/** Fitting data: the input vertices plus points inserted along long chords. */
interface Dense {
  P: Vec2[];
  /** least-squares weight (1 for input vertices, INSERTED_WEIGHT for inserted points) */
  w: Float64Array;
  /** allowed distance of the curve from this point while fitting, beyond fitTol */
  extra: Float64Array;
  /** original chord index the point lies on (input vertex i -> chord i) */
  chord: Int32Array;
  vertex: Uint8Array;
}

/** Max chord length after densification. RDP-simplified outlines have long straight chords. */
const DENSIFY_MM = 0.4;
const INSERTED_WEIGHT = 0.25;

/** Densify Q[first..last] (indices mod n for closed rings; last vertex included when open). */
function densify(Q: Vec2[], allow: Float64Array, first: number, count: number, closed: boolean): Dense {
  const n = Q.length;
  const P: Vec2[] = [];
  const w: number[] = [];
  const extra: number[] = [];
  const chord: number[] = [];
  const vertex: number[] = [];
  const nChords = closed ? count : count - 1;
  for (let k = 0; k < nChords; k++) {
    const i = mod(first + k, n);
    const a = Q[i]!;
    const b = Q[(i + 1) % n]!;
    P.push(a);
    w.push(1);
    extra.push(0);
    chord.push(i);
    vertex.push(1);
    const m = Math.ceil(len(sub(b, a)) / DENSIFY_MM);
    for (let j = 1; j < m; j++) {
      P.push({ x: a.x + ((b.x - a.x) * j) / m, y: a.y + ((b.y - a.y) * j) / m });
      w.push(INSERTED_WEIGHT);
      extra.push(allow[i]!);
      chord.push(i);
      vertex.push(0);
    }
  }
  if (!closed) {
    const i = mod(first + count - 1, n);
    P.push(Q[i]!);
    w.push(1);
    extra.push(0);
    chord.push(i);
    vertex.push(1);
  }
  return { P, w: Float64Array.from(w), extra: Float64Array.from(extra), chord: Int32Array.from(chord), vertex: Uint8Array.from(vertex) };
}

function turningDeg(Q: Vec2[], i: number): number {
  const n = Q.length;
  const a = Q[mod(i - 1, n)]!;
  const b = Q[i]!;
  const c = Q[mod(i + 1, n)]!;
  const u = sub(b, a);
  const v = sub(c, b);
  const ang = Math.atan2(u.x * v.y - u.y * v.x, u.x * v.x + u.y * v.y);
  return (Math.abs(ang) * 180) / Math.PI;
}

// ------------------------------------------------------------------------------------------
// Fitting core (shared by periodic and open)
// ------------------------------------------------------------------------------------------

interface FitProblem {
  /** data points */
  Q: Vec2[];
  /** least-squares weights */
  w: Float64Array;
  /** per-point extra tolerance beyond fitTol (refinement criterion) */
  extra: Float64Array;
  /** current parameters (same length as Q) */
  t: Float64Array;
  /** indices of t that must not move (open: the end points) */
  fixedParam: (i: number) => boolean;
}

/**
 * Least-squares solve of the free poles of spline `s` (poles marked free) given data. Fixed poles
 * are kept. Returns false if the system is singular.
 */
function solvePoles(s: BSpline2, prob: FitProblem, free: number[], lambda: number): boolean {
  const nFree = free.length;
  if (nFree === 0) return true;
  const col = new Int32Array(s.poles.length).fill(-1);
  free.forEach((j, k) => (col[j] = k));
  const A = new Float64Array(nFree * nFree);
  const bx = new Float64Array(nFree);
  const by = new Float64Array(nFree);
  const N = new Float64Array(4);
  const idx = [0, 0, 0, 0];
  for (let i = 0; i < prob.Q.length; i++) {
    const { span, t } = findSpan(s, prob.t[i]!);
    basis(s, span, t, N);
    const wi = prob.w[i]!;
    let rx = prob.Q[i]!.x;
    let ry = prob.Q[i]!.y;
    for (let r = 0; r < 4; r++) {
      const j = poleIndex(s, span - 3 + r);
      idx[r] = j;
      if (col[j]! < 0) {
        rx -= N[r]! * s.poles[j]!.x;
        ry -= N[r]! * s.poles[j]!.y;
      }
    }
    for (let r = 0; r < 4; r++) {
      const cr = col[idx[r]!]!;
      if (cr < 0) continue;
      bx[cr] += wi * N[r]! * rx;
      by[cr] += wi * N[r]! * ry;
      for (let q = 0; q < 4; q++) {
        const cq = col[idx[q]!]!;
        if (cq < 0) continue;
        A[cr * nFree + cq] += wi * N[r]! * N[q]!;
      }
    }
  }
  // Fairing: a discrete bending energy  sum_d |second difference of the poles|^2 / h_d^3
  // (h_d = local pole spacing in parameter = arc length), i.e. ~ integral of curvature^2.
  // Scale-aware: negligible on coarse spans of a smooth outline (no shrinking of arcs), strong
  // where knots are dense, which is where an over-fitted curve would wiggle between samples.
  const M = s.poles.length;
  const w = [1, -2, 1];
  const nd = s.periodic ? M : M - 2;
  const greville = (j: number) => (flatKnot(s, j + 1) + flatKnot(s, j + 2) + flatKnot(s, j + 3)) / 3;
  for (let d = 0; d < nd; d++) {
    const j0 = s.periodic ? d - 1 : d;
    const js = s.periodic ? [mod(d - 1, M), d, mod(d + 1, M)] : [d, d + 1, d + 2];
    const h = Math.max(1e-6, (greville(j0 + 2) - greville(j0)) / 2);
    const lam = lambda / (h * h * h);
    let rx = 0;
    let ry = 0;
    for (let r = 0; r < 3; r++) {
      if (col[js[r]!]! < 0) {
        rx -= w[r]! * s.poles[js[r]!]!.x;
        ry -= w[r]! * s.poles[js[r]!]!.y;
      }
    }
    for (let r = 0; r < 3; r++) {
      const cr = col[js[r]!]!;
      if (cr < 0) continue;
      bx[cr] += lam * w[r]! * rx;
      by[cr] += lam * w[r]! * ry;
      for (let q = 0; q < 3; q++) {
        const cq = col[js[q]!]!;
        if (cq < 0) continue;
        A[cr * nFree + cq] += lam * w[r]! * w[q]!;
      }
    }
  }
  if (!choleskySolve2(A, nFree, bx, by)) return false;
  free.forEach((j, k) => (s.poles[j] = { x: bx[k]!, y: by[k]! }));
  return true;
}

/** Newton foot-point correction of the data parameters. Returns the per-point distances. */
function correctParams(s: BSpline2, prob: FitProblem, iterations: number): Float64Array {
  const n = prob.Q.length;
  const [a, b] = paramRange(s);
  const h = 1e-3;
  const dist = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const Q = prob.Q[i]!;
    let t = prob.t[i]!;
    if (!prob.fixedParam(i)) {
      const lo = i > 0 ? prob.t[i - 1]! : s.periodic ? prob.t[n - 1]! - s.period : a;
      const hi = i + 1 < n ? prob.t[i + 1]! : s.periodic ? prob.t[0]! + s.period : b;
      for (let it = 0; it < iterations; it++) {
        const c = evalSpline(s, t);
        const c0 = evalSpline(s, t - h);
        const c1 = evalSpline(s, t + h);
        const d1x = (c1.x - c0.x) / (2 * h);
        const d1y = (c1.y - c0.y) / (2 * h);
        const d2x = (c1.x - 2 * c.x + c0.x) / (h * h);
        const d2y = (c1.y - 2 * c.y + c0.y) / (h * h);
        const ex = c.x - Q.x;
        const ey = c.y - Q.y;
        const f = ex * d1x + ey * d1y;
        const fp = d1x * d1x + d1y * d1y + ex * d2x + ey * d2y;
        if (!(fp > 0)) break;
        let tn = t - f / fp;
        // stay strictly between the neighbours to keep the parameters monotone
        const margin = 0.02 * Math.max(0, hi - lo);
        tn = Math.max(lo + margin, Math.min(hi - margin, tn));
        if (!s.periodic) tn = Math.max(a, Math.min(b, tn));
        if (Math.abs(tn - t) < 1e-9) {
          t = tn;
          break;
        }
        t = tn;
      }
      prob.t[i] = t;
    }
  }
  // Keep the parameters strictly increasing (the windowed checks rely on the ordering): a point
  // that ended up at or before its predecessor is put just after it.
  const [lo0, hi0] = s.periodic ? [prob.t[0]!, prob.t[0]! + s.period] : [a, b];
  const gap = 1e-9 * Math.max(1, hi0 - lo0);
  for (let i = 1; i < n; i++) {
    if (prob.fixedParam(i)) continue;
    const next = i + 1 < n ? prob.t[i + 1]! : hi0;
    if (!(prob.t[i]! > prob.t[i - 1]!) || !(prob.t[i]! < next)) {
      prob.t[i] = Math.min(prob.t[i - 1]! + gap, (prob.t[i - 1]! + next) / 2);
    }
  }
  for (let i = 0; i < n; i++) {
    const c = evalSpline(s, prob.t[i]!);
    dist[i] = Math.hypot(c.x - prob.Q[i]!.x, c.y - prob.Q[i]!.y);
  }
  return dist;
}

interface FitResult {
  spline: BSpline2;
  t: Float64Array;
  dist: Float64Array;
  /** max distance of a weight-1 (input vertex) point */
  maxDist: number;
  /** max (dist - fitTol - extra) over all points; <= 0 means converged */
  excess: number;
}

/**
 * Adaptive fit: fit, correct parameters, insert knots in spans whose residual exceeds fitTol.
 * `makeFree` returns the free pole indices for the current spline (and may set fixed poles).
 */
function adaptiveFit(
  initial: BSpline2,
  prob: FitProblem,
  fitTol: number,
  makeFree: (s: BSpline2) => number[],
  fairing: number,
): FitResult | null {
  let s = initial;
  let best: FitResult | null = null;
  for (let iter = 0; iter < MAX_REFINE; iter++) {
    const free = makeFree(s);
    let wsum = 0;
    for (const wi of prob.w) wsum += wi;
    const [pa, pb] = paramRange(s);
    const lambda = fairing * (wsum / Math.max(1e-9, pb - pa));
    if (!solvePoles(s, prob, free, lambda)) return best;
    let dist = correctParams(s, prob, 3);
    if (!solvePoles(s, prob, free, lambda)) return best;
    dist = correctParams(s, prob, 3);
    let maxDist = 0;
    let excess = -Infinity;
    for (let i = 0; i < dist.length; i++) {
      if (prob.w[i] === 1) maxDist = Math.max(maxDist, dist[i]!);
      excess = Math.max(excess, dist[i]! - fitTol - prob.extra[i]!);
    }
    const res: FitResult = { spline: cloneSpline(s), t: Float64Array.from(prob.t), dist, maxDist, excess };
    if (!best || excess < best.excess) best = res;
    if (excess <= 0) return res;
    // refine: split spans that contain a bad point and enough data
    const nSpan = s.periodic ? s.knots.length : s.knots.length - 1;
    const bad = new Uint8Array(nSpan);
    const count = new Int32Array(nSpan);
    for (let i = 0; i < prob.Q.length; i++) {
      const { span } = findSpan(s, prob.t[i]!);
      const k = s.periodic ? span : span - 3;
      count[k]++;
      if (dist[i]! > fitTol + prob.extra[i]!) bad[k] = 1;
    }
    const knots: number[] = [];
    let inserted = 0;
    for (let k = 0; k < nSpan; k++) {
      knots.push(s.knots[k]!);
      const a = s.knots[k]!;
      const b = s.periodic ? (k + 1 < nSpan ? s.knots[k + 1]! : s.knots[0]! + s.period) : s.knots[k + 1]!;
      if (bad[k] && count[k]! >= 2) {
        knots.push((a + b) / 2);
        inserted++;
      }
    }
    if (!s.periodic) knots.push(s.knots[nSpan]!);
    if (inserted === 0) return best;
    const nPoles = s.periodic ? knots.length : knots.length + 2;
    if (nPoles > MAX_POLES || nPoles > prob.Q.length) return best;
    s = resampleSpline(s, knots);
  }
  return best;
}

function cloneSpline(s: BSpline2): BSpline2 {
  return { ...s, knots: [...s.knots], poles: s.poles.map((p) => ({ ...p })) };
}

/** New spline with the given knots, poles initialised by sampling the old curve (rough start). */
function resampleSpline(s: BSpline2, knots: number[]): BSpline2 {
  const nPoles = s.periodic ? knots.length : knots.length + 2;
  const out: BSpline2 = { kind: 'bspline', periodic: s.periodic, knots, period: s.period, poles: [] };
  for (let j = 0; j < nPoles; j++) {
    // Greville abscissa
    const g = (flatKnot(out, j + 1) + flatKnot(out, j + 2) + flatKnot(out, j + 3)) / 3;
    out.poles.push(evalSpline(s, g));
  }
  return out;
}

function chordParams(Q: Vec2[], closed: boolean): { t: Float64Array; total: number } {
  const n = Q.length;
  const t = new Float64Array(n);
  let acc = 0;
  for (let i = 1; i < n; i++) {
    acc += len(sub(Q[i]!, Q[i - 1]!));
    t[i] = acc;
  }
  const total = closed ? acc + len(sub(Q[0]!, Q[n - 1]!)) : acc;
  return { t, total };
}

// ------------------------------------------------------------------------------------------
// Level 1: periodic
// ------------------------------------------------------------------------------------------

function fitPeriodic(D: Dense, fitTol: number, fairing: number): FitResult | null {
  const Q = D.P;
  const n = Q.length;
  if (n < 8) return null;
  const { t, total } = chordParams(Q, true);
  const M0 = Math.max(8, Math.min(Math.floor(n / 3), Math.ceil(total / 5)));
  const knots: number[] = [];
  for (let k = 0; k < M0; k++) knots.push((k / M0) * total);
  const s: BSpline2 = { kind: 'bspline', periodic: true, knots, period: total, poles: [] };
  // initial poles: data at Greville abscissae (index lookup)
  for (let j = 0; j < M0; j++) s.poles.push({ x: 0, y: 0 });
  const prob: FitProblem = { Q, w: D.w, extra: D.extra, t, fixedParam: () => false };
  return adaptiveFit(s, prob, fitTol, (sp) => sp.poles.map((_, j) => j), fairing);
}

// ------------------------------------------------------------------------------------------
// Level 2: open clamped pieces with prescribed end tangents
// ------------------------------------------------------------------------------------------

function fitOpen(D: Dense, T0: Vec2, T1: Vec2, fitTol: number, fairing: number): FitResult | null {
  const Q = D.P;
  const n = Q.length;
  if (n < 2) return null;
  const { t, total } = chordParams(Q, false);
  if (!(total > 0)) return null;
  const nInt = Math.max(0, Math.min(Math.floor((n - 2) / 3), Math.ceil(total / 5) - 1));
  const knots: number[] = [0];
  for (let k = 1; k <= nInt; k++) knots.push((k / (nInt + 1)) * total);
  knots.push(total);
  const s: BSpline2 = { kind: 'bspline', periodic: false, knots, period: total, poles: [] };
  for (let j = 0; j < knots.length + 2; j++) s.poles.push({ ...Q[0]! });
  const prob: FitProblem = { Q, w: D.w, extra: D.extra, t, fixedParam: (i) => i === 0 || i === n - 1 };
  const t0 = norm(T0);
  const t1 = norm(T1);
  const makeFree = (sp: BSpline2) => {
    const m = sp.poles.length;
    const k = sp.knots;
    const h0 = k[1]! - k[0]!;
    const h1 = k[k.length - 1]! - k[k.length - 2]!;
    sp.poles[0] = { ...Q[0]! };
    sp.poles[m - 1] = { ...Q[n - 1]! };
    sp.poles[1] = { x: Q[0]!.x + (h0 / 3) * t0.x, y: Q[0]!.y + (h0 / 3) * t0.y };
    sp.poles[m - 2] = { x: Q[n - 1]!.x - (h1 / 3) * t1.x, y: Q[n - 1]!.y - (h1 / 3) * t1.y };
    const free: number[] = [];
    for (let j = 2; j < m - 2; j++) free.push(j);
    return free;
  };
  return adaptiveFit(s, prob, fitTol, makeFree, fairing);
}

// ------------------------------------------------------------------------------------------
// Sampling + validation
// ------------------------------------------------------------------------------------------

export interface CurveSample {
  p: Vec2;
  /** index of the input vertex this sample comes after (for windowed polygon distance) */
  dataIndex: number;
  /** true if the sample is an exact segment start (joint) */
  joint: boolean;
}

/** Sample spline with ~`step` spacing. dataT = corrected params of the data points (monotone). */
function sampleSpline(
  s: BSpline2,
  dataT: Float64Array,
  chordOf: Int32Array,
  step: number,
  out: CurveSample[],
): void {
  const [a, b] = paramRange(s);
  const n = Math.max(8, Math.ceil((b - a) / step));
  let di = 0;
  const t0 = dataT[0]!;
  for (let k = 0; k < n; k++) {
    const t = s.periodic ? t0 + ((b - a) * k) / n : a + ((b - a) * k) / n;
    while (di + 1 < dataT.length && dataT[di + 1]! <= t) di++;
    out.push({ p: evalSpline(s, t), dataIndex: chordOf[di]!, joint: k === 0 });
  }
}

function polygonExcess(
  samples: CurveSample[],
  Q: Vec2[],
  allow: Float64Array,
  tol: number,
): { maxDist: number; maxExcess: number } {
  const n = Q.length;
  let maxDist = 0;
  let maxExcess = -Infinity;
  const W = 2;
  for (const smp of samples) {
    let best = Infinity;
    let bestExcess = Infinity;
    for (let w = -W; w <= W; w++) {
      const i = mod(smp.dataIndex + w, n);
      const d = distPointSeg(smp.p, Q[i]!, Q[(i + 1) % n]!);
      best = Math.min(best, d);
      bestExcess = Math.min(bestExcess, d - allow[i]!);
    }
    maxDist = Math.max(maxDist, best);
    maxExcess = Math.max(maxExcess, bestExcess);
  }
  return { maxDist, maxExcess: maxExcess - tol };
}

/** Sample a fitted ring as a closed polyline (for self-intersection / disjointness checks). */
export function sampleRingFit(fit: RingFit, step = 0.2): Vec2[] {
  const out: Vec2[] = [];
  for (const seg of fit.segments) {
    if (seg.kind === 'line') {
      out.push(seg.a);
      continue;
    }
    const [a, b] = paramRange(seg);
    const n = Math.max(8, Math.ceil((b - a) / step));
    for (let k = 0; k < n; k++) out.push(evalSpline(seg, a + ((b - a) * k) / n));
  }
  return out;
}

function segsIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const o = (p: Vec2, q: Vec2, r: Vec2) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = o(c, d, a);
  const d2 = o(c, d, b);
  const d3 = o(a, b, c);
  const d4 = o(a, b, d);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  const eps = 1e-12;
  const onSeg = (p: Vec2, q: Vec2, r: Vec2) =>
    Math.min(p.x, q.x) - eps <= r.x && r.x <= Math.max(p.x, q.x) + eps &&
    Math.min(p.y, q.y) - eps <= r.y && r.y <= Math.max(p.y, q.y) + eps;
  if (Math.abs(d1) <= eps && onSeg(c, d, a)) return true;
  if (Math.abs(d2) <= eps && onSeg(c, d, b)) return true;
  if (Math.abs(d3) <= eps && onSeg(a, b, c)) return true;
  if (Math.abs(d4) <= eps && onSeg(a, b, d)) return true;
  return false;
}

/**
 * True if the closed polylines neither self-intersect nor intersect each other (adjacent
 * segments of the same ring excepted). Grid-hashed, ~O(n).
 */
export function polylinesSimpleAndDisjoint(rings: Vec2[][]): boolean {
  interface S { r: number; i: number; a: Vec2; b: Vec2 }
  const segs: S[] = [];
  let totalLen = 0;
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r]!;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % ring.length]!;
      segs.push({ r, i, a, b });
      totalLen += len(sub(b, a));
    }
  }
  if (segs.length < 3) return true;
  const cell = Math.max(1e-3, (totalLen / segs.length) * 2);
  const grid = new Map<string, number[]>();
  segs.forEach((s, k) => {
    const x0 = Math.floor(Math.min(s.a.x, s.b.x) / cell);
    const x1 = Math.floor(Math.max(s.a.x, s.b.x) / cell);
    const y0 = Math.floor(Math.min(s.a.y, s.b.y) / cell);
    const y1 = Math.floor(Math.max(s.a.y, s.b.y) / cell);
    for (let x = x0; x <= x1; x++)
      for (let y = y0; y <= y1; y++) {
        const key = `${x},${y}`;
        let list = grid.get(key);
        if (!list) grid.set(key, (list = []));
        list.push(k);
      }
  });
  const tested = new Set<number>();
  for (const list of grid.values()) {
    for (let u = 0; u < list.length; u++)
      for (let v = u + 1; v < list.length; v++) {
        const k1 = Math.min(list[u]!, list[v]!);
        const k2 = Math.max(list[u]!, list[v]!);
        const key = k1 * segs.length + k2;
        if (tested.has(key)) continue;
        tested.add(key);
        const s1 = segs[k1]!;
        const s2 = segs[k2]!;
        if (s1.r === s2.r) {
          const n = rings[s1.r]!.length;
          if (mod(s1.i - s2.i, n) === 1 || mod(s2.i - s1.i, n) === 1) continue;
        }
        if (segsIntersect(s1.a, s1.b, s2.a, s2.b)) return false;
      }
  }
  return true;
}

function angleBetweenDeg(u: Vec2, v: Vec2): number {
  const a = Math.atan2(u.x * v.y - u.y * v.x, u.x * v.x + u.y * v.y);
  return (Math.abs(a) * 180) / Math.PI;
}

// ------------------------------------------------------------------------------------------
// Ring fitting with fallbacks
// ------------------------------------------------------------------------------------------

export function polylineFit(Q: Vec2[], notes: string[] = []): RingFit {
  const segments: CurveSeg[] = Q.map((a, i) => ({ kind: 'line', a, b: Q[(i + 1) % Q.length]! }) as LineSeg);
  return {
    level: 'polyline',
    segments,
    vertexDeviationMm: 0,
    polygonDeviationMm: 0,
    polygonExcessMm: -Infinity,
    maxJointKinkDeg: 0,
    poleCount: 0,
    notes,
  };
}

function tryPeriodic(Q: Vec2[], tol: number, fitTol: number, allow: Float64Array, notes: string[], fairing: number): RingFit | null {
  const D = densify(Q, allow, 0, Q.length, true);
  const res = fitPeriodic(D, fitTol, fairing);
  if (!res) {
    notes.push('spline: fit failed');
    return null;
  }
  if (res.maxDist > tol) {
    notes.push(`spline: vertex deviation ${res.maxDist.toFixed(4)} mm > ${tol}`);
    return null;
  }
  const samples: CurveSample[] = [];
  sampleSpline(res.spline, res.t, D.chord, 0.1, samples);
  const ex = polygonExcess(samples, Q, allow, tol);
  if (ex.maxExcess > 0) {
    notes.push(`spline: polygon deviation ${ex.maxDist.toFixed(4)} mm exceeds the tolerance`);
    return null;
  }
  if (Math.sign(signedAreaPts(samples.map((s) => s.p))) !== Math.sign(signedAreaPts(Q))) {
    notes.push('spline: orientation flipped');
    return null;
  }
  const fit: RingFit = {
    level: 'spline',
    segments: [res.spline],
    vertexDeviationMm: res.maxDist,
    polygonDeviationMm: ex.maxDist,
    polygonExcessMm: ex.maxExcess,
    maxJointKinkDeg: 0, // periodic cubic: C2 at the seam by construction
    poleCount: res.spline.poles.length,
    notes,
  };
  if (!polylinesSimpleAndDisjoint([samples.map((s) => s.p)])) {
    notes.push('spline: self-intersection');
    return null;
  }
  return fit;
}

/** Break indices for the multi-spline level: sharp corners, else evenly spaced. */
function breakIndices(Q: Vec2[]): { idx: number[]; corner: boolean[] } {
  const n = Q.length;
  const turn = Q.map((_, i) => turningDeg(Q, i));
  let idx: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = turn[i]!;
    // a corner: a local maximum of the turning above CORNER_DEG, or any very sharp turn (so that
    // the 3 vertices of a narrow spike or notch are all corners)
    if (t > SHARP_DEG || (t > CORNER_DEG && t >= turn[mod(i - 1, n)]! && t > turn[(i + 1) % n]!)) idx.push(i);
  }
  const corner = new Set(idx);
  // split long chunks so that each piece stays small
  const maxPts = 250;
  if (idx.length === 0) {
    const k = Math.max(3, Math.ceil(n / maxPts));
    idx = Array.from({ length: k }, (_, j) => Math.floor((j * n) / k));
  } else {
    const extra: number[] = [];
    for (let j = 0; j < idx.length; j++) {
      const a = idx[j]!;
      const b = j + 1 < idx.length ? idx[j + 1]! : idx[0]! + n;
      const k = Math.ceil((b - a) / maxPts);
      for (let q = 1; q < k; q++) extra.push(mod(a + Math.floor(((b - a) * q) / k), n));
    }
    idx = [...idx, ...extra].sort((x, y) => x - y);
  }
  return { idx, corner: idx.map((i) => corner.has(i)) };
}

function tryMulti(Q: Vec2[], tol: number, fitTol: number, allow: Float64Array, notes: string[], fairing: number): RingFit | null {
  const n = Q.length;
  const { idx, corner } = breakIndices(Q);
  const segments: CurveSeg[] = [];
  /** true if segment k starts at an input corner (a tangent jump is legitimate there) */
  const startsAtCorner: boolean[] = [];
  const samples: CurveSample[] = [];
  let vdev = 0;
  let poles = 0;
  // Bessel tangent (chord-length weighted): good for unevenly spaced samples
  const central = (i: number) => {
    const u1 = sub(Q[i]!, Q[mod(i - 1, n)]!);
    const u2 = sub(Q[(i + 1) % n]!, Q[i]!);
    const l1 = len(u1) || 1;
    const l2 = len(u2) || 1;
    return norm({ x: (l2 * u1.x) / l1 + (l1 * u2.x) / l2, y: (l2 * u1.y) / l1 + (l1 * u2.y) / l2 });
  };
  for (let j = 0; j < idx.length; j++) {
    const a = idx[j]!;
    const bRaw = j + 1 < idx.length ? idx[j + 1]! : idx[0]! + n;
    const pts: Vec2[] = [];
    for (let i = a; i <= bRaw; i++) pts.push(Q[i % n]!);
    const startCorner = corner[j]!;
    const endCorner = corner[(j + 1) % idx.length]!;
    const chordA = pts[0]!;
    const chordB = pts[pts.length - 1]!;
    let straight = pts.length <= 3;
    if (!straight) {
      let m = 0;
      for (const p of pts) m = Math.max(m, distPointSeg(p, chordA, chordB));
      straight = m <= fitTol * 0.5;
    }
    if (straight) {
      // tiny chunk: its own vertices; straight chunk: one line. Lines may kink at both ends.
      const verts = pts.length <= 3 ? pts : [chordA, chordB];
      for (let k = 0; k + 1 < verts.length; k++) {
        segments.push({ kind: 'line', a: verts[k]!, b: verts[k + 1]! });
        startsAtCorner.push(true);
      }
      const d = sub(chordB, chordA);
      const l2 = d.x * d.x + d.y * d.y || 1;
      for (let k = 0; k + 1 < pts.length; k++) {
        let p = pts[k]!;
        if (pts.length > 3) {
          const u = ((p.x - chordA.x) * d.x + (p.y - chordA.y) * d.y) / l2;
          p = { x: chordA.x + u * d.x, y: chordA.y + u * d.y };
        }
        samples.push({ p, dataIndex: (a + k) % n, joint: k === 0 });
      }
      continue;
    }
    const T0 = startCorner ? norm(sub(pts[1]!, pts[0]!)) : central(a % n);
    const T1 = endCorner ? norm(sub(pts[pts.length - 1]!, pts[pts.length - 2]!)) : central(bRaw % n);
    const D = densify(Q, allow, a, bRaw - a + 1, false);
    const res = fitOpen(D, T0, T1, fitTol, fairing);
    if (!res || res.maxDist > tol) {
      notes.push(`multiSpline: chunk ${j} deviation ${res ? res.maxDist.toFixed(4) : 'n/a'} mm`);
      return null;
    }
    vdev = Math.max(vdev, res.maxDist);
    poles += res.spline.poles.length;
    segments.push(res.spline);
    startsAtCorner.push(startCorner);
    sampleSpline(res.spline, res.t, D.chord, 0.1, samples);
  }
  const ex = polygonExcess(samples, Q, allow, tol);
  if (ex.maxExcess > 0) {
    notes.push(`multiSpline: polygon deviation ${ex.maxDist.toFixed(4)} mm exceeds the tolerance`);
    return null;
  }
  // tangent continuity at spline-spline joints that are not input corners
  let kink = 0;
  for (let j = 0; j < segments.length; j++) {
    const s1 = segments[j]!;
    const k2 = (j + 1) % segments.length;
    const s2 = segments[k2]!;
    if (s1.kind !== 'bspline' || s2.kind !== 'bspline' || startsAtCorner[k2]) continue;
    kink = Math.max(kink, angleBetweenDeg(evalTangent(s1, paramRange(s1)[1]), evalTangent(s2, paramRange(s2)[0])));
  }
  if (kink > 0.5) {
    notes.push(`multiSpline: joint kink ${kink.toFixed(2)} deg`);
    return null;
  }
  const pts = samples.map((s) => s.p);
  if (Math.sign(signedAreaPts(pts)) !== Math.sign(signedAreaPts(Q))) {
    notes.push('multiSpline: orientation flipped');
    return null;
  }
  if (!polylinesSimpleAndDisjoint([pts])) {
    notes.push('multiSpline: self-intersection');
    return null;
  }
  return {
    level: 'multiSpline',
    segments,
    vertexDeviationMm: vdev,
    polygonDeviationMm: ex.maxDist,
    polygonExcessMm: ex.maxExcess,
    maxJointKinkDeg: kink,
    poleCount: poles,
    notes,
  };
}

const LEVEL_ORDER: FitLevel[] = ['spline', 'multiSpline', 'polyline'];

/**
 * Fit a closed smooth ring (orientation preserved). Never throws; the worst case is the polyline.
 */
export function fitSmoothRing(ring: Ring, opts: FitOptions = {}): RingFit {
  const tol = opts.tolMm ?? DEFAULT_FIT_TOL_MM;
  const fitTol = opts.fitTolMm ?? tol * 0.5;
  const Q = cleanRing(ring);
  const notes: string[] = [];
  const maxLevel = LEVEL_ORDER.indexOf(opts.maxLevel ?? 'spline');
  if (Q.length < 3) return polylineFit(Q, ['degenerate ring']);
  const allow = chordAllowance(Q, true);
  try {
    if (maxLevel <= 0) {
      for (const fairing of FAIRINGS) {
        const f = tryPeriodic(Q, tol, fitTol, allow, notes, fairing);
        if (f) return f;
      }
    }
    if (maxLevel <= 1) {
      for (const fairing of FAIRINGS) {
        const f = tryMulti(Q, tol, fitTol, allow, notes, fairing);
        if (f) return f;
      }
    }
  } catch (err) {
    notes.push(`fit error: ${(err as Error).message}`);
  }
  return polylineFit(Q, notes);
}

