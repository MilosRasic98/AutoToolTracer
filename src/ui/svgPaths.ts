/** SVG path helpers for rings / polygons (pure). */
import type { Affine, MultiPoly, Poly, Ring } from '@/core/types';

const f = (v: number): string => (Math.round(v * 1000) / 1000).toString();

export function ringPath(ring: Ring): string {
  if (ring.length === 0) return '';
  let d = '';
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i]!;
    d += `${i === 0 ? 'M' : 'L'}${f(p.x)} ${f(p.y)}`;
  }
  return `${d}Z`;
}

export function polyPath(poly: Poly): string {
  return ringPath(poly.outer) + poly.holes.map(ringPath).join('');
}

export function multiPolyPath(mp: MultiPoly): string {
  return mp.map(polyPath).join('');
}

/** `matrix(...)` transform string for an Affine (same component order as SVG). */
export function svgMatrix(m: Affine): string {
  return `matrix(${m.map((v) => +v.toFixed(6)).join(' ')})`;
}

const pathCache = new WeakMap<object, string>();

/** Cached path string for an immutable ring / MultiPoly (keyed by identity). */
export function cachedPath<T extends object>(obj: T, build: (o: T) => string): string {
  let d = pathCache.get(obj);
  if (d === undefined) {
    d = build(obj);
    pathCache.set(obj, d);
  }
  return d;
}
