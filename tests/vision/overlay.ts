/**
 * Debug drawing helpers for vision tests (Node only). Images are written to VISION_DEBUG_DIR,
 * which is only set when the environment variable GTT_DEBUG_DIR is; nothing is ever written into
 * the project.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { EllipsePx, PhotoAnalysis, RgbaImage, Vec2 } from '@/core/types';
import { ellipseToRing } from '@/vision/ellipse';
import { writePng } from '../helpers/images';

/** Directory for debug images, or null when debugging is off (GTT_DEBUG_DIR not set). */
export const VISION_DEBUG_DIR: string | null = process.env.GTT_DEBUG_DIR
  ? path.join(process.env.GTT_DEBUG_DIR, 'vision')
  : null;

export type Rgb = [number, number, number];

export function cloneImage(img: RgbaImage): RgbaImage {
  return { data: new Uint8ClampedArray(img.data), width: img.width, height: img.height };
}

/** Nearest-neighbour resize (for viewing crops / small masks). */
export function scaleImage(img: RgbaImage, factor: number): RgbaImage {
  const w = Math.max(1, Math.round(img.width * factor));
  const h = Math.max(1, Math.round(img.height * factor));
  const data = new Uint8ClampedArray(w * h * 4);
  for (let j = 0; j < h; j++) {
    const sj = Math.min(img.height - 1, Math.floor(j / factor));
    for (let i = 0; i < w; i++) {
      const si = Math.min(img.width - 1, Math.floor(i / factor));
      const o = (sj * img.width + si) * 4;
      const p = (j * w + i) * 4;
      data[p] = img.data[o]!;
      data[p + 1] = img.data[o + 1]!;
      data[p + 2] = img.data[o + 2]!;
      data[p + 3] = 255;
    }
  }
  return { data, width: w, height: h };
}

export function cropImage(img: RgbaImage, x: number, y: number, w: number, h: number): RgbaImage {
  const x0 = Math.max(0, Math.min(img.width - 1, Math.round(x)));
  const y0 = Math.max(0, Math.min(img.height - 1, Math.round(y)));
  const cw = Math.max(1, Math.min(img.width - x0, Math.round(w)));
  const ch = Math.max(1, Math.min(img.height - y0, Math.round(h)));
  const data = new Uint8ClampedArray(cw * ch * 4);
  for (let j = 0; j < ch; j++) {
    data.set(img.data.subarray(((y0 + j) * img.width + x0) * 4, ((y0 + j) * img.width + x0 + cw) * 4), j * cw * 4);
  }
  return { data, width: cw, height: ch };
}

function plot(img: RgbaImage, x: number, y: number, c: Rgb, alpha = 1): void {
  const xi = Math.round(x);
  const yi = Math.round(y);
  if (xi < 0 || yi < 0 || xi >= img.width || yi >= img.height) return;
  const o = (yi * img.width + xi) * 4;
  img.data[o] = img.data[o]! * (1 - alpha) + c[0] * alpha;
  img.data[o + 1] = img.data[o + 1]! * (1 - alpha) + c[1] * alpha;
  img.data[o + 2] = img.data[o + 2]! * (1 - alpha) + c[2] * alpha;
}

/** Draw a closed polyline given in pixel-corner coordinates, scaled by `scale`, offset by `off`. */
export function drawRing(
  img: RgbaImage,
  ring: readonly Vec2[],
  color: Rgb,
  thickness = 1,
  scale = 1,
  off: Vec2 = { x: 0, y: 0 },
): void {
  const n = ring.length;
  const half = (thickness - 1) / 2;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    // pixel index of a continuous coordinate v is floor(v) = round(v - 0.5)
    const ax = (a.x - off.x) * scale - 0.5;
    const ay = (a.y - off.y) * scale - 0.5;
    const bx = (b.x - off.x) * scale - 0.5;
    const by = (b.y - off.y) * scale - 0.5;
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) * 1.5));
    for (let s = 0; s <= steps; s++) {
      const x = ax + ((bx - ax) * s) / steps;
      const y = ay + ((by - ay) * s) / steps;
      if (thickness <= 1) plot(img, x, y, color);
      else {
        for (let dy = -half; dy <= half; dy++) for (let dx = -half; dx <= half; dx++) plot(img, x + dx, y + dy, color);
      }
    }
  }
}

export function drawEllipse(
  img: RgbaImage,
  e: EllipsePx,
  color: Rgb,
  thickness = 1,
  scale = 1,
  off: Vec2 = { x: 0, y: 0 },
): void {
  drawRing(img, ellipseToRing(e, 360), color, thickness, scale, off);
}

/** Tint the pixels where `mask` (w x h, any truthy / >= 0.5 value) is set. */
export function tintMask(img: RgbaImage, mask: ArrayLike<number>, w: number, h: number, color: Rgb, alpha = 0.45): void {
  const fx = w / img.width;
  const fy = h / img.height;
  for (let j = 0; j < img.height; j++) {
    const mj = Math.min(h - 1, Math.floor((j + 0.5) * fy));
    for (let i = 0; i < img.width; i++) {
      const mi = Math.min(w - 1, Math.floor((i + 0.5) * fx));
      if (mask[mj * w + mi]! >= 0.5) {
        const o = (j * img.width + i) * 4;
        img.data[o] = img.data[o]! * (1 - alpha) + color[0] * alpha;
        img.data[o + 1] = img.data[o + 1]! * (1 - alpha) + color[1] * alpha;
        img.data[o + 2] = img.data[o + 2]! * (1 - alpha) + color[2] * alpha;
      }
    }
  }
}

/** Grey-scale rendering of a float field, mapping [lo, hi] to black..white. */
export function fieldToImage(field: ArrayLike<number>, w: number, h: number, lo: number, hi: number): RgbaImage {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const v = Math.max(0, Math.min(255, ((field[i]! - lo) / (hi - lo)) * 255));
    data[i * 4] = v;
    data[i * 4 + 1] = v;
    data[i * 4 + 2] = v;
    data[i * 4 + 3] = 255;
  }
  return { data, width: w, height: h };
}

const KIND_COLORS: Record<string, Rgb> = { tool: [0, 255, 80], noise: [255, 160, 0], coin: [255, 0, 255] };

/** The photo with every blob outline (green tools, orange noise), holes (cyan) and the coin (magenta). */
export function analysisOverlay(img: RgbaImage, analysis: PhotoAnalysis, thickness = 2): RgbaImage {
  const out = cloneImage(img);
  for (const b of analysis.blobs) {
    if (b.kind === 'coin') continue;
    drawRing(out, b.outerPx, KIND_COLORS[b.kind]!, thickness);
    for (const hole of b.holesPx) drawRing(out, hole, [0, 220, 255], thickness);
  }
  for (const c of analysis.coinCandidates.slice(1)) drawEllipse(out, c.ellipse, [255, 255, 0], 1);
  if (analysis.coin) drawEllipse(out, analysis.coin.ellipse, KIND_COLORS.coin!, thickness);
  return out;
}

/** Write a debug PNG if debugging is enabled; returns the path (or null). */
export function dumpPng(name: string, img: RgbaImage): string | null {
  if (!VISION_DEBUG_DIR) return null;
  const file = path.join(VISION_DEBUG_DIR, name);
  writePng(file, img);
  return file;
}

/** Write a JSON file next to the debug images if debugging is enabled (handy for measured numbers). */
export function dumpJson(name: string, value: unknown): void {
  if (!VISION_DEBUG_DIR) return;
  fs.mkdirSync(VISION_DEBUG_DIR, { recursive: true });
  fs.writeFileSync(path.join(VISION_DEBUG_DIR, name), JSON.stringify(value, null, 2));
}
