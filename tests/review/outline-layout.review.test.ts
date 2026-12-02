/**
 * Regression tests for src/outline + src/layout. The "Before the fix" notes record what older
 * versions did.
 */
import { describe, expect, it } from 'vitest';
import { centroid, circleRing, distancePointToRing, ensureCCW, pointInPoly } from '@/core/geometry2d';
import { DEFAULT_OUTLINE_PARAMS, defaultBinSpec, defaultOutlineParams } from '@/core/defaults';
import type { BinSpec, FingerCutout, MultiPoly, OutlineParams, Placement, Ring, ToolItem, Vec2 } from '@/core/types';
import { computePocket, computePocketUncached, suggestFingerCutouts } from '@/outline';
import { barShape, centreOn, jitter, pliersShape, wrenchShape, type TestTool } from '@/outline/testShapes';
import { autoArrange, checkLayout, fitBinToTools, toolFootprint } from '@/layout';

const P = (o: Partial<OutlineParams> = {}): OutlineParams => ({ ...DEFAULT_OUTLINE_PARAMS, ...o });

function inMulti(p: Vec2, mp: MultiPoly): boolean {
  return mp.some((q) => pointInPoly(p, q));
}
function distToBoundary(p: Vec2, mp: MultiPoly): number {
  let d = Infinity;
  for (const q of mp) {
    d = Math.min(d, distancePointToRing(p, q.outer));
    for (const h of q.holes) d = Math.min(d, distancePointToRing(p, h));
  }
  return d;
}
/** Smallest signed distance by which `mp` contains the vertices of `ring` (negative = outside). */
function containment(ring: Ring, mp: MultiPoly): number {
  let m = Infinity;
  for (const p of ring) {
    const d = distToBoundary(p, mp);
    m = Math.min(m, inMulti(p, mp) ? d : -d);
  }
  return m;
}

describe('review: computePocket clearance / fit', () => {
  it('default params keep most of the requested clearance at tips and corners of a NOISE-FREE tool', () => {
    // clearance 0.6, smoothing 1. Before the fix: 0.157 mm at the wrench jaw corners / plier handle ends
    // (Gaussian shrinkage eats the clearance, guaranteeFit only restores FIT_MARGIN_MM = 0.15).
    for (const t of [wrenchShape(1, false), pliersShape(2, false)]) {
      expect(containment(t.outline, computePocketUncached(t.outline, [], P()))).toBeGreaterThan(0.45);
    }
  });

  it('a large clearance is not silently reduced to 0.15 mm by large smoothing', () => {
    // clearance 2 mm, smoothing 3 mm, clean screwdriver-like bar with a 0.8 mm tip.
    // Before the fix: min clearance ~0.15-0.25 mm at the tip.
    const sd: Ring = [{ x: -80, y: -2 }, { x: 70, y: -2 }, { x: 80, y: -0.4 }, { x: 80, y: 0.4 }, { x: 70, y: 2 }, { x: -80, y: 2 }];
    expect(containment(sd, computePocketUncached(sd, [], P({ clearanceMm: 2, smoothingMm: 3 })))).toBeGreaterThan(1);
    // a 3 mm pin with clearance 1 mm and smoothing 3 mm: actual 0.15 mm
    const pin = circleRing(0, 0, 1.5, 0.01);
    expect(containment(pin, computePocketUncached(pin, [], P({ clearanceMm: 1, smoothingMm: 3 })))).toBeGreaterThan(0.5);
  });

  it('guaranteeFit: a one-pixel-wide (zero-area) tip in the trace is still inside the pocket', () => {
    // CHAIN_APPROX_NONE traces a 1 px wide tip as an out-and-back spike. Clipper's union drops
    // zero-area spikes, so the guarantee silently loses the 6 mm tip.
    const needle: Ring = [
      { x: -50, y: -1.5 }, { x: 40, y: -1.5 }, { x: 40, y: 0 }, { x: 46, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 1.5 }, { x: -50, y: 1.5 },
    ];
    for (const smoothingMm of [0, 1]) {
      const mp = computePocketUncached(needle, [], P({ smoothingMm }));
      expect(inMulti({ x: 46, y: 0 }, mp)).toBe(true);
    }
  });

  it('guaranteeFit with clearance 0 contains the raw outline (margin >= 0)', () => {
    // Before the fix: -0.001 .. -0.003 mm (slack 0.025 is smaller than arc tol x2 + RDP tol).
    const t = wrenchShape();
    expect(containment(t.outline, computePocketUncached(t.outline, [], P({ clearanceMm: 0 })))).toBeGreaterThanOrEqual(0);
  });

  it('no micro-edges (< 5 um) in the output (STEP spline fit input)', () => {
    // jagged ~4900-point trace with smoothing off -> > 1500 vertices -> the miter-grow loop
    // produces 1 um edges.
    const big = ensureCCW(jitter(circleRing(0, 0, 80, 0.001), 9, 0.3, 0.1, 0.1));
    const mp = computePocketUncached(big, [], P({ smoothingMm: 0 }));
    let minEdge = Infinity;
    for (const p of mp)
      for (const r of [p.outer, ...p.holes])
        for (let i = 0; i < r.length; i++) {
          const a = r[i]!;
          const b = r[(i + 1) % r.length]!;
          minEdge = Math.min(minEdge, Math.hypot(a.x - b.x, a.y - b.y));
        }
    expect(minEdge).toBeGreaterThan(0.005);
  });
});

// ------------------------------------------------------------------------------------------

const loc = (t: TestTool): TestTool => centreOn(t, centroid(t.outline));
const BAR = loc(barShape(60, 12, 3));
const WRENCH = loc(wrenchShape(1));

function mk(id: string, sh: TestTool, placement: Placement | null, fingers: FingerCutout[] | 'auto' = 'auto'): ToolItem {
  const outlineParams = defaultOutlineParams();
  const pocket = computePocket(sh.outline, sh.holes, outlineParams);
  return {
    id,
    name: id,
    photoId: 'p',
    blobId: id,
    outline: sh.outline,
    holes: sh.holes,
    pxToLocal: [1, 0, 0, -1, 0, 0],
    outlineParams,
    pocketDepthMm: 10,
    fingerCutouts: fingers === 'auto' ? suggestFingerCutouts(sh.outline, pocket) : fingers,
    placement,
  };
}
const bin = (o: Partial<BinSpec> = {}): BinSpec => ({ ...defaultBinSpec(), ...o });

describe('review: layout', () => {
  it('thin-wall: no false positive when the "wall" lies inside the other tool\'s own finger slot', () => {
    // Two stacked bars, each with its auto slot (21 mm wide, 10.5 mm overhang). Pocket gap 11 mm:
    // b's slot ends 0.5 mm short of a's pocket, but that strip is inside a's own slot, so there is
    // no plastic there at all. Before the fix: "Only 0.6 mm of wall between a and b".
    const a = mk('a', BAR, { x: 105, y: 40, rotationDeg: 0, flipped: false });
    const pa = toolFootprint({ ...a, fingerCutouts: [] })[0]!.outer;
    const h = Math.max(...pa.map((p) => p.y)) - Math.min(...pa.map((p) => p.y));
    const b = mk('b', BAR, { x: 105, y: 40 + h + 11, rotationDeg: 0, flipped: false });
    expect(checkLayout([a, b], bin({ unitsX: 5, unitsY: 4 }))).toEqual([]);
  });

  it('wallMm = NaN (cleared number input) does not produce NaN grids or crash', () => {
    const a = mk('a', BAR, { x: 63, y: 42, rotationDeg: 0, flipped: false });
    const fit = fitBinToTools([a], bin({ wallMm: NaN }));
    expect(Number.isFinite(fit.unitsX) && Number.isFinite(fit.unitsY)).toBe(true); // before the fix: NaN, NaN
    expect(() => autoArrange([a], bin({ wallMm: NaN }))).not.toThrow(); // before the fix: TypeError (reading 'ux')
  });

  it('autoArrange uses a tall bin: a 190 mm wrench fits a 2 x 5 bin when turned 90 degrees', () => {
    // Every tool is forced long-side-along-x, so the result sticks out of the 84 mm wide bin
    // (and fitBinToTools then proposes 5 x 1) although rotating it fits.
    const w = mk('w', WRENCH, null);
    const B = bin({ unitsX: 2, unitsY: 5 });
    expect(checkLayout([{ ...w, placement: { x: 42, y: 105, rotationDeg: 90, flipped: false } }], B)).toEqual([]); // it does fit
    const res = autoArrange([w], B);
    expect(checkLayout([{ ...w, placement: res.w! }], B)).toEqual([]); // before the fix: ['outside-bin']
  });
});
