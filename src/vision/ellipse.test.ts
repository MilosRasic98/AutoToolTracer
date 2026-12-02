import { describe, expect, it } from 'vitest';
import type { EllipsePx } from '@/core/types';
import {
  conicToEllipse,
  ellipseRadiusAt,
  ellipseToRing,
  fitEllipseDirect,
  fitEllipseRobust,
  normalizeEllipse,
  pointInEllipse,
  radialDistance,
  radialDistanceFn,
  solveLinear,
} from './ellipse';

/** Deterministic pseudo-random numbers in [0, 1). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(r: () => number): number {
  return Math.sqrt(-2 * Math.log(Math.max(1e-12, r()))) * Math.cos(2 * Math.PI * r());
}

function sample(e: EllipsePx, n: number, from = 0, to = 2 * Math.PI, noise = 0, seed = 1) {
  const r = rng(seed);
  const xs: number[] = [];
  const ys: number[] = [];
  const ca = Math.cos(e.angleRad);
  const sa = Math.sin(e.angleRad);
  for (let i = 0; i < n; i++) {
    const t = from + ((to - from) * i) / n;
    const u = e.rx * Math.cos(t);
    const v = e.ry * Math.sin(t);
    xs.push(e.cx + u * ca - v * sa + noise * gauss(r));
    ys.push(e.cy + u * sa + v * ca + noise * gauss(r));
  }
  return { xs, ys };
}

function angleDiff(a: number, b: number): number {
  let d = (a - b) % Math.PI;
  if (d > Math.PI / 2) d -= Math.PI;
  if (d < -Math.PI / 2) d += Math.PI;
  return Math.abs(d);
}

describe('ellipse basics', () => {
  it('normalizeEllipse orders the axes and wraps the angle', () => {
    const e = normalizeEllipse({ cx: 1, cy: 2, rx: 3, ry: 5, angleRad: 0.2 });
    expect(e.rx).toBe(5);
    expect(e.ry).toBe(3);
    expect(e.angleRad).toBeCloseTo(0.2 + Math.PI / 2 - Math.PI, 12);
    const f = normalizeEllipse({ cx: 0, cy: 0, rx: 5, ry: 3, angleRad: Math.PI + 0.1 });
    expect(f.angleRad).toBeCloseTo(0.1, 12);
  });

  it('radius, radial distance and containment agree', () => {
    const e: EllipsePx = { cx: 10, cy: -4, rx: 50, ry: 30, angleRad: 0.5 };
    expect(ellipseRadiusAt(e, 0.5)).toBeCloseTo(50, 9);
    expect(ellipseRadiusAt(e, 0.5 + Math.PI / 2)).toBeCloseTo(30, 9);
    const fn = radialDistanceFn(e);
    for (const p of ellipseToRing(e, 37)) {
      expect(radialDistance(e, p.x, p.y)).toBeCloseTo(0, 9);
      expect(fn(p.x, p.y)).toBeCloseTo(0, 9);
    }
    // 2 px outside along the major axis
    const x = e.cx + 52 * Math.cos(0.5);
    const y = e.cy + 52 * Math.sin(0.5);
    expect(radialDistance(e, x, y)).toBeCloseTo(2, 9);
    expect(fn(x, y)).toBeCloseTo(2, 9);
    expect(pointInEllipse(e, x, y)).toBe(false);
    expect(pointInEllipse(e, x, y, 1.1)).toBe(true);
    expect(pointInEllipse(e, e.cx, e.cy)).toBe(true);
  });

  it('conicToEllipse rejects non-ellipses and recovers a circle', () => {
    expect(conicToEllipse(1, 0, -1, 0, 0, -1)).toBeNull(); // hyperbola
    const c = conicToEllipse(1, 0, 1, -4, 6, 4)!; // (x-2)^2 + (y+3)^2 = 9
    expect(c.cx).toBeCloseTo(2, 12);
    expect(c.cy).toBeCloseTo(-3, 12);
    expect(c.rx).toBeCloseTo(3, 12);
    expect(c.ry).toBeCloseTo(3, 12);
  });

  it('solveLinear solves and detects singular systems', () => {
    expect(solveLinear([[2, 1], [1, 3]], [5, 10])).toEqual([1, 3]);
    expect(solveLinear([[1, 2], [2, 4]], [1, 2])).toBeNull();
  });
});

describe('fitEllipseDirect', () => {
  it('recovers exact ellipses of any orientation, far from the origin', () => {
    for (const e of [
      { cx: 1181.4, cy: 1431.2, rx: 114.3, ry: 112.8, angleRad: 0.28 },
      { cx: 3000, cy: 2000, rx: 300, ry: 150, angleRad: -1.2 },
      { cx: 5, cy: 5, rx: 40, ry: 39.9, angleRad: 1.5 },
      { cx: -200, cy: 80, rx: 12, ry: 7, angleRad: 0 },
    ]) {
      const { xs, ys } = sample(e, 60);
      const fit = fitEllipseDirect(xs, ys)!;
      expect(fit.cx).toBeCloseTo(e.cx, 6);
      expect(fit.cy).toBeCloseTo(e.cy, 6);
      expect(fit.rx).toBeCloseTo(e.rx, 6);
      expect(fit.ry).toBeCloseTo(e.ry, 6);
      if (e.rx - e.ry > 1) expect(angleDiff(fit.angleRad, e.angleRad)).toBeLessThan(1e-6);
    }
  });

  it('fits a circle (degenerate orientation) and an arc', () => {
    const circle = { cx: 100, cy: 200, rx: 80, ry: 80, angleRad: 0 };
    const full = sample(circle, 90);
    const f1 = fitEllipseDirect(full.xs, full.ys)!;
    expect(f1.rx).toBeCloseTo(80, 6);
    expect(f1.ry).toBeCloseTo(80, 6);
    // 200 degrees of arc, exact data
    const arc = sample({ cx: 100, cy: 200, rx: 80, ry: 70, angleRad: 0.4 }, 60, 0.3, 0.3 + (200 * Math.PI) / 180);
    const f2 = fitEllipseDirect(arc.xs, arc.ys)!;
    expect(f2.rx).toBeCloseTo(80, 5);
    expect(f2.ry).toBeCloseTo(70, 5);
  });

  it('honours weights and needs at least 6 points', () => {
    const e = { cx: 0, cy: 0, rx: 30, ry: 20, angleRad: 0.3 };
    const { xs, ys } = sample(e, 40);
    const w = xs.map(() => 1);
    xs.push(100, -90, 60);
    ys.push(100, 40, -120);
    w.push(0, 0, 0);
    const fit = fitEllipseDirect(xs, ys, w)!;
    expect(fit.rx).toBeCloseTo(30, 6);
    expect(fit.ry).toBeCloseTo(20, 6);
    expect(fitEllipseDirect([0, 1, 2, 3, 4], [0, 1, 0, 1, 0])).toBeNull();
  });
});

describe('fitEllipseRobust', () => {
  it('reaches sub-0.1 px accuracy under 0.3 px noise', () => {
    const e = { cx: 500.3, cy: 420.7, rx: 115, ry: 112, angleRad: 0.4 };
    const { xs, ys } = sample(e, 360, 0, 2 * Math.PI, 0.3, 7);
    const fit = fitEllipseRobust(xs, ys)!;
    expect(Math.abs(fit.ellipse.cx - e.cx)).toBeLessThan(0.1);
    expect(Math.abs(fit.ellipse.cy - e.cy)).toBeLessThan(0.1);
    expect(Math.abs(fit.ellipse.rx - e.rx)).toBeLessThan(0.12);
    expect(Math.abs(fit.ellipse.ry - e.ry)).toBeLessThan(0.12);
    expect(fit.sigma).toBeGreaterThan(0.1);
    expect(fit.sigma).toBeLessThan(0.5);
  });

  it('ignores scattered outliers (25 % of the points, several px off)', () => {
    const e = { cx: 300, cy: 300, rx: 100, ry: 97, angleRad: -0.6 };
    const { xs, ys } = sample(e, 320, 0, 2 * Math.PI, 0.25, 3);
    const r = rng(11);
    const bad: number[] = [];
    for (let i = 0; i < xs.length; i += 4) {
      // push every 4th point 3 - 10 px inwards or outwards along the radius
      const d = (3 + 7 * r()) * (r() < 0.5 ? -1 : 1);
      const len = Math.hypot(xs[i]! - e.cx, ys[i]! - e.cy);
      xs[i] = xs[i]! + ((xs[i]! - e.cx) / len) * d;
      ys[i] = ys[i]! + ((ys[i]! - e.cy) / len) * d;
      bad.push(i);
    }
    const fit = fitEllipseRobust(xs, ys)!;
    expect(Math.abs(fit.ellipse.rx - e.rx)).toBeLessThan(0.15);
    expect(Math.abs(fit.ellipse.ry - e.ry)).toBeLessThan(0.15);
    expect(Math.hypot(fit.ellipse.cx - e.cx, fit.ellipse.cy - e.cy)).toBeLessThan(0.15);
    // the outliers end up with zero weight, the good points keep theirs
    expect(bad.every((i) => fit.weights[i] === 0)).toBe(true);
    let kept = 0;
    for (let i = 0; i < xs.length; i++) if (fit.weights[i]! > 0.5) kept++;
    expect(kept).toBeGreaterThan(200);
    // NOTE: a contiguous ARC of outliers (a neighbouring edge taking over for part of the
    // circle) is not something IRLS can undo; the coin detector deals with that case by
    // comparing whole-outline hypotheses (see coin.ts).
  });

  it('returns null for too few points', () => {
    expect(fitEllipseRobust([0, 1, 2], [0, 1, 0])).toBeNull();
  });
});
