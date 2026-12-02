/**
 * Pure 2D geometry helpers shared by every module. No dependencies, no side effects.
 *
 * Conventions (see also ./types.ts):
 * - A `Ring` is a closed polygon WITHOUT a repeated closing point.
 * - "CCW" / "CW" are defined by the sign of `signedArea` (shoelace formula): positive = CCW.
 *   That is the visual counter-clockwise direction in every mm frame (x right, y UP). In the photo
 *   pixel frame (y DOWN) a ring with positive `signedArea` looks clockwise on screen.
 * - In mm frames outer rings are CCW (positive area), holes are CW (negative area).
 * - Angles are degrees, CCW positive (in a y-up frame), unless a name ends in `Rad`.
 * - `Affine` = [a, b, c, d, e, f] with x' = a*x + c*y + e, y' = b*x + d*y + f
 *   (same layout as DOMMatrix / canvas `setTransform(a, b, c, d, e, f)`).
 * - NOTHING here mutates its inputs (store state is frozen by immer); every function returns
 *   fresh arrays / objects.
 */
import type {
  Affine,
  CircleProfile,
  MultiPoly,
  Placement,
  Poly,
  Profile2D,
  Ring,
  RoundedRectProfile,
  Vec2,
} from './types';

// ------------------------------------------------------------------------------------------
// Scalars / angles
// ------------------------------------------------------------------------------------------

/** Default chord tolerance (max deviation between a true curve and its polygon), in mm. */
export const DEFAULT_CURVE_TOL_MM = 0.02;

export function degToRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function radToDeg(rad: number): number {
  return (rad * 180) / Math.PI;
}

/** Normalise an angle to the interval (-180, 180]. */
export function normalizeAngleDeg(deg: number): number {
  let a = deg % 360;
  if (a > 180) a -= 360;
  if (a <= -180) a += 360;
  return a === 0 ? 0 : a; // avoid -0
}

/** Normalise an AXIS direction (a line, not a vector) to the interval (-90, 90]. */
export function normalizeAxisAngleDeg(deg: number): number {
  let a = deg % 180;
  if (a > 90) a -= 180;
  if (a <= -90) a += 180;
  return a === 0 ? 0 : a;
}

/** cos/sin of an angle in degrees, exact (0, +-1) for multiples of 90 degrees. */
function cosSinDeg(deg: number): { c: number; s: number } {
  const q = normalizeAngleDeg(deg);
  if (q === 0) return { c: 1, s: 0 };
  if (q === 90) return { c: 0, s: 1 };
  if (q === 180) return { c: -1, s: 0 };
  if (q === -90) return { c: 0, s: -1 };
  const r = degToRad(q);
  return { c: Math.cos(r), s: Math.sin(r) };
}

/** Euclidean distance between two points. */
export function dist(a: Vec2, b: Vec2): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function copyPoint(p: Vec2): Vec2 {
  return { x: p.x, y: p.y };
}

// ------------------------------------------------------------------------------------------
// Ring measures
// ------------------------------------------------------------------------------------------

/**
 * Signed area of a ring (shoelace formula). Positive = CCW in a y-up frame (all mm frames),
 * negative = CW. Returns 0 for rings with fewer than 3 vertices.
 */
export function signedArea(ring: Ring): number {
  const n = ring.length;
  if (n < 3) return 0;
  // Work relative to the first vertex for numerical stability far from the origin.
  const x0 = ring[0]!.x;
  const y0 = ring[0]!.y;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const p = ring[i]!;
    const q = ring[(i + 1) % n]!;
    sum += (p.x - x0) * (q.y - y0) - (q.x - x0) * (p.y - y0);
  }
  return sum / 2;
}

/** Copy of the ring wound CCW (positive signed area). Used for outer boundaries in mm frames. */
export function ensureCCW(ring: Ring): Ring {
  const out = ring.map(copyPoint);
  if (signedArea(ring) < 0) out.reverse();
  return out;
}

/** Copy of the ring wound CW (negative signed area). Used for holes in mm frames. */
export function ensureCW(ring: Ring): Ring {
  const out = ring.map(copyPoint);
  if (signedArea(ring) > 0) out.reverse();
  return out;
}

/** Area of a polygon with holes (outer minus holes), always >= 0 for a well-formed Poly. */
export function polyArea(poly: Poly): number {
  let a = Math.abs(signedArea(poly.outer));
  for (const h of poly.holes) a -= Math.abs(signedArea(h));
  return a;
}

/**
 * Area centroid (centre of mass of the enclosed region) of a ring. Independent of winding.
 * Falls back to the mean of the vertices for degenerate rings (zero area). Empty ring -> (0, 0).
 */
export function centroid(ring: Ring): Vec2 {
  const n = ring.length;
  if (n === 0) return { x: 0, y: 0 };
  const x0 = ring[0]!.x;
  const y0 = ring[0]!.y;
  let a2 = 0; // twice the signed area
  let cx = 0;
  let cy = 0;
  let scale = 0;
  for (let i = 0; i < n; i++) {
    const px = ring[i]!.x - x0;
    const py = ring[i]!.y - y0;
    const qx = ring[(i + 1) % n]!.x - x0;
    const qy = ring[(i + 1) % n]!.y - y0;
    const cross = px * qy - qx * py;
    a2 += cross;
    cx += (px + qx) * cross;
    cy += (py + qy) * cross;
    scale = Math.max(scale, Math.abs(px), Math.abs(py));
  }
  if (n < 3 || Math.abs(a2) <= 1e-12 * scale * scale) {
    let sx = 0;
    let sy = 0;
    for (const p of ring) {
      sx += p.x;
      sy += p.y;
    }
    return { x: sx / n, y: sy / n };
  }
  return { x: x0 + cx / (3 * a2), y: y0 + cy / (3 * a2) };
}

export interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** maxX - minX (0 for empty input) */
  w: number;
  /** maxY - minY (0 for empty input) */
  h: number;
}

/**
 * Axis-aligned bounding box of a set of points (ring or any point list).
 * Empty input -> min = +Infinity, max = -Infinity, w = h = 0.
 */
export function bbox(points: readonly Vec2[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const empty = points.length === 0;
  return { minX, minY, maxX, maxY, w: empty ? 0 : maxX - minX, h: empty ? 0 : maxY - minY };
}

/** Length of the closed boundary (includes the closing edge last -> first). */
export function perimeter(ring: Ring): number {
  const n = ring.length;
  if (n < 2) return 0;
  let len = 0;
  for (let i = 0; i < n; i++) len += dist(ring[i]!, ring[(i + 1) % n]!);
  return len;
}

// ------------------------------------------------------------------------------------------
// Affine transforms
// ------------------------------------------------------------------------------------------

/** A fresh identity transform. */
export function identity(): Affine {
  return [1, 0, 0, 1, 0, 0];
}

/** Apply an affine transform to a point: x' = a*x + c*y + e, y' = b*x + d*y + f. */
export function applyAffine(m: Affine, p: Vec2): Vec2 {
  return { x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5] };
}

/**
 * Compose transforms in MATRIX-PRODUCT order: `composeAffine(A, B, C)` = A * B * C, i.e. the
 * RIGHTMOST transform is applied to the point FIRST:
 *
 *     applyAffine(composeAffine(A, B), p)  ===  applyAffine(A, applyAffine(B, p))
 *
 * This matches the notation used in the docs, e.g. `p_bin = T * R * M * p_local` is
 * `composeAffine(T, R, M)`. With no arguments returns the identity.
 */
export function composeAffine(...ms: Affine[]): Affine {
  let acc: Affine = identity();
  for (const m of ms) {
    const [a1, b1, c1, d1, e1, f1] = acc;
    const [a2, b2, c2, d2, e2, f2] = m;
    acc = [
      a1 * a2 + c1 * b2,
      b1 * a2 + d1 * b2,
      a1 * c2 + c1 * d2,
      b1 * c2 + d1 * d2,
      a1 * e2 + c1 * f2 + e1,
      b1 * e2 + d1 * f2 + f1,
    ];
  }
  return acc;
}

/** Determinant of the linear part. Negative = the transform mirrors (flips winding). */
export function affineDeterminant(m: Affine): number {
  return m[0] * m[3] - m[1] * m[2];
}

/** Inverse transform. Throws if the transform is singular. */
export function invertAffine(m: Affine): Affine {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  if (det === 0 || !Number.isFinite(det)) throw new Error('invertAffine: singular transform');
  const ia = d / det;
  const ib = -b / det;
  const ic = -c / det;
  const id = a / det;
  return [ia, ib, ic, id, -(ia * e + ic * f), -(ib * e + id * f)];
}

/** Translation by (tx, ty). */
export function translation(tx: number, ty: number): Affine {
  return [1, 0, 0, 1, tx, ty];
}

/**
 * Rotation about the origin by `deg` degrees: CCW positive in a y-up (mm) frame.
 * (In the y-down pixel frame the same matrix looks clockwise on screen.)
 * Exact for multiples of 90 degrees.
 */
export function rotationDeg(deg: number): Affine {
  const { c, s } = cosSinDeg(deg);
  return [c, s, -s, c, 0, 0];
}

/** Scaling about the origin. `scaling(-1, 1)` is the mirror used for `Placement.flipped`. */
export function scaling(sx: number, sy: number = sx): Affine {
  return [sx, 0, 0, sy, 0, 0];
}

/**
 * Transform a ring. If the transform mirrors (negative determinant, e.g. the px -> mm y flip or a
 * flipped placement) the vertex order is reversed so the winding is RESTORED: the sign of
 * `signedArea` of the result equals that of the input (outer stays CCW, hole stays CW).
 */
export function transformRing(m: Affine, ring: Ring): Ring {
  const out = ring.map((p) => applyAffine(m, p));
  if (affineDeterminant(m) < 0) out.reverse();
  return out;
}

/** Transform a polygon with holes (winding restored for mirroring transforms, see transformRing). */
export function transformPoly(m: Affine, poly: Poly): Poly {
  return { outer: transformRing(m, poly.outer), holes: poly.holes.map((h) => transformRing(m, h)) };
}

/** Transform every polygon of a MultiPoly. */
export function transformMultiPoly(m: Affine, mp: MultiPoly): MultiPoly {
  return mp.map((poly) => transformPoly(m, poly));
}

/**
 * Tool-local -> bin transform of a placement:
 *
 *     p_bin = T(x, y) * R(rotationDeg) * (flipped ? mirrorX : I) * p_local
 *
 * `mirrorX` = `scaling(-1, 1)`: negates the tool-local x coordinate (mirror about the local y
 * axis). It is applied first, then the CCW rotation about the tool-local origin (the outline's
 * area centroid), then the translation, so (placement.x, placement.y) is where the tool's origin
 * lands in the bin frame. The determinant is -1 when flipped: use `transformRing`/`transformPoly`
 * so windings stay correct.
 */
export function placementToAffine(placement: Placement): Affine {
  const t = translation(placement.x, placement.y);
  const r = rotationDeg(placement.rotationDeg);
  return placement.flipped ? composeAffine(t, r, scaling(-1, 1)) : composeAffine(t, r);
}

// ------------------------------------------------------------------------------------------
// Resampling / simplification
// ------------------------------------------------------------------------------------------

/**
 * Resample a closed ring at uniform arc-length steps of approximately `spacing`
 * (exactly perimeter / round(perimeter / spacing), at least 3 points). The first output point is
 * ring[0]; winding is preserved. Corners are NOT preserved (points are placed purely by arc
 * length), so use this before smoothing, not on shapes with meaningful sharp corners.
 */
export function resampleClosed(ring: Ring, spacing: number): Ring {
  const n = ring.length;
  const total = perimeter(ring);
  if (n < 2 || !(spacing > 0) || !(total > 0)) return ring.map(copyPoint);
  const count = Math.max(3, Math.round(total / spacing));
  const step = total / count;
  const out: Ring = [];
  let seg = 0;
  let segStart = 0;
  let segLen = dist(ring[0]!, ring[1 % n]!);
  for (let k = 0; k < count; k++) {
    const target = k * step;
    while (segStart + segLen < target && seg < n - 1) {
      segStart += segLen;
      seg++;
      segLen = dist(ring[seg]!, ring[(seg + 1) % n]!);
    }
    const p = ring[seg]!;
    const q = ring[(seg + 1) % n]!;
    const t = segLen > 0 ? Math.min(1, Math.max(0, (target - segStart) / segLen)) : 0;
    out.push({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
  }
  return out;
}

function distPointToSegment(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/**
 * Ramer-Douglas-Peucker simplification of a closed ring: removes vertices so that the result
 * deviates from the input by at most `tol`. Output vertices are a subset of the input, in the
 * same order (winding preserved). Always returns at least 3 vertices when the input has >= 3
 * distinct ones. `tol <= 0` returns a copy.
 */
export function rdpSimplifyClosed(ring: Ring, tol: number): Ring {
  const n = ring.length;
  if (n <= 3 || !(tol > 0)) return ring.map(copyPoint);

  // Anchor A: lexicographically smallest vertex (always on the convex hull).
  let a = 0;
  for (let i = 1; i < n; i++) {
    const p = ring[i]!;
    const q = ring[a]!;
    if (p.x < q.x || (p.x === q.x && p.y < q.y)) a = i;
  }
  // Anchor B: vertex farthest from A.
  let b = a;
  let best = 0;
  for (let i = 0; i < n; i++) {
    const d = dist(ring[i]!, ring[a]!);
    if (d > best) {
      best = d;
      b = i;
    }
  }
  if (b === a) return ring.slice(0, 3).map(copyPoint); // all points coincide

  const keep = new Uint8Array(n);
  keep[a] = 1;
  keep[b] = 1;

  // Simplify the open chain from index `from` forward (mod n) to index `to`.
  const simplifyChain = (from: number, to: number): void => {
    const m = (to - from + n) % n; // number of edges in the chain
    const stack: [number, number][] = [[0, m]];
    while (stack.length > 0) {
      const [s, e] = stack.pop()!;
      if (e - s < 2) continue;
      const ps = ring[(from + s) % n]!;
      const pe = ring[(from + e) % n]!;
      let maxD = -1;
      let maxI = -1;
      for (let k = s + 1; k < e; k++) {
        const d = distPointToSegment(ring[(from + k) % n]!, ps, pe);
        if (d > maxD) {
          maxD = d;
          maxI = k;
        }
      }
      if (maxD > tol) {
        keep[(from + maxI) % n] = 1;
        stack.push([s, maxI], [maxI, e]);
      }
    }
  };
  simplifyChain(a, b);
  simplifyChain(b, a);

  let count = 0;
  for (let i = 0; i < n; i++) count += keep[i]!;
  if (count < 3) {
    // Everything is within tol of the segment A-B: keep the vertex farthest from it so the
    // result is still a (thin) polygon.
    let maxD = -1;
    let maxI = -1;
    for (let i = 0; i < n; i++) {
      if (keep[i]) continue;
      const d = distPointToSegment(ring[i]!, ring[a]!, ring[b]!);
      if (d > maxD) {
        maxD = d;
        maxI = i;
      }
    }
    if (maxI >= 0) keep[maxI] = 1;
  }
  const out: Ring = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(copyPoint(ring[i]!));
  return out;
}

// ------------------------------------------------------------------------------------------
// Queries
// ------------------------------------------------------------------------------------------

/**
 * Even-odd point-in-polygon test (ray casting). Works for either winding. Points exactly on the
 * boundary may return either result.
 */
export function pointInRing(p: Vec2, ring: Ring): boolean {
  const n = ring.length;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = ring[i]!;
    const b = ring[j]!;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

/** True if the point is inside the outer ring and not inside any hole. */
export function pointInPoly(p: Vec2, poly: Poly): boolean {
  if (!pointInRing(p, poly.outer)) return false;
  for (const h of poly.holes) if (pointInRing(p, h)) return false;
  return true;
}

/**
 * Unsigned distance from a point to the BOUNDARY of a ring (0 on the boundary, positive both
 * inside and outside). Empty ring -> Infinity.
 */
export function distancePointToRing(p: Vec2, ring: Ring): number {
  const n = ring.length;
  if (n === 0) return Infinity;
  if (n === 1) return dist(p, ring[0]!);
  let best = Infinity;
  for (let i = 0; i < n; i++) {
    const d = distPointToSegment(p, ring[i]!, ring[(i + 1) % n]!);
    if (d < best) best = d;
  }
  return best;
}

// ------------------------------------------------------------------------------------------
// Hulls / orientation
// ------------------------------------------------------------------------------------------

/**
 * Convex hull (Andrew's monotone chain). Returns a CCW ring without collinear or duplicate
 * points, starting at the lexicographically smallest point. Fewer than 3 distinct points are
 * returned as-is (deduplicated).
 */
export function convexHull(points: readonly Vec2[]): Ring {
  const pts = points.map(copyPoint).sort((p, q) => p.x - q.x || p.y - q.y);
  const uniq: Vec2[] = [];
  for (const p of pts) {
    const last = uniq[uniq.length - 1];
    if (!last || last.x !== p.x || last.y !== p.y) uniq.push(p);
  }
  if (uniq.length < 3) return uniq;
  const cross = (o: Vec2, a: Vec2, b: Vec2): number => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Vec2[] = [];
  for (const p of uniq) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Vec2[] = [];
  for (let i = uniq.length - 1; i >= 0; i--) {
    const p = uniq[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * An oriented rectangle: centre (cx, cy), size w x h before rotation, rotated CCW by rotationDeg.
 * Field names match `RoundedRectProfile`, so `{ kind: 'roundedRect', ...rect, r }` is a profile.
 */
export interface OrientedRect {
  cx: number;
  cy: number;
  w: number;
  h: number;
  rotationDeg: number;
}

/**
 * Minimum-area enclosing rectangle of a point set (one side collinear with a convex hull edge).
 * Normalised so that w >= h and rotationDeg (direction of the long side `w`) is in (-90, 90].
 * Ties (e.g. squares) resolve to the rotation closest to 0.
 */
export function minAreaRect(points: readonly Vec2[]): OrientedRect {
  const hull = convexHull(points);
  const n = hull.length;
  if (n === 0) return { cx: 0, cy: 0, w: 0, h: 0, rotationDeg: 0 };
  if (n === 1) return { cx: hull[0]!.x, cy: hull[0]!.y, w: 0, h: 0, rotationDeg: 0 };

  let best: OrientedRect | null = null;
  let bestArea = Infinity;
  const edgeCount = n === 2 ? 1 : n;
  for (let i = 0; i < edgeCount; i++) {
    const p = hull[i]!;
    const q = hull[(i + 1) % n]!;
    const len = dist(p, q);
    if (len === 0) continue;
    const ux = (q.x - p.x) / len;
    const uy = (q.y - p.y) / len;
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const h of hull) {
      const u = h.x * ux + h.y * uy;
      const v = -h.x * uy + h.y * ux;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    let w = maxU - minU;
    let h = maxV - minV;
    const mu = (minU + maxU) / 2;
    const mv = (minV + maxV) / 2;
    let angle = radToDeg(Math.atan2(uy, ux));
    if (h > w) {
      const tmp = w;
      w = h;
      h = tmp;
      angle += 90;
    }
    angle = normalizeAxisAngleDeg(angle);
    const area = w * h;
    const eps = 1e-9 * Math.max(1, bestArea === Infinity ? 0 : bestArea);
    const better =
      area < bestArea - eps || (Math.abs(area - bestArea) <= eps && best !== null && Math.abs(angle) < Math.abs(best.rotationDeg) - 1e-9);
    if (better) {
      bestArea = Math.min(area, bestArea);
      best = { cx: mu * ux - mv * uy, cy: mu * uy + mv * ux, w, h, rotationDeg: angle };
    }
  }
  return best ?? { cx: hull[0]!.x, cy: hull[0]!.y, w: 0, h: 0, rotationDeg: 0 };
}

/**
 * Direction of the major principal axis of the region enclosed by a ring, computed from the
 * second moments of AREA (not of the vertices), in degrees CCW from +x, normalised to (-90, 90].
 * This is the "long direction" of the shape; rotating the shape by the negative of this angle
 * aligns its long axis with +x. Independent of winding. Returns 0 for degenerate or isotropic
 * shapes (circle, square, ...), where the axis is undefined.
 */
export function principalAxisAngleDeg(ring: Ring): number {
  const n = ring.length;
  if (n < 3) return 0;
  const c = centroid(ring);
  let a2 = 0; // 2 * signed area
  let sxx = 0; // 12 * integral of x^2 dA
  let syy = 0; // 12 * integral of y^2 dA
  let sxy = 0; // 24 * integral of x*y dA
  for (let i = 0; i < n; i++) {
    const px = ring[i]!.x - c.x;
    const py = ring[i]!.y - c.y;
    const qx = ring[(i + 1) % n]!.x - c.x;
    const qy = ring[(i + 1) % n]!.y - c.y;
    const cross = px * qy - qx * py;
    a2 += cross;
    sxx += cross * (px * px + px * qx + qx * qx);
    syy += cross * (py * py + py * qy + qy * qy);
    sxy += cross * (px * qy + 2 * px * py + 2 * qx * qy + qx * py);
  }
  if (a2 === 0) return 0;
  const sign = a2 < 0 ? -1 : 1;
  const mu20 = (sign * sxx) / 12;
  const mu02 = (sign * syy) / 12;
  const mu11 = (sign * sxy) / 24;
  const diff = mu20 - mu02;
  const scale = mu20 + mu02;
  if (!(scale > 0) || Math.hypot(2 * mu11, diff) <= 1e-9 * scale) return 0;
  return normalizeAxisAngleDeg(radToDeg(0.5 * Math.atan2(2 * mu11, diff)));
}

// ------------------------------------------------------------------------------------------
// Discretisers
// ------------------------------------------------------------------------------------------

/** Upper bound for the number of segments of a full circle. */
const MAX_CIRCLE_SEGMENTS = 720;

/**
 * Number of straight segments needed to approximate a circular arc of the given radius and
 * sweep so that the chord error (max distance between arc and polygon, the sagitta) is at most
 * `tolMm`. Never fewer than 2 segments per 90 degrees, never more than 720 per full turn.
 */
export function arcSegments(radius: number, sweepRad: number, tolMm: number): number {
  const sweep = Math.abs(sweepRad);
  if (!(radius > 0) || !(sweep > 0)) return 1;
  const minSeg = Math.max(1, Math.ceil((sweep / (Math.PI / 2)) * 2 - 1e-9));
  const maxSeg = Math.max(minSeg, Math.ceil((sweep / (2 * Math.PI)) * MAX_CIRCLE_SEGMENTS));
  if (!(tolMm > 0)) return maxSeg;
  if (tolMm >= radius) return minSeg;
  const stepAngle = 2 * Math.acos(1 - tolMm / radius);
  const needed = Math.ceil(sweep / stepAngle - 1e-9);
  return Math.min(maxSeg, Math.max(minSeg, needed));
}

/** Append a point unless it coincides with the previous one. */
function pushDistinct(out: Ring, x: number, y: number): void {
  const last = out[out.length - 1];
  if (last && Math.abs(last.x - x) < 1e-9 && Math.abs(last.y - y) < 1e-9) return;
  out.push({ x, y });
}

function dropClosingDuplicate(out: Ring): Ring {
  if (out.length > 1) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.abs(last.x - first.x) < 1e-9 && Math.abs(last.y - first.y) < 1e-9) out.pop();
  }
  return out;
}

/**
 * Circle as a CCW ring. Vertices lie ON the circle (inscribed polygon, max deviation <= tolMm).
 * The segment count is a multiple of 4 and the first vertex is at angle 0 (cx + r, cy), so the
 * four axis-extreme points are exact vertices.
 */
export function circleRing(cx: number, cy: number, r: number, tolMm: number = DEFAULT_CURVE_TOL_MM): Ring {
  const perQuarter = arcSegments(r, Math.PI / 2, tolMm);
  const n = perQuarter * 4;
  const out: Ring = [];
  for (let i = 0; i < n; i++) {
    const quarter = Math.floor(i / perQuarter);
    const k = i % perQuarter;
    // exact values at the quadrant points
    const base = quarter * 90;
    const { c, s } = cosSinDeg(base + (k * 90) / perQuarter);
    out.push({ x: cx + r * c, y: cy + r * s });
  }
  return out;
}

/**
 * Rounded rectangle as a CCW ring: centre (cx, cy), size w x h before rotation, corner radius r
 * (clamped to [0, min(w, h) / 2]), rotated CCW by rotationDeg about its centre.
 * Arc vertices lie ON the true arcs (max deviation <= tolMm) and include the exact tangent
 * points, so straight sides are exact. With r = 0 the result is the 4 corners.
 * Vertex order: starts at the end of the bottom side (bottom-right corner arc) and goes CCW.
 *
 * `segmentsPerCorner` overrides the tolerance-derived segment count per 90 degree corner. Use it
 * to give two rounded rects the same vertex count (e.g. the two ends of a `loft` PlanOp).
 */
export function roundedRectRing(
  cx: number,
  cy: number,
  w: number,
  h: number,
  r: number,
  rotationDegrees: number = 0,
  tolMm: number = DEFAULT_CURVE_TOL_MM,
  segmentsPerCorner?: number,
): Ring {
  const hw = Math.abs(w) / 2;
  const hh = Math.abs(h) / 2;
  const rad = Math.max(0, Math.min(r, hw, hh));
  const local: Ring = [];
  if (rad <= 0) {
    local.push({ x: hw, y: -hh }, { x: hw, y: hh }, { x: -hw, y: hh }, { x: -hw, y: -hh });
  } else {
    const q = Math.max(1, Math.floor(segmentsPerCorner ?? arcSegments(rad, Math.PI / 2, tolMm)));
    // corner arc centres in CCW order, each arc sweeps 90 degrees starting at startDeg
    const corners: { x: number; y: number; startDeg: number }[] = [
      { x: hw - rad, y: -hh + rad, startDeg: -90 }, // bottom-right
      { x: hw - rad, y: hh - rad, startDeg: 0 }, // top-right
      { x: -hw + rad, y: hh - rad, startDeg: 90 }, // top-left
      { x: -hw + rad, y: -hh + rad, startDeg: 180 }, // bottom-left
    ];
    for (const corner of corners) {
      for (let k = 0; k <= q; k++) {
        const { c, s } = cosSinDeg(corner.startDeg + (k * 90) / q);
        pushDistinct(local, corner.x + rad * c, corner.y + rad * s);
      }
    }
    dropClosingDuplicate(local);
  }
  const { c, s } = cosSinDeg(rotationDegrees);
  return local.map((p) => ({ x: cx + p.x * c - p.y * s, y: cy + p.x * s + p.y * c }));
}

/**
 * Stadium (slot / obround) as a CCW ring: overall `length` along its long axis, `width` across,
 * centred on (cx, cy), long axis rotated CCW by rotationDeg from +x. `length` is clamped to be
 * >= `width`; length == width gives a circle.
 */
export function stadiumRing(
  cx: number,
  cy: number,
  length: number,
  width: number,
  rotationDegrees: number = 0,
  tolMm: number = DEFAULT_CURVE_TOL_MM,
): Ring {
  const wAbs = Math.abs(width);
  const len = Math.max(Math.abs(length), wAbs);
  return roundedRectRing(cx, cy, len, wAbs, wAbs / 2, rotationDegrees, tolMm);
}

/**
 * Discretise any profile to a polygon. THE single source of truth for turning `Profile2D` into
 * vertices: the mesh backend, the STEP backend's fallbacks and the layout checks all use it, so
 * they agree exactly.
 *
 * - roundedRect / circle: CCW outer ring, no holes; curve vertices lie on the true curve with a
 *   chord error <= tolMm (segment count from `arcSegments`).
 * - polygon: returned as a fresh copy with the winding normalised (outer CCW, holes CW); the
 *   vertices are not resampled and tolMm is ignored.
 */
export function profileToPoly(profile: Profile2D, tolMm: number = DEFAULT_CURVE_TOL_MM): Poly {
  switch (profile.kind) {
    case 'roundedRect':
      return {
        outer: roundedRectRing(profile.cx, profile.cy, profile.w, profile.h, profile.r, profile.rotationDeg, tolMm),
        holes: [],
      };
    case 'circle':
      return { outer: circleRing(profile.cx, profile.cy, profile.r, tolMm), holes: [] };
    case 'polygon':
      return { outer: ensureCCW(profile.poly.outer), holes: profile.poly.holes.map(ensureCW) };
  }
}

/**
 * Apply a SIMILARITY transform (translation, rotation, mirror, uniform scale; e.g. the result of
 * `placementToAffine`) to a profile, keeping analytic profiles analytic:
 * circles stay circles and rounded rects stay rounded rects (centre moved, rotation updated,
 * sizes multiplied by the uniform scale). Polygons go through `transformPoly` (winding restored).
 * Throws for non-uniform scale / shear when the profile is not a polygon.
 */
export function transformProfile(m: Affine, profile: Profile2D): Profile2D {
  if (profile.kind === 'polygon') {
    return { kind: 'polygon', poly: transformPoly(m, profile.poly), smooth: profile.smooth };
  }
  const [a, b, c, d] = m;
  const sx = Math.hypot(a, b);
  const sy = Math.hypot(c, d);
  const dot = a * c + b * d;
  if (Math.abs(sx - sy) > 1e-9 * Math.max(sx, sy, 1) || Math.abs(dot) > 1e-9 * Math.max(sx * sy, 1)) {
    throw new Error('transformProfile: only similarity transforms can be applied to circle / roundedRect profiles');
  }
  const centre = applyAffine(m, { x: profile.cx, y: profile.cy });
  if (profile.kind === 'circle') {
    const out: CircleProfile = { kind: 'circle', cx: centre.x, cy: centre.y, r: profile.r * sx };
    return out;
  }
  // Direction of the rectangle's local +x axis after the transform. A rectangle is symmetric
  // about its own axes, so a mirrored transform needs no further correction.
  const { c: cr, s: sr } = cosSinDeg(profile.rotationDeg);
  const ux = a * cr + c * sr;
  const uy = b * cr + d * sr;
  const out: RoundedRectProfile = {
    kind: 'roundedRect',
    cx: centre.x,
    cy: centre.y,
    w: profile.w * sx,
    h: profile.h * sx,
    r: profile.r * sx,
    rotationDeg: normalizeAngleDeg(radToDeg(Math.atan2(uy, ux))),
  };
  return out;
}
