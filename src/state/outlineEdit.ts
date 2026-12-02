/**
 * Hand-editing a traced outline (pure).
 *
 * The outline is never replaced by a simplified copy: that would move the pocket boundary by up
 * to the simplification tolerance everywhere, and a pocket that cuts into the tool is the one
 * thing this app must not produce. Instead:
 *
 * - HANDLES are a subset of the ring's own vertices, chosen so that the polygon through them
 *   stays within HANDLE_TOL_MM of the full ring (well below any sensible clearance). They are only
 *   what the user grabs.
 * - DRAGGING a handle displaces the full-resolution ring, by the full amount at the handle and
 *   fading smoothly to nothing at its two neighbouring handles. Everything else keeps every
 *   vertex it had.
 * - DELETING a handle straightens the ring between its two neighbours (that is what removing a
 *   corner means).
 */
import type { Ring, Vec2 } from '@/core/types';

/** The handle polygon deviates from the ring by at most this much, mm. */
export const HANDLE_TOL_MM = 0.25;

function distToSegment(p: Vec2, a: Vec2, b: Vec2): number {
  const ex = b.x - a.x;
  const ey = b.y - a.y;
  const len2 = ex * ex + ey * ey;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * ex + (p.y - a.y) * ey) / len2)) : 0;
  return Math.hypot(p.x - a.x - ex * t, p.y - a.y - ey * t);
}

/** Douglas-Peucker on the open run ring[i0..i1] (indices may wrap; i1 is reached going forward). */
function rdpRun(ring: Ring, i0: number, i1: number, tol: number, keep: Set<number>): void {
  const n = ring.length;
  const stack: [number, number][] = [[i0, i1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop() as [number, number];
    const span = (b - a + n) % n;
    if (span < 2) continue;
    let worst = 0;
    let at = -1;
    for (let k = 1; k < span; k++) {
      const i = (a + k) % n;
      const d = distToSegment(ring[i]!, ring[a]!, ring[b]!);
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (worst > tol && at >= 0) {
      keep.add(at);
      stack.push([a, at], [at, b]);
    }
  }
}

/**
 * Indices (ascending) of the ring vertices that serve as drag handles: the polygon through them
 * is within `tol` of every ring vertex. `extra` indices are always included.
 */
export function handleIndices(ring: Ring, tol: number = HANDLE_TOL_MM, extra: readonly number[] = []): number[] {
  const n = ring.length;
  if (n <= 3) return ring.map((_, i) => i);
  // Two anchors: vertex 0 and the vertex furthest from it.
  let far = 1;
  let best = -1;
  for (let i = 1; i < n; i++) {
    const d = Math.hypot(ring[i]!.x - ring[0]!.x, ring[i]!.y - ring[0]!.y);
    if (d > best) {
      best = d;
      far = i;
    }
  }
  const keep = new Set<number>([0, far]);
  rdpRun(ring, 0, far, tol, keep);
  rdpRun(ring, far, 0, tol, keep);
  for (const i of extra) if (Number.isInteger(i) && i >= 0 && i < n) keep.add(i);
  return [...keep].sort((a, b) => a - b);
}

/** Index of the ring vertex nearest to a point, and its distance. */
export function nearestVertex(ring: Ring, p: Vec2): { index: number; dist: number } {
  let index = -1;
  let dist = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const d = Math.hypot(ring[i]!.x - p.x, ring[i]!.y - p.y);
    if (d < dist) {
      dist = d;
      index = i;
    }
  }
  return { index, dist };
}

const smooth = (t: number): number => t * t * (3 - 2 * t);

/**
 * The ring after dragging the handle at vertex `index` to `target`. Vertices near the handle
 * follow with a smooth fall-off measured along the outline; all others are returned unchanged
 * (same objects). The vertex count and order never change.
 *
 * The fall-off reaches the neighbouring handle on each side, or `reachMm` of outline if that is
 * further: on a densely traced (noisy) outline the handles sit about a millimetre apart, and
 * moving one of them should reshape a usable stretch of the edge, not raise a spike.
 */
export function dragHandle(ring: Ring, handles: readonly number[], index: number, target: Vec2, reachMm = 0): Ring {
  const n = ring.length;
  const h = handles.indexOf(index);
  if (h < 0 || n < 3 || !Number.isFinite(target.x) || !Number.isFinite(target.y)) return ring;
  const prev = handles[(h - 1 + handles.length) % handles.length]!;
  const next = handles[(h + 1) % handles.length]!;
  const dx = target.x - ring[index]!.x;
  const dy = target.y - ring[index]!.y;
  if (dx === 0 && dy === 0) return ring;
  const out = ring.slice();
  out[index] = { x: target.x, y: target.y };

  let perimeter = 0;
  for (let i = 0; i < n; i++) perimeter += Math.hypot(ring[(i + 1) % n]!.x - ring[i]!.x, ring[(i + 1) % n]!.y - ring[i]!.y);
  const maxReach = perimeter / 2 - 1e-9; // the two sides never overlap

  // Walk away from `index` in one direction, weighting by how much of the reach is left.
  const side = (stop: number, step: 1 | -1) => {
    if (stop === index && !(reachMm > 0)) return; // a ring with a single handle
    // arc length to the neighbouring handle
    let toStop = 0;
    for (let i = index; i !== stop || toStop === 0; ) {
      const j = (i + step + n) % n;
      toStop += Math.hypot(ring[j]!.x - ring[i]!.x, ring[j]!.y - ring[i]!.y);
      i = j;
      if (i === index) break;
    }
    const reach = Math.min(maxReach, Math.max(toStop, reachMm));
    if (!(reach > 0)) return;
    let cum = 0;
    let last = ring[index]!;
    for (let i = (index + step + n) % n; i !== index; i = (i + step + n) % n) {
      cum += Math.hypot(ring[i]!.x - last.x, ring[i]!.y - last.y);
      last = ring[i]!;
      if (cum >= reach) break;
      const w = smooth(1 - cum / reach);
      out[i] = { x: ring[i]!.x + dx * w, y: ring[i]!.y + dy * w };
    }
  };
  side(prev, -1);
  if (handles.length > 1 || reachMm > 0) side(next, 1);
  return out;
}

/**
 * The ring with the corner at handle `index` removed: every vertex strictly between the previous
 * and the next handle is dropped, leaving a straight edge. Returns the ring unchanged if that
 * would leave fewer than three vertices.
 */
export function deleteHandle(ring: Ring, handles: readonly number[], index: number): Ring {
  const n = ring.length;
  const h = handles.indexOf(index);
  if (h < 0 || handles.length <= 3) return ring;
  const prev = handles[(h - 1 + handles.length) % handles.length]!;
  const next = handles[(h + 1) % handles.length]!;
  const drop = new Set<number>();
  for (let i = (prev + 1) % n; i !== next; i = (i + 1) % n) drop.add(i);
  if (n - drop.size < 3) return ring;
  return ring.filter((_, i) => !drop.has(i));
}

/** Insert a vertex on the ring's nearest edge to `p`; returns the new ring and the new index. */
export function insertVertex(ring: Ring, p: Vec2): { ring: Ring; index: number; dist: number } | null {
  if (ring.length < 3) return null;
  let bestI = -1;
  let bestD = Infinity;
  let bestP: Vec2 = p;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const len2 = ex * ex + ey * ey;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * ex + (p.y - a.y) * ey) / len2)) : 0;
    const q = { x: a.x + ex * t, y: a.y + ey * t };
    const d = Math.hypot(p.x - q.x, p.y - q.y);
    if (d < bestD) {
      bestD = d;
      bestI = i;
      bestP = q;
    }
  }
  if (bestI < 0) return null;
  const out = ring.slice();
  out.splice(bestI + 1, 0, bestP);
  return { ring: out, index: bestI + 1, dist: bestD };
}
