import { describe, expect, it } from 'vitest';
import { rasterizeRings, rasterizeStrokes, STROKE_ADD, STROKE_ERASE, traceContours } from './raster';

function field(w: number, h: number, set: [number, number, number?][]): Float32Array {
  const f = new Float32Array(w * h);
  for (const [x, y, v] of set) f[y * w + x] = v ?? 1;
  return f;
}

describe('traceContours', () => {
  it('traces one pixel as a positive ring around the pixel centre, half a pixel out', () => {
    const rings = traceContours(field(5, 5, [[2, 2]]), 5, 5, 0.5);
    expect(rings.length).toBe(1);
    const r = rings[0]!;
    // diamond through the midpoints to the four neighbours: area 0.5, centred on (2.5, 2.5)
    expect(r.signedArea).toBeCloseTo(0.5, 9);
    expect(r.seedPixel).toBe(2 * 5 + 2);
    const cx = r.points.reduce((s, p) => s + p.x, 0) / r.points.length;
    const cy = r.points.reduce((s, p) => s + p.y, 0) / r.points.length;
    expect(cx).toBeCloseTo(2.5, 9);
    expect(cy).toBeCloseTo(2.5, 9);
  });

  it('gives the pixel-edge outline of a block: outer positive, hole negative', () => {
    const set: [number, number][] = [];
    for (let y = 2; y <= 8; y++) for (let x = 3; x <= 9; x++) if (!(x >= 5 && x <= 7 && y >= 4 && y <= 6)) set.push([x, y]);
    const rings = traceContours(field(12, 12, set), 12, 12, 0.5);
    expect(rings.length).toBe(2);
    const outer = rings.find((r) => r.signedArea > 0)!;
    const hole = rings.find((r) => r.signedArea < 0)!;
    // a 7 x 7 block of pixels covers 49 px^2; marching squares cuts the 4 corners by 1/8 each
    expect(outer.signedArea).toBeCloseTo(49 - 0.5, 9);
    expect(hole.signedArea).toBeCloseTo(-(9 - 0.5), 9);
    const xs = outer.points.map((p) => p.x);
    const ys = outer.points.map((p) => p.y);
    expect(Math.min(...xs)).toBeCloseTo(3, 9);
    expect(Math.max(...xs)).toBeCloseTo(10, 9);
    expect(Math.min(...ys)).toBeCloseTo(2, 9);
    expect(Math.max(...ys)).toBeCloseTo(9, 9);
  });

  it('places the contour at the sub-pixel position where the field crosses the level', () => {
    // a vertical edge: full coverage up to x = 3, 25 % coverage in column 4
    const set: [number, number, number][] = [];
    for (let y = 0; y < 6; y++) {
      for (let x = 0; x <= 3; x++) set.push([x, y, 1]);
      set.push([4, y, 0.25]);
    }
    const rings = traceContours(field(8, 6, set), 8, 6, 0.5);
    expect(rings.length).toBe(1);
    // between the centres 3.5 (value 1) and 4.5 (value 0.25) the level 0.5 lies at 3.5 + 2/3
    const right = Math.max(...rings[0]!.points.map((p) => p.x));
    expect(right).toBeCloseTo(3.5 + 2 / 3, 6);
    // the object touches the left / top / bottom borders: the ring runs exactly along them
    expect(Math.min(...rings[0]!.points.map((p) => p.x))).toBeCloseTo(0, 9);
    expect(Math.min(...rings[0]!.points.map((p) => p.y))).toBeCloseTo(0, 9);
    expect(Math.max(...rings[0]!.points.map((p) => p.y))).toBeCloseTo(6, 9);
  });

  it('treats diagonal neighbours as one object (8-connectivity)', () => {
    const rings = traceContours(field(6, 6, [[1, 1], [2, 2], [3, 3]]), 6, 6, 0.5);
    expect(rings.length).toBe(1);
    expect(rings[0]!.signedArea).toBeGreaterThan(0);
    // and a diagonal gap in the background does not split it
    const ring2 = traceContours(field(4, 4, [[0, 1], [1, 0], [1, 1], [2, 2], [2, 3], [3, 2]]), 4, 4, 0.5);
    expect(ring2.filter((r) => r.signedArea > 0).length).toBe(1);
  });

  it('returns nothing for an empty field', () => {
    expect(traceContours(new Float32Array(16), 4, 4, 0.5)).toEqual([]);
  });
});

describe('rasterizeStrokes', () => {
  it('returns null without strokes', () => {
    expect(rasterizeStrokes(undefined, 1, 10, 10)).toBeNull();
    expect(rasterizeStrokes([], 1, 10, 10)).toBeNull();
    expect(rasterizeStrokes([{ mode: 'add', radiusPx: 3, points: [] }], 1, 10, 10)).toBeNull();
  });

  it('paints discs along the polyline, scaled to the grid, later strokes on top', () => {
    const w = 40;
    const h = 30;
    // full-res coordinates; the grid is half resolution
    const map = rasterizeStrokes(
      [
        { mode: 'add', radiusPx: 6, points: [{ x: 10, y: 20 }, { x: 60, y: 20 }] },
        { mode: 'erase', radiusPx: 4, points: [{ x: 40, y: 0 }, { x: 40, y: 50 }] },
      ],
      0.5,
      w,
      h,
    )!;
    const at = (x: number, y: number): number => map[y * w + x]!;
    expect(at(8, 10)).toBe(STROKE_ADD); // on the add stroke (full-res 16.5, 20.5)
    expect(at(8, 7)).toBe(STROKE_ADD); // 3 grid px = 6 full px from the axis: just inside
    expect(at(8, 14)).toBe(0); // outside the brush
    expect(at(20, 10)).toBe(STROKE_ERASE); // the later erase stroke wins where they cross
    expect(at(20, 25)).toBe(STROKE_ERASE);
    expect(at(23, 10)).toBe(STROKE_ADD); // beyond the 2 grid px erase radius
    expect(at(2, 10)).toBe(STROKE_ADD); // round cap at the start (full-res x = 4..10)
    expect(at(0, 10)).toBe(0);
  });

  it('marks at least the pixel under a tiny brush and ignores non-finite points', () => {
    const map = rasterizeStrokes([{ mode: 'add', radiusPx: 0.1, points: [{ x: 5.5, y: 5.5 }, { x: NaN, y: 3 }] }], 1, 10, 10)!;
    expect(map[5 * 10 + 5]).toBe(STROKE_ADD);
    expect(map.reduce((s, v) => s + v, 0)).toBe(1);
  });
});

describe('rasterizeRings', () => {
  it('fills with the even-odd rule at sub-pixel resolution', () => {
    const outer = [{ x: 2, y: 2 }, { x: 8, y: 2 }, { x: 8, y: 8 }, { x: 2, y: 8 }];
    const hole = [{ x: 4, y: 4 }, { x: 6, y: 4 }, { x: 6, y: 6 }, { x: 4, y: 6 }];
    const cov = rasterizeRings([outer, hole], 10, 10, 4);
    let area = 0;
    for (const v of cov) area += v;
    expect(area).toBeCloseTo(36 - 4, 6);
    expect(cov[3 * 10 + 3]).toBeCloseTo(1, 6);
    expect(cov[5 * 10 + 5]).toBeCloseTo(0, 6);
    // half-covered pixels along a half-pixel edge
    const half = rasterizeRings([[{ x: 0, y: 0 }, { x: 2.5, y: 0 }, { x: 2.5, y: 4 }, { x: 0, y: 4 }]], 4, 4, 4);
    expect(half[2]).toBeCloseTo(0.5, 6);
    expect(half[3]).toBeCloseTo(0, 6);
  });
});
