/**
 * The vision worker as the rest of the UI sees it: the client logic of '@/vision/client' on a
 * worker this module owns, so that it can (1) create the worker lazily, (2) send a photo's pixels
 * the first time that photo is used, and (3) tell a dead worker from a failed call.
 *
 * One worker serves every photo. A call that fails (an OpenCV error for one photo's settings, a
 * photo that cannot be decoded) must not take down analyses of OTHER photos that are in flight,
 * so the worker is only replaced when it has actually died (load error, crash); the photos are
 * then sent again on demand.
 */
import { transfer } from 'comlink';
import type { CoinCandidate, EllipsePx, MaskStroke, PhotoAnalysis, SegmentationParams } from '@/core/types';
import { createWorkerClient } from '@/core/workerClient';
import { createVisionClientFor, type VisionClient } from '@/vision/client';
import type { VisionWorkerApi } from '@/vision/service';
import { getPhotoRgba } from './imageCache';

interface Live {
  client: VisionClient;
  /** set as soon as the worker reports a load error / crash */
  dead: boolean;
  /** photos whose pixels are in this worker */
  sent: Map<string, Promise<unknown>>;
}

let live: Live | null = null;

function getLive(): Live {
  if (live) return live;
  const wc = createWorkerClient<VisionWorkerApi>(
    () => new Worker(new URL('../vision/vision.worker.ts', import.meta.url), { type: 'module' }),
  );
  const mine: Live = {
    client: createVisionClientFor(wc.api, wc.failed, wc.dispose, (img) => transfer(img, [img.data.buffer])),
    dead: false,
    sent: new Map(),
  };
  // Registered before any call races against `failed`, so `dead` is set by the time a caller's
  // rejection handler runs.
  wc.failed.catch(() => {
    mine.dead = true;
  });
  live = mine;
  return mine;
}

function retire(l: Live): void {
  try {
    l.client.dispose();
  } catch {
    /* already gone */
  }
  if (live === l) live = null;
}

async function call<T>(photoId: string, fn: (c: VisionClient) => Promise<T>): Promise<T> {
  const l = getLive();
  try {
    let ready = l.sent.get(photoId);
    if (!ready) {
      ready = (async () => {
        const rgba = await getPhotoRgba(photoId);
        if (!rgba) throw new Error('The photo could not be decoded.');
        await l.client.setImage(photoId, rgba); // transfers the pixel buffer
      })();
      l.sent.set(photoId, ready);
      ready.catch(() => l.sent.delete(photoId)); // only this photo is affected: it is sent again next time
    }
    await ready;
    return await fn(l.client);
  } catch (e) {
    // A failed call leaves the worker (and other photos' work) alone; a dead worker is replaced.
    if (l.dead) retire(l);
    throw e;
  }
}

export const vision = {
  /** Start loading OpenCV early (fire and forget). */
  warmUp(): void {
    try {
      const l = getLive();
      void l.client.warmUp().catch(() => {
        if (l.dead) retire(l);
      });
    } catch {
      /* the worker could not be created: the first real call reports it */
    }
  },
  /** Resolves with null when a newer analysis of the same photo superseded this one. */
  analyze(
    photoId: string,
    params: SegmentationParams,
    strokes: MaskStroke[],
    opts?: { coinOverride?: EllipsePx | null },
  ): Promise<PhotoAnalysis | null> {
    return call(photoId, (c) => c.analyze(photoId, params, strokes, { coinOverride: opts?.coinOverride ?? null }));
  },
  /** The refined coin, null if nothing coin-like is there, undefined if superseded. */
  refineCoinAt(photoId: string, approx: { cx: number; cy: number; r: number }): Promise<CoinCandidate | null | undefined> {
    return call(photoId, (c) => c.refineCoinAt(photoId, approx));
  },
  release(photoId: string): void {
    const l = live;
    if (!l || !l.sent.has(photoId)) return;
    l.sent.delete(photoId);
    void l.client.releaseImage(photoId).catch(() => {});
  },
  dispose(): void {
    if (live) retire(live);
  },
};
