/**
 * STEP export worker. Loads the OpenCascade kernel (~23 MB WASM) on the first request only.
 * Use it through `createStepClient()` (./client.ts), never directly.
 */
import { expose, releaseProxy, transfer } from 'comlink';
import type { BinPiece } from '@/core/types';
import { buildStepDetailed, measureStepPiece, type StepOptions, type StepPieceMeasure, type StepResult } from './index';

/** Progress callback as seen from the worker (a comlink proxy: calls return promises). */
type RemoteProgress = (stage: string, fraction: number) => unknown;

export type StepWorkerOptions = Omit<StepOptions, 'onProgress'>;

function wrapProgress(cb: RemoteProgress | undefined): StepOptions['onProgress'] {
  if (!cb) return undefined;
  return (stage, fraction) => {
    try {
      const r = cb(stage, fraction) as Promise<unknown> | undefined;
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch {
      /* the page went away; keep exporting */
    }
  };
}

const api = {
  async buildStep(pieces: BinPiece[], opts: StepWorkerOptions = {}, onProgress?: RemoteProgress): Promise<StepResult> {
    try {
      const res = await buildStepDetailed(pieces, { ...opts, onProgress: wrapProgress(onProgress) });
      return transfer(res, [res.bytes.buffer]);
    } finally {
      // free the comlink proxy of the page's callback (and its MessagePort) after every export
      const release = (onProgress as unknown as { [releaseProxy]?: () => void } | undefined)?.[releaseProxy];
      if (typeof release === 'function') {
        try {
          release.call(onProgress);
        } catch {
          /* already released */
        }
      }
    }
  },
  async measurePiece(piece: BinPiece, opts: StepWorkerOptions = {}): Promise<StepPieceMeasure> {
    return measureStepPiece(piece, opts);
  },
};

export type StepWorkerApi = typeof api;

expose(api);
