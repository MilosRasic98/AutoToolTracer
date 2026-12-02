/**
 * Browser-side entry for OpenCV.js. Internal: use `loadOpenCv()` from './loadOpenCv'.
 *
 * `@techstark/opencv-js` is CommonJS and (in v5) its `module.exports` is a Promise that resolves
 * to the OpenCV module. Dynamically importing a module whose export is a thenable is fragile
 * (bundler interop layers may forward `then`), so we import it statically here and hand the raw
 * export out through a function. This file itself is only ever loaded lazily via `import()`.
 */
import cvExport from '@techstark/opencv-js';

export function getOpenCvExport(): unknown {
  return cvExport;
}
