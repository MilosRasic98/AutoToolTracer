/**
 * INTEGRATION 3: scale and position. The pocket floor in the exported STL spans exactly the tool's
 * extent in the photo (pixels x the coin-derived mm/px, mapped to the bin) plus the configured
 * clearance on every side; a 10 % larger coin diameter makes the pocket 10 % larger.
 *
 * The finger slot is removed here so that the pocket floor is the pocket alone; the tool is
 * placed unrotated so the bin axes are the photo axes (x right, y = up = -photo y).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { defaultBinSpec } from '@/core/defaults';
import { centroid } from '@/core/geometry2d';
import type { DetectedBlob, PhotoAnalysis, ToolItem } from '@/core/types';
import { fitMarginMm } from '@/outline';
import { analyseSample, exportAll, fitBin, fmt, parseBinaryStl, sampleTool, type Exported } from './helpers';

let analysis: PhotoAnalysis;

beforeAll(async () => {
  analysis = (await analyseSample()).analysis;
});

interface Extent {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** xy extent of the upward-facing triangles at z = zFloor in an STL. */
function floorExtent(stl: Uint8Array, zFloor: number): Extent & { area: number } {
  const { soup, normals } = parseBinaryStl(stl);
  const e = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, area: 0 };
  for (let t = 0; t < soup.length / 9; t++) {
    if (normals[t * 3 + 2]! < 0.999) continue;
    const o = t * 9;
    if (![2, 5, 8].every((k) => Math.abs(soup[o + k]! - zFloor) < 1e-3)) continue;
    for (const k of [0, 3, 6]) {
      e.minX = Math.min(e.minX, soup[o + k]!);
      e.maxX = Math.max(e.maxX, soup[o + k]!);
      e.minY = Math.min(e.minY, soup[o + k + 1]!);
      e.maxY = Math.max(e.maxY, soup[o + k + 1]!);
    }
    const ux = soup[o + 3]! - soup[o]!, uy = soup[o + 4]! - soup[o + 1]!;
    const vx = soup[o + 6]! - soup[o]!, vy = soup[o + 7]! - soup[o + 1]!;
    e.area += Math.abs(ux * vy - uy * vx) / 2;
  }
  return e;
}

/** Raw blob extent in the bin frame, from pixels only: s * (px - centroid), photo y flipped, + placement. */
function rawExtent(blob: DetectedBlob, mmPerPx: number, at: { x: number; y: number }): Extent {
  const c = centroid(blob.outerPx);
  const xs = blob.outerPx.map((p) => at.x + mmPerPx * (p.x - c.x));
  const ys = blob.outerPx.map((p) => at.y + mmPerPx * (c.y - p.y));
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
}

async function build(coinMm: number, clearanceMm: number): Promise<{ ex: Exported; tool: ToolItem; blob: DetectedBlob; mmPerPx: number }> {
  const s = sampleTool(analysis, coinMm);
  const tool: ToolItem = {
    ...s.tool,
    fingerCutouts: [],
    outlineParams: { ...s.tool.outlineParams, clearanceMm },
    placement: { x: 0, y: 0, rotationDeg: 0, flipped: false },
  };
  const lay = fitBin([tool], defaultBinSpec());
  const ex = await exportAll(lay.tools, lay.bin, 'scale', { step: false });
  // the coin really is the scale: an isotropic px -> mm map whose scale is the coin's diameter over its size in px
  const m = s.calibration.pxToMm;
  expect(Math.abs(m[1]) + Math.abs(m[2])).toBeLessThan(1e-12);
  expect(m[0]).toBeCloseTo(-m[3], 12);
  expect(m[0]).toBeCloseTo(s.calibration.mmPerPx, 12);
  const e = s.calibration.ellipse;
  expect(Math.abs((coinMm / (e.rx + e.ry)) / s.calibration.mmPerPx - 1)).toBeLessThan(0.01);
  return { ex, tool: ex.tools[0]!, blob: s.blob, mmPerPx: s.calibration.mmPerPx };
}

describe('scale: pocket extent = photo extent (coin-calibrated) + clearance', () => {
  const results = new Map<string, { pocket: Extent; raw: Extent }>();

  for (const [coinMm, clearanceMm] of [[26, 0.6], [26, 2], [28.6, 0.6], [28.6, 2]] as const) {
    it(`coin ${coinMm} mm, clearance ${clearanceMm} mm: every side of the pocket floor is the raw edge + clearance`, async () => {
      const { ex, tool, blob, mmPerPx } = await build(coinMm, clearanceMm);
      expect(ex.issues).toEqual([]);
      expect(ex.plan.warnings).toEqual([]);
      expect(ex.plan.pieces.length).toBe(1);
      const zFloor = ex.plan.heightMm - tool.pocketDepthMm;
      const pocket = floorExtent(ex.stls[0]!.bytes, zFloor); // single piece: piece frame = bin frame
      const raw = rawExtent(blob, mmPerPx, tool.placement!);
      const d = {
        left: raw.minX - pocket.minX,
        right: pocket.maxX - raw.maxX,
        bottom: raw.minY - pocket.minY,
        top: pocket.maxY - raw.maxY,
      };
      const lo = fitMarginMm(clearanceMm);
      console.log(
        `[scale] coin ${coinMm} c ${clearanceMm}: raw ${fmt(raw.maxX - raw.minX)} x ${fmt(raw.maxY - raw.minY)} mm, pocket floor ${fmt(pocket.maxX - pocket.minX)} x ${fmt(pocket.maxY - pocket.minY)} mm ` +
          `(area ${fmt(pocket.area, 1)} mm^2); side clearances ${Object.entries(d).map(([k, v]) => `${k} ${fmt(v)}`).join(', ')} (guaranteed >= ${fmt(lo)}, at most ${fmt(clearanceMm + 0.1)})`,
      );
      // The clearance is not exact at sharp features, by design (`computePocket`): smoothing may
      // shave a pointed tip down to the fit guarantee `fitMarginMm(c)` (the jaw tips at the left
      // extreme of the sample tool: c - 0.064 mm at coin 28.6), and the smoothed curve pushed out
      // to cover the raw trace may exceed c by up to ~0.1 mm. Assert that designed band.
      for (const [side, v] of Object.entries(d)) {
        expect(v, side).toBeGreaterThanOrEqual(lo - 0.005); // the fit guarantee
        expect(v, side).toBeLessThanOrEqual(clearanceMm + 0.1);
      }
      results.set(`${coinMm}/${clearanceMm}`, { pocket, raw });
    });
  }

  it('a 10 % larger coin diameter makes the tool and its pocket 10 % larger', () => {
    const a = results.get('26/0.6');
    const b = results.get('28.6/0.6');
    expect(a && b).toBeTruthy();
    const w = (e: Extent) => e.maxX - e.minX;
    const h = (e: Extent) => e.maxY - e.minY;
    const rawRatio = [w(b!.raw) / w(a!.raw), h(b!.raw) / h(a!.raw)];
    // the clearance does not scale: remove it before comparing
    const pocketRatio = [(w(b!.pocket) - 1.2) / (w(a!.pocket) - 1.2), (h(b!.pocket) - 1.2) / (h(a!.pocket) - 1.2)];
    console.log(`[scale] coin x1.1: raw extent x${rawRatio.map((r) => fmt(r, 5)).join(' / ')}, pocket (minus clearance) x${pocketRatio.map((r) => fmt(r, 5)).join(' / ')}`);
    for (const r of rawRatio) expect(Math.abs(r - 1.1)).toBeLessThan(1e-9);
    for (const r of pocketRatio) expect(Math.abs(r - 1.1)).toBeLessThan(0.002);
  });
});
