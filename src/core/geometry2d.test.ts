import { describe, expect, it } from 'vitest';
import {
  affineDeterminant,
  applyAffine,
  arcSegments,
  bbox,
  centroid,
  circleRing,
  composeAffine,
  convexHull,
  distancePointToRing,
  ensureCCW,
  ensureCW,
  identity,
  invertAffine,
  minAreaRect,
  normalizeAngleDeg,
  normalizeAxisAngleDeg,
  perimeter,
  placementToAffine,
  pointInPoly,
  pointInRing,
  polyArea,
  principalAxisAngleDeg,
  profileToPoly,
  rdpSimplifyClosed,
  resampleClosed,
  rotationDeg,
  roundedRectRing,
  scaling,
  signedArea,
  stadiumRing,
  transformPoly,
  transformProfile,
  transformRing,
  translation,
} from './geometry2d';
import type { Affine, Poly, Profile2D, Ring, Vec2 } from './types';

const rect = (x0: number, y0: number, x1: number, y1: number): Ring => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

/** An L shape (CCW), area 3, centroid (5/6, 5/6). */
const L_SHAPE: Ring = [
  { x: 0, y: 0 },
  { x: 2, y: 0 },
  { x: 2, y: 1 },
  { x: 1, y: 1 },
  { x: 1, y: 2 },
  { x: 0, y: 2 },
];

/** Max distance from any ring vertex to a circle. */
function maxRadialError(ring: Ring, c: Vec2, r: number): number {
  return Math.max(...ring.map((p) => Math.abs(Math.hypot(p.x - c.x, p.y - c.y) - r)));
}

/** Largest sagitta of the ring's chords against a circle (chord midpoint distance to the circle). */
function maxChordError(ring: Ring, c: Vec2, r: number): number {
  let worst = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i]!;
    const q = ring[(i + 1) % ring.length]!;
    const mid = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
    worst = Math.max(worst, r - Math.hypot(mid.x - c.x, mid.y - c.y));
  }
  return worst;
}

function expectPointClose(p: Vec2, x: number, y: number, digits = 9): void {
  expect(p.x).toBeCloseTo(x, digits);
  expect(p.y).toBeCloseTo(y, digits);
}

describe('angles', () => {
  it('normalizeAngleDeg -> (-180, 180]', () => {
    expect(normalizeAngleDeg(0)).toBe(0);
    expect(normalizeAngleDeg(180)).toBe(180);
    expect(normalizeAngleDeg(-180)).toBe(180);
    expect(normalizeAngleDeg(190)).toBe(-170);
    expect(normalizeAngleDeg(-190)).toBe(170);
    expect(normalizeAngleDeg(720)).toBe(0);
    expect(Object.is(normalizeAngleDeg(-360), 0)).toBe(true);
  });
  it('normalizeAxisAngleDeg -> (-90, 90]', () => {
    expect(normalizeAxisAngleDeg(90)).toBe(90);
    expect(normalizeAxisAngleDeg(-90)).toBe(90);
    expect(normalizeAxisAngleDeg(100)).toBe(-80);
    expect(normalizeAxisAngleDeg(210)).toBe(30);
    expect(normalizeAxisAngleDeg(-30)).toBe(-30);
  });
});

describe('signedArea / winding', () => {
  it('is positive for CCW and negative for CW (y-up frame)', () => {
    const ccw = rect(0, 0, 4, 3);
    expect(signedArea(ccw)).toBe(12);
    expect(signedArea([...ccw].reverse())).toBe(-12);
    expect(signedArea(L_SHAPE)).toBe(3);
  });
  it('is 0 for degenerate rings', () => {
    expect(signedArea([])).toBe(0);
    expect(signedArea([{ x: 1, y: 1 }])).toBe(0);
    expect(
      signedArea([
        { x: 0, y: 0 },
        { x: 1, y: 1 },
      ]),
    ).toBe(0);
  });
  it('is translation invariant far from the origin', () => {
    const far = rect(1e7, 1e7, 1e7 + 4, 1e7 + 3);
    expect(signedArea(far)).toBeCloseTo(12, 6);
  });
  it('ensureCCW / ensureCW return correctly wound copies without mutating', () => {
    const cw = [...rect(0, 0, 4, 3)].reverse();
    const snapshot = JSON.stringify(cw);
    const fixed = ensureCCW(cw);
    expect(signedArea(fixed)).toBe(12);
    expect(JSON.stringify(cw)).toBe(snapshot);
    expect(fixed).not.toBe(cw);
    expect(signedArea(ensureCW(fixed))).toBe(-12);
    expect(signedArea(ensureCCW(fixed))).toBe(12);
    expect(signedArea(ensureCW(cw))).toBe(-12);
    // works on frozen input (immer state)
    const frozen = Object.freeze(rect(0, 0, 1, 1).map((p) => Object.freeze(p))) as unknown as Ring;
    expect(signedArea(ensureCW(frozen))).toBe(-1);
  });
  it('polyArea subtracts holes', () => {
    const poly: Poly = { outer: rect(0, 0, 10, 10), holes: [ensureCW(rect(2, 2, 4, 4))] };
    expect(polyArea(poly)).toBe(96);
  });
});

describe('centroid / bbox / perimeter', () => {
  it('centroid is the AREA centroid, independent of winding and vertex density', () => {
    expectPointClose(centroid(rect(2, 4, 6, 10)), 4, 7);
    expectPointClose(centroid(L_SHAPE), 5 / 6, 5 / 6);
    expectPointClose(centroid([...L_SHAPE].reverse()), 5 / 6, 5 / 6);
    // extra vertices crowded on one edge must not pull the centroid (unlike a vertex mean)
    const crowded: Ring = [
      { x: 0, y: 0 },
      { x: 0.1, y: 0 },
      { x: 0.2, y: 0 },
      { x: 0.3, y: 0 },
      { x: 4, y: 0 },
      { x: 4, y: 2 },
      { x: 0, y: 2 },
    ];
    expectPointClose(centroid(crowded), 2, 1);
  });
  it('centroid of degenerate input falls back to the vertex mean', () => {
    expectPointClose(centroid([]), 0, 0);
    expectPointClose(centroid([{ x: 3, y: 4 }]), 3, 4);
    expectPointClose(
      centroid([
        { x: 0, y: 0 },
        { x: 2, y: 2 },
        { x: 4, y: 4 },
      ]),
      2,
      2,
    );
  });
  it('bbox', () => {
    const b = bbox(L_SHAPE);
    expect(b).toEqual({ minX: 0, minY: 0, maxX: 2, maxY: 2, w: 2, h: 2 });
    const e = bbox([]);
    expect(e.w).toBe(0);
    expect(e.h).toBe(0);
    expect(e.minX).toBe(Infinity);
    expect(e.maxX).toBe(-Infinity);
  });
  it('perimeter includes the closing edge', () => {
    expect(perimeter(rect(0, 0, 4, 3))).toBe(14);
    expect(perimeter(L_SHAPE)).toBe(8);
    expect(perimeter([{ x: 0, y: 0 }])).toBe(0);
  });
});

describe('affine', () => {
  it('layout matches DOMMatrix: x = a*x + c*y + e, y = b*x + d*y + f', () => {
    const m: Affine = [2, 3, 5, 7, 11, 13];
    expectPointClose(applyAffine(m, { x: 1, y: 0 }), 2 + 11, 3 + 13);
    expectPointClose(applyAffine(m, { x: 0, y: 1 }), 5 + 11, 7 + 13);
    expectPointClose(applyAffine(m, { x: 0, y: 0 }), 11, 13);
  });
  it('identity', () => {
    expect(identity()).toEqual([1, 0, 0, 1, 0, 0]);
    expect(identity()).not.toBe(identity());
    expect(composeAffine()).toEqual([1, 0, 0, 1, 0, 0]);
  });
  it('rotationDeg is CCW in a y-up frame and exact at multiples of 90', () => {
    expectPointClose(applyAffine(rotationDeg(90), { x: 1, y: 0 }), 0, 1);
    expect(rotationDeg(90)).toEqual([0, 1, -1, 0, 0, 0]);
    expect(rotationDeg(180)).toEqual([-1, 0, -0, -1, 0, 0]);
    expect(rotationDeg(-90)).toEqual([0, -1, 1, 0, 0, 0]);
    expect(rotationDeg(360)).toEqual([1, 0, -0, 1, 0, 0]);
    const p = applyAffine(rotationDeg(30), { x: 1, y: 0 });
    expectPointClose(p, Math.cos(Math.PI / 6), Math.sin(Math.PI / 6));
  });
  it('composeAffine(A, B) applies B first, then A (matrix product order)', () => {
    const T = translation(10, 0);
    const R = rotationDeg(90);
    const p = { x: 1, y: 0 };
    // T * R: rotate first -> (0, 1), then translate -> (10, 1)
    expectPointClose(applyAffine(composeAffine(T, R), p), 10, 1);
    // R * T: translate first -> (11, 0), then rotate -> (0, 11)
    expectPointClose(applyAffine(composeAffine(R, T), p), 0, 11);
    // equals nested application for arbitrary matrices, and is associative / variadic
    const A: Affine = [2, 3, 5, 7, 11, 13];
    const B: Affine = [-1, 4, 0.5, 2, -3, 8];
    const C: Affine = [0.3, -2, 1.5, 0.25, 6, -9];
    const q = { x: 0.7, y: -1.9 };
    const nested = applyAffine(A, applyAffine(B, applyAffine(C, q)));
    expectPointClose(applyAffine(composeAffine(A, B, C), q), nested.x, nested.y);
    expectPointClose(applyAffine(composeAffine(composeAffine(A, B), C), q), nested.x, nested.y);
    expectPointClose(applyAffine(composeAffine(A, composeAffine(B, C)), q), nested.x, nested.y);
  });
  it('invertAffine', () => {
    const A: Affine = [2, 3, 5, 7, 11, 13];
    const inv = invertAffine(A);
    const round = composeAffine(A, inv);
    [1, 0, 0, 1, 0, 0].forEach((v, i) => expect(round[i]).toBeCloseTo(v, 12));
    const q = { x: 0.7, y: -1.9 };
    const back = applyAffine(inv, applyAffine(A, q));
    expectPointClose(back, q.x, q.y);
    expect(() => invertAffine([1, 2, 2, 4, 0, 0])).toThrow();
  });
  it('scaling and determinant', () => {
    expect(scaling(2)).toEqual([2, 0, 0, 2, 0, 0]);
    expect(scaling(-1, 1)).toEqual([-1, 0, 0, 1, 0, 0]);
    expect(affineDeterminant(scaling(-1, 1))).toBe(-1);
    expect(affineDeterminant(rotationDeg(37))).toBeCloseTo(1, 12);
  });
});

describe('transformRing / transformPoly', () => {
  const poly: Poly = { outer: rect(0, 0, 10, 6), holes: [ensureCW(rect(2, 2, 4, 4))] };

  it('keeps winding for proper transforms', () => {
    const m = composeAffine(translation(5, -2), rotationDeg(33));
    const out = transformPoly(m, poly);
    expect(signedArea(out.outer)).toBeCloseTo(60, 9);
    expect(signedArea(out.holes[0]!)).toBeCloseTo(-4, 9);
  });
  it('restores winding when the determinant is negative (mirror)', () => {
    const mirror = scaling(-1, 1);
    const naive = poly.outer.map((p) => applyAffine(mirror, p));
    expect(signedArea(naive)).toBe(-60); // what a plain map would give
    const out = transformPoly(mirror, poly);
    expect(signedArea(out.outer)).toBe(60);
    expect(signedArea(out.holes[0]!)).toBe(-4);
    // same point set
    expect(bbox(out.outer)).toEqual({ minX: -10, minY: 0, maxX: 0, maxY: 6, w: 10, h: 6 });
  });
  it('px (y down) -> mm (y up) flips y and yields a CCW outline that looks like the photo', () => {
    // A blob traced clockwise ON SCREEN in the photo: positive shoelace area in px coords.
    const blobPx: Ring = [
      { x: 100, y: 100 },
      { x: 300, y: 100 },
      { x: 300, y: 200 },
      { x: 100, y: 200 },
    ];
    expect(signedArea(blobPx)).toBeGreaterThan(0);
    // 0.1 mm per px, origin at px (100, 200) (the blob's bottom-left corner on screen), y flipped
    const pxToMm: Affine = [0.1, 0, 0, -0.1, -10, 20];
    expect(affineDeterminant(pxToMm)).toBeLessThan(0);
    const mm = transformRing(pxToMm, blobPx);
    expect(signedArea(mm)).toBeCloseTo(200, 9);
    const b = bbox(mm);
    expect(b.minX).toBeCloseTo(0, 9);
    expect(b.minY).toBeCloseTo(0, 9);
    expect(b.maxX).toBeCloseTo(20, 9);
    expect(b.maxY).toBeCloseTo(10, 9);
    // top-left on screen (px 100,100) is top-left in mm (x = 0, y = +10): not mirrored
    expectPointClose(applyAffine(pxToMm, { x: 100, y: 100 }), 0, 10);
    // ensureCCW after transform is a no-op, whatever the px winding was
    const mm2 = ensureCCW(transformRing(pxToMm, [...blobPx].reverse()));
    expect(signedArea(mm2)).toBeCloseTo(200, 9);
  });
  it('does not mutate its input', () => {
    const ring = rect(0, 0, 1, 1);
    const snapshot = JSON.stringify(ring);
    transformRing(scaling(-1, 1), ring);
    expect(JSON.stringify(ring)).toBe(snapshot);
  });
});

describe('placementToAffine', () => {
  it('p_bin = T * R * (flipped ? mirrorX : I) * p_local', () => {
    const local = { x: 2, y: 1 };
    // no flip: rotate 90 CCW -> (-1, 2), translate -> (99, 52)
    expectPointClose(applyAffine(placementToAffine({ x: 100, y: 50, rotationDeg: 90, flipped: false }), local), 99, 52);
    // flip first: (-2, 1), rotate 90 CCW -> (-1, -2), translate -> (99, 48)
    expectPointClose(applyAffine(placementToAffine({ x: 100, y: 50, rotationDeg: 90, flipped: true }), local), 99, 48);
    // the tool-local origin (outline centroid) lands on (x, y)
    expectPointClose(applyAffine(placementToAffine({ x: 7, y: 9, rotationDeg: 123, flipped: true }), { x: 0, y: 0 }), 7, 9);
  });
  it('equals the documented composition and has determinant +-1', () => {
    const placement = { x: 12.5, y: -3, rotationDeg: 37, flipped: true };
    const expected = composeAffine(translation(12.5, -3), rotationDeg(37), scaling(-1, 1));
    placementToAffine(placement).forEach((v, i) => expect(v).toBeCloseTo(expected[i]!, 12));
    expect(affineDeterminant(placementToAffine(placement))).toBeCloseTo(-1, 12);
    expect(affineDeterminant(placementToAffine({ ...placement, flipped: false }))).toBeCloseTo(1, 12);
  });
  it('identity placement is the identity', () => {
    expect(placementToAffine({ x: 0, y: 0, rotationDeg: 0, flipped: false })).toEqual([1, 0, 0, 1, 0, 0]);
  });
  it('a flipped placement keeps outlines CCW via transformRing', () => {
    const m = placementToAffine({ x: 30, y: 30, rotationDeg: 45, flipped: true });
    expect(signedArea(transformRing(m, L_SHAPE))).toBeCloseTo(3, 9);
  });
});

describe('resampleClosed', () => {
  it('produces evenly spaced points on the boundary, starting at ring[0]', () => {
    const ring = rect(0, 0, 10, 10); // perimeter 40
    const out = resampleClosed(ring, 1);
    expect(out).toHaveLength(40);
    expectPointClose(out[0]!, 0, 0);
    for (let i = 0; i < out.length; i++) {
      expect(Math.hypot(out[i]!.x - out[(i + 1) % out.length]!.x, out[i]!.y - out[(i + 1) % out.length]!.y)).toBeCloseTo(1, 9);
      expect(distancePointToRing(out[i]!, ring)).toBeCloseTo(0, 9);
    }
    expect(signedArea(out)).toBeCloseTo(100, 9);
  });
  it('rounds the count to keep the spacing uniform, min 3 points, preserves winding', () => {
    const out = resampleClosed(rect(0, 0, 10, 10), 3); // 40 / 3 -> 13 points
    expect(out).toHaveLength(13);
    expect(resampleClosed(rect(0, 0, 1, 1), 100)).toHaveLength(3);
    const cw = [...rect(0, 0, 10, 10)].reverse();
    expect(signedArea(resampleClosed(cw, 1))).toBeLessThan(0);
  });
  it('handles duplicate vertices and bad spacing', () => {
    const dup: Ring = [
      { x: 0, y: 0 },
      { x: 0, y: 0 },
      { x: 4, y: 0 },
      { x: 4, y: 4 },
      { x: 4, y: 4 },
      { x: 0, y: 4 },
    ];
    const out = resampleClosed(dup, 2);
    expect(out).toHaveLength(8);
    for (const p of out) expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
    expect(resampleClosed(dup, 0)).toEqual(dup);
  });
});

describe('rdpSimplifyClosed', () => {
  it('removes collinear and near-collinear vertices but keeps corners', () => {
    const dense = resampleClosed(rect(0, 0, 10, 6), 0.25); // corners are sample points
    expect(dense.length).toBe(128);
    const out = rdpSimplifyClosed(dense, 0.01);
    expect(out).toHaveLength(4);
    expect(signedArea(out)).toBeCloseTo(60, 9);
  });
  it('respects the tolerance and preserves winding / order', () => {
    const circle = circleRing(0, 0, 10, 0.001);
    const out = rdpSimplifyClosed(circle, 0.1);
    expect(out.length).toBeLessThan(circle.length / 2);
    expect(out.length).toBeGreaterThanOrEqual(8);
    for (const p of circle) expect(distancePointToRing(p, out)).toBeLessThanOrEqual(0.1 + 1e-9);
    expect(signedArea(out)).toBeGreaterThan(0);
    const cw = [...circle].reverse();
    expect(signedArea(rdpSimplifyClosed(cw, 0.1))).toBeLessThan(0);
    // output vertices are a subsequence of the input
    let idx = 0;
    for (const p of out) {
      while (idx < circle.length && (circle[idx]!.x !== p.x || circle[idx]!.y !== p.y)) idx++;
      expect(idx).toBeLessThan(circle.length);
    }
  });
  it('never returns fewer than 3 vertices', () => {
    const out = rdpSimplifyClosed(circleRing(0, 0, 1, 0.001), 100);
    expect(out).toHaveLength(3);
    expect(Math.abs(signedArea(out))).toBeGreaterThan(0);
    expect(rdpSimplifyClosed(rect(0, 0, 1, 1), 0)).toHaveLength(4);
  });
});

describe('pointInRing / pointInPoly / distancePointToRing', () => {
  it('pointInRing works for both windings and concave shapes', () => {
    expect(pointInRing({ x: 0.5, y: 0.5 }, L_SHAPE)).toBe(true);
    expect(pointInRing({ x: 1.5, y: 1.5 }, L_SHAPE)).toBe(false);
    expect(pointInRing({ x: 1.5, y: 0.5 }, L_SHAPE)).toBe(true);
    expect(pointInRing({ x: -0.1, y: 0.5 }, L_SHAPE)).toBe(false);
    expect(pointInRing({ x: 0.5, y: 0.5 }, [...L_SHAPE].reverse())).toBe(true);
  });
  it('pointInPoly excludes holes', () => {
    const poly: Poly = { outer: rect(0, 0, 10, 10), holes: [ensureCW(rect(4, 4, 6, 6))] };
    expect(pointInPoly({ x: 1, y: 1 }, poly)).toBe(true);
    expect(pointInPoly({ x: 5, y: 5 }, poly)).toBe(false);
    expect(pointInPoly({ x: 11, y: 5 }, poly)).toBe(false);
  });
  it('distancePointToRing is the unsigned distance to the boundary', () => {
    const r = rect(0, 0, 10, 10);
    expect(distancePointToRing({ x: 5, y: 5 }, r)).toBe(5);
    expect(distancePointToRing({ x: 5, y: 1 }, r)).toBe(1);
    expect(distancePointToRing({ x: 13, y: 14 }, r)).toBe(5);
    expect(distancePointToRing({ x: 10, y: 3 }, r)).toBe(0);
    expect(distancePointToRing({ x: 0, y: 0 }, [])).toBe(Infinity);
    expect(distancePointToRing({ x: 3, y: 4 }, [{ x: 0, y: 0 }])).toBe(5);
  });
});

describe('convexHull', () => {
  it('returns a CCW hull without interior or collinear points', () => {
    const pts: Vec2[] = [
      { x: 0, y: 0 },
      { x: 2, y: 0 },
      { x: 4, y: 0 },
      { x: 4, y: 4 },
      { x: 0, y: 4 },
      { x: 2, y: 2 },
      { x: 1, y: 3 },
      { x: 4, y: 4 },
    ];
    const hull = convexHull(pts);
    expect(hull).toHaveLength(4);
    expect(signedArea(hull)).toBe(16);
    expect(hull[0]).toEqual({ x: 0, y: 0 });
  });
  it('hull of a concave shape', () => {
    const hull = convexHull(L_SHAPE);
    expect(hull).toHaveLength(5);
    expect(signedArea(hull)).toBeCloseTo(3.5, 12);
  });
  it('degenerate inputs', () => {
    expect(convexHull([])).toEqual([]);
    expect(convexHull([{ x: 1, y: 1 }, { x: 1, y: 1 }])).toEqual([{ x: 1, y: 1 }]);
    expect(convexHull([{ x: 1, y: 1 }, { x: 0, y: 0 }])).toHaveLength(2);
  });
});

describe('minAreaRect', () => {
  it('finds a rotated rectangle', () => {
    const ring = roundedRectRing(5, -3, 20, 4, 0, 30);
    const r = minAreaRect(ring);
    expect(r.w).toBeCloseTo(20, 9);
    expect(r.h).toBeCloseTo(4, 9);
    expect(r.cx).toBeCloseTo(5, 9);
    expect(r.cy).toBeCloseTo(-3, 9);
    expect(r.rotationDeg).toBeCloseTo(30, 9);
  });
  it('normalises to w >= h and rotation in (-90, 90]', () => {
    const tall = minAreaRect(rect(0, 0, 2, 10));
    expect(tall.w).toBeCloseTo(10, 9);
    expect(tall.h).toBeCloseTo(2, 9);
    expect(tall.rotationDeg).toBeCloseTo(90, 9);
    const neg = minAreaRect(roundedRectRing(0, 0, 20, 4, 0, -60));
    expect(neg.rotationDeg).toBeCloseTo(-60, 9);
    const wrapped = minAreaRect(roundedRectRing(0, 0, 20, 4, 0, 150));
    expect(wrapped.rotationDeg).toBeCloseTo(-30, 9);
  });
  it('a square resolves to rotation 0', () => {
    const r = minAreaRect(rect(1, 1, 5, 5));
    expect(r.rotationDeg).toBe(0);
    expect(r.w).toBeCloseTo(4, 9);
    expect(r.h).toBeCloseTo(4, 9);
    expectPointClose({ x: r.cx, y: r.cy }, 3, 3);
  });
  it('encloses every input point and is tighter than the bbox for a diagonal shape', () => {
    const ring = roundedRectRing(0, 0, 30, 5, 2.5, 45, 0.01); // a diagonal stadium
    const r = minAreaRect(ring);
    expect(r.w * r.h).toBeLessThan(bbox(ring).w * bbox(ring).h * 0.5);
    expect(r.w).toBeCloseTo(30, 6);
    expect(r.h).toBeCloseTo(5, 6);
    const inv = invertAffine(composeAffine(translation(r.cx, r.cy), rotationDeg(r.rotationDeg)));
    for (const p of ring) {
      const q = applyAffine(inv, p);
      expect(Math.abs(q.x)).toBeLessThanOrEqual(r.w / 2 + 1e-9);
      expect(Math.abs(q.y)).toBeLessThanOrEqual(r.h / 2 + 1e-9);
    }
  });
  it('degenerate inputs', () => {
    expect(minAreaRect([])).toEqual({ cx: 0, cy: 0, w: 0, h: 0, rotationDeg: 0 });
    expect(minAreaRect([{ x: 2, y: 3 }])).toEqual({ cx: 2, cy: 3, w: 0, h: 0, rotationDeg: 0 });
    const seg = minAreaRect([
      { x: 0, y: 0 },
      { x: 3, y: 3 },
    ]);
    expect(seg.w).toBeCloseTo(Math.hypot(3, 3), 9);
    expect(seg.h).toBeCloseTo(0, 9);
    expect(seg.rotationDeg).toBeCloseTo(45, 9);
  });
});

describe('principalAxisAngleDeg', () => {
  it('returns the long-axis direction from second moments of area', () => {
    for (const angle of [0, 30, 45, 89, 90, -30, -75]) {
      const ring = roundedRectRing(40, -12, 20, 4, 0, angle);
      expect(principalAxisAngleDeg(ring)).toBeCloseTo(angle, 6);
    }
  });
  it('is independent of winding, position and vertex density', () => {
    const ring = roundedRectRing(1000, 2000, 30, 6, 3, 20, 0.001);
    expect(principalAxisAngleDeg(ring)).toBeCloseTo(20, 6);
    expect(principalAxisAngleDeg([...ring].reverse())).toBeCloseTo(20, 6);
    // crowding vertices on one side must not bias the axis (area moments, not vertex PCA)
    const crowded: Ring = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 0.5 },
      { x: 10, y: 1 },
      { x: 10, y: 1.5 },
      { x: 10, y: 2 },
      { x: 0, y: 2 },
    ];
    expect(principalAxisAngleDeg(crowded)).toBeCloseTo(0, 9);
  });
  it('normalises to (-90, 90] and returns 0 for isotropic / degenerate shapes', () => {
    expect(principalAxisAngleDeg(roundedRectRing(0, 0, 20, 4, 0, 120))).toBeCloseTo(-60, 6);
    expect(principalAxisAngleDeg(rect(0, 0, 2, 10))).toBeCloseTo(90, 9);
    expect(principalAxisAngleDeg(rect(0, 0, 5, 5))).toBe(0);
    expect(principalAxisAngleDeg(circleRing(3, 3, 5))).toBe(0);
    expect(principalAxisAngleDeg([])).toBe(0);
  });
});

describe('arcSegments', () => {
  it('is driven by the chord error', () => {
    // sagitta = r * (1 - cos(theta / 2)) <= tol
    for (const [r, tol] of [
      [10, 0.01],
      [3.75, 0.02],
      [0.8, 0.02],
      [100, 0.005],
    ] as const) {
      const n = arcSegments(r, 2 * Math.PI, tol);
      const sagitta = r * (1 - Math.cos(Math.PI / n));
      expect(sagitta).toBeLessThanOrEqual(tol + 1e-12);
      // and not wastefully fine: one segment fewer would violate the tolerance (unless clamped)
      if (n > 8 && n < 720) {
        const coarser = r * (1 - Math.cos(Math.PI / (n - 1)));
        expect(coarser).toBeGreaterThan(tol);
      }
    }
  });
  it('clamps to at least 2 segments per quarter turn and at most 720 per turn', () => {
    expect(arcSegments(1, Math.PI / 2, 10)).toBe(2);
    expect(arcSegments(1, 2 * Math.PI, 10)).toBe(8);
    expect(arcSegments(1000, 2 * Math.PI, 1e-9)).toBe(720);
    expect(arcSegments(1000, Math.PI / 2, 0)).toBe(180);
    expect(arcSegments(0, Math.PI, 0.01)).toBe(1);
  });
});

describe('circleRing', () => {
  it('is CCW, on the circle, within the chord tolerance, with exact quadrant points', () => {
    const tol = 0.01;
    const ring = circleRing(5, -2, 10, tol);
    expect(ring.length % 4).toBe(0);
    expect(signedArea(ring)).toBeGreaterThan(0);
    expect(maxRadialError(ring, { x: 5, y: -2 }, 10)).toBeLessThan(1e-12);
    expect(maxChordError(ring, { x: 5, y: -2 }, 10)).toBeLessThanOrEqual(tol + 1e-12);
    expect(ring[0]).toEqual({ x: 15, y: -2 });
    const q = ring.length / 4;
    expect(ring[q]).toEqual({ x: 5, y: 8 });
    expect(ring[2 * q]).toEqual({ x: -5, y: -2 });
    expect(ring[3 * q]).toEqual({ x: 5, y: -12 });
    // area converges from below (inscribed polygon)
    const area = signedArea(ring);
    expect(area).toBeLessThan(Math.PI * 100);
    expect(area).toBeGreaterThan(Math.PI * 100 * 0.998);
  });
  it('uses fewer segments for a looser tolerance', () => {
    expect(circleRing(0, 0, 10, 0.1).length).toBeLessThan(circleRing(0, 0, 10, 0.01).length);
    expect(circleRing(0, 0, 10, 1000)).toHaveLength(8);
  });
});

describe('roundedRectRing', () => {
  it('r = 0 gives the four corners, CCW', () => {
    const ring = roundedRectRing(1, 2, 6, 4, 0);
    expect(ring).toEqual([
      { x: 4, y: 0 },
      { x: 4, y: 4 },
      { x: -2, y: 4 },
      { x: -2, y: 0 },
    ]);
    expect(signedArea(ring)).toBe(24);
  });
  it('has exact tangent points, the right bbox and area, and respects the tolerance', () => {
    const tol = 0.005;
    const ring = roundedRectRing(0, 0, 41.5, 41.5, 3.75, 0, tol);
    expect(signedArea(ring)).toBeGreaterThan(0);
    const b = bbox(ring);
    expect(b).toEqual({ minX: -20.75, minY: -20.75, maxX: 20.75, maxY: 20.75, w: 41.5, h: 41.5 });
    // tangent points are exact vertices -> straight sides are exact
    const has = (x: number, y: number) => ring.some((p) => p.x === x && p.y === y);
    expect(has(20.75 - 3.75, -20.75)).toBe(true);
    expect(has(20.75, -20.75 + 3.75)).toBe(true);
    expect(has(20.75, 20.75 - 3.75)).toBe(true);
    expect(has(-20.75 + 3.75, 20.75)).toBe(true);
    expect(has(-20.75, -20.75 + 3.75)).toBe(true);
    const exact = 41.5 * 41.5 - (4 - Math.PI) * 3.75 * 3.75;
    expect(signedArea(ring)).toBeLessThanOrEqual(exact);
    expect(signedArea(ring)).toBeGreaterThan(exact - 0.1); // inscribed arcs: slightly smaller
    // arc vertices lie on the corner circle within tolerance
    const corner = { x: 20.75 - 3.75, y: 20.75 - 3.75 };
    const arcPts = ring.filter((p) => p.x >= corner.x && p.y >= corner.y);
    expect(arcPts.length).toBeGreaterThan(3);
    expect(maxRadialError(arcPts, corner, 3.75)).toBeLessThan(1e-9);
    for (let i = 0; i + 1 < arcPts.length; i++) {
      const mid = { x: (arcPts[i]!.x + arcPts[i + 1]!.x) / 2, y: (arcPts[i]!.y + arcPts[i + 1]!.y) / 2 };
      expect(3.75 - Math.hypot(mid.x - corner.x, mid.y - corner.y)).toBeLessThanOrEqual(tol + 1e-12);
    }
    // no duplicate consecutive vertices
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i]!;
      const q = ring[(i + 1) % ring.length]!;
      expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeGreaterThan(1e-6);
    }
  });
  it('rotates CCW about its centre', () => {
    const ring = roundedRectRing(10, 20, 8, 2, 0, 90);
    const b = bbox(ring);
    expect(b.minX).toBeCloseTo(9, 9);
    expect(b.maxX).toBeCloseTo(11, 9);
    expect(b.minY).toBeCloseTo(16, 9);
    expect(b.maxY).toBeCloseTo(24, 9);
    expect(signedArea(ring)).toBeCloseTo(16, 9);
    expectPointClose(centroid(roundedRectRing(10, 20, 8, 2, 0.5, 37)), 10, 20, 9);
  });
  it('clamps the radius and never emits duplicate points (full-round ends)', () => {
    const ring = roundedRectRing(0, 0, 10, 4, 99, 0, 0.01);
    const area = signedArea(ring);
    const exact = 6 * 4 + Math.PI * 4;
    expect(area).toBeLessThanOrEqual(exact);
    expect(area).toBeGreaterThan(exact - 0.1);
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i]!;
      const q = ring[(i + 1) % ring.length]!;
      expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeGreaterThan(1e-6);
    }
    // w == h == 2r -> a circle
    const circ = roundedRectRing(0, 0, 4, 4, 2, 0, 0.01);
    expect(maxRadialError(circ, { x: 0, y: 0 }, 2)).toBeLessThan(1e-9);
  });
  it('segmentsPerCorner gives two rects the same vertex count (for lofts)', () => {
    const bottom = roundedRectRing(0, 0, 35.6, 35.6, 0.8, 0, 0.02, 6);
    const top = roundedRectRing(0, 0, 37.2, 37.2, 1.6, 0, 0.02, 6);
    expect(bottom).toHaveLength(28);
    expect(top).toHaveLength(28);
  });
});

describe('stadiumRing', () => {
  it('is a slot of the given overall length and width along its rotation', () => {
    const ring = stadiumRing(0, 0, 30, 10, 0, 0.01);
    const b = bbox(ring);
    expect(b.w).toBeCloseTo(30, 9);
    expect(b.h).toBeCloseTo(10, 9);
    const exact = 20 * 10 + Math.PI * 25;
    expect(signedArea(ring)).toBeLessThanOrEqual(exact);
    expect(signedArea(ring)).toBeGreaterThan(exact - 0.2);
    const vertical = bbox(stadiumRing(5, 5, 30, 10, 90, 0.01));
    expect(vertical.w).toBeCloseTo(10, 9);
    expect(vertical.h).toBeCloseTo(30, 9);
    expect(principalAxisAngleDeg(stadiumRing(0, 0, 30, 10, 25, 0.01))).toBeCloseTo(25, 6);
  });
  it('length is clamped to >= width (circle)', () => {
    const ring = stadiumRing(1, 1, 2, 10, 0, 0.01);
    expect(maxRadialError(ring, { x: 1, y: 1 }, 5)).toBeLessThan(1e-9);
  });
});

describe('profileToPoly', () => {
  it('circle', () => {
    const poly = profileToPoly({ kind: 'circle', cx: 3, cy: 4, r: 3.25 }, 0.01);
    expect(poly.holes).toEqual([]);
    expect(signedArea(poly.outer)).toBeGreaterThan(Math.PI * 3.25 * 3.25 * 0.995);
    expect(maxChordError(poly.outer, { x: 3, y: 4 }, 3.25)).toBeLessThanOrEqual(0.01 + 1e-12);
    expect(poly.outer).toEqual(circleRing(3, 4, 3.25, 0.01));
  });
  it('roundedRect', () => {
    const profile: Profile2D = { kind: 'roundedRect', cx: 21, cy: 21, w: 41.5, h: 41.5, r: 3.75, rotationDeg: 0 };
    const poly = profileToPoly(profile, 0.01);
    expect(poly.holes).toEqual([]);
    expect(poly.outer).toEqual(roundedRectRing(21, 21, 41.5, 41.5, 3.75, 0, 0.01));
    const b = bbox(poly.outer);
    expect(b.minX).toBeCloseTo(0.25, 12);
    expect(b.maxX).toBeCloseTo(41.75, 12);
  });
  it('polygon: fresh copy with normalised winding (outer CCW, holes CW)', () => {
    const outerCw = [...rect(0, 0, 10, 10)].reverse();
    const holeCcw = rect(2, 2, 4, 4);
    const profile: Profile2D = { kind: 'polygon', poly: { outer: outerCw, holes: [holeCcw] }, smooth: true };
    const poly = profileToPoly(profile, 0.01);
    expect(signedArea(poly.outer)).toBe(100);
    expect(signedArea(poly.holes[0]!)).toBe(-4);
    expect(poly.outer).not.toBe(outerCw);
    expect(signedArea(outerCw)).toBe(-100); // input untouched
    expect(poly.outer).toHaveLength(4); // not resampled
  });
  it('tolerance controls the vertex count and has a sane default', () => {
    const profile: Profile2D = { kind: 'circle', cx: 0, cy: 0, r: 20 };
    const coarse = profileToPoly(profile, 0.1).outer.length;
    const fine = profileToPoly(profile, 0.001).outer.length;
    expect(fine).toBeGreaterThan(coarse * 5);
    expect(profileToPoly(profile).outer.length).toBe(profileToPoly(profile, 0.02).outer.length);
  });
});

describe('transformProfile', () => {
  const placements = [
    { x: 30, y: 12, rotationDeg: 0, flipped: false },
    { x: 30, y: 12, rotationDeg: 37, flipped: false },
    { x: -5, y: 40, rotationDeg: -120, flipped: true },
    { x: 0, y: 0, rotationDeg: 90, flipped: true },
  ];
  const sortPts = (ring: Ring) => [...ring].sort((p, q) => p.x - q.x || p.y - q.y);

  it('roundedRect / circle stay analytic and match the transformed polygon', () => {
    const profiles: Profile2D[] = [
      { kind: 'circle', cx: 4, cy: -3, r: 6 },
      { kind: 'roundedRect', cx: 4, cy: -3, w: 30, h: 8, r: 2, rotationDeg: 20 },
      { kind: 'roundedRect', cx: 0, cy: 0, w: 12, h: 12, r: 0, rotationDeg: 0 },
    ];
    for (const placement of placements) {
      const m = placementToAffine(placement);
      for (const profile of profiles) {
        const moved = transformProfile(m, profile);
        expect(moved.kind).toBe(profile.kind);
        const a = profileToPoly(moved, 0.01).outer;
        const b = transformRing(m, profileToPoly(profile, 0.01).outer);
        expect(signedArea(a)).toBeCloseTo(signedArea(b), 6);
        expect(signedArea(a)).toBeGreaterThan(0);
        const ba = bbox(a);
        const bb = bbox(b);
        // bboxes agree to within the discretisation tolerance
        expect(Math.abs(ba.minX - bb.minX)).toBeLessThan(0.02);
        expect(Math.abs(ba.maxX - bb.maxX)).toBeLessThan(0.02);
        expect(Math.abs(ba.minY - bb.minY)).toBeLessThan(0.02);
        expect(Math.abs(ba.maxY - bb.maxY)).toBeLessThan(0.02);
        expectPointClose(centroid(a), centroid(b).x, centroid(b).y, 6);
        if (profile.kind === 'roundedRect' && profile.r === 0 && moved.kind === 'roundedRect') {
          // sharp rectangle: exactly the same 4 corners
          const sa = sortPts(a);
          const sb = sortPts(b);
          sa.forEach((p, i) => expectPointClose(p, sb[i]!.x, sb[i]!.y, 9));
        }
      }
    }
  });
  it('mirrors a rotated rectangle correctly', () => {
    // rect leaning +20 deg, mirrored in x -> leans -20 deg (== 160), then rotated by 10
    const m = placementToAffine({ x: 0, y: 0, rotationDeg: 10, flipped: true });
    const moved = transformProfile(m, { kind: 'roundedRect', cx: 5, cy: 0, w: 30, h: 8, r: 1, rotationDeg: 20 });
    expect(moved.kind).toBe('roundedRect');
    if (moved.kind !== 'roundedRect') return;
    expect(normalizeAxisAngleDeg(moved.rotationDeg)).toBeCloseTo(-10, 9);
    expectPointClose({ x: moved.cx, y: moved.cy }, -5 * Math.cos(Math.PI / 18), -5 * Math.sin(Math.PI / 18));
  });
  it('polygon profiles keep winding and the smooth flag', () => {
    const profile: Profile2D = {
      kind: 'polygon',
      poly: { outer: L_SHAPE, holes: [] },
      smooth: true,
    };
    const moved = transformProfile(placementToAffine(placements[2]!), profile);
    expect(moved.kind).toBe('polygon');
    if (moved.kind !== 'polygon') return;
    expect(moved.smooth).toBe(true);
    expect(signedArea(moved.poly.outer)).toBeCloseTo(3, 9);
  });
  it('scales uniformly and rejects non-similarity transforms for analytic profiles', () => {
    const scaled = transformProfile(scaling(2), { kind: 'circle', cx: 1, cy: 1, r: 3 });
    expect(scaled).toEqual({ kind: 'circle', cx: 2, cy: 2, r: 6 });
    expect(() => transformProfile(scaling(2, 1), { kind: 'circle', cx: 1, cy: 1, r: 3 })).toThrow();
  });
});
