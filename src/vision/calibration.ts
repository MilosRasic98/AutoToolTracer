/**
 * Pure calibration maths: coin ellipse -> px->mm affine (with tilt rectification), blob -> tool
 * outline in mm, and pinhole estimates of camera distance and tilt. No OpenCV, synchronous, no
 * side effects.
 *
 * WHAT ONE COIN CAN AND CANNOT TELL ABOUT TILT
 * Far-away camera (or a coin in the middle of the frame): a table tilted by t images a circle as
 * an ellipse whose major axis keeps the true scale and whose minor axis is foreshortened by
 * cos t. Stretching the photo along the minor axis by rx / ry undoes that everywhere. This is the
 * affine "tilt rectification" implemented here.
 *
 * Close-range phone photo with the coin off to the side (the normal case): perspective dominates.
 * To first order the coin's flattening is e = 1 - ry/rx = t * tan(theta) + t^2 / 2, where theta is
 * the angle between the optical axis and the direction of the coin. With the coin a third of the
 * way to the corner (tan theta = 0.3 .. 0.45) a camera tilt of just 2 - 3 degrees already gives
 * 1 - 2.4 % of flattening, which acos(ry/rx) would read as "8 - 13 degrees". Worse, that
 * flattening is LOCAL: it grows with the distance from the photo centre and changes direction
 * across the frame, so stretching the whole photo by the coin's rx / ry would inject an error of
 * up to e at the photo centre and 2 e on the far side, in exchange for being right next to the
 * coin. On top of that the measured ratio carries 0.3 - 0.5 % of fit noise, and up to 1 - 2 px of
 * bias when the visible side wall of a thick coin is picked up on the side facing the centre.
 *
 * So 'auto' only rectifies flattening that an ordinary hand-held "straight down" photo cannot
 * produce. With e = 1 - ry/rx:
 *   start = TILT_NOISE (0.008) + TILT_HAND (0.07 rad = 4 deg) * tan(theta)
 *   full  = 2 * start + 0.009
 *   - e <= start: the coin is treated as a circle; isotropic scale from the MEAN radius, which
 *     halves the worst-case error whichever axis was the "right" one.
 *   - e >= full: full rectification (the ellipse maps exactly onto a circle of the coin's size).
 *   - in between: smoothstep blend, so the result is continuous in the measurement.
 * tan(theta) comes from the coin's position when the caller passes `opts.imageSize` (and, if
 * known, `opts.focalLength35mm`; a phone's 26 mm main camera is assumed otherwise). Without the
 * image size a coin moderately off-centre is assumed (tan theta = 0.35):
 *     coin in the photo centre : start 0.008 (7 deg equivalent), full 0.025 (13 deg)
 *     position unknown         : start 0.033 (15 deg equivalent), full 0.074 (22 deg)
 *     coin near a corner (0.5) : start 0.043, full 0.095
 * `opts.tilt = 'always'` forces full rectification (exact for a distant camera, and always exact
 * right at the coin), 'never' forces the isotropic mean-radius scale.
 *
 * RESIDUAL ERROR: a single coin fixes the scale at the coin. A camera tilted by t changes the
 * scale across the table by about t * (distance from the coin) / (camera distance), in a
 * direction the coin does not reveal: 1.7 % at 3 degrees, 100 mm from the coin, camera 300 mm up.
 * Shooting from straight above, from further away, and with the coin close to the tools are the
 * remedies; recovering the full table plane needs the focal length (EXIF) or a second reference.
 */
import { centroid, composeAffine, ensureCCW, ensureCW, signedArea, transformRing, translation } from '@/core/geometry2d';
import type { Affine, Calibration, DetectedBlob, EllipsePx, ImageSize, Ring } from '@/core/types';
import { normalizeEllipse } from './ellipse';

export type TiltMode = 'auto' | 'always' | 'never';

export interface TiltContext {
  /** Photo size in px. Lets 'auto' take the coin's position in the frame into account. */
  imageSize?: ImageSize;
  /** 35 mm-equivalent focal length of the lens (EXIF). Default 26: a phone's main camera. */
  focalLength35mm?: number;
}

export interface CalibrationOptions extends TiltContext {
  /** How to treat the ellipse's axis ratio. Default 'auto' (see the file header). */
  tilt?: TiltMode;
  /**
   * Optional parallax correction for the coin's own thickness. The detected ellipse is the rim of
   * the coin's TOP face, which is `coinThicknessMm` closer to the camera than the table and thus
   * imaged larger by cameraDistance / (cameraDistance - thickness): 0.6 % for a 1.9 mm coin seen
   * from 300 mm. When BOTH values are given the scale is corrected to the table plane (objects
   * come out that much larger). `cameraDistanceMm` is the distance to the table, e.g. from
   * `estimateCameraDistanceMm`.
   */
  coinThicknessMm?: number;
  cameraDistanceMm?: number;
}

/** Flattening (1 - ry/rx) that fit noise and rim / wall bias alone can produce. */
export const TILT_NOISE = 0.008;
/** Camera tilt (radians; 4 degrees) regarded as an ordinary hand-held "straight down" photo. */
export const TILT_HAND = 0.07;
/** tan(off-axis angle of the coin) assumed when the photo size is not given. */
export const DEFAULT_OFF_AXIS_TAN = 0.35;
/** Focal length (35 mm equivalent) assumed when not given: a phone's main camera. */
export const DEFAULT_FOCAL_LENGTH_35MM = 26;
/**
 * The 'auto' thresholds that apply when `computeCalibration` is called WITHOUT `opts.imageSize`
 * (coin position unknown): flattening up to TILT_AUTO_START (0.0325) is not rectified at all, from
 * TILT_AUTO_FULL (0.074) on it is rectified in full. With the photo size given the thresholds
 * depend on where the coin is; ask `tiltAutoThresholds` / `tiltRectificationWeight` then.
 */
export const TILT_AUTO_START = TILT_NOISE + TILT_HAND * DEFAULT_OFF_AXIS_TAN;
export const TILT_AUTO_FULL = 2 * TILT_AUTO_START + 0.009;
/** Diagonal of a full-frame (35 mm) sensor in mm; reference for 35 mm-equivalent focal lengths. */
export const FULL_FRAME_DIAGONAL_MM = 43.27;

/** Focal length in px of a lens with the given 35 mm-equivalent focal length. */
function focalLengthPx(size: ImageSize, focalLength35mm: number): number {
  return (focalLength35mm / FULL_FRAME_DIAGONAL_MM) * Math.hypot(size.width, size.height);
}

/**
 * tan of the angle between the optical axis (assumed to hit the photo centre) and the direction
 * of the coin. `DEFAULT_OFF_AXIS_TAN` when the photo size is unknown.
 */
export function coinOffAxisTan(ellipse: EllipsePx, ctx: TiltContext = {}): number {
  const size = ctx.imageSize;
  if (!size || !(size.width > 0) || !(size.height > 0)) return DEFAULT_OFF_AXIS_TAN;
  const f35 = ctx.focalLength35mm !== undefined && ctx.focalLength35mm > 0 ? ctx.focalLength35mm : DEFAULT_FOCAL_LENGTH_35MM;
  return Math.hypot(ellipse.cx - size.width / 2, ellipse.cy - size.height / 2) / focalLengthPx(size, f35);
}

/** The flattening range over which 'auto' blends from no rectification to full (file header). */
export function tiltAutoThresholds(ellipse: EllipsePx, ctx: TiltContext = {}): { start: number; full: number } {
  const start = TILT_NOISE + TILT_HAND * coinOffAxisTan(ellipse, ctx);
  return { start, full: 2 * start + 0.009 };
}

/**
 * Fraction (0..1) of the tilt rectification that `computeCalibration` applies to this ellipse:
 * 0 = treated as a circle (isotropic scale from the mean radius), 1 = fully rectified.
 */
export function tiltRectificationWeight(ellipse: EllipsePx, mode: TiltMode = 'auto', ctx: TiltContext = {}): number {
  if (mode === 'always') return 1;
  if (mode === 'never') return 0;
  const e = normalizeEllipse(ellipse);
  const flattening = 1 - e.ry / e.rx;
  const { start, full } = tiltAutoThresholds(e, ctx);
  const t = Math.min(1, Math.max(0, (flattening - start) / (full - start)));
  return t * t * (3 - 2 * t);
}

/**
 * Pinhole estimate of the camera tilt (degrees away from "straight down") that explains the
 * coin's flattening, given where the coin sits in the photo: the solution of
 * e = t * tan(theta) + t^2 / 2. For a coin in the centre this is acos(ry/rx); for an off-centre
 * coin in a close-up it is several times smaller. Treat it as a rough figure: the flattening
 * also contains about 0.5 % of fit noise (i.e. +-1 degree here, more near the centre), and the
 * lens is assumed to be an uncropped 26 mm-equivalent unless `focalLength35mm` is given.
 *
 * It is a LOWER BOUND, not an estimate of the tilt: the model assumes that the camera is
 * tilted exactly towards / away from the coin (the direction in which a given tilt flattens the
 * coin most). A tilt about any other axis flattens this coin less, so the same flattening then
 * means a larger tilt: a true 15 degrees typically reads as about 9. (With one coin the
 * direction of the tilt cannot be measured.) User-facing wording should therefore be "about N
 * degrees or more", never "N degrees".
 */
export function estimateCameraTiltDeg(ellipse: EllipsePx, size: ImageSize, focalLength35mm?: number): number {
  const e = normalizeEllipse(ellipse);
  const flattening = Math.max(0, 1 - e.ry / e.rx);
  const tan = coinOffAxisTan(e, { imageSize: size, focalLength35mm });
  const t = -tan + Math.sqrt(tan * tan + 2 * flattening);
  return (Math.min(t, Math.PI / 2) * 180) / Math.PI;
}

/**
 * Build the px -> mm calibration from the coin's image ellipse and its real diameter.
 * `pxToMm`: photo px (y down) -> rectified table plane in mm (x right, y UP), origin at the coin
 * centre. With full rectification the ellipse maps exactly onto a circle of `coinDiameterMm`.
 *
 * - `mmPerPx` is the scale along the ellipse's major axis (the true scale under tilt; the isotropic
 *   scale when the coin is treated as a circle). It refers to the plane of the coin's top face
 *   unless the thickness correction in `opts` is used.
 * - `tiltDeg` is always the raw figure acos(ry / rx), whatever was applied. It is the camera tilt
 *   only for a distant camera or a coin in the photo centre; for an off-centre coin in a close-up
 *   it overstates the tilt several times over (see the file header). Do not show it to the user
 *   as "the tilt": use `estimateCameraTiltDeg` for that, and `tiltRectificationWeight` to learn
 *   how much of the flattening was rectified.
 */
export function computeCalibration(
  ellipse: EllipsePx,
  coinDiameterMm: number,
  opts: CalibrationOptions = {},
): Calibration {
  const e = normalizeEllipse(ellipse);
  if (!(e.rx > 0) || !(e.ry > 0) || !(coinDiameterMm > 0)) {
    throw new Error('computeCalibration: the ellipse axes and the coin diameter must be positive');
  }
  const w = tiltRectificationWeight(e, opts.tilt ?? 'auto', opts);
  let half = coinDiameterMm / 2;
  const t = opts.coinThicknessMm;
  const D = opts.cameraDistanceMm;
  if (t !== undefined && D !== undefined && t > 0 && D > 2 * t) half *= D / (D - t);
  const isoScale = half / ((e.rx + e.ry) / 2);
  const sMajor = isoScale + (half / e.rx - isoScale) * w;
  const sMinor = isoScale + (half / e.ry - isoScale) * w;
  // Symmetric stretch S = R(a) * diag(sMajor, sMinor) * R(-a) in the px frame, then the y flip.
  const c = Math.cos(e.angleRad);
  const s = Math.sin(e.angleRad);
  const sxx = sMajor * c * c + sMinor * s * s;
  const sxy = (sMajor - sMinor) * c * s;
  const syy = sMajor * s * s + sMinor * c * c;
  const a = sxx;
  const cc = sxy;
  const b = -sxy;
  const d = -syy;
  const pxToMm: Affine = [a, b, cc, d, -(a * e.cx + cc * e.cy), -(b * e.cx + d * e.cy)];
  return {
    coinDiameterMm,
    ellipse: e,
    pxToMm,
    mmPerPx: sMajor,
    tiltDeg: (Math.acos(Math.min(1, e.ry / e.rx)) * 180) / Math.PI,
  };
}

/**
 * Convert a detected blob to a tool outline in the TOOL-LOCAL mm frame (origin at the area
 * centroid of the raw outer outline, axes parallel to the rectified photo axes, y up).
 * `outline` is CCW, `holes` are CW (degenerate holes are dropped). `pxToLocal` maps photo px ->
 * tool-local mm, so `transformRing(pxToLocal, blob.outerPx)` reproduces `outline`.
 */
export function blobToOutline(blob: DetectedBlob, cal: Calibration): { outline: Ring; holes: Ring[]; pxToLocal: Affine } {
  const outerMm = transformRing(cal.pxToMm, blob.outerPx);
  const c = centroid(outerMm);
  const pxToLocal = composeAffine(translation(-c.x, -c.y), cal.pxToMm);
  const outline = ensureCCW(transformRing(pxToLocal, blob.outerPx));
  const holes: Ring[] = [];
  for (const h of blob.holesPx) {
    if (h.length < 3) continue;
    const ring = ensureCW(transformRing(pxToLocal, h));
    if (Math.abs(signedArea(ring)) > 1e-9) holes.push(ring);
  }
  return { outline, holes, pxToLocal };
}

/**
 * Pinhole estimate of the distance (mm) from the camera's optical centre to the table at the
 * coin, from the calibrated scale and the lens' 35 mm-equivalent focal length (EXIF
 * `FocalLengthIn35mmFormat`; about 24 - 28 for a phone's main camera).
 *
 *   focal length in px = focalLength35mm / 43.27 * imageDiagonalPx
 *   distance           = focal length in px * mmPerPx
 *
 * Useful to judge / correct parallax: an object whose outline sits `h` mm above the table looks
 * larger by the factor distance / (distance - h).
 * Returns NaN for non-positive inputs. Assumes an uncropped, undistorted photo.
 */
export function estimateCameraDistanceMm(cal: Calibration, size: ImageSize, focalLength35mm: number): number {
  if (!(focalLength35mm > 0) || !(cal.mmPerPx > 0) || !(size.width > 0) || !(size.height > 0)) return NaN;
  return focalLengthPx(size, focalLength35mm) * cal.mmPerPx;
}
