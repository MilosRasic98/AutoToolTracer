/**
 * Runtime environment detection shared by the WASM loaders.
 *
 * The loaders in this folder work in three places:
 *  - Node (vitest, `environment: 'node'`)      -> the libs find their own .wasm on disk
 *  - a browser window                           -> .wasm fetched from a Vite-emitted URL
 *  - a module Web Worker (the normal app case)  -> same as browser window
 */

/** True under Node (vitest). Mirrors Emscripten's own `ENVIRONMENT_IS_NODE` test. */
export const IS_NODE: boolean =
  typeof process !== 'undefined' &&
  typeof process.versions === 'object' &&
  !!process.versions.node &&
  (process as { type?: string }).type !== 'renderer';

/** True inside a dedicated/shared Web Worker. */
export const IS_WORKER: boolean =
  !IS_NODE && typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== 'undefined';

/** High-resolution timestamp in ms (available in Node, window and workers). */
export function nowMs(): number {
  return performance.now();
}
