import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadOpenCv, rgbaToMat } from '@/core/wasm/loadOpenCv';
import { loadRgbaImage, SAMPLE_PHOTO_PATH, solidImage, writePng } from '../helpers/images';

describe('sample photo + image helpers (Node)', () => {
  it('decodes the bundled sample photo', () => {
    const img = loadRgbaImage(SAMPLE_PHOTO_PATH);
    expect(img.width).toBe(1500);
    expect(img.height).toBe(2000);
    expect(img.data.length).toBe(1500 * 2000 * 4);
    expect(img.data[3]).toBe(255);
    // light wooden table near the top centre (x = 750, y = 100)
    const o = (100 * 1500 + 750) * 4;
    expect(img.data[o]! + img.data[o + 1]! + img.data[o + 2]!).toBeGreaterThan(300);
  });

  it('PNG round trip', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtt-smoke-'));
    try {
      const file = path.join(dir, 'nested', 'solid.png');
      writePng(file, solidImage(8, 4, [10, 20, 30]));
      const back = loadRgbaImage(file);
      expect(back.width).toBe(8);
      expect(back.height).toBe(4);
      expect(Array.from(back.data.subarray(0, 4))).toEqual([10, 20, 30, 255]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('OpenCV handles the full-resolution photo', async () => {
    const cv = await loadOpenCv();
    const img = loadRgbaImage(SAMPLE_PHOTO_PATH);
    const src = rgbaToMat(cv, img);
    const small = new cv.Mat();
    const gray = new cv.Mat();
    try {
      cv.resize(src, small, new cv.Size(750, 1000), 0, 0, cv.INTER_AREA);
      cv.cvtColor(small, gray, cv.COLOR_RGBA2GRAY);
      expect(gray.cols).toBe(750);
      expect(gray.rows).toBe(1000);
      const mean = cv.mean(gray)[0]!;
      expect(mean).toBeGreaterThan(60);
      expect(mean).toBeLessThan(250);
    } finally {
      src.delete();
      small.delete();
      gray.delete();
    }
  });
});
