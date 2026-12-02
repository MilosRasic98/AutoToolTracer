import ClipperLib from 'clipper-lib';
import { describe, expect, it } from 'vitest';

describe('clipper-lib in Node', () => {
  it('round-join offset of a square', () => {
    // Clipper works on integers: scale mm -> integer units.
    const SCALE = 1000;
    const side = 10;
    const delta = 2;
    const square = [
      { X: 0, Y: 0 },
      { X: side * SCALE, Y: 0 },
      { X: side * SCALE, Y: side * SCALE },
      { X: 0, Y: side * SCALE },
    ];
    const co = new ClipperLib.ClipperOffset(2, 0.005 * SCALE); // miterLimit, arcTolerance
    co.AddPath(square, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
    const solution: ClipperLib.Paths = [];
    co.Execute(solution, delta * SCALE);

    expect(solution).toHaveLength(1);
    const ring = solution[0]!;
    expect(ring.length).toBeGreaterThan(16); // rounded corners -> many vertices
    const area = Math.abs(ClipperLib.Clipper.Area(ring)) / (SCALE * SCALE);
    const expected = side * side + 4 * side * delta + Math.PI * delta * delta;
    expect(area).toBeGreaterThan(expected - 0.1);
    expect(area).toBeLessThanOrEqual(expected + 1e-6);
    // Outer result is CCW in a y-up frame: Clipper.Orientation true <=> positive area.
    expect(ClipperLib.Clipper.Orientation(ring)).toBe(true);

    const xs = ring.map((p) => p.X / SCALE);
    const ys = ring.map((p) => p.Y / SCALE);
    expect(Math.min(...xs)).toBeCloseTo(-delta, 2);
    expect(Math.max(...xs)).toBeCloseTo(side + delta, 2);
    expect(Math.min(...ys)).toBeCloseTo(-delta, 2);
    expect(Math.max(...ys)).toBeCloseTo(side + delta, 2);

    // Negative offset larger than the half-width collapses the polygon to nothing.
    const co2 = new ClipperLib.ClipperOffset(2, 0.005 * SCALE);
    co2.AddPath(square, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
    const gone: ClipperLib.Paths = [];
    co2.Execute(gone, -6 * SCALE);
    expect(gone).toHaveLength(0);
  });

  it('boolean union + difference with PolyTree (outer/holes)', () => {
    const SCALE = 1000;
    const rect = (x0: number, y0: number, x1: number, y1: number) => [
      { X: x0 * SCALE, Y: y0 * SCALE },
      { X: x1 * SCALE, Y: y0 * SCALE },
      { X: x1 * SCALE, Y: y1 * SCALE },
      { X: x0 * SCALE, Y: y1 * SCALE },
    ];
    const c = new ClipperLib.Clipper();
    c.AddPath(rect(0, 0, 30, 30), ClipperLib.PolyType.ptSubject, true);
    c.AddPath(rect(10, 10, 20, 20), ClipperLib.PolyType.ptClip, true);
    const tree = new ClipperLib.PolyTree();
    c.Execute(
      ClipperLib.ClipType.ctDifference,
      tree,
      ClipperLib.PolyFillType.pftNonZero,
      ClipperLib.PolyFillType.pftNonZero,
    );
    const ex = ClipperLib.JS.PolyTreeToExPolygons(tree);
    expect(ex).toHaveLength(1);
    expect(ex[0]!.holes).toHaveLength(1);
    const area =
      (Math.abs(ClipperLib.Clipper.Area(ex[0]!.outer)) - Math.abs(ClipperLib.Clipper.Area(ex[0]!.holes[0]!))) /
      (SCALE * SCALE);
    expect(area).toBeCloseTo(800, 6);
  });
});
