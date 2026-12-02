/**
 * Loader for OpenCV.js (@techstark/opencv-js, OpenCV 5.0, single-file build with the WASM
 * embedded in the JS).
 *
 * Works in Node (vitest), a browser window and a module Web Worker.
 *
 *   const cv = await loadOpenCv();
 *   const mat = rgbaToMat(cv, img);   // CV_8UC4
 *   try { ... } finally { mat.delete(); }
 *
 * GOTCHAS for module authors
 * - SIZE: opencv.js is ~13 MB of JS. Only load it inside a Web Worker (the main thread would
 *   freeze while it compiles). Never `import cv from '@techstark/opencv-js'` in app code: the
 *   package's export is a Promise in v5 (not the module), and a static import would drag 13 MB
 *   into the importing chunk. Always go through `loadOpenCv()`.
 * - MEMORY: `cv.Mat`, `cv.MatVector`, kernels from `getStructuringElement`, contours returned by
 *   `contours.get(i)` etc. live on the WASM heap and must be `.delete()`d. Small value types
 *   (`cv.Point`, `cv.Size`, `cv.Scalar`, `cv.Rect`, and the `RotatedRect` returned by
 *   `fitEllipse`/`minAreaRect`) are plain JS objects and need no cleanup.
 * - `mat.clone()` is a DEEP copy only because this loader patches it (the raw v5 build ships a
 *   shallow embind clone that aliases the same pixels). Another reason to never bypass the loader.
 *   `src.copyTo(dst)` is always a deep copy.
 * - TYPES: the bundled .d.ts lags behind the runtime. If a function exists at runtime but not in
 *   the types, cast: `(cv as any).someFunction(...)`.
 * - `cv.fitEllipse(contour)` returns `{ center, size: { width, height }, angle }` (a RotatedRect):
 *   width/height are FULL axis lengths (not semi-axes), `angle` is in DEGREES, measured clockwise
 *   on screen (i.e. positive from +x towards +y in the y-down pixel frame) and is the direction of
 *   the `width` axis, which is NOT necessarily the major axis. Normalise before building an
 *   `EllipsePx` (rx >= ry, angleRad = direction of the major axis).
 * - Image coordinates are x right, y DOWN (same as our photo pixel frame).
 * - There is no `cv.imread` in Node/workers (no DOM): build Mats from raw RGBA with `rgbaToMat`.
 * - Errors thrown by OpenCV are often bare numbers (C++ exception pointers); wrap calls and use
 *   `cvErrorMessage(cv, err)` to get a readable message.
 * - The module is a singleton per JS realm (one per worker); the promise is cached.
 */
import type { RgbaImage } from '../types';
import { IS_NODE } from './env';

/** The OpenCV.js module namespace (all its exports). */
export type OpenCv = typeof import('@techstark/opencv-js');
export type CvMat = import('@techstark/opencv-js').Mat;

let cached: Promise<OpenCv> | null = null;

/**
 * Fetch the package's raw export: a Promise resolving to the module (v5), the ready module, or
 * a module that is still initialising, depending on the opencv.js build.
 */
async function getRawExport(): Promise<unknown> {
  if (IS_NODE) {
    // Use `require` under Node. Going through `import()` breaks under vitest: its CJS interop
    // proxy forwards `then` from the exported Promise, so awaiting the namespace throws
    // "Promise.prototype.then called on incompatible receiver".
    const nodeModule = 'node:module'; // variable => invisible to the browser bundler
    const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as typeof import('node:module');
    const require = createRequire(import.meta.url);
    return require('@techstark/opencv-js') as unknown;
  }
  const { getOpenCvExport } = await import('./opencvEntry');
  return getOpenCvExport();
}

async function init(): Promise<OpenCv> {
  let cv: any = await getRawExport(); // awaiting also unwraps the v5 Promise export
  if (cv && !cv.Mat && cv.default) cv = await cv.default;
  if (!cv.Mat) {
    await new Promise<void>((resolve) => {
      cv.onRuntimeInitialized = () => resolve();
    });
  }
  // Old Emscripten builds expose `then` on the module, which makes returning it from an async
  // function loop forever. Not the case for v5, but be defensive.
  if (typeof cv.then === 'function') {
    try {
      delete cv.then;
    } catch {
      /* ignore */
    }
  }
  // In the v5 build `mat.clone()` is embind's SHALLOW handle clone (both handles share the same
  // pixels) because the package's own fix-up never runs. Restore OpenCV semantics: clone() = deep
  // copy (`mat_clone`).
  if (typeof cv.Mat.prototype.mat_clone === 'function' && cv.Mat.prototype.clone !== cv.Mat.prototype.mat_clone) {
    cv.Mat.prototype.clone = cv.Mat.prototype.mat_clone;
  }
  return cv as OpenCv;
}

/** Load (once) and return the initialised OpenCV.js module. */
export function loadOpenCv(): Promise<OpenCv> {
  if (!cached) {
    cached = init().catch((err: unknown) => {
      cached = null;
      throw err;
    });
  }
  return cached;
}

/** Copy an RGBA image into a new CV_8UC4 Mat. The caller must `.delete()` the Mat. */
export function rgbaToMat(cv: OpenCv, img: RgbaImage): CvMat {
  const mat = new cv.Mat(img.height, img.width, cv.CV_8UC4);
  mat.data.set(img.data);
  return mat;
}

/** Copy a CV_8UC4 Mat (or convert a CV_8UC1 / CV_8UC3 Mat) into a plain RGBA image. */
export function matToRgba(cv: OpenCv, mat: CvMat): RgbaImage {
  const channels = mat.channels();
  let rgba: CvMat = mat;
  let owned = false;
  if (channels === 1) {
    rgba = new cv.Mat();
    owned = true;
    cv.cvtColor(mat, rgba, cv.COLOR_GRAY2RGBA);
  } else if (channels === 3) {
    rgba = new cv.Mat();
    owned = true;
    cv.cvtColor(mat, rgba, cv.COLOR_RGB2RGBA);
  }
  try {
    return {
      data: new Uint8ClampedArray(rgba.data), // copies out of the WASM heap
      width: rgba.cols,
      height: rgba.rows,
    };
  } finally {
    if (owned) rgba.delete();
  }
}

/** Turn whatever OpenCV threw (often a raw C++ exception pointer) into a readable message. */
export function cvErrorMessage(cv: OpenCv, err: unknown): string {
  if (typeof err === 'number') {
    try {
      const ex = (cv as any).exceptionFromPtr(err);
      return `OpenCV error: ${ex.msg}`;
    } catch {
      return `OpenCV error (exception pointer ${err})`;
    }
  }
  if (err instanceof Error) return err.message;
  return String(err);
}
