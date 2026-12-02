import { describe, expect, it } from 'vitest';
import { defaultBinSpec } from '@/core/defaults';
import { polyArea, profileToPoly } from '@/core/geometry2d';
import { defaultStandardBinParams } from '@/core/defaults';
import type { BinPiece, BinSpec, MeshData, PlacedCutout, PlanOp, Profile2D, Ring, Vec2 } from '@/core/types';
import { loadManifold } from '@/core/wasm/loadManifold';
import { buildBinPlan } from '@/gridfinity';
import { measurePiece, meshPiece, pieceToManifold } from './mesh';
import { BIN_CASES, binRegion, SHEAR_CASES } from './step/test/drawerCases';

const TOL = 0.002; // fine discretisation for volume comparisons

function spec(over: Partial<BinSpec> = {}): BinSpec {
  return { ...defaultBinSpec(), heightUnits: 3, ...over };
}

/** Area of a rounded rectangle W x D with corner radius r. */
const rrArea = (w: number, d: number, r: number) => w * d - (4 - Math.PI) * r * r;
/** Volume of a 45-degree loft (sections vary linearly): Simpson's rule, exact for quadratics. */
function loftVol(w0: number, d0: number, r0: number, w1: number, d1: number, r1: number, h: number): number {
  return (h / 6) * (rrArea(w0, d0, r0) + 4 * rrArea((w0 + w1) / 2, (d0 + d1) / 2, (r0 + r1) / 2) + rrArea(w1, d1, r1));
}
/** Independent analytic volume of one Gridfinity foot (base profile from the spec). */
const FOOT_VOL =
  loftVol(35.6, 35.6, 0.8, 37.2, 37.2, 1.6, 0.8) + rrArea(37.2, 37.2, 1.6) * 1.8 + loftVol(37.2, 37.2, 1.6, 41.5, 41.5, 3.75, 2.15);

function plainBinVolume(nx: number, ny: number, H: number): number {
  return nx * ny * FOOT_VOL + rrArea(nx * 42 - 0.5, ny * 42 - 0.5, 3.75) * (H - 4.75);
}

/** Closed, consistently oriented 2-manifold check + signed volume from the triangles. */
function checkManifold(mesh: MeshData): { volume: number; min: number[]; max: number[] } {
  const { positions: p, indices: idx } = mesh;
  expect(idx.length % 3).toBe(0);
  expect(idx.length).toBeGreaterThan(0);
  const nv = p.length / 3;
  const directed = new Map<number, number>();
  const key = (a: number, b: number) => a * nv + b;
  for (let t = 0; t < idx.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = idx[t + k]!;
      const b = idx[t + ((k + 1) % 3)]!;
      expect(a).not.toBe(b);
      const kk = key(a, b);
      directed.set(kk, (directed.get(kk) ?? 0) + 1);
    }
  }
  let bad = 0;
  for (const [kk, n] of directed) {
    const a = Math.floor(kk / nv);
    const b = kk % nv;
    if (n !== 1 || directed.get(key(b, a)) !== 1) bad++;
  }
  expect(bad).toBe(0);
  // positions must not be duplicated under different indices (would hide open seams)
  const seen = new Set<string>();
  for (let v = 0; v < nv; v++) seen.add(`${p[v * 3]},${p[v * 3 + 1]},${p[v * 3 + 2]}`);
  expect(seen.size).toBe(nv);
  let vol = 0;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let v = 0; v < nv; v++) {
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k]!, p[v * 3 + k]!);
      max[k] = Math.max(max[k]!, p[v * 3 + k]!);
    }
  }
  let slivers = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t]! * 3;
    const b = idx[t + 1]! * 3;
    const c = idx[t + 2]! * 3;
    const ux = p[b]! - p[a]!, uy = p[b + 1]! - p[a + 1]!, uz = p[b + 2]! - p[a + 2]!;
    const wx = p[c]! - p[a]!, wy = p[c + 1]! - p[a + 1]!, wz = p[c + 2]! - p[a + 2]!;
    if (Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx) < 1e-9) slivers++;
    vol +=
      (p[a]! * (p[b + 1]! * p[c + 2]! - p[b + 2]! * p[c + 1]!) -
        p[a + 1]! * (p[b]! * p[c + 2]! - p[b + 2]! * p[c]!) +
        p[a + 2]! * (p[b]! * p[c + 1]! - p[b + 1]! * p[c]!)) /
      6;
  }
  expect(slivers).toBe(0); // no zero-area triangles
  expect(vol).toBeGreaterThan(0); // outward orientation
  return { volume: vol, min, max };
}

const circlePocket = (cx: number, cy: number, r: number, depthMm: number): PlacedCutout => ({
  toolId: 't',
  kind: 'pocket',
  profile: { kind: 'circle', cx, cy, r },
  depthMm,
});

const discArea = (profile: Profile2D, tol = TOL) => polyArea(profileToPoly(profile, tol));

describe('meshPiece (manifold)', () => {
  it('plain 1x1: closed manifold, Gridfinity outer size, analytic volume', async () => {
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1 }), []);
    const mesh = await meshPiece(plan.pieces[0]!, { tolMm: TOL });
    const m = checkManifold(mesh);
    const expectVec = (got: number[], want: number[]) => got.forEach((g, k) => expect(g).toBeCloseTo(want[k]!, 4));
    expectVec(m.min, [0.25, 0.25, 0]);
    expectVec(m.max, [41.75, 41.75, 21]);
    const analytic = plainBinVolume(1, 1, 21);
    expect(Math.abs(m.volume - analytic) / analytic).toBeLessThan(2e-4);
    const meas = await measurePiece(plan.pieces[0]!, { tolMm: TOL });
    expect(Math.abs(meas.volume - analytic) / analytic).toBeLessThan(2e-4);
    expect(meas.genus).toBe(0);
    expect(meas.bbox.max[2]).toBeCloseTo(21, 6);
  });

  it('plain 3x2 matches the analytic volume and outer size', async () => {
    const plan = buildBinPlan(spec({ unitsX: 3, unitsY: 2 }), []);
    const mesh = await meshPiece(plan.pieces[0]!, { tolMm: TOL });
    const m = checkManifold(mesh);
    expect(m.max[0]! - m.min[0]!).toBeCloseTo(125.5, 4);
    expect(m.max[1]! - m.min[1]!).toBeCloseTo(83.5, 4);
    const analytic = plainBinVolume(3, 2, 21);
    expect(Math.abs(m.volume - analytic) / analytic).toBeLessThan(2e-4);
  });

  it('a pocket removes area x depth', async () => {
    const base = await measurePiece(buildBinPlan(spec({ unitsX: 1, unitsY: 1 }), []).pieces[0]!, { tolMm: TOL });
    const pocket = circlePocket(21, 21, 12, 8);
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1 }), [pocket]);
    const mesh = await meshPiece(plan.pieces[0]!, { tolMm: TOL });
    const m = checkManifold(mesh);
    const removed = discArea(pocket.profile) * 8;
    expect(base.volume - m.volume).toBeCloseTo(removed, 1);
  });

  it('stacking lip: analytic volume, lip top at H + 3.9', async () => {
    const plan = buildBinPlan(spec({ unitsX: 2, unitsY: 1, stackingLip: true }), []);
    const mesh = await meshPiece(plan.pieces[0]!, { tolMm: TOL });
    const m = checkManifold(mesh);
    expect(m.max[2]).toBeCloseTo(24.9, 4);
    const W = 83.5;
    const D = 41.5;
    const ring = (d: number) => rrArea(W, D, 3.75) - rrArea(W - 2 * d, D - 2 * d, 3.75 - d);
    const ringLoft = (d0: number, d1: number, h: number) => (h / 6) * (ring(d0) + 4 * ring((d0 + d1) / 2) + ring(d1));
    const lip = ringLoft(2.6, 1.9, 0.7) + ring(1.9) * 1.8 + ringLoft(1.9, 0.5, 1.4);
    const analytic = plainBinVolume(2, 1, 21) + lip;
    expect(Math.abs(m.volume - analytic) / analytic).toBeLessThan(2e-4);
  });

  it('magnet and screw holes', async () => {
    const base = await measurePiece(buildBinPlan(spec({ unitsX: 2, unitsY: 1 }), []).pieces[0]!, { tolMm: TOL });
    const mag = buildBinPlan(spec({ unitsX: 2, unitsY: 1, magnetHoles: true }), []).pieces[0]!;
    const both = buildBinPlan(spec({ unitsX: 2, unitsY: 1, magnetHoles: true, screwHoles: true }), []).pieces[0]!;
    const mm = checkManifold(await meshPiece(mag, { tolMm: TOL }));
    const mb = checkManifold(await meshPiece(both, { tolMm: TOL }));
    const aMag = discArea({ kind: 'circle', cx: 0, cy: 0, r: 3.25 });
    const aScrew = discArea({ kind: 'circle', cx: 0, cy: 0, r: 1.5 });
    expect(base.volume - mm.volume).toBeCloseTo(8 * aMag * 2.4, 1);
    expect(mm.volume - mb.volume).toBeCloseTo(8 * aScrew * (6 - 2.4), 1);
  });

  it('pockets crossing a seam: each piece gets its part', async () => {
    const b = spec({ unitsX: 7, unitsY: 2 });
    const rect: PlacedCutout = {
      toolId: 'r',
      kind: 'pocket',
      profile: { kind: 'roundedRect', cx: 168, cy: 42, w: 40, h: 20, r: 0, rotationDeg: 0 },
      depthMm: 6,
    };
    const plain = buildBinPlan(b, []);
    const cut = buildBinPlan(b, [rect]);
    const expected = [(167.75 - 148) * 20 * 6, (188 - 168.25) * 20 * 6];
    for (let k = 0; k < 2; k++) {
      const v0 = (await measurePiece(plain.pieces[k]!, { tolMm: 0.01 })).volume;
      const m = checkManifold(await meshPiece(cut.pieces[k]!, { tolMm: 0.01 }));
      expect(v0 - m.volume).toBeCloseTo(expected[k]!, 1);
    }
  });

  it('polygon pocket with an island (and reversed input windings)', async () => {
    const sq = (cx: number, cy: number, s: number): Ring => [
      { x: cx - s, y: cy - s },
      { x: cx + s, y: cy - s },
      { x: cx + s, y: cy + s },
      { x: cx - s, y: cy + s },
    ];
    const outer = sq(42, 21, 15).reverse(); // wrong winding on purpose (CW)
    const hole = sq(42, 21, 5); // wrong winding on purpose (CCW)
    const pocket: PlacedCutout = { toolId: 'p', kind: 'pocket', profile: { kind: 'polygon', smooth: false, poly: { outer, holes: [hole] } }, depthMm: 7 };
    const b = spec({ unitsX: 2, unitsY: 1 });
    const v0 = (await measurePiece(buildBinPlan(b, []).pieces[0]!)).volume;
    const piece = buildBinPlan(b, [pocket]).pieces[0]!;
    const m = checkManifold(await meshPiece(piece));
    expect(v0 - m.volume).toBeCloseTo((900 - 100) * 7, 2);
    expect((await measurePiece(piece)).genus).toBe(0);
  });

  it('near-degenerate traced outlines are ignored, not fatal', async () => {
    const sliver: Ring = [
      { x: 5, y: 5 },
      { x: 30, y: 30 },
      { x: 30 + 1e-12, y: 30 },
      { x: 5 + 1e-12, y: 5 },
    ];
    const twoPt: Ring = [{ x: 3, y: 3 }, { x: 9, y: 9 }];
    const b = spec({ unitsX: 1, unitsY: 1 });
    const good = circlePocket(21, 21, 6, 5);
    const ref = await measurePiece(buildBinPlan(b, [good]).pieces[0]!);
    // bypass the planner's validation to exercise the mesher directly
    const piece = buildBinPlan(b, [good]).pieces[0]!;
    for (const outer of [sliver, twoPt]) {
      piece.ops.push({ type: 'prism', mode: 'cut', profile: { kind: 'polygon', smooth: true, poly: { outer, holes: [] } }, z0: 10, z1: 22 });
    }
    piece.ops.push({ type: 'prism', mode: 'cut', profile: { kind: 'circle', cx: 30, cy: 30, r: 0 }, z0: 10, z1: 22 });
    const m = checkManifold(await meshPiece(piece));
    expect(m.volume).toBeCloseTo(ref.volume, 2);
  });

  it('timing', async () => {
    const wiggle = (cx: number, cy: number, r: number, n: number): Ring =>
      Array.from({ length: n }, (_, k) => {
        const a = (2 * Math.PI * k) / n;
        const rr = r * (1 + 0.15 * Math.sin(7 * a) + 0.05 * Math.sin(31 * a));
        return { x: cx + rr * Math.cos(a), y: cy + rr * Math.sin(a) };
      });
    const pockets: PlacedCutout[] = [
      [25, 25],
      [63, 25],
      [101, 25],
      [25, 60],
      [63, 60],
      [101, 60],
    ].map(([x, y], k) => ({
      toolId: `w${k}`,
      kind: 'pocket',
      profile: { kind: 'polygon', smooth: true, poly: { outer: wiggle(x!, y!, 14, 1000), holes: [] } },
      depthMm: 12,
    }));
    const cases: [string, BinSpec, PlacedCutout[]][] = [
      ['1x1', spec({ unitsX: 1, unitsY: 1, heightUnits: 'auto' }), [circlePocket(21, 21, 12, 8)]],
      ['3x2 + 6 x 1000-pt pockets', spec({ unitsX: 3, unitsY: 2, heightUnits: 'auto', magnetHoles: true, stackingLip: true }), pockets],
      ['5x5', spec({ unitsX: 5, unitsY: 5, magnetHoles: true, screwHoles: true, stackingLip: true }), []],
    ];
    await meshPiece(buildBinPlan(spec({ unitsX: 1, unitsY: 1 }), []).pieces[0]!); // warm-up (WASM load)
    const report: string[] = [];
    for (const [label, b, c] of cases) {
      const plan = buildBinPlan(b, c);
      for (const [tol, polygonTolMm] of [[0.02, 0], [0.1, 0.05]] as const) {
        const t0 = performance.now();
        const mesh = await meshPiece(plan.pieces[0]!, { tolMm: tol, polygonTolMm });
        const ms = performance.now() - t0;
        report.push(`${label} tol ${tol} polyTol ${polygonTolMm}: ${ms.toFixed(1)} ms, ${mesh.indices.length / 3} tris`);
        checkManifold(mesh);
        expect(ms).toBeLessThan(5000);
      }
    }
    console.log(`[mesh timing]\n  ${report.join('\n  ')}`);
  });
});

// ------------------------------------------------------------------------------------------
// sheared prisms, leaning cuts, regular bins
// ------------------------------------------------------------------------------------------

/** Horizontal section of a piece at height z: rings ([x, y] pairs), outer CCW, holes CW. */
async function sliceAt(piece: BinPiece, z: number, tolMm = TOL): Promise<Vec2[][]> {
  const wasm = await loadManifold();
  const m = pieceToManifold(wasm, piece, { tolMm });
  try {
    const cs = m.slice(z);
    try {
      return cs.toPolygons().map((poly) => poly.map(([x, y]) => ({ x: x!, y: y! })));
    } finally {
      cs.delete();
    }
  } finally {
    m.delete();
  }
}
const ringArea = (r: Vec2[]) => r.reduce((a, p, i) => a + p.x * r[(i + 1) % r.length]!.y - r[(i + 1) % r.length]!.x * p.y, 0) / 2;
function ringCentroid(r: Vec2[]): Vec2 {
  let cx = 0, cy = 0, a = 0;
  for (let i = 0; i < r.length; i++) {
    const p = r[i]!, q = r[(i + 1) % r.length]!;
    const c = p.x * q.y - q.x * p.y;
    a += c;
    cx += (p.x + q.x) * c;
    cy += (p.y + q.y) * c;
  }
  return { x: cx / (3 * a), y: cy / (3 * a) };
}
/** the hole ring (CW) of a section closest to `near` */
function holeNear(rings: Vec2[][], near: Vec2): { c: Vec2; area: number } {
  const holes = rings.filter((r) => ringArea(r) < 0).map((r) => ({ c: ringCentroid(r), area: -ringArea(r) }));
  holes.sort((a, b) => Math.hypot(a.c.x - near.x, a.c.y - near.y) - Math.hypot(b.c.x - near.x, b.c.y - near.y));
  return holes[0]!;
}
/** material intervals of a section along the horizontal line y = Y */
function materialAlongX(rings: Vec2[][], Y: number): [number, number][] {
  const xs: number[] = [];
  for (const r of rings)
    for (let i = 0; i < r.length; i++) {
      const a = r[i]!, b = r[(i + 1) % r.length]!;
      if (a.y > Y !== b.y > Y) xs.push(a.x + ((Y - a.y) * (b.x - a.x)) / (b.y - a.y));
    }
  xs.sort((a, b) => a - b);
  const out: [number, number][] = [];
  for (let k = 0; k + 1 < xs.length; k += 2) out.push([xs[k]!, xs[k + 1]!]);
  return out;
}
const swapXY = (rings: Vec2[][]) => rings.map((r) => r.map((p) => ({ x: p.y, y: p.x })));

/** Worst (flattest) downward-facing triangle above zMin: returns the min angle from horizontal, degrees. */
function flattestOverhangDeg(mesh: MeshData, zMin: number): number {
  const p = mesh.positions;
  const idx = mesh.indices;
  let worst = 90;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t]! * 3, b = idx[t + 1]! * 3, c = idx[t + 2]! * 3;
    if (Math.min(p[a + 2]!, p[b + 2]!, p[c + 2]!) < zMin) continue;
    const ux = p[b]! - p[a]!, uy = p[b + 1]! - p[a + 1]!, uz = p[b + 2]! - p[a + 2]!;
    const wx = p[c]! - p[a]!, wy = p[c + 1]! - p[a + 1]!, wz = p[c + 2]! - p[a + 2]!;
    const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-9 || nz / len > -1e-6) continue; // not facing down
    // angle of the surface from horizontal = angle between its normal and -z
    const deg = (Math.acos(Math.min(1, -nz / len)) * 180) / Math.PI;
    if (deg < worst) worst = deg;
  }
  return worst;
}

function bareBody(nx: number, ny: number, H: number): PlanOp[] {
  return buildBinPlan(spec({ unitsX: nx, unitsY: ny, heightUnits: H / 7 }), []).pieces[0]!.ops;
}
describe('sheared prisms (mesh)', () => {
  for (const sc of SHEAR_CASES) {
    it(`${sc.name}: closed manifold, volume = area x height`, async () => {
      const H = 21;
      const shear = { x: 7, y: -4 };
      const cut: PlanOp = { type: 'prism', mode: 'cut', profile: sc.profile, z0: 9, z1: H + 1, shearMm: shear };
      const base: BinPiece = { ...buildBinPlan(spec({ unitsX: 2, unitsY: 1 }), []).pieces[0]!, ops: bareBody(2, 1, H) };
      const v0 = (await measurePiece(base, { tolMm: TOL })).volume;
      const piece: BinPiece = { ...base, ops: [...base.ops, cut] };
      const m = checkManifold(await meshPiece(piece, { tolMm: TOL }));
      // the mesh's own discretisation of the profile (analytic areas are checked in the STEP tests)
      const area = discArea(sc.profile);
      // removed = area x (H - 9): the part above H lies outside the body
      expect(Math.abs(v0 - m.volume - area * (H - 9)) / (area * (H - 9))).toBeLessThan(5e-4);
      // a lone sheared add: exactly area x height, genus as the profile
      const lone: BinPiece = { ...base, ops: [{ ...cut, mode: 'add' }] };
      const ml = await measurePiece(lone, { tolMm: TOL });
      expect(Math.abs(ml.volume - area * (H + 1 - 9)) / (area * (H + 1 - 9))).toBeLessThan(5e-4);
      expect(ml.genus).toBe(sc.profile.kind === 'polygon' && sc.profile.poly.holes.length ? 1 : 0);
      // the top cap is translated by the shear
      const box0 = profileToPoly(sc.profile, TOL).outer;
      const maxX = Math.max(...box0.map((q) => q.x));
      expect(ml.bbox.max[0]).toBeCloseTo(maxX + shear.x, 3);
    });
  }
});

describe("coverage 'used-cells' keeps the lip around a cut (mesh)", () => {
  it('a tray 1.7 mm from the next cell: that cell is printed and the lip section is intact', async () => {
    const b = spec({ unitsX: 2, unitsY: 1, heightUnits: 4, stackingLip: true, wallMm: 1.6, coverage: 'used-cells' });
    const tray: PlacedCutout = { toolId: 'T', kind: 'tray', profile: { kind: 'roundedRect', cx: 42 - 1.7 - 10, cy: 21, w: 20, h: 20, r: 2, rotationDeg: 0 }, depthMm: 6 };
    const plan = buildBinPlan(b, [tray]);
    expect(plan.pieces.map((p) => p.cell)).toEqual([{ i0: 0, j0: 0, nx: 2, ny: 1 }]);
    const plain = buildBinPlan({ ...b, coverage: 'full' }, []);
    const area = (rings: Vec2[][]) => rings.reduce((a, r) => a + ringArea(r), 0);
    const z = plan.heightMm + 1.5;
    expect(area(await sliceAt(plan.pieces[0]!, z))).toBeCloseTo(area(await sliceAt(plain.pieces[0]!, z)), 3);
  });
});

describe('leaning cuts (mesh probes)', () => {
  const hole = (cx: number, cy: number, depthMm: number, off: Vec2, kind: PlacedCutout['kind'] = 'hole'): PlacedCutout => ({
    toolId: 'h',
    kind,
    profile: { kind: 'circle', cx, cy, r: 3 },
    depthMm,
    bottomOffsetMm: off,
  });
  const cases: [string, Partial<BinSpec>, number][] = [
    ['plain', {}, 10],
    ['with a stacking lip', { stackingLip: true }, 10],
    ['with a clamped depth', { floorMm: 1.2 }, 30],
  ];
  for (const [name, over, depthIn] of cases) {
    it(`section at the top face = profile, at the bottom = profile + offset (${name})`, async () => {
      const b = spec({ unitsX: 1, unitsY: 1, heightUnits: 3, ...over });
      const off = { x: 6, y: 3 };
      const plan = buildBinPlan(b, [hole(17, 18, depthIn, off)]);
      const H = plan.heightMm;
      const depth = Math.min(depthIn, H - 4.75 - 1.2);
      const scaled = { x: (off.x * depth) / depthIn, y: (off.y * depth) / depthIn };
      const piece = plan.pieces[0]!;
      checkManifold(await meshPiece(piece, { tolMm: TOL }));
      for (const z of [H - 0.01, H - depth / 2, H - depth + 0.01]) {
        const f = (H - z) / depth;
        const want = { x: 17 + scaled.x * f, y: 18 + scaled.y * f };
        const h = holeNear(await sliceAt(piece, z), want);
        expect(h.c.x).toBeCloseTo(want.x, 2);
        expect(h.c.y).toBeCloseTo(want.y, 2);
        expect(h.area).toBeCloseTo(Math.PI * 9, 1);
      }
      // nothing below the bottom of the cut
      const below = await sliceAt(piece, H - depth - 0.05);
      expect(below.filter((r) => ringArea(r) < 0)).toHaveLength(0);
    });
  }
});

describe('regular bins (mesh)', () => {
  it('the overhang probe catches a flat ledge (negative control)', async () => {
    // a lip over a cavity wider than the lip opening that stops at the top face: flat ledge
    const piece = buildBinPlan(spec({ unitsX: 1, unitsY: 1, stackingLip: true }), []).pieces[0]!;
    piece.ops.push({ type: 'prism', mode: 'cut', profile: { kind: 'roundedRect', cx: 21, cy: 21, w: 39, h: 39, r: 2, rotationDeg: 0 }, z0: 10, z1: 21 });
    expect(flattestOverhangDeg(await meshPiece(piece, { tolMm: 0.01 }), 6.5)).toBeLessThan(1);
  });
  it('1x1, one compartment: analytic volume', async () => {
    const H = 42;
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1, heightUnits: 6 }), [], [binRegion(1, 1, {})]);
    const m = checkManifold(await meshPiece(plan.pieces[0]!, { tolMm: TOL }));
    const analytic = plainBinVolume(1, 1, H) - rrArea(41.5 - 2.4, 41.5 - 2.4, 3.75 - 1.2) * (H - 7);
    expect(Math.abs(m.volume - analytic) / analytic).toBeLessThan(2e-4);
    expect((await measurePiece(plan.pieces[0]!)).genus).toBe(0);
  });
  for (const [name, nx, ny, p, over] of BIN_CASES) {
    it(`${name}: closed manifold, walls / dividers as specified, no flat overhang`, async () => {
      const H = 42;
      const params = { ...defaultStandardBinParams(), ...p };
      const plan = buildBinPlan(spec({ unitsX: nx, unitsY: ny, heightUnits: 6, ...over }), [], [binRegion(nx, ny, p)]);
      expect(plan.warnings).toEqual([]);
      expect(plan.pieces).toHaveLength(1);
      const piece = plan.pieces[0]!;
      const mesh = await meshPiece(piece, { tolMm: 0.01 });
      checkManifold(mesh);
      const meas = await measurePiece(piece, { tolMm: 0.01 });
      expect(meas.genus).toBe(0);
      // walls and dividers at mid height, along x through the middle of compartment row 0
      const W = nx * 42 - 0.5;
      const D = ny * 42 - 0.5;
      const ch = (D - 2 * params.wallMm - (params.compartmentsY - 1) * params.dividerMm) / params.compartmentsY;
      const cw = (W - 2 * params.wallMm - (params.compartmentsX - 1) * params.dividerMm) / params.compartmentsX;
      const zMid = 7 + (H - 12 - 7) / 2; // below any label tab / lip support ramp
      const rings = await sliceAt(piece, zMid, 0.01);
      const along = materialAlongX(rings, 0.25 + params.wallMm + ch / 2);
      const widthsX = along.map(([a, b]) => b - a);
      expect(widthsX).toHaveLength(params.compartmentsX + 1);
      widthsX.forEach((w, k) => expect(w).toBeCloseTo(k === 0 || k === widthsX.length - 1 ? params.wallMm : params.dividerMm, 3));
      const alongY = materialAlongX(swapXY(rings), 0.25 + params.wallMm + cw / 2);
      expect(alongY.map(([a, b]) => b - a).map((w) => +w.toFixed(3))).toEqual(
        Array.from({ length: params.compartmentsY + 1 }, (_, k) => (k === 0 || k === params.compartmentsY ? params.wallMm : params.dividerMm)),
      );
      // label tab: at the top face the +y side of each compartment is pushed in by the tab depth
      if (params.labelTab) {
        const top = await sliceAt(piece, H - 0.01, 0.01);
        const col = materialAlongX(swapXY(top), 0.25 + params.wallMm + cw / 2);
        const last = col[col.length - 1]!;
        expect(last[1] - last[0]).toBeCloseTo(params.wallMm + params.labelTabDepthMm - 0.01, 2);
      }
      // with a lip: the wall at the top face reaches the lip's inner face (2.6 mm), no ledge under the lip
      if (over.stackingLip) {
        const top = await sliceAt(piece, H - 0.005, 0.01);
        const row = materialAlongX(top, D / 2 + 0.25 - (params.compartmentsY > 1 ? ch / 2 + params.dividerMm / 2 : 0));
        expect(row[0]![1] - row[0]![0]).toBeCloseTo(2.6 - 0.005, 2);
      }
      // printability: inside the bin (above the screw-hole tops) nothing faces down flatter than 45
      // degrees. The exact surfaces are 45 degrees; hull facets between two discretised corner arcs
      // with different segment counts tilt by up to ~0.2 degrees (the stacking lip itself as well).
      expect(flattestOverhangDeg(mesh, 6.5)).toBeGreaterThan(44.7);
    });
  }
});
