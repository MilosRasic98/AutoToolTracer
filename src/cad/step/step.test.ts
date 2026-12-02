import ClipperLib from 'clipper-lib';
import { describe, expect, it } from 'vitest';
import { profileToPoly } from '@/core/geometry2d';
import { HEIGHT_UNIT_MM } from '@/core/constants';
import type { BinPiece, Poly, Profile2D, Ring, Vec2 } from '@/core/types';
import { loadOpenCascade } from '@/core/wasm/loadOpenCascade';
import { buildStepDetailed, inspectStep, measureStepPiece } from './index';
import { Bag, buildPieceSolid, cutSplitIndex, onlyTouching } from './occ';
import { centroid } from '@/core/geometry2d';
import type { ToolItem } from '@/core/types';
import { defaultBinSpec } from '@/core/defaults';
import { buildBinPlan, seamNotes } from '@/gridfinity';
import { collectCutouts } from '@/layout';
import { centreOn } from '@/outline/testShapes';
import { defaultOutlineParams } from '@/core/defaults';
import type { OutlineParams } from '@/core/types';
import { measurePiece } from '@/cad/mesh';
import { computePocketUncached } from '@/outline';
import { barShape, pliersShape, wrenchShape, type TestTool } from '@/outline/testShapes';
import {
  binPiece,
  circleSamples,
  filletedPolygon,
  plainBinVolume,
  rr,
  rrArea,
  rrLoftVolume,
  samplePath,
  wrenchVerts,
} from './test/fixtures';

const text = (b: Uint8Array) => new TextDecoder().decode(b);

// ---------------- independent area computation (clipper, exact curves sampled very densely) ----------------

const SCALE = 1e6;
function toPath(r: Ring): ClipperLib.IntPoint[] {
  return r.map((p) => ({ X: Math.round(p.x * SCALE), Y: Math.round(p.y * SCALE) }));
}
function unionArea(polys: Poly[]): number {
  const c = new ClipperLib.Clipper();
  for (const p of polys) {
    c.AddPaths([toPath(p.outer), ...p.holes.map(toPath)], ClipperLib.PolyType.ptSubject, true);
  }
  const sol: ClipperLib.Paths = [];
  c.Execute(ClipperLib.ClipType.ctUnion, sol, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
  return sol.reduce((s, path) => s + ClipperLib.Clipper.Area(path), 0) / (SCALE * SCALE);
}

function rotateAbout(pts: Vec2[], c: Vec2, deg: number): Vec2[] {
  const a = (deg * Math.PI) / 180;
  const co = Math.cos(a);
  const si = Math.sin(a);
  return pts.map((p) => ({ x: c.x + (p.x - c.x) * co - (p.y - c.y) * si, y: c.y + (p.x - c.x) * si + (p.y - c.y) * co }));
}

/** Smooth wrench pocket: 'input' = n-point profile for the plan, 'exact' = dense poly for reference areas. */
function wrench(cx: number, cy: number, length: number, n: number, rotDeg = 0) {
  const { pieces } = filletedPolygon(rotateAbout(wrenchVerts(cx, cy, length), { x: cx, y: cy }, rotDeg), 1.5);
  const profile: Profile2D = { kind: 'polygon', poly: { outer: samplePath(pieces, n), holes: [] }, smooth: true };
  const exact: Poly = { outer: samplePath(pieces, 40000), holes: [] };
  return { profile, exact };
}

/** Removed volume of prism cuts that all open on the top face at H (layered union areas). */
function cutVolume(cuts: { exact: Poly; depth: number }[]): number {
  const depths = [...new Set(cuts.map((c) => c.depth))].sort((a, b) => a - b);
  let v = 0;
  let prev = 0;
  for (const d of depths) {
    const active = cuts.filter((c) => c.depth >= d).map((c) => c.exact);
    v += unionArea(active) * (d - prev);
    prev = d;
  }
  return v;
}

/** Face statistics of a built piece: total, B-spline-surface faces, horizontal faces at height z. */
async function faceInfo(piece: BinPiece, z: number) {
  const oc = await loadOpenCascade();
  const res = buildPieceSolid(oc, piece);
  const bag = new Bag();
  try {
    let faces = 0;
    let bsplineFaces = 0;
    let horizontalAtZ = 0;
    const ex = bag.add(new oc.TopExp_Explorer(res.solid, oc.TopAbs_ShapeEnum.TopAbs_FACE, oc.TopAbs_ShapeEnum.TopAbs_SHAPE));
    for (; ex.More(); ex.Next()) {
      faces++;
      const f = bag.add(oc.TopoDS.Face(bag.add(ex.Current())));
      const ad = bag.add(new oc.BRepAdaptor_Surface(f, true));
      const type = ad.GetType();
      if (type === oc.GeomAbs_SurfaceType.GeomAbs_SurfaceOfExtrusion || type === oc.GeomAbs_SurfaceType.GeomAbs_BSplineSurface) bsplineFaces++;
      const box = bag.add(new oc.Bnd_Box());
      oc.BRepBndLib.Add(f, box, false);
      if (Math.abs(box.GetZMin() - z) < 1e-4 && Math.abs(box.GetZMax() - z) < 1e-4) horizontalAtZ++;
    }
    return { faces, bsplineFaces, horizontalAtZ };
  } finally {
    bag.free();
    res.solid.delete();
  }
}

function relErr(a: number, b: number): number {
  return Math.abs(a - b) / Math.abs(b);
}

describe('STEP export', () => {
  it('plain 1x1 bin matches the analytic volume', async () => {
    const piece = binPiece('bin-1x1', { nx: 1, ny: 1, heightUnits: 3 });
    const res = await buildStepDetailed([piece]);
    const s = res.pieces[0]!.stats;
    const expected = plainBinVolume(1, 1, 3);
    expect(text(res.bytes.subarray(0, 12))).toBe('ISO-10303-21');
    const t = text(res.bytes);
    expect(t).toMatch(/SI_UNIT\(\.MILLI\.,\.METRE\.\)/);
    expect(t).toContain('MANIFOLD_SOLID_BREP');
    expect(t).toMatch(/AUTOMOTIVE_DESIGN/); // AP214
    // colour written as the requested sRGB value (default #c8ccd0)
    expect(t).toMatch(/COLOUR_RGB\('[^']*',0\.78/);
    expect(t).toContain("'bin-1x1'");
    expect(t.trimEnd().endsWith('END-ISO-10303-21;')).toBe(true);
    expect(s.solids).toBe(1);
    expect(s.valid).toBe(true);
    expect(relErr(s.volumeMm3, expected)).toBeLessThan(1e-4);
    expect(s.bbox.min[0]).toBeCloseTo(0.25, 4);
    expect(s.bbox.max[0]).toBeCloseTo(41.75, 4);
    expect(s.bbox.min[2]).toBeCloseTo(0, 4);
    expect(s.bbox.max[2]).toBeCloseTo(21, 4);
    // the foot/body joint is merged: few faces (bottom, 3 x 8 foot faces, 8 body sides, ledge, top)
    expect(s.faceCount).toBeLessThanOrEqual(36);
  });

  it('magnet holes', async () => {
    const piece = binPiece('mag', { nx: 1, ny: 1, heightUnits: 3, magnets: true });
    const m = await measureStepPiece(piece);
    const expected = plainBinVolume(1, 1, 3) - 4 * Math.PI * 3.25 * 3.25 * 2.4;
    expect(m.valid).toBe(true);
    expect(relErr(m.volumeMm3, expected)).toBeLessThan(1e-4);
  });

  it('2x1 with a smooth 600-point pocket, overlapping stadium finger cutout (same depth) and a circle', async () => {
    const H = 4 * HEIGHT_UNIT_MM;
    const w = wrench(42, 21, 56, 600);
    const stadium = rr(42, 21, 30, 16, 8, 75);
    const circle: Profile2D = { kind: 'circle', cx: 16, cy: 28, r: 6 };
    const piece = binPiece('wrench-2x1', {
      nx: 2,
      ny: 1,
      heightUnits: 4,
      cuts: [
        { profile: w.profile, depthMm: 15 },
        { profile: stadium, depthMm: 15 },
        { profile: circle, depthMm: 10 },
      ],
    });
    const res = await buildStepDetailed([piece]);
    const rep = res.pieces[0]!;
    console.log('2x1 wrench:', res.totalMs.toFixed(0), 'ms', rep.timingsMs, rep.fits, rep.stats);
    expect(rep.stats.solids).toBe(1);
    expect(rep.stats.valid).toBe(true);
    expect(rep.levelUsed).toBe('spline');
    const fit = rep.fits.find((f) => f.ring === 'outer')!;
    expect(fit.level).toBe('spline');
    expect(fit.segments).toBe(1);
    expect(fit.vertexDeviationMm).toBeLessThan(0.03);
    const removed = cutVolume([
      { exact: w.exact, depth: 15 },
      { exact: profileToPoly(stadium, 0.0005), depth: 15 },
      { exact: profileToPoly(circle, 0.0005), depth: 10 },
    ]);
    const expected = plainBinVolume(2, 1, 4) - removed;
    console.log('volume', rep.stats.volumeMm3, 'expected', expected, 'rel', relErr(rep.stats.volumeMm3, expected));
    expect(relErr(rep.stats.volumeMm3, expected)).toBeLessThan(0.002);
    expect(rep.stats.bbox.max[2]).toBeCloseTo(H, 4);
    expect(rep.stats.bbox.min[0]).toBeCloseTo(0.25, 4);
    expect(rep.stats.bbox.max[0]).toBeCloseTo(83.75, 4);
    expect(rep.stats.bbox.max[1]).toBeCloseTo(41.75, 4);

    // re-import gives the same solid
    const info = await inspectStep(res.bytes);
    expect(info.solids).toHaveLength(1);
    expect(info.solids[0]!.valid).toBe(true);
    expect(relErr(info.solids[0]!.volumeMm3, rep.stats.volumeMm3)).toBeLessThan(1e-5);
    expect(text(res.bytes)).toContain('B_SPLINE_CURVE_WITH_KNOTS');
  });

  it('a smooth pocket wall is a handful of faces and an equal-depth floor is one face', async () => {
    const H = 28;
    const plain = await faceInfo(binPiece('p', { nx: 2, ny: 1, heightUnits: 4 }), H - 12);
    const w = wrench(42, 21, 56, 900);
    const one = await faceInfo(binPiece('w', { nx: 2, ny: 1, heightUnits: 4, cuts: [{ profile: w.profile, depthMm: 12 }] }), H - 12);
    console.log('faces plain', plain.faces, 'with pocket', one.faces, 'wall', one.bsplineFaces);
    // wall = a few B-spline faces (one spline curve, split every ~64 spans), + 1 floor
    expect(one.bsplineFaces).toBeGreaterThanOrEqual(1);
    expect(one.bsplineFaces).toBeLessThanOrEqual(6);
    expect(one.faces - plain.faces).toBe(one.bsplineFaces + 1);
    expect(one.horizontalAtZ).toBe(1);
    // pocket + overlapping finger slot at the same depth: the floor is ONE merged face
    const both = await faceInfo(
      binPiece('wf', {
        nx: 2,
        ny: 1,
        heightUnits: 4,
        cuts: [
          { profile: w.profile, depthMm: 12 },
          { profile: rr(42, 21, 30, 16, 8, 90), depthMm: 12 },
        ],
      }),
      H - 12,
    );
    console.log('with finger', both);
    expect(both.horizontalAtZ).toBe(1);
    expect(both.faces - plain.faces).toBeLessThanOrEqual(16);
  });

  it('pocket with an island', async () => {
    const { pieces, area } = filletedPolygon(
      [
        { x: 10, y: 8 },
        { x: 74, y: 8 },
        { x: 74, y: 34 },
        { x: 10, y: 34 },
      ],
      4,
    );
    const outer = samplePath(pieces, 700);
    const hole = circleSamples(42, 21, 6, 240, true);
    const profile: Profile2D = { kind: 'polygon', poly: { outer, holes: [hole] }, smooth: true };
    const piece = binPiece('island', { nx: 2, ny: 1, heightUnits: 4, cuts: [{ profile, depthMm: 14 }] });
    const res = await buildStepDetailed([piece]);
    const rep = res.pieces[0]!;
    console.log('island', rep.fits, rep.stats);
    expect(rep.stats.solids).toBe(1);
    expect(rep.stats.valid).toBe(true);
    expect(rep.fits.every((f) => f.level === 'spline')).toBe(true);
    const expected = plainBinVolume(2, 1, 4) - (area - Math.PI * 36) * 14;
    expect(relErr(rep.stats.volumeMm3, expected)).toBeLessThan(0.002);
    const info = await inspectStep(res.bytes);
    expect(info.solids).toHaveLength(1);
  });

  it('two-piece plan: separate named solids at their assembled positions', async () => {
    const a = binPiece('Left part', { nx: 2, ny: 1, heightUnits: 3, magnets: true, cuts: [{ profile: wrench(42, 21, 56, 500).profile, depthMm: 10 }] });
    const b = binPiece('Right part', { nx: 1, ny: 1, heightUnits: 3, cuts: [{ profile: { kind: 'circle', cx: 21, cy: 21, r: 10 }, depthMm: 8 }] }, { x: 84, y: 0 });
    const res = await buildStepDetailed([a, b]);
    const t = text(res.bytes);
    expect(t).toContain("'Left part'");
    expect(t).toContain("'Right part'");
    const info = await inspectStep(res.bytes);
    expect(info.solids).toHaveLength(2);
    const vols = res.pieces.map((p) => p.stats.volumeMm3);
    const back = info.solids.map((s) => s.volumeMm3);
    for (const v of vols) expect(back.some((w) => relErr(w, v) < 1e-5)).toBe(true);
    const right = info.solids.find((s) => s.bbox.min[0] > 80)!;
    expect(right.bbox.min[0]).toBeCloseTo(84.25, 3);
    expect(right.bbox.max[0]).toBeCloseTo(125.75, 3);
    expect(relErr(res.pieces[1]!.stats.volumeMm3, plainBinVolume(1, 1, 3) - Math.PI * 100 * 8)).toBeLessThan(1e-4);
  });

  it('stacking lip (cut lofts) and a plain (smooth: false) polygon pocket', async () => {
    const H = 3 * HEIGHT_UNIT_MM;
    const base = binPiece('lip', { nx: 1, ny: 1, heightUnits: 3 });
    const W = 41.5;
    const inner = (d: number) => rr(21, 21, W - 2 * d, W - 2 * d, 3.75 - d);
    const hex: Ring = Array.from({ length: 6 }, (_, k) => ({ x: 21 + 8 * Math.cos((k * Math.PI) / 3), y: 21 + 8 * Math.sin((k * Math.PI) / 3) }));
    const adds = base.ops.filter((o) => o.mode === 'add');
    const piece: BinPiece = {
      ...base,
      ops: [
        ...adds,
        { type: 'prism', mode: 'add', profile: rr(21, 21, W, W, 3.75), z0: H, z1: H + 3.9 },
        { type: 'loft', mode: 'cut', bottom: inner(2.6), top: inner(1.9), z0: H, z1: H + 0.7 },
        { type: 'prism', mode: 'cut', profile: inner(1.9), z0: H + 0.7, z1: H + 2.5 },
        { type: 'loft', mode: 'cut', bottom: inner(1.9), top: inner(0.5), z0: H + 2.5, z1: H + 3.9 },
        { type: 'prism', mode: 'cut', profile: inner(0.5), z0: H + 3.9, z1: H + 4.9 },
        { type: 'prism', mode: 'cut', profile: { kind: 'polygon', poly: { outer: hex, holes: [] }, smooth: false }, z0: H - 6, z1: H + 4.9 },
      ],
    };
    const m = await measureStepPiece(piece);
    const a = (d: number) => rrArea(W - 2 * d, W - 2 * d, 3.75 - d);
    const lip = a(0) * 3.9 - rrLoftVolume(W - 5.2, W - 5.2, 1.15, W - 3.8, W - 3.8, 1.85, 0.7) - a(1.9) * 1.8 - rrLoftVolume(W - 3.8, W - 3.8, 1.85, W - 1, W - 1, 3.25, 1.4);
    const hexArea = (3 * Math.sqrt(3) / 2) * 64;
    const expected = plainBinVolume(1, 1, 3) + lip - hexArea * 6;
    expect(m.valid).toBe(true);
    expect(relErr(m.volumeMm3, expected)).toBeLessThan(1e-4);
    expect(m.bbox.max[2]).toBeCloseTo(H + 3.9, 4);
  });

  it('stadium / circle-like rounded rects and stadium lofts', async () => {
    const base = binPiece('st', { nx: 2, ny: 1, heightUnits: 4 });
    const H = 28;
    const piece: BinPiece = {
      ...base,
      ops: [
        ...base.ops,
        { type: 'prism', mode: 'cut', profile: rr(20, 21, 20, 10, 5, 33), z0: H - 5, z1: H + 1 },
        { type: 'prism', mode: 'cut', profile: rr(60, 21, 12, 12, 6, 0), z0: H - 5, z1: H + 1 },
        { type: 'loft', mode: 'cut', bottom: rr(42, 10, 10, 4, 2, 0), top: rr(42, 10, 14, 8, 4, 0), z0: H - 3, z1: H },
        // stadium -> ordinary rounded rect (different edge structure)
        { type: 'loft', mode: 'cut', bottom: rr(42, 31, 10, 4, 2, 0), top: rr(42, 31, 14, 10, 3, 0), z0: H - 3, z1: H },
      ],
    };
    const m = await measureStepPiece(piece);
    const expected =
      plainBinVolume(2, 1, 4) -
      rrArea(20, 10, 5) * 5 -
      Math.PI * 36 * 5 -
      rrLoftVolume(10, 4, 2, 14, 8, 4, 3) -
      rrLoftVolume(10, 4, 2, 14, 10, 3, 3);
    expect(m.valid).toBe(true);
    expect(relErr(m.volumeMm3, expected)).toBeLessThan(1e-4);
  });

  it('multi-spline level gives G1 joints and a valid solid', async () => {
    const w = wrench(42, 21, 56, 600);
    const piece = binPiece('ms', { nx: 2, ny: 1, heightUnits: 4, cuts: [{ profile: w.profile, depthMm: 12 }] });
    const m = await measureStepPiece(piece, { maxFitLevel: 'multiSpline' });
    const f = m.fits[0]!;
    console.log('multiSpline', f);
    expect(m.valid).toBe(true);
    expect(m.levelUsed).toBe('multiSpline');
    expect(f.level).toBe('multiSpline');
    expect(f.vertexDeviationMm).toBeLessThan(0.03);
    const removed = cutVolume([{ exact: w.exact, depth: 12 }]);
    expect(relErr(m.volumeMm3, plainBinVolume(2, 1, 4) - removed)).toBeLessThan(0.002);
  });

  it('does not leak kernel memory over repeated exports', async () => {
    const oc = await loadOpenCascade();
    const piece = binPiece('leak', { nx: 2, ny: 1, heightUnits: 4, magnets: true, cuts: [{ profile: wrench(42, 21, 56, 600).profile, depthMm: 12 }, { profile: rr(42, 21, 30, 16, 8, 75), depthMm: 12 }] });
    for (let i = 0; i < 3; i++) await buildStepDetailed([piece]);
    const before = oc.wasmMemory.buffer.byteLength;
    for (let i = 0; i < 12; i++) await buildStepDetailed([piece]);
    expect(oc.wasmMemory.buffer.byteLength).toBe(before);
  });

  it('refuses a plan that cuts a piece in two (instead of exporting garbage)', async () => {
    const piece = binPiece('split', { nx: 1, ny: 1, heightUnits: 2, cuts: [{ profile: rr(21, 21, 4, 60, 1), depthMm: 20 }] });
    const err = await buildStepDetailed([piece]).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.name).toBe('StepPlanError');
    expect(err?.message).toMatch(/separate solids/);
    // built once: no glue retry, no fit-level fallback for a property of the plan
    expect(err?.message.match(/profiles/g)).toHaveLength(1);
  });

  it('glues the add run only when the add solids merely touch', () => {
    const feet = binPiece('g', { nx: 2, ny: 2, heightUnits: 3 }).ops.filter((o) => o.mode === 'add');
    expect(onlyTouching(feet)).toBe(true);
    expect(onlyTouching([...feet, { type: 'prism', mode: 'add', profile: rr(42, 42, 10, 10, 1), z0: 3, z1: 30 }])).toBe(false);
  });

  it('reports progress', async () => {
    const stages: [string, number][] = [];
    await buildStepDetailed([binPiece('p', { nx: 1, ny: 1, heightUnits: 2 })], { onProgress: (s, f) => stages.push([s, f]) });
    expect(stages.length).toBeGreaterThan(3);
    expect(stages[stages.length - 1]![1]).toBe(1);
    for (let i = 1; i < stages.length; i++) expect(stages[i]![1]).toBeGreaterThanOrEqual(stages[i - 1]![1]);
  });

  it('polyline fallback level still gives a valid solid', async () => {
    const w = wrench(42, 21, 56, 400);
    const m = await measureStepPiece(binPiece('w', { nx: 2, ny: 1, heightUnits: 4, cuts: [{ profile: w.profile, depthMm: 12 }] }), { maxFitLevel: 'polyline' });
    expect(m.valid).toBe(true);
    expect(m.levelUsed).toBe('polyline');
    expect(m.faceCount).toBeGreaterThan(100); // facets (collinear ones are merged by unify)
  });
});

describe('real outlines (computePocket) export as a few smooth faces', () => {
  const shapes: [string, () => TestTool, Partial<OutlineParams>][] = [
    ['wrench default', () => wrenchShape(1), {}],
    ['pliers default', () => pliersShape(2), {}],
    ['bar default', () => barShape(60, 12, 3), {}],
    ['wrench smoothing 0', () => wrenchShape(1), { smoothingMm: 0 }],
    ['wrench clearance 3 (notch artefact)', () => wrenchShape(1), { clearanceMm: 3 }],
  ];
  for (const [name, make, params] of shapes) {
    it(name, async () => {
      const t = make();
      const pocketRing = computePocketUncached(t.outline, t.holes, { ...defaultOutlineParams(), ...params })[0]!.outer;
      // centre it in a 5x2 bin
      let cx = 0;
      let cy = 0;
      for (const p of pocketRing) {
        cx += p.x / pocketRing.length;
        cy += p.y / pocketRing.length;
      }
      const outer = pocketRing.map((p) => ({ x: p.x - cx + 105, y: p.y - cy + 42 }));
      const piece = binPiece('real', { nx: 5, ny: 2, heightUnits: 4, cuts: [{ profile: { kind: 'polygon', poly: { outer, holes: [] }, smooth: true }, depthMm: 12 }] });
      const plain = await faceInfo(binPiece('plain', { nx: 5, ny: 2, heightUnits: 4 }), 28 - 12);
      const f = await faceInfo(piece, 28 - 12);
      const m = await measureStepPiece(piece);
      const mesh = await measurePiece(piece, { tolMm: 0.002 });
      const fit = m.fits[0]!;
      console.log(`REAL ${name}: ${pocketRing.length} pts -> ${fit.level}, ${fit.segments} curves, ${fit.poles} poles, wall faces ${f.faces - plain.faces - 1} (${f.bsplineFaces} B-spline), dev ${fit.vertexDeviationMm.toFixed(4)}/${fit.polygonDeviationMm.toFixed(4)}, vol rel ${((m.volumeMm3 - mesh.volume) / mesh.volume).toExponential(2)}`);
      expect(fit.level).not.toBe('polyline');
      expect(m.levelUsed).toBe(fit.level);
      expect(f.faces - plain.faces - 1).toBeLessThanOrEqual(40);
      expect(f.horizontalAtZ).toBe(1);
      expect(Math.abs(m.volumeMm3 - mesh.volume) / mesh.volume).toBeLessThan(2e-4);
    });
  }
});

describe('STEP timings', () => {
  function multiPocketPiece(id: string, nx: number, ny: number, count: number, magnets: boolean): BinPiece {
    const W = nx * 42;
    const D = ny * 42;
    const length = Math.min(W - 40, 150);
    const cuts = [];
    for (let k = 0; k < count; k++) {
      const cy = (D * (k + 0.5)) / count;
      const wr = wrench(W / 2, cy, length, 600 + 150 * k, k % 2 ? 180 : 0);
      cuts.push({ profile: wr.profile, depthMm: 12 + k });
      // finger slot across each pocket
      cuts.push({ profile: rr(W / 2, cy, 26, 14, 7, 90 + 10 * k), depthMm: 12 + k });
    }
    return binPiece(id, { nx, ny, heightUnits: 4, magnets, cuts });
  }

  it('real 5x5: six computePocket tools with slots, magnets and a stacking lip', async () => {
    const tools: ToolItem[] = [];
    for (let k = 0; k < 6; k++) {
      const t0 = k % 2 ? pliersShape(k + 2) : wrenchShape(k + 1);
      const t = centreOn(t0, centroid(t0.outline));
      tools.push({
        id: `t${k}`,
        name: `tool ${k}`,
        photoId: 'p',
        blobId: 'b',
        outline: t.outline,
        holes: t.holes,
        pxToLocal: [1, 0, 0, -1, 0, 0],
        outlineParams: defaultOutlineParams(),
        pocketDepthMm: 14,
        placement: { x: 105, y: 20 + 34 * k, rotationDeg: 0, flipped: false },
        fingerCutouts: [{ id: 'f', shape: 'slot', x: 0, y: 0, diameterMm: 20, lengthMm: 40, rotationDeg: 90, depthMm: null }],
      });
    }
    const plan = buildBinPlan({ ...defaultBinSpec(), unitsX: 5, unitsY: 5, heightUnits: 4, magnetHoles: true, stackingLip: true }, collectCutouts(tools));
    expect(plan.pieces).toHaveLength(1);
    const piece = plan.pieces[0]!;
    expect(cutSplitIndex(piece.ops.filter((o) => o.mode === 'cut'))).toBeGreaterThan(0);
    const res = await buildStepDetailed([piece]);
    const rep = res.pieces[0]!;
    const mesh = await measurePiece(piece, { tolMm: 0.002 });
    const rel = (rep.stats.volumeMm3 - mesh.volume) / mesh.volume;
    const t = Object.fromEntries(Object.entries(rep.timingsMs).map(([k, v]) => [k, Math.round(v)]));
    console.log(`TIMING real 5x5: total ${res.totalMs.toFixed(0)} ms`, t, `faces ${rep.stats.faceCount}, vol rel ${rel.toExponential(2)}, fits`, rep.fits.map((f) => `${f.level}/${f.poles}p`).join(' '));
    expect(rep.stats.solids).toBe(1);
    expect(rep.stats.valid).toBe(true);
    expect(rep.levelUsed).toBe('spline');
    expect(Math.abs(rel)).toBeLessThan(1e-4);
    // single multi-tool cut: ~9.5 s; split cut: ~3 s (generous bound for slower machines)
    expect(rep.timingsMs.cut!).toBeLessThan(6000);
  });

  it('1x1, 3x2 (3 pockets), 5x5 (6 pockets)', async () => {
    const cases: [string, BinPiece][] = [
      ['1x1', binPiece('1x1', { nx: 1, ny: 1, heightUnits: 3, magnets: true })],
      ['3x2', multiPocketPiece('3x2', 3, 2, 3, true)],
      ['5x5', multiPocketPiece('5x5', 5, 5, 6, true)],
    ];
    for (const [name, piece] of cases) {
      const res = await buildStepDetailed([piece]);
      const rep = res.pieces[0]!;
      const t = Object.fromEntries(Object.entries(rep.timingsMs).map(([k, v]) => [k, Math.round(v)]));
      console.log(
        `TIMING ${name}: total ${res.totalMs.toFixed(0)} ms`,
        t,
        `faces ${rep.stats.faceCount}, ${(res.bytes.length / 1024).toFixed(0)} kB, level ${rep.levelUsed}, fits`,
        rep.fits.map((f) => `${f.level}/${f.poles}p/${f.vertexDeviationMm.toFixed(3)}`).join(' '),
      );
      expect(rep.stats.solids).toBe(1);
      expect(rep.stats.valid).toBe(true);
      expect(rep.levelUsed).toBe('spline');
      expect(res.totalMs).toBeLessThan(30_000);
    }
  });
});

// ------------------------------------------------------------------------------------------
// sheared prisms, regular bins, drawers
// ------------------------------------------------------------------------------------------

import { BIN_CASES, binRegion, hexRing, SHEAR_CASES } from './test/drawerCases';
import { pieceToManifold } from '@/cad/mesh';
import { loadManifold } from '@/core/wasm/loadManifold';
import type { BinSpec as Spec2, GridRegion, PlacedCutout } from '@/core/types';

const drawerSpec = (o: Partial<Spec2> = {}): Spec2 => ({ ...defaultBinSpec(), heightUnits: 3, ...o });

describe('sheared prisms (STEP, cross-kernel)', () => {
  for (const sc of SHEAR_CASES) {
    it(`${sc.name}: exact oblique prism, one valid solid, volumes agree`, async () => {
      const H = 21;
      const base = binPiece('shear', { nx: 2, ny: 1, heightUnits: 3 });
      const cut = { type: 'prism' as const, mode: 'cut' as const, profile: sc.profile, z0: 9, z1: H + 1, shearMm: { x: 7, y: -4 } };
      const piece: BinPiece = { ...base, ops: [...base.ops, cut] };
      const lone: BinPiece = { ...base, ops: [{ ...cut, mode: 'add' }] };
      const [s, sl] = [await measureStepPiece(piece), await measureStepPiece(lone)];
      const [m, ml] = [await measurePiece(piece, { tolMm: 0.002 }), await measurePiece(lone, { tolMm: 0.002 })];
      expect(s.valid).toBe(true);
      expect(sl.valid).toBe(true);
      if (sc.area !== null) {
        expect(relErr(sl.volumeMm3, sc.area * (H + 1 - 9))).toBeLessThan(sc.profile.kind === 'polygon' ? 1e-6 : 1e-5);
        expect(relErr(s.volumeMm3, plainBinVolume(2, 1, 3) - sc.area * (H - 9))).toBeLessThan(1e-5);
      }
      expect(relErr(s.volumeMm3, m.volume)).toBeLessThan(2e-4);
      // a lone curved prism is all curve: the mesh's inscribed polygon (tol 0.002) is ~5e-4 smaller
      expect(relErr(sl.volumeMm3, ml.volume)).toBeLessThan(sc.profile.kind === 'polygon' && !sc.profile.smooth ? 1e-6 : 1e-3);
      // top cap translated by the shear
      expect(sl.bbox.max[0]).toBeCloseTo(ml.bbox.max[0], 2);
      expect(sl.bbox.min[1]).toBeCloseTo(ml.bbox.min[1], 2);
      if (sc.profile.kind === 'polygon' && sc.profile.smooth) expect(s.levelUsed).toBe('spline');
    });
  }
  it('sheared prisms are boxed with their swept extent (glue only when solids merely touch)', () => {
    const a = { type: 'prism' as const, mode: 'add' as const, profile: rr(10, 10, 4, 4, 1), z0: 0, z1: 10 };
    const b = { type: 'prism' as const, mode: 'add' as const, profile: rr(20, 10, 4, 4, 1), z0: 0, z1: 10 };
    expect(onlyTouching([a, b])).toBe(true);
    expect(onlyTouching([{ ...a, shearMm: { x: 8, y: 0 } }, b])).toBe(false);
  });
});

/** volume of the mesh kernel and the B-rep for one piece */
async function bothKernels(piece: BinPiece) {
  const s = await measureStepPiece(piece);
  const m = await measurePiece(piece, { tolMm: 0.002 });
  return { s, m, rel: relErr(s.volumeMm3, m.volume) };
}

describe('regular bins (STEP, cross-kernel)', () => {
  it('1x1, one compartment: analytic volume', async () => {
    const plan = buildBinPlan(drawerSpec({ unitsX: 1, unitsY: 1, heightUnits: 6 }), [], [binRegion(1, 1, {})]);
    const { s, rel } = await bothKernels(plan.pieces[0]!);
    const analytic = plainBinVolume(1, 1, 6) - rrArea(41.5 - 2.4, 41.5 - 2.4, 2.55) * (42 - 7);
    expect(s.valid).toBe(true);
    expect(relErr(s.volumeMm3, analytic)).toBeLessThan(1e-5);
    expect(rel).toBeLessThan(2e-4);
  });
  for (const [name, nx, ny, p, over] of BIN_CASES) {
    it(`${name}: one valid solid, volumes agree`, async () => {
      const plan = buildBinPlan(drawerSpec({ unitsX: nx, unitsY: ny, heightUnits: 6, ...over }), [], [binRegion(nx, ny, p)]);
      const { s, rel } = await bothKernels(plan.pieces[0]!);
      expect(s.valid).toBe(true);
      expect(rel).toBeLessThan(2e-4);
      expect(s.bbox.max[2]).toBeCloseTo(over.stackingLip ? 45.9 : 42, 3);
    });
  }
});

/** the 60-hole leaning hex array (6 rows x 10 columns, 1/4" bits, 20 degrees) on a 5x5 holder */
function hexRack(cx: number, cy: number, tiltDeg: number, rows = 6, cols = 10, round = false): PlacedCutout[] {
  const af = 6.35 + 0.3;
  const pitchX = af / (Math.sqrt(3) / 2) + 2.5;
  const pitchY = af + 3 + 6;
  const out: PlacedCutout[] = [];
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < cols; i++) {
      const depth = 12;
      out.push({
        toolId: 'rack',
        kind: 'hole',
        profile: round
          ? { kind: 'circle', cx: cx + (i - (cols - 1) / 2) * pitchX, cy: cy + (j - (rows - 1) / 2) * pitchY, r: af / 2 }
          : { kind: 'polygon', smooth: false, poly: { outer: hexRing(cx + (i - (cols - 1) / 2) * pitchX, cy + (j - (rows - 1) / 2) * pitchY, af), holes: [] } },
        depthMm: depth,
        bottomOffsetMm: { x: 0, y: -depth * Math.tan((tiltDeg * Math.PI) / 180) },
      });
    }
  return out;
}

describe('drawer end to end (both kernels)', () => {
  it('holder pieces + two bins + an empty area + leaning holes + a pocket', async () => {
    const regions: GridRegion[] = [
      { ...binRegion(2, 2, { compartmentsX: 2, labelTab: true }, 'Screws'), cell: { i0: 5, j0: 0, nx: 2, ny: 2 } },
      { ...binRegion(1, 3, { compartmentsY: 3 }, 'Bits'), cell: { i0: 6, j0: 2, nx: 1, ny: 3 } },
      { id: 'gap', name: 'gap', kind: 'empty', cell: { i0: 0, j0: 4, nx: 2, ny: 1 } },
    ];
    const cutouts: PlacedCutout[] = [
      ...hexRack(105, 60, 20, 3, 8),
      { toolId: 'w', kind: 'pocket', profile: wrench(100, 140, 120, 600).profile, depthMm: 12 },
      { toolId: 'lbl', kind: 'label', profile: rr(150, 110, 40, 12, 1.5), depthMm: 0.6 },
    ];
    const plan = buildBinPlan(drawerSpec({ unitsX: 7, unitsY: 5, heightUnits: 4, magnetHoles: true, stackingLip: true }), cutouts, regions);
    expect(plan.warnings).toEqual([]);
    // the wrench runs across a seam, the rack crowds one
    const notes = seamNotes(drawerSpec({ unitsX: 7, unitsY: 5, heightUnits: 4, magnetHoles: true, stackingLip: true }), cutouts, regions);
    expect(notes.some((n) => n.ownerId === 'w' && n.kind === 'crosses')).toBe(true);
    expect(notes.some((n) => n.ownerId === 'rack' && n.kind === 'crowds')).toBe(true);
    const holder = plan.pieces.filter((p) => p.kind === 'holder');
    const bins = plan.pieces.filter((p) => p.kind === 'bin');
    expect(bins.map((b) => b.name)).toEqual(['bin-screws', 'bin-bits']);
    expect(holder.reduce((s, p) => s + p.cell.nx * p.cell.ny, 0)).toBe(35 - 4 - 3 - 2);
    const t0 = performance.now();
    const res = await buildStepDetailed(plan.pieces);
    const stepMs = performance.now() - t0;
    expect(res.pieces.every((p) => p.stats.valid && p.stats.solids === 1)).toBe(true);
    const info = await inspectStep(res.bytes);
    expect(info.solids).toHaveLength(plan.pieces.length);
    const wasm = await loadManifold();
    for (let k = 0; k < plan.pieces.length; k++) {
      const m = pieceToManifold(wasm, plan.pieces[k]!, { tolMm: 0.002 });
      try {
        expect(m.status()).toBe('NoError');
        expect(m.genus()).toBe(0);
        expect(relErr(res.pieces[k]!.stats.volumeMm3, m.volume())).toBeLessThan(2e-4);
      } finally {
        m.delete();
      }
    }
    const t = Object.fromEntries(res.pieces.map((p) => [p.name, Math.round(Object.values(p.timingsMs).reduce((a, b) => a + b, 0))]));
    console.log(`TIMING drawer 7x5 (${plan.pieces.length} pieces): STEP ${stepMs.toFixed(0)} ms`, t);
  });
});

describe('leaning hole array timings', () => {
  for (const round of [false, true])
  it(`5x5 holder, 60 leaning ${round ? 'round' : 'hex'} holes, lip + magnets: mesh (preview, export) and STEP`, async () => {
    const plan = buildBinPlan(drawerSpec({ unitsX: 5, unitsY: 5, heightUnits: 4, magnetHoles: true, stackingLip: true }), hexRack(105, 105, 20, 6, 10, round));
    expect(plan.warnings).toEqual([]);
    const piece = plan.pieces[0]!;
    expect(piece.ops.filter((o) => o.type === 'prism' && o.shearMm)).toHaveLength(60);
    const wasm = await loadManifold();
    const time = (tolMm: number, polygonTolMm: number) => {
      const t0 = performance.now();
      const m = pieceToManifold(wasm, piece, { tolMm, polygonTolMm });
      const tris = m.numTri();
      const vol = m.volume();
      const ms = performance.now() - t0;
      m.delete();
      return { ms, tris, vol };
    };
    time(0.1, 0.05); // warm-up
    const preview = time(0.1, 0.05);
    const exportMesh = time(0.02, 0);
    const t0 = performance.now();
    const res = await buildStepDetailed([piece]);
    const stepMs = performance.now() - t0;
    const rep = res.pieces[0]!;
    const rel = relErr(rep.stats.volumeMm3, exportMesh.vol);
    console.log(
      `TIMING 5x5 + 60 leaning ${round ? 'round' : 'hex'}: mesh preview ${preview.ms.toFixed(0)} ms (${preview.tris} tris), export ${exportMesh.ms.toFixed(0)} ms (${exportMesh.tris} tris); STEP ${stepMs.toFixed(0)} ms`,
      Object.fromEntries(Object.entries(rep.timingsMs).map(([k, v]) => [k, Math.round(v)])),
      `faces ${rep.stats.faceCount}, vol rel ${rel.toExponential(2)}`,
    );
    expect(rep.stats.valid).toBe(true);
    expect(rel).toBeLessThan(2e-4);
    expect(stepMs).toBeLessThan(30_000);
  });
});
