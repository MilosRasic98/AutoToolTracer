/**
 * Loader for manifold-3d (mesh booleans + Clipper2-backed `CrossSection`).
 *
 * Works in Node (vitest), a browser window and a module Web Worker.
 *
 *   const { Manifold, CrossSection } = await loadManifold();
 *
 * GOTCHAS for module authors
 * - MEMORY: `Manifold` and `CrossSection` instances live on the WASM heap and are NOT garbage
 *   collected. Every instance you create (including intermediates returned by `.add()`,
 *   `.subtract()`, `.translate()`, `.extrude()`, ...) must be `.delete()`d. Use `try/finally`
 *   or collect them in an array and delete at the end. `getMesh()` returns a plain JS object with
 *   typed arrays that are copies and need no cleanup.
 * - `wasm.setup()` is already called by this loader (it is idempotent).
 * - Polygons are `[x, y][]` arrays (see `ringToManifold` / `polyToManifold` helpers below);
 *   the constructor `new CrossSection(contours, 'Positive')` unions overlapping CCW contours and
 *   treats CW contours as holes, which matches our Ring convention (outer CCW, holes CW).
 * - Circle quality is global state: `setMinCircularAngle`, `setMinCircularEdgeLength`,
 *   `setCircularSegments`. Prefer passing explicit `circularSegments` to `cylinder`/`circle`.
 * - The same module instance is shared per JS realm (one per worker); the promise is cached.
 * - Browser: the .wasm (~1 MB) is fetched from a Vite-emitted relative URL. Do not import
 *   `manifold-3d` directly in app code, go through this loader so dev and build both resolve it.
 */
import type { ManifoldToplevel } from 'manifold-3d';
import type { Poly, Ring } from '../types';
import { IS_NODE } from './env';

export type { ManifoldToplevel } from 'manifold-3d';

let cached: Promise<ManifoldToplevel> | null = null;

async function init(): Promise<ManifoldToplevel> {
  const { default: Module } = await import('manifold-3d');
  let wasm: ManifoldToplevel;
  if (IS_NODE) {
    // Node resolves manifold.wasm next to manifold.js via import.meta.url + fs.
    wasm = await Module();
  } else {
    const { default: wasmUrl } = await import('manifold-3d/manifold.wasm?url');
    wasm = await Module({ locateFile: () => wasmUrl });
  }
  wasm.setup();
  return wasm;
}

/** Load (once) and return the initialised manifold-3d module. */
export function loadManifold(): Promise<ManifoldToplevel> {
  if (!cached) {
    cached = init().catch((err: unknown) => {
      cached = null;
      throw err;
    });
  }
  return cached;
}

/** Ring -> manifold `SimplePolygon` (`[x, y][]`). */
export function ringToManifold(ring: Ring): [number, number][] {
  return ring.map((p) => [p.x, p.y]);
}

/** Poly -> manifold `Polygons` (outer first, then holes). Use with fill rule 'Positive'. */
export function polyToManifold(poly: Poly): [number, number][][] {
  return [ringToManifold(poly.outer), ...poly.holes.map(ringToManifold)];
}
