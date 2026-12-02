/**
 * Pure ellipse maths for the vision module: normalisation, radial distances, a numerically stable
 * direct least-squares fit (Halir & Flusser 1998) and a robust (IRLS + geometric polish) wrapper.
 * No OpenCV, no side effects.
 *
 * All coordinates are photo px (x right, y DOWN). `EllipsePx.angleRad` is the direction of the
 * major axis, (cos a, sin a) in those coordinates.
 */
import type { EllipsePx, Vec2 } from '@/core/types';

/** Return a copy with rx >= ry and angleRad normalised to (-pi/2, pi/2]. */
export function normalizeEllipse(e: EllipsePx): EllipsePx {
  let { rx, ry, angleRad } = e;
  rx = Math.abs(rx);
  ry = Math.abs(ry);
  if (ry > rx) {
    const t = rx;
    rx = ry;
    ry = t;
    angleRad += Math.PI / 2;
  }
  angleRad %= Math.PI;
  if (angleRad > Math.PI / 2) angleRad -= Math.PI;
  if (angleRad <= -Math.PI / 2) angleRad += Math.PI;
  return { cx: e.cx, cy: e.cy, rx, ry, angleRad };
}

/** Distance from the centre to the ellipse along the direction `theta` (radians, px frame). */
export function ellipseRadiusAt(e: EllipsePx, theta: number): number {
  const c = Math.cos(theta - e.angleRad);
  const s = Math.sin(theta - e.angleRad);
  return 1 / Math.sqrt((c * c) / (e.rx * e.rx) + (s * s) / (e.ry * e.ry));
}

/**
 * Signed distance from a point to the ellipse measured ALONG THE RAY from the centre
 * (positive outside). For the near-circular ellipses of coins this equals the orthogonal distance
 * to within a fraction of a percent, and it is what the radial edge search measures anyway.
 */
export function radialDistance(e: EllipsePx, x: number, y: number): number {
  const dx = x - e.cx;
  const dy = y - e.cy;
  const ca = Math.cos(e.angleRad);
  const sa = Math.sin(e.angleRad);
  const u = dx * ca + dy * sa;
  const v = -dx * sa + dy * ca;
  const rho = Math.sqrt((u * u) / (e.rx * e.rx) + (v * v) / (e.ry * e.ry));
  if (rho < 1e-12) return -Math.min(e.rx, e.ry);
  return Math.hypot(dx, dy) * (1 - 1 / rho);
}

/**
 * `radialDistance` for many points of one ellipse: returns a function with the trigonometry
 * hoisted out (several times faster in hot loops).
 */
export function radialDistanceFn(e: EllipsePx): (x: number, y: number) => number {
  const ca = Math.cos(e.angleRad);
  const sa = Math.sin(e.angleRad);
  const irx2 = 1 / (e.rx * e.rx);
  const iry2 = 1 / (e.ry * e.ry);
  const { cx, cy } = e;
  const rmin = Math.min(e.rx, e.ry);
  return (x: number, y: number): number => {
    const dx = x - cx;
    const dy = y - cy;
    const u = dx * ca + dy * sa;
    const v = -dx * sa + dy * ca;
    const rho2 = u * u * irx2 + v * v * iry2;
    if (rho2 < 1e-24) return -rmin;
    return Math.sqrt(dx * dx + dy * dy) * (1 - 1 / Math.sqrt(rho2));
  };
}

/** True if the point is inside the ellipse scaled about its centre by `scale`. */
export function pointInEllipse(e: EllipsePx, x: number, y: number, scale = 1): boolean {
  const dx = x - e.cx;
  const dy = y - e.cy;
  const ca = Math.cos(e.angleRad);
  const sa = Math.sin(e.angleRad);
  const u = (dx * ca + dy * sa) / (e.rx * scale);
  const v = (-dx * sa + dy * ca) / (e.ry * scale);
  return u * u + v * v <= 1;
}

/** The ellipse as a polygon with `n` vertices (px frame, no repeated closing point). */
export function ellipseToRing(e: EllipsePx, n = 96): Vec2[] {
  const ca = Math.cos(e.angleRad);
  const sa = Math.sin(e.angleRad);
  const out: Vec2[] = [];
  for (let i = 0; i < n; i++) {
    const t = (i / n) * 2 * Math.PI;
    const u = e.rx * Math.cos(t);
    const v = e.ry * Math.sin(t);
    out.push({ x: e.cx + u * ca - v * sa, y: e.cy + u * sa + v * ca });
  }
  return out;
}

// ------------------------------------------------------------------------------------------
// small linear algebra
// ------------------------------------------------------------------------------------------

/** Solve the n x n system A x = b (Gaussian elimination, partial pivoting). Returns null if singular. */
export function solveLinear(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r]![col]!) > Math.abs(M[piv]![col]!)) piv = r;
    if (Math.abs(M[piv]![col]!) < 1e-14) return null;
    if (piv !== col) {
      const t = M[piv]!;
      M[piv] = M[col]!;
      M[col] = t;
    }
    const prow = M[col]!;
    for (let r = col + 1; r < n; r++) {
      const row = M[r]!;
      const f = row[col]! / prow[col]!;
      if (f === 0) continue;
      for (let c = col; c <= n; c++) row[c] = row[c]! - f * prow[c]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r]![n]!;
    for (let c = r + 1; c < n; c++) s -= M[r]![c]! * x[c]!;
    x[r] = s / M[r]![r]!;
  }
  return x.every(Number.isFinite) ? x : null;
}

/** Real roots of x^3 + a x^2 + b x + c = 0. */
function cubicRealRoots(a: number, b: number, c: number): number[] {
  const p = b - (a * a) / 3;
  const q = (2 * a * a * a) / 27 - (a * b) / 3 + c;
  const disc = (q * q) / 4 + (p * p * p) / 27;
  const shift = -a / 3;
  if (disc > 1e-18 * Math.max(1, Math.abs(q * q))) {
    const sq = Math.sqrt(disc);
    return [Math.cbrt(-q / 2 + sq) + Math.cbrt(-q / 2 - sq) + shift];
  }
  if (Math.abs(p) < 1e-300) return [shift];
  const m = 2 * Math.sqrt(Math.max(0, -p / 3));
  if (!(m > 0)) return [shift];
  const arg = Math.max(-1, Math.min(1, (3 * q) / (p * m)));
  const th = Math.acos(arg) / 3;
  return [0, 1, 2].map((k) => m * Math.cos(th - (2 * Math.PI * k) / 3) + shift);
}

type Vec3 = [number, number, number];
type Mat3 = [Vec3, Vec3, Vec3];

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/** Null vector of (M - lambda I) for a real eigenvalue of a general 3x3 matrix. */
function eigenvectorFor(M: Mat3, lambda: number): Vec3 | null {
  const r0: Vec3 = [M[0][0] - lambda, M[0][1], M[0][2]];
  const r1: Vec3 = [M[1][0], M[1][1] - lambda, M[1][2]];
  const r2: Vec3 = [M[2][0], M[2][1], M[2][2] - lambda];
  const cands = [cross(r0, r1), cross(r0, r2), cross(r1, r2)];
  let best: Vec3 | null = null;
  let bestN = 0;
  for (const v of cands) {
    const n = Math.hypot(v[0], v[1], v[2]);
    if (n > bestN) {
      bestN = n;
      best = v;
    }
  }
  if (!best || bestN < 1e-300) return null;
  return [best[0] / bestN, best[1] / bestN, best[2] / bestN];
}

function invert3(m: Mat3): Mat3 | null {
  const [a, b, c] = m[0];
  const [d, e, f] = m[1];
  const [g, h, i] = m[2];
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-300) return null;
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
}

// ------------------------------------------------------------------------------------------
// conic <-> ellipse
// ------------------------------------------------------------------------------------------

/** Ellipse parameters of the conic A x^2 + B xy + C y^2 + D x + E y + F = 0, or null if it is not an ellipse. */
export function conicToEllipse(A: number, B: number, C: number, D: number, E: number, F: number): EllipsePx | null {
  const det = 4 * A * C - B * B;
  if (!(det > 0)) return null;
  const cx = (B * E - 2 * C * D) / det;
  const cy = (B * D - 2 * A * E) / det;
  const f0 = A * cx * cx + B * cx * cy + C * cy * cy + D * cx + E * cy + F;
  // eigen-decomposition of [[A, B/2], [B/2, C]]
  const tr = A + C;
  const diff = Math.hypot(A - C, B);
  const l1 = (tr - diff) / 2; // smaller |.| eigenvalue when tr > 0, i.e. the major axis
  const l2 = (tr + diff) / 2;
  const s = tr >= 0 ? 1 : -1;
  const la = s > 0 ? l1 : l2; // eigenvalue with the smaller magnitude
  const lb = s > 0 ? l2 : l1;
  const r1sq = -f0 / la;
  const r2sq = -f0 / lb;
  if (!(r1sq > 0) || !(r2sq > 0)) return null;
  // eigenvector for `la`: (B/2, la - A) or (la - C, B/2)
  let vx = B / 2;
  let vy = la - A;
  if (Math.abs(vx) + Math.abs(vy) < 1e-12 * (Math.abs(A) + Math.abs(C))) {
    vx = la - C;
    vy = B / 2;
  }
  let angle = Math.abs(vx) + Math.abs(vy) < 1e-300 ? 0 : Math.atan2(vy, vx);
  if (diff < 1e-12 * Math.abs(tr)) angle = 0; // circle
  return normalizeEllipse({ cx, cy, rx: Math.sqrt(r1sq), ry: Math.sqrt(r2sq), angleRad: angle });
}

/**
 * Weighted direct least-squares ellipse fit (Halir & Flusser, "Numerically stable direct least
 * squares fitting of ellipses"). Always returns an ellipse when the data admit one. `w` are
 * optional non-negative weights. Needs at least 6 points with positive weight.
 */
export function fitEllipseDirect(
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  w?: ArrayLike<number>,
): EllipsePx | null {
  const n = xs.length;
  let sw = 0;
  let mx = 0;
  let my = 0;
  let used = 0;
  for (let i = 0; i < n; i++) {
    const wi = w ? w[i]! : 1;
    if (!(wi > 0)) continue;
    sw += wi;
    mx += wi * xs[i]!;
    my += wi * ys[i]!;
    used++;
  }
  if (used < 6 || !(sw > 0)) return null;
  mx /= sw;
  my /= sw;
  let var2 = 0;
  for (let i = 0; i < n; i++) {
    const wi = w ? w[i]! : 1;
    if (!(wi > 0)) continue;
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    var2 += wi * (dx * dx + dy * dy);
  }
  const scale = Math.sqrt(var2 / sw);
  if (!(scale > 0)) return null;

  // scatter matrices S1 (quadratic part), S2 (mixed), S3 (linear part)
  const S1: Mat3 = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const S2: Mat3 = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const S3: Mat3 = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let i = 0; i < n; i++) {
    const wi = w ? w[i]! : 1;
    if (!(wi > 0)) continue;
    const x = (xs[i]! - mx) / scale;
    const y = (ys[i]! - my) / scale;
    const d1: Vec3 = [x * x, x * y, y * y];
    const d2: Vec3 = [x, y, 1];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        S1[r]![c] = S1[r]![c]! + wi * d1[r]! * d1[c]!;
        S2[r]![c] = S2[r]![c]! + wi * d1[r]! * d2[c]!;
        S3[r]![c] = S3[r]![c]! + wi * d2[r]! * d2[c]!;
      }
    }
  }
  const S3i = invert3(S3);
  if (!S3i) return null;
  // T = -S3^-1 * S2^T
  const T: Mat3 = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      let s = 0;
      for (let k = 0; k < 3; k++) s += S3i[r]![k]! * S2[c]![k]!;
      T[r]![c] = -s;
    }
  }
  // M = S1 + S2 * T, then premultiply by inv(C1), C1 = [[0,0,2],[0,-1,0],[2,0,0]]
  const M: Mat3 = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      let s = S1[r]![c]!;
      for (let k = 0; k < 3; k++) s += S2[r]![k]! * T[k]![c]!;
      M[r]![c] = s;
    }
  }
  const N: Mat3 = [
    [M[2][0] / 2, M[2][1] / 2, M[2][2] / 2],
    [-M[1][0], -M[1][1], -M[1][2]],
    [M[0][0] / 2, M[0][1] / 2, M[0][2] / 2],
  ];
  // eigenvalues of N: det(N - l I) = 0
  const tr = N[0][0] + N[1][1] + N[2][2];
  const minors =
    N[0][0] * N[1][1] - N[0][1] * N[1][0] + N[0][0] * N[2][2] - N[0][2] * N[2][0] + N[1][1] * N[2][2] - N[1][2] * N[2][1];
  const det =
    N[0][0] * (N[1][1] * N[2][2] - N[1][2] * N[2][1]) -
    N[0][1] * (N[1][0] * N[2][2] - N[1][2] * N[2][0]) +
    N[0][2] * (N[1][0] * N[2][1] - N[1][1] * N[2][0]);
  const roots = cubicRealRoots(-tr, minors, -det);
  let bestA: Vec3 | null = null;
  let bestCond = 0;
  for (const l of roots) {
    const v = eigenvectorFor(N, l);
    if (!v) continue;
    const cond = 4 * v[0] * v[2] - v[1] * v[1];
    if (cond > bestCond) {
      bestCond = cond;
      bestA = v;
    }
  }
  if (!bestA) return null;
  const a1 = bestA;
  const a2: Vec3 = [
    T[0][0] * a1[0] + T[0][1] * a1[1] + T[0][2] * a1[2],
    T[1][0] * a1[0] + T[1][1] * a1[1] + T[1][2] * a1[2],
    T[2][0] * a1[0] + T[2][1] * a1[1] + T[2][2] * a1[2],
  ];
  const e = conicToEllipse(a1[0], a1[1], a1[2], a2[0], a2[1], a2[2]);
  if (!e) return null;
  // undo the normalisation
  return { cx: e.cx * scale + mx, cy: e.cy * scale + my, rx: e.rx * scale, ry: e.ry * scale, angleRad: e.angleRad };
}

// ------------------------------------------------------------------------------------------
// robust fit
// ------------------------------------------------------------------------------------------

/** Median of a numeric array (copies; returns 0 for empty input). */
export function median(values: ArrayLike<number>): number {
  const n = values.length;
  if (n === 0) return 0;
  const a = Float64Array.from(values as ArrayLike<number>);
  a.sort();
  return n % 2 ? a[(n - 1) / 2]! : (a[n / 2 - 1]! + a[n / 2]!) / 2;
}

export interface RobustEllipseFit {
  ellipse: EllipsePx;
  /** Robust scale (px) of the radial residuals of the inliers. */
  sigma: number;
  /** Per-point final weight in [0, 1] (0 = rejected outlier). */
  weights: Float64Array;
  /** Per-point signed radial residual (px), positive = outside. */
  residuals: Float64Array;
}

export interface RobustFitOptions {
  /** Lower bound for the robust residual scale, px (default 0.25). */
  minSigma?: number;
  /** Upper bound for the robust residual scale, px (default Infinity). */
  maxSigma?: number;
  /** IRLS iterations (default 6). */
  iterations?: number;
  /** Optional prior weights (edge strengths etc.). */
  priorWeights?: ArrayLike<number>;
  /** Run the geometric (radial-distance) Gauss-Newton polish (default true). */
  polish?: boolean;
}

function residualsOf(e: EllipsePx, xs: ArrayLike<number>, ys: ArrayLike<number>, out: Float64Array): void {
  const d = radialDistanceFn(e);
  for (let i = 0; i < xs.length; i++) out[i] = d(xs[i]!, ys[i]!);
}

/**
 * Robust ellipse fit: iteratively re-weighted direct fit with Tukey biweights on the radial
 * residuals, then a few damped Gauss-Newton steps on the geometric (radial) error, which removes
 * the small bias of the algebraic fit. Outliers (shadow edges, relief, neighbouring objects) end
 * up with weight 0.
 */
export function fitEllipseRobust(
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  opts: RobustFitOptions = {},
): RobustEllipseFit | null {
  const n = xs.length;
  if (n < 6) return null;
  const minSigma = opts.minSigma ?? 0.25;
  const maxSigma = opts.maxSigma ?? Infinity;
  const iterations = opts.iterations ?? 6;
  const prior = opts.priorWeights;
  const weights = new Float64Array(n);
  for (let i = 0; i < n; i++) weights[i] = prior ? Math.max(0, prior[i]!) : 1;
  const residuals = new Float64Array(n);
  let ellipse = fitEllipseDirect(xs, ys, weights);
  if (!ellipse) return null;
  let sigma = minSigma;
  const absr = new Float64Array(n);
  for (let it = 0; it < iterations; it++) {
    residualsOf(ellipse, xs, ys, residuals);
    for (let i = 0; i < n; i++) absr[i] = Math.abs(residuals[i]!);
    sigma = Math.min(maxSigma, Math.max(minSigma, 1.4826 * median(absr)));
    const c = 4.685 * sigma;
    let live = 0;
    for (let i = 0; i < n; i++) {
      const u = absr[i]! / c;
      const t = u < 1 ? (1 - u * u) * (1 - u * u) : 0;
      weights[i] = t * (prior ? Math.max(0, prior[i]!) : 1);
      if (t > 0) live++;
    }
    if (live < 6) break;
    const next = fitEllipseDirect(xs, ys, weights);
    if (!next) break;
    ellipse = next;
  }
  if (opts.polish !== false) ellipse = polishGeometric(ellipse, xs, ys, weights);
  residualsOf(ellipse, xs, ys, residuals);
  // final robust scale from the points that kept a meaningful weight
  const kept: number[] = [];
  for (let i = 0; i < n; i++) if (weights[i]! > 0) kept.push(Math.abs(residuals[i]!));
  sigma = Math.max(minSigma * 0.5, 1.4826 * median(kept));
  return { ellipse, sigma, weights, residuals };
}

/** Weighted sum of squared radial distances. */
function geometricCost(e: EllipsePx, xs: ArrayLike<number>, ys: ArrayLike<number>, w: ArrayLike<number>): number {
  let s = 0;
  const dist = radialDistanceFn(e);
  for (let i = 0; i < xs.length; i++) {
    const wi = w[i]!;
    if (!(wi > 0)) continue;
    const d = dist(xs[i]!, ys[i]!);
    s += wi * d * d;
  }
  return s;
}

/** Levenberg-Marquardt polish of the 5 ellipse parameters on the weighted radial error. */
function polishGeometric(
  start: EllipsePx,
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  w: ArrayLike<number>,
): EllipsePx {
  const n = xs.length;
  let p = [start.cx, start.cy, start.rx, start.ry, start.angleRad];
  const toE = (q: number[]): EllipsePx => ({ cx: q[0]!, cy: q[1]!, rx: q[2]!, ry: q[3]!, angleRad: q[4]! });
  let cost = geometricCost(toE(p), xs, ys, w);
  let lambda = 1e-3;
  const steps = [1e-3, 1e-3, 1e-3, 1e-3, 1e-5];
  const J = new Float64Array(5);
  for (let iter = 0; iter < 8; iter++) {
    const JTJ = Array.from({ length: 5 }, () => new Array<number>(5).fill(0));
    const JTr = new Array<number>(5).fill(0);
    const d0 = radialDistanceFn(toE(p));
    const variants = steps.map((h, k) => {
      const q = p.slice();
      q[k] = q[k]! + h;
      return radialDistanceFn(toE(q));
    });
    for (let i = 0; i < n; i++) {
      const wi = w[i]!;
      if (!(wi > 0)) continue;
      const r = d0(xs[i]!, ys[i]!);
      for (let k = 0; k < 5; k++) J[k] = (variants[k]!(xs[i]!, ys[i]!) - r) / steps[k]!;
      for (let a = 0; a < 5; a++) {
        JTr[a] = JTr[a]! + wi * J[a]! * r;
        for (let b = a; b < 5; b++) JTJ[a]![b] = JTJ[a]![b]! + wi * J[a]! * J[b]!;
      }
    }
    for (let a = 0; a < 5; a++) for (let b = 0; b < a; b++) JTJ[a]![b] = JTJ[b]![a]!;
    let improved = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      const A = JTJ.map((row, a) => row.map((v, b) => (a === b ? v * (1 + lambda) + 1e-9 : v)));
      const delta = solveLinear(
        A,
        JTr.map((v) => -v),
      );
      if (!delta) {
        lambda *= 10;
        continue;
      }
      const q = p.map((v, k) => v + delta[k]!);
      if (!(q[2]! > 0) || !(q[3]! > 0)) {
        lambda *= 10;
        continue;
      }
      const c = geometricCost(toE(q), xs, ys, w);
      if (c < cost) {
        const rel = (cost - c) / Math.max(cost, 1e-300);
        p = q;
        cost = c;
        lambda = Math.max(1e-9, lambda / 10);
        improved = rel > 1e-9;
        break;
      }
      lambda *= 10;
    }
    if (!improved) break;
  }
  return normalizeEllipse(toE(p));
}
