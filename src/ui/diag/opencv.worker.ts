/** Diagnostics worker: load OpenCV.js in a module Web Worker and fit an ellipse. */
import { expose } from 'comlink';
import { loadOpenCv, rgbaToMat } from '@/core/wasm/loadOpenCv';
import type { RgbaImage } from '@/core/types';
import { assertClose, runDiag, type DiagWorkerApi } from './diagApi';

function ellipseImage(): RgbaImage {
  const width = 200;
  const height = 160;
  const data = new Uint8ClampedArray(width * height * 4);
  const c = Math.cos(Math.PI / 6);
  const s = Math.sin(Math.PI / 6);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x - 90;
      const dy = y - 70;
      const u = dx * c + dy * s;
      const v = -dx * s + dy * c;
      const g = (u * u) / 2500 + (v * v) / 900 <= 1 ? 230 : 25;
      const o = (y * width + x) * 4;
      data[o] = g;
      data[o + 1] = g;
      data[o + 2] = g;
      data[o + 3] = 255;
    }
  }
  return { data, width, height };
}

const api: DiagWorkerApi = {
  run: () =>
    runDiag(loadOpenCv, (cv) => {
      const src = rgbaToMat(cv, ellipseImage());
      const gray = new cv.Mat();
      const bin = new cv.Mat();
      const contours = new cv.MatVector();
      const hierarchy = new cv.Mat();
      try {
        // clone() must be a deep copy (patched by loadOpenCv, see its header comment)
        const probe = new cv.Mat(2, 2, cv.CV_8UC1, new cv.Scalar(7));
        const copy = probe.clone();
        copy.data[0] = 99;
        const deep = probe.data[0] === 7;
        probe.delete();
        copy.delete();
        if (!deep) throw new Error('Mat.clone() is a shallow copy');

        cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
        cv.threshold(gray, bin, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
        cv.findContours(bin, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
        if (contours.size() !== 1) throw new Error(`expected 1 contour, got ${contours.size()}`);
        const contour = contours.get(0);
        try {
          const fit = cv.fitEllipse(contour);
          const major = Math.max(fit.size.width, fit.size.height) / 2;
          const minor = Math.min(fit.size.width, fit.size.height) / 2;
          assertClose(major, 50, 1, 'ellipse semi-major');
          assertClose(minor, 30, 1, 'ellipse semi-minor');
          assertClose(fit.center.x, 90, 1, 'ellipse centre x');
          return `fitEllipse centre (${fit.center.x.toFixed(1)}, ${fit.center.y.toFixed(1)}), semi-axes ${major.toFixed(1)} / ${minor.toFixed(1)} px`;
        } finally {
          contour.delete();
        }
      } finally {
        src.delete();
        gray.delete();
        bin.delete();
        contours.delete();
        hierarchy.delete();
      }
    }),
};

expose(api);
