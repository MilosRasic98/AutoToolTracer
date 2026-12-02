/**
 * Opt-in accuracy / speed survey over many synthetic scenes. Skipped unless GTT_BENCH is set:
 *
 *   GTT_BENCH=40 GTT_DEBUG_DIR=/tmp/gtt npx vitest run tests/vision/benchmark.test.ts
 *
 * GTT_BENCH = number of seeds, GTT_BENCH_WIDTH = image width (default 1200; height = 4/3 of it).
 * Writes `vision/benchmark.json` (one line per scene plus a summary) into GTT_DEBUG_DIR.
 * Use it when touching the coin detector or the segmentation: the regular suite only runs a
 * handful of scenes.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_SEG_PARAMS } from '@/core/defaults';
import { analyzePhoto } from '@/vision';
import { rasterizeRings } from '@/vision/raster';
import { dumpJson } from './overlay';
import { coverageIoU, randomScene, renderScene } from './synth';

const SEEDS = Number(process.env.GTT_BENCH ?? 0);
const WIDTH = Number(process.env.GTT_BENCH_WIDTH ?? 1200);

describe.skipIf(!(SEEDS > 0))('vision benchmark (opt-in)', () => {
  it(`surveys ${SEEDS} scenes`, async () => {
    const lines: string[] = [];
    const errors: number[] = [];
    const ious: number[] = [];
    let analysisMs = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const scene = renderScene(randomScene(seed, { width: WIDTH, height: Math.round((WIDTH * 4) / 3) }));
      const t0 = performance.now();
      const a = await analyzePhoto(scene.image, { ...DEFAULT_SEG_PARAMS });
      const ms = performance.now() - t0;
      analysisMs += ms;
      const { width: w, height: h } = scene.image;
      const parts: string[] = [];
      for (const t of scene.tools) {
        let best = 0;
        for (const b of a.blobs) {
          if (b.kind !== 'tool') continue;
          best = Math.max(best, coverageIoU(rasterizeRings([b.outerPx, ...b.holesPx], w, h, 3), t.coverage));
        }
        ious.push(best);
        parts.push(`${t.spec.kind}/${t.spec.material} ${best.toFixed(4)}`);
      }
      const gt = scene.coinEllipse!;
      const c = a.coin?.ellipse;
      const err = c && Math.hypot(c.cx - gt.cx, c.cy - gt.cy) < gt.rx ? ((c.rx + c.ry) / (2 * gt.rx) - 1) * 100 : NaN;
      errors.push(Number.isFinite(err) ? Math.abs(err) : 100);
      lines.push(
        `${Math.abs(err) > 1 || !Number.isFinite(err) ? '!!' : '  '} seed ${seed} ${scene.spec.background} coin ${scene.spec.coin!.metal} R${gt.rx.toFixed(0)}px ` +
          (Number.isFinite(err) ? `err ${err.toFixed(2)}% ratio ${(c!.ry / c!.rx).toFixed(4)} score ${a.coin!.score.toFixed(2)}` : 'COIN MISSED') +
          ` | ${parts.join(' | ')} | ${Math.round(ms)} ms`,
      );
    }
    errors.sort((p, q) => p - q);
    ious.sort((p, q) => p - q);
    const q = (arr: number[], f: number): number => arr[Math.min(arr.length - 1, Math.floor(arr.length * f))]!;
    lines.push(
      `coin radius error: median ${q(errors, 0.5).toFixed(2)}%, p90 ${q(errors, 0.9).toFixed(2)}%, worst ${errors[errors.length - 1]!.toFixed(2)}%, over 1%: ${errors.filter((e) => e > 1).length}/${errors.length}`,
      `tool IoU: min ${ious[0]!.toFixed(4)}, p10 ${q(ious, 0.1).toFixed(4)}, median ${q(ious, 0.5).toFixed(4)}, below 0.97: ${ious.filter((v) => v < 0.97).length}/${ious.length}`,
      `analysis: ${Math.round(analysisMs / SEEDS)} ms per ${WIDTH}x${Math.round((WIDTH * 4) / 3)} scene`,
    );
    dumpJson('benchmark.json', lines);
    expect(lines.length).toBe(SEEDS + 3);
  });
});
