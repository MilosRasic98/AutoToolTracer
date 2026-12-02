import { describe, expect, it } from 'vitest';
import { evalSpline, fitSmoothRing, polylinesSimpleAndDisjoint, sampleRingFit } from './splineFit';
import { circleSamples, distToPath, filletedPolygon, samplePath, wrenchVerts } from './test/fixtures';

function maxDistToTrue(fit: ReturnType<typeof fitSmoothRing>, pieces: Parameters<typeof distToPath>[0]): number {
  let m = 0;
  for (const p of sampleRingFit(fit, 0.25)) m = Math.max(m, distToPath(pieces, p));
  return m;
}

describe('fitSmoothRing', () => {
  it('fits a 600-point wrench outline with one periodic spline', () => {
    const { pieces } = filletedPolygon(wrenchVerts(0, 0), 1.5);
    const ring = samplePath(pieces, 600);
    const t0 = performance.now();
    const fit = fitSmoothRing(ring);
    const ms = performance.now() - t0;
    console.log(
      `wrench 600 pts: level ${fit.level}, ${fit.poleCount} poles, vertex dev ${fit.vertexDeviationMm.toFixed(4)}, ` +
        `poly dev ${fit.polygonDeviationMm.toFixed(4)}, true-curve dev ${maxDistToTrue(fit, pieces).toFixed(4)} mm, ${ms.toFixed(0)} ms`,
      fit.notes,
    );
    expect(fit.level).toBe('spline');
    expect(fit.segments).toHaveLength(1);
    expect(fit.vertexDeviationMm).toBeLessThan(0.03);
    expect(fit.poleCount).toBeLessThan(300);
    expect(maxDistToTrue(fit, pieces)).toBeLessThan(0.05);
    // seam: periodic spline, C2 by construction; check the curve is closed and smooth numerically
    const s = fit.segments[0]!;
    if (s.kind !== 'bspline') throw new Error('expected bspline');
    expect(s.periodic).toBe(true);
    const k0 = s.knots[0]!;
    const a = evalSpline(s, k0 - 1e-6);
    const b = evalSpline(s, k0 + 1e-6);
    expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(1e-5);
    expect(polylinesSimpleAndDisjoint([sampleRingFit(fit)])).toBe(true);
  });

  it("handles 1500 points and coarser 400 points (0.75 mm spacing on r 2 fillets)", () => {
    for (const n of [400, 1500]) {
      const { pieces } = filletedPolygon(wrenchVerts(10, 5, 120), 2);
      const fit = fitSmoothRing(samplePath(pieces, n));
      console.log(`wrench ${n} pts: ${fit.level} poles ${fit.poleCount} vdev ${fit.vertexDeviationMm.toFixed(4)} pdev ${fit.polygonDeviationMm.toFixed(4)}`, fit.notes);
      expect(fit.level).not.toBe('polyline');
      expect(fit.vertexDeviationMm).toBeLessThan(0.03);
    }
  });

  it('keeps CW holes CW', () => {
    const fit = fitSmoothRing(circleSamples(0, 0, 4, 200, true));
    expect(fit.level).toBe('spline');
    const pts = sampleRingFit(fit);
    let area = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]!;
      const q = pts[(i + 1) % pts.length]!;
      area += (p.x * q.y - q.x * p.y) / 2;
    }
    expect(area).toBeLessThan(0);
    expect(Math.abs(Math.abs(area) - Math.PI * 16)).toBeLessThan(0.05);
  });

  it('falls back to corner-split splines / lines for a sharp box', () => {
    const ring = [];
    const side = 30;
    const per = 100;
    const corners = [
      [0, 0],
      [side, 0],
      [side, side * 0.5],
      [0, side * 0.5],
    ];
    for (let c = 0; c < 4; c++) {
      const [x0, y0] = corners[c]!;
      const [x1, y1] = corners[(c + 1) % 4]!;
      for (let k = 0; k < per; k++) ring.push({ x: x0! + ((x1! - x0!) * k) / per, y: y0! + ((y1! - y0!) * k) / per });
    }
    // level 1 can represent the corners within tolerance (tight knots); force level 2 here
    const fit = fitSmoothRing(ring, { maxLevel: 'multiSpline' });
    console.log('box:', fit.level, fit.segments.length, fit.notes);
    expect(fit.level).toBe('multiSpline');
    expect(fit.segments.length).toBe(4);
    expect(fit.segments.every((s) => s.kind === 'line')).toBe(true);
  });

  it('rejects a self-intersecting curve (figure eight) and falls back', () => {
    const ring = [];
    for (let k = 0; k < 400; k++) {
      const a = (2 * Math.PI * k) / 400;
      ring.push({ x: 20 * Math.sin(a), y: 10 * Math.sin(2 * a) });
    }
    const fit = fitSmoothRing(ring);
    expect(fit.level).toBe('polyline');
  });
});
