/**
 * Synthetic, noisy tool outlines for the outline / layout tests (not used by the app).
 * Built from clipper unions of simple shapes, resampled and jittered like a photo trace.
 */
import { circleRing, ensureCCW, ensureCW, resampleClosed, roundedRectRing } from '@/core/geometry2d';
import type { MultiPoly, Poly, Ring, Vec2 } from '@/core/types';
import { differencePolys, unionPolys } from './index';

/** Small deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function poly(r: Ring): Poly {
  return { outer: ensureCCW(r), holes: [] };
}

function rectPoly(x0: number, y0: number, x1: number, y1: number, rot = 0, about: Vec2 = { x: 0, y: 0 }): Poly {
  const c = Math.cos((rot * Math.PI) / 180);
  const s = Math.sin((rot * Math.PI) / 180);
  const pts = [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 },
  ].map((p) => ({ x: about.x + (p.x - about.x) * c - (p.y - about.y) * s, y: about.y + (p.x - about.x) * s + (p.y - about.y) * c }));
  return poly(pts);
}

/** Resample at `step` mm, add +-amp mm uniform jitter and quantise to `quant` mm (pixel staircase). */
export function jitter(ring: Ring, seed: number, amp = 0.1, step = 0.2, quant = 0.1): Ring {
  const r = rng(seed);
  const out: Ring = [];
  for (const p of resampleClosed(ring, step)) {
    const x = Math.round((p.x + (r() * 2 - 1) * amp) / quant) * quant;
    const y = Math.round((p.y + (r() * 2 - 1) * amp) / quant) * quant;
    const last = out[out.length - 1];
    if (last && last.x === x && last.y === y) continue;
    out.push({ x, y });
  }
  return out;
}

export interface TestTool {
  outline: Ring;
  holes: Ring[];
  /** exact (noise-free) shape */
  clean: MultiPoly;
}

/**
 * Combination wrench ~190 mm long: 12 mm handle, open end (16 mm head radius, 12 mm jaw opening)
 * at +x, ring end (r 14, eye r 8, a HOLE) at -x.
 */
export function wrenchShape(seed = 1, noisy = true): TestTool {
  const handle = rectPoly(-75, -6, 75, 6);
  const head = poly(circleRing(78, 0, 16, 0.01));
  const ring = poly(circleRing(-78, 0, 14, 0.01));
  let mp = unionPolys([handle, head], [ring]);
  mp = differencePolys(mp, [rectPoly(80, -6, 100, 6)]);
  mp = differencePolys(mp, [poly(circleRing(-78, 0, 8, 0.01))]);
  const p = mp[0]!;
  const outline = noisy ? ensureCCW(jitter(p.outer, seed)) : p.outer;
  const holes = p.holes.map((h) => (noisy ? ensureCW(jitter(h, seed + 7)) : h));
  return { outline, holes, clean: mp };
}

/**
 * Pliers ~165 mm long: jaws at -x, pivot (r 10) at the origin, two 9 mm handles diverging at
 * +-7 degrees towards +x. The gap between the handles is a sliver near the pivot and ~16 mm wide
 * at the handle ends.
 */
export function pliersShape(seed = 2, noisy = true): TestTool {
  const pivot = poly(circleRing(0, 0, 10, 0.01));
  const jaws = poly([
    { x: -4, y: -9 },
    { x: -50, y: -2.5 },
    { x: -52, y: 0 },
    { x: -50, y: 2.5 },
    { x: -4, y: 9 },
  ]);
  const h1 = rectPoly(0, 0.5, 115, 9.5, 7);
  const h2 = rectPoly(0, -9.5, 115, -0.5, -7);
  const mp = unionPolys([pivot, jaws], [h1, h2]);
  const p = mp[0]!;
  const outline = noisy ? ensureCCW(jitter(p.outer, seed)) : p.outer;
  return { outline, holes: [], clean: [{ outer: p.outer, holes: [] }] };
}

/** Plain rounded bar (e.g. a screwdriver-like bar) of the given size centred at the origin. */
export function barShape(w: number, h: number, seed = 3, noisy = true): TestTool {
  const r = roundedRectRing(0, 0, w, h, Math.min(w, h) / 4, 0);
  return { outline: noisy ? ensureCCW(jitter(r, seed)) : r, holes: [], clean: [poly(r)] };
}

/** Shift every point so the outline's area centroid is the origin (tool-local convention). */
export function centreOn(t: TestTool, c: Vec2): TestTool {
  const sh = (r: Ring): Ring => r.map((p) => ({ x: p.x - c.x, y: p.y - c.y }));
  return {
    outline: sh(t.outline),
    holes: t.holes.map(sh),
    clean: t.clean.map((p) => ({ outer: sh(p.outer), holes: p.holes.map(sh) })),
  };
}
