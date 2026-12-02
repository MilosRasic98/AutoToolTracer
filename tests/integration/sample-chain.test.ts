/**
 * INTEGRATION 1: the sample photo through the whole chain, the way the app does it.
 *
 * pliers-coin.jpg -> analyzePhoto (default params) -> computeCalibration(26 mm) -> relinkTools
 * (= makeToolFromBlob: default outline params, default depth, suggested finger slot) ->
 * arrangeAndFit (auto-arrange + fit bin) -> derive (collectCutouts + buildBinPlan + checkLayout) ->
 * meshPiece at export quality -> assembleMeshExports (3MF + STL) -> buildStepDetailed -> stepExportFile.
 *
 * With GTT_WRITE_SAMPLES=1 the files are also written to samples/output/ (pliers-holder.*).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { defaultBinSpec, DEFAULT_OUTLINE_PARAMS, DEFAULT_POCKET_DEPTH_MM } from '@/core/defaults';
import { measurePiece } from '@/cad/mesh';
import { inspectStep } from '@/cad/step';
import { pieceFitsBed } from '@/state/exportFiles';
import { arrangeAndFit } from '@/state/actions';
import {
  analyseSample,
  exportAll,
  EXPORT_MESH_OPTS,
  fmt,
  manifoldReport,
  meshToSoup,
  parse3mf,
  parseBinaryStl,
  sampleTool,
  soupBBox,
  soupVolume,
  toSoup,
  WRITE_SAMPLES,
  writeSample,
  type Exported,
} from './helpers';

let ex: Exported;
let analyseMs = 0;

beforeAll(async () => {
  const { analysis, ms } = await analyseSample();
  analyseMs = ms;
  const { tool } = sampleTool(analysis, 26);
  const { tools, bin } = arrangeAndFit([tool], defaultBinSpec());
  ex = await exportAll(tools, bin, 'pliers-holder');
});

describe('sample photo -> 3MF / STL / STEP', () => {
  it('finds the coin and exactly one tool, and builds the tool the way the app does', async () => {
    const { analysis } = await analyseSample();
    expect(analysis.coin).not.toBeNull();
    expect(analysis.blobs.filter((b) => b.kind === 'coin').length).toBe(1);
    expect(analysis.blobs.filter((b) => b.kind === 'tool').length).toBe(1);
    const t = ex.tools[0]!;
    expect(ex.tools.length).toBe(1);
    expect(t.outlineParams).toEqual({ ...DEFAULT_OUTLINE_PARAMS });
    expect(t.pocketDepthMm).toBe(DEFAULT_POCKET_DEPTH_MM);
    expect(t.fingerCutouts.length).toBe(1);
    expect(t.fingerCutouts[0]!.shape).toBe('slot');
    expect(t.placement).not.toBeNull();
    console.log(
      `[chain] analyse ${fmt(analyseMs, 0)} ms; bin ${ex.bin.unitsX}x${ex.bin.unitsY}x${ex.plan.heightUnits}u (${ex.plan.heightMm} mm); ` +
        `placement ${JSON.stringify(t.placement)}; timings ${JSON.stringify(Object.fromEntries(Object.entries(ex.timings).map(([k, v]) => [k, Math.round(v)])))}`,
    );
  });

  it('has no layout issues and no plan warnings, and every piece fits the bed', () => {
    expect(ex.issues).toEqual([]);
    expect(ex.plan.warnings).toEqual([]);
    expect(ex.plan.pieces.length).toBe(1);
    for (const p of ex.plan.pieces) expect(pieceFitsBed(p, ex.bin.bedSizeMm)).toBe(true);
  });

  it('every exported mesh (MeshData, STL bytes, 3MF bytes) is a closed oriented 2-manifold', () => {
    const tm = parse3mf(ex.threeMf.bytes);
    expect(tm.unit).toBe('millimeter');
    expect(tm.files.sort()).toEqual(['3D/3dmodel.model', '[Content_Types].xml', '_rels/.rels']);
    expect(tm.objects.length).toBe(ex.plan.pieces.length);
    expect(ex.stls.length).toBe(ex.plan.pieces.length);
    ex.plan.pieces.forEach((p, i) => {
      const soups = {
        mesh: meshToSoup(ex.meshes[i]!),
        stl: parseBinaryStl(ex.stls[i]!.bytes).soup,
        '3mf': toSoup(tm.objects[i]!.positions, tm.objects[i]!.indices),
      };
      for (const [kind, soup] of Object.entries(soups)) {
        const r = manifoldReport(soup);
        console.log(`[chain] ${p.name} ${kind}: ${r.triangles} tris, ${r.vertices} verts, bad edges ${r.badEdges}, boundary ${r.boundaryEdges}, degenerate ${r.degenerate}, V-E+F ${r.eulerChar}`);
        expect(r.badEdges, kind).toBe(0);
        expect(r.boundaryEdges, kind).toBe(0);
        expect(r.degenerate, kind).toBe(0);
        expect(soupVolume(soup), kind).toBeGreaterThan(0); // outward orientation
      }
      expect(tm.objects[i]!.name).toBe(p.name);
    });
  });

  it('STEP: one valid solid per piece; STEP and mesh volumes agree within 0.05 %', async () => {
    const rep = ex.stepReport!;
    expect(rep.pieces.length).toBe(ex.plan.pieces.length);
    const back = await inspectStep(ex.step!.bytes);
    expect(back.solids.length).toBe(ex.plan.pieces.length);
    for (let i = 0; i < ex.plan.pieces.length; i++) {
      const p = ex.plan.pieces[i]!;
      const st = rep.pieces[i]!.stats;
      expect(st.solids).toBe(1);
      expect(st.valid).toBe(true);
      expect(back.solids[i]!.valid).toBe(true);
      const m = await measurePiece(p, EXPORT_MESH_OPTS);
      const stlVol = soupVolume(parseBinaryStl(ex.stls[i]!.bytes).soup);
      const relKernel = (st.volumeMm3 - m.volume) / m.volume;
      const relFile = (back.solids[i]!.volumeMm3 - stlVol) / stlVol;
      console.log(
        `[chain] ${p.name}: STEP ${fmt(st.volumeMm3, 1)} (read back ${fmt(back.solids[i]!.volumeMm3, 1)}, ${back.solids[i]!.faceCount} faces, fit ${rep.pieces[i]!.levelUsed}) ` +
          `mesh ${fmt(m.volume, 1)} STL ${fmt(stlVol, 1)} mm^3 -> rel ${fmt(relKernel * 100, 4)} % / ${fmt(relFile * 100, 4)} %; genus ${m.genus}`,
      );
      expect(Math.abs(relKernel)).toBeLessThan(5e-4);
      expect(Math.abs(relFile)).toBeLessThan(5e-4);
      // STEP solids are in the bin frame, meshes in the piece frame
      const bb = back.solids[i]!.bbox;
      for (let k = 0; k < 3; k++) {
        const o = k === 0 ? p.originMm.x : k === 1 ? p.originMm.y : 0;
        expect(Math.abs(bb.min[k]! - o - m.bbox.min[k]!)).toBeLessThan(0.01);
        expect(Math.abs(bb.max[k]! - o - m.bbox.max[k]!)).toBeLessThan(0.01);
      }
    }
  });

  it('file sizes and headers are sane', () => {
    const tm = ex.threeMf.bytes;
    const stl = ex.stls[0]!.bytes;
    const step = ex.step!.bytes;
    const n = ex.meshes[0]!.indices.length / 3;
    expect(ex.files.map((f) => f.name).sort()).toEqual(['pliers-holder.3mf', 'pliers-holder.stl']);
    expect(ex.step!.name).toBe('pliers-holder.step');
    expect(stl.byteLength).toBe(84 + 50 * n);
    expect(new TextDecoder().decode(stl.subarray(0, 5))).not.toBe('solid');
    expect(tm[0]).toBe(0x50); // 'PK'
    expect(tm[1]).toBe(0x4b);
    expect(tm.byteLength).toBeGreaterThan(20_000);
    expect(tm.byteLength).toBeLessThan(20_000_000);
    const head = new TextDecoder().decode(step.subarray(0, 4000));
    const text = new TextDecoder().decode(step);
    expect(head.startsWith('ISO-10303-21;')).toBe(true);
    expect(text.trimEnd().endsWith('END-ISO-10303-21;')).toBe(true);
    expect(head).toMatch(/AUTOMOTIVE_DESIGN/);
    expect(text).toMatch(/SI_UNIT\(\.MILLI\.,\.METRE\.\)/);
    expect(text).toContain(`PRODUCT('${ex.plan.pieces[0]!.name}'`);
    expect(step.byteLength).toBeGreaterThan(50_000);
    expect(step.byteLength).toBeLessThan(30_000_000);
    console.log(`[chain] sizes: 3MF ${tm.byteLength} B, STL ${stl.byteLength} B (${n} tris), STEP ${step.byteLength} B`);
  });

  it('writes samples/output/pliers-holder.{3mf,stl,step} (only with GTT_WRITE_SAMPLES=1)', () => {
    if (!WRITE_SAMPLES) return;
    const out: string[] = [];
    for (const f of [...ex.files, ex.step!]) out.push(`${writeSample(f.name, f.bytes)} (${f.bytes.byteLength} B)`);
    const soup = parseBinaryStl(ex.stls[0]!.bytes).soup;
    const bb = soupBBox(soup);
    const tm = parse3mf(ex.threeMf.bytes);
    const tbb = soupBBox(toSoup(tm.objects[0]!.positions, tm.objects[0]!.indices, tm.objects[0]!.transform));
    console.log(`[samples] wrote\n  ${out.join('\n  ')}`);
    console.log(
      `[samples] pliers-holder: ${soup.length / 9} triangles; STL bbox [${bb.min.map((v) => fmt(v, 2))}]..[${bb.max.map((v) => fmt(v, 2))}]; ` +
        `3MF placed bbox [${tbb.min.map((v) => fmt(v, 2))}]..[${tbb.max.map((v) => fmt(v, 2))}]; STEP faces ${ex.stepReport!.pieces.map((p) => p.stats.faceCount).join(',')}, ` +
        `bbox ${JSON.stringify(ex.stepReport!.pieces.map((p) => p.stats.bbox))}`,
    );
  });
});
