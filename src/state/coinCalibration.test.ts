/** Tilt rule for the coin a photo's calibration is built from (pure / node-only). */
import { describe, expect, it } from 'vitest';
import type { CoinCandidate, EllipsePx, PhotoAnalysis } from '@/core/types';
import { computeCalibration } from '@/vision/calibration';
import { UNCERTAIN_COIN_SCORE } from '@/vision/coin';
import { calibrationFor } from './actions';
import { coinCalibrationSource } from './coinCalibration';

const SIZE = { width: 2000, height: 1500 };
// Clearly oval (15 % flattening), centred in the frame: 'auto' rectifies it fully.
const OVAL: EllipsePx = { cx: 1000, cy: 750, rx: 200, ry: 170, angleRad: 0.4 };
const DIAMETER = 24.25;

function photoWith(coin: CoinCandidate | null, coinOverride: EllipsePx | null = null) {
  const analysis: PhotoAnalysis = { size: SIZE, blobs: [], coin, coinCandidates: coin ? [coin] : [], warnings: [], elapsedMs: 0 };
  return { coinOverride, analysis, coinDiameterMm: DIAMETER, size: SIZE };
}

describe('coin calibration tilt rule', () => {
  it('rectifies a confident automatic coin (auto)', () => {
    const coin = { ellipse: OVAL, score: 0.9 };
    expect(coinCalibrationSource(null, coin)).toEqual({ ellipse: OVAL, tilt: 'auto' });
    const cal = calibrationFor(photoWith(coin))!;
    expect(cal.pxToMm).toEqual(computeCalibration(OVAL, DIAMETER, { tilt: 'auto', imageSize: SIZE }).pxToMm);
    // Really rectified: not an isotropic scale.
    expect(Math.abs(cal.pxToMm[1])).toBeGreaterThan(1e-6);
  });

  it('takes only an isotropic scale from a low-confidence automatic coin', () => {
    const coin = { ellipse: OVAL, score: UNCERTAIN_COIN_SCORE - 0.1 };
    expect(coinCalibrationSource(null, coin)?.tilt).toBe('never');
    const cal = calibrationFor(photoWith(coin))!;
    const s = DIAMETER / 2 / ((OVAL.rx + OVAL.ry) / 2);
    const [a, b, c, d, tx, ty] = cal.pxToMm;
    expect(a).toBeCloseTo(s, 12);
    expect(d).toBeCloseTo(-s, 12); // y flip
    expect(b).toBeCloseTo(0, 12);
    expect(c).toBeCloseTo(0, 12);
    expect(tx).toBeCloseTo(-s * OVAL.cx, 9);
    expect(ty).toBeCloseTo(s * OVAL.cy, 9);
  });

  it("keeps 'auto' for the user's ring whatever the automatic coin's score", () => {
    const coin = { ellipse: { ...OVAL, cx: 500 }, score: 0.1 };
    expect(coinCalibrationSource(OVAL, coin)).toEqual({ ellipse: OVAL, tilt: 'auto' });
    expect(coinCalibrationSource(OVAL, null)).toEqual({ ellipse: OVAL, tilt: 'auto' });
    const cal = calibrationFor(photoWith(coin, OVAL))!;
    expect(cal.pxToMm).toEqual(computeCalibration(OVAL, DIAMETER, { tilt: 'auto', imageSize: SIZE }).pxToMm);
  });

  it('has no source without a coin', () => {
    expect(coinCalibrationSource(null, null)).toBeNull();
    expect(calibrationFor(photoWith(null))).toBeNull();
  });
});
