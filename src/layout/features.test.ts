import { describe, expect, it } from 'vitest';
import { applyAffine, bbox, centroid, placementToAffine, pointInPoly, profileToPoly, signedArea } from '@/core/geometry2d';
import { defaultBinSpec, defaultHoleArrayFeature, defaultOutlineParams, defaultRecessFeature, defaultSlotArrayFeature } from '@/core/defaults';
import type { BinSpec, GridRegion, HoleArrayFeature, PlacedCutout, Placement, Poly, RecessFeature, SlotArrayFeature, ToolItem } from '@/core/types';
import { multiPolyArea } from '@/outline';
import { barShape, centreOn, type TestTool } from '@/outline/testShapes';
import {
  autoArrange,
  checkLayout,
  collectCutouts,
  convexDistance,
  featureCutouts,
  featureFootprint,
  fitBinToTools,
  MIN_FEATURE_DEPTH_MM,
  toolFootprint,
  usableInsetMm,
} from './index';

// ---------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------

const BAR = centreOn(barShape(60, 12, 3), centroid(barShape(60, 12, 3).outline));
const SMALL = centreOn(barShape(20, 6, 4), centroid(barShape(20, 6, 4).outline));

function mkTool(id: string, shape: TestTool, placement: Placement | null, depth = 10): ToolItem {
  return {
    id,
    name: id,
    photoId: 'p',
    blobId: 'b' + id,
    outline: shape.outline,
    holes: shape.holes,
    pxToLocal: [1, 0, 0, -1, 0, 0],
    outlineParams: defaultOutlineParams(),
    pocketDepthMm: depth,
    fingerCutouts: [],
    placement,
  };
}
function bin(over: Partial<BinSpec> = {}): BinSpec {
  return { ...defaultBinSpec(), ...over };
}
function holesF(over: Partial<HoleArrayFeature> = {}): HoleArrayFeature {
  return { ...defaultHoleArrayFeature(), id: 'H', name: 'Holes', ...over };
}
function slotsF(over: Partial<SlotArrayFeature> = {}): SlotArrayFeature {
  return { ...defaultSlotArrayFeature(), id: 'S', name: 'Slots', ...over };
}
function recessF(use: 'label' | 'tray', over: Partial<RecessFeature> = {}): RecessFeature {
  return { ...defaultRecessFeature(use), id: use === 'label' ? 'L' : 'T', ...over };
}
const poly = (c: PlacedCutout): Poly => profileToPoly(c.profile);
const centre = (c: PlacedCutout): { x: number; y: number } => {
  const b = bbox(poly(c).outer);
  return { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
};
const ext = (c: PlacedCutout): { w: number; h: number } => {
  const b = bbox(poly(c).outer);
  return { w: b.w, h: b.h };
};
const dist = (a: PlacedCutout, b: PlacedCutout): number => convexDistance(poly(a).outer, poly(b).outer);
const kinds = (issues: { kind: string }[]): string[] => issues.map((i) => i.kind).sort();
const deg = (d: number): number => (d * Math.PI) / 180;

// ---------------------------------------------------------------------------------------------
// geometry
// ---------------------------------------------------------------------------------------------

describe('featureCutouts: recess', () => {
  it('label and tray become one rounded-rect cut of the right kind, size and depth', () => {
    const [l] = featureCutouts(recessF('label', { x: 30, y: 20 }), []);
    expect(l!.kind).toBe('label');
    expect(l!.toolId).toBe('L');
    expect(l!.profile).toEqual({ kind: 'roundedRect', cx: 30, cy: 20, w: 40, h: 12, r: 1.5, rotationDeg: 0 });
    expect(l!.depthMm).toBe(0.6);
    expect(l!.bottomOffsetMm).toBeUndefined();
    const t = featureCutouts(recessF('tray', { x: 50, y: 40, rotationDeg: 90 }), []);
    expect(t).toHaveLength(1);
    expect(t[0]!.kind).toBe('tray');
    expect(t[0]!.depthMm).toBe(12);
    expect(t[0]!.profile.kind === 'roundedRect' && t[0]!.profile.rotationDeg).toBeCloseTo(90, 9);
  });
});

describe('featureCutouts: hole arrays', () => {
  it('columns: widths = size + clearance, centres (wi + wj)/2 + gap apart, array centred, material = gap', () => {
    const f = holesF({ shape: 'round', sizesMm: [3, 5, 8], clearanceMm: 0.2, gapMm: 2, rows: 1, x: 60, y: 40 });
    const cuts = featureCutouts(f, []);
    expect(cuts).toHaveLength(3);
    expect(cuts.every((c) => c.kind === 'hole' && c.profile.kind === 'circle')).toBe(true);
    const cs = cuts.map((c) => (c.profile.kind === 'circle' ? c.profile : null)!);
    expect(cs.map((c) => c.r * 2)).toEqual([3.2, 5.2, 8.2].map((v) => expect.closeTo(v, 9)));
    expect(cs[1]!.cx - cs[0]!.cx).toBeCloseTo((3.2 + 5.2) / 2 + 2, 9);
    expect(cs[2]!.cx - cs[1]!.cx).toBeCloseTo((5.2 + 8.2) / 2 + 2, 9);
    // whole array centred on the origin
    expect((cs[0]!.cx - cs[0]!.r + cs[2]!.cx + cs[2]!.r) / 2).toBeCloseTo(60, 9);
    expect(cs.every((c) => c.cy === 40)).toBe(true);
    // material between neighbours measured on the profiles
    expect(dist(cuts[0]!, cuts[1]!)).toBeCloseTo(2, 1);
  });

  it('rows keep rowGap of material; row depth = depth + r * step, never below the minimum', () => {
    const f = holesF({ shape: 'round', sizesMm: [6, 6], clearanceMm: 0, gapMm: 2, rowGapMm: 3, rows: 4, depthMm: 5, rowDepthStepMm: -2 });
    const cuts = featureCutouts(f, []);
    expect(cuts).toHaveLength(8);
    const ys = cuts.filter((_, k) => k % 2 === 0).map((c) => centre(c).y);
    for (let r = 1; r < 4; r++) expect(ys[r]! - ys[r - 1]!).toBeCloseTo(9, 9);
    expect(ys[0]! + ys[3]!).toBeCloseTo(0, 9); // centred
    expect(dist(cuts[0]!, cuts[2]!)).toBeCloseTo(3, 1);
    expect(cuts.map((c) => c.depthMm)).toEqual([5, 5, 3, 3, MIN_FEATURE_DEPTH_MM, MIN_FEATURE_DEPTH_MM, MIN_FEATURE_DEPTH_MM, MIN_FEATURE_DEPTH_MM]);
  });

  it('hex: w across flats along x (flats face the row neighbours), uniform walls in a staggered honeycomb', () => {
    const w = 6.35 + 0.35;
    const g = 2.5;
    const f = holesF({ shape: 'hex', sizesMm: Array(5).fill(6.35), clearanceMm: 0.35, gapMm: g, rowGapMm: g, rows: 3, stagger: true });
    const cuts = featureCutouts(f, []);
    expect(cuts).toHaveLength(15);
    const h0 = cuts[0]!;
    expect(h0.profile.kind).toBe('polygon');
    expect(ext(h0).w).toBeCloseTo(w, 9);
    expect(ext(h0).h).toBeCloseTo((2 * w) / Math.sqrt(3), 9);
    // second row is shifted by half a column pitch
    const pitch = w + g;
    expect(centre(cuts[5]!).x - centre(cuts[0]!).x).toBeCloseTo(pitch / 2, 9);
    expect(centre(cuts[10]!).x - centre(cuts[0]!).x).toBeCloseTo(0, 9);
    // honeycomb: row pitch = pitch * sqrt(3) / 2, every neighbour exactly g away
    expect(centre(cuts[5]!).y - centre(cuts[0]!).y).toBeCloseTo((pitch * Math.sqrt(3)) / 2, 6);
    expect(dist(cuts[0]!, cuts[1]!)).toBeCloseTo(g, 6);
    expect(dist(cuts[0]!, cuts[5]!)).toBeCloseTo(g, 6);
    expect(dist(cuts[1]!, cuts[5]!)).toBeCloseTo(g, 6);
    // centred including the stagger
    const all = bbox(cuts.flatMap((c) => poly(c).outer));
    expect((all.minX + all.maxX) / 2).toBeCloseTo(0, 9);
    expect((all.minY + all.maxY) / 2).toBeCloseTo(0, 9);
  });

  it('stagger only applies when all sizes are equal; staggered round rows keep rowGap to diagonal neighbours', () => {
    const uneven = featureCutouts(holesF({ shape: 'round', sizesMm: [3, 4], rows: 2, stagger: true }), []);
    expect(centre(uneven[2]!).x).toBeCloseTo(centre(uneven[0]!).x, 9);
    const even = featureCutouts(holesF({ shape: 'round', sizesMm: [4, 4, 4], clearanceMm: 0, gapMm: 2, rowGapMm: 2, rows: 2, stagger: true }), []);
    expect(centre(even[3]!).x - centre(even[0]!).x).toBeCloseTo(3, 9);
    let min = Infinity;
    for (let i = 0; i < 3; i++) for (let j = 3; j < 6; j++) min = Math.min(min, dist(even[i]!, even[j]!));
    expect(min).toBeGreaterThan(2 - 0.05);
    expect(min).toBeLessThan(2 + 0.05);
  });

  it('stagger phase: 0 (or absent) shifts the odd rows, 1 the even rows; phase 1 is the mirror image of phase 0', () => {
    const base = { shape: 'round' as const, sizesMm: [4, 4, 4], clearanceMm: 0, gapMm: 2, rowGapMm: 2, rows: 3, stagger: true };
    const p0 = featureCutouts(holesF(base), []);
    const p1 = featureCutouts(holesF({ ...base, staggerPhase: 1 }), []);
    expect(featureCutouts(holesF({ ...base, staggerPhase: 0 }), []).map(centre)).toEqual(p0.map(centre)); // 0 = absent
    // phase 0: row 1 sits half a pitch (3 mm) further along +x than rows 0 and 2
    expect(centre(p0[3]!).x - centre(p0[0]!).x).toBeCloseTo(3, 9);
    expect(centre(p0[6]!).x - centre(p0[0]!).x).toBeCloseTo(0, 9);
    // phase 1: rows 0 and 2 do
    expect(centre(p1[0]!).x - centre(p1[3]!).x).toBeCloseTo(3, 9);
    expect(centre(p1[6]!).x - centre(p1[3]!).x).toBeCloseTo(3, 9);
    // same rows, same row pitch; still centred
    p0.forEach((c, k) => expect(centre(p1[k]!).y).toBeCloseTo(centre(c).y, 9));
    const all = bbox(p1.flatMap((c) => poly(c).outer));
    expect((all.minX + all.maxX) / 2).toBeCloseTo(0, 9);
    // every hole of phase 1 is a hole of phase 0 mirrored (x -> -x)
    const key = (v: { x: number; y: number }) => `${v.x.toFixed(6)},${v.y.toFixed(6)}`;
    const mirrored = new Set(p0.map(centre).map((v) => key({ x: v.x === 0 ? 0 : -v.x, y: v.y })));
    expect(p1.map(centre).every((v) => mirrored.has(key({ x: v.x === 0 ? 0 : v.x, y: v.y })))).toBe(true);
  });

  it('square holes: rounded rect of side w with a small corner radius', () => {
    const [c] = featureCutouts(holesF({ shape: 'square', sizesMm: [8], clearanceMm: 0.2 }), []);
    expect(c!.profile).toMatchObject({ kind: 'roundedRect', w: 8.2, h: 8.2, r: 0.5 });
  });

  it('rotation and position place the array in the bin frame', () => {
    const f = holesF({ shape: 'round', sizesMm: [4, 4], clearanceMm: 0, gapMm: 2, x: 50, y: 40, rotationDeg: 90 });
    const cuts = featureCutouts(f, []);
    // columns run along local +x, i.e. bin +y after a 90 deg rotation
    expect(centre(cuts[0]!).x).toBeCloseTo(50, 9);
    expect(centre(cuts[1]!).x).toBeCloseTo(50, 9);
    expect(centre(cuts[0]!).y).toBeCloseTo(37, 9);
    expect(centre(cuts[1]!).y).toBeCloseTo(43, 9);
  });
});

describe('featureCutouts: slot arrays', () => {
  it('count slots along local +y, length along x, gap of material between them, depth per slot', () => {
    const f = slotsF({ count: 3, slotLengthMm: 25, slotWidthMm: 3, endRadiusMm: 1, gapMm: 2.5, depthMm: 10, rowDepthStepMm: 1, x: 40, y: 30 });
    const cuts = featureCutouts(f, []);
    expect(cuts).toHaveLength(3);
    expect(cuts.every((c) => c.kind === 'slot')).toBe(true);
    expect(cuts[0]!.profile).toEqual({ kind: 'roundedRect', cx: 40, cy: 30 - 5.5, w: 25, h: 3, r: 1, rotationDeg: 0 });
    expect(centre(cuts[2]!).y - centre(cuts[1]!).y).toBeCloseTo(5.5, 9);
    expect(dist(cuts[0]!, cuts[1]!)).toBeCloseTo(2.5, 6);
    expect(cuts.map((c) => c.depthMm)).toEqual([10, 11, 12]);
  });
});

describe('featureCutouts: parent tool composition', () => {
  const local = holesF({ shape: 'round', sizesMm: [4, 6], clearanceMm: 0, gapMm: 2, x: 5, y: 12, rotationDeg: 30, parentToolId: 'tool' });
  const localCentres = (): { x: number; y: number }[] => featureCutouts({ ...local, parentToolId: undefined }, []).map(centre);

  for (const flipped of [false, true]) {
    it(`composes with the parent placement (flipped = ${flipped})`, () => {
      const p: Placement = { x: 70, y: 45, rotationDeg: 40, flipped };
      const tool = mkTool('tool', BAR, p);
      const cuts = featureCutouts(local, [tool]);
      const m = placementToAffine(p);
      const expected = localCentres().map((q) => applyAffine(m, q));
      cuts.forEach((c, k) => {
        expect(centre(c).x).toBeCloseTo(expected[k]!.x, 6);
        expect(centre(c).y).toBeCloseTo(expected[k]!.y, 6);
        expect(c.profile.kind).toBe('circle');
      });
    });
  }

  it('flipped parent: polygons keep CCW winding and the lean is mirrored too', () => {
    const p: Placement = { x: 70, y: 45, rotationDeg: 0, flipped: true };
    const tool = mkTool('tool', BAR, p);
    const f = { ...local, tiltDeg: 30, depthMm: 10 };
    const cuts = featureCutouts(f, [tool]);
    expect(cuts[0]!.profile.kind).toBe('polygon');
    expect(signedArea(poly(cuts[0]!).outer)).toBeGreaterThan(0);
    // local lean offset (0, -d tan t) -> R(30) -> mirror x
    const d = 10 * Math.tan(deg(30));
    const off = { x: d * Math.sin(deg(30)), y: -d * Math.cos(deg(30)) };
    expect(cuts[0]!.bottomOffsetMm!.x).toBeCloseTo(-off.x, 9);
    expect(cuts[0]!.bottomOffsetMm!.y).toBeCloseTo(off.y, 9);
  });

  it('missing or unplaced parent: no geometry', () => {
    expect(featureCutouts(local, [])).toEqual([]);
    expect(featureCutouts(local, [mkTool('tool', BAR, null)])).toEqual([]);
    expect(featureFootprint(local, [])).toEqual([]);
  });

  it('follows the parent when it moves (cache is validated)', () => {
    const t1 = mkTool('tool', BAR, { x: 70, y: 45, rotationDeg: 0, flipped: false });
    const a = featureCutouts(local, [t1]);
    const t2 = { ...t1, placement: { x: 80, y: 45, rotationDeg: 0, flipped: false } };
    const b = featureCutouts(local, [t2]);
    expect(centre(b[0]!).x - centre(a[0]!).x).toBeCloseTo(10, 9);
  });
});

describe('featureCutouts: leaning', () => {
  it('rotation 0, lean 30 deg: bottom of every hole lies at lower y than its mouth; ellipse stretched 1/cos t along y', () => {
    const t = deg(30);
    const f = holesF({ shape: 'round', sizesMm: [6, 6, 6], clearanceMm: 0, gapMm: 2, rowGapMm: 3, rows: 2, depthMm: 10, rowDepthStepMm: 2, tiltDeg: 30, x: 60, y: 40 });
    const cuts = featureCutouts(f, []);
    for (const c of cuts) {
      expect(c.profile.kind === 'polygon' && c.profile.smooth).toBe(true);
      expect(c.bottomOffsetMm!.x).toBeCloseTo(0, 12);
      expect(c.bottomOffsetMm!.y).toBeLessThan(0);
      expect(c.bottomOffsetMm!.y).toBeCloseTo(-c.depthMm * Math.tan(t), 9);
      expect(ext(c).w).toBeCloseTo(6, 6);
      expect(ext(c).h).toBeCloseTo(6 / Math.cos(t), 6);
      const mouth = centre(c);
      const bottom = { x: mouth.x + c.bottomOffsetMm!.x, y: mouth.y + c.bottomOffsetMm!.y };
      expect(bottom.y).toBeLessThan(mouth.y);
    }
    expect(cuts[3]!.depthMm).toBe(12);
    // columns keep the gap (perpendicular to the lean); rows get rowGap / cos t of plan material
    expect(dist(cuts[0]!, cuts[1]!)).toBeCloseTo(2, 1);
    expect(dist(cuts[0]!, cuts[3]!)).toBeCloseTo(3 / Math.cos(t), 1);
    // stretched layout = true layout: centre pitch along y = (w + rowGap) / cos t
    expect(centre(cuts[3]!).y - centre(cuts[0]!).y).toBeCloseTo(9 / Math.cos(t), 6);
  });

  it('leaning rotated feature: offset rotates with the feature', () => {
    const [c] = featureCutouts(holesF({ shape: 'hex', sizesMm: [6], tiltDeg: 20, depthMm: 10, rotationDeg: 90 }), []);
    // local -y -> bin +x after rotating 90 deg
    expect(c!.bottomOffsetMm!.x).toBeCloseTo(10 * Math.tan(deg(20)), 9);
    expect(c!.bottomOffsetMm!.y).toBeCloseTo(0, 9);
  });

  it('leaning slots: width stretched, gap / cos t of plan material between slots', () => {
    const t = deg(25);
    const cuts = featureCutouts(slotsF({ count: 3, slotWidthMm: 3, gapMm: 2, tiltDeg: 25, depthMm: 12 }), []);
    expect(ext(cuts[0]!).h).toBeCloseTo(3 / Math.cos(t), 9);
    expect(dist(cuts[0]!, cuts[1]!)).toBeCloseTo(2 / Math.cos(t), 6);
    expect(cuts[0]!.bottomOffsetMm!.y).toBeCloseTo(-12 * Math.tan(t), 9);
  });
});

describe('featureFootprint', () => {
  it('vertical array: union of the hole cross-sections', () => {
    const f = holesF({ shape: 'round', sizesMm: [6, 6, 6], clearanceMm: 0, x: 50, y: 50 });
    const a = multiPolyArea(featureFootprint(f, []));
    expect(Math.abs(a / (3 * Math.PI * 9) - 1)).toBeLessThan(0.01);
  });

  it('leaning hole: mouth + bottom + sweep (area = section + width * offset)', () => {
    const t = deg(30);
    const f = holesF({ shape: 'round', sizesMm: [6], clearanceMm: 0, tiltDeg: 30, depthMm: 10, x: 50, y: 50 });
    const fp = featureFootprint(f, []);
    const off = 10 * Math.tan(t);
    expect(Math.abs(multiPolyArea(fp) / ((Math.PI * 9) / Math.cos(t) + 6 * off) - 1)).toBeLessThan(0.01);
    expect(fp.some((p) => pointInPoly({ x: 50, y: 50 - off }, p))).toBe(true);
    expect(fp.some((p) => pointInPoly({ x: 50, y: 50 - off - 3 / Math.cos(t) + 0.1 }, p))).toBe(true);
  });
});

describe('collectCutouts with features', () => {
  it('tool cutouts first, then every feature in order; without features unchanged', () => {
    const tool = mkTool('t', BAR, { x: 60, y: 40, rotationDeg: 0, flipped: false });
    const base = collectCutouts([tool]);
    expect(collectCutouts([tool], [])).toEqual(base);
    const all = collectCutouts([tool], [recessF('label'), holesF({ sizesMm: [6, 6] })]);
    expect(all.slice(0, base.length)).toEqual(base);
    expect(all.slice(base.length).map((c) => c.kind)).toEqual(['label', 'hole', 'hole']);
  });
});

// ---------------------------------------------------------------------------------------------
// checks
// ---------------------------------------------------------------------------------------------

describe('checkLayout with features', () => {
  const B = bin({ unitsX: 4, unitsY: 3 }); // 168 x 126

  it('extras without features / regions change nothing', () => {
    const tools = [mkTool('a', BAR, { x: 60, y: 40, rotationDeg: 0, flipped: false }), mkTool('b', BAR, { x: 60, y: 53, rotationDeg: 0, flipped: false })];
    expect(checkLayout(tools, B, { features: [], regions: [] })).toEqual(checkLayout(tools, B));
  });

  it('outside-bin / near-edge / too-deep name the feature', () => {
    const inside = holesF({ sizesMm: [6], x: 80, y: 60 });
    expect(checkLayout([], B, { features: [inside] })).toEqual([]);
    const out = checkLayout([], B, { features: [holesF({ sizesMm: [6], x: 1, y: 60, name: 'Bits' })] });
    expect(kinds(out)).toEqual(['outside-bin']);
    expect(out[0]!.toolIds).toEqual(['H']);
    expect(out[0]!.message).toContain('"Bits"');
    const near = checkLayout([], B, { features: [holesF({ sizesMm: [6], clearanceMm: 0, x: 0.25 + 3 + 1, y: 60 })] });
    expect(kinds(near)).toEqual(['near-edge']);
    const deep = checkLayout([], bin({ unitsX: 4, unitsY: 3, heightUnits: 3 }), { features: [holesF({ sizesMm: [6], x: 80, y: 60, depthMm: 20 })] });
    expect(kinds(deep)).toEqual(['too-deep']);
    expect(deep[0]!.message).toMatch(/hole is 20 mm deep/);
    expect(checkLayout([], bin({ unitsX: 4, unitsY: 3, heightUnits: 3 }), { features: [holesF({ sizesMm: [6], x: 80, y: 60, depthMm: 14 })] })).toEqual([]);
  });

  it('the swept footprint counts at the bin edge: a leaning hole whose bottom leaves the bin', () => {
    // mouth 4 mm clear of the lower edge, bottom displaced 10 * tan 40 = 8.4 mm downwards
    const f = holesF({ sizesMm: [6], clearanceMm: 0, x: 80, y: 0.25 + 1.6 + 4 + 3 / Math.cos(deg(40)), tiltDeg: 40, depthMm: 10 });
    expect(kinds(checkLayout([], B, { features: [f] }))).toEqual(['outside-bin']);
    expect(checkLayout([], B, { features: [{ ...f, tiltDeg: 0 }] })).toEqual([]);
  });

  it('thin-wall between a feature and a tool pocket, on real plastic; none for a thick wall', () => {
    const tool = mkTool('t', BAR, { x: 80, y: 60, rotationDeg: 0, flipped: false });
    const top = bbox(toolFootprint(tool)[0]!.outer).maxY;
    const at = (gap: number): HoleArrayFeature => holesF({ shape: 'round', sizesMm: [6], clearanceMm: 0, x: 80, y: top + gap + 3 });
    const thin = checkLayout([tool], B, { features: [at(0.8)] });
    expect(kinds(thin)).toEqual(['thin-wall']);
    expect(thin[0]!.toolIds).toEqual(['t', 'H']);
    expect(checkLayout([tool], B, { features: [at(3)] })).toEqual([]);
  });

  it('spacing inside one array is never reported', () => {
    const f = holesF({ shape: 'round', sizesMm: [6, 6, 6, 6], clearanceMm: 0, gapMm: 0.4, rows: 3, rowGapMm: 0.4, x: 80, y: 60 });
    expect(checkLayout([], B, { features: [f] })).toEqual([]);
  });

  it('thin-wall between two features (positive and negative)', () => {
    const a = holesF({ id: 'A', sizesMm: [6], shape: 'round', clearanceMm: 0, x: 60, y: 60 });
    const b = (dx: number): HoleArrayFeature => holesF({ id: 'B', sizesMm: [6], shape: 'round', clearanceMm: 0, x: 60 + 6 + dx, y: 60 });
    const thin = checkLayout([], B, { features: [a, b(1)] });
    expect(kinds(thin)).toEqual(['thin-wall']);
    expect(thin[0]!.toolIds).toEqual(['A', 'B']);
    expect(checkLayout([], B, { features: [a, b(2)] })).toEqual([]);
  });

  it('overlap rules: hole / slot / tray vs pocket or feature; label vs anything deeper; fingers stay free', () => {
    const tool = mkTool('t', BAR, { x: 80, y: 60, rotationDeg: 0, flipped: false });
    const onPocket = checkLayout([tool], B, { features: [holesF({ sizesMm: [6], x: 80, y: 60 })] });
    expect(kinds(onPocket)).toEqual(['overlap']);
    expect(onPocket[0]!.toolIds).toEqual(['t', 'H']);
    // a hole on a finger cutout only: shared, no issue
    const withFinger: ToolItem = { ...tool, fingerCutouts: [{ id: 'f', shape: 'circle', x: 0, y: 20, diameterMm: 16, lengthMm: 16, rotationDeg: 0, depthMm: null }] };
    const fingerOnly = checkLayout([withFinger], B, { features: [holesF({ sizesMm: [6], clearanceMm: 0, x: 80, y: 60 + 25 })] });
    expect(kinds(fingerOnly)).not.toContain('overlap');
    expect(kinds(fingerOnly)).not.toContain('thin-wall');
    // tray vs hole feature
    const tray = recessF('tray', { x: 60, y: 60 });
    const hole = holesF({ sizesMm: [6], x: 60 + 30, y: 60 });
    expect(kinds(checkLayout([], B, { features: [tray, hole] }))).toEqual(['overlap']);
    // label inside a deeper tray -> overlap; label over an equally deep label -> fine, over a shallower one -> overlap
    const label = recessF('label', { x: 60, y: 60 });
    expect(kinds(checkLayout([], B, { features: [label, tray] }))).toEqual(['overlap']);
    const same = recessF('label', { id: 'L2', x: 70, y: 60 });
    expect(checkLayout([], B, { features: [label, same] })).toEqual([]);
    expect(kinds(checkLayout([], B, { features: [label, { ...same, depthMm: 0.4 }] }))).toEqual(['overlap']);
  });

  it('regions: in-region error for bin and empty regions alike, near-edge within the wall, nothing when clear', () => {
    const big = bin({ unitsX: 4, unitsY: 2 }); // 168 x 84
    const reg = (kind: 'bin' | 'empty'): GridRegion => ({ id: 'R', name: 'Screws', kind, cell: { i0: 2, j0: 0, nx: 2, ny: 2 } });
    const tool = (x: number): ToolItem => mkTool('t', SMALL, { x, y: 42, rotationDeg: 0, flipped: false });
    const fpMaxX = (t: ToolItem): number => bbox(toolFootprint(t)[0]!.outer).maxX;
    const t0 = tool(40);
    const right0 = fpMaxX(t0) - 40;
    const edge = 84 - usableInsetMm(big); // holder body edge at the region
    for (const kind of ['bin', 'empty'] as const) {
      const into = checkLayout([tool(84)], big, { regions: [reg(kind)] });
      expect(kinds(into)).toEqual(['in-region']);
      expect(into[0]!.severity).toBe('error');
      expect(into[0]!.message).toContain(kind === 'bin' ? 'regular bin "Screws"' : 'empty cells "Screws"');
    }
    const near = checkLayout([tool(edge - right0 - 0.8)], big, { regions: [reg('bin')] });
    expect(kinds(near)).toEqual(['near-edge']);
    expect(near[0]!.message).toContain('regular bin');
    expect(checkLayout([tool(edge - right0 - 3)], big, { regions: [reg('bin')] })).toEqual([]);
    // features too
    const fi = checkLayout([], big, { features: [holesF({ sizesMm: [6], x: 100, y: 42 })], regions: [reg('empty')] });
    expect(kinds(fi)).toEqual(['in-region']);
    expect(fi[0]!.toolIds).toEqual(['H']);
  });
});

// ---------------------------------------------------------------------------------------------
// fit / arrange
// ---------------------------------------------------------------------------------------------

describe('fitBinToTools / autoArrange with extras', () => {
  it('free and attached features count in the fitted extent', () => {
    const tool = mkTool('t', SMALL, { x: 30, y: 30, rotationDeg: 0, flipped: false });
    const b = bin({ unitsX: 1, unitsY: 1 });
    const base = fitBinToTools([tool], b);
    expect(fitBinToTools([tool], b, { features: [] })).toEqual(base);
    const free = holesF({ sizesMm: Array(8).fill(6.35), x: 30, y: 80 });
    const fit = fitBinToTools([tool], b, { features: [free] });
    expect(fit.unitsX * fit.unitsY).toBeGreaterThan(base.unitsX * base.unitsY);
    const attached = recessF('tray', { x: 0, y: 40, parentToolId: 't' });
    const fit2 = fitBinToTools([tool], b, { features: [attached] });
    expect(fit2.unitsY).toBeGreaterThan(base.unitsY);
  });

  it('packs tools into region-free cells; falls back to the plain arrangement when nothing fits', () => {
    const b = bin({ unitsX: 4, unitsY: 2 });
    const tools = [mkTool('a', BAR, null), mkTool('b', SMALL, null), mkTool('c', SMALL, null)];
    const regions: GridRegion[] = [{ id: 'R', name: 'Bin', kind: 'bin', cell: { i0: 0, j0: 0, nx: 2, ny: 2 } }];
    const placements = autoArrange(tools, b, { regions });
    const placed = tools.map((t) => ({ ...t, placement: placements[t.id]! }));
    for (const t of placed) expect(bbox(toolFootprint(t)[0]!.outer).minX).toBeGreaterThan(84);
    expect(checkLayout(placed, b, { regions })).toEqual([]);
    // deterministic
    expect(autoArrange(tools, b, { regions })).toEqual(placements);
    // only one free cell: the small tools go there, the bar is left out (no placement), nothing lands on a region
    const tight: GridRegion[] = [{ id: 'R', name: 'Bin', kind: 'bin', cell: { i0: 0, j0: 0, nx: 3, ny: 2 } }, { id: 'R2', name: 'E', kind: 'empty', cell: { i0: 3, j0: 1, nx: 1, ny: 1 } }];
    const part = autoArrange(tools, b, { regions: tight });
    expect(Object.keys(part).sort()).toEqual(['b', 'c']);
    const partPlaced = tools.filter((t) => part[t.id]).map((t) => ({ ...t, placement: part[t.id]! }));
    expect(checkLayout(partPlaced, b, { regions: tight })).toEqual([]);
    // no obstacles -> unchanged
    expect(autoArrange(tools, b, {})).toEqual(autoArrange(tools, b));
    expect(autoArrange(tools, b, { regions: [], features: [] })).toEqual(autoArrange(tools, b));
  });

  it('packs a tool together with its attached features and avoids free features without regions', () => {
    const b = bin({ unitsX: 3, unitsY: 2 });
    const tools = [mkTool('a', BAR, null), mkTool('b', BAR, null), mkTool('c', BAR, null)];
    const att = holesF({ id: 'F', parentToolId: 'a', x: 0, y: 14 });
    const p = autoArrange(tools, b, { features: [att] });
    const placed = tools.map((t) => ({ ...t, placement: p[t.id]! }));
    expect(checkLayout(placed, b, { features: [att] })).toEqual([]);
    const tray = recessF('tray', { x: 35, y: 25 });
    const b3 = bin({ unitsX: 3, unitsY: 3 });
    const p3 = autoArrange(tools, b3, { features: [tray] });
    expect(Object.keys(p3).sort()).toEqual(['a', 'b', 'c']);
    const placed3 = tools.map((t) => ({ ...t, placement: p3[t.id]! }));
    expect(checkLayout(placed3, b3, { features: [tray] })).toEqual([]);
  });

  it('avoids cells used by free features when there is room', () => {
    const b = bin({ unitsX: 4, unitsY: 2 });
    const tools = [mkTool('b', SMALL, null)];
    const regions: GridRegion[] = [{ id: 'R', name: 'Bin', kind: 'empty', cell: { i0: 0, j0: 0, nx: 1, ny: 2 } }];
    const feat = holesF({ sizesMm: [6, 6, 6], x: 42 + 21, y: 42 }); // sits on columns 1 (x 42..84)
    const p = autoArrange(tools, b, { regions, features: [feat] });
    const placed = [{ ...tools[0]!, placement: p.b! }];
    expect(checkLayout(placed, b, { regions, features: [feat] })).toEqual([]);
    expect(bbox(toolFootprint(placed[0]!)[0]!.outer).minX).toBeGreaterThan(84);
  });
});

// ---------------------------------------------------------------------------------------------
// performance
// ---------------------------------------------------------------------------------------------

describe('performance', () => {
  it('60-hole leaning array + six tools: checkLayout per drag tick stays interactive', () => {
    const b = bin({ unitsX: 5, unitsY: 4 });
    const tools: ToolItem[] = [];
    for (let k = 0; k < 6; k++) tools.push(mkTool('t' + k, BAR, { x: 45 + (k % 2) * 75, y: 25 + Math.floor(k / 2) * 22, rotationDeg: 0, flipped: false }));
    const base = holesF({ shape: 'round', sizesMm: Array(12).fill(6.35), rows: 5, gapMm: 2.5, rowGapMm: 3, tiltDeg: 20, depthMm: 10, x: 105, y: 135 });
    // first call builds the local geometry
    let t0 = performance.now();
    checkLayout(tools, b, { features: [base] });
    const cold = performance.now() - t0;
    const N = 30;
    t0 = performance.now();
    let issues = 0;
    for (let i = 0; i < N; i++) {
      const f = { ...base, x: 100 + i * 0.3 }; // new feature object every tick, like a drag
      issues += checkLayout(tools, b, { features: [f] }).length;
      collectCutouts(tools, [f]);
    }
    const warm = (performance.now() - t0) / N;
    console.log(`[perf] 60-hole leaning array + 6 tools: cold ${cold.toFixed(1)} ms, per drag tick ${warm.toFixed(1)} ms (issues ${issues / N})`);
    expect(featureCutouts(base, [])).toHaveLength(60);
    expect(warm).toBeLessThan(60);
    // worst case: the array dragged right against the tools (thin walls computed on every tick)
    t0 = performance.now();
    issues = 0;
    for (let i = 0; i < N; i++) issues += checkLayout(tools, b, { features: [{ ...base, x: 85 + i * 0.3, y: 104 }] }).length;
    const close = (performance.now() - t0) / N;
    console.log(`[perf] same, array touching the tools: per drag tick ${close.toFixed(1)} ms (issues ${(issues / N).toFixed(1)})`);
    expect(issues).toBeGreaterThan(0);
    expect(close).toBeLessThan(150);
  });
});

