/**
 * Node-only test helpers for images (vitest). Not part of the app bundle.
 *
 *   const img = loadRgbaImage(SAMPLE_PHOTO_PATH);        // RgbaImage, 1500 x 2000
 *   writePng(path.join(DEBUG_DIR, 'mask.png'), img);     // dump a debug image
 *
 * Notes
 * - JPEG decoding uses jpeg-js (pure JS). It does NOT apply EXIF orientation; the browser's
 *   `createImageBitmap` does by default. The bundled sample has no EXIF rotation.
 * - Debug output must never be written into the project: use `DEBUG_DIR` (overridable with the
 *   `GTT_DEBUG_DIR` environment variable), which lives in the OS temp directory.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import type { RgbaImage } from '@/core/types';

/** Absolute path of the project root. */
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The bundled sample photo: pliers (Knipex 78 61 125, 125 mm long) next to a 10 RSD coin (26 mm). */
export const SAMPLE_PHOTO_PATH = path.join(PROJECT_ROOT, 'public', 'samples', 'pliers-coin.jpg');

/** Where tests may dump debug images (outside the project). */
export const DEBUG_DIR = process.env.GTT_DEBUG_DIR ?? path.join(os.tmpdir(), 'gridfinity-tool-tool-debug');

/** Decode a .jpg / .jpeg / .png file into an RgbaImage. */
export function loadRgbaImage(filePath: string): RgbaImage {
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') {
    const png = PNG.sync.read(buf);
    return { data: new Uint8ClampedArray(png.data), width: png.width, height: png.height };
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    const decoded = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 2048 });
    return {
      data: new Uint8ClampedArray(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength),
      width: decoded.width,
      height: decoded.height,
    };
  }
  throw new Error(`loadRgbaImage: unsupported file type "${ext}"`);
}

/** Write an RgbaImage as a PNG file (creates parent directories). */
export function writePng(filePath: string, img: RgbaImage): void {
  const png = new PNG({ width: img.width, height: img.height });
  png.data.set(img.data);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, PNG.sync.write(png));
}

/** Make a single-colour RGBA image (handy as a canvas for synthetic test scenes). */
export function solidImage(width: number, height: number, rgb: [number, number, number]): RgbaImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return { data, width, height };
}
