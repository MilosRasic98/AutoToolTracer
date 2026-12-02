/**
 * INTEGRATION 5: parameter robustness on the sample tool from the photo.
 *
 * A spread of clearance / smoothing / gap fill / corner radius / shape (outline, hull, box) /
 * keepHoles / guaranteeFit / pocket depth / numeric and auto bin height. For every combination:
 * arrangeAndFit + derive like the app, mesh at export quality, STEP; then
 *   - the mesh is a closed oriented 2-manifold and the STEP piece is one valid solid,
 *   - STEP and mesh volumes agree within 0.05 %,
 *   - the raw outline (photo pixels mapped to the bin) is inside the pocket: in 2D against the
 *     plan's pocket polygon and in the exported STL, where a ray at every raw outline vertex must
 *     reach the pocket floor (whenever the fit guarantee leaves at least 0.1 mm of clearance).
 * GTT_INTEGRATION_FULL=1 adds a larger pseudo-random sweep.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { applyAffine, distancePointToRing, pointInPoly } from '@/core/geometry2d';
import { defaultBinSpec } from '@/core/defaults';
import type { BinSpec, DetectedBlob, OutlineParams, PhotoAnalysis, ToolItem } from '@/core/types';
import { measurePiece } from '@/cad/mesh';
import { baseTopMm, MIN_FLOOR_MM } from '@/gridfinity';
import { fitMarginMm } from '@/outline';
import { arrangeAndFit } from '@/state/actions';
import {
  analyseSample,
  exportAll,
  EXPORT_MESH_OPTS,
  FULL,
  fmt,
  manifoldReport,
  meshToSoup,
  parseBinaryStl,
  pxToBin,
  RayCaster,
  rng,
  sampleTool,
  soupVolume,
} from './helpers';

let analysis: PhotoAnalysis;
let base: ToolItem;
let blob: DetectedBlob;

beforeAll(async () => {
  analysis = (await analyseSample()).analysis;
  const s = sampleTool(analysis, 26);
  base = s.tool;
  blob = s.blob;
});

interface Case {
  name: string;
  params?: Partial<OutlineParams>;
  depth?: number;
  bin?: Partial<BinSpec>;
  /** plan warnings expected (depth clamped) */
  clamped?: boolean;
}

const cases: Case[] = [
  { name: 'defaults' },
  { name: 'clearance 0', params: { clearanceMm: 0 } },
  { name: 'clearance 0.2, smoothing 0', params: { clearanceMm: 0.2, smoothingMm: 0 } },
  { name: 'clearance 1.5, smoothing 3', params: { clearanceMm: 1.5, smoothingMm: 3 } },
  { name: 'clearance 3, gap fill 10, corner 4', params: { clearanceMm: 3, gapFillMm: 10, cornerRadiusMm: 4 } },
  { name: 'gap fill 0, corner radius 0, smoothing 0.3', params: { gapFillMm: 0, cornerRadiusMm: 0, smoothingMm: 0.3 } },
  { name: 'hull', params: { shape: 'hull' } },
  { name: 'box, clearance 1', params: { shape: 'box', clearanceMm: 1 } },
  { name: 'keepHoles', params: { keepHoles: true } },
  { name: 'no fit guarantee, smoothing 5', params: { guaranteeFit: false, smoothingMm: 5 } },
  { name: 'depth 25, auto height', depth: 25 },
  { name: 'depth 3, numeric height 2', depth: 3, bin: { heightUnits: 2 } },
  { name: 'depth 25, numeric height 3 (clamped)', depth: 25, bin: { heightUnits: 3 }, clamped: true },
  { name: 'depth 12, numeric height 6, lip + magnets + screws', depth: 12, bin: { heightUnits: 6, stackingLip: true, magnetHoles: true, screwHoles: true } },
];

if (FULL) {
  const r = rng(99);
  const pick = <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
  for (let k = 0; k < 24; k++) {
    cases.push({
      name: `random ${k}`,
      params: {
        clearanceMm: pick([0, 0.1, 0.3, 0.6, 1, 2, 4]),
        smoothingMm: pick([0, 0.5, 1, 2, 4]),
        gapFillMm: pick([0, 1, 3, 6, 12]),
        cornerRadiusMm: pick([0, 0.5, 1, 3]),
        shape: pick(['outline', 'outline', 'hull', 'box'] as const),
        keepHoles: r() < 0.5,
      },
      depth: pick([2, 6, 10, 18, 30]),
      bin: { heightUnits: pick(['auto', 'auto', 3, 5] as const), stackingLip: r() < 0.5, magnetHoles: r() < 0.5 },
    });
  }
}

describe('parameter sweep on the sample tool', () => {
  const summary: string[] = [];

  for (const c of cases) {
    it(c.name, async () => {
      const tool: ToolItem = {
        ...base,
        outlineParams: { ...base.outlineParams, ...c.params },
        pocketDepthMm: c.depth ?? base.pocketDepthMm,
      };
      const lay = arrangeAndFit([tool], { ...defaultBinSpec(), ...c.bin });
      const ex = await exportAll(lay.tools, lay.bin, 'sweep');
      const t = ex.tools[0]!;
      const room = ex.plan.heightMm - baseTopMm(ex.bin) - Math.max(MIN_FLOOR_MM, ex.bin.floorMm);
      const clamped = c.clamped ?? t.pocketDepthMm > room + 1e-9;
      expect(ex.plan.pieces.length).toBe(1);
      if (clamped) expect(ex.plan.warnings.some((w) => /clamped/.test(w))).toBe(true);
      else expect(ex.plan.warnings).toEqual([]);
      const errors = ex.issues.filter((i) => i.severity === 'error');
      if (clamped) expect(errors.length > 0 && errors.every((i) => i.kind === 'too-deep')).toBe(true);
      else expect(errors.map((i) => i.message)).toEqual([]);

      const piece = ex.plan.pieces[0]!;
      // mesh: closed oriented 2-manifold, STL round trip
      const soup = parseBinaryStl(ex.stls[0]!.bytes).soup;
      const mr = manifoldReport(meshToSoup(ex.meshes[0]!));
      expect(mr.badEdges + mr.boundaryEdges + mr.degenerate).toBe(0);
      expect(Math.abs(soupVolume(soup) / soupVolume(meshToSoup(ex.meshes[0]!)) - 1)).toBeLessThan(1e-6);
      // STEP: one valid solid, volumes agree
      const st = ex.stepReport!.pieces[0]!.stats;
      expect(st.solids).toBe(1);
      expect(st.valid).toBe(true);
      const m = await measurePiece(piece, EXPORT_MESH_OPTS);
      const rel = (st.volumeMm3 - m.volume) / m.volume;
      expect(Math.abs(rel)).toBeLessThan(5e-4);

      // raw outline inside the pocket
      const H = ex.plan.heightMm;
      const pockets = ex.plan.pieces[0]!.ops.filter((o) => o.type === 'prism' && o.mode === 'cut' && o.profile.kind === 'polygon');
      const floorZ = Math.min(...pockets.map((o) => o.z0));
      const effDepth = H - floorZ;
      const raw = blob.outerPx.map((p) => applyAffine(pxToBin(t), p)); // bin frame == piece frame (single piece at origin)
      const polys = pockets.map((o) => (o.type === 'prism' && o.profile.kind === 'polygon' ? o.profile.poly : null)!);
      let worstOutside = 0; // mm by which a raw vertex lies outside every pocket polygon
      for (const q of raw) {
        if (polys.some((p) => pointInPoly(q, p))) continue;
        worstOutside = Math.max(worstOutside, Math.min(...polys.map((p) => distancePointToRing(q, p.outer))));
      }
      const fit = t.outlineParams.guaranteeFit ? fitMarginMm(t.outlineParams.clearanceMm) : 0;
      let rayMisses = 0;
      if (t.outlineParams.guaranteeFit && fit >= 0.1) {
        const rc = new RayCaster(soup);
        for (const q of raw) {
          const z = rc.top(q.x, q.y);
          if (z === null || z > floorZ + 0.01) rayMisses++;
        }
      }
      const line =
        `${c.name}: bin ${ex.bin.unitsX}x${ex.bin.unitsY}x${ex.plan.heightUnits}u, depth ${fmt(effDepth, 2)}, STEP ${fmt(st.volumeMm3, 1)} vs mesh ${fmt(m.volume, 1)} mm^3 (${fmt(rel * 100, 4)} %, ` +
        `${st.faceCount} faces, ${ex.stepReport!.pieces[0]!.levelUsed}), ${mr.triangles} tris; raw outside pocket by ${fmt(worstOutside, 4)} mm, ray misses ${rayMisses}/${raw.length}; ` +
        `mesh ${Math.round(ex.timings.meshMs!)} ms, STEP ${Math.round(ex.timings.stepMs!)} ms`;
      summary.push(line);
      console.log(`[sweep] ${line}`);
      if (t.outlineParams.guaranteeFit) {
        expect(worstOutside).toBeLessThan(1e-6);
        expect(rayMisses).toBe(0);
      }
      expect(effDepth).toBeCloseTo(clamped ? room : t.pocketDepthMm, 6);
    });
  }
});
