import { describe, expect, it } from 'vitest';
import { defaultBinSpec } from '@/core/defaults';
import { defaultStandardBinParams } from '@/core/defaults';
import type { BinPiece, BinSpec, GridRegion, PlacedCutout, PlanOp, StandardBinParams } from '@/core/types';
import {
  buildBinPlan,
  cheapestSplit,
  decomposeCells,
  DRAWER_DEFAULT_HEIGHT_UNITS,
  LEAN_TOP_OVERLAP_MM,
  LIP_TOP_MM,
  MAX_HEIGHT_UNITS,
  MIN_FLOOR_MM,
  pieceCapUnits,
  resolveHeightUnits,
  clearDecomposeCache,
  sanitizeBinSpec,
  seamNotes,
  splitGrid,
  validateRegions,
} from './index';

function spec(over: Partial<BinSpec> = {}): BinSpec {
  return { ...defaultBinSpec(), heightUnits: 3, ...over };
}

function circle(cx: number, cy: number, r: number, depthMm: number, toolId = 't1'): PlacedCutout {
  return { toolId, kind: 'pocket', profile: { kind: 'circle', cx, cy, r }, depthMm };
}

const adds = (ops: PlanOp[]) => ops.filter((o) => o.mode === 'add');
const cuts = (ops: PlanOp[]) => ops.filter((o) => o.mode === 'cut');

describe('splitGrid', () => {
  it('keeps small grids whole', () => {
    expect(splitGrid(5, 5, 5, 5)).toEqual([{ i0: 0, j0: 0, nx: 5, ny: 5 }]);
    expect(splitGrid(1, 1, 5, 5)).toEqual([{ i0: 0, j0: 0, nx: 1, ny: 1 }]);
  });
  it('balances sizes with the fewest pieces', () => {
    expect(splitGrid(7, 2, 5, 5)).toEqual([
      { i0: 0, j0: 0, nx: 4, ny: 2 },
      { i0: 4, j0: 0, nx: 3, ny: 2 },
    ]);
    expect(splitGrid(11, 1, 5, 5).map((c) => c.nx)).toEqual([4, 4, 3]);
    const g = splitGrid(10, 7, 5, 5);
    expect(g).toHaveLength(4);
    expect(g.map((c) => [c.i0, c.j0, c.nx, c.ny])).toEqual([
      [0, 0, 5, 4],
      [5, 0, 5, 4],
      [0, 4, 5, 3],
      [5, 4, 5, 3],
    ]);
  });
});

describe('resolveHeightUnits', () => {
  it('passes numeric heights through (min 1)', () => {
    expect(resolveHeightUnits(spec({ heightUnits: 4 }), [])).toBe(4);
    expect(resolveHeightUnits(spec({ heightUnits: 0 }), [])).toBe(1);
  });
  it('auto: smallest height leaving floorMm above the feet', () => {
    const b = spec({ heightUnits: 'auto', floorMm: 1.2 });
    expect(resolveHeightUnits(b, [])).toBe(1);
    expect(resolveHeightUnits(b, [circle(21, 21, 5, 10)])).toBe(3); // 4.75 + 1.2 + 10 = 15.95
    expect(resolveHeightUnits(b, [circle(21, 21, 5, 15.05)])).toBe(3); // exactly 21
    expect(resolveHeightUnits(b, [circle(21, 21, 5, 15.06)])).toBe(4);
    expect(resolveHeightUnits(b, [circle(21, 21, 5, 2), circle(21, 21, 5, 14)])).toBe(3);
  });
  it('auto with screw holes measures from the 6 mm screw-hole top', () => {
    const b = spec({ heightUnits: 'auto', floorMm: 1.2, screwHoles: true });
    expect(resolveHeightUnits(b, [circle(21, 21, 5, 14)])).toBe(4); // 6 + 1.2 + 14 = 21.2
    expect(resolveHeightUnits({ ...b, screwHoles: false }, [circle(21, 21, 5, 14)])).toBe(3);
    expect(resolveHeightUnits(b, [circle(21, 21, 5, 13.8)])).toBe(3); // exactly 21
  });
});

describe('buildBinPlan', () => {
  it('1x1: three foot ops + body, exact dimensions', () => {
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1 }), []);
    expect(plan.heightUnits).toBe(3);
    expect(plan.heightMm).toBe(21);
    expect(plan.pieces).toHaveLength(1);
    const p = plan.pieces[0]!;
    expect(p.name).toBe('bin-1of1');
    expect(p.id).toBe('piece-0-0');
    expect(p.originMm).toEqual({ x: 0, y: 0 });
    expect(p.sizeMm).toEqual({ x: 41.5, y: 41.5, z: 21 });
    expect(p.ops).toEqual([
      {
        type: 'loft',
        mode: 'add',
        bottom: { kind: 'roundedRect', cx: 21, cy: 21, w: 35.6, h: 35.6, r: 0.8, rotationDeg: 0 },
        top: { kind: 'roundedRect', cx: 21, cy: 21, w: 37.2, h: 37.2, r: 1.6, rotationDeg: 0 },
        z0: 0,
        z1: 0.8,
      },
      {
        type: 'prism',
        mode: 'add',
        profile: { kind: 'roundedRect', cx: 21, cy: 21, w: 37.2, h: 37.2, r: 1.6, rotationDeg: 0 },
        z0: 0.8,
        z1: 2.6,
      },
      {
        type: 'loft',
        mode: 'add',
        bottom: { kind: 'roundedRect', cx: 21, cy: 21, w: 37.2, h: 37.2, r: 1.6, rotationDeg: 0 },
        top: { kind: 'roundedRect', cx: 21, cy: 21, w: 41.5, h: 41.5, r: 3.75, rotationDeg: 0 },
        z0: 2.6,
        z1: 4.75,
      },
      {
        type: 'prism',
        mode: 'add',
        profile: { kind: 'roundedRect', cx: 21, cy: 21, w: 41.5, h: 41.5, r: 3.75, rotationDeg: 0 },
        z0: 4.75,
        z1: 21,
      },
    ]);
    expect(plan.warnings).toEqual([]);
  });

  it('3x2: one foot per cell, one body; holes and lip', () => {
    const plan = buildBinPlan(spec({ unitsX: 3, unitsY: 2, magnetHoles: true, screwHoles: true, stackingLip: true }), []);
    expect(plan.pieces).toHaveLength(1);
    const p = plan.pieces[0]!;
    expect(adds(p.ops)).toHaveLength(6 * 3 + 2);
    const body = adds(p.ops)[18]!;
    expect(body).toMatchObject({ type: 'prism', z0: 4.75, z1: 21, profile: { cx: 63, cy: 42, w: 125.5, h: 83.5, r: 3.75 } });
    const lip = adds(p.ops)[19]!;
    expect(lip).toMatchObject({ type: 'prism', z0: 21, z1: 21 + LIP_TOP_MM });
    expect(LIP_TOP_MM).toBeCloseTo(3.9, 12);
    const c = cuts(p.ops);
    expect(c).toHaveLength(4 + 24 + 24);
    // lip cavity
    const l0 = c[0]!;
    const l3 = c[3]!;
    if (l0.type !== 'loft' || l3.type !== 'prism' || l3.profile.kind !== 'roundedRect') throw new Error('lip ops');
    expect([l0.z0, l0.z1, l0.bottom.w, l0.bottom.h, l0.bottom.r, l0.top.w, l0.top.r].map((v) => +v.toFixed(9))).toEqual([
      21, 21.7, 120.3, 78.3, 1.15, 121.7, 1.85,
    ]);
    expect([l3.z0, l3.z1, l3.profile.w, l3.profile.r].map((v) => +v.toFixed(9))).toEqual([24.9, 25.9, 124.5, 3.25]);
    expect(c[1]).toMatchObject({ type: 'prism' });
    expect(c[2]).toMatchObject({ type: 'loft' });
    // all adds before all cuts
    const firstCut = p.ops.findIndex((o) => o.mode === 'cut');
    expect(p.ops.slice(firstCut).every((o) => o.mode === 'cut')).toBe(true);
    const magnets = c.filter((o) => o.type === 'prism' && o.profile.kind === 'circle' && o.profile.r === 3.25);
    const screws = c.filter((o) => o.type === 'prism' && o.profile.kind === 'circle' && o.profile.r === 1.5);
    expect(magnets).toHaveLength(24);
    expect(screws).toHaveLength(24);
    expect(magnets[0]).toMatchObject({ z0: -1, z1: 2.4, profile: { cx: 8, cy: 8 } });
    expect(screws[5]).toMatchObject({ z0: -1, z1: 6, profile: { cx: 76, cy: 8 } });
    expect(p.sizeMm.z).toBeCloseTo(24.9, 12);
  });

  it('split 7x2: two independent pieces, piece-local coordinates', () => {
    const plan = buildBinPlan(spec({ unitsX: 7, unitsY: 2 }), []);
    expect(plan.pieces.map((p) => p.name)).toEqual(['bin-1of2', 'bin-2of2']);
    expect(plan.pieces.map((p) => p.id)).toEqual(['piece-0-0', 'piece-4-0']);
    const [a, b] = plan.pieces as [(typeof plan.pieces)[0], (typeof plan.pieces)[0]];
    expect(a.cell).toEqual({ i0: 0, j0: 0, nx: 4, ny: 2 });
    expect(b.cell).toEqual({ i0: 4, j0: 0, nx: 3, ny: 2 });
    expect(b.originMm).toEqual({ x: 168, y: 0 });
    expect(a.sizeMm.x).toBe(167.5);
    expect(b.sizeMm.x).toBe(125.5);
    expect(adds(a.ops)).toHaveLength(8 * 3 + 1);
    expect(adds(b.ops)).toHaveLength(6 * 3 + 1);
    // piece-local: first foot of the second piece is centred at (21, 21)
    expect(b.ops[0]).toMatchObject({ type: 'loft', bottom: { cx: 21, cy: 21 } });
  });

  it('pockets crossing a seam are cut into both pieces, analytic profiles preserved', () => {
    const plan = buildBinPlan(spec({ unitsX: 7, unitsY: 2 }), [
      circle(168, 42, 10, 5),
      { toolId: 't2', kind: 'finger', profile: { kind: 'roundedRect', cx: 20, cy: 20, w: 30, h: 10, r: 5, rotationDeg: 30 }, depthMm: 4 },
      circle(250, 42, 5, 5, 't3'),
    ]);
    const [a, b] = plan.pieces as [(typeof plan.pieces)[0], (typeof plan.pieces)[0]];
    const ca = cuts(a.ops);
    const cb = cuts(b.ops);
    expect(ca).toHaveLength(2);
    expect(cb).toHaveLength(2);
    expect(ca[0]).toEqual({ type: 'prism', mode: 'cut', profile: { kind: 'circle', cx: 168, cy: 42, r: 10 }, z0: 16, z1: 22 });
    expect(cb[0]).toEqual({ type: 'prism', mode: 'cut', profile: { kind: 'circle', cx: 0, cy: 42, r: 10 }, z0: 16, z1: 22 });
    expect(ca[1]).toMatchObject({ profile: { kind: 'roundedRect', cx: 20, rotationDeg: 30, r: 5 }, z0: 17 });
    expect(cb[1]).toMatchObject({ profile: { kind: 'circle', cx: 82, cy: 42, r: 5 } });
  });

  it('pocket z1 overshoots the lip top', () => {
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1, stackingLip: true }), [circle(21, 21, 5, 5)]);
    const last = plan.pieces[0]!.ops.at(-1)!;
    expect(last).toMatchObject({ z0: 16 });
    expect(last.z1).toBeCloseTo(21 + 3.9 + 1, 12);
  });

  it('polygon cutouts are translated, winding normalised by the mesher', () => {
    const plan = buildBinPlan(spec({ unitsX: 7, unitsY: 1 }), [
      {
        toolId: 'p',
        kind: 'pocket',
        profile: {
          kind: 'polygon',
          smooth: false,
          poly: { outer: [{ x: 200, y: 10 }, { x: 220, y: 10 }, { x: 220, y: 30 }, { x: 200, y: 30 }], holes: [] },
        },
        depthMm: 3,
      },
    ]);
    const c = cuts(plan.pieces[1]!.ops);
    expect(c).toHaveLength(1);
    const op = c[0]!;
    expect(op.type === 'prism' && op.profile.kind === 'polygon' && op.profile.poly.outer[0]).toEqual({ x: 32, y: 10 });
  });

  it('clamps over-deep cutouts and warns once', () => {
    const plan = buildBinPlan(spec({ unitsX: 7, unitsY: 1, heightUnits: 3, floorMm: 1.2 }), [circle(168, 21, 8, 20), circle(30, 21, 5, 10)]);
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toMatch(/clamped to 15\.05 mm/);
    for (const p of plan.pieces) {
      const c = cuts(p.ops)[0]!;
      expect(c.z0).toBeCloseTo(4.75 + 1.2, 9);
    }
    const screw = buildBinPlan(spec({ unitsX: 1, unitsY: 1, heightUnits: 3, floorMm: 1.2, screwHoles: true }), [circle(21, 21, 8, 20)]);
    expect(screw.warnings[0]).toMatch(/clamped to 13\.8 mm/);
    expect(cuts(screw.pieces[0]!.ops).at(-1)!.z0).toBeCloseTo(7.2, 9);
    const none = buildBinPlan(spec({ unitsX: 1, unitsY: 1, heightUnits: 1, floorMm: 1.2, screwHoles: true }), [circle(21, 21, 8, 3)]);
    expect(none.warnings[0]).toMatch(/skipped/);
    expect(cuts(none.pieces[0]!.ops).filter((o) => o.z0 > 0)).toHaveLength(0);
  });

  it('auto height fits the deepest pocket with no warning', () => {
    const plan = buildBinPlan(spec({ unitsX: 2, unitsY: 1, heightUnits: 'auto', floorMm: 1.2 }), [circle(42, 21, 10, 22)]);
    expect(plan.heightUnits).toBe(4);
    expect(plan.warnings).toEqual([]);
  });
});

describe('input sanitising', () => {
  it('replaces non-finite / out-of-range spec values with defaults and warns', () => {
    const { bin, warnings } = sanitizeBinSpec(spec({ unitsX: NaN, unitsY: -3, floorMm: NaN, maxPieceUnitsX: Infinity, heightUnits: NaN }));
    expect(bin.unitsX).toBe(3);
    expect(bin.unitsY).toBe(1);
    expect(bin.floorMm).toBe(1.2);
    expect(bin.maxPieceUnitsX).toBe(5);
    expect(bin.heightUnits).toBe('auto');
    expect(warnings).toHaveLength(5);
    expect(sanitizeBinSpec(spec()).warnings).toEqual([]);
    expect(splitGrid(NaN, 2, NaN, 5)).toEqual([{ i0: 0, j0: 0, nx: 3, ny: 2 }]);
  });
  it('enforces the minimum floor', () => {
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1, floorMm: 0 }), [circle(21, 21, 5, 100)]);
    expect(plan.warnings.some((w) => /too thin/.test(w))).toBe(true);
    expect(plan.pieces[0]!.ops.at(-1)!.z0).toBeCloseTo(4.75 + MIN_FLOOR_MM, 9);
  });
  it('caps pieces to the print bed', () => {
    expect(pieceCapUnits(5, 220)).toBe(5);
    expect(pieceCapUnits(5, 209.5)).toBe(5);
    expect(pieceCapUnits(5, 209.4)).toBe(4);
    expect(pieceCapUnits(5, 150)).toBe(3);
    expect(pieceCapUnits(5, 10)).toBe(1);
    const plan = buildBinPlan(spec({ unitsX: 5, unitsY: 5, bedSizeMm: { x: 150, y: 220 } }), []);
    expect(plan.pieces.map((p) => [p.cell.nx, p.cell.ny])).toEqual([[3, 5], [2, 5]]);
    expect(plan.warnings).toEqual([]);
    expect(buildBinPlan(spec({ unitsX: 1, unitsY: 1, bedSizeMm: { x: 30, y: 220 } }), []).warnings[0]).toMatch(/smaller than a single/);
  });
  it('normalises negative rect sizes and warns about skipped cutouts', () => {
    const neg: PlacedCutout = { toolId: 'n', kind: 'pocket', profile: { kind: 'roundedRect', cx: 21, cy: 21, w: -10, h: 6, r: 9, rotationDeg: 0 }, depthMm: 3 };
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1 }), [
      neg,
      circle(21, 21, 5, 0),
      circle(21, 21, 5, NaN),
      circle(500, 21, 5, 3),
      { toolId: 'z', kind: 'pocket', profile: { kind: 'polygon', smooth: true, poly: { outer: [{ x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }], holes: [] } }, depthMm: 3 },
    ]);
    const c = cuts(plan.pieces[0]!.ops);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ profile: { w: 10, h: 6, r: 3 } });
    expect(plan.warnings).toHaveLength(4);
    expect(plan.warnings.join('\n')).toMatch(/outside the bin/);
    expect(plan.warnings.join('\n')).toMatch(/zero-area/);
  });
  it('caps the automatic height', () => {
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1, heightUnits: 'auto' }), [circle(21, 21, 5, 1000)]);
    expect(plan.heightUnits).toBe(MAX_HEIGHT_UNITS);
    expect(plan.warnings.some((w) => /capped/.test(w))).toBe(true);
    expect(resolveHeightUnits(spec({ heightUnits: 'auto', floorMm: NaN }), [circle(21, 21, 5, 10)])).toBe(3);
  });
});

// ------------------------------------------------------------------------------------------
// leaning cuts, regions, seams, regular bins
// ------------------------------------------------------------------------------------------

const region = (id: string, kind: 'bin' | 'empty', i0: number, j0: number, nx: number, ny: number, bin?: Partial<StandardBinParams>): GridRegion => ({
  id,
  name: id,
  kind,
  cell: { i0, j0, nx, ny },
  ...(kind === 'bin' ? { bin: { ...defaultStandardBinParams(), ...bin } } : {}),
});
const cellsOf = (pieces: BinPiece[]) => pieces.map((p) => [p.cell.i0, p.cell.j0, p.cell.nx, p.cell.ny]);
const holderPieces = (pieces: BinPiece[]) => pieces.filter((p) => p.kind !== 'bin');
const lean = (c: PlacedCutout, x: number, y: number): PlacedCutout => ({ ...c, kind: 'hole', bottomOffsetMm: { x, y } });

describe('leaning cuts', () => {
  it('a sheared prism up to the top face, then the mouth straight up through the overshoot', () => {
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1 }), [lean(circle(20, 21, 3, 10), 4, 2)]);
    const [op, mouth] = cuts(plan.pieces[0]!.ops).slice(-2) as [PlanOp, PlanOp];
    if (op.type !== 'prism' || op.profile.kind !== 'circle' || !op.shearMm) throw new Error('expected a sheared circle prism');
    expect([op.z0, op.z1]).toEqual([11, 21 + LEAN_TOP_OVERLAP_MM]);
    expect([op.profile.cx, op.profile.cy]).toEqual([24, 23]);
    const { cx, cy } = op.profile;
    const sh = op.shearMm;
    const at = (z: number) => [cx + (sh.x * (z - op.z0)) / (op.z1 - op.z0), cy + (sh.y * (z - op.z0)) / (op.z1 - op.z0)];
    expect(at(21).map((v) => +v.toFixed(9))).toEqual([20, 21]);
    expect(at(16).map((v) => +v.toFixed(9))).toEqual([22, 22]);
    expect(mouth).toEqual({ type: 'prism', mode: 'cut', profile: { kind: 'circle', cx: 20, cy: 21, r: 3 }, z0: 21, z1: 22 });
    expect(plan.warnings).toEqual([]);
  });
  it('with a lip the mouth goes straight up to the lip top + 1 mm (the lean never reaches the lip)', () => {
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1, stackingLip: true }), [lean(circle(20, 21, 3, 10), 4, 0)]);
    const [op, mouth] = cuts(plan.pieces[0]!.ops).slice(-2) as [PlanOp, PlanOp];
    if (op.type !== 'prism' || !op.shearMm || mouth.type !== 'prism') throw new Error('expected a sheared prism');
    expect(op.z1).toBeCloseTo(21.01, 12);
    expect(op.shearMm.x).toBeCloseTo((-4 * 10.01) / 10, 12);
    expect(mouth.shearMm).toBeUndefined();
    expect([mouth.z0, mouth.z1]).toEqual([21, 21 + LIP_TOP_MM + 1]);
  });
  it('a clamped depth scales the offset (same lean angle)', () => {
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1, floorMm: 1.2 }), [lean(circle(21, 21, 3, 30), 6, 0)]);
    const op = cuts(plan.pieces[0]!.ops).at(-2)!;
    if (op.type !== 'prism' || op.profile.kind !== 'circle') throw new Error('prism');
    expect(op.z0).toBeCloseTo(5.95, 9);
    expect(op.profile.cx).toBeCloseTo(21 + (6 * 15.05) / 30, 9);
    expect(plan.warnings[0]).toMatch(/Hole 1 \(feature t1\) is 30 mm deep.*clamped to 15\.05/);
  });
  it('a lean steeper than 45 degrees is clamped to 45 degrees, with a warning', () => {
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1 }), [lean(circle(21, 21, 3, 8), 0, 8 * Math.tan(Math.PI / 3))]);
    const op = cuts(plan.pieces[0]!.ops).at(-2)!;
    if (op.type !== 'prism' || op.profile.kind !== 'circle') throw new Error('prism');
    expect(op.profile.cy).toBeCloseTo(21 + 8, 9);
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toMatch(/leans 60 degrees.*clamped to 45 degrees/);
  });
  it('the swept extent (top face to bottom) decides which pieces a leaning cut touches', () => {
    // top section inside piece 1 only; the bottom leans 6 mm over the seam at x = 168
    const plan = buildBinPlan(spec({ unitsX: 7, unitsY: 1 }), [lean(circle(163, 21, 3, 10), 9, 0)]);
    expect(cuts(plan.pieces[0]!.ops)).toHaveLength(2);
    expect(cuts(plan.pieces[1]!.ops)).toHaveLength(2);
    const vertical = buildBinPlan(spec({ unitsX: 7, unitsY: 1 }), [circle(163, 21, 3, 10)]);
    expect(cuts(vertical.pieces[1]!.ops)).toHaveLength(0);
    // leaning away from the seam: the overshoot no longer counts, so piece 2 is untouched
    const away = buildBinPlan(spec({ unitsX: 7, unitsY: 1, stackingLip: true }), [lean(circle(162, 21, 3, 6), -6, 0)]);
    expect(cuts(away.pieces[1]!.ops).filter((o) => o.type === 'prism' && o.profile.kind === 'circle' && o.z0 > 0)).toHaveLength(0);
  });
  it('hole / slot warnings are merged per feature', () => {
    const holes = Array.from({ length: 5 }, (_, k) => ({ ...circle(8 + 6 * k, 21, 2, 50, 'rack'), kind: 'hole' as const }));
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1 }), [...holes, { ...circle(30, 30, 2, 50, 'lbl'), kind: 'label' as const }]);
    expect(plan.warnings).toHaveLength(2);
    expect(plan.warnings[0]).toMatch(/^5 holes of feature rack are deeper/);
    expect(plan.warnings[1]).toMatch(/^Label recess 6 \(feature lbl\)/);
  });
});

describe('decomposeCells', () => {
  const grid = (rows: string[]) => rows.slice().reverse().map((r) => [...r].map((ch) => ch === '#'));
  it('a full rectangle equals splitGrid', () => {
    for (const [ux, uy, cx, cy] of [[7, 2, 5, 5], [10, 7, 5, 5], [11, 1, 5, 5], [5, 5, 3, 5], [12, 9, 4, 4]] as const) {
      const m = Array.from({ length: uy }, () => Array.from({ length: ux }, () => true));
      expect(decomposeCells(m, ux, uy, cx, cy)).toEqual(splitGrid(ux, uy, cx, cy));
    }
  });
  it('L shape, hole in the middle, islands: covers every cell exactly once, within the cap', () => {
    const cases: [string[], number, number, number][] = [
      [['##....', '##....', '######', '######'], 5, 5, 2],
      [['#####', '#####', '##.##', '#####', '#####'], 5, 5, 4],
      [['##..##', '##..##', '......', '###...'], 5, 5, 3],
      [['########', '########', '########', '#####...', '#####...'], 5, 5, 2],
    ];
    for (const [rows, cx, cy, expectCount] of cases) {
      const m = grid(rows);
      const uy = m.length;
      const ux = m[0]!.length;
      const out = decomposeCells(m, ux, uy, cx, cy);
      const seen = m.map((r) => r.map(() => 0));
      for (const r of out) {
        expect(r.nx).toBeLessThanOrEqual(cx);
        expect(r.ny).toBeLessThanOrEqual(cy);
        for (let j = r.j0; j < r.j0 + r.ny; j++) for (let i = r.i0; i < r.i0 + r.nx; i++) seen[j]![i]!++;
      }
      expect(seen).toEqual(m.map((r) => r.map((v) => (v ? 1 : 0))));
      expect(out).toHaveLength(expectCount);
      expect(decomposeCells(m, ux, uy, cx, cy)).toEqual(out); // deterministic
    }
  });
  it('typical drawer plans in a few milliseconds (cold and memoised)', () => {
    const b = spec({ unitsX: 15, unitsY: 10, heightUnits: 4, stackingLip: true, magnetHoles: true });
    const regions = [region('A', 'bin', 10, 6, 5, 4, { compartmentsX: 3 }), region('B', 'bin', 0, 0, 3, 2), region('gap', 'empty', 6, 4, 2, 3)];
    const cs = Array.from({ length: 24 }, (_, k) => lean(circle(150 + (k % 8) * 12, 300 + Math.floor(k / 8) * 14, 3, 10), 0, 3));
    cs.push(circle(250, 100, 20, 12, 'p'));
    const report: string[] = [];
    for (const seams of ['balanced', 'avoid-cutouts'] as const) {
      buildBinPlan({ ...b, seams }, cs, regions); // warm-up (JIT)
      clearDecomposeCache();
      let t0 = performance.now();
      buildBinPlan({ ...b, seams }, cs, regions);
      const cold = performance.now() - t0;
      t0 = performance.now();
      for (let k = 0; k < 10; k++) buildBinPlan({ ...b, seams }, cs, regions);
      const warm = (performance.now() - t0) / 10;
      report.push(`${seams}: cold ${cold.toFixed(1)} ms, memoised ${warm.toFixed(1)} ms`);
      expect(warm).toBeLessThan(25);
    }
    console.log(`[plan timing 15x10 drawer] ${report.join('; ')}`);
  });
  it('30 x 30 with holes stays fast', () => {
    const m = Array.from({ length: 30 }, (_, j) => Array.from({ length: 30 }, (_, i) => !((i % 7 === 3 && j % 5 === 2) || (i > 20 && j > 22))));
    const t0 = performance.now();
    const out = decomposeCells(m, 30, 30, 5, 5);
    const ms = performance.now() - t0;
    expect(out.reduce((s, r) => s + r.nx * r.ny, 0)).toBe(m.flat().filter(Boolean).length);
    expect(ms).toBeLessThan(200);
    const checker = Array.from({ length: 30 }, (_, j) => Array.from({ length: 30 }, (_, i) => (i + j) % 2 === 0));
    clearDecomposeCache();
    const t1 = performance.now();
    expect(decomposeCells(checker, 30, 30, 5, 5)).toHaveLength(450);
    expect(performance.now() - t1).toBeLessThan(200);
  });
  it('cheapestSplit: the least cost, then the fewest, then balanced', () => {
    expect(cheapestSplit(7, 5, () => 0)).toEqual([4, 3]);
    expect(cheapestSplit(7, 5, (p) => (p === 3 || p === 4 ? 10 : 0))).toEqual([5, 2]);
    expect(cheapestSplit(10, 5, (p) => (p === 5 ? 10 : 0))).toEqual([4, 3, 3]);
    expect(cheapestSplit(3, 5, () => 1)).toEqual([3]);
  });
});

describe("coverage 'used-cells': compact blocks", () => {
  const b = spec({ unitsX: 8, unitsY: 6, heightUnits: 4, coverage: 'used-cells' });
  it('two tool clusters become two rectangles (a diagonal tool does not leave a ragged staircase)', () => {
    const diag: PlacedCutout = { toolId: 'd', kind: 'pocket', profile: { kind: 'roundedRect', cx: 63, cy: 63, w: 110, h: 12, r: 4, rotationDeg: 40 }, depthMm: 8 };
    const far = circle(315, 231, 8, 8, 'far');
    const plan = buildBinPlan(b, [diag, far]);
    const cells = plan.pieces.reduce((n, p) => n + p.cell.nx * p.cell.ny, 0);
    // diagonal tool: bounding rectangle of cells 0..2 x 0..2 (9 cells); far circle: one cell
    expect(cells).toBe(9 + 1);
    expect(plan.pieces).toHaveLength(2);
    expect(cellsOf(plan.pieces)).toEqual([[0, 0, 3, 3], [7, 5, 1, 1]]);
  });
  it('clusters whose rectangles touch merge; a region inside a rectangle leaves an L-shape', () => {
    // corner contact only: two separate 1x1 blocks
    const corner = buildBinPlan(b, [circle(21, 21, 6, 5, 'a'), circle(63, 63, 6, 5, 'b')]);
    expect(cellsOf(corner.pieces)).toEqual([[0, 0, 1, 1], [1, 1, 1, 1]]);
    const diag: PlacedCutout = { toolId: 'd', kind: 'pocket', profile: { kind: 'roundedRect', cx: 63, cy: 63, w: 110, h: 12, r: 4, rotationDeg: 40 }, depthMm: 8 };
    // the diagonal tool's 3x3 block and a blob in cell (3,1) share an edge -> one 4x3 block
    const merged = buildBinPlan(b, [diag, circle(147, 63, 6, 5, 'c')]);
    expect(cellsOf(merged.pieces)).toEqual([[0, 0, 4, 3]]);
    const withRegion = buildBinPlan(b, [diag], [region('E', 'empty', 2, 0, 1, 1)]);
    const holder = holderPieces(withRegion.pieces);
    expect(holder.reduce((n, p) => n + p.cell.nx * p.cell.ny, 0)).toBe(8);
    expect(holder).toHaveLength(2);
  });
});

describe('regions and coverage', () => {
  const drawer = (over: Partial<BinSpec> = {}) => spec({ unitsX: 6, unitsY: 4, heightUnits: 4, ...over });
  it('no regions: exactly the classic plan (ids, names, no kind)', () => {
    const c = [circle(100, 60, 10, 8), lean(circle(30, 30, 3, 8), 2, 0)];
    const b = spec({ unitsX: 7, unitsY: 3 });
    const plan = buildBinPlan(b, c);
    expect(plan.pieces.map((p) => p.id)).toEqual(['piece-0-0', 'piece-4-0']);
    expect(plan.pieces.every((p) => p.kind === undefined)).toBe(true);
    expect(buildBinPlan(b, c, [])).toEqual(plan);
  });
  it('L-shaped holder around a bin, the bin and an empty area', () => {
    const regions = [region('Screws', 'bin', 4, 2, 2, 2, { compartmentsX: 2 }), region('gap', 'empty', 0, 3, 1, 1)];
    const plan = buildBinPlan(drawer(), [circle(60, 40, 10, 8)], regions);
    const holder = holderPieces(plan.pieces);
    const covered = holder.reduce((s, p) => s + p.cell.nx * p.cell.ny, 0);
    expect(covered).toBe(24 - 4 - 1);
    expect(holder.every((p) => p.kind === 'holder' && p.cell.nx <= 5 && p.cell.ny <= 5)).toBe(true);
    expect(holder.map((p) => p.name)).toEqual(holder.map((_, k) => `holder-${k + 1}of${holder.length}`));
    const bins = plan.pieces.filter((p) => p.kind === 'bin');
    expect(bins).toHaveLength(1);
    expect(bins[0]).toMatchObject({ id: 'bin-Screws', name: 'bin-screws', regionId: 'Screws', cell: { i0: 4, j0: 2, nx: 2, ny: 2 }, originMm: { x: 168, y: 84 } });
    expect(new Set(plan.pieces.map((p) => p.sizeMm.z))).toEqual(new Set([28]));
    expect(plan.warnings).toEqual([]);
  });
  it('island and a hole in the middle', () => {
    const plan = buildBinPlan(spec({ unitsX: 5, unitsY: 5, heightUnits: 3 }), [], [region('mid', 'empty', 2, 2, 1, 1)]);
    expect(cellsOf(plan.pieces).reduce((s, c) => s + c[2]! * c[3]!, 0)).toBe(24);
    expect(plan.pieces).toHaveLength(4);
    const islands = buildBinPlan(spec({ unitsX: 5, unitsY: 1, heightUnits: 3 }), [], [region('e', 'empty', 2, 0, 1, 1)]);
    expect(cellsOf(islands.pieces)).toEqual([[0, 0, 2, 1], [3, 0, 2, 1]]);
  });
  it("coverage 'used-cells': only cells a cutout (grown by wallMm) touches", () => {
    const b = spec({ unitsX: 5, unitsY: 4, heightUnits: 3, coverage: 'used-cells', wallMm: 1.6 });
    // in cell (1,1) only, but within 1.6 mm of the line x = 84
    const plan = buildBinPlan(b, [circle(70, 63, 13, 5)]);
    expect(cellsOf(plan.pieces)).toEqual([[1, 1, 2, 1]]);
    const two = buildBinPlan(b, [circle(63, 63, 10, 5), circle(190, 150, 5, 5)]);
    expect(cellsOf(two.pieces)).toEqual([[1, 1, 1, 1], [4, 3, 1, 1]]);
    // a leaning cut adds the cells it leans into
    const leaning = buildBinPlan(b, [lean(circle(63, 63, 10, 10), 0, 15)]);
    expect(cellsOf(leaning.pieces)).toEqual([[1, 1, 1, 2]]);
    const none = buildBinPlan(b, []);
    expect(none.pieces).toHaveLength(0);
    expect(none.warnings[0]).toMatch(/no tool holder is printed/);
  });
  it('cutouts over regions are not cut there and the plan says so', () => {
    const regions = [region('Bits', 'bin', 3, 0, 3, 4), region('hole', 'empty', 0, 0, 1, 1)];
    const plan = buildBinPlan(drawer(), [circle(126, 60, 10, 5, 'over'), circle(200, 60, 10, 5, 'inside'), circle(20, 20, 5, 5, 'gone')], regions);
    expect(plan.warnings).toHaveLength(3);
    expect(plan.warnings[0]).toMatch(/Pocket 1 \(tool over\) reaches into the bin "Bits"; it is only cut into the tool holder/);
    expect(plan.warnings[1]).toMatch(/Pocket 2 \(tool inside\) lies on the bin "Bits", not on the tool holder; cutout skipped/);
    expect(plan.warnings[2]).toMatch(/Pocket 3 \(tool gone\) lies on the empty area "hole"/);
    const holder = holderPieces(plan.pieces);
    const pocketCuts = holder.flatMap((p) => cuts(p.ops));
    expect(pocketCuts).toHaveLength(1);
    for (const p of plan.pieces.filter((q) => q.kind === 'bin')) expect(cuts(p.ops).every((o) => !(o.type === 'prism' && o.profile.kind === 'circle'))).toBe(true);
  });
  it('validates regions: clipped, overlapping and bad ones', () => {
    const w: string[] = [];
    const out = validateRegions(
      [region('a', 'empty', 4, 3, 5, 5), region('b', 'empty', 5, 3, 1, 1), region('c', 'empty', 10, 10, 1, 1), { ...region('d', 'empty', 0, 0, 1, 1), kind: 'x' as never }, region('e', 'empty', 0, 0, 0, 2)],
      6,
      4,
      w,
    );
    expect(out.map((r) => [r.id, r.cell])).toEqual([['a', { i0: 4, j0: 3, nx: 2, ny: 1 }]]);
    expect(w).toHaveLength(5);
    expect(w[0]).toMatch(/clipped to 2 x 1/);
    expect(w[1]).toMatch(/overlaps region "a"/);
  });
  it("'auto' height in a drawer without cutouts uses the default and says so", () => {
    const plan = buildBinPlan(spec({ unitsX: 4, unitsY: 2, heightUnits: 'auto' }), [], [region('b', 'bin', 0, 0, 2, 2)]);
    expect(plan.heightUnits).toBe(DRAWER_DEFAULT_HEIGHT_UNITS);
    expect(plan.warnings.join(' ')).toMatch(/No cutouts to size the automatic height/);
    // without regions: unchanged (1 unit, silent)
    expect(buildBinPlan(spec({ unitsX: 4, unitsY: 2, heightUnits: 'auto' }), []).heightUnits).toBe(1);
  });
});

describe('seam notes', () => {
  it('one note per owner and seam: crosses (information) or crowds (thin wall); never in plan.warnings', () => {
    // 9 x 1 with the last cell empty: holder 8 x 1 = 4 + 4, seam at x = 168
    const b = spec({ unitsX: 9, unitsY: 1, stackingLip: true, wallMm: 1.6 });
    const rack = Array.from({ length: 6 }, (_, k) => ({ ...circle(164, 8 + 5 * k, 1.5, 5, 'rack'), kind: 'hole' as const }));
    const cut = [circle(140, 21, 10, 5, 'far'), ...rack, circle(180, 21, 13, 5, 'wrench'), circle(184, 30, 3, 5, 'wrench')];
    const regions = [region('e', 'empty', 8, 0, 1, 1)];
    expect(buildBinPlan(b, cut, regions).warnings).toEqual([]);
    const notes = seamNotes(b, cut, regions);
    const seam = { axis: 'x', positionMm: 168, pieces: ['holder-1of2', 'holder-2of2'] };
    expect(notes).toEqual([
      { ownerId: 'rack', kind: 'crowds', message: 'Feature rack is within 4.45 mm of the seam between holder-1of2 and holder-2of2 (x = 168 mm): thin wall at the piece face.', seam },
      { ownerId: 'wrench', kind: 'crosses', message: 'Tool wrench runs across the seam between holder-1of2 and holder-2of2 (x = 168 mm).', seam },
    ]);
    // classic plans: same notes, piece names of the classic scheme, plan unchanged
    const b8 = { ...b, unitsX: 8 };
    expect(buildBinPlan(b8, cut).warnings).toEqual([]);
    expect(seamNotes(b8, cut).map((n) => [n.ownerId, n.kind, n.seam.pieces])).toEqual([
      ['rack', 'crowds', ['bin-1of2', 'bin-2of2']],
      ['wrench', 'crosses', ['bin-1of2', 'bin-2of2']],
    ]);
    expect(seamNotes(spec({ unitsX: 3, unitsY: 1 }), cut)).toEqual([]);
  });
  it("'used-cells' keeps the full wall and lip around a cut next to an unprinted cell", () => {
    const b = spec({ unitsX: 2, unitsY: 1, heightUnits: 4, stackingLip: true, wallMm: 1.6, coverage: 'used-cells' });
    const tray = (x1: number): PlacedCutout => ({ toolId: 'T', kind: 'tray', profile: { kind: 'roundedRect', cx: x1 - 10, cy: 21, w: 20, h: 20, r: 2, rotationDeg: 0 }, depthMm: 6 });
    expect(cellsOf(buildBinPlan(b, [tray(42 - 1.7)]).pieces)).toEqual([[0, 0, 2, 1]]); // within 0.25 + 1.6 + 2.6
    expect(cellsOf(buildBinPlan(b, [tray(42 - 4.5)]).pieces)).toEqual([[0, 0, 1, 1]]);
    expect(cellsOf(buildBinPlan({ ...b, stackingLip: false }, [tray(42 - 1.9)]).pieces)).toEqual([[0, 0, 1, 1]]);
    expect(cellsOf(buildBinPlan({ ...b, stackingLip: false }, [tray(42 - 1.8)]).pieces)).toEqual([[0, 0, 2, 1]]);
  });
});

describe("seams 'avoid-cutouts' is bounded", () => {
  it('10 x 7 drawer, a long tool across the middle, a bin and an empty region: about the balanced piece count', () => {
    const b = spec({ unitsX: 10, unitsY: 7, heightUnits: 4, stackingLip: true, magnetHoles: true });
    const regions = [region('Bin', 'bin', 7, 4, 3, 3), region('gap', 'empty', 0, 0, 2, 2)];
    const tools: PlacedCutout[] = [
      { toolId: 'long', kind: 'pocket', profile: { kind: 'roundedRect', cx: 200, cy: 147, w: 370, h: 34, r: 8, rotationDeg: 0 }, depthMm: 12 },
      { toolId: 'tall', kind: 'pocket', profile: { kind: 'roundedRect', cx: 105, cy: 230, w: 30, h: 70, r: 8, rotationDeg: 0 }, depthMm: 12 },
      ...Array.from({ length: 8 }, (_, k) => ({ ...circle(110 + k * 12, 60, 3, 9, 'rack'), kind: 'hole' as const })),
    ];
    // the layout that went from 4 holder pieces ('balanced') to 7 with the unbounded seam cost
    const strips: PlacedCutout[] = [
      { toolId: 'a', kind: 'pocket', profile: { kind: 'roundedRect', cx: 254, cy: 77.5, w: 122.3, h: 28.4, r: 5, rotationDeg: 0 }, depthMm: 10 },
      { toolId: 'b', kind: 'pocket', profile: { kind: 'roundedRect', cx: 47, cy: 166.2, w: 305.5, h: 40.2, r: 5, rotationDeg: 0 }, depthMm: 10 },
    ];
    const sb = holderPieces(buildBinPlan({ ...b, stackingLip: false, magnetHoles: false }, strips, regions).pieces).length;
    const sa = holderPieces(buildBinPlan({ ...b, stackingLip: false, magnetHoles: false, seams: 'avoid-cutouts' }, strips, regions).pieces).length;
    console.log(`[seam bound] strip case: balanced ${sb}, avoid-cutouts ${sa} (was 7 unbounded)`);
    expect(sb).toBe(4);
    expect(sa).toBeLessThanOrEqual(sb + 2);
    const bal = holderPieces(buildBinPlan(b, tools, regions).pieces);
    const avoid = holderPieces(buildBinPlan({ ...b, seams: 'avoid-cutouts' }, tools, regions).pieces);
    console.log(`[seam bound] 10x7 drawer: balanced ${bal.length} holder pieces, avoid-cutouts ${avoid.length}`);
    expect(avoid.length).toBeLessThanOrEqual(bal.length + 2);
    const cut = (ps: BinPiece[]) => seamNotes({ ...b, seams: ps === avoid ? 'avoid-cutouts' : 'balanced' }, tools, regions).filter((n) => n.kind === 'crosses').length;
    expect(cut(avoid)).toBeLessThanOrEqual(cut(bal));
  });
  it('full rectangle: at most one extra piece per axis, cheapest seams within that bound', () => {
    // 10 units, cap 5: balanced 5 + 5; seams at 4, 5, 6 cost; one extra piece dodges them
    expect(cheapestSplit(10, 5, (p) => (p >= 4 && p <= 6 ? 10 : 0))).toEqual([3, 4, 3]);
    // seams at 3..7 cost: no 3-piece split avoids them either, so the 2-piece one (same cost) wins
    expect(cheapestSplit(10, 5, (p) => (p >= 3 && p <= 7 ? 10 : 0))).toEqual([5, 5]);
    // every line costs: no extra piece, the cheapest single seam
    expect(cheapestSplit(10, 5, (p) => (p === 5 ? 3 : 10))).toEqual([5, 5]);
    expect(cheapestSplit(20, 2, () => 0)).toHaveLength(10);
    expect(cheapestSplit(10, 2, (p) => (p % 2 ? 0 : 5))).toHaveLength(6);
  });
});

describe("seams 'avoid-cutouts'", () => {
  it('moves the seam off a pocket that the balanced seam would cut', () => {
    // 7 x 1, cap 5: balanced cuts at x = 4 (168 mm); a pocket sits on that line; x = 3 and x = 5
    // are free, 3 + 4 is more balanced than 5 + 2
    const b = spec({ unitsX: 7, unitsY: 1 });
    const pocketOnSeam = { toolId: 'p', kind: 'pocket' as const, profile: { kind: 'roundedRect' as const, cx: 168, cy: 21, w: 20, h: 30, r: 2, rotationDeg: 0 }, depthMm: 5 };
    expect(cellsOf(buildBinPlan(b, [pocketOnSeam]).pieces)).toEqual([[0, 0, 4, 1], [4, 0, 3, 1]]);
    const avoid = buildBinPlan({ ...b, seams: 'avoid-cutouts' }, [pocketOnSeam]);
    expect(cellsOf(avoid.pieces)).toEqual([[0, 0, 3, 1], [3, 0, 4, 1]]);
    expect(avoid.pieces.reduce((s, p) => s + cuts(p.ops).length, 0)).toBe(1);
    // with nothing in the way: identical to balanced
    expect(cellsOf(buildBinPlan({ ...b, seams: 'avoid-cutouts' }, []).pieces)).toEqual([[0, 0, 4, 1], [4, 0, 3, 1]]);
  });
  it('per axis on a full rectangle, and on an irregular holder', () => {
    const b = spec({ unitsX: 7, unitsY: 7, seams: 'avoid-cutouts' });
    const p = (cx: number, cy: number) => ({ toolId: 'p', kind: 'pocket' as const, profile: { kind: 'circle' as const, cx, cy, r: 6 }, depthMm: 5 });
    const plan = buildBinPlan(b, [p(168, 100), p(100, 168)]);
    for (const piece of plan.pieces) expect(piece.cell.nx === 4 || piece.cell.i0 === 0).toBe(true);
    const xs = [...new Set(plan.pieces.map((q) => q.cell.i0))].sort();
    const ys = [...new Set(plan.pieces.map((q) => q.cell.j0))].sort();
    expect(xs).not.toContain(4);
    expect(ys).not.toContain(4);
    const irregular = buildBinPlan(b, [p(168, 100)], [region('e', 'empty', 6, 6, 1, 1)]);
    const seamLines = irregular.pieces.flatMap((q) => [q.cell.i0, q.cell.i0 + q.cell.nx]);
    // no piece boundary on x = 4 across row 2 (where the pocket is)
    expect(irregular.pieces.some((q) => (q.cell.i0 === 4 || q.cell.i0 + q.cell.nx === 4) && q.cell.j0 <= 2 && q.cell.j0 + q.cell.ny > 2)).toBe(false);
    expect(seamLines.length).toBeGreaterThan(0);
  });
});

describe('regular bins (plan)', () => {
  const bins = (p: Partial<StandardBinParams>, over: Partial<BinSpec> = {}, nx = 1, ny = 1) =>
    buildBinPlan(spec({ unitsX: nx, unitsY: ny, heightUnits: 6, ...over }), [], [region('b', 'bin', 0, 0, nx, ny, p)]);
  it('1x1, one compartment: one prism from the floor top through the overshoot', () => {
    const plan = bins({});
    expect(plan.pieces).toHaveLength(1);
    const c = cuts(plan.pieces[0]!.ops);
    expect(c).toEqual([{ type: 'prism', mode: 'cut', profile: { kind: 'roundedRect', cx: 21, cy: 21, w: 39.1, h: 39.1, r: 2.55, rotationDeg: 0 }, z0: 7, z1: 43 }]);
  });
  it('compartments, lip support and label tab sections', () => {
    const plan = bins({ compartmentsX: 3, compartmentsY: 2, labelTab: true, labelTabDepthMm: 8 }, { stackingLip: true }, 3, 2);
    const c = cuts(plan.pieces[0]!.ops).slice(4); // after the lip cavity
    const tops = c.filter((o) => o.type === 'prism' && o.z0 === 42);
    expect(tops).toHaveLength(6);
    for (const o of c) if (o.type === 'loft') expect(o.z1 - o.z0).toBeGreaterThan(0);
    // corner compartment (0,0): top section inset 2.6 - 1.2 = 1.4 on the outer sides, r 1.15
    const first = tops[0]!;
    if (first.type !== 'prism' || first.profile.kind !== 'roundedRect') throw new Error('rr');
    const cw = (125.5 - 2.4 - 2 * 1.2) / 3;
    const ch = (83.5 - 2.4 - 1.2) / 2;
    expect(first.profile.w).toBeCloseTo(cw - 1.4, 9);
    expect(first.profile.h).toBeCloseTo(ch - 1.4 - 8, 9);
    expect(first.profile.r).toBeCloseTo(1.15, 9);
    // every loft moves each side by exactly its height (45 degrees) or not at all
    for (const o of c) {
      if (o.type !== 'loft') continue;
      const dz = o.z1 - o.z0;
      const sides = (q: typeof o.bottom) => [q.cx - q.w / 2, q.cy - q.h / 2, q.cx + q.w / 2, q.cy + q.h / 2];
      const a = sides(o.bottom);
      const b = sides(o.top);
      for (let k = 0; k < 4; k++) {
        const m = Math.abs(b[k]! - a[k]!);
        expect(m < 1e-9 || Math.abs(m - dz) < 1e-9).toBe(true);
      }
      expect(o.bottom.r - o.top.r).toBeGreaterThanOrEqual(-1e-9);
      expect(o.bottom.r - o.top.r).toBeLessThanOrEqual(dz + 1e-9);
    }
  });
  it('clamps silly parameters with warnings', () => {
    const plan = bins({ wallMm: 50, dividerMm: 0.1, compartmentsX: 0, compartmentsY: 40, floorTopMm: 99, labelTab: true, labelTabDepthMm: 100 });
    const w = plan.warnings.join('\n');
    expect(w).toMatch(/wall 50 mm is out of range/);
    expect(w).toMatch(/dividers thinner/);
    expect(w).toMatch(/0 compartments along x; using 1/);
    expect(w).toMatch(/40 compartments along y would be narrower/);
    expect(w).toMatch(/floor top 99 mm is above the top/);
    expect(w).toMatch(/label tab/);
    expect(cuts(plan.pieces[0]!.ops).length).toBeGreaterThan(0);
    const low = buildBinPlan(spec({ unitsX: 1, unitsY: 1, heightUnits: 1, screwHoles: true }), [], [region('b', 'bin', 0, 0, 1, 1)]);
    expect(low.warnings.join(' ')).toMatch(/printed solid/);
    expect(cuts(low.pieces[0]!.ops).filter((o) => o.z0 > 0)).toHaveLength(0);
  });
  it('a bin region larger than the piece cap is split into equal bins', () => {
    const plan = buildBinPlan(spec({ unitsX: 7, unitsY: 2, heightUnits: 3 }), [], [region('Big', 'bin', 0, 0, 7, 2, { compartmentsX: 7 })]);
    expect(plan.pieces.map((p) => p.name)).toEqual(['bin-big-1of2', 'bin-big-2of2']);
    expect(plan.pieces.map((p) => p.cell.nx)).toEqual([4, 3]);
    expect(plan.warnings[0]).toMatch(/printed as 2 separate bins/);
    expect(plan.pieces.map((p) => cuts(p.ops).length)).toEqual([4, 3]);
  });
});
