/**
 * Vision pipeline against synthetic scenes with exact ground truth (see ./synth.ts).
 *
 * One photo cannot tell a robust algorithm from an overfitted one, so everything here runs on
 * generated scenes: four kinds of table, tools in dark / coloured / shaded-metal materials with
 * soft shadows, a thick coin seen through a real perspective camera, optics blur and noise.
 *
 * Set GTT_DEBUG_DIR to get overlay PNGs of every scene (blue = ground-truth coin outline).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_SEG_PARAMS } from '@/core/defaults';
import { applyAffine, minAreaRect, signedArea } from '@/core/geometry2d';
import type { DetectedBlob, MaskStroke, PhotoAnalysis, RgbaImage, SegmentationParams } from '@/core/types';
import {
  analyzePhoto,
  blobToOutline,
  computeCalibration,
  estimateCameraTiltDeg,
  matchBlob,
  refineCoinAt,
  tiltRectificationWeight,
  type AnalysisDebug,
  type CalibrationOptions,
} from '@/vision';
import { pointInEllipse } from '@/vision/ellipse';
import { rasterizeRings } from '@/vision/raster';
import { analysisOverlay, drawEllipse, dumpJson, dumpPng } from './overlay';
import { coverageIoU, randomScene, renderScene, type Scene, type SceneSpec } from './synth';

const PARAMS: SegmentationParams = { ...DEFAULT_SEG_PARAMS };

function blobCoverage(blob: DetectedBlob, img: RgbaImage): Float32Array {
  return rasterizeRings([blob.outerPx, ...blob.holesPx], img.width, img.height, 3);
}

/** Best IoU of each ground-truth tool against the detected non-coin blobs. */
function matchTools(scene: Scene, analysis: PhotoAnalysis): { iou: number; blob: DetectedBlob | null }[] {
  const covs = analysis.blobs.filter((b) => b.kind !== 'coin').map((b) => ({ b, cov: blobCoverage(b, scene.image) }));
  return scene.tools.map((t) => {
    let best = 0;
    let blob: DetectedBlob | null = null;
    for (const c of covs) {
      const iou = coverageIoU(c.cov, t.coverage);
      if (iou > best) {
        best = iou;
        blob = c.b;
      }
    }
    return { iou: best, blob };
  });
}

function overlay(name: string, scene: Scene, analysis: PhotoAnalysis): void {
  const ov = analysisOverlay(scene.image, analysis, 1);
  if (scene.coinEllipse) drawEllipse(ov, scene.coinEllipse, [0, 0, 255], 1);
  dumpPng(name, ov);
}

/** A fresh copy, so that the per-image session cache of `analyzePhoto` is not hit. */
function copyOf(img: RgbaImage): RgbaImage {
  return { data: new Uint8ClampedArray(img.data), width: img.width, height: img.height };
}

function toolArea(a: PhotoAnalysis): number {
  let s = 0;
  for (const b of a.blobs) if (b.kind !== 'coin') s += b.areaPx;
  return s;
}

// ---------------------------------------------------------------------------------------------

describe('synthetic scenes: a spread of seeds', () => {
  const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
  const runs: { scene: Scene; analysis: PhotoAnalysis; ms: number }[] = [];

  beforeAll(async () => {
    for (const seed of SEEDS) {
      const scene = renderScene(randomScene(seed, { width: 1200, height: 1600 }));
      const t0 = performance.now();
      const analysis = await analyzePhoto(scene.image, PARAMS);
      runs.push({ scene, analysis, ms: performance.now() - t0 });
      overlay(`synth-seed-${seed}.png`, scene, analysis);
    }
    dumpJson(
      'synth-seeds.json',
      runs.map((r) => ({
        seed: r.scene.spec.seed,
        background: r.scene.spec.background,
        coin: r.scene.spec.coin!.metal,
        coinRadiusPx: r.scene.coinEllipse!.rx,
        radiusErrorPct: r.analysis.coin
          ? ((r.analysis.coin.ellipse.rx + r.analysis.coin.ellipse.ry) / (2 * r.scene.coinEllipse!.rx) - 1) * 100
          : null,
        score: r.analysis.coin?.score,
        tools: matchTools(r.scene, r.analysis).map((m, i) => `${r.scene.tools[i]!.spec.kind}/${r.scene.tools[i]!.spec.material} ${m.iou.toFixed(4)}`),
        ms: Math.round(r.ms),
        warnings: r.analysis.warnings,
      })),
    );
  });

  it('finds the coin in every scene, right on the true outline', () => {
    for (const { scene, analysis } of runs) {
      const label = `seed ${scene.spec.seed}`;
      expect(analysis.coin, label).not.toBeNull();
      const e = analysis.coin!.ellipse;
      const gt = scene.coinEllipse!;
      expect(Math.hypot(e.cx - gt.cx, e.cy - gt.cy), label).toBeLessThan(3);
      expect(analysis.coin!.score, label).toBeGreaterThan(0.5);
      expect(analysis.coinCandidates[0], label).toEqual(analysis.coin);
      expect(e.rx, label).toBeGreaterThanOrEqual(e.ry);
    }
  });

  it('measures the scale: typically to 0.1 %, never worse than 0.8 %', () => {
    // error of the mm/px that a calibration on the detected coin gives, against the truth
    const errors = runs.map(({ scene, analysis }) => {
      const cal = computeCalibration(analysis.coin!.ellipse, scene.spec.coin!.diameterMm);
      return Math.abs(cal.mmPerPx / scene.mmPerPx - 1);
    });
    const sorted = errors.slice().sort((p, q) => p - q);
    expect(sorted[Math.floor(sorted.length / 2)]).toBeLessThan(0.002);
    expect(sorted[sorted.length - 1]).toBeLessThan(0.008);
    // the camera is not tilted here: the ellipses must be near-circular and left unrectified
    for (const { analysis } of runs) {
      expect(analysis.coin!.ellipse.ry / analysis.coin!.ellipse.rx).toBeGreaterThan(0.975);
    }
  });

  it('outlines hug the tools: IoU >= 0.98 (>= 0.96 for the 4 mm hex key), median above 0.991', () => {
    const all: number[] = [];
    for (const { scene, analysis } of runs) {
      const matches = matchTools(scene, analysis);
      matches.forEach((m, i) => {
        const tool = scene.tools[i]!.spec;
        const label = `seed ${scene.spec.seed} ${tool.kind}/${tool.material}`;
        expect(m.blob, label).not.toBeNull();
        expect(m.blob!.kind, label).toBe('tool');
        expect(m.blob!.touchesBorder, label).toBe(false);
        expect(m.iou, label).toBeGreaterThan(tool.kind === 'hexkey' ? 0.96 : 0.98);
        all.push(m.iou);
      });
      // exactly one tool blob per tool, nothing else offered as a tool
      expect(analysis.blobs.filter((b) => b.kind === 'tool').length, `seed ${scene.spec.seed}`).toBe(scene.tools.length);
    }
    all.sort((p, q) => p - q);
    expect(all[Math.floor(all.length / 2)]).toBeGreaterThan(0.991);
  });

  it('keeps the ring end of the wrench as a hole and reports sane blob geometry', () => {
    let wrenches = 0;
    for (const { scene, analysis } of runs) {
      const matches = matchTools(scene, analysis);
      matches.forEach((m, i) => {
        const b = m.blob!;
        // positive shoelace area for outers, negative for holes (see vision/index.ts)
        expect(signedArea(b.outerPx)).toBeGreaterThan(0);
        for (const hole of b.holesPx) expect(signedArea(hole)).toBeLessThan(0);
        expect(Math.abs(b.areaPx / scene.tools[i]!.areaPx - 1), `seed ${scene.spec.seed} ${scene.tools[i]!.spec.kind}`).toBeLessThan(scene.tools[i]!.spec.kind === 'hexkey' ? 0.035 : 0.015);
        expect(b.centroidPx.x).toBeGreaterThan(b.bboxPx.x);
        expect(b.centroidPx.x).toBeLessThan(b.bboxPx.x + b.bboxPx.w);
        if (scene.tools[i]!.spec.kind === 'wrench') {
          wrenches++;
          expect(b.holesPx.length).toBe(1);
        } else {
          expect(b.holesPx.length).toBe(0);
        }
      });
    }
    expect(wrenches).toBeGreaterThan(0);
  });

  it('never offers the coin as a tool', () => {
    for (const { scene, analysis } of runs) {
      const coins = analysis.blobs.filter((b) => b.kind === 'coin');
      expect(coins.length).toBe(1);
      expect(coins[0]!.id).toBe('coin');
      const e = analysis.coin!.ellipse;
      for (const b of analysis.blobs) {
        if (b.kind === 'coin') continue;
        for (const p of b.outerPx) expect(pointInEllipse(e, p.x, p.y, 0.98), `seed ${scene.spec.seed} ${b.id}`).toBe(false);
      }
      expect(new Set(analysis.blobs.map((b) => b.id)).size).toBe(analysis.blobs.length);
      expect(analysis.warnings.some((w) => /coin/i.test(w) && /not|no coin/i.test(w))).toBe(false);
    }
  });

  it('is fast enough', () => {
    // ~2 MP scenes; a 12 MP photo costs about the same (work is done at <= 1400 px, see sample test)
    for (const { ms } of runs) expect(ms).toBeLessThan(4000);
  });
});

// ---------------------------------------------------------------------------------------------

describe('camera tilt', () => {
  const BLOCK = { w: 64, h: 28 };
  const SIZE = { width: 900, height: 1200 };

  function tiltScene(tiltDeg: number, cameraDistanceMm: number | undefined, seed: number, extra: Partial<SceneSpec> = {}): SceneSpec {
    return {
      seed,
      ...SIZE,
      pxPerMm: 6,
      tiltDeg,
      tiltAxisDeg: 35,
      cameraDistanceMm,
      background: 'bench',
      tools: [{ kind: 'block', material: 'red', x: 8, y: 22, rotationDeg: 20, blockW: BLOCK.w, blockH: BLOCK.h }],
      coin: { x: -22, y: -34, diameterMm: 26, thicknessMm: 0, metal: 'brass' },
      shadowOffsetMm: { x: 2, y: -2 },
      shadowSoftMm: 2,
      shadowStrength: 0.3,
      lightGradient: 0.2,
      noiseSigma: 2,
      blurSigma: 0.7,
      ...extra,
    };
  }

  /** Block size and coin-to-block distance (mm) as measured through a calibration on the coin. */
  function measure(scene: Scene, analysis: PhotoAnalysis, opts: CalibrationOptions) {
    const spec = scene.spec;
    const cal = computeCalibration(analysis.coin!.ellipse, 26, opts);
    const tool = analysis.blobs.find((b) => b.kind === 'tool')!;
    const { outline } = blobToOutline(tool, cal);
    const rect = minAreaRect(outline);
    const c = applyAffine(cal.pxToMm, tool.centroidPx);
    const trueDist = Math.hypot(spec.tools[0]!.x - spec.coin!.x, spec.tools[0]!.y - spec.coin!.y);
    const errW = rect.w / spec.tools[0]!.blockW! - 1;
    const errH = rect.h / spec.tools[0]!.blockH! - 1;
    const errD = Math.hypot(c.x, c.y) / trueDist - 1;
    return { cal, errW, errH, errD, worst: Math.max(Math.abs(errW), Math.abs(errH), Math.abs(errD)) };
  }

  async function shoot(spec: SceneSpec) {
    const scene = renderScene(spec);
    const analysis = await analyzePhoto(scene.image, PARAMS);
    overlay(`synth-tilt-${spec.tiltDeg}-${spec.cameraDistanceMm ?? 'ortho'}.png`, scene, analysis);
    expect(analysis.coin).not.toBeNull();
    expect(analysis.blobs.filter((b) => b.kind === 'tool').length).toBe(1);
    return { scene, analysis };
  }

  it('distant camera (pure affine tilt of 12 and 15 degrees): the coin gives the tilt, rectification the sizes', async () => {
    for (const tilt of [12, 15]) {
      const { scene, analysis } = await shoot(tiltScene(tilt, undefined, 100 + tilt));
      const e = analysis.coin!.ellipse;
      // the measured ellipse: axis ratio cos(tilt), minor axis across the tilt axis
      expect(Math.abs((Math.acos(e.ry / e.rx) * 180) / Math.PI - tilt), `tilt ${tilt}`).toBeLessThan(1.2);
      const m = measure(scene, analysis, { tilt: 'always' });
      expect(Math.abs(m.errW), `tilt ${tilt} width ${m.errW}`).toBeLessThan(0.01);
      expect(Math.abs(m.errH), `tilt ${tilt} height ${m.errH}`).toBeLessThan(0.015);
      expect(Math.abs(m.errD), `tilt ${tilt} distance ${m.errD}`).toBeLessThan(0.01);
      expect(Math.abs(m.cal.mmPerPx * 6 - 1), `tilt ${tilt} scale`).toBeLessThan(0.006);
      // 'auto' does the same once it knows that the lens is long (the coin is then seen almost
      // on-axis wherever it is in the frame, so only tilt can have flattened it)
      const tele = { imageSize: SIZE, focalLength35mm: 400 };
      expect(tiltRectificationWeight(e, 'auto', tele), `tilt ${tilt}`).toBeGreaterThan(tilt >= 15 ? 0.99 : 0.6);
      expect(measure(scene, analysis, tele).worst, `tilt ${tilt} auto, long lens`).toBeLessThan(0.012);
      // without rectification the same photo is visibly wrong (so the checks above are not vacuous)
      expect(measure(scene, analysis, { tilt: 'never' }).worst, `tilt ${tilt} never`).toBeGreaterThan(0.009);
    }
  });

  it('leaves a straight-down photo alone: no rectification, no warning, sizes right', async () => {
    const { scene, analysis } = await shoot(tiltScene(0, 400, 120));
    const e = analysis.coin!.ellipse;
    expect(tiltRectificationWeight(e)).toBe(0);
    expect(tiltRectificationWeight(e, 'auto', { imageSize: SIZE })).toBe(0);
    expect(measure(scene, analysis, {}).worst).toBeLessThan(0.012);
    expect(analysis.warnings.some((w) => /angle|oval|tilt/i.test(w))).toBe(false);
  });

  it("close-up, 5 degrees of tilt, coin off to the side: the coin looks 'tilted by 15 degrees', and 'auto' knows better", async () => {
    // Camera 200 mm above the table, 5 degrees off vertical, about an axis that points from the
    // photo centre to the coin: the coin is neither nearer nor further than the centre, its
    // image is just sheared. The block lies in the middle of the photo, where a 5 degree tilt
    // distorts next to nothing, with its long side along the coin's minor axis (worst case for
    // a rectification that stretches the whole photo along that axis).
    const coin = { x: 46, y: -62 };
    const make = (blockRotationDeg: number): SceneSpec =>
      tiltScene(5, 200, 150, {
        tiltAxisDeg: (Math.atan2(coin.y, coin.x) * 180) / Math.PI,
        tools: [{ kind: 'block', material: 'red', x: 0, y: 0, rotationDeg: blockRotationDeg, blockW: BLOCK.w, blockH: BLOCK.h }],
        coin: { ...coin, diameterMm: 26, thicknessMm: 0, metal: 'brass' },
      });
    const gt = renderScene({ ...make(0), width: 90, height: 120, pxPerMm: 0.6 }).coinEllipse!; // geometry only
    const minorAxisDegInTable = -((gt.angleRad * 180) / Math.PI + 90); // px frame is y down
    const { scene, analysis } = await shoot(make(minorAxisDegInTable));
    const e = analysis.coin!.ellipse;
    // ground truth: perspective flattens the off-centre coin by about tilt * tan(off-axis angle)
    const trueFlattening = 1 - scene.coinEllipse!.ry / scene.coinEllipse!.rx;
    expect(trueFlattening).toBeGreaterThan(0.03);
    expect(Math.abs(1 - e.ry / e.rx - trueFlattening)).toBeLessThan(0.006);
    // acos(ry / rx) would call this 14+ degrees ...
    const cal = computeCalibration(e, 26, { imageSize: SIZE });
    expect(cal.tiltDeg).toBeGreaterThan(14);
    // ... the position-aware estimate recovers the true 5 (the scene's lens: f = 6 px/mm * 200 mm)
    const focal35 = ((6 * 200) / Math.hypot(SIZE.width, SIZE.height)) * 43.27;
    expect(Math.abs(estimateCameraTiltDeg(e, SIZE, focal35) - 5)).toBeLessThan(1);
    // and 'auto' leaves the photo (all but) alone, with or without knowing the lens; no warning
    expect(tiltRectificationWeight(e, 'auto', { imageSize: SIZE, focalLength35mm: focal35 })).toBeLessThan(0.05);
    expect(tiltRectificationWeight(e, 'auto', { imageSize: SIZE })).toBe(0);
    expect(analysis.warnings.some((w) => /angle|oval|tilt/i.test(w))).toBe(false);
    // That is the right call: stretching the whole photo by the coin's rx / ry makes the block
    // in the middle too long by half the coin's flattening; as a circle the coin measures it right.
    const auto = measure(scene, analysis, { imageSize: SIZE });
    const always = measure(scene, analysis, { tilt: 'always' });
    expect(Math.abs(auto.errW)).toBeLessThan(0.008);
    expect(always.errW).toBeGreaterThan(0.012);
    expect(always.errW).toBeLessThan(0.5 * trueFlattening + 0.008);
  });

  it('warns about a clearly oval coin, in cautious words, and rectifies it', async () => {
    const { scene, analysis } = await shoot(tiltScene(28, undefined, 140));
    const e = analysis.coin!.ellipse;
    expect(Math.abs((Math.acos(e.ry / e.rx) * 180) / Math.PI - 28)).toBeLessThan(2);
    expect(tiltRectificationWeight(e, 'auto', { imageSize: SIZE })).toBe(1);
    expect(tiltRectificationWeight(e)).toBe(1);
    const warning = analysis.warnings.find((w) => /oval/i.test(w))!;
    expect(warning).toMatch(/clearly oval/i);
    expect(warning).toMatch(/about \d+ degrees or more/); // the figure is a lower bound
    expect(warning).toMatch(/straight above/);
    expect(Math.abs(measure(scene, analysis, {}).errW)).toBeLessThan(0.015);
    // a moderately oval coin gets the milder wording
    const mild = await shoot(tiltScene(19, undefined, 141));
    const mildWarning = mild.analysis.warnings.find((w) => /oval/i.test(w))!;
    expect(mildWarning).toMatch(/slightly oval/i);
    expect(mildWarning).toMatch(/may have been taken at an angle/);
  });
});

// ---------------------------------------------------------------------------------------------

describe('coin edge cases', () => {
  it("fits the rim of the TOP face of a thick coin near the photo's corner, not its silhouette", async () => {
    // camera only 240 mm away: the 2.3 mm side wall shows as a sliver of up to ~0.8 mm (6 px)
    // towards the photo centre
    const spec: SceneSpec = {
      ...randomScene(11, { width: 1200, height: 1600 }),
      cameraDistanceMm: 240,
      background: 'bench',
      tools: [{ kind: 'block', material: 'red', x: 0, y: 40, rotationDeg: 5, blockW: 70, blockH: 24 }],
    };
    spec.coin = { x: 52, y: -76, diameterMm: 25.75, thicknessMm: 2.3, metal: 'silver' };
    const scene = renderScene(spec);
    const analysis = await analyzePhoto(scene.image, PARAMS);
    overlay('synth-thick-coin.png', scene, analysis);
    const e = analysis.coin!.ellipse;
    const gt = scene.coinEllipse!;
    expect(Math.hypot(e.cx - gt.cx, e.cy - gt.cy)).toBeLessThan(0.8);
    expect(Math.abs((e.rx + e.ry) / (2 * gt.rx) - 1)).toBeLessThan(0.003);
    expect(e.ry / e.rx).toBeGreaterThan(0.99);
    // sanity: the silhouette really is visibly bigger than the top face in this scene
    const bottom = scene.project(spec.coin.x, spec.coin.y, 0);
    expect(Math.hypot(bottom.x - gt.cx, bottom.y - gt.cy)).toBeGreaterThan(4);
  });

  it('finds a low-contrast coin (brass, half blended into beige wood) that the colour mask misses', async () => {
    const spec: SceneSpec = {
      ...randomScene(21, { width: 1200, height: 1600 }),
      background: 'wood',
      tools: [{ kind: 'pliers', material: 'dark', x: -30, y: 40, rotationDeg: 0, size: 0.9 }],
    };
    spec.coin = { x: 40, y: -60, diameterMm: 26, thicknessMm: 1.9, metal: 'brass', camouflage: 0.5 };
    spec.shadowStrength = 0.45; // and a strong cast shadow right next to it
    const scene = renderScene(spec);
    const analysis = await analyzePhoto(scene.image, PARAMS);
    overlay('synth-camouflage-coin.png', scene, analysis);
    expect(analysis.coin).not.toBeNull();
    const e = analysis.coin!.ellipse;
    const gt = scene.coinEllipse!;
    expect(Math.hypot(e.cx - gt.cx, e.cy - gt.cy)).toBeLessThan(1.5);
    expect(Math.abs((e.rx + e.ry) / (2 * gt.rx) - 1)).toBeLessThan(0.008);
    // the colour segmentation indeed does not see this coin as an object of its own
    expect(analysis.blobs.filter((b) => b.kind !== 'coin').length).toBe(1);
  });

  it('refineCoinAt locks on from a rough click, and declines on bare table', async () => {
    const scene = renderScene(randomScene(5, { width: 1200, height: 1600 }));
    const gt = scene.coinEllipse!;
    for (const guess of [
      { cx: gt.cx + 0.4 * gt.rx, cy: gt.cy - 0.3 * gt.rx, r: 0.6 * gt.rx },
      { cx: gt.cx - 0.3 * gt.rx, cy: gt.cy + 0.2 * gt.rx, r: 1.6 * gt.rx },
    ]) {
      const c = await refineCoinAt(scene.image, guess);
      expect(c).not.toBeNull();
      expect(Math.hypot(c!.ellipse.cx - gt.cx, c!.ellipse.cy - gt.cy)).toBeLessThan(1);
      expect(Math.abs((c!.ellipse.rx + c!.ellipse.ry) / (2 * gt.rx) - 1)).toBeLessThan(0.004);
    }
    // an empty corner of the table
    const corner = scene.project(-scene.spec.coin!.x, scene.spec.coin!.y);
    expect(await refineCoinAt(scene.image, { cx: corner.x, cy: corner.y, r: gt.rx })).toBeNull();
    expect(await refineCoinAt(scene.image, { cx: NaN, cy: 0, r: 10 })).toBeNull();
  });

  it('reports a missing coin instead of inventing one', async () => {
    const spec = randomScene(3, { width: 900, height: 1200 });
    spec.coin = null;
    spec.tools = [{ kind: 'block', material: 'blue', x: 0, y: 20, rotationDeg: 10, blockW: 70, blockH: 30 }];
    const scene = renderScene(spec);
    const analysis = await analyzePhoto(scene.image, PARAMS);
    expect(analysis.coin).toBeNull();
    expect(analysis.blobs.some((b) => b.kind === 'coin')).toBe(false);
    expect(analysis.blobs.filter((b) => b.kind === 'tool').length).toBe(1);
    expect(analysis.warnings.some((w) => /no coin/i.test(w))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------

describe('coins that are hard to measure: the result is right, or it is flagged', () => {
  const radiusError = (scene: Scene, a: PhotoAnalysis): number =>
    Math.abs((a.coin!.ellipse.rx + a.coin!.ellipse.ry) / (2 * scene.coinEllipse!.rx) - 1);
  const flagged = (a: PhotoAnalysis): boolean =>
    a.coin!.score < 0.5 && a.warnings.some((w) => /low-confidence/.test(w));

  it('low resolution (coin 65 - 130 px across): never a confident wrong ring', async () => {
    const rows: string[] = [];
    const errors: number[] = [];
    for (const [seed, pxPerMm] of [
      [3, 5], [4, 5], [8, 5], [1, 4.2], [2, 4.2], [14, 4.2], [4, 3.2], [5, 3.2], [17, 3.2], [3, 2.6], [7, 2.6], [12, 2.6],
    ] as const) {
      const scene = renderScene(randomScene(seed, { width: 1200, height: 1600, pxPerMm }));
      const a = await analyzePhoto(scene.image, PARAMS);
      const label = `seed ${seed} at ${pxPerMm} px/mm (coin ${Math.round(2 * scene.coinEllipse!.rx)} px, ${scene.spec.coin!.metal} on ${scene.spec.background})`;
      expect(a.coin, label).not.toBeNull();
      const err = radiusError(scene, a);
      rows.push(`${label}: err ${(100 * err).toFixed(2)} % score ${a.coin!.score.toFixed(2)} flagged ${flagged(a)}`);
      errors.push(err);
      expect(err < 0.008 || flagged(a), `${label}: error ${(100 * err).toFixed(2)} %, score ${a.coin!.score.toFixed(2)}`).toBe(true);
      // at 120 px across and below the ring is always marked as a guess
      if (2 * a.coin!.ellipse.rx <= 120) expect(flagged(a), label).toBe(true);
      // below ~200 px across the user is told that the coin is small
      expect(a.warnings.some((w) => /px across/.test(w)), label).toBe(true);
    }
    dumpJson('synth-lowres.json', rows);
    // (the one miss, flagged: a brass coin on wood whose outer edge shows on half the circle only)
    expect(errors.filter((e) => e >= 0.008).length).toBeLessThanOrEqual(1);
  });

  it('bright rim on a bright table (silver / brass blended into a light table): the OUTER edge, or flagged', async () => {
    const rows: string[] = [];
    for (const [seed, background, metal, camouflage, pxPerMm] of [
      [31, 'bench', 'silver', 0.6, 7.5], [32, 'bench', 'silver', 0.8, 7.5], [33, 'wood', 'brass', 0.7, 7.5], [34, 'wood', 'silver', 0.7, 7.5],
      [35, 'bench', 'silver', 0.7, 5], [36, 'wood', 'brass', 0.7, 5], [37, 'bench', 'silver', 0.8, 3.5], [38, 'wood', 'brass', 0.6, 3.5],
    ] as const) {
      const spec = randomScene(seed, { width: 1200, height: 1600, pxPerMm, background });
      spec.coin = { ...spec.coin!, metal, camouflage };
      const scene = renderScene(spec);
      const a = await analyzePhoto(scene.image, PARAMS);
      const label = `seed ${seed}: ${metal} on ${background}, camouflage ${camouflage}, coin ${Math.round(2 * scene.coinEllipse!.rx)} px`;
      if (!a.coin) {
        rows.push(`${label}: no coin`);
        expect(a.warnings.some((w) => /click the coin/i.test(w)), label).toBe(true);
        continue;
      }
      const err = radiusError(scene, a);
      rows.push(`${label}: err ${(100 * err).toFixed(2)} % score ${a.coin.score.toFixed(2)} flagged ${flagged(a)}`);
      expect(err < 0.008 || flagged(a), `${label}: error ${(100 * err).toFixed(2)} %, score ${a.coin.score.toFixed(2)}`).toBe(true);
      // at a comfortable size (7.5 px/mm, ~175 px across) the faint outer edge is found
      if (pxPerMm >= 7) expect(err, label).toBeLessThan(0.008);
    }
    dumpJson('synth-bright-rim.json', rows);
  });
});

describe('white balance', () => {
  it('a warm or cool colour cast does not change what is found (dark tools stay whole)', async () => {
    for (const seed of [14, 17, 8]) {
      // wood table; every tool black or bare steel (the white-balance-sensitive materials)
      const spec = randomScene(seed, { width: 1200, height: 1600, background: 'wood' });
      spec.tools.forEach((t, i) => (t.material = i % 2 === 0 ? 'dark' : 'metal'));
      await check(seed, renderScene(spec));
    }
  });

  async function check(seed: number, scene: Scene): Promise<void> {
    const cast = (r: number, g: number, b: number): RgbaImage => {
      const d = new Uint8ClampedArray(scene.image.data);
      for (let i = 0; i < d.length; i += 4) {
        d[i] = d[i]! * r;
        d[i + 1] = d[i + 1]! * g;
        d[i + 2] = d[i + 2]! * b;
      }
      return { data: d, width: scene.image.width, height: scene.image.height };
    };
    const neutral = await analyzePhoto(scene.image, PARAMS);
    const rows: string[] = [];
    for (const [name, r, g, b] of [
      ['warm', 1.08, 1, 0.85],
      ['warmer', 1.1, 0.97, 0.75],
      ['cool', 0.9, 1, 1.1],
      ['green', 0.94, 1.04, 0.92],
      ['dim', 0.7, 0.7, 0.7],
    ] as const) {
      const a = await analyzePhoto(cast(r, g, b), PARAMS);
      const m = matchTools(scene, a);
      rows.push(`${name}: area ${(100 * (toolArea(a) / toolArea(neutral) - 1)).toFixed(2)} % IoU ${m.map((t) => t.iou.toFixed(4)).join(' ')} coin ${a.coin ? (100 * ((a.coin.ellipse.rx + a.coin.ellipse.ry) / (2 * scene.coinEllipse!.rx) - 1)).toFixed(2) : 'none'}`);
      expect(a.blobs.filter((t) => t.kind === 'tool').length, `seed ${seed} ${name}`).toBe(scene.tools.length);
      expect(Math.abs(toolArea(a) / toolArea(neutral) - 1), `seed ${seed} ${name}`).toBeLessThan(0.01);
      for (const t of m) expect(t.iou, `seed ${seed} ${name}`).toBeGreaterThan(0.95);
      expect(a.coin, `seed ${seed} ${name}`).not.toBeNull();
      expect(Math.abs((a.coin!.ellipse.rx + a.coin!.ellipse.ry) / (2 * scene.coinEllipse!.rx) - 1), `seed ${seed} ${name}`).toBeLessThan(0.008);
    }
    dumpJson(`synth-white-balance-${seed}.json`, rows);
  }
});

describe('parameters, strokes and bookkeeping', () => {
  let scene: Scene;
  let base: PhotoAnalysis;
  /** photo px of a table point */
  const px = (x: number, y: number) => scene.project(x, y);

  beforeAll(async () => {
    scene = renderScene({
      seed: 77,
      width: 900,
      height: 1200,
      pxPerMm: 5.8,
      cameraDistanceMm: 400,
      background: 'wood',
      tools: [
        { kind: 'block', material: 'blue', x: 0, y: 55, rotationDeg: 0, blockW: 80, blockH: 30 },
        { kind: 'screwdriver', material: 'metal', x: 10, y: 5, rotationDeg: 4, size: 0.9 },
        { kind: 'disc', material: 'dark', x: -50, y: -40, rotationDeg: 0, blockW: 5.4 }, // 23 mm^2: kept, but 'noise'
        { kind: 'disc', material: 'dark', x: -30, y: -70, rotationDeg: 0, blockW: 2.4 }, // a speck: dropped
      ],
      coin: { x: 45, y: -70, diameterMm: 26, thicknessMm: 1.9, metal: 'silver' },
      shadowOffsetMm: { x: 3, y: -3 },
      shadowSoftMm: 2.5,
      shadowStrength: 0.45,
      lightGradient: 0.3,
      noiseSigma: 2,
      blurSigma: 0.7,
    });
    base = await analyzePhoto(scene.image, PARAMS);
    overlay('synth-params-base.png', scene, base);
  });

  it('classifies blobs: tools, a small leftover as noise, specks dropped', () => {
    const kinds = base.blobs.map((b) => b.kind).sort();
    expect(kinds).toEqual(['coin', 'noise', 'tool', 'tool']);
    const noise = base.blobs.find((b) => b.kind === 'noise')!;
    const disc = px(-50, -40);
    expect(Math.hypot(noise.centroidPx.x - disc.x, noise.centroidPx.y - disc.y)).toBeLessThan(2);
    // ids: tools / noise ranked by area, the coin is 'coin'
    expect(base.blobs.map((b) => b.id)).toEqual(['b1', 'b2', 'b3', 'coin']);
    expect(base.blobs[0]!.areaPx).toBeGreaterThan(base.blobs[1]!.areaPx);
    expect(base.size).toEqual({ width: 900, height: 1200 });
    expect(base.elapsedMs).toBeGreaterThan(0);
  });

  it('minAreaFraction drops and restores small blobs', async () => {
    const strict = await analyzePhoto(scene.image, { ...PARAMS, minAreaFraction: 0.002 });
    expect(strict.blobs.some((b) => b.kind === 'noise')).toBe(false);
    expect(strict.blobs.filter((b) => b.kind === 'tool').length).toBe(2);
    const lax = await analyzePhoto(scene.image, { ...PARAMS, minAreaFraction: 0.00005 });
    // now even the 2.4 mm speck is kept (as noise: under 3 x the minimum area), and the 5.4 mm
    // disc, well above the new minimum, counts as a tool
    const speck = px(-30, -70);
    const speckBlob = lax.blobs.find((b) => Math.hypot(b.centroidPx.x - speck.x, b.centroidPx.y - speck.y) < 2)!;
    expect(speckBlob.kind).toBe('noise');
    expect(lax.blobs.filter((b) => b.kind === 'tool').length).toBe(3);
    expect(base.blobs.some((b) => Math.hypot(b.centroidPx.x - speck.x, b.centroidPx.y - speck.y) < 4)).toBe(false);
  });

  it('is deterministic: identical input, identical output (ids included)', async () => {
    const again = await analyzePhoto(copyOf(scene.image), PARAMS);
    expect({ ...again, elapsedMs: 0 }).toEqual({ ...base, elapsedMs: 0 });
    // and a repeated call on the same image object (served from the session cache) too
    const cached = await analyzePhoto(scene.image, PARAMS);
    expect({ ...cached, elapsedMs: 0 }).toEqual({ ...base, elapsedMs: 0 });
  });

  it('sensitivity is monotone: a higher value never removes pixels', async () => {
    const levels = [0, 0.2, 0.4, 0.5, 0.6, 0.8, 1];
    let prevRaw: Uint8Array | null = null;
    let prevClean: Uint8Array | null = null;
    const areas: number[] = [];
    for (const s of levels) {
      const debug: AnalysisDebug = {};
      const a = await analyzePhoto(scene.image, { ...PARAMS, sensitivity: s }, [], { debug });
      const raw = debug.stages!.raw!;
      const clean = debug.stages!.clean!;
      if (prevRaw && prevClean) {
        let lostRaw = 0;
        let lostClean = 0;
        for (let i = 0; i < raw.length; i++) {
          if (prevRaw[i] && !raw[i]) lostRaw++;
          if (prevClean[i] && !clean[i]) lostClean++;
        }
        expect(lostRaw, `raw mask at sensitivity ${s}`).toBe(0);
        expect(lostClean, `cleaned mask at sensitivity ${s}`).toBe(0);
      }
      prevRaw = raw;
      prevClean = clean;
      areas.push(toolArea(a));
    }
    // never less area either, and the tools are stable around the automatic setting
    for (let i = 1; i < areas.length; i++) expect(areas[i]!).toBeGreaterThanOrEqual(areas[i - 1]! * 0.999);
    const truth = scene.tools[0]!.areaPx + scene.tools[1]!.areaPx;
    for (const i of [2, 3, 4]) expect(Math.abs(areas[i]! / truth - 1)).toBeLessThan(0.05);
  });

  it('sensitivity is useful across its whole range: fainter and fainter objects appear', async () => {
    // a ladder of blocks fading into the table: 30, 60, 80, 88 and 93 % of the way to its colour
    const fades = [0.3, 0.6, 0.8, 0.88, 0.93];
    const ladder = renderScene({
      ...scene.spec,
      seed: 90,
      background: 'bench',
      tools: fades.map((fade, i) => ({ kind: 'block' as const, material: 'red' as const, x: 0, y: 70 - i * 25, rotationDeg: 0, blockW: 60, blockH: 14, fade })),
      coin: { x: 50, y: -75, diameterMm: 26, thicknessMm: 1.9, metal: 'brass' },
    });
    const found = async (sensitivity: number): Promise<number> => {
      const a = await analyzePhoto(ladder.image, { ...PARAMS, sensitivity });
      return matchTools(ladder, a).filter((m) => m.iou > 0.8).length;
    };
    const counts: number[] = [];
    for (const sens of [0, 0.25, 0.5, 0.75, 1]) counts.push(await found(sens));
    dumpJson('synth-ladder.json', counts);
    for (let i = 1; i < counts.length; i++) expect(counts[i]!).toBeGreaterThanOrEqual(counts[i - 1]!);
    // both halves of the slider's travel are worth something: the lowest setting keeps only
    // the plainly visible block, the automatic one finds more, the highest more again
    expect(counts[0]!).toBeGreaterThanOrEqual(1);
    expect(counts[0]!).toBeLessThan(counts[2]!);
    expect(counts[2]!).toBeLessThan(counts[4]!);
    expect(counts[4]!).toBeGreaterThanOrEqual(4);
  });

  it('cleanup has an effect across its range: specks go step by step, then thin bridges are cut', async () => {
    const messy = renderScene({
      seed: 78,
      width: 900,
      height: 1200,
      pxPerMm: 5.8,
      cameraDistanceMm: 400,
      background: 'mat',
      tools: [
        // two blocks joined by a 0.4 mm sliver (a wire, a thread): one blob until the cleanup cuts it
        { kind: 'block', material: 'red', x: -35, y: 40, rotationDeg: 0, blockW: 40, blockH: 30 },
        { kind: 'block', material: 'red', x: 35, y: 40, rotationDeg: 0, blockW: 40, blockH: 30 },
        { kind: 'block', material: 'red', x: 0, y: 40, rotationDeg: 0, blockW: 40, blockH: 0.4 },
        // detached bits: a 4 mm speck, a 13 x 5 mm crumb, and a 20 x 9 mm part that always stays
        { kind: 'disc', material: 'dark', x: -50, y: -30, rotationDeg: 0, blockW: 4 },
        { kind: 'block', material: 'dark', x: -20, y: -30, rotationDeg: 0, blockW: 13, blockH: 5 },
        { kind: 'block', material: 'dark', x: 25, y: -30, rotationDeg: 0, blockW: 20, blockH: 9 },
      ],
      coin: null,
      shadowStrength: 0,
      lightGradient: 0.1,
      noiseSigma: 2,
      blurSigma: 0.7,
    });
    const rows: string[] = [];
    const run = async (cleanup: number): Promise<DetectedBlob[]> => {
      const a = await analyzePhoto(messy.image, { ...PARAMS, cleanup });
      rows.push(`cleanup ${cleanup}: ${a.blobs.map((b) => `${b.kind}:${Math.round(b.areaPx)}`).join(' ')}`);
      return a.blobs.filter((b) => b.kind !== 'coin');
    };
    const levels = [0, 0.25, 0.5, 0.75, 1];
    const blobs: DetectedBlob[][] = [];
    for (const c of levels) blobs.push(await run(c));
    dumpJson('synth-cleanup.json', rows);
    const specks = blobs.map((list) => list.filter((b) => b.areaPx < 2500).length);
    const big = blobs.map((list) => list.filter((b) => b.areaPx > 20000).length);
    // detached specks go one by one as the minimum size grows (x 1/4 at 0 ... x 4 at 1)
    expect(specks).toEqual([2, 2, 1, 1, 0]);
    // the sliver is cut by the strongest opening only: the two blocks come apart
    expect(big).toEqual([1, 1, 1, 1, 2]);
    // and the 20 x 9 mm part is there at every level
    for (const list of blobs) expect(list.some((b) => b.areaPx > 4000 && b.areaPx < 7000)).toBe(true);
  });

  it('shadowRejection removes the shadows: without it the blobs grow by the shadow', async () => {
    const off = await analyzePhoto(scene.image, { ...PARAMS, shadowRejection: 0 });
    const on = await analyzePhoto(scene.image, { ...PARAMS, shadowRejection: 0.5 });
    const max = await analyzePhoto(scene.image, { ...PARAMS, shadowRejection: 1 });
    expect(toolArea(off)).toBeGreaterThan(toolArea(on) * 1.04);
    expect(toolArea(max)).toBeLessThanOrEqual(toolArea(on) * 1.001);
    // with rejection on, the block is the block
    const block = matchTools(scene, on)[0]!;
    expect(block.iou).toBeGreaterThan(0.98);
    const blockOff = matchTools(scene, off)[0]!;
    expect(blockOff.iou).toBeLessThan(block.iou - 0.02);
  });

  it("'erase' strokes cut the mask, 'add' strokes create objects, and the last stroke wins", async () => {
    const top = px(0, 75);
    const bottom = px(0, 35);
    const empty = px(-45, 15); // bare table
    const strokes: MaskStroke[] = [
      // cut the block in two with a vertical line
      { mode: 'erase', radiusPx: 9, points: [top, bottom] },
      // paint a small object on bare table (smaller than the minimum area)
      { mode: 'add', radiusPx: 6, points: [empty, { x: empty.x + 14, y: empty.y }] },
    ];
    const a = await analyzePhoto(scene.image, PARAMS, strokes);
    overlay('synth-strokes.png', scene, a);
    // the block is now two tools of roughly equal size
    const tools = a.blobs.filter((b) => b.kind === 'tool');
    const blockCentre = px(0, 55);
    const halves = tools.filter((b) => Math.abs(b.centroidPx.y - blockCentre.y) < 30 && b.areaPx > 5000);
    expect(halves.length).toBe(2);
    expect(Math.abs(halves[0]!.areaPx / halves[1]!.areaPx - 1)).toBeLessThan(0.1);
    // nothing of any blob inside the erased strip
    for (const b of a.blobs) {
      if (b.kind === 'coin') continue;
      for (const p of b.outerPx) {
        if (p.y > top.y + 12 && p.y < bottom.y - 12) expect(Math.abs(p.x - top.x)).toBeGreaterThan(7.5);
      }
    }
    // the painted object exists, is a tool (not noise, not dropped), and has the brush's shape
    const painted = tools.find((b) => Math.hypot(b.centroidPx.x - (empty.x + 7), b.centroidPx.y - empty.y) < 3);
    expect(painted).toBeDefined();
    const brushArea = Math.PI * 36 + 14 * 12;
    expect(Math.abs(painted!.areaPx / brushArea - 1)).toBeLessThan(0.15);
    // matchBlob finds the screwdriver again although the ids were reshuffled
    const screwdriver = matchTools(scene, base)[1]!.blob!;
    const again = matchBlob(a.blobs, screwdriver)!;
    expect(Math.abs(again.areaPx / screwdriver.areaPx - 1)).toBeLessThan(0.01);

    // last stroke wins: erase over the painted spot removes it again
    const undone = await analyzePhoto(scene.image, PARAMS, [
      ...strokes,
      { mode: 'erase', radiusPx: 12, points: [empty, { x: empty.x + 14, y: empty.y }] },
    ]);
    expect(undone.blobs.some((b) => Math.hypot(b.centroidPx.x - (empty.x + 7), b.centroidPx.y - empty.y) < 10)).toBe(false);
  });

  it("an 'add' stroke over the coin does not turn it into a tool", async () => {
    const c = base.coin!.ellipse;
    const a = await analyzePhoto(scene.image, PARAMS, [{ mode: 'add', radiusPx: c.rx * 0.5, points: [{ x: c.cx, y: c.cy }] }]);
    expect(a.blobs.filter((b) => b.kind === 'coin').length).toBe(1);
    for (const b of a.blobs) {
      if (b.kind === 'coin') continue;
      expect(pointInEllipse(c, b.centroidPx.x, b.centroidPx.y)).toBe(false);
    }
  });

  it('a manual coin override replaces the detected coin and frees the detected one', async () => {
    // pretend the user marked the 5.4 mm disc as the coin
    const disc = px(-50, -40);
    const override = { cx: disc.x, cy: disc.y, rx: 16, ry: 16, angleRad: 0 };
    const a = await analyzePhoto(scene.image, PARAMS, [], { coinOverride: override });
    expect(a.coin!.ellipse).toEqual(override);
    expect(a.coin!.score).toBe(1);
    const coinBlob = a.blobs.find((b) => b.kind === 'coin')!;
    expect(Math.hypot(coinBlob.centroidPx.x - disc.x, coinBlob.centroidPx.y - disc.y)).toBeLessThan(1e-6);
    // the real coin is an ordinary blob now, the automatic candidates are still listed
    const real = base.coin!.ellipse;
    expect(a.blobs.some((b) => b.kind !== 'coin' && Math.hypot(b.centroidPx.x - real.cx, b.centroidPx.y - real.cy) < 3)).toBe(true);
    expect(a.coinCandidates.length).toBeGreaterThan(0);
  });

  it('flags objects that are cut off by the photo border', async () => {
    const spec: SceneSpec = {
      ...scene.spec,
      seed: 78,
      tools: [{ kind: 'block', material: 'red', x: 60, y: 40, rotationDeg: 0, blockW: 80, blockH: 30 }],
    };
    const cut = renderScene(spec);
    const a = await analyzePhoto(cut.image, PARAMS);
    const tool = a.blobs.find((b) => b.kind === 'tool')!;
    expect(tool.touchesBorder).toBe(true);
    expect(tool.bboxPx.x + tool.bboxPx.w).toBeCloseTo(900, 0);
    expect(a.warnings.some((w) => /edge of the photo/i.test(w))).toBe(true);
    expect(base.blobs.every((b) => !b.touchesBorder)).toBe(true);
  });

  it("refine: 'grabcut' runs, respects strokes, and gives comparable outlines", async () => {
    const t0 = performance.now();
    const g = await analyzePhoto(scene.image, { ...PARAMS, refine: 'grabcut' });
    expect(performance.now() - t0).toBeLessThan(5000);
    overlay('synth-grabcut.png', scene, g);
    const m = matchTools(scene, g);
    expect(m[0]!.iou).toBeGreaterThan(0.97);
    expect(m[1]!.iou).toBeGreaterThan(0.93);
    const top = px(0, 75);
    const bottom = px(0, 35);
    const cut = await analyzePhoto(scene.image, { ...PARAMS, refine: 'grabcut' }, [{ mode: 'erase', radiusPx: 9, points: [top, bottom] }]);
    for (const b of cut.blobs) {
      if (b.kind === 'coin') continue;
      for (const p of b.outerPx) {
        if (p.y > top.y + 12 && p.y < bottom.y - 12) expect(Math.abs(p.x - top.x)).toBeGreaterThan(7.5);
      }
    }
  });

  it('survives junk input', async () => {
    const junk = { sensitivity: NaN, shadowRejection: 7, cleanup: -1, minAreaFraction: NaN, refine: 'nope' } as unknown as SegmentationParams;
    const a = await analyzePhoto(scene.image, junk, [{ mode: 'add', radiusPx: NaN, points: [{ x: NaN, y: 1 }] }]);
    expect(a.blobs.length).toBeGreaterThan(0);
    const tiny: RgbaImage = { data: new Uint8ClampedArray(8 * 6 * 4).fill(200), width: 8, height: 6 };
    const t = await analyzePhoto(tiny, PARAMS);
    expect(t.coin).toBeNull();
    expect(t.blobs).toEqual([]);
    await expect(analyzePhoto({ data: new Uint8ClampedArray(4), width: 10, height: 10 }, PARAMS)).rejects.toThrow(/invalid image/);
  });
});
