/**
 * Tiny comlink helper for talking to module Web Workers.
 *
 * Worker side (`foo.worker.ts`):
 *
 *   import { expose } from 'comlink';
 *   const api = { async run(n: number) { return n * 2; } };
 *   export type FooApi = typeof api;
 *   expose(api);
 *
 * Main-thread side. The `new Worker(new URL(...), { type: 'module' })` expression must appear
 * literally like this so Vite can find and bundle the worker (dev and build):
 *
 *   const client = createWorkerClient<FooApi>(
 *     () => new Worker(new URL('./foo.worker.ts', import.meta.url), { type: 'module' }),
 *   );
 *   const four = await client.api.run(2);
 *   client.dispose();
 *
 * Notes
 * - Arguments / results are structured-cloned. Pass big typed arrays with comlink's
 *   `transfer(value, [value.buffer])` to move instead of copy.
 * - A worker that fails to LOAD (syntax error, 404, wasm fetch failure at import time) does not
 *   reject pending comlink calls by itself; `createWorkerClient` therefore exposes `failed`, a
 *   promise that rejects on the worker's `error` / `messageerror` events. Race against it:
 *   `await Promise.race([client.api.run(2), client.failed])`.
 */
import { releaseProxy, wrap, type Remote } from 'comlink';

export interface WorkerClient<T> {
  /** comlink proxy of the API the worker `expose`d. Every call returns a Promise. */
  api: Remote<T>;
  worker: Worker;
  /** Never resolves; rejects if the worker script fails to load or throws at top level. */
  failed: Promise<never>;
  /** Release the proxy and terminate the worker. */
  dispose: () => void;
}

export function createWorkerClient<T>(makeWorker: () => Worker): WorkerClient<T> {
  const worker = makeWorker();
  const api = wrap<T>(worker);
  const failed = new Promise<never>((_, reject) => {
    worker.addEventListener('error', (ev) => {
      reject(new Error(ev.message || 'worker failed to load'));
    });
    worker.addEventListener('messageerror', () => {
      reject(new Error('worker message could not be deserialised'));
    });
  });
  // Avoid "unhandled rejection" noise when nobody races against `failed`.
  failed.catch(() => {});
  let disposed = false;
  return {
    api,
    worker,
    failed,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      try {
        api[releaseProxy]();
      } catch {
        /* ignore */
      }
      worker.terminate();
    },
  };
}
