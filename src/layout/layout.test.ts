import { describe, expect, it } from 'vitest';
import {
  applyAffine,
  centroid,
  minAreaRect,
  normalizeAxisAngleDeg,
  placementToAffine,
  pointInPoly,
  profileToPoly,
  rotationDeg,
  signedArea,
  transformRing,
} from '@/core/geometry2d';
import { defaultBinSpec, defaultOutlineParams } from '@/core/defaults';
import type { BinSpec, FingerCutout, Placement, Ring, ToolItem } from '@/core/types';
import { computePocket, fingerCutoutProfile, multiPolyArea, suggestFingerCutouts } from '@/outline';
import { barShape, centreOn, pliersShape, wrenchShape, type TestTool } from '@/outline/testShapes';
import {
  alignToGridRotationDeg,
  autoArrange,
  checkLayout,
  collectCutouts,
  fitBinToTools,
  maxCutoutDepthMm,
  snapRotationDeg,
  toolFootprint,
  usableArea,
} from './index';

function local(t: TestTool): TestTool {
  return centreOn(t, centroid(t.outline));
}

const WRENCH = local(wrenchShape(1));
const PLIERS = local(pliersShape(2));
const BAR = local(barShape(60, 12, 3));
const SMALL = local(barShape(20, 6, 4));

function mkTool(id: string, shape: TestTool, placement: Placement | null, opts: { fingers?: FingerCutout[] | 'auto'; depth?: number } = {}): ToolItem {
  const outlineParams = defaultOutlineParams();
  const pocket = computePocket(shape.outline, shape.holes, outlineParams);
  const fingers = opts.fingers === 'auto' || opts.fingers === undefined ? suggestFingerCutouts(shape.outline, pocket) : opts.fingers;
  return {
    id,
    name: id,
    photoId: 'p',
    blobId: 'b' + id,
    outline: shape.outline,
    holes: shape.holes,
    pxToLocal: [1, 0, 0, -1, 0, 0],
    outlineParams,
    pocketDepthMm: opts.depth ?? 10,
    fingerCutouts: fingers,
    placement,
  };
}

function bin(over: Partial<BinSpec> = {}): BinSpec {
  return { ...defaultBinSpec(), ...over };
}

const kinds = (issues: { kind: string }[]): string[] => issues.map((i) => i.kind).sort();

function withPlacement(t: ToolItem, p: Placement | null): ToolItem {
  return { ...t, placement: p };
}

describe('collectCutouts / toolFootprint', () => {
  it('emits one pocket per pocket poly and one finger per cutout, bin frame, right depths', () => {
    const fingers: FingerCutout[] = [
      { id: 'a', shape: 'slot', x: 0, y: 0, diameterMm: 20, lengthMm: 40, rotationDeg: 90, depthMm: null },
      { id: 'b', shape: 'circle', x: 30, y: 0, diameterMm: 18, lengthMm: 18, rotationDeg: 0, depthMm: 6 },
    ];
    const t = mkTool('w', WRENCH, { x: 100, y: 50, rotationDeg: 30, flipped: false }, { fingers, depth: 12 });
    const unplaced = mkTool('u', BAR, null);
    const cuts = collectCutouts([t, unplaced]);
    expect(cuts.filter((c) => c.kind === 'pocket')).toHaveLength(1);
    expect(cuts.filter((c) => c.kind === 'finger')).toHaveLength(2);
    expect(cuts.every((c) => c.toolId === 'w')).toBe(true);
    const pocket = cuts.find((c) => c.kind === 'pocket')!;
    expect(pocket.depthMm).toBe(12);
    expect(pocket.profile.kind === 'polygon' && pocket.profile.smooth).toBe(true);
    const [slot, circle] = cuts.filter((c) => c.kind === 'finger');
    expect(slot!.depthMm).toBe(12);
    expect(circle!.depthMm).toBe(6);
    // tool origin lands at the placement position; the circle centre is rotated by 30 deg
    expect(slot!.profile.kind === 'roundedRect' && [slot!.profile.cx, slot!.profile.cy]).toEqual([100, 50]);
    if (circle!.profile.kind !== 'circle') throw new Error('expected circle');
    expect(circle!.profile.cx).toBeCloseTo(100 + 30 * Math.cos(Math.PI / 6), 9);
    expect(circle!.profile.cy).toBeCloseTo(50 + 30 * Math.sin(Math.PI / 6), 9);
    if (slot!.profile.kind !== 'roundedRect') throw new Error('expected rounded rect');
    expect(normalizeAxisAngleDeg(slot!.profile.rotationDeg - 120)).toBeCloseTo(0, 9);
  });

  it('flipped placements mirror the shape and keep the winding convention', () => {
    // asymmetric along x: ring end at -x, open end at +x
    const p: Placement = { x: 80, y: 40, rotationDeg: 0, flipped: true };
    const t = mkTool('w', WRENCH, p, { fingers: [] });
    const [cut] = collectCutouts([t]);
    if (cut!.profile.kind !== 'polygon') throw new Error('expected polygon');
    expect(signedArea(cut!.profile.poly.outer)).toBeGreaterThan(0);
    for (const h of cut!.profile.poly.holes) expect(signedArea(h)).toBeLessThan(0);
    // a point inside the ring end (local -x side, but not in the eye) ends up on the +x side
    const localPt = { x: WRENCH.outline.reduce((m, q) => Math.min(m, q.x), Infinity) + 3, y: 0 };
    const binPt = applyAffine(placementToAffine(p), localPt);
    expect(binPt.x).toBeGreaterThan(80);
    expect(pointInPoly(binPt, cut!.profile.poly)).toBe(true);
    expect(pointInPoly({ x: 2 * 80 - binPt.x, y: binPt.y }, cut!.profile.poly)).toBe(false);
    // keepHoles islands stay CW after mirroring
    const th = { ...t, outlineParams: { ...t.outlineParams, keepHoles: true } };
    const [c2] = collectCutouts([th]);
    if (c2!.profile.kind !== 'polygon') throw new Error('expected polygon');
    expect(c2!.profile.poly.holes).toHaveLength(1);
    expect(signedArea(c2!.profile.poly.holes[0]!)).toBeLessThan(0);
  });

  it('reuses the memoised pocket when only the placement changes (drag is cheap)', () => {
    const t = mkTool('p', PLIERS, { x: 0, y: 0, rotationDeg: 0, flipped: false });
    collectCutouts([t]);
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) collectCutouts([withPlacement(t, { x: i, y: i / 2, rotationDeg: i, flipped: i % 2 === 0 })]);
    expect((performance.now() - t0) / 50).toBeLessThan(3);
  });

  it('cached local footprints are frozen', () => {
    const t = mkTool('b', BAR, null);
    const fp = toolFootprint(t);
    expect(Object.isFrozen(fp)).toBe(true);
    expect(Object.isFrozen(fp[0]!.outer)).toBe(true);
    expect(toolFootprint(t)).toBe(fp);
  });

  it('toolFootprint = pocket united with the finger cutouts, in the bin frame', () => {
    const p: Placement = { x: 60, y: 40, rotationDeg: 90, flipped: false };
    const t = mkTool('b', BAR, p);
    const fp = toolFootprint(t);
    const pocketArea = multiPolyArea(computePocket(t.outline, t.holes, t.outlineParams));
    expect(multiPolyArea(fp)).toBeGreaterThan(pocketArea + 100);
    for (const poly of fp) expect(signedArea(poly.outer)).toBeGreaterThan(0);
    // slot centre is inside
    const c = t.fingerCutouts[0]!;
    expect(fp.some((poly) => pointInPoly(applyAffine(placementToAffine(p), { x: c.x, y: c.y }), poly))).toBe(true);
    // unplaced: tool-local
    const fl = toolFootprint(withPlacement(t, null));
    expect(fl.some((poly) => pointInPoly({ x: 0, y: 0 }, poly))).toBe(true);
  });
});

describe('checkLayout', () => {
  const B = bin({ unitsX: 5, unitsY: 3 }); // 210 x 126

  it('a single well-placed tool has no issues', () => {
    const t = mkTool('w', WRENCH, { x: 105, y: 63, rotationDeg: 0, flipped: false });
    expect(checkLayout([t], B)).toEqual([]);
  });

  it('overlap: pockets of two different tools overlapping (warning)', () => {
    const a = mkTool('a', BAR, { x: 100, y: 60, rotationDeg: 0, flipped: false }, { fingers: [] });
    const b = mkTool('b', BAR, { x: 110, y: 65, rotationDeg: 0, flipped: false }, { fingers: [] });
    const issues = checkLayout([a, b], B);
    expect(kinds(issues)).toEqual(['overlap']);
    expect(issues[0]!.severity).toBe('warning');
    expect(issues[0]!.toolIds).toEqual(['a', 'b']);
    expect(issues[0]!.at).toBeDefined();
    expect(issues[0]!.message.length).toBeGreaterThan(5);
  });

  it('thin-wall: different tools closer than wallMm without overlapping', () => {
    const a = mkTool('a', BAR, { x: 100, y: 50, rotationDeg: 0, flipped: false }, { fingers: [] });
    const fp = toolFootprint(a);
    const top = Math.max(...fp[0]!.outer.map((p) => p.y));
    const bottom = Math.min(...fp[0]!.outer.map((p) => p.y));
    const h = top - bottom;
    // second bar exactly 1.0 mm above the first (wall 1.6)
    const b = mkTool('b', BAR, { x: 100, y: 50 + h + 1.0, rotationDeg: 0, flipped: false }, { fingers: [] });
    const issues = checkLayout([a, b], B);
    expect(kinds(issues)).toEqual(['thin-wall']);
    expect(issues[0]!.at!.y).toBeGreaterThan(top - 0.1);
    expect(issues[0]!.at!.y).toBeLessThan(top + 1.1);
    // 2 mm apart is fine
    const c = withPlacement(b, { x: 100, y: 50 + h + 2.0, rotationDeg: 0, flipped: false });
    expect(checkLayout([a, c], B)).toEqual([]);
  });

  it('a finger cutout overlapping another tool\'s pocket (shared slot) is not reported', () => {
    const shared: FingerCutout = { id: 's', shape: 'slot', x: 0, y: 10, diameterMm: 20, lengthMm: 60, rotationDeg: 90, depthMm: null };
    const a = mkTool('a', BAR, { x: 100, y: 45, rotationDeg: 0, flipped: false }, { fingers: [shared] });
    const b = mkTool('b', BAR, { x: 100, y: 75, rotationDeg: 0, flipped: false }, { fingers: [] });
    const cuts = collectCutouts([a, b]);
    const slot = profileToPoly(cuts.find((c) => c.kind === 'finger')!.profile);
    expect(slot.outer.some((p) => p.y > 75)).toBe(true); // it really reaches into b's pocket
    expect(checkLayout([a, b], B)).toEqual([]);
    // two shared finger slots overlapping each other are fine too
    const b2 = { ...b, fingerCutouts: [{ ...shared, id: 't', y: -10 }] };
    expect(checkLayout([a, b2], B)).toEqual([]);
  });

  it('outside-bin (error) and near-edge (warning)', () => {
    const t = mkTool('b', BAR, { x: 0, y: 0, rotationDeg: 0, flipped: false }, { fingers: [] });
    const fp = toolFootprint(t);
    const minX = Math.min(...fp[0]!.outer.map((p) => p.x));
    // footprint left edge at x = 0.25 + 1.0 -> inside the body, 1 mm from its wall
    const near = withPlacement(t, { x: 0.25 + 1.0 - minX, y: 63, rotationDeg: 0, flipped: false });
    const ni = checkLayout([near], B);
    expect(kinds(ni)).toEqual(['near-edge']);
    expect(ni[0]!.severity).toBe('warning');
    expect(ni[0]!.at!.x).toBeLessThan(5);
    const out = withPlacement(t, { x: -5 - minX, y: 63, rotationDeg: 0, flipped: false });
    const oi = checkLayout([out], B);
    expect(kinds(oi)).toEqual(['outside-bin']);
    expect(oi[0]!.severity).toBe('error');
    // 2 mm from the wall is fine
    const ok = withPlacement(t, { x: 0.25 + 2.0 - minX, y: 63, rotationDeg: 0, flipped: false });
    expect(checkLayout([ok], B)).toEqual([]);
    // ...unless the bin has a stacking lip (2.6 mm deeper usable inset)
    expect(kinds(checkLayout([ok], { ...B, stackingLip: true }))).toEqual(['outside-bin']);
  });

  it('finger cutouts count for the bin edge', () => {
    const t = mkTool('b', BAR, null);
    const fp = toolFootprint(t);
    const fpMinY = Math.min(...fp[0]!.outer.map((p) => p.y));
    const pocketMinY = Math.min(...computePocket(t.outline, t.holes, t.outlineParams)[0]!.outer.map((p) => p.y));
    expect(fpMinY).toBeLessThan(pocketMinY - 5);
    // pocket 5 mm from the wall, but the finger slot sticks out
    const placed = withPlacement(t, { x: 105, y: 0.25 + 5 - pocketMinY, rotationDeg: 0, flipped: false });
    expect(kinds(checkLayout([placed], B))).toEqual(['outside-bin']);
  });

  it('too-deep (error) when the bin height is fixed', () => {
    const t = mkTool('w', WRENCH, { x: 105, y: 63, rotationDeg: 0, flipped: false }, { depth: 16 });
    expect(maxCutoutDepthMm(bin({ heightUnits: 3 }))).toBeCloseTo(21 - 4.75 - 1.2, 9);
    expect(maxCutoutDepthMm(bin({ heightUnits: 3, screwHoles: true }))).toBeCloseTo(21 - 6 - 1.2, 9);
    expect(maxCutoutDepthMm(bin({ heightUnits: 'auto' }))).toBeNull();
    expect(checkLayout([t], { ...B, heightUnits: 'auto' })).toEqual([]);
    const issues = checkLayout([t], { ...B, heightUnits: 3 });
    expect(kinds(issues)).toEqual(['too-deep']);
    expect(issues[0]!.severity).toBe('error');
    const shallow = { ...t, pocketDepthMm: 15 };
    expect(checkLayout([shallow], { ...B, heightUnits: 3 })).toEqual([]);
    expect(kinds(checkLayout([shallow], { ...B, heightUnits: 3, screwHoles: true }))).toEqual(['too-deep']);
    // a deep finger cutout alone also triggers it
    const deepFinger = { ...shallow, fingerCutouts: shallow.fingerCutouts.map((c) => ({ ...c, depthMm: 18 })) };
    const fi = checkLayout([deepFinger], { ...B, heightUnits: 3 });
    expect(kinds(fi)).toEqual(['too-deep']);
    expect(fi[0]!.message).toContain('finger');
  });

  it('thin-wall message never contradicts itself', () => {
    const a = mkTool('a', BAR, { x: 100, y: 50, rotationDeg: 0, flipped: false }, { fingers: [] });
    const pa = toolFootprint(a)[0]!.outer;
    const h = Math.max(...pa.map((p) => p.y)) - Math.min(...pa.map((p) => p.y));
    const b = mkTool('b', BAR, { x: 100, y: 50 + h + 1.5, rotationDeg: 0, flipped: false }, { fingers: [] });
    const issues = checkLayout([a, b], B);
    expect(kinds(issues)).toEqual(['thin-wall']);
    const nums = issues[0]!.message.match(/[0-9.]+(?= mm)/g)!.map(Number);
    expect(nums[0]!).toBeLessThan(nums[1]!);
  });

  it('sanitises the bin: NaN wall / too-thin floor behave like the bin plan', () => {
    const t = mkTool('w', WRENCH, { x: 105, y: 63, rotationDeg: 0, flipped: false }, { depth: 15 });
    expect(checkLayout([t], { ...B, wallMm: NaN })).toEqual([]);
    // with the default wall (1.6) a NaN wall still reports near-edge issues instead of nothing
    const edge = withPlacement(t, { x: 105, y: 0.25 + 1 - Math.min(...toolFootprint({ ...t, placement: null }).flatMap((p) => p.outer.map((q) => q.y))), rotationDeg: 0, flipped: false });
    expect(kinds(checkLayout([edge], { ...B, wallMm: NaN }))).toEqual(['near-edge']);
    // floor below the printable minimum is raised to MIN_FLOOR_MM (0.8): 21 - 4.75 - 0.8
    expect(maxCutoutDepthMm(bin({ heightUnits: 3, floorMm: 0 }))).toBeCloseTo(15.45, 9);
    expect(maxCutoutDepthMm(bin({ heightUnits: 3, floorMm: NaN }))).toBeCloseTo(21 - 4.75 - 1.2, 9);
  });

  it('ignores unplaced tools', () => {
    const a = mkTool('a', BAR, { x: 100, y: 60, rotationDeg: 0, flipped: false });
    const b = mkTool('b', BAR, null);
    expect(checkLayout([a, b], B)).toEqual([]);
  });

  it('usable area shrinks with the stacking lip', () => {
    const a0 = multiPolyArea([usableArea(bin({ unitsX: 2, unitsY: 1 }))]);
    const a1 = multiPolyArea([usableArea(bin({ unitsX: 2, unitsY: 1, stackingLip: true }))]);
    expect(a0).toBeCloseTo(83.5 * 41.5 - (4 - Math.PI) * 3.75 ** 2, 0);
    expect(a1).toBeCloseTo(78.3 * 36.3 - (4 - Math.PI) * 1.15 ** 2, 0);
  });
});

function tidy(): ToolItem[] {
  return [
    mkTool('w', WRENCH, { x: 30, y: 20, rotationDeg: 33, flipped: false }),
    mkTool('p', PLIERS, { x: 150, y: 100, rotationDeg: -70, flipped: true }),
    mkTool('b', BAR, { x: 40, y: 150, rotationDeg: 10, flipped: false }),
    mkTool('s', SMALL, null),
  ];
}

function applyFit(tools: ToolItem[], b: BinSpec): { tools: ToolItem[]; bin: BinSpec } {
  const fit = fitBinToTools(tools, b);
  return {
    tools: tools.map((t) => (t.placement ? withPlacement(t, { ...t.placement, x: t.placement.x + fit.shift.x, y: t.placement.y + fit.shift.y }) : t)),
    bin: { ...b, unitsX: fit.unitsX, unitsY: fit.unitsY },
  };
}

describe('fitBinToTools', () => {
  it('returns the smallest grid holding all placed footprints, centred, issue-free', () => {
    // spread out so nothing interacts
    const tools = [
      mkTool('w', WRENCH, { x: 0, y: 0, rotationDeg: 0, flipped: false }),
      mkTool('b', BAR, { x: 20, y: 60, rotationDeg: 0, flipped: false }),
    ];
    for (const stackingLip of [false, true]) {
      const { tools: moved, bin: fitted } = applyFit(tools, bin({ stackingLip }));
      expect(checkLayout(moved, fitted)).toEqual([]);
      // one unit less in either direction does not fit
      for (const smaller of [{ unitsX: fitted.unitsX - 1 }, { unitsY: fitted.unitsY - 1 }]) {
        const s = { ...fitted, ...smaller };
        if (s.unitsX < 1 || s.unitsY < 1) continue;
        const shift = { x: ((s.unitsX - fitted.unitsX) * 42) / 2, y: ((s.unitsY - fitted.unitsY) * 42) / 2 };
        const re = moved.map((t) => withPlacement(t, { ...t.placement!, x: t.placement!.x + shift.x, y: t.placement!.y + shift.y }));
        expect(checkLayout(re, s).some((i) => i.kind === 'outside-bin' || i.kind === 'near-edge')).toBe(true);
      }
    }
  });

  it('with nothing placed keeps the size and returns no shift', () => {
    expect(fitBinToTools([mkTool('a', BAR, null)], bin({ unitsX: 4, unitsY: 2 }))).toEqual({ unitsX: 4, unitsY: 2, shift: { x: 0, y: 0 } });
  });

  it('accounts for the rounded bin corners (box pocket filling the corner)', () => {
    const t = mkTool('x', BAR, { x: 0, y: 0, rotationDeg: 0, flipped: false }, { fingers: [] });
    const box = { ...t, outlineParams: { ...t.outlineParams, shape: 'box' as const } };
    const { tools: moved, bin: fitted } = applyFit([box], bin());
    expect(checkLayout(moved, fitted)).toEqual([]);
  });
});

describe('autoArrange', () => {
  it('places every tool (placed or not), grid-aligned, issue-free after fitting', () => {
    const tools = tidy();
    const res = autoArrange(tools, bin({ unitsX: 1, unitsY: 1 }));
    expect(Object.keys(res).sort()).toEqual(['b', 'p', 's', 'w']);
    const arranged = tools.map((t) => withPlacement(t, res[t.id]!));
    // flip state is kept, tools are axis-aligned with the long side along x
    expect(res.p!.flipped).toBe(true);
    for (const t of arranged) {
      const ring = transformRing(placementToAffine(t.placement!), t.outline);
      const r = minAreaRect(ring);
      expect(Math.abs(r.rotationDeg)).toBeLessThan(0.01);
    }
    const { tools: fittedTools, bin: fitted } = applyFit(arranged, bin({ unitsX: 1, unitsY: 1 }));
    expect(checkLayout(fittedTools, fitted)).toEqual([]);
    // already centred in its own grid: the fit shift is tiny
    const fit = fitBinToTools(arranged, bin());
    expect(Math.abs(fit.shift.x)).toBeLessThan(1);
    expect(Math.abs(fit.shift.y)).toBeLessThan(1);
    // compact: 190 mm wrench + 165 mm pliers + bars stacked in rows -> 5 x 4 cells, and the grid
    // is not much bigger than the bounding box of the arrangement
    expect(fitted.unitsX * fitted.unitsY).toBeLessThanOrEqual(20);
    const pts = fittedTools.flatMap((t) => toolFootprint(t).flatMap((p) => p.outer));
    const w = Math.max(...pts.map((p) => p.x)) - Math.min(...pts.map((p) => p.x));
    const h = Math.max(...pts.map((p) => p.y)) - Math.min(...pts.map((p) => p.y));
    expect(fitted.unitsX).toBe(Math.ceil((w + 2 * (0.25 + 1.6)) / 42));
    expect(fitted.unitsY).toBe(Math.ceil((h + 2 * (0.25 + 1.6)) / 42));
  });

  it('fits into the current bin when it is big enough, issue-free', () => {
    const tools = tidy();
    const big = bin({ unitsX: 6, unitsY: 5 });
    const res = autoArrange(tools, big);
    const arranged = tools.map((t) => withPlacement(t, res[t.id]!));
    expect(checkLayout(arranged, big)).toEqual([]);
    expect(checkLayout(arranged, { ...big, stackingLip: true })).toEqual([]);
  });

  it('respects the stacking lip and larger walls', () => {
    const tools = tidy();
    for (const b of [bin({ stackingLip: true }), bin({ wallMm: 4 })]) {
      const arranged = tools.map((t) => withPlacement(t, autoArrange(tools, b)[t.id]!));
      const { tools: ft, bin: fb } = applyFit(arranged, b);
      expect(checkLayout(ft, fb)).toEqual([]);
    }
  });

  it('turns tools 90 degrees when that is what fits the current (tall) bin', () => {
    const tall = bin({ unitsX: 2, unitsY: 5 });
    const tools = [mkTool('w', WRENCH, null), mkTool('b', BAR, null)];
    const res = autoArrange(tools, tall);
    const arranged = tools.map((t) => withPlacement(t, res[t.id]!));
    expect(checkLayout(arranged, tall)).toEqual([]);
    // a wide bin keeps long sides along x
    const wide = bin({ unitsX: 5, unitsY: 2 });
    const r2 = autoArrange(tools, wide);
    expect(checkLayout(tools.map((t) => withPlacement(t, r2[t.id]!)), wide)).toEqual([]);
    const ring = transformRing(placementToAffine(r2.w!), WRENCH.outline);
    expect(Math.abs(minAreaRect(ring).rotationDeg)).toBeLessThan(0.01);
  });

  it('is deterministic', () => {
    const tools = tidy();
    expect(autoArrange(tools, bin())).toEqual(autoArrange([...tools].reverse(), bin()));
  });
});

describe('rotation helpers', () => {
  it('snapRotationDeg', () => {
    expect(snapRotationDeg(43, 45, 3)).toBe(45);
    expect(snapRotationDeg(40, 45, 3)).toBe(40);
    expect(snapRotationDeg(-1.5, 90, 2)).toBe(0);
    expect(Object.is(snapRotationDeg(-1, 90, 2), 0)).toBe(true);
    expect(snapRotationDeg(359, 15)).toBe(360);
    expect(snapRotationDeg(22, 15)).toBe(15);
    expect(snapRotationDeg(23, 15)).toBe(30);
    expect(snapRotationDeg(23, 0)).toBe(23);
  });

  it('alignToGridRotationDeg: nearest grid-aligned rotation, respecting flips', () => {
    const rotated: Ring = BAR.outline.map((p) => applyAffine(rotationDeg(20), p)); // long side at 20 deg
    const base = mkTool('r', { ...BAR, outline: rotated }, null, { fingers: [] });
    const cases: [Placement, number][] = [
      [{ x: 0, y: 0, rotationDeg: 10, flipped: false }, -20],
      [{ x: 0, y: 0, rotationDeg: 60, flipped: false }, 70],
      [{ x: 0, y: 0, rotationDeg: 10, flipped: true }, 20],
      [{ x: 0, y: 0, rotationDeg: 170, flipped: false }, 160],
    ];
    for (const [p, expected] of cases) {
      const t = withPlacement(base, p);
      const a = alignToGridRotationDeg(t);
      expect(a).toBeCloseTo(expected, 0);
      const ring = transformRing(placementToAffine({ ...p, rotationDeg: a }), rotated);
      const r = minAreaRect(ring);
      expect(Math.min(Math.abs(r.rotationDeg), Math.abs(Math.abs(r.rotationDeg) - 90))).toBeLessThan(0.5);
    }
    expect(alignToGridRotationDeg(base)).toBeCloseTo(-20, 0);
  });
});

it('finger cutout profiles transform with the placement (sanity)', () => {
  const c: FingerCutout = { id: 'x', shape: 'slot', x: 5, y: 0, diameterMm: 10, lengthMm: 30, rotationDeg: 0, depthMm: null };
  const poly = profileToPoly(fingerCutoutProfile(c));
  expect(multiPolyArea([poly])).toBeCloseTo(20 * 10 + Math.PI * 25, 0);
});
