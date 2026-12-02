import { describe, expect, it } from 'vitest';
import {
  applyAffine,
  centroid,
  circleRing,
  convexHull,
  distancePointToRing,
  ensureCCW,
  ensureCW,
  minAreaRect,
  normalizeAxisAngleDeg,
  perimeter,
  pointInPoly,
  polyArea,
  profileToPoly,
  rotationDeg,
  roundedRectRing,
  signedArea,
  transformRing,
} from '@/core/geometry2d';
import { DEFAULT_OUTLINE_PARAMS } from '@/core/defaults';
import type { FingerCutout, MultiPoly, OutlineParams, Poly, Ring, Vec2 } from '@/core/types';
import {
  FIT_MARGIN_MM,
  fitMarginMm,
  autoAlignRotationDeg,
  computePocket,
  computePocketUncached,
  differencePolys,
  fingerCutoutProfile,
  intersectPolys,
  multiPolyArea,
  offsetPolys,
  suggestFingerCutouts,
  unionPolys,
} from './index';
import { barShape, jitter, pliersShape, wrenchShape } from './testShapes';

const P = (over: Partial<OutlineParams> = {}): OutlineParams => ({ ...DEFAULT_OUTLINE_PARAMS, ...over });

const wrench = wrenchShape();
const pliers = pliersShape();

function inMulti(p: Vec2, mp: MultiPoly): boolean {
  return mp.some((poly) => pointInPoly(p, poly));
}

function distToBoundary(p: Vec2, mp: MultiPoly): number {
  let d = Infinity;
  for (const poly of mp) {
    d = Math.min(d, distancePointToRing(p, poly.outer));
    for (const h of poly.holes) d = Math.min(d, distancePointToRing(p, h));
  }
  return d;
}

/** Raw vertices and edge midpoints. */
function samples(ring: Ring): Vec2[] {
  const out: Vec2[] = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    out.push(a, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  }
  return out;
}

/** Smallest margin by which `mp` contains the given points (negative if a point is outside). */
function containmentMargin(points: Vec2[], mp: MultiPoly): number {
  let m = Infinity;
  for (const p of points) {
    const d = distToBoundary(p, mp);
    m = Math.min(m, inMulti(p, mp) ? d : -d);
  }
  return m;
}

function segmentsCross(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const o = (p: Vec2, q: Vec2, r: Vec2): number => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = o(a, b, c);
  const d2 = o(a, b, d);
  const d3 = o(c, d, a);
  const d4 = o(c, d, b);
  return d1 * d2 < 0 && d3 * d4 < 0;
}

function isSimpleRing(r: Ring): boolean {
  const n = r.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsCross(r[i]!, r[(i + 1) % n]!, r[j]!, r[(j + 1) % n]!)) return false;
    }
  }
  return true;
}

function expectValid(mp: MultiPoly): void {
  for (const poly of mp) {
    for (const r of [poly.outer, ...poly.holes]) {
      for (let i = 0; i < r.length; i++) {
        const a = r[i]!;
        const b = r[(i + 1) % r.length]!;
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(0.005); // no duplicate / micro edges
      }
    }
    expect(signedArea(poly.outer)).toBeGreaterThan(0);
    for (const h of poly.holes) expect(signedArea(h)).toBeLessThan(0);
    for (const r of [poly.outer, ...poly.holes]) {
      expect(r.length).toBeGreaterThanOrEqual(3);
      const a = r[0]!;
      const b = r[r.length - 1]!;
      expect(a.x === b.x && a.y === b.y).toBe(false);
      expect(isSimpleRing(r)).toBe(true);
    }
  }
}

function vertexCount(mp: MultiPoly): number {
  return mp.reduce((s, p) => s + p.outer.length + p.holes.reduce((t, h) => t + h.length, 0), 0);
}

/** Thickness of the thickest piece of `mp`: true if anything survives an erosion by `half`. */
function hasPieceThickerThan(mp: MultiPoly, half: number): boolean {
  return multiPolyArea(offsetPolys(mp, -half)) > 1e-6;
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

describe('boolean helpers', () => {
  const sq = (x: number, y: number, s: number): Poly => ({ outer: roundedRectRing(x, y, s, s, 0), holes: [] });
  it('union / intersection / difference areas and winding', () => {
    const a = [sq(0, 0, 10)];
    const b = [sq(5, 0, 10)];
    expect(multiPolyArea(unionPolys(a, b))).toBeCloseTo(150, 3);
    expect(multiPolyArea(intersectPolys(a, b))).toBeCloseTo(50, 3);
    expect(multiPolyArea(differencePolys(a, b))).toBeCloseTo(50, 3);
    const ring = differencePolys([sq(0, 0, 20)], [sq(0, 0, 10)]);
    expect(ring).toHaveLength(1);
    expect(ring[0]!.holes).toHaveLength(1);
    expect(multiPolyArea(ring)).toBeCloseTo(300, 3);
    expectValid(ring);
    // islands inside holes come back as separate polys
    const nested = unionPolys(ring, [sq(0, 0, 4)]);
    expect(nested).toHaveLength(2);
    expectValid(nested);
  });
  it('accepts CW input and still returns the convention', () => {
    const cw = [{ outer: ensureCW(roundedRectRing(0, 0, 10, 10, 0)), holes: [] }];
    const u = unionPolys(cw, []);
    expect(signedArea(u[0]!.outer)).toBeGreaterThan(0);
  });
  it('offset grows and shrinks with round joins', () => {
    const a = [sq(0, 0, 10)];
    expect(multiPolyArea(offsetPolys(a, 1))).toBeCloseTo(100 + 40 + Math.PI, 1);
    expect(multiPolyArea(offsetPolys(a, -1))).toBeCloseTo(64, 3);
    expect(offsetPolys(a, -6)).toHaveLength(0);
    // holes shrink when the shape grows
    const ring = differencePolys([sq(0, 0, 20)], [sq(0, 0, 10)]);
    expect(multiPolyArea(offsetPolys(ring, 1))).toBeCloseTo(400 + 80 + Math.PI - 64, 1);
  });
  it('does not mutate inputs', () => {
    const a = deepFreeze([sq(0, 0, 10)]);
    const b = deepFreeze([sq(5, 0, 10)]);
    expect(() => {
      unionPolys(a, b);
      differencePolys(a, b);
      intersectPolys(a, b);
      offsetPolys(a, 1);
    }).not.toThrow();
  });
});

describe('computePocket: basics', () => {
  it('returns one valid, simple polygon with a sane vertex count', () => {
    for (const t of [wrench, pliers]) {
      for (const params of [P(), P({ smoothingMm: 0 }), P({ smoothingMm: 4, gapFillMm: 8 }), P({ keepHoles: true })]) {
        const mp = computePocketUncached(t.outline, t.holes, params);
        expect(mp).toHaveLength(1);
        expectValid(mp);
        expect(vertexCount(mp)).toBeLessThan(1500);
      }
    }
  });

  it('memoises on identity + param values and freezes the result', () => {
    const a = computePocket(wrench.outline, wrench.holes, P());
    const b = computePocket(wrench.outline, wrench.holes, P()); // different params object, same values
    expect(b).toBe(a);
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a[0]!.outer)).toBe(true);
    const c = computePocket(wrench.outline, wrench.holes, P({ clearanceMm: 0.7 }));
    expect(c).not.toBe(a);
    const copy = wrench.outline.map((p) => ({ ...p }));
    expect(computePocket(copy, wrench.holes, P())).not.toBe(a);
  });

  it('does not mutate (frozen) inputs', () => {
    const t = deepFreeze(wrenchShape(11));
    expect(() => computePocketUncached(t.outline, t.holes, deepFreeze(P({ keepHoles: true })))).not.toThrow();
  });

  it('handles degenerate input, repeated closing point and CW input', () => {
    expect(computePocketUncached([], [], P())).toEqual([]);
    expect(computePocketUncached([{ x: 0, y: 0 }, { x: 1, y: 1 }], [], P())).toEqual([]);
    const sq = roundedRectRing(0, 0, 30, 10, 2);
    const closedCw = ensureCW([...sq, { ...sq[0]! }]);
    const mp = computePocketUncached(closedCw, [], P());
    expect(mp).toHaveLength(1);
    expectValid(mp);
  });

  it('meets the timing budget (typical 2000-point outline, default params)', () => {
    expect(wrench.outline.length).toBeGreaterThan(2000);
    for (let i = 0; i < 3; i++) computePocketUncached(wrench.outline, wrench.holes, P());
    const runs = 8;
    const t0 = performance.now();
    for (let i = 0; i < runs; i++) computePocketUncached(wrench.outline, wrench.holes, P({ clearanceMm: 0.6 + i * 0.01 }));
    const ms = (performance.now() - t0) / runs;
    // target ~30 ms; generous bound because the test machine may be busy
    expect(ms).toBeLessThan(45);
    // memoised slider revisit is instant
    computePocket(wrench.outline, wrench.holes, P());
    const t1 = performance.now();
    for (let i = 0; i < 100; i++) computePocket(wrench.outline, wrench.holes, P());
    expect((performance.now() - t1) / 100).toBeLessThan(0.5);
  });
});

describe('computePocket: guaranteeFit and clearance', () => {
  it('contains the raw outline grown by the fit margin, even with heavy smoothing', () => {
    for (const t of [wrench, pliers]) {
      for (const smoothingMm of [0, 1, 3, 8]) {
        for (const clearanceMm of [0.1, 0.6, 1.5]) {
          const mp = computePocketUncached(t.outline, t.holes, P({ smoothingMm, clearanceMm, gapFillMm: 0, cornerRadiusMm: 0 }));
          const m = Math.min(clearanceMm, FIT_MARGIN_MM);
          expect(containmentMargin(samples(t.outline), mp)).toBeGreaterThan(m - 0.025);
        }
      }
    }
  });

  it('keeps the guarantee with gap fill, corner radius and islands', () => {
    const mp = computePocketUncached(wrench.outline, wrench.holes, P({ smoothingMm: 3, keepHoles: true }));
    const pts = [...samples(wrench.outline), ...wrench.holes.flatMap(samples)];
    expect(containmentMargin(pts, mp)).toBeGreaterThan(FIT_MARGIN_MM - 0.025);
  });

  it('without guaranteeFit heavy smoothing does cut into the tool (the guarantee is doing work)', () => {
    const mp = computePocketUncached(pliers.outline, [], P({ smoothingMm: 8, guaranteeFit: false, gapFillMm: 0, cornerRadiusMm: 0 }));
    expect(containmentMargin(samples(pliers.outline), mp)).toBeLessThan(0);
  });

  it('respects the full clearance when nothing eats into it (no smoothing)', () => {
    for (const c of [0.3, 0.6, 1.2]) {
      const mp = computePocketUncached(wrench.outline, [], P({ smoothingMm: 0, clearanceMm: c }));
      expect(containmentMargin(samples(wrench.outline), mp)).toBeGreaterThan(c - 0.03);
    }
    // on a clean outline: never less than the clearance, at most 0.2 mm more (0.1 mm decimation,
    // grown back by 0.1 mm so the decimated base contains the raw trace)
    const clean = wrenchShape(1, false);
    const mp = computePocketUncached(clean.outline, [], P({ smoothingMm: 0, clearanceMm: 0.6, gapFillMm: 0, cornerRadiusMm: 0 }));
    const m = containmentMargin(samples(clean.outline), mp);
    expect(m).toBeGreaterThan(0.6 - 0.03);
    expect(m).toBeLessThan(0.6 + 0.21);
    // with smoothing the clean circle arcs are kept to the 0.01 mm chord tolerance
    const sm = computePocketUncached(clean.outline, [], P({ smoothingMm: 0.3, clearanceMm: 0.6, gapFillMm: 0, cornerRadiusMm: 0 }));
    expect(containmentMargin(samples(clean.outline), sm)).toBeGreaterThan(FIT_MARGIN_MM - 0.01);
  });

  it('clearance on a clean convex bar is close to exact on both sides', () => {
    const bar = barShape(80, 20, 1, false);
    const mp = computePocketUncached(bar.outline, [], P({ clearanceMm: 0.8, smoothingMm: 0.5 }));
    let maxD = 0;
    for (const p of mp[0]!.outer) maxD = Math.max(maxD, distancePointToRing(p, bar.outline));
    expect(maxD).toBeLessThan(0.8 + 0.03);
    expect(containmentMargin(samples(bar.outline), mp)).toBeGreaterThan(0.8 - 0.05);
  });
});

function turning(r: Ring): number {
  let s = 0;
  for (let i = 0; i < r.length; i++) {
    const a = r[(i + r.length - 1) % r.length]!;
    const b = r[i]!;
    const c = r[(i + 1) % r.length]!;
    const t = Math.atan2((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x), (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y));
    s += Math.abs(t);
  }
  return s;
}

describe('computePocket: smoothing', () => {
  it('monotonically reduces roughness as smoothing increases', () => {
    // roughness = total absolute turning of the boundary (2 pi for a convex curve); perimeter is
    // also checked without the fit guarantee (with it, the envelope may grow the pocket slightly)
    for (const t of [wrench, pliers]) {
      for (const guaranteeFit of [false, true]) {
        const turn: number[] = [];
        const per: number[] = [];
        for (const s of [0, 0.3, 0.8, 2, 4]) {
          const mp = computePocketUncached(t.outline, [], P({ smoothingMm: s, guaranteeFit, clearanceMm: 0.6, gapFillMm: 0, cornerRadiusMm: 0 }));
          turn.push(turning(mp[0]!.outer));
          per.push(perimeter(mp[0]!.outer));
        }
        for (let i = 1; i < turn.length; i++) expect(turn[i]!).toBeLessThan(turn[i - 1]!);
        if (!guaranteeFit) for (let i = 1; i < per.length; i++) expect(per[i]!).toBeLessThan(per[i - 1]!);
      }
    }
  });

  it('removes the jitter: the smoothed pocket boundary is much less jagged', () => {
    const rough = computePocketUncached(wrench.outline, [], P({ smoothingMm: 0, clearanceMm: 0, gapFillMm: 0, cornerRadiusMm: 0, guaranteeFit: false }));
    const smooth = computePocketUncached(wrench.outline, [], P({ smoothingMm: 1, clearanceMm: 0.6, gapFillMm: 0, cornerRadiusMm: 0, guaranteeFit: false }));
    expect(turning(smooth[0]!.outer)).toBeLessThan(turning(rough[0]!.outer) / 5);
  });
});

describe('computePocket: corner radius and gap fill', () => {
  it('has no inside corner sharper than the corner radius', () => {
    for (const t of [wrench, pliers]) {
      for (const [cornerRadiusMm, gapFillMm] of [
        [1, 0],
        [2, 0],
        [1, 3],
        [0.5, 6],
      ] as const) {
        const mp = computePocketUncached(t.outline, [], P({ cornerRadiusMm, gapFillMm }));
        const r = Math.max(cornerRadiusMm, gapFillMm / 2) * 0.9;
        // closing with a slightly smaller radius must not add anything thicker than a chord error
        const added = differencePolys(offsetPolys(offsetPolys(mp, r), -r), mp);
        expect(hasPieceThickerThan(added, 0.02)).toBe(false);
      }
    }
  });

  it('a sharp inside corner is present without rounding (the check is meaningful)', () => {
    const mp = computePocketUncached(wrench.outline, [], P({ cornerRadiusMm: 0, gapFillMm: 0, smoothingMm: 0 }));
    const added = differencePolys(offsetPolys(offsetPolys(mp, 1), -1), mp);
    expect(hasPieceThickerThan(added, 0.02)).toBe(true);
  });

  it('closes a narrow slot but leaves a wide one (U-shapes)', () => {
    const uShape = (slot: number): Ring => {
      // 40 x 30 block with a slot of width `slot`, 20 deep, from the top
      const blk: Poly = { outer: roundedRectRing(0, 0, 40, 30, 0), holes: [] };
      const cut: Poly = { outer: roundedRectRing(0, 10, slot, 20.01, 0), holes: [] };
      return jitter(differencePolys([blk], [cut])[0]!.outer, 5, 0.05, 0.2, 0.05);
    };
    const params = P({ clearanceMm: 0.25, gapFillMm: 3, cornerRadiusMm: 0.5 });
    const narrow = computePocketUncached(uShape(2), [], params); // plastic fin 1.5 mm < 3
    const wide = computePocketUncached(uShape(8), [], params); // fin 7.5 mm > 3
    expect(inMulti({ x: 0, y: 5 }, narrow)).toBe(true);
    expect(inMulti({ x: 0, y: 10 }, narrow)).toBe(true);
    expect(inMulti({ x: 0, y: 5 }, wide)).toBe(false);
    expect(inMulti({ x: 0, y: 10 }, wide)).toBe(false);
    // and without gap fill the narrow slot stays open
    const open = computePocketUncached(uShape(2), [], P({ clearanceMm: 0.25, gapFillMm: 0, cornerRadiusMm: 0.5 }));
    expect(inMulti({ x: 0, y: 10 }, open)).toBe(false);
  });

  it('fills the sliver between plier handles near the pivot but not the open handle gap', () => {
    // default gap fill (3 mm): closes the sliver right at the pivot
    const def = computePocketUncached(pliers.outline, [], P());
    expect(inMulti({ x: 10.6, y: 0 }, def)).toBe(true);
    expect(inMulti({ x: 90, y: 0 }, def)).toBe(false);
    // 4 mm: the plastic fin between the handles is < 3.5 mm wide up to x ~ 14
    const filled = computePocketUncached(pliers.outline, [], P({ gapFillMm: 4 }));
    expect(inMulti({ x: 11.5, y: 0 }, filled)).toBe(true);
    expect(inMulti({ x: 13, y: 0 }, filled)).toBe(true);
    expect(inMulti({ x: 90, y: 0 }, filled)).toBe(false);
    const notFilled = computePocketUncached(pliers.outline, [], P({ gapFillMm: 0, cornerRadiusMm: 0, smoothingMm: 0 }));
    expect(inMulti({ x: 11.5, y: 0 }, notFilled)).toBe(false);
    // bigger gap fill closes more of the V
    const more = computePocketUncached(pliers.outline, [], P({ gapFillMm: 10 }));
    expect(multiPolyArea(more)).toBeGreaterThan(multiPolyArea(filled) + 50);
    expect(inMulti({ x: 30, y: 0 }, more)).toBe(true);
  });
});

describe('computePocket: hull / box', () => {
  it('hull mode: convex, contains the hull, area matches hull + clearance', () => {
    const c = 0.6 + 0.045; // + HULL_SLACK_MM (keeps the fit contract through chords / simplification)
    const mp = computePocketUncached(pliers.outline, [], P({ shape: 'hull', clearanceMm: 0.6 }));
    expect(mp).toHaveLength(1);
    expectValid(mp);
    const ring = mp[0]!.outer;
    const hull = convexHull(pliers.outline);
    expect(multiPolyArea(mp)).toBeCloseTo(polyArea({ outer: hull, holes: [] }) + perimeter(hull) * c + Math.PI * c * c, -1);
    // convex: hull of the pocket has (almost) the same area
    expect(polyArea({ outer: convexHull(ring), holes: [] }) / multiPolyArea(mp)).toBeLessThan(1.001);
    expect(containmentMargin(hull, mp)).toBeGreaterThan(c - 0.03);
  });

  it('box mode: rounded min-area rectangle grown by the clearance', () => {
    const c = 1 + 0.045; // + HULL_SLACK_MM
    const rotated = pliers.outline.map((p) => applyAffine(rotationDeg(25), p));
    const mp = computePocketUncached(rotated, [], P({ shape: 'box', clearanceMm: 1 }));
    expect(mp).toHaveLength(1);
    const rect = minAreaRect(rotated);
    const pr = minAreaRect(mp[0]!.outer);
    expect(pr.w).toBeCloseTo(rect.w + 2 * c, 1);
    expect(pr.h).toBeCloseTo(rect.h + 2 * c, 1);
    expect(pr.rotationDeg).toBeCloseTo(rect.rotationDeg, 1);
    expect(multiPolyArea(mp)).toBeCloseTo(rect.w * rect.h + 2 * c * (rect.w + rect.h) + Math.PI * c * c, -1);
  });
});

describe('computePocket: keepHoles', () => {
  it('false: the pocket is the filled outer shape', () => {
    const mp = computePocketUncached(wrench.outline, wrench.holes, P({ keepHoles: false }));
    expect(mp[0]!.holes).toHaveLength(0);
    expect(inMulti({ x: -78, y: 0 }, mp)).toBe(true);
  });

  it('true: the ring-spanner eye becomes an island shrunk by the clearance', () => {
    const c = 0.6;
    const mp = computePocketUncached(wrench.outline, wrench.holes, P({ keepHoles: true, clearanceMm: c }));
    expect(mp).toHaveLength(1);
    expect(mp[0]!.holes).toHaveLength(1);
    expect(inMulti({ x: -78, y: 0 }, mp)).toBe(false);
    const island = Math.abs(signedArea(mp[0]!.holes[0]!));
    const r = 8 - c; // eye radius minus clearance (smoothing barely affects a r=8 circle)
    expect(island).toBeGreaterThan(Math.PI * (r - 0.3) ** 2);
    expect(island).toBeLessThan(Math.PI * (r + 0.1) ** 2);
    const ic = centroid(mp[0]!.holes[0]!);
    expect(ic.x).toBeCloseTo(-78, 0);
  });

  it('drops islands that are too small to print', () => {
    const outer = ensureCCW(circleRing(0, 0, 20, 0.01));
    const big = ensureCW(jitter(circleRing(-8, 0, 5, 0.01), 3));
    const tiny = ensureCW(jitter(circleRing(9, 0, 1.4, 0.01), 4)); // island ~1.6 mm wide after clearance
    const mp = computePocketUncached(jitter(outer, 2), [big, tiny], P({ keepHoles: true, gapFillMm: 0, cornerRadiusMm: 0.3 }));
    expect(mp).toHaveLength(1);
    expect(mp[0]!.holes).toHaveLength(1);
    expect(inMulti({ x: -8, y: 0 }, mp)).toBe(false);
    expect(inMulti({ x: 9, y: 0 }, mp)).toBe(true);
  });

  it('works with hull and box shapes too', () => {
    for (const shape of ['hull', 'box'] as const) {
      const mp = computePocketUncached(wrench.outline, wrench.holes, P({ keepHoles: true, shape }));
      expect(mp[0]!.holes).toHaveLength(1);
      expectValid(mp);
    }
  });
});

describe('finger cutouts', () => {
  it('fingerCutoutProfile: circle and slot', () => {
    const base: FingerCutout = { id: 'f', shape: 'circle', x: 3, y: 4, diameterMm: 20, lengthMm: 40, rotationDeg: 30, depthMm: null };
    expect(fingerCutoutProfile(base)).toEqual({ kind: 'circle', cx: 3, cy: 4, r: 10 });
    expect(fingerCutoutProfile({ ...base, shape: 'slot' })).toEqual({ kind: 'roundedRect', cx: 3, cy: 4, w: 40, h: 20, r: 10, rotationDeg: 30 });
    // a slot shorter than its width degenerates to a circle-like stadium
    const p = fingerCutoutProfile({ ...base, shape: 'slot', lengthMm: 5 });
    expect(p.kind === 'roundedRect' && p.w).toBe(20);
  });

  /** How far the slot extends beyond the pocket on each side, measured along its centre line. */
  function overhangs(c: FingerCutout, pocket: MultiPoly): [number, number] {
    const a = (c.rotationDeg * Math.PI) / 180;
    const u = { x: Math.cos(a), y: Math.sin(a) };
    let tmin = Infinity;
    let tmax = -Infinity;
    for (let t = -c.lengthMm; t <= c.lengthMm; t += 0.05) {
      if (inMulti({ x: c.x + u.x * t, y: c.y + u.y * t }, pocket)) {
        tmin = Math.min(tmin, t);
        tmax = Math.max(tmax, t);
      }
    }
    return [tmin + c.lengthMm / 2, c.lengthMm / 2 - tmax];
  }

  it('suggests one slot across the wrench, perpendicular to its long axis', () => {
    const t = wrenchShape(4);
    const rot = t.outline.map((p) => applyAffine(rotationDeg(35), p));
    const pocket = computePocketUncached(rot, [], P());
    const [c] = suggestFingerCutouts(rot, pocket);
    expect(c).toBeDefined();
    expect(c!.shape).toBe('slot');
    expect(c!.diameterMm).toBeGreaterThanOrEqual(20);
    expect(c!.diameterMm).toBeLessThanOrEqual(22);
    expect(c!.depthMm).toBeNull();
    expect(Math.abs(normalizeAxisAngleDeg(c!.rotationDeg - 125))).toBeLessThan(1); // 35 + 90
    const cen = centroid(rot);
    expect(Math.hypot(c!.x - cen.x, c!.y - cen.y)).toBeLessThan(2);
    const [o1, o2] = overhangs(c!, pocket);
    expect(o1).toBeGreaterThanOrEqual(10);
    expect(o1).toBeLessThanOrEqual(12);
    expect(o2).toBeGreaterThanOrEqual(10);
    expect(o2).toBeLessThanOrEqual(12);
    expect(typeof c!.id).toBe('string');
  });

  it('spans both open plier handles', () => {
    // pliers centroid lies on the handles; move it to the tool-local origin convention
    const cen = centroid(pliers.outline);
    const local = pliers.outline.map((p) => ({ x: p.x - cen.x, y: p.y - cen.y }));
    const pocket = computePocketUncached(local, [], P());
    const [c] = suggestFingerCutouts(local, pocket);
    const slot = profileToPoly(fingerCutoutProfile(c!));
    // both handles at the slot station are fully crossed by the slot
    const inter = intersectPolys([slot], pocket);
    expect(inter.length).toBeGreaterThanOrEqual(2);
    // and the slot pokes out beyond the outermost handle edges on both sides
    const outside = differencePolys([slot], pocket);
    const ys = outside.map((p) => centroid(p.outer).y);
    expect(Math.min(...ys)).toBeLessThan(-5);
    expect(Math.max(...ys)).toBeGreaterThan(5);
    for (const o of overhangs(c!, pocket)) expect(o).toBeGreaterThanOrEqual(10);
  });

  it('is proportionate for tiny tools', () => {
    const t = barShape(16, 4, 9);
    const pocket = computePocketUncached(t.outline, [], P());
    const [c] = suggestFingerCutouts(t.outline, pocket);
    expect(c!.diameterMm).toBeLessThan(12);
    expect(c!.diameterMm).toBeGreaterThanOrEqual(8);
    const [o1, o2] = overhangs(c!, pocket);
    expect(o1).toBeGreaterThan(3);
    expect(o2).toBeGreaterThan(3);
    expect(c!.lengthMm).toBeLessThan(30);
  });
});

describe('autoAlignRotationDeg', () => {
  it('rotates the long axis onto +x', () => {
    for (const deg of [0, 25, -40, 80, 100]) {
      const rot = wrench.outline.map((p) => applyAffine(rotationDeg(deg), p));
      const a = autoAlignRotationDeg(rot);
      const aligned = transformRing(rotationDeg(a), rot);
      const r = minAreaRect(aligned);
      expect(Math.abs(r.rotationDeg)).toBeLessThan(0.5);
      expect(a).toBeGreaterThan(-90);
      expect(a).toBeLessThanOrEqual(90);
    }
  });
});

describe('computePocket: true clearance across clearance x smoothing (sharp tips included)', () => {
  const screwdriver: Ring = [
    { x: -80, y: -2 }, { x: 70, y: -2 }, { x: 80, y: -0.4 }, { x: 80, y: 0.4 }, { x: 70, y: 2 }, { x: -80, y: 2 },
  ];
  // a scriber: needle-sharp 30 degree tip
  const scriber: Ring = [{ x: -60, y: -3 }, { x: 40, y: -3 }, { x: 51.2, y: 0 }, { x: 40, y: 3 }, { x: -60, y: 3 }];
  const shapes: [string, Ring][] = [
    ['wrench (noisy)', wrench.outline],
    ['pliers (noisy)', pliers.outline],
    ['wrench (clean)', wrenchShape(1, false).outline],
    ['pliers (clean)', pliersShape(2, false).outline],
    ['screwdriver', screwdriver],
    ['scriber', scriber],
  ];
  it('the minimum distance from the raw outline to the pocket boundary is >= the fit margin', () => {
    for (const [, ring] of shapes) {
      for (const clearanceMm of [0, 0.3, 0.6, 1, 2]) {
        for (const smoothingMm of [0, 0.5, 1, 3, 8]) {
          const mp = computePocketUncached(ring, [], P({ clearanceMm, smoothingMm }));
          expectValid(mp);
          const m = containmentMargin(samples(ring), mp);
          // fitMarginMm(c) = c - min(0.12, c / 4) (>= min(c, 0.15)); 5 um numerical tolerance
          expect(m).toBeGreaterThanOrEqual(fitMarginMm(clearanceMm) - 0.005);
        }
      }
    }
  });

  it('at default settings tools get essentially the full 0.6 mm clearance, tips and corners included', () => {
    for (const [, ring] of shapes) {
      const m = containmentMargin(samples(ring), computePocketUncached(ring, [], P()));
      expect(m).toBeGreaterThan(0.6 - 0.12 - 0.005);
    }
  });

  it('fitMarginMm follows the clearance', () => {
    expect(fitMarginMm(0)).toBe(0);
    expect(fitMarginMm(0.1)).toBeCloseTo(0.1, 9);
    expect(fitMarginMm(0.6)).toBeCloseTo(0.48, 9);
    expect(fitMarginMm(2)).toBeCloseTo(1.88, 9);
  });

  it('keeps zero-area one-pixel spikes inside the pocket', () => {
    const needle: Ring = [
      { x: -50, y: -1.5 }, { x: 40, y: -1.5 }, { x: 40, y: 0 }, { x: 43, y: 0.2 }, { x: 46, y: 0 }, { x: 43, y: 0.2 }, { x: 40, y: 0 }, { x: 40, y: 1.5 }, { x: -50, y: 1.5 },
    ];
    for (const smoothingMm of [0, 1, 4]) {
      const mp = computePocketUncached(needle, [], P({ smoothingMm }));
      for (const p of [{ x: 43, y: 0.2 }, { x: 46, y: 0 }]) {
        expect(inMulti(p, mp)).toBe(true);
        expect(distToBoundary(p, mp)).toBeGreaterThan(fitMarginMm(0.6) - 0.02);
      }
    }
  });

  it('never returns an empty pocket for a ring with positive area (tiny pins)', () => {
    for (const d of [0.3, 0.6, 1]) {
      const pin = circleRing(0, 0, d / 2, 0.005);
      for (const clearanceMm of [0, 0.3]) {
        for (const shape of ['outline', 'hull', 'box'] as const) {
          const mp = computePocketUncached(pin, [], P({ clearanceMm, shape }));
          expect(mp.length).toBeGreaterThan(0);
          expectValid(mp);
          expect(containmentMargin(pin, mp)).toBeGreaterThanOrEqual(0);
        }
      }
    }
    // zero-area input may give [] or a thin pocket around the trace, but never throws
    expect(() => computePocketUncached([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }], [], P())).not.toThrow();
  });

  it('outputs stay valid across a parameter sweep (simple, no micro edges, winding)', () => {
    for (const t of [wrench, pliers]) {
      for (const gapFillMm of [0, 3, 10]) {
        for (const cornerRadiusMm of [0, 1, 3]) {
          for (const keepHoles of [false, true]) {
            const mp = computePocketUncached(t.outline, t.holes, P({ gapFillMm, cornerRadiusMm, keepHoles, smoothingMm: 2 }));
            expect(mp.length).toBeGreaterThan(0);
            expectValid(mp);
            expect(vertexCount(mp)).toBeLessThan(1500);
          }
        }
      }
    }
  });
});

/** Vertices turning by more than `maxTurnDeg` whose two adjacent edges are both longer than `minEdge`. */
function sharpTurns(mp: MultiPoly, maxTurnDeg = 150, minEdge = 0.2): Vec2[] {
  const out: Vec2[] = [];
  const lim = Math.cos((maxTurnDeg * Math.PI) / 180);
  for (const p of mp)
    for (const r of [p.outer, ...p.holes]) {
      const n = r.length;
      for (let i = 0; i < n; i++) {
        const a = r[(i + n - 1) % n]!;
        const b = r[i]!;
        const c = r[(i + 1) % n]!;
        const l1 = Math.hypot(b.x - a.x, b.y - a.y);
        const l2 = Math.hypot(c.x - b.x, c.y - b.y);
        const cos = ((b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y)) / (l1 * l2);
        if (l1 > minEdge && l2 > minEdge && cos < lim) out.push(b);
      }
    }
  return out;
}

/**
 * Features (outward spikes / inward notches) narrower than ~2 * 0.09 mm: what an opening /
 * closing with radius 0.09 removes / adds, counting only pieces with a real core (they survive a
 * 5 um erosion) longer than 0.2 mm, so numerical slivers along chorded curves are ignored.
 */
function thinFeatures(mp: MultiPoly): string[] {
  const e = 0.09;
  const out: string[] = [];
  const spikes = differencePolys(mp, offsetPolys(offsetPolys(mp, -e), e));
  const notches = differencePolys(offsetPolys(offsetPolys(mp, e), -e), mp);
  for (const [kind, d] of [['spike', spikes], ['notch', notches]] as const) {
    for (const p of d) {
      const core = offsetPolys([p], -0.005);
      const xs = core.flatMap((q) => q.outer.map((v) => v.x));
      const ys = core.flatMap((q) => q.outer.map((v) => v.y));
      if (core.length && Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) > 0.2) {
        out.push(`${kind} at ${centroid(p.outer).x.toFixed(2)},${centroid(p.outer).y.toFixed(2)}`);
      }
    }
  }
  return out;
}

describe('computePocket: printable boundary (no slivers) across the full sweep', () => {
  it('reproduces the clearance-3 wrench case: no 1.4 mm sliver spike', () => {
    const mp = computePocketUncached(wrench.outline, [], P({ clearanceMm: 3 }));
    expect(sharpTurns(mp)).toEqual([]);
    expect(thinFeatures(mp)).toEqual([]);
  });

  it('no turn sharper than 150 deg between edges > 0.2 mm and no feature narrower than ~0.2 mm', () => {
    const screwdriver: Ring = [{ x: -80, y: -2 }, { x: 70, y: -2 }, { x: 80, y: -0.4 }, { x: 80, y: 0.4 }, { x: 70, y: 2 }, { x: -80, y: 2 }];
    const scriber: Ring = [{ x: -60, y: -3 }, { x: 40, y: -3 }, { x: 51.2, y: 0 }, { x: 40, y: 3 }, { x: -60, y: 3 }];
    const shapes: [string, Ring][] = [
      ['wrench', wrench.outline],
      ['pliers', pliers.outline],
      ['wrench (clean)', wrenchShape(1, false).outline],
      ['pliers (clean)', pliersShape(2, false).outline],
      ['screwdriver', screwdriver],
      ['scriber', scriber],
    ];
    const failures: string[] = [];
    for (const [name, ring] of shapes)
      for (const clearanceMm of [0, 0.3, 0.6, 1, 2, 3, 5])
        for (const smoothingMm of [0, 0.5, 1, 3, 8])
          for (const gapFillMm of [0, 3, 8]) {
            const mp = computePocketUncached(ring, [], P({ clearanceMm, smoothingMm, gapFillMm }));
            const bad = [...sharpTurns(mp).map((v) => `turn at ${v.x.toFixed(2)},${v.y.toFixed(2)}`), ...thinFeatures(mp)];
            // allowed exception (not needed by any case today): the raw tool's own sharp convex
            // corner reproduced at smoothing 0
            if (bad.length) failures.push(`${name} c=${clearanceMm} s=${smoothingMm} g=${gapFillMm}: ${bad.slice(0, 3).join('; ')}`);
          }
    expect(failures).toEqual([]);
  });
});
