/**
 * VISION: photo -> coin + blobs -> calibration -> tool outlines in mm.
 *
 * Runs inside a Web Worker in the app (OpenCV via `loadOpenCv()` from '@/core/wasm/loadOpenCv');
 * the same functions run under Node in vitest. The UI should not import this file on the main
 * thread for the heavy calls: use `createVisionClient()` from './client' (worker-backed).
 * `computeCalibration`, `blobToOutline` and `estimateCameraDistanceMm` are pure and cheap; import
 * them from './calibration' on the main thread (that file does not pull in OpenCV).
 *
 * Frames (see '@/core/types'): everything `*Px` is full-res photo px (x right, y DOWN).
 * `Calibration.pxToMm` and `pxToLocal` map to mm frames (x right, y UP) and therefore contain a
 * y flip; use `transformRing` from '@/core/geometry2d' so windings come out right (outline CCW,
 * holes CW).
 *
 * PIXEL CONVENTION: px coordinates are continuous with the origin at the top-left CORNER of the
 * photo, so the centre of the top-left pixel is (0.5, 0.5) -- the canvas convention. Draw the
 * photo with `drawImage(img, 0, 0)` and outlines / ellipses line up exactly. Brush strokes are
 * expected in the same frame.
 *
 * BLOBS returned by `analyzePhoto`:
 *  - `kind: 'coin'`  exactly one, id 'coin', when a coin was found (or given as override): the
 *                    coin ellipse as a polygon. Its area is carved out of every other blob, so the
 *                    coin can never be (part of) a tool.
 *  - `kind: 'tool'`  plausible objects, ids 'b1', 'b2', ... by decreasing area.
 *  - `kind: 'noise'` kept but implausible: barely above the minimum area (< 3 x), hairlines, faint
 *                    smears on the photo border. Blobs below `minAreaFraction` are dropped entirely
 *                    (unless the user painted them with an 'add' stroke; those are always tools).
 *  - `outerPx` has positive shoelace area in the y-down px frame and holes negative, so
 *    `transformRing(pxToMm, ring)` directly yields CCW outers / CW holes.
 *  Ids are deterministic for identical inputs; after a parameter change the same physical object
 *  usually keeps its id (rank by area) but that is not guaranteed -- use `matchBlob` to re-identify.
 *
 * SCALE AND TILT (details in './calibration'): the coin fixes the scale AT THE COIN, on the plane
 * of its top face. `Calibration.tiltDeg` is acos(ry/rx) as the contract says, but for an
 * off-centre coin in a close-up photo that figure overstates the camera tilt several times over;
 * show `estimateCameraTiltDeg(ellipse, size)` to people instead, and pass `{ imageSize }` to
 * `computeCalibration` so that 'auto' knows where the coin sits in the frame.
 */
import { loadOpenCv, cvErrorMessage } from '@/core/wasm/loadOpenCv';
import type { CoinCandidate, DetectedBlob, MaskStroke, PhotoAnalysis, RgbaImage, SegmentationParams } from '@/core/types';
import { PhotoSession, type AnalyzeOptions } from './session';

export {
  blobToOutline,
  coinOffAxisTan,
  computeCalibration,
  estimateCameraDistanceMm,
  estimateCameraTiltDeg,
  tiltAutoThresholds,
  tiltRectificationWeight,
} from './calibration';
export { TILT_AUTO_FULL, TILT_AUTO_START, FULL_FRAME_DIAGONAL_MM } from './calibration';
export type { CalibrationOptions, TiltContext, TiltMode } from './calibration';
export { PhotoSession, sanitizeParams } from './session';
export type { AnalysisDebug, AnalyzeOptions } from './session';
export { WORK_LONG_SIDE } from './work';

// One session per image object, so repeated calls with the same `img` (slider changes, strokes,
// then refineCoinAt) reuse the working image, the background model and the coin candidates.
// Keyed weakly by the pixel array: nothing is kept alive, and a session holds no WASM memory.
const sessions = new WeakMap<object, PhotoSession>();

/**
 * Get (or build) the cached analysis session of an image. The cache is keyed by the identity of
 * `img.data`; do not mutate the pixels in place between calls.
 */
export async function getPhotoSession(img: RgbaImage): Promise<PhotoSession> {
  const cv = await loadOpenCv();
  const hit = sessions.get(img.data);
  if (hit && hit.size.width === img.width && hit.size.height === img.height) return hit;
  try {
    const session = new PhotoSession(cv, img);
    sessions.set(img.data, session);
    return session;
  } catch (err) {
    throw new Error(cvErrorMessage(cv, err));
  }
}

/** Run `fn`, converting OpenCV's numeric exceptions into readable Errors. */
async function guarded<T>(fn: () => T): Promise<T> {
  try {
    return fn();
  } catch (err) {
    if (err instanceof Error) throw err;
    throw new Error(cvErrorMessage(await loadOpenCv(), err));
  }
}

/**
 * Segment the photo into blobs (tools, coin, noise) and find coin candidates.
 * `strokes` are manual mask corrections applied on top of the automatic segmentation ('add'
 * forces foreground, 'erase' forces background; later strokes win over earlier ones).
 * `opts.coinOverride` makes a manually placed ellipse THE coin.
 */
export async function analyzePhoto(
  img: RgbaImage,
  params: SegmentationParams,
  strokes?: MaskStroke[],
  opts?: AnalyzeOptions,
): Promise<PhotoAnalysis> {
  const t0 = performance.now();
  const session = await getPhotoSession(img);
  const result = await guarded(() => session.analyze(params, strokes, opts));
  return { ...result, elapsedMs: performance.now() - t0 };
}

/**
 * Refine a coin ellipse near a user-indicated circle (centre + radius in photo px). The guess may
 * be rough: the centre anywhere on the coin, the radius off by a factor of about two.
 * Returns null if no convincing ellipse is found there.
 */
export async function refineCoinAt(
  img: RgbaImage,
  approx: { cx: number; cy: number; r: number },
): Promise<CoinCandidate | null> {
  const session = await getPhotoSession(img);
  return guarded(() => session.refineCoinAt(approx));
}

/**
 * Find the blob in `blobs` that best corresponds to `previous` (a blob from an earlier analysis
 * of the same photo): same kind of place and size. Returns null when nothing overlaps.
 * Use it to re-attach tools to blobs after a parameter change, instead of trusting ids.
 */
export function matchBlob(blobs: readonly DetectedBlob[], previous: DetectedBlob): DetectedBlob | null {
  let best: DetectedBlob | null = null;
  let bestIoU = 0;
  const a = previous.bboxPx;
  for (const b of blobs) {
    const bb = b.bboxPx;
    const ix = Math.min(a.x + a.w, bb.x + bb.w) - Math.max(a.x, bb.x);
    const iy = Math.min(a.y + a.h, bb.y + bb.h) - Math.max(a.y, bb.y);
    if (ix <= 0 || iy <= 0) continue;
    const inter = ix * iy;
    const iou = inter / (a.w * a.h + bb.w * bb.h - inter);
    if (iou > bestIoU) {
      bestIoU = iou;
      best = b;
    }
  }
  return bestIoU >= 0.3 ? best : null;
}
