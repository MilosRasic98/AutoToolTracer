/** Shared types for the `?diag=1` WASM diagnostics view and its workers. */
export interface DiagResult {
  ok: boolean;
  /** Time to load + instantiate the library inside the worker, ms. */
  loadMs: number;
  /** Time for the trivial operation, ms. */
  opMs: number;
  /** Human-readable outcome (numbers checked, or the error message). */
  detail: string;
}

export interface DiagWorkerApi {
  run(): Promise<DiagResult>;
}

/** Run `load` then `op`, timing both and turning any exception into a FAIL result. */
export async function runDiag<T>(load: () => Promise<T>, op: (lib: T) => Promise<string> | string): Promise<DiagResult> {
  const t0 = performance.now();
  let loadMs = 0;
  try {
    const lib = await load();
    const t1 = performance.now();
    loadMs = t1 - t0;
    const detail = await op(lib);
    return { ok: true, loadMs, opMs: performance.now() - t1, detail };
  } catch (err) {
    const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return { ok: false, loadMs: loadMs || performance.now() - t0, opMs: 0, detail: message };
  }
}

export function assertClose(actual: number, expected: number, tol: number, what: string): void {
  if (!(Math.abs(actual - expected) <= tol)) {
    throw new Error(`${what}: expected ${expected.toFixed(3)} +- ${tol}, got ${actual}`);
  }
}
