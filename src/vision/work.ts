/**
 * The working image: a reduced-resolution copy of the photo (long side <= WORK_LONG_SIDE) in the
 * representations the pipeline needs. Everything is copied into plain typed arrays, so a
 * `WorkImage` owns no WASM memory and can simply be garbage collected.
 *
 * Coordinates: work px = photo px * `scale` (pixel-corner convention: the centre of pixel (i, j)
 * is at (i + 0.5, j + 0.5) in both grids, so a plain multiplication converts between them).
 */
import type { RgbaImage } from '@/core/types';
import { rgbaToMat, type CvMat, type OpenCv } from '@/core/wasm/loadOpenCv';

/** Long side of the working image, px. Segmentation cost is proportional to its square. */
export const WORK_LONG_SIDE = 1400;

export interface WorkImage {
  /** work px per photo px (<= 1); mean of `sx` and `sy`, use it for lengths */
  scale: number;
  /** exact horizontal / vertical grid ratios (they differ by a rounding hair); use for coordinates */
  sx: number;
  sy: number;
  w: number;
  h: number;
  fullW: number;
  fullH: number;
  /** RGB bytes, w * h * 3 */
  rgb: Uint8Array;
  /** 8-bit luma, w * h */
  gray: Uint8Array;
  /** CIE Lab planes (float; L 0..100, a/b about -127..127), very lightly smoothed. */
  L: Float32Array;
  a: Float32Array;
  b: Float32Array;
}

/** Collects Mats (and other WASM objects) and frees them all in `free()`; use with try/finally. */
export class MatPool {
  private items: { delete: () => void }[] = [];
  add<T extends { delete: () => void }>(m: T): T {
    this.items.push(m);
    return m;
  }
  free(): void {
    for (const m of this.items) {
      try {
        m.delete();
      } catch {
        /* already deleted */
      }
    }
    this.items = [];
  }
}

/** Build the working image of a photo. `longSide` overrides WORK_LONG_SIDE (tests). */
export function buildWorkImage(cv: OpenCv, img: RgbaImage, longSide: number = WORK_LONG_SIDE): WorkImage {
  if (!(img.width > 0) || !(img.height > 0) || img.data.length < img.width * img.height * 4) {
    throw new Error('vision: invalid image (empty, or data shorter than width * height * 4)');
  }
  const scale = Math.min(1, longSide / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const pool = new MatPool();
  try {
    const src = pool.add(rgbaToMat(cv, img));
    let small: CvMat = src;
    if (w !== img.width || h !== img.height) {
      small = pool.add(new cv.Mat());
      cv.resize(src, small, new cv.Size(w, h), 0, 0, cv.INTER_AREA);
    }
    const rgbMat = pool.add(new cv.Mat());
    cv.cvtColor(small, rgbMat, cv.COLOR_RGBA2RGB);
    const grayMat = pool.add(new cv.Mat());
    cv.cvtColor(small, grayMat, cv.COLOR_RGBA2GRAY);
    const rgbF = pool.add(new cv.Mat());
    rgbMat.convertTo(rgbF, cv.CV_32FC3, 1 / 255);
    const lab = pool.add(new cv.Mat());
    cv.cvtColor(rgbF, lab, cv.COLOR_RGB2Lab);
    const labS = pool.add(new cv.Mat());
    cv.GaussianBlur(lab, labS, new cv.Size(0, 0), 0.7, 0.7, cv.BORDER_REPLICATE);
    const planes = pool.add(new cv.MatVector());
    cv.split(labS, planes);
    const take = (i: number): Float32Array => {
      const m = planes.get(i);
      try {
        return new Float32Array(m.data32F);
      } finally {
        m.delete();
      }
    };
    return {
      scale: (w / img.width + h / img.height) / 2,
      sx: w / img.width,
      sy: h / img.height,
      w,
      h,
      fullW: img.width,
      fullH: img.height,
      rgb: new Uint8Array(rgbMat.data),
      gray: new Uint8Array(grayMat.data),
      L: take(0),
      a: take(1),
      b: take(2),
    };
  } finally {
    pool.free();
  }
}
