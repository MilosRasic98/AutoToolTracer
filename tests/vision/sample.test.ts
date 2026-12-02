/**
 * End-to-end checks on the bundled sample photo: Knipex 78 61 125 flush cutters (125 mm nominal)
 * next to a Serbian 10 RSD coin (26.0 mm) on light wood with a strong lighting gradient (the top
 * of the photo is half as bright as the bottom) and shadows right next to the tool. The coin has
 * almost the colour of the wood. A deliberately imperfect, hand-held close-up without EXIF.
 * Set GTT_DEBUG_DIR to get overlay PNGs (vision/sample-*.png) and the measured numbers.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_SEG_PARAMS } from '@/core/defaults';
import { minAreaRect, pointInRing, signedArea } from '@/core/geometry2d';
import type { PhotoAnalysis, RgbaImage } from '@/core/types';
import {
  analyzePhoto,
  blobToOutline,
  computeCalibration,
  estimateCameraTiltDeg,
  refineCoinAt,
  tiltRectificationWeight,
  type AnalysisDebug,
} from '@/vision';
import { loadRgbaImage, SAMPLE_PHOTO_PATH } from '../helpers/images';
import { analysisOverlay, cloneImage, cropImage, drawEllipse, dumpJson, dumpPng, fieldToImage, scaleImage, tintMask } from './overlay';

let img: RgbaImage;
let analysis: PhotoAnalysis;
const debug: AnalysisDebug = {};

beforeAll(async () => {
  img = loadRgbaImage(SAMPLE_PHOTO_PATH);
  analysis = await analyzePhoto(img, { ...DEFAULT_SEG_PARAMS }, [], { debug });
});

describe('sample photo', () => {
  it('writes debug overlays (only with GTT_DEBUG_DIR)', () => {
    const overlay = analysisOverlay(img, analysis, 2);
    dumpPng('sample-overlay.png', overlay);
    if (debug.work && debug.stages && debug.score && debug.background) {
      const { w, h } = debug.work;
      dumpPng('sample-score.png', fieldToImage(debug.score, w, h, 0, 3));
      dumpPng('sample-bgL.png', fieldToImage(debug.background.L0, w, h, 0, 100));
      const ratio = new Float32Array(w * h);
      for (let i = 0; i < w * h; i++) ratio[i] = debug.work.L[i]! / Math.max(1, debug.background.L0[i]!);
      dumpPng('sample-Lratio.png', fieldToImage(ratio, w, h, 0, 1.2));
      const m = cloneImage(img);
      if (debug.stages.raw) tintMask(m, debug.stages.raw, w, h, [255, 0, 0], 0.5);
      dumpPng('sample-mask-raw.png', m);
      const m2 = cloneImage(img);
      if (debug.stages.field) tintMask(m2, debug.stages.field, w, h, [0, 120, 255], 0.5);
      dumpPng('sample-mask-final.png', m2);
    }
    if (analysis.coin) {
      const e = analysis.coin.ellipse;
      const pad = e.rx * 1.35;
      const off = { x: Math.round(e.cx - pad), y: Math.round(e.cy - pad) };
      const crop = scaleImage(cropImage(img, off.x, off.y, 2 * pad, 2 * pad), 4);
      drawEllipse(crop, e, [255, 0, 255], 1, 4, off);
      dumpPng('sample-coin.png', crop);
    }
    dumpJson('sample-analysis.json', {
      coin: analysis.coin,
      candidates: analysis.coinCandidates.map((c) => ({ ...c.ellipse, score: c.score })),
      blobs: analysis.blobs.map((b) => ({ id: b.id, kind: b.kind, area: Math.round(b.areaPx), bbox: b.bboxPx, n: b.outerPx.length, holes: b.holesPx.length, border: b.touchesBorder })),
      warnings: analysis.warnings,
      elapsedMs: analysis.elapsedMs,
      timings: debug.timings,
      noise: debug.background && { sigmaL: debug.background.sigmaL, sigmaC: debug.background.sigmaC, table: debug.background.tableFraction },
    });
    expect(true).toBe(true);
  });

  it('finds the coin: the rim of its top face, to a fraction of a pixel', () => {
    expect(analysis.coin).not.toBeNull();
    const e = analysis.coin!.ellipse;
    // The reference values were checked by eye on a 6x overlay (GTT_DEBUG_DIR: sample-coin.png):
    // the ellipse runs along the rim of the top face; the reeded side wall, visible on the side
    // facing the photo centre, and the shadow lie outside it.
    expect(Math.abs(e.cx - 1181.6)).toBeLessThan(1.5);
    expect(Math.abs(e.cy - 1431.5)).toBeLessThan(1.5);
    expect(e.rx).toBeGreaterThan(114.3);
    expect(e.rx).toBeLessThan(115.1);
    expect(e.ry).toBeGreaterThan(112.6);
    expect(e.ry).toBeLessThan(113.4);
    expect(analysis.coin!.score).toBeGreaterThan(0.8);
    expect(analysis.coinCandidates[0]).toEqual(analysis.coin);
    // nothing else in the photo competes with it
    for (const c of analysis.coinCandidates.slice(1)) expect(c.score).toBeLessThan(0.5 * analysis.coin!.score);
  });

  it('segments the pliers as one tool, tight to the outline, and never offers the coin as a tool', () => {
    const tools = analysis.blobs.filter((b) => b.kind === 'tool');
    expect(tools.length).toBe(1);
    expect(analysis.blobs.filter((b) => b.kind === 'coin').length).toBe(1);
    expect(analysis.blobs.filter((b) => b.kind === 'noise').length).toBe(0);
    const tool = tools[0]!;
    expect(tool.id).toBe('b1');
    expect(tool.touchesBorder).toBe(false);
    expect(tool.holesPx.length).toBe(0);
    // extent of the pliers in the photo (read off the photo; +-4 px)
    const b = tool.bboxPx;
    expect(Math.abs(b.x - 185)).toBeLessThan(4);
    expect(Math.abs(b.x + b.w - 1356)).toBeLessThan(4);
    expect(Math.abs(b.y - 467)).toBeLessThan(4);
    expect(Math.abs(b.y + b.h - 1181)).toBeLessThan(4);
    // The shadows are NOT part of it. Probes in photo px, all on bare (shadowed) table:
    const outside: [number, number][] = [
      [700, 560], // soft shadow above-left of the upper handle
      [900, 930], // dark shadow right above the lower handle
      [1100, 985],
      [1000, 850], // table between the handles
      [240, 852], // gap between the jaws
      [560, 640], // shadow of the upper handle near the joint
    ];
    for (const [x, y] of outside) expect(pointInRing({ x, y }, tool.outerPx), `shadow / table at ${x},${y}`).toBe(false);
    // ... and the tool is all there. Probes on the tool:
    const inside: [number, number][] = [
      [250, 885], // lower jaw
      [240, 812], // upper jaw
      [355, 845], // pivot bolt (grey, the colour of a shadow)
      [500, 790], // dark steel arm
      [620, 700], // black rubber of the upper handle
      [1000, 600], // grey-blue part of the upper handle
      [1300, 520],
      [900, 1010], // lower handle
      [1320, 1150], // black end of the lower handle
    ];
    for (const [x, y] of inside) expect(pointInRing({ x, y }, tool.outerPx), `tool at ${x},${y}`).toBe(true);
    // area of the outline (px^2), stable to about 1 %
    expect(Math.abs(tool.areaPx / 235800 - 1)).toBeLessThan(0.01);
    // no tool blob overlaps the coin
    const e = analysis.coin!.ellipse;
    for (const p of tool.outerPx) expect(Math.hypot(p.x - e.cx, p.y - e.cy)).toBeGreaterThan(e.rx);
    expect(analysis.warnings).toEqual([]);
  });

  it('measures what the photo supports: 26 mm coin -> 0.114 mm/px -> arms of about 137 mm', () => {
    // Jaw tip to handle end of each arm, in px. The arms cross at the joint: the upper jaw belongs
    // to the lower handle and vice versa.
    const tool = analysis.blobs.find((b) => b.kind === 'tool')!;
    const pts = tool.outerPx;
    const tipOf = (upper: boolean) => pts.filter((p) => p.x < 400 && (upper ? p.y < 848 : p.y > 852)).reduce((a, b) => (b.x < a.x ? b : a));
    const farthestFrom = (from: { x: number; y: number }, upperHandle: boolean) =>
      Math.max(...pts.filter((p) => p.x > 1100 && (upperHandle ? p.y < 800 : p.y > 800)).map((p) => Math.hypot(p.x - from.x, p.y - from.y)));
    const armA = farthestFrom(tipOf(true), false); // upper jaw -> lower handle
    const armB = farthestFrom(tipOf(false), true); // lower jaw -> upper handle
    const cal = computeCalibration(analysis.coin!.ellipse, 26, { imageSize: analysis.size });
    const { outline, holes, pxToLocal } = blobToOutline(tool, cal);
    const rect = minAreaRect(outline);
    dumpJson('sample-scale.json', {
      armPx: [armA, armB],
      mmPerPx: cal.mmPerPx,
      armMm: [armA * cal.mmPerPx, armB * cal.mmPerPx],
      flatteningPct: (1 - cal.ellipse.ry / cal.ellipse.rx) * 100,
      rawTiltDeg: cal.tiltDeg,
      estimatedCameraTiltDeg: estimateCameraTiltDeg(cal.ellipse, analysis.size),
      rectificationWeight: tiltRectificationWeight(cal.ellipse, 'auto', { imageSize: analysis.size }),
      minAreaRectMm: { w: rect.w, h: rect.h },
      outlineVertices: outline.length,
    });
    // Both arms are about 1210 px long in the photo (a hand measurement on the image gives 1207).
    expect(Math.abs(armA - 1210)).toBeLessThan(6);
    expect(Math.abs(armB - 1210)).toBeLessThan(6);
    // The coin is 229 px across its long axis, 226 across the short one: 26 mm / 227.7 px.
    expect(Math.abs(cal.mmPerPx / 0.1135 - 1)).toBeLessThan(0.012);
    // Hence about 137 mm per arm. That is NOT the nominal 125 mm of a Knipex 78 61 125, and it
    // is not a defect of the detection: the photo itself has the pliers 5.28 coin diameters long
    // (1207 px / 228.6 px). It is a hand-held close-up without EXIF: the tool stands 10 mm proud
    // of the table (parallax), and the camera height and tilt are unknown. A single coin on the
    // table cannot correct for that; the app offers a per-tool "real length" override instead.
    for (const arm of [armA, armB]) {
      const mm = arm * cal.mmPerPx;
      expect(mm).toBeGreaterThan(134);
      expect(mm).toBeLessThan(141);
    }
    // The coin is 1.5 % flatter one way. For a coin this far from the photo centre that is what
    // about 2 degrees of camera tilt do (acos alone would claim 10): no rectification, no warning.
    expect(tiltRectificationWeight(cal.ellipse, 'auto', { imageSize: analysis.size })).toBe(0);
    expect(tiltRectificationWeight(cal.ellipse)).toBe(0);
    expect(estimateCameraTiltDeg(cal.ellipse, analysis.size)).toBeLessThan(4);
    expect(analysis.warnings.some((w) => /angle|oval|tilt/i.test(w))).toBe(false);
    // outline bookkeeping: CCW outer in mm (y up), mirrored px -> local transform
    expect(signedArea(outline)).toBeGreaterThan(0);
    expect(holes.length).toBe(0);
    expect(pxToLocal[0] * pxToLocal[3] - pxToLocal[1] * pxToLocal[2]).toBeLessThan(0);
    expect(Math.abs(rect.w * rect.h) > 0).toBe(true);
  });

  it('at half and a third of the resolution the coin is within 1.5 % and flagged, or not offered as certain', async () => {
    // Area-average downscale. At 2x the coin is 114 px across and its outer edge merges, along
    // the top and the bottom, with the bevel line 3 - 4 full-res px inside it: the fit comes out
    // 1.1 % small (it was 9 % small, on the rim's inner edge, with a score of 0.80). At 3x
    // (76 px) there is no telling the rings apart; whatever is returned must be marked a guess.
    const down = (k: number): RgbaImage => {
      const w = Math.floor(img.width / k);
      const h = Math.floor(img.height / k);
      const d = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++)
          for (let c = 0; c < 4; c++) {
            let s = 0;
            for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) s += img.data[((y * k + j) * img.width + x * k + i) * 4 + c]!;
            d[(y * w + x) * 4 + c] = Math.round(s / (k * k));
          }
      return { data: d, width: w, height: h };
    };
    const ref = analysis.coin!.ellipse;
    const flagged = (a: PhotoAnalysis): boolean => a.coin!.score < 0.5 && a.warnings.some((w) => /low-confidence/.test(w));
    const half = await analyzePhoto(down(2), { ...DEFAULT_SEG_PARAMS });
    expect(half.coin).not.toBeNull();
    const errHalf = Math.abs((half.coin!.ellipse.rx + half.coin!.ellipse.ry) / (ref.rx + ref.ry) * 2 - 1);
    expect(errHalf).toBeLessThan(0.015);
    expect(flagged(half)).toBe(true);
    expect(half.warnings.some((w) => /px across/.test(w))).toBe(true);
    // the tool itself is found just the same
    const toolHalf = half.blobs.filter((b) => b.kind === 'tool');
    expect(toolHalf.length).toBe(1);
    expect(Math.abs((toolHalf[0]!.areaPx * 4) / 235800 - 1)).toBeLessThan(0.02);
    const third = await analyzePhoto(down(3), { ...DEFAULT_SEG_PARAMS });
    if (third.coin) expect(flagged(third)).toBe(true);
    else expect(third.warnings.some((w) => /click the coin/i.test(w))).toBe(true);
  });

  it('refineCoinAt recovers the coin from rough guesses', async () => {
    const ref = analysis.coin!.ellipse;
    for (const guess of [
      { cx: 1181, cy: 1431, r: 113 },
      { cx: 1150, cy: 1460, r: 80 },
      { cx: 1210, cy: 1400, r: 170 },
      { cx: 1230, cy: 1431, r: 60 },
    ]) {
      const c = await refineCoinAt(img, guess);
      expect(c, JSON.stringify(guess)).not.toBeNull();
      expect(Math.abs(c!.ellipse.cx - ref.cx), JSON.stringify(guess)).toBeLessThan(1);
      expect(Math.abs(c!.ellipse.cy - ref.cy), JSON.stringify(guess)).toBeLessThan(1);
      expect(Math.abs(c!.ellipse.rx - ref.rx), JSON.stringify(guess)).toBeLessThan(1);
      expect(Math.abs(c!.ellipse.ry - ref.ry), JSON.stringify(guess)).toBeLessThan(1);
    }
    // the pivot bolt is round but part of the tool: clicking it returns the bolt, with a low score
    const bolt = await refineCoinAt(img, { cx: 355, cy: 845, r: 30 });
    if (bolt) expect(bolt.ellipse.rx).toBeLessThan(50);
    // nothing coin-like on bare wood
    expect(await refineCoinAt(img, { cx: 400, cy: 1700, r: 100 })).toBeNull();
  });

  it('is fast, and faster still when only a slider moved', async () => {
    // (Node on a laptop; the first call includes building the session and finding the coin)
    expect(analysis.elapsedMs).toBeLessThan(4000);
    const t0 = performance.now();
    const again = await analyzePhoto(img, { ...DEFAULT_SEG_PARAMS, sensitivity: 0.55 });
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(again.blobs.filter((b) => b.kind === 'tool').length).toBe(1);
    expect(again.coin).toEqual(analysis.coin);
  });
});
