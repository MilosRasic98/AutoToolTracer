/**
 * Main-thread client for the STEP export worker.
 *
 *   const step = createStepClient();          // cheap: no worker, no download yet
 *   const bytes = await step.buildStep(plan.pieces, {
 *     onProgress: (stage, fraction) => setStatus(`${stage} (${Math.round(fraction * 100)} %)`),
 *   });
 *   download(new Blob([bytes], { type: 'model/step' }), 'bin.step');
 *
 * The worker (and with it the 23 MB OpenCascade kernel) is created on the first request and kept
 * for later exports. Requests run one at a time in call order. A deterministic plan error
 * (`StepPlanError`, e.g. a cut that splits a piece) is just rejected and the worker is kept; after
 * any other failure (WASM crash, load failure) the worker is terminated and a fresh one serves
 * the next call. `dispose()` terminates the worker and rejects the running / queued requests.
 */
import { proxy } from 'comlink';
import type { BinPiece } from '@/core/types';
import { createWorkerClient, type WorkerClient } from '@/core/workerClient';
import type { StepOptions, StepPieceMeasure, StepResult } from './index';
import type { StepWorkerApi } from './step.worker';

export interface StepClient {
  /** One STEP file (ISO-10303-21, mm) with every piece as a named solid. */
  buildStep(pieces: BinPiece[], opts?: StepOptions): Promise<Uint8Array>;
  /** Same, with per-piece diagnostics (volumes, fit levels, timings, warnings). */
  buildStepDetailed(pieces: BinPiece[], opts?: StepOptions): Promise<StepResult>;
  /** B-rep volume / bbox / face count of one piece (piece-local frame). */
  measurePiece(piece: BinPiece, opts?: Omit<StepOptions, 'onProgress'>): Promise<StepPieceMeasure>;
  dispose(): void;
}

export function createStepClient(): StepClient {
  let client: WorkerClient<StepWorkerApi> | null = null;
  let disposed = false;
  let queue: Promise<unknown> = Promise.resolve();
  const live = new Set<(e: unknown) => void>();

  const getClient = (): WorkerClient<StepWorkerApi> => {
    if (!client) {
      client = createWorkerClient<StepWorkerApi>(
        () => new Worker(new URL('./step.worker.ts', import.meta.url), { type: 'module' }),
      );
    }
    return client;
  };

  const enqueue = <T>(job: (api: WorkerClient<StepWorkerApi>) => Promise<T>): Promise<T> => {
    if (disposed) return Promise.reject(new Error('STEP client disposed'));
    const result = new Promise<T>((resolve, reject) => {
      const run = async () => {
        if (disposed) throw new Error('STEP client disposed');
        const c = getClient();
        let abort: (e: unknown) => void = () => {};
        const aborted = new Promise<never>((_, rej) => (abort = rej));
        live.add(abort);
        try {
          return await Promise.race([job(c), c.failed, aborted]);
        } catch (e) {
          // A plan error (StepPlanError, thrown deliberately and sent back by comlink) leaves the
          // kernel healthy: keep the worker and its 23 MB kernel. Anything else (WASM crash, worker
          // load failure, abort) -> start a fresh worker next time.
          if (!(e instanceof Error && e.name === 'StepPlanError')) {
            c.dispose();
            if (client === c) client = null;
          }
          throw e;
        } finally {
          live.delete(abort);
        }
      };
      queue = queue.then(run).then(resolve, reject);
    });
    return result;
  };

  const split = (opts: StepOptions | undefined) => {
    const { onProgress, ...rest } = opts ?? {};
    return { rest, progress: onProgress ? proxy(onProgress) : undefined };
  };

  const buildStepDetailed = (pieces: BinPiece[], opts?: StepOptions): Promise<StepResult> => {
    const { rest, progress } = split(opts);
    return enqueue((c) => c.api.buildStep(pieces, rest, progress) as Promise<StepResult>);
  };

  return {
    async buildStep(pieces, opts) {
      return (await buildStepDetailed(pieces, opts)).bytes;
    },
    buildStepDetailed,
    measurePiece(piece, opts) {
      const { rest } = split(opts);
      return enqueue((c) => c.api.measurePiece(piece, rest) as Promise<StepPieceMeasure>);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      const err = new Error('STEP client disposed');
      for (const abort of live) abort(err);
      live.clear();
      if (client) client.dispose();
      client = null;
    },
  };
}
