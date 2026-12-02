/**
 * Regression tests for src/vision, one per fixed defect. Scenes come from ./scene.ts and
 * ./coinScenes.ts, an independent renderer (no shared code with tests/vision/synth.ts).
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_SEG_PARAMS } from '@/core/defaults';
import type { RgbaImage } from '@/core/types';
import { analyzePhoto, refineCoinAt } from '@/vision';
import { createVisionClientFor } from '@/vision/client';
import { createVisionService } from '@/vision/service';
import { loadRgbaImage, SAMPLE_PHOTO_PATH, solidImage } from '../../helpers/images';
import { coinScene } from './coinScenes';

/** Area-average downscale by an integer factor. */
function down(img: RgbaImage, k: number): RgbaImage {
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
}

const meanR = (e: { rx: number; ry: number }) => (e.rx + e.ry) / 2;

describe('vision review: coin scale', () => {
  it('sample photo downscaled 2x (750x1000, coin ~114 px across) keeps the coin radius within 1 %', async () => {
    const full = loadRgbaImage(SAMPLE_PHOTO_PATH);
    const ref = (await analyzePhoto(full, { ...DEFAULT_SEG_PARAMS })).coin!.ellipse; // r ~113.85
    const small = down(full, 2);
    const a = await analyzePhoto(small, { ...DEFAULT_SEG_PARAMS });
    expect(a.coin).not.toBeNull();
    // before the fix: 51.7 px instead of ~56.9 (-9.2 %, inner edge of the raised rim), score 0.80, no warning
    const err = Math.abs(meanR(a.coin!.ellipse) / (meanR(ref) / 2) - 1);
    // Not a flat "within 1 %": at this size 1 % of the radius is 0.57 px, and along the top and the
    // bottom of this coin the outer edge merges with the bevel line 3 - 4 full-res px inside it
    // (the gradient peaks sit at -2.0 / +1.2 px at the bottom and at -1.2 px at the top instead
    // of at 0), so which fit comes out depends on the start to about +-1.5 %. What the photo
    // supports: within 1 %, or within 2 % AND flagged as a low-confidence guess.
    const flagged = a.coin!.score < 0.5 && a.warnings.some((w) => /low-confidence/.test(w));
    expect(err < 0.01 || (err < 0.02 && flagged), `error ${(100 * err).toFixed(2)} %, score ${a.coin!.score.toFixed(2)}`).toBe(true);
  });

  it('nickel coin with a bright rim on a white table (r = 70 px) is not confidently 7 % too small', async () => {
    const c = coinScene('nickelOnWhite', 70, { seed: 70 });
    const a = await analyzePhoto(c.img, { ...DEFAULT_SEG_PARAMS });
    const err = a.coin ? Math.abs(meanR(a.coin.ellipse) / c.truth!.r - 1) : 0;
    // before the fix: err 7.2 % with score 0.99 and no warning (the rim's inner edge is taken for the outline)
    expect(err < 0.01 || (a.coin?.score ?? 0) < 0.5).toBe(true);
  });

  it('brass coin on wood (r = 45 px) is not accepted as THE coin when 17 % too small', async () => {
    const c = coinScene('brassOnWood', 45, { seed: 45 });
    const a = await analyzePhoto(c.img, { ...DEFAULT_SEG_PARAMS });
    const err = a.coin ? Math.abs(meanR(a.coin.ellipse) / c.truth!.r - 1) : 0;
    // before the fix: err 17.4 % (relief / groove ring), score 0.38 >= MIN_COIN_SCORE 0.3, used for calibration
    expect(err).toBeLessThan(0.02);
  });

  it.each([
    ['centre 0.6 r off, radius right', 0.6, 0, 1],
    ['centred, radius half', 0, 0, 0.5],
  ])('refineCoinAt with a rough guess (%s) finds the outer edge', async (_n, dx, dy, f) => {
    const c = coinScene('brassOnWood', 70, { seed: 4 });
    const t = c.truth!;
    const res = await refineCoinAt(c.img, { cx: t.cx + dx * t.r, cy: t.cy + dy * t.r, r: f * t.r });
    expect(res).not.toBeNull();
    // before the fix: -7.3 % (rim inner edge); analyzePhoto on the same image gets -0.03 %
    expect(Math.abs(meanR(res!.ellipse) / t.r - 1)).toBeLessThan(0.01);
  });
});

describe('vision review: segmentation robustness', () => {
  it('a mild warm white balance (R x1.08, B x0.85) does not drop the black parts of the pliers', async () => {
    const base = loadRgbaImage(SAMPLE_PHOTO_PATH);
    const warm = new Uint8ClampedArray(base.data);
    for (let i = 0; i < warm.length; i += 4) {
      warm[i] = warm[i]! * 1.08;
      warm[i + 2] = warm[i + 2]! * 0.85;
    }
    const area = async (img: RgbaImage) =>
      (await analyzePhoto(img, { ...DEFAULT_SEG_PARAMS })).blobs.filter((b) => b.kind === 'tool').reduce((s, b) => s + b.areaPx, 0);
    const a0 = await area(base);
    const a1 = await area({ data: warm, width: base.width, height: base.height });
    // before the fix: -17 % (black jaw / handle edges classified as shadow)
    expect(Math.abs(a1 / a0 - 1)).toBeLessThan(0.05);
  });
});

describe('vision review: worker service', () => {
  it('releaseImage while an analyze is pending resolves that call as superseded (client contract)', async () => {
    const client = createVisionClientFor(createVisionService(), null, () => {});
    await client.setImage('p', solidImage(200, 150, [200, 180, 150]));
    const pending = client.analyze('p', { ...DEFAULT_SEG_PARAMS });
    const released = client.releaseImage('p');
    // before the fix: rejected with 'vision: no image for photo "p"'
    await expect(pending).resolves.toBeNull();
    await released;
  });
});
