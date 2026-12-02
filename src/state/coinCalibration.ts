/**
 * Which coin ellipse a photo's calibration is built from, and whether its oval shape may be
 * tilt-rectified.
 */
import type { CoinCandidate, EllipsePx } from '@/core/types';
import type { TiltMode } from '@/vision/calibration';
import { UNCERTAIN_COIN_SCORE } from '@/vision/coin';

/**
 * The user's ring (`coinOverride`) wins over the automatic coin. A low-confidence automatic coin
 * is often oval because the fit is poor, not because the camera was tilted: take only an
 * isotropic scale from it ('never'). The user's own ring and a confident coin keep 'auto'.
 */
export function coinCalibrationSource(
  coinOverride: EllipsePx | null | undefined,
  autoCoin: CoinCandidate | null | undefined,
): { ellipse: EllipsePx; tilt: TiltMode } | null {
  if (coinOverride) return { ellipse: coinOverride, tilt: 'auto' };
  if (!autoCoin) return null;
  return { ellipse: autoCoin.ellipse, tilt: autoCoin.score < UNCERTAIN_COIN_SCORE ? 'never' : 'auto' };
}
