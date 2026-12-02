/**
 * Regression tests for the drawer features (src/layout/features.ts, src/gridfinity, src/cad).
 * The "regression" block pins the lean geometry end to end; each later block covers one fixed
 * defect. The "Before the fix" notes record what older versions did.
 */
import { describe, expect, it } from 'vitest';
import { applyAffine, centroid, composeAffine, placementToAffine, rotationDeg, translation } from '@/core/geometry2d';
import { defaultBinSpec, defaultHoleArrayFeature, defaultOutlineParams, defaultRecessFeature } from '@/core/defaults';
import type { BinPiece, BinSpec, Feature, HoleArrayFeature, Placement, RecessFeature, ToolItem, Vec2 } from '@/core/types';
import { buildBinPlan } from '@/gridfinity';
import { autoArrange, checkLayout, collectCutouts } from "@/layout";
import { pieceToManifold } from '@/cad/mesh';
import { loadManifold } from '@/core/wasm/loadManifold';
import { barShape, centreOn } from '@/outline/testShapes';

const spec = (o: Partial<BinSpec> = {}): BinSpec => ({ ...defaultBinSpec(), ...o });
const BAR = centreOn(barShape(40, 10, 3), centroid(barShape(40, 10, 3).outline));
function tool(id: string, placement: Placement | null): ToolItem {
  return {
    id, name: id, photoId: 'p', blobId: 'b' + id, outline: BAR.outline, holes: BAR.holes, pxToLocal: [1, 0, 0, -1, 0, 0],
    outlineParams: defaultOutlineParams(), pocketDepthMm: 5, fingerCutouts: [], placement,
  };
}
const holes = (o: Partial<HoleArrayFeature>): HoleArrayFeature => ({ ...defaultHoleArrayFeature(), id: 'H', name: 'H', ...o });
const tray = (o: Partial<RecessFeature>): RecessFeature => ({ ...defaultRecessFeature('tray'), id: 'T', name: 'T', ...o });

const ringArea = (r: Vec2[]) => r.reduce((a, p, i) => a + p.x * r[(i + 1) % r.length]!.y - r[(i + 1) % r.length]!.x * p.y, 0) / 2;
function ringCentroid(r: Vec2[]): Vec2 {
  let cx = 0, cy = 0, a = 0;
  for (let i = 0; i < r.length; i++) {
    const p = r[i]!, q = r[(i + 1) % r.length]!;
    const c = p.x * q.y - q.x * p.y;
    a += c; cx += (p.x + q.x) * c; cy += (p.y + q.y) * c;
  }
  return { x: cx / (3 * a), y: cy / (3 * a) };
}
async function slice(piece: BinPiece, z: number): Promise<Vec2[][]> {
  const wasm = await loadManifold();
  const m = pieceToManifold(wasm, piece, { tolMm: 0.005 });
  try {
    const cs = m.slice(z);
    try { return cs.toPolygons().map((p) => p.map(([x, y]) => ({ x: x!, y: y! }))); } finally { cs.delete(); }
  } finally { m.delete(); }
}
const sectionArea = (rings: Vec2[][]) => rings.reduce((a, r) => a + ringArea(r), 0);
/** the (CW) hole ring closest to `near` */
function holeNear(rings: Vec2[][], near: Vec2) {
  const hs = rings.filter((r) => ringArea(r) < 0).map((r) => ({ r, c: ringCentroid(r), area: -ringArea(r) }));
  hs.sort((a, b) => Math.hypot(a.c.x - near.x, a.c.y - near.y) - Math.hypot(b.c.x - near.x, b.c.y - near.y));
  return hs[0]!;
}
const extentAlong = (r: Vec2[], u: Vec2) => {
  const d = r.map((p) => p.x * u.x + p.y * u.y);
  return Math.max(...d) - Math.min(...d);
};

describe('regression: lean end to end (mesh)', () => {
  const cases: { name: string; shape: 'hex' | 'round' | 'square'; tilt: number; frot: number; parent: Placement | null; lip: boolean; depth: number }[] = [
    { name: 'hex 30deg, free, rot 0', shape: 'hex', tilt: 30, frot: 0, parent: null, lip: false, depth: 10 },
    { name: 'round 25deg, rot 37, rotated parent', shape: 'round', tilt: 25, frot: 37, parent: { x: 70, y: 60, rotationDeg: 50, flipped: false }, lip: true, depth: 12 },
    { name: 'hex 40deg, rot -120, FLIPPED parent, lip', shape: 'hex', tilt: 40, frot: -120, parent: { x: 70, y: 60, rotationDeg: 50, flipped: true }, lip: true, depth: 12 },
    { name: 'square 20deg, flipped parent, depth clamped', shape: 'square', tilt: 20, frot: 15, parent: { x: 70, y: 60, rotationDeg: -30, flipped: true }, lip: false, depth: 60 },
  ];
  for (const k of cases) {
    it(k.name, async () => {
      const w = 6.35 + 0.35;
      const f = holes({ shape: k.shape, sizesMm: [6.35], clearanceMm: 0.35, rows: 1, depthMm: k.depth, tiltDeg: k.tilt, x: k.parent ? 6 : 63, y: k.parent ? 3 : 63, rotationDeg: k.frot, ...(k.parent ? { parentToolId: 'P' } : {}) });
      const tools = k.parent ? [tool('P', k.parent)] : [];
      const b = spec({ unitsX: 3, unitsY: 3, heightUnits: 5, stackingLip: k.lip });
      const cuts = collectCutouts(tools, [f]).filter((c) => c.kind === 'hole');
      const plan = buildBinPlan(b, cuts);
      const piece = plan.pieces[0]!;
      // independent expectation: feature local -> bin
      const own = composeAffine(translation(f.x, f.y), rotationDeg(f.rotationDeg));
      const M = k.parent ? composeAffine(placementToAffine(k.parent), own) : own;
      const o = applyAffine(M, { x: 0, y: 0 });
      const py = applyAffine(M, { x: 0, y: 1 });
      const px = applyAffine(M, { x: 1, y: 0 });
      const uy = { x: py.x - o.x, y: py.y - o.y };
      const ux = { x: px.x - o.x, y: px.y - o.y };
      const H = plan.heightMm;
      const t = (k.tilt * Math.PI) / 180;
      const z1 = H - 0.5, z2 = H - Math.min(k.depth, H - 4.75 - 1.2) + 0.5;
      const a = holeNear(await slice(piece, z1), o);
      const c = holeNear(await slice(piece, z2), o);
      // centre at the top face is the feature centre
      expect(Math.hypot(a.c.x - (o.x - 0.5 * Math.tan(t) * uy.x), a.c.y - (o.y - 0.5 * Math.tan(t) * uy.y))).toBeLessThan(0.02);
      // going DOWN, the hole moves towards local -y by tan(t) per mm, i.e. it leans towards +y as it rises
      const dz = z1 - z2;
      const d = { x: (c.c.x - a.c.x) / dz, y: (c.c.y - a.c.y) / dz };
      expect(d.x).toBeCloseTo(-Math.tan(t) * uy.x, 3);
      expect(d.y).toBeCloseTo(-Math.tan(t) * uy.y, 3);
      // true section: perpendicular to the lean = w, along the lean = (w or corner size) * cos t
      expect(extentAlong(a.r, ux)).toBeCloseTo(w, 1);
      const along = k.shape === 'hex' ? (2 * w) / Math.sqrt(3) : w;
      expect(extentAlong(a.r, uy) * Math.cos(t)).toBeCloseTo(along, 1);
    });
  }
});

describe('leaning cuts stop at the top face and do not notch the stacking lip', () => {
  for (const tilt of [45, 60]) {
    it(`a ${tilt} deg hole that checkLayout passes as clean does not cut into the lip (single piece, +y edge)`, async () => {
      const b = spec({ unitsX: 2, unitsY: 1, heightUnits: 4, stackingLip: true, wallMm: 1.6 });
      const w = 6.3;
      // mouth's +y edge 0.1 mm inside the near-edge limit: body edge 41.75, lip 2.6, wall 1.6
      const yTop = 42 - 0.25 - 2.6 - 1.6 - 0.1;
      const t = (tilt * Math.PI) / 180;
      const f = holes({ shape: 'round', sizesMm: [6], clearanceMm: 0.3, rows: 1, depthMm: 8, tiltDeg: tilt, x: 42, y: yTop - w / 2 / Math.cos(t) });
      // a stored tilt above 45 deg is reported as 'steep-lean' and cut at 45 deg by the layout module
      expect(checkLayout([], b, { features: [f] }).filter((i) => i.kind !== 'steep-lean')).toEqual([]);
      const withHole = buildBinPlan(b, collectCutouts([], [f]));
      const plain = buildBinPlan(b, collectCutouts([], [{ ...f, tiltDeg: 0 } as Feature]));
      const z = withHole.heightMm + 2.5; // top of the lip's vertical section
      const lipA = sectionArea(await slice(withHole.pieces[0]!, z));
      const lipB = sectionArea(await slice(plain.pieces[0]!, z));
      console.log(`tilt ${tilt}: lip section at H+2.5 loses ${(lipB - lipA).toFixed(2)} mm^2`);
      // Before the fix: the sheared cut continued 4.9 mm above H, moving 4.9 * tan(t) towards +y, and removes part of the lip
      expect(lipA).toBeCloseTo(lipB, 2);
    });
  }
});

describe("coverage 'used-cells' allows for the stacking lip (and the 0.25 mm body clearance)", () => {
  // Fixed by growing the used cells by wall + 0.25 mm clearance + 2.6 mm lip depth (4.45 mm here):
  // a cut that close to a grid line now prints the neighbouring cell too, so the original premise
  // (only the 1x1 piece printed) no longer holds. Case 1: the neighbour is printed and the 2x1 lip
  // is intact. Case 2: just beyond the margin only the 1x1 is printed, with its lip and full wall.
  const b = spec({ unitsX: 2, unitsY: 1, heightUnits: 4, stackingLip: true, wallMm: 1.6, coverage: 'used-cells' });
  const margin = 0.25 + 1.6 + 2.6;
  it('a tray 1.7 mm from the next cell: the 2x1 piece is printed and its lip is intact', async () => {
    const f = tray({ widthMm: 20, heightMm: 20, cornerRadiusMm: 2, depthMm: 6, x: 42 - 1.7 - 10, y: 21 });
    expect(checkLayout([], b, { features: [f] })).toEqual([]);
    const plan = buildBinPlan(b, collectCutouts([], [f]));
    expect(plan.pieces.length).toBe(1);
    expect(plan.pieces[0]!.cell).toEqual({ i0: 0, j0: 0, nx: 2, ny: 1 });
    const plain = buildBinPlan({ ...b, coverage: 'full' }, []);
    const z = plan.heightMm + 1.5;
    expect(sectionArea(await slice(plan.pieces[0]!, z))).toBeCloseTo(sectionArea(await slice(plain.pieces[0]!, z)), 1);
  });
  it('a tray just beyond the margin: only the 1x1 is printed, lip and full wall intact', async () => {
    const f = tray({ widthMm: 20, heightMm: 20, cornerRadiusMm: 2, depthMm: 6, x: 42 - margin - 0.05 - 10, y: 21 });
    const plan = buildBinPlan(b, collectCutouts([], [f]));
    expect(plan.pieces.length).toBe(1);
    expect(plan.pieces[0]!.cell).toEqual({ i0: 0, j0: 0, nx: 1, ny: 1 });
    const plain = buildBinPlan({ ...b, unitsX: 1, coverage: 'full' }, []);
    const z = plan.heightMm + 1.5;
    expect(sectionArea(await slice(plan.pieces[0]!, z))).toBeCloseTo(sectionArea(await slice(plain.pieces[0]!, z)), 1);
    // full wall at the +x face just below the top face: material from the tray edge to the face >= wall + lip
    const rings = await slice(plan.pieces[0]!, plan.heightMm - 0.5);
    const xs: number[] = [];
    for (const r of rings)
      for (let i = 0; i < r.length; i++) {
        const p = r[i]!, q = r[(i + 1) % r.length]!;
        if (p.y > 21 !== q.y > 21) xs.push(p.x + ((21 - p.y) * (q.x - p.x)) / (q.y - p.y));
      }
    xs.sort((u, v) => u - v);
    expect(xs.at(-1)! - xs.at(-2)!).toBeGreaterThanOrEqual(1.6 + 2.6 - 1e-3);
  });
});

describe('lean > 45 deg (an overhang flatter than 45 deg) is reported', () => {
  it('tiltDeg 60 gets an issue or a warning', () => {
    const b = spec({ unitsX: 2, unitsY: 2, heightUnits: 5 });
    const f = holes({ shape: 'round', sizesMm: [6], rows: 1, depthMm: 10, tiltDeg: 60, x: 42, y: 50 });
    const issues = checkLayout([], b, { features: [f] });
    const plan = buildBinPlan(b, collectCutouts([], [f]));
    // the -y wall of the hole overhangs at 90 - 60 = 30 deg from horizontal (ceiling of a tunnel)
    expect(issues.length + plan.warnings.length).toBeGreaterThan(0);
  });
});

describe('autoArrange keeps clear of features (attached ones, and free ones without regions)', () => {
  const LONG = centreOn(barShape(80, 12, 3), centroid(barShape(80, 12, 3).outline));
  const t3 = (): ToolItem[] =>
    ['A', 'B', 'C'].map((id) => ({ ...tool(id, { x: 50, y: 50, rotationDeg: 0, flipped: false }), outline: LONG.outline, holes: LONG.holes, pocketDepthMm: 8 }));
  const b = spec({ unitsX: 3, unitsY: 2, heightUnits: 3 });
  it('a hole row attached to tool A is not packed on top of tool B', () => {
    const tools = t3();
    const att: Feature = { ...defaultHoleArrayFeature(), id: 'F', name: 'bits', parentToolId: 'A', x: 0, y: 14, rotationDeg: 0 };
    const pl = autoArrange(tools, b, { features: [att] });
    const placed = tools.map((t) => ({ ...t, placement: pl[t.id]! }));
    // Before the fix: '"B" and "bits" overlap (306.4 mm²)' although 3 bars + a bit row fit a 3 x 2 bin
    expect(checkLayout(placed, b, { features: [att] }).filter((i) => i.kind === 'overlap')).toEqual([]);
  });
  it('a free tray is not covered by the packed tools', () => {
    const tools = t3();
    const tr: Feature = { ...defaultRecessFeature('tray'), id: 'L', name: 'tray', x: 35, y: 25 };
    const pl = autoArrange(tools, spec({ unitsX: 3, unitsY: 3, heightUnits: 3 }), { features: [tr] });
    const placed = tools.map((t) => ({ ...t, placement: pl[t.id]! }));
    // tray in the lower-left corner; the upper 70 mm of the 3 x 3 bin are free. Before the fix: tools packed onto the tray
    expect(checkLayout(placed, spec({ unitsX: 3, unitsY: 3, heightUnits: 3 }), { features: [tr] }).filter((i) => i.kind === 'overlap')).toEqual([]);
  });
});

describe('no false positive: a label in front of a leaning bit row is not reported as overlapping', () => {
  it('2 mm of solid surface between the label and the bit mouths: no overlap in 3D', () => {
    const bits = { ...defaultHoleArrayFeature(), id: 'bits', name: 'bits', sizesMm: Array(8).fill(6.35), clearanceMm: 0.35, rows: 2, rowGapMm: 3, depthMm: 10, tiltDeg: 25, x: 63, y: 60 } as HoleArrayFeature;
    const cuts = collectCutouts([], [bits]);
    let y0 = Infinity;
    for (const c of cuts) if (c.profile.kind === 'polygon') for (const q of c.profile.poly.outer) y0 = Math.min(y0, q.y);
    const lab: Feature = { ...defaultRecessFeature('label'), id: 'lab', name: 'Label', x: 63, y: y0 - 2 - 6.5, widthMm: 60, heightMm: 13, depthMm: 0.6 };
    // in 3D the holes at the label's floor (0.6 mm down) are displaced only 0.6 * tan 25 = 0.28 mm:
    // 1.72 mm of plastic remain; below the label floor the holes run under solid plastic.
    // Before the fix: '"bits" and "Label" overlap (65.2 mm²)' because the full-depth swept shadow was used.
    expect(checkLayout([], spec({ unitsX: 3, unitsY: 3, heightUnits: 4, wallMm: 1.6 }), { features: [bits, lab] }).filter((i) => i.kind === 'overlap')).toEqual([]);
  });
});
