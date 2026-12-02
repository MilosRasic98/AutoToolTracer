/**
 * Loader for the OpenCascade B-rep kernel (replicad-opencascadejs, single-threaded build) and
 * for replicad, the high-level CAD API on top of it. Used for STEP export.
 *
 * Works in Node (vitest), a browser window and a module Web Worker.
 *
 *   const r = await loadReplicad();              // kernel loaded + r.setOC(oc) already done
 *   const box = r.makeBox([0, 0, 0], [84, 42, 21]);
 *   const step = await r.exportSTEP([{ shape: box, name: 'bin' }], { unit: 'MM' }).text();
 *
 * GOTCHAS for module authors
 * - SIZE: the .wasm is ~23 MB. Only ever load it inside a Web Worker and only when the user asks
 *   for a STEP export. Never import `replicad` statically from UI code; go through `loadReplicad()`.
 * - MEMORY: replicad wraps OCCT objects and registers them with a `FinalizationRegistry`, so
 *   they are eventually freed by GC, but large temporaries should still be `.delete()`d. Note that
 *   many replicad operations CONSUME their inputs (e.g. `sketch.extrude()` deletes the sketch;
 *   `a.cut(b)` does not delete a or b). Use `.clone()` if you need a shape twice.
 * - Raw kernel objects obtained via `loadOpenCascade()` (`new oc.gp_Pnt(...)`) are NOT tracked:
 *   call `.delete()` yourself.
 * - STEP/STL export returns a `Blob` (available in Node >= 18 and in workers): use
 *   `await blob.text()` / `await blob.arrayBuffer()`. `shape.blobSTEP()` exports one shape,
 *   `exportSTEP([{ shape, name }], { unit: 'MM' })` exports a named assembly.
 * - `drawPointsInterpolation(points, cfg, { closeShape: true })` fits ONE open B-spline through the
 *   points and, if the last point differs from the first, closes it with a STRAIGHT segment. For a
 *   smooth closed outline repeat the first point at the end of the list (C0 seam, tangents nearly
 *   continuous if sampled densely). `Geom2dAPI_Interpolate` is not in this build;
 *   `GeomAPI_Interpolate` (3D, supports periodic) and `Geom2dAPI_PointsToBSpline` are.
 * - Kernel chatter (STEP writer statistics) goes to `print`; this loader silences it by default.
 *   Pass `{ verbose: true }` on the FIRST call to see it.
 * - The kernel is a singleton per JS realm (one per worker); the promise is cached.
 */
import type { OpenCascadeInstance } from 'replicad-opencascadejs';
import { IS_NODE } from './env';

export type { OpenCascadeInstance } from 'replicad-opencascadejs';
/** The replicad module namespace (all its exports). */
export type Replicad = typeof import('replicad');

export interface LoadOpenCascadeOptions {
  /** Let the kernel print its statistics to the console (default false). Only honoured on first load. */
  verbose?: boolean;
}

let cachedOc: Promise<OpenCascadeInstance> | null = null;
let cachedReplicad: Promise<Replicad> | null = null;

async function initOc(opts: LoadOpenCascadeOptions): Promise<OpenCascadeInstance> {
  const { default: initOpenCascade } = await import('replicad-opencascadejs');
  const quiet = opts.verbose ? {} : { print: () => {}, printErr: (text: string) => console.warn(`[occt] ${text}`) };
  if (IS_NODE) {
    // Node resolves replicad_single.wasm next to the JS glue via import.meta.url + fs.
    return initOpenCascade({ ...quiet });
  }
  const { default: wasmUrl } = await import('replicad-opencascadejs/wasm?url');
  return initOpenCascade({ ...quiet, locateFile: () => wasmUrl });
}

/** Load (once) and return the raw OpenCascade kernel instance. */
export function loadOpenCascade(opts: LoadOpenCascadeOptions = {}): Promise<OpenCascadeInstance> {
  if (!cachedOc) {
    cachedOc = initOc(opts).catch((err: unknown) => {
      cachedOc = null;
      throw err;
    });
  }
  return cachedOc;
}

/** Load (once) the kernel, hand it to replicad (`setOC`) and return the replicad namespace. */
export function loadReplicad(opts: LoadOpenCascadeOptions = {}): Promise<Replicad> {
  if (!cachedReplicad) {
    cachedReplicad = (async () => {
      const [oc, replicad] = await Promise.all([loadOpenCascade(opts), import('replicad')]);
      replicad.setOC(oc);
      return replicad;
    })().catch((err: unknown) => {
      cachedReplicad = null;
      throw err;
    });
  }
  return cachedReplicad;
}
