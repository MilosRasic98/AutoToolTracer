/**
 * Main-thread client of the vision worker.
 *
 *   const vision = createVisionClient();
 *   await vision.setImage(photo.id, rgba);            // once per photo; TRANSFERS rgba.data
 *   const analysis = await vision.analyze(photo.id, photo.seg, photo.strokes);
 *   if (analysis) { ...store it... }                  // null = superseded by a newer call
 *   const coin = await vision.refineCoinAt(photo.id, { cx, cy, r });   // undefined = superseded
 *   await vision.releaseImage(photo.id);              // when the photo is removed
 *   vision.dispose();                                 // when the app goes away
 *
 * - `setImage` moves the pixel buffer into the worker (zero copy): `rgba.data` is EMPTY in the
 *   caller afterwards. Pass a copy if you still need the pixels on the main thread.
 * - The worker keeps the image and everything derived from it, so repeated `analyze` calls for the
 *   same photo (slider changes, brush strokes) take a fraction of the first one.
 * - Later requests supersede earlier in-flight ones for the same photo: when a newer `analyze`
 *   (or `refineCoinAt`) has been issued, the older call resolves with null (undefined) instead of
 *   a stale result, and the worker skips work it has not started yet. Nothing ever rejects because
 *   of that; rejections mean real errors (unknown photo id, worker failed to load, ...).
 * - The pure helpers (`computeCalibration`, `blobToOutline`, `estimateCameraDistanceMm`) do not
 *   need the worker: import them from './calibration' on the main thread.
 */
import { transfer, type Remote } from 'comlink';
import type { CoinCandidate, ImageSize, MaskStroke, PhotoAnalysis, RgbaImage, SegmentationParams } from '@/core/types';
import { createWorkerClient } from '@/core/workerClient';
import type { AnalyzeRequestOptions, VisionWorkerApi } from './service';

export type { AnalyzeRequestOptions } from './service';

export interface VisionClient {
  /** Start loading OpenCV in the worker ahead of time (optional). */
  warmUp(): Promise<void>;
  /**
   * Give the worker a decoded photo. TRANSFERS `img.data.buffer` (the caller's array becomes
   * empty). Resolves with the image size once the worker has prepared it.
   */
  setImage(photoId: string, img: RgbaImage): Promise<ImageSize>;
  /**
   * Segment the photo and find the coin. Resolves with null when a newer `analyze` call for the
   * same photo was issued in the meantime.
   */
  analyze(
    photoId: string,
    params: SegmentationParams,
    strokes?: MaskStroke[],
    opts?: AnalyzeRequestOptions,
  ): Promise<PhotoAnalysis | null>;
  /**
   * Refine a coin ellipse near a rough circle (photo px). Resolves with the candidate, with null
   * if nothing coin-like is there, or with undefined when superseded by a newer call for the
   * same photo.
   */
  refineCoinAt(photoId: string, approx: { cx: number; cy: number; r: number }): Promise<CoinCandidate | null | undefined>;
  /** Forget a photo in the worker. Pending calls for it resolve as superseded. */
  releaseImage(photoId: string): Promise<void>;
  /** Terminate the worker. The client is unusable afterwards. */
  dispose(): void;
}

/** The subset of a comlink remote that the client logic needs (lets tests inject a fake). */
export type VisionRemote = Pick<Remote<VisionWorkerApi>, keyof VisionWorkerApi>;

/**
 * Client logic on top of any implementation of the worker API. `failed` is a promise that rejects
 * if the worker dies; every call races against it. Exported for tests; the app uses
 * `createVisionClient`.
 */
export function createVisionClientFor(
  api: VisionRemote | VisionWorkerApi,
  failed: Promise<never> | null,
  dispose: () => void,
  moveImage: (img: RgbaImage) => RgbaImage = (img) => img,
): VisionClient {
  const analyzeSeq = new Map<string, number>();
  const refineSeq = new Map<string, number>();
  const race = <T>(p: Promise<T>): Promise<T> => (failed ? Promise.race([p, failed]) : p);
  const next = (map: Map<string, number>, photoId: string): number => {
    const seq = (map.get(photoId) ?? 0) + 1;
    map.set(photoId, seq);
    return seq;
  };
  return {
    warmUp: () => race(api.warmUp() as Promise<void>),

    async setImage(photoId, img) {
      // anything still in flight for the previous image of this id is now meaningless
      next(analyzeSeq, photoId);
      next(refineSeq, photoId);
      return race(api.setImage(photoId, moveImage(img)) as Promise<ImageSize>);
    },

    async analyze(photoId, params, strokes = [], opts) {
      const seq = next(analyzeSeq, photoId);
      try {
        const reply = await race(api.analyze(photoId, params, strokes, seq, opts) as ReturnType<VisionWorkerApi['analyze']>);
        if (reply.superseded || analyzeSeq.get(photoId) !== seq) return null;
        return reply.analysis;
      } catch (err) {
        // a call that was superseded in the meantime (newer call, photo released / replaced)
        // has nothing to report, not even an error
        if (analyzeSeq.get(photoId) !== seq) return null;
        throw err;
      }
    },

    async refineCoinAt(photoId, approx) {
      const seq = next(refineSeq, photoId);
      try {
        const reply = await race(api.refineCoinAt(photoId, approx, seq) as ReturnType<VisionWorkerApi['refineCoinAt']>);
        if (reply.superseded || refineSeq.get(photoId) !== seq) return undefined;
        return reply.coin;
      } catch (err) {
        if (refineSeq.get(photoId) !== seq) return undefined;
        throw err;
      }
    },

    async releaseImage(photoId) {
      next(analyzeSeq, photoId);
      next(refineSeq, photoId);
      await race(api.releaseImage(photoId) as Promise<void>);
    },

    dispose,
  };
}

/** Create the worker-backed vision client (one worker; create it once and keep it). */
export function createVisionClient(): VisionClient {
  const client = createWorkerClient<VisionWorkerApi>(
    () => new Worker(new URL('./vision.worker.ts', import.meta.url), { type: 'module' }),
  );
  return createVisionClientFor(client.api, client.failed, client.dispose, (img) => transfer(img, [img.data.buffer]));
}
