import { describe, expect, it } from 'vitest';
import { cvErrorMessage, loadOpenCv, matToRgba, rgbaToMat } from '@/core/wasm/loadOpenCv';
import type { RgbaImage } from '@/core/types';

/** Synthetic 200x160 RGBA image: dark background with a bright filled, rotated ellipse. */
function makeEllipseImage(cx: number, cy: number, rx: number, ry: number, angleRad: number): RgbaImage {
  const width = 200;
  const height = 160;
  const data = new Uint8ClampedArray(width * height * 4);
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const u = dx * c + dy * s; // along the major axis (cos a, sin a) in px coords (y down)
      const v = -dx * s + dy * c;
      const inside = (u * u) / (rx * rx) + (v * v) / (ry * ry) <= 1;
      const g = inside ? 230 : 25;
      const o = (y * width + x) * 4;
      data[o] = g;
      data[o + 1] = g;
      data[o + 2] = g;
      data[o + 3] = 255;
    }
  }
  return { data, width, height };
}

describe('@techstark/opencv-js (WASM) in Node', () => {
  it('initialises', async () => {
    const cv = await loadOpenCv();
    expect(typeof cv.Mat).toBe('function');
    expect(cv.getBuildInformation()).toContain('OpenCV');
    expect(await loadOpenCv()).toBe(cv);
  });

  it('threshold + findContours + fitEllipse on a synthetic image', async () => {
    const cv = await loadOpenCv();
    const angle = (30 * Math.PI) / 180;
    const img = makeEllipseImage(90, 70, 50, 30, angle);

    const src = rgbaToMat(cv, img);
    const gray = new cv.Mat();
    const bin = new cv.Mat();
    const contours = new cv.MatVector();
    const hierarchy = new cv.Mat();
    try {
      expect(src.rows).toBe(160);
      expect(src.cols).toBe(200);
      expect(src.type()).toBe(cv.CV_8UC4);

      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
      const otsu = cv.threshold(gray, bin, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
      // Otsu on a two-level image picks a threshold in [dark, bright)
      expect(otsu).toBeGreaterThanOrEqual(25);
      expect(otsu).toBeLessThan(230);

      cv.findContours(bin, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
      expect(contours.size()).toBe(1);

      const contour = contours.get(0);
      try {
        expect(cv.contourArea(contour)).toBeGreaterThan(Math.PI * 50 * 30 * 0.97);
        expect(cv.contourArea(contour)).toBeLessThan(Math.PI * 50 * 30 * 1.01);

        // RotatedRect: full axis lengths, angle in degrees = direction of the `width` axis.
        const fit = cv.fitEllipse(contour);
        expect(fit.center.x).toBeCloseTo(90, 0);
        expect(fit.center.y).toBeCloseTo(70, 0);
        const major = Math.max(fit.size.width, fit.size.height) / 2;
        const minor = Math.min(fit.size.width, fit.size.height) / 2;
        expect(Math.abs(major - 50)).toBeLessThan(1);
        expect(Math.abs(minor - 30)).toBeLessThan(1);
        // direction of the major axis in px coords (y down), modulo 180 degrees
        const majorDeg = fit.size.width >= fit.size.height ? fit.angle : fit.angle - 90;
        const diff = ((((majorDeg - 30) % 180) + 270) % 180) - 90;
        expect(Math.abs(diff)).toBeLessThan(1.5);
      } finally {
        contour.delete();
      }

      // round trip helper
      const back = matToRgba(cv, bin);
      expect(back.width).toBe(200);
      expect(back.height).toBe(160);
      expect(back.data[(70 * 200 + 90) * 4]).toBe(255);
      expect(back.data[0]).toBe(0);
      expect(back.data[3]).toBe(255);
    } finally {
      src.delete();
      gray.delete();
      bin.delete();
      contours.delete();
      hierarchy.delete();
    }
  });

  it('has the functions the vision module will need and reports errors readably', async () => {
    const cv = await loadOpenCv();
    for (const name of [
      'grabCut',
      'morphologyEx',
      'getStructuringElement',
      'connectedComponentsWithStats',
      'distanceTransform',
      'GaussianBlur',
      'medianBlur',
      'Canny',
      'HoughCircles',
      'inRange',
      'resize',
      'warpAffine',
      'approxPolyDP',
      'convexHull',
      'minAreaRect',
      'moments',
      'drawContours',
      'floodFill',
      'split',
      'merge',
      'meanStdDev',
      'absdiff',
      'bitwise_and',
      'bitwise_or',
      'bitwise_not',
    ]) {
      expect(typeof (cv as unknown as Record<string, unknown>)[name], name).toBe('function');
    }
    expect(typeof cv.COLOR_RGB2Lab).toBe('number');
    expect(typeof cv.COLOR_RGB2HSV).toBe('number');

    // Mat.clone() must be a DEEP copy. The raw v5 build ships a shallow embind clone; loadOpenCv()
    // patches it back to `mat_clone`.
    const m = new cv.Mat(2, 2, cv.CV_8UC1, new cv.Scalar(7));
    const copy = m.clone();
    copy.data[0] = 99;
    expect(m.data[0]).toBe(7);
    expect(copy.data[0]).toBe(99);
    m.delete();
    copy.delete();

    // Provoke an OpenCV exception (channel mismatch) and make sure it can be turned into text.
    const a = new cv.Mat(4, 4, cv.CV_8UC1);
    const out = new cv.Mat();
    let message = '';
    try {
      cv.cvtColor(a, out, cv.COLOR_RGBA2GRAY);
    } catch (err) {
      message = cvErrorMessage(cv, err);
    } finally {
      a.delete();
      out.delete();
    }
    expect(message.length).toBeGreaterThan(0);
  });
});
