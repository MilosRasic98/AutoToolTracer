import { describe, expect, it } from 'vitest';
import { affineDeterminant, applyAffine, centroid, signedArea, transformRing } from '@/core/geometry2d';
import type { DetectedBlob, EllipsePx, Ring } from '@/core/types';
import {
  blobToOutline,
  coinOffAxisTan,
  computeCalibration,
  estimateCameraDistanceMm,
  estimateCameraTiltDeg,
  TILT_AUTO_FULL,
  TILT_AUTO_START,
  tiltAutoThresholds,
  tiltRectificationWeight,
} from './calibration';
import { ellipseToRing } from './ellipse';

const COIN = 26;

function ellipseWithTilt(tiltDeg: number, angleRad = 0.3, rx = 115): EllipsePx {
  return { cx: 1180, cy: 1430, rx, ry: rx * Math.cos((tiltDeg * Math.PI) / 180), angleRad };
}

function blobFrom(outer: Ring, holes: Ring[] = []): DetectedBlob {
  return {
    id: 'b1',
    outerPx: outer,
    holesPx: holes,
    areaPx: Math.abs(signedArea(outer)),
    bboxPx: { x: 0, y: 0, w: 0, h: 0 },
    centroidPx: centroid(outer),
    touchesBorder: false,
    kind: 'tool',
  };
}

describe('computeCalibration', () => {
  it('maps a circular coin to an isotropic scale with a y flip and the coin centre as origin', () => {
    const e: EllipsePx = { cx: 200, cy: 300, rx: 100, ry: 100, angleRad: 1.1 };
    const cal = computeCalibration(e, COIN);
    expect(cal.mmPerPx).toBeCloseTo(0.13, 12);
    expect(cal.tiltDeg).toBeCloseTo(0, 6);
    expect(cal.coinDiameterMm).toBe(COIN);
    expect(affineDeterminant(cal.pxToMm)).toBeLessThan(0);
    const o = applyAffine(cal.pxToMm, { x: 200, y: 300 });
    expect(o.x).toBeCloseTo(0, 12);
    expect(o.y).toBeCloseTo(0, 12);
    // 100 px to the right -> +13 mm in x; 100 px DOWN in the photo -> -13 mm in y (y is up)
    const right = applyAffine(cal.pxToMm, { x: 300, y: 300 });
    expect(right.x).toBeCloseTo(13, 12);
    expect(right.y).toBeCloseTo(0, 12);
    const down = applyAffine(cal.pxToMm, { x: 200, y: 400 });
    expect(down.x).toBeCloseTo(0, 12);
    expect(down.y).toBeCloseTo(-13, 12);
  });

  it("'always' maps the ellipse exactly onto a circle of the coin's diameter", () => {
    for (const tilt of [3, 10, 25, 40]) {
      const e = ellipseWithTilt(tilt, -0.9);
      const cal = computeCalibration(e, COIN, { tilt: 'always' });
      expect(cal.tiltDeg).toBeCloseTo(tilt, 9);
      expect(cal.mmPerPx).toBeCloseTo(COIN / (2 * e.rx), 12);
      for (const p of ellipseToRing(e, 24)) {
        const m = applyAffine(cal.pxToMm, p);
        expect(Math.hypot(m.x, m.y)).toBeCloseTo(COIN / 2, 9);
      }
    }
  });

  it("'never' uses the mean radius and no stretch", () => {
    const e = ellipseWithTilt(20, 0.7);
    const cal = computeCalibration(e, COIN, { tilt: 'never' });
    const s = COIN / (e.rx + e.ry);
    expect(cal.mmPerPx).toBeCloseTo(s, 12);
    const [a, b, c, d] = cal.pxToMm;
    expect(a).toBeCloseTo(s, 12);
    expect(d).toBeCloseTo(-s, 12);
    expect(b).toBeCloseTo(0, 12);
    expect(c).toBeCloseTo(0, 12);
    expect(cal.tiltDeg).toBeCloseTo(20, 9); // the raw measurement is still reported
  });

  it("'auto' for a coin in the photo centre: ignores noise-level flattening, rectifies real tilt, blends in between", () => {
    // a coin in the middle of a 3000 x 4000 photo: perspective cannot flatten it, only tilt can
    const size = { width: 3000, height: 4000 };
    const centred = (tilt: number): EllipsePx => ({ ...ellipseWithTilt(tilt), cx: 1500, cy: 2000 });
    const ctx = { imageSize: size };
    expect(tiltAutoThresholds(centred(0), ctx).start).toBeCloseTo(0.008, 12);
    expect(tiltAutoThresholds(centred(0), ctx).full).toBeCloseTo(0.025, 12);
    // 5 degrees of tilt changes the axis ratio by only 0.4 %: treated as a circle
    expect(tiltRectificationWeight(centred(5), 'auto', ctx)).toBe(0);
    expect(tiltRectificationWeight(centred(7), 'auto', ctx)).toBe(0);
    expect(tiltRectificationWeight(centred(13), 'auto', ctx)).toBe(1);
    expect(tiltRectificationWeight(centred(30), 'auto', ctx)).toBe(1);
    expect(tiltRectificationWeight(centred(5), 'always', ctx)).toBe(1);
    expect(tiltRectificationWeight(centred(30), 'never', ctx)).toBe(0);
    // monotone and continuous across the blend zone
    let prevW = -1;
    let prevScale = computeCalibration(centred(6), COIN, ctx).mmPerPx;
    for (let t = 6; t <= 14; t += 0.05) {
      const e = centred(t);
      const w = tiltRectificationWeight(e, 'auto', ctx);
      expect(w).toBeGreaterThanOrEqual(prevW);
      prevW = w;
      const scale = computeCalibration(e, COIN, ctx).mmPerPx;
      expect(Math.abs(scale / prevScale - 1)).toBeLessThan(2e-4);
      prevScale = scale;
    }
    // below the threshold: isotropic, mean radius
    const flat = centred(5);
    expect(computeCalibration(flat, COIN, ctx).mmPerPx).toBeCloseTo(COIN / (flat.rx + flat.ry), 12);
    // the residual error of treating a 7 degree tilt as none is under 0.4 % either way
    const e7 = centred(7);
    const iso = COIN / (e7.rx + e7.ry);
    expect(Math.abs(iso / (COIN / (2 * e7.rx)) - 1)).toBeLessThan(0.004);
    expect(Math.abs(iso / (COIN / (2 * e7.ry)) - 1)).toBeLessThan(0.004);
  });

  it("'auto' is cautious about an off-centre coin: perspective flattens it at the slightest tilt", () => {
    const size = { width: 1500, height: 2000 };
    // the bundled sample: coin at (1181, 1431), 1.5 % flatter one way ("10 degrees" by acos)
    const sample: EllipsePx = { cx: 1181.8, cy: 1431.8, rx: 114.7, ry: 113.0, angleRad: 0.36 };
    const ctx = { imageSize: size };
    expect(coinOffAxisTan(sample, ctx)).toBeCloseTo(Math.hypot(431.8, 431.8) / ((26 / 43.27) * 2500), 9);
    const { start, full } = tiltAutoThresholds(sample, ctx);
    expect(start).toBeGreaterThan(0.03);
    expect(full).toBeGreaterThan(2 * start);
    // not rectified, with or without knowing the photo size ...
    expect(tiltRectificationWeight(sample, 'auto', ctx)).toBe(0);
    expect(tiltRectificationWeight(sample)).toBe(0);
    const cal = computeCalibration(sample, COIN, ctx);
    expect(cal.mmPerPx).toBeCloseTo(COIN / (sample.rx + sample.ry), 12);
    // ... although the raw figure says 9.9 degrees; the position-aware estimate is about 2
    expect(cal.tiltDeg).toBeGreaterThan(9);
    expect(estimateCameraTiltDeg(sample, size)).toBeGreaterThan(1.5);
    expect(estimateCameraTiltDeg(sample, size)).toBeLessThan(2.6);
    // the same flattening in the photo centre WOULD mean 10 degrees, and would be rectified
    const centred = { ...sample, cx: 750, cy: 1000 };
    expect(estimateCameraTiltDeg(centred, size)).toBeCloseTo(cal.tiltDeg, 1);
    expect(tiltRectificationWeight(centred, 'auto', ctx)).toBeGreaterThan(0.2);
    // a long lens sees the coin nearly on-axis wherever it is in the frame
    const tele = tiltRectificationWeight(sample, 'auto', { imageSize: size, focalLength35mm: 300 });
    expect(tele).toBeGreaterThan(0.05);
    expect(tele).toBeLessThanOrEqual(tiltRectificationWeight(centred, 'auto', ctx));
    // without the photo size a moderately off-centre coin is assumed
    expect(tiltAutoThresholds(sample).start).toBeCloseTo(0.008 + 0.07 * 0.35, 12);
    // ... and those are the exported constants (what a plain computeCalibration(ellipse, d) uses)
    expect(tiltAutoThresholds(sample)).toEqual({ start: TILT_AUTO_START, full: TILT_AUTO_FULL });
    expect(TILT_AUTO_START).toBeLessThan(TILT_AUTO_FULL);
    // a strongly oval coin is rectified in any case
    expect(tiltRectificationWeight(ellipseWithTilt(25))).toBe(1);
    expect(tiltRectificationWeight({ ...ellipseWithTilt(30), cx: 1400, cy: 1900 }, 'auto', ctx)).toBe(1);
  });

  it('estimateCameraTiltDeg inverts the pinhole relation e = t tan(theta) + t^2 / 2', () => {
    const size = { width: 4000, height: 3000 };
    const fpx = (26 / 43.27) * 5000;
    for (const [tiltDeg, offPx] of [[2, 1200], [5, 800], [10, 0], [3, 2000]] as const) {
      const t = (tiltDeg * Math.PI) / 180;
      const tan = offPx / fpx;
      const flattening = t * tan + (t * t) / 2;
      const e: EllipsePx = { cx: 2000 + offPx, cy: 1500, rx: 200, ry: 200 * (1 - flattening), angleRad: 0 };
      expect(estimateCameraTiltDeg(e, size)).toBeCloseTo(tiltDeg, 6);
    }
    expect(estimateCameraTiltDeg({ cx: 1, cy: 1, rx: 50, ry: 50, angleRad: 0 }, size)).toBe(0);
  });

  it('accepts un-normalised ellipses (rx < ry)', () => {
    const a = computeCalibration({ cx: 0, cy: 0, rx: 90, ry: 100, angleRad: 0.2 }, COIN, { tilt: 'always' });
    const b = computeCalibration({ cx: 0, cy: 0, rx: 100, ry: 90, angleRad: 0.2 + Math.PI / 2 }, COIN, { tilt: 'always' });
    for (let i = 0; i < 6; i++) expect(a.pxToMm[i]).toBeCloseTo(b.pxToMm[i]!, 12);
    expect(a.ellipse.rx).toBe(100);
  });

  it('corrects for the coin thickness only when the camera distance is known', () => {
    const e = ellipseWithTilt(0);
    const plain = computeCalibration(e, COIN);
    expect(computeCalibration(e, COIN, { coinThicknessMm: 1.9 }).mmPerPx).toBe(plain.mmPerPx);
    const corrected = computeCalibration(e, COIN, { coinThicknessMm: 1.9, cameraDistanceMm: 300 });
    expect(corrected.mmPerPx / plain.mmPerPx).toBeCloseTo(300 / 298.1, 12);
  });

  it('rejects nonsense', () => {
    expect(() => computeCalibration({ cx: 0, cy: 0, rx: 0, ry: 0, angleRad: 0 }, COIN)).toThrow();
    expect(() => computeCalibration(ellipseWithTilt(0), 0)).toThrow();
  });
});

describe('blobToOutline', () => {
  // an L-shaped blob (asymmetric, so a mirrored result would be detected) with a square hole
  const outer: Ring = [
    { x: 100, y: 100 },
    { x: 400, y: 100 },
    { x: 400, y: 200 },
    { x: 200, y: 200 },
    { x: 200, y: 500 },
    { x: 100, y: 500 },
  ];
  const hole: Ring = [
    { x: 120, y: 120 },
    { x: 120, y: 160 },
    { x: 160, y: 160 },
    { x: 160, y: 120 },
  ];
  const cal = computeCalibration({ cx: 600, cy: 600, rx: 100, ry: 100, angleRad: 0 }, 20); // 0.1 mm / px

  it('returns a CCW outline centred on its area centroid, CW holes, for either px winding', () => {
    for (const o of [outer, outer.slice().reverse()]) {
      for (const hl of [hole, hole.slice().reverse()]) {
        const { outline, holes, pxToLocal } = blobToOutline(blobFrom(o, [hl]), cal);
        expect(signedArea(outline)).toBeCloseTo(30 * 10 + 10 * 30, 6); // the two bars of the L, in mm^2
        expect(signedArea(outline)).toBeGreaterThan(0);
        const c = centroid(outline);
        expect(c.x).toBeCloseTo(0, 9);
        expect(c.y).toBeCloseTo(0, 9);
        expect(holes.length).toBe(1);
        expect(signedArea(holes[0]!)).toBeCloseTo(-16, 9);
        expect(affineDeterminant(pxToLocal)).toBeLessThan(0);
        // pxToLocal reproduces the outline
        const again = transformRing(pxToLocal, o);
        expect(Math.abs(signedArea(again))).toBeCloseTo(signedArea(outline), 9);
      }
    }
  });

  it('keeps the photo orientation: what is up in the photo is up (+y) in mm, right stays right', () => {
    const { pxToLocal } = blobToOutline(blobFrom(outer), cal);
    // the long vertical bar of the L hangs DOWN in the photo (y 200..500) -> negative y in mm
    const bottom = applyAffine(pxToLocal, { x: 150, y: 500 });
    const top = applyAffine(pxToLocal, { x: 150, y: 100 });
    expect(top.y).toBeGreaterThan(bottom.y);
    expect(top.y - bottom.y).toBeCloseTo(40, 9);
    // the horizontal bar points to the RIGHT in the photo -> larger x in mm
    const right = applyAffine(pxToLocal, { x: 400, y: 150 });
    const left = applyAffine(pxToLocal, { x: 100, y: 150 });
    expect(right.x - left.x).toBeCloseTo(30, 9);
  });

  it('drops degenerate holes', () => {
    const { holes } = blobToOutline(blobFrom(outer, [[{ x: 1, y: 1 }, { x: 2, y: 2 }], [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }]]), cal);
    expect(holes.length).toBe(0);
  });
});

describe('estimateCameraDistanceMm', () => {
  it('follows the pinhole model with the 35 mm-equivalent focal length', () => {
    // 4000 x 3000 photo (diagonal 5000 px), 26 mm equivalent: focal length = 26 / 43.27 * 5000 px
    const cal = computeCalibration({ cx: 2000, cy: 1500, rx: 200, ry: 200, angleRad: 0 }, COIN); // 0.065 mm / px
    const d = estimateCameraDistanceMm(cal, { width: 4000, height: 3000 }, 26);
    expect(d).toBeCloseTo((26 / 43.27) * 5000 * 0.065, 9);
    expect(d).toBeGreaterThan(190);
    expect(d).toBeLessThan(200);
    // orientation of the photo does not matter, longer lenses mean a larger distance
    expect(estimateCameraDistanceMm(cal, { width: 3000, height: 4000 }, 26)).toBeCloseTo(d, 9);
    expect(estimateCameraDistanceMm(cal, { width: 4000, height: 3000 }, 52)).toBeCloseTo(2 * d, 9);
    expect(estimateCameraDistanceMm(cal, { width: 4000, height: 3000 }, 0)).toBeNaN();
  });
});
