/**
 * Regression tests for src/cad/step.
 *
 * - "cross-kernel": real plans (computePocket -> collectCutouts -> buildBinPlan) executed by both
 *   kernels; volume, bbox and asymmetric-quadrant volumes must agree, so a mirrored / shifted /
 *   rotated pocket would be caught even when the total volume matches.
 * - "review: step regressions": one test per fixed defect.
 */
import { describe, expect, it } from 'vitest';
import { defaultBinSpec, defaultOutlineParams } from '@/core/defaults';
import { centroid, distancePointToRing, ensureCCW } from '@/core/geometry2d';
import type { BinPiece, BinSpec, FingerCutout, OutlineParams, PlacedCutout, Placement, Ring, ToolItem } from '@/core/types';
import { loadManifold } from '@/core/wasm/loadManifold';
import { loadOpenCascade } from '@/core/wasm/loadOpenCascade';
import { pieceToManifold } from '@/cad/mesh';
import { buildStep, measureStepPiece } from '@/cad/step';
import { Bag, buildPieceSolid, shapeStats } from '@/cad/step/occ';
import { fitSmoothRing, sampleRingFit } from '@/cad/step/splineFit';
import { buildBinPlan } from '@/gridfinity';
import { collectCutouts } from '@/layout';
import { computePocketUncached } from '@/outline';
import { barShape, centreOn, pliersShape, wrenchShape, type TestTool } from '@/outline/testShapes';

// ------------------------------------------------------------------------------------------
// helpers
// ------------------------------------------------------------------------------------------

let idc = 0;
function tool(t: TestTool, params: Partial<OutlineParams>, placement: Placement, depth: number, fingers: Partial<FingerCutout>[] = []): ToolItem {
  const tt = centreOn(t, centroid(t.outline));
  return {
    id: `t${++idc}`,
    name: 'tool',
    photoId: 'p',
    blobId: 'b',
    outline: tt.outline,
    holes: tt.holes,
    pxToLocal: [1, 0, 0, -1, 0, 0],
    outlineParams: { ...defaultOutlineParams(), ...params },
    pocketDepthMm: depth,
    fingerCutouts: fingers.map((f, k) => ({ id: `f${k}`, shape: 'circle', x: 0, y: 0, diameterMm: 20, lengthMm: 20, rotationDeg: 0, depthMm: null, ...f })),
    placement,
  };
}
const at = (x: number, y: number, rotationDeg = 0, flipped = false): Placement => ({ x, y, rotationDeg, flipped });
const spec = (o: Partial<BinSpec> = {}): BinSpec => ({ ...defaultBinSpec(), ...o });
const pocket = (profile: PlacedCutout['profile'], depthMm: number): PlacedCutout => ({ toolId: 'x', kind: 'pocket', profile, depthMm });
const arc = (cx: number, cy: number, r: number, a0: number, a1: number, n: number): Ring =>
  Array.from({ length: n + 1 }, (_, k) => ({ x: cx + r * Math.cos(a0 + ((a1 - a0) * k) / n), y: cy + r * Math.sin(a0 + ((a1 - a0) * k) / n) }));
/** a protractor-like tool: semicircle r 30 with its straight closing edge */
const protractor = (): TestTool => ({ outline: ensureCCW(arc(0, 0, 30, 0, Math.PI, 200)), holes: [], clean: [] });
const washer = (): TestTool => ({ outline: ensureCCW(arc(0, 0, 15, 0, 2 * Math.PI, 300).slice(0, 300)), holes: [arc(0, 0, 7, 2 * Math.PI, 0, 150).slice(0, 150)], clean: [] });

/** Insert points so that no chord is longer than maxLen (what a dense sampling would look like). */
function densify(r: Ring, maxLen: number): Ring {
  const out: Ring = [];
  for (let i = 0; i < r.length; i++) {
    const a = r[i]!;
    const b = r[(i + 1) % r.length]!;
    const k = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / maxLen));
    for (let j = 0; j < k; j++) out.push({ x: a.x + ((b.x - a.x) * j) / k, y: a.y + ((b.y - a.y) * j) / k });
  }
  return out;
}
const densifyCutouts = (cs: PlacedCutout[]): PlacedCutout[] =>
  cs.map((c) => (c.profile.kind === 'polygon' ? { ...c, profile: { ...c.profile, poly: { outer: densify(c.profile.poly.outer, 0.3), holes: c.profile.poly.holes.map((h) => densify(h, 0.3)) } } } : c));

/** max distance from the fitted curve (sampled every 0.02 mm) to the input polygon */
function trueDeviation(ring: Ring): { level: string; dev: number } {
  const f = fitSmoothRing(ring);
  let dev = 0;
  if (f.level !== 'polyline') for (const q of sampleRingFit(f, 0.02)) dev = Math.max(dev, distancePointToRing(q, ring));
  return { level: f.level, dev };
}

interface Cmp {
  label: string;
  step: number;
  mesh: number;
  rel: number;
  quad: number;
  bbox: number;
  fits: string;
}

/** Build a piece with both kernels; compare volume, bbox and the volumes of 4 asymmetric quadrants. */
async function compare(label: string, p: BinPiece): Promise<Cmp> {
  const oc = await loadOpenCascade();
  const wasm = await loadManifold();
  const res = buildPieceSolid(oc, p);
  const m = pieceToManifold(wasm, p, { tolMm: 0.002 });
  const bag = new Bag();
  try {
    const sx = p.sizeMm.x * 0.37 + 0.25;
    const sy = p.sizeMm.y * 0.61 + 0.25;
    const X = p.sizeMm.x + 10;
    const Y = p.sizeMm.y + 10;
    let quad = 0;
    for (const [x0, y0, x1, y1] of [[-10, -10, sx, sy], [sx, -10, X, sy], [-10, sy, sx, Y], [sx, sy, X, Y]] as const) {
      const box = bag.add(bag.add(new oc.BRepPrimAPI_MakeBox(bag.add(new oc.gp_Pnt(x0, y0, -5)), bag.add(new oc.gp_Pnt(x1, y1, 300)))).Shape());
      const com = bag.add(new oc.BRepAlgoAPI_Common(res.solid, box, bag.add(new oc.Message_ProgressRange())));
      const sv = shapeStats(oc, bag.add(com.Shape())).volumeMm3;
      const cube = wasm.Manifold.cube([x1 - x0, y1 - y0, 305]).translate([x0, y0, -5]);
      const mi = m.intersect(cube);
      quad = Math.max(quad, Math.abs(sv - mi.volume()) / Math.max(mi.volume(), 1));
      mi.delete();
      cube.delete();
    }
    const b = m.boundingBox();
    const s = res.stats;
    const bbox = Math.max(...[0, 1, 2].flatMap((k) => [Math.abs(s.bbox.min[k]! - b.min[k]!), Math.abs(s.bbox.max[k]! - b.max[k]!)]));
    const fits = res.fits.map((f) => `${f.ring}:${f.level}`).join(' ');
    return { label: `${label}/${p.name}`, step: s.volumeMm3, mesh: m.volume(), rel: (s.volumeMm3 - m.volume()) / m.volume(), quad, bbox, fits };
  } finally {
    bag.free();
    m.delete();
    res.solid.delete();
  }
}

// ------------------------------------------------------------------------------------------
// cross-kernel regression (passes)
// ------------------------------------------------------------------------------------------

describe('cross-kernel: STEP vs mesh on real plans', () => {
  const real: [string, Partial<BinSpec>, () => PlacedCutout[]][] = [
    ['wrench default + slot (same depth)', { unitsX: 5, unitsY: 2 }, () => collectCutouts([tool(wrenchShape(1), {}, at(105, 42), 12, [{ shape: 'slot', diameterMm: 20, lengthMm: 50, rotationDeg: 90 }])])],
    ['wrench smoothing 0, rot 3', { unitsX: 5, unitsY: 2 }, () => collectCutouts([tool(wrenchShape(1), { smoothingMm: 0 }, at(105, 42, 3), 12)])],
    ['wrench smoothing 3, flipped', { unitsX: 5, unitsY: 2 }, () => collectCutouts([tool(wrenchShape(1), { smoothingMm: 3 }, at(105, 42, 0, true), 12)])],
    ['wrench clearance 3', { unitsX: 5, unitsY: 2 }, () => collectCutouts([tool(wrenchShape(1), { clearanceMm: 3 }, at(105, 42, -2), 12)])],
    ['wrench keepHoles', { unitsX: 5, unitsY: 2 }, () => collectCutouts([tool(wrenchShape(1), { keepHoles: true }, at(105, 42), 12)])],
    ['pliers lip, flipped, deeper finger', { unitsX: 4, unitsY: 2, stackingLip: true }, () => collectCutouts([tool(pliersShape(2), {}, at(84, 42, 15, true), 15, [{ shape: 'circle', diameterMm: 25, depthMm: 20 }])])],
    ['pliers hull', { unitsX: 4, unitsY: 2 }, () => collectCutouts([tool(pliersShape(2), { shape: 'hull' }, at(84, 42), 15)])],
    ['pliers box rot 30', { unitsX: 4, unitsY: 2 }, () => collectCutouts([tool(pliersShape(2), { shape: 'box' }, at(84, 42, 30), 15)])],
    ['washer keepHoles + magnets 1x1', { unitsX: 1, unitsY: 1, magnetHoles: true }, () => collectCutouts([tool(washer(), { keepHoles: true }, at(21, 21), 8)])],
    ['two bars + finger over neighbour, screws', { unitsX: 2, unitsY: 2, screwHoles: true, heightUnits: 6 }, () =>
      collectCutouts([
        tool(barShape(60, 12, 3), {}, at(42, 30, 37), 10, [{ shape: 'circle', x: 10, y: 10, diameterMm: 24, depthMm: 15 }]),
        tool(barShape(60, 12, 4), {}, at(42, 52, 37, true), 14),
      ])],
    ['split 7x2 lip+magnets+screws auto, pocket over seam', { unitsX: 7, unitsY: 2, maxPieceUnitsX: 4, stackingLip: true, magnetHoles: true, screwHoles: true }, () =>
      collectCutouts([
        tool(pliersShape(2), {}, at(168, 42, 5), 18, [{ shape: 'slot', diameterMm: 21, lengthMm: 40, rotationDeg: 90 }]),
        tool(wrenchShape(5), { smoothingMm: 0 }, at(120, 20, 180, true), 9),
      ])],
    ['1x1 numeric height, 6 mm pin', { unitsX: 1, unitsY: 1, heightUnits: 2 }, () => collectCutouts([tool(barShape(6, 6, 9), {}, at(21, 21), 5)])],
    ['cuts crossing the outer wall', { unitsX: 2, unitsY: 1, heightUnits: 4 }, () => [
      pocket({ kind: 'roundedRect', cx: 0, cy: 21, w: 30, h: 15, r: 3, rotationDeg: 20 }, 10),
      pocket({ kind: 'polygon', smooth: true, poly: { outer: arc(84, 10, 12, 0, 2 * Math.PI, 120).slice(0, 120), holes: [] } }, 12),
    ]],
    ['tangent smooth pockets + 0.01 mm wall', { unitsX: 2, unitsY: 1, heightUnits: 3 }, () => [
      pocket({ kind: 'polygon', smooth: true, poly: { outer: arc(30, 21, 10, 0, 2 * Math.PI, 100).slice(0, 100), holes: [] } }, 10),
      pocket({ kind: 'polygon', smooth: true, poly: { outer: arc(50, 21, 10, 0, 2 * Math.PI, 100).slice(0, 100), holes: [] } }, 10),
      pocket({ kind: 'roundedRect', cx: 63, cy: 21, w: 21.48, h: 20, r: 0, rotationDeg: 0 }, 6),
    ]],
    // same real pockets, densified to 0.3 mm chords so that the B-spline path is actually exercised
    ['DENSE wrench keepHoles flipped + finger', { unitsX: 5, unitsY: 2, magnetHoles: true }, () =>
      densifyCutouts(collectCutouts([tool(wrenchShape(1), { keepHoles: true }, at(105, 40, 4, true), 12, [{ shape: 'circle', x: 30, y: 0, diameterMm: 22, depthMm: 16 }])]))],
    ['DENSE pliers split 7x2 lip, slot over seam', { unitsX: 7, unitsY: 2, maxPieceUnitsX: 4, stackingLip: true, screwHoles: true }, () =>
      densifyCutouts(collectCutouts([tool(pliersShape(2), {}, at(168, 42, 15, true), 15, [{ shape: 'slot', diameterMm: 21, lengthMm: 45, rotationDeg: 80, depthMm: 15 }])]))],
  ];
  for (const [name, b, cuts] of real) {
    it(name, async () => {
      const plan = buildBinPlan(spec(b), cuts());
      for (const p of plan.pieces) {
        const c = await compare(name, p);
        console.log(`${c.label}: step ${c.step.toFixed(1)} mesh ${c.mesh.toFixed(1)} rel ${(c.rel * 100).toFixed(4)}% quad ${(c.quad * 100).toFixed(4)}% bbox ${c.bbox.toFixed(4)} | ${c.fits}`);
        expect(Math.abs(c.rel)).toBeLessThan(1e-3);
        expect(c.quad).toBeLessThan(2e-3);
        expect(c.bbox).toBeLessThan(0.01);
      }
    });
  }
});

// ------------------------------------------------------------------------------------------
// fixed defects
// ------------------------------------------------------------------------------------------

describe('review: step regressions', () => {
  it('a smooth pocket with sharp corners next to a long straight edge must not bulge (silently wrong solid)', async () => {
    // Protractor, shape 'box', clearance 0 -> a 6-point rectangle with sharp corners (smooth: true)
    // (before the fix: multiSpline accepted with a 9.5 mm bulge, STEP volume -8.6 %, a quadrant 13 %
    // off; the outline module was still changing). Protractor clearance 0.2 / smoothing 0 and a
    // D-shaped polygon: -0.65 % / -0.70 % volume, quadrant 1.2 % / 3.6 %. The sagitta allowance in chordSagittas / polygonExcess is ~k*L^2/8 (up to
    // L/2) on a long chord next to a sharp corner, i.e. millimetres.
    const cases: [string, PlacedCutout[]][] = [
      ['protractor box c0', collectCutouts([tool(protractor(), { shape: 'box', clearanceMm: 0 }, at(42, 21, 10), 8)])],
      ['protractor c0.2 s0', collectCutouts([tool(protractor(), { clearanceMm: 0.2, smoothingMm: 0, cornerRadiusMm: 0, gapFillMm: 0 }, at(42, 21, 0, true), 8)])],
      ['D + rect polygon', [pocket({ kind: 'polygon', smooth: true, poly: { outer: [...arc(50, 21, 10, -Math.PI / 2, Math.PI / 2, 40), { x: 20, y: 31 }, { x: 20, y: 11 }], holes: [] } }, 10)]],
    ];
    const bad: string[] = [];
    for (const [name, cuts] of cases) {
      const c = await compare(name, buildBinPlan(spec({ unitsX: 2, unitsY: 1, heightUnits: 3 }), cuts).pieces[0]!);
      console.log(`${c.label}: rel ${(c.rel * 100).toFixed(3)}% quad ${(c.quad * 100).toFixed(3)}% ${c.fits}`);
      if (Math.abs(c.rel) > 3e-3 || c.quad > 3e-3) bad.push(`${name}: volume ${(c.rel * 100).toFixed(2)} %, quadrant ${(c.quad * 100).toFixed(2)} %`);
    }
    expect(bad).toEqual([]);
  });

  it('fitSmoothRing: accepted fits stay within ~tol of the polygon on straight edges between sharp corners', () => {
    // Before the fix, deviations of ACCEPTED fits: 3.16 mm ('spline'), 5.41 mm ('multiSpline'), and 4.6-4.8 mm
    // for a real computePocket output (protractor, clearance 0.2, smoothing 0).
    const cases: Ring[] = [
      [...arc(0, 0, 10, -Math.PI / 2, Math.PI / 2, 40), { x: -30, y: 10 }, { x: -30, y: -10 }],
      arc(0, 0, 10, -Math.PI / 2, Math.PI / 2, 40),
      computePocketUncached(protractor().outline, [], { ...defaultOutlineParams(), clearanceMm: 0.2, smoothingMm: 0, cornerRadiusMm: 0, gapFillMm: 0 })[0]!.outer,
    ];
    for (const r of cases) expect(trueDeviation(r).dev).toBeLessThan(0.1);
  });

  it('real computePocket output (default parameters) gets a spline, not a polyline', () => {
    // Before the fix: every pocket from computePocket falls back to 'polyline' (18/18 tool x parameter
    // combinations tried): the RDP-simplified rings have long sparse chords (up to 40-185 mm), knot
    // spans without data get wild poles (curves 1-136 mm off), the checks reject them. Densifying
    // the same rings to 0.3 mm chords makes them fit at 'spline' within 0.017 mm.
    for (const t of [wrenchShape(1), pliersShape(2), barShape(60, 12, 3)]) {
      const ring = computePocketUncached(t.outline, t.holes, defaultOutlineParams())[0]!.outer;
      expect(fitSmoothRing(ring).level).not.toBe('polyline');
    }
  });

  it('levelUsed reports what was used (not "spline" when every smooth profile fell back to polylines)', async () => {
    const plan = buildBinPlan(spec({ unitsX: 2, unitsY: 2 }), collectCutouts([tool(barShape(60, 12, 3), {}, at(42, 42), 10)]));
    const m = await measureStepPiece(plan.pieces[0]!);
    // Before the fix: levelUsed 'spline', fits[0].level 'polyline'.
    if (m.fits.every((f) => f.level === 'polyline')) expect(m.levelUsed).toBe('polyline');
  });

  it('the STEP colour is the requested sRGB colour', async () => {
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1, heightUnits: 2 }), []);
    const t = new TextDecoder().decode(await buildStep(plan.pieces, { color: '#c8ccd0' }));
    const m = /COLOUR_RGB\('[^']*',([\d.E+-]+),([\d.E+-]+),([\d.E+-]+)\)/.exec(t)!;
    // Before the fix: 0.898, 0.906, 0.914 (Quantity_ColorRGBA takes LINEAR rgb; the writer converts to sRGB).
    expect(Number(m[1])).toBeCloseTo(200 / 255, 2);
  });
});
