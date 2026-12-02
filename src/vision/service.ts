/**
 * The vision API as it runs INSIDE the worker (see './vision.worker.ts'), kept in its own file so
 * that the same logic can be unit-tested under Node without a Worker.
 *
 * State: one `PhotoSession` per photo id (working image, background model, coin candidates), so
 * slider changes and brush strokes only redo the cheap part of the analysis.
 *
 * SUPERSEDING. A worker runs one call at a time. When the user drags a slider, `analyze` calls
 * for the same photo queue up faster than they can be served. Every `analyze` / `refineCoinAt`
 * call therefore carries a `seq` number (the client counts them per photo). On arrival a call
 * registers its `seq`, then yields once to the event loop so that calls already waiting in the
 * queue can register theirs; if a newer one of the same kind for the same photo has shown up, the
 * stale call returns `{ superseded: true }` immediately instead of computing a result nobody
 * wants. The same happens to calls that were waiting when their photo was released or replaced
 * by `setImage` (a call for a photo that was never set is an error). The work itself is
 * synchronous, so the call that is running when a newer one arrives still completes; the client
 * simply ignores its result.
 */
import type { CoinCandidate, EllipsePx, ImageSize, MaskStroke, PhotoAnalysis, RgbaImage, SegmentationParams } from '@/core/types';
import { cvErrorMessage, loadOpenCv } from '@/core/wasm/loadOpenCv';
import { PhotoSession } from './session';

export type Superseded = { superseded: true };
export type AnalyzeReply = { superseded: false; analysis: PhotoAnalysis } | Superseded;
export type RefineCoinReply = { superseded: false; coin: CoinCandidate | null } | Superseded;

export interface AnalyzeRequestOptions {
  /** Manually placed coin (full-res photo px); see `AnalyzeOptions.coinOverride`. */
  coinOverride?: EllipsePx | null;
}

export interface VisionWorkerApi {
  /** Load OpenCV ahead of the first photo (optional; resolves when ready). */
  warmUp(): Promise<void>;
  /**
   * Hand a decoded photo to the worker (transfer `img.data.buffer`). Replaces any earlier image
   * with the same id. Builds the working image and the background model right away.
   */
  setImage(photoId: string, img: RgbaImage): Promise<ImageSize>;
  /** True if `setImage` was called for this id (and not released since). */
  hasImage(photoId: string): Promise<boolean>;
  analyze(
    photoId: string,
    params: SegmentationParams,
    strokes: MaskStroke[],
    seq: number,
    opts?: AnalyzeRequestOptions,
  ): Promise<AnalyzeReply>;
  refineCoinAt(photoId: string, approx: { cx: number; cy: number; r: number }, seq: number): Promise<RefineCoinReply>;
  /** Forget a photo and free its memory. Unknown ids are ignored. */
  releaseImage(photoId: string): Promise<void>;
}

/** Let queued messages (later calls) be delivered before continuing. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function createVisionService(): VisionWorkerApi {
  const sessions = new Map<string, PhotoSession>();
  const latestAnalyze = new Map<string, number>();
  const latestRefine = new Map<string, number>();
  /** Bumped whenever the image behind a photo id is replaced or released. */
  const epochs = new Map<string, number>();
  const bump = (photoId: string): void => {
    epochs.set(photoId, (epochs.get(photoId) ?? 0) + 1);
  };

  const sessionOf = (photoId: string): PhotoSession => {
    const s = sessions.get(photoId);
    if (!s) throw new Error(`vision: no image for photo "${photoId}" (call setImage first)`);
    return s;
  };

  /** Run synchronous vision code, turning OpenCV's numeric exceptions into Errors. */
  const guarded = async <T>(fn: () => T): Promise<T> => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof Error) throw err;
      throw new Error(cvErrorMessage(await loadOpenCv(), err));
    }
  };

  return {
    async warmUp() {
      await loadOpenCv();
    },

    async setImage(photoId, img) {
      const cv = await loadOpenCv();
      const session = await guarded(() => new PhotoSession(cv, img));
      sessions.set(photoId, session);
      bump(photoId); // calls still waiting for the previous image are dropped
      latestAnalyze.delete(photoId);
      latestRefine.delete(photoId);
      return { ...session.size };
    },

    async hasImage(photoId) {
      return sessions.has(photoId);
    },

    async analyze(photoId, params, strokes, seq, opts) {
      const session = sessionOf(photoId); // unknown photo: a real error
      const epoch = epochs.get(photoId);
      latestAnalyze.set(photoId, Math.max(seq, latestAnalyze.get(photoId) ?? -Infinity));
      await yieldToEventLoop();
      // released or replaced while waiting: nobody wants this result any more
      if (epochs.get(photoId) !== epoch || sessions.get(photoId) !== session) return { superseded: true };
      if ((latestAnalyze.get(photoId) ?? seq) > seq) return { superseded: true };
      const analysis = await guarded(() => session.analyze(params, strokes, { coinOverride: opts?.coinOverride ?? null }));
      return { superseded: false, analysis };
    },

    async refineCoinAt(photoId, approx, seq) {
      const session = sessionOf(photoId);
      const epoch = epochs.get(photoId);
      latestRefine.set(photoId, Math.max(seq, latestRefine.get(photoId) ?? -Infinity));
      await yieldToEventLoop();
      if (epochs.get(photoId) !== epoch || sessions.get(photoId) !== session) return { superseded: true };
      if ((latestRefine.get(photoId) ?? seq) > seq) return { superseded: true };
      const coin = await guarded(() => session.refineCoinAt(approx));
      return { superseded: false, coin };
    },

    async releaseImage(photoId) {
      if (sessions.has(photoId)) bump(photoId);
      sessions.delete(photoId);
      latestAnalyze.delete(photoId);
      latestRefine.delete(photoId);
    },
  };
}
