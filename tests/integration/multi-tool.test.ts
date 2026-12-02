/**
 * INTEGRATION 4: several tools, a bin too large for the 220 x 220 bed (split into pieces), stacking
 * lip and magnet holes on.
 *
 * The sample pliers from the photo + the app's own demo tools (src/state/actions.ts demoTools(),
 * built from src/outline/testShapes.ts), auto-arranged and fitted by `arrangeAndFit`. The bed
 * forces a split along x; `maxPieceUnitsY: 2` adds a seam along y too.
 * - every piece is valid in both kernels (closed 2-manifold mesh, one valid STEP solid, volumes
 *   agree within 0.05 %) and fits the bed;
 * - pockets crossing a seam line up: on both sides of every seam the exported surface heights
 *   inside the cutouts equal those of the same layout built as ONE unsplit bin, the two wall
 *   faces at the seam have the same area, and STEP probes at the seam find the same pocket floor;
 * - the 3MF lays the pieces out on the plate without overlap.
 * With GTT_WRITE_SAMPLES=1 it writes samples/output/multi-tool-holder.{3mf,step}.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { BASE_PROFILE_HEIGHT_MM, BIN_CORNER_RADIUS_MM } from '@/core/constants';
import { defaultBinSpec } from '@/core/defaults';
import { LIP_TOP_MM } from '@/gridfinity';
import type { BinPiece, BinSpec, ToolItem } from '@/core/types';
import { measurePiece, meshPiece } from '@/cad/mesh';
import { inspectStep } from '@/cad/step';
import { arrangeAndFit, demoTools } from '@/state/actions';
import { derive } from '@/state/derived';
import { pieceFitsBed, PLATE_GAP_MM } from '@/state/exportFiles';
import {
  analyseSample,
  exportAll,
  EXPORT_MESH_OPTS,
  fmt,
  manifoldReport,
  meshToSoup,
  parse3mf,
  parseBinaryStl,
  RayCaster,
  readStepSolids,
  sampleTool,
  soupBBox,
  soupVolume,
  stepContains,
  toSoup,
  WRITE_SAMPLES,
  writeSample,
  type Exported,
} from './helpers';

let ex: Exported;
let ref: RayCaster; // the same layout as one unsplit piece
let stl: RayCaster[];

const binSpec = (): BinSpec => ({ ...defaultBinSpec(), stackingLip: true, magnetHoles: true, maxPieceUnitsY: 2 });

beforeAll(async () => {
  const { analysis } = await analyseSample();
  const { tool } = sampleTool(analysis, 26);
  const pliers: ToolItem = { ...tool, name: 'Flush cutters (photo)' };
  const { tools, bin } = arrangeAndFit([pliers, ...demoTools()], binSpec());
  ex = await exportAll(tools, bin, 'multi-tool-holder');
  stl = ex.stls.map((s) => new RayCaster(parseBinaryStl(s.bytes).soup));
  // reference: identical tools and bin, but a huge bed -> one piece
  const big = derive(tools, { ...bin, bedSizeMm: { x: 2000, y: 2000 }, maxPieceUnitsX: 100, maxPieceUnitsY: 100 });
  expect(big.plan!.pieces.length).toBe(1);
  ref = new RayCaster(meshToSoup(await meshPiece(big.plan!.pieces[0]!, EXPORT_MESH_OPTS)));
});

interface Seam {
  a: number;
  b: number;
  axis: 'x' | 'y';
  /** seam line coordinate (grid line) */
  at: number;
  from: number;
  to: number;
}

function seams(pieces: readonly BinPiece[]): Seam[] {
  const out: Seam[] = [];
  pieces.forEach((A, a) =>
    pieces.forEach((B, b) => {
      const ca = A.cell;
      const cb = B.cell;
      if (ca.i0 + ca.nx === cb.i0) {
        const j0 = Math.max(ca.j0, cb.j0);
        const j1 = Math.min(ca.j0 + ca.ny, cb.j0 + cb.ny);
        if (j1 > j0) out.push({ a, b, axis: 'x', at: cb.i0 * 42, from: j0 * 42, to: j1 * 42 });
      }
      if (ca.j0 + ca.ny === cb.j0) {
        const i0 = Math.max(ca.i0, cb.i0);
        const i1 = Math.min(ca.i0 + ca.nx, cb.i0 + cb.nx);
        if (i1 > i0) out.push({ a, b, axis: 'y', at: cb.j0 * 42, from: i0 * 42, to: i1 * 42 });
      }
    }),
  );
  return out;
}

/** bin point -> piece-local point of piece k */
const local = (p: BinPiece, x: number, y: number) => ({ x: x - p.originMm.x, y: y - p.originMm.y });

/** Area of the planar wall face of a piece at `coord` (piece frame) facing `sign` along `axis`. */
function wallFaceArea(stlBytes: Uint8Array, axis: 'x' | 'y', coord: number, sign: 1 | -1): number {
  const { soup, normals } = parseBinaryStl(stlBytes);
  const k = axis === 'x' ? 0 : 1;
  let area = 0;
  for (let t = 0; t < soup.length / 9; t++) {
    if (normals[t * 3 + k]! * sign < 0.999) continue;
    const o = t * 9;
    if (![0, 3, 6].every((v) => Math.abs(soup[o + v + k]! - coord) < 1e-3)) continue;
    const ax = soup[o]!, ay = soup[o + 1]!, az = soup[o + 2]!;
    const ux = soup[o + 3]! - ax, uy = soup[o + 4]! - ay, uz = soup[o + 5]! - az;
    const vx = soup[o + 6]! - ax, vy = soup[o + 7]! - ay, vz = soup[o + 8]! - az;
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
  }
  return area;
}

describe('multi-tool split bin (lip + magnets)', () => {
  it('lays out cleanly and splits into pieces that fit the 220 x 220 bed', () => {
    console.log(
      `[multi] ${ex.tools.length} tools, bin ${ex.bin.unitsX}x${ex.bin.unitsY}x${ex.plan.heightUnits}u, ${ex.plan.pieces.length} pieces ` +
        `${ex.plan.pieces.map((p) => `${p.name}@(${p.cell.i0},${p.cell.j0}) ${p.cell.nx}x${p.cell.ny}`).join(', ')}; timings ${JSON.stringify(Object.fromEntries(Object.entries(ex.timings).map(([k, v]) => [k, Math.round(v)])))}`,
    );
    expect(ex.tools.length).toBe(5);
    expect(ex.bin.unitsX * 42).toBeGreaterThan(220); // the bed alone forces a split
    expect(ex.bin.unitsX).toBeGreaterThanOrEqual(7);
    expect(ex.issues).toEqual([]);
    expect(ex.plan.warnings).toEqual([]);
    expect(ex.plan.pieces.length).toBeGreaterThanOrEqual(3);
    for (const p of ex.plan.pieces) expect(pieceFitsBed(p, ex.bin.bedSizeMm), p.name).toBe(true);
    expect(seams(ex.plan.pieces).some((s) => s.axis === 'x')).toBe(true);
    expect(seams(ex.plan.pieces).some((s) => s.axis === 'y')).toBe(true);
  });

  it('every piece: closed 2-manifold mesh, one valid STEP solid, volumes agree within 0.05 %', async () => {
    const rep = ex.stepReport!;
    const back = await inspectStep(ex.step!.bytes);
    expect(back.solids.length).toBe(ex.plan.pieces.length);
    for (let i = 0; i < ex.plan.pieces.length; i++) {
      const p = ex.plan.pieces[i]!;
      const soup = parseBinaryStl(ex.stls[i]!.bytes).soup;
      const r = manifoldReport(soup);
      expect(r.badEdges + r.boundaryEdges + r.degenerate, p.name).toBe(0);
      const m = await measurePiece(p, EXPORT_MESH_OPTS);
      const st = rep.pieces[i]!.stats;
      expect(st.solids, p.name).toBe(1);
      expect(st.valid, p.name).toBe(true);
      expect(back.solids[i]!.valid, p.name).toBe(true);
      const rel = (st.volumeMm3 - m.volume) / m.volume;
      const relFile = (back.solids[i]!.volumeMm3 - soupVolume(soup)) / soupVolume(soup);
      console.log(
        `[multi] ${p.name}: ${r.triangles} tris, genus ${m.genus}; STEP ${fmt(st.volumeMm3, 1)} mm^3 (${st.faceCount} faces, ${rep.pieces[i]!.levelUsed}) vs mesh ${fmt(m.volume, 1)} -> ${fmt(rel * 100, 4)} %, file vs file ${fmt(relFile * 100, 4)} %`,
      );
      expect(Math.abs(rel), p.name).toBeLessThan(5e-4);
      expect(Math.abs(relFile), p.name).toBeLessThan(5e-4);
      // bbox: mesh in piece frame + origin = STEP (bin frame); z includes the lip
      const bb = back.solids[i]!.bbox;
      expect(Math.abs(bb.min[0]! - p.originMm.x - m.bbox.min[0])).toBeLessThan(0.01);
      expect(Math.abs(bb.max[1]! - p.originMm.y - m.bbox.max[1])).toBeLessThan(0.01);
      expect(Math.abs(m.bbox.max[2] - p.sizeMm.z)).toBeLessThan(1e-3);
      expect(m.bbox.min[2]).toBeCloseTo(0, 6);
    }
  });

  it('pockets crossing a seam line up: both sides match the unsplit bin, wall faces match', () => {
    const H = ex.plan.heightMm;
    const lines: string[] = [];
    let cutSamples = 0;
    for (const s of seams(ex.plan.pieces)) {
      const A = ex.plan.pieces[s.a]!;
      const B = ex.plan.pieces[s.b]!;
      let n = 0;
      let bad = 0;
      let maxDz = 0;
      // stay clear of the pieces' own rounded corners (r 3.75) at the ends of the seam
      for (let u = s.from + 4.5; u <= s.to - 4.5; u += 0.2) {
        for (const [k, piece, off] of [[s.a, A, -0.26], [s.b, B, 0.26]] as const) {
          const x = s.axis === 'x' ? s.at + off : u;
          const y = s.axis === 'x' ? u : s.at + off;
          const zr = ref.top(x, y);
          const l = local(piece, x, y);
          const zp = stl[k]!.top(l.x, l.y);
          if (zr === null || zp === null) {
            bad++;
            continue;
          }
          if (zr < H - 0.01) {
            // inside a cutout in the unsplit bin: the split piece must have the same floor there
            n++;
            maxDz = Math.max(maxDz, Math.abs(zp - zr));
            if (Math.abs(zp - zr) > 0.02) bad++;
          } else if (zp < H - 0.01) bad++; // a cutout in the piece that the unsplit bin does not have
        }
      }
      cutSamples += n;
      // The two planar wall faces of the cut (A's at seam - 0.25, B's at seam + 0.25). Each must be
      // exactly the cross-section of the UNSPLIT bin at its plane (from z = 4.75, the body bottom,
      // up to the pocket floor where a cutout crosses, else to the lip top), integrated over the
      // straight part of the wall (the piece's corner radius excluded).
      const faceA = wallFaceArea(ex.stls[s.a]!.bytes, s.axis, (s.axis === 'x' ? A.sizeMm.x : A.sizeMm.y) + 0.25, 1);
      const faceB = wallFaceArea(ex.stls[s.b]!.bytes, s.axis, 0.25, -1);
      const expectFace = (plane: number) => {
        const du = 0.02;
        let area = 0;
        for (let u = s.from + 0.25 + BIN_CORNER_RADIUS_MM + du / 2; u < s.to - 0.25 - BIN_CORNER_RADIUS_MM; u += du) {
          const zr = s.axis === 'x' ? ref.top(plane, u) : ref.top(u, plane);
          const top = zr !== null && zr < H - 0.01 ? zr : H + LIP_TOP_MM;
          area += (top - BASE_PROFILE_HEIGHT_MM) * du;
        }
        return area;
      };
      const expA = expectFace(s.at - 0.25);
      const expB = expectFace(s.at + 0.25);
      const relA = (faceA - expA) / expA;
      const relB = (faceB - expB) / expB;
      lines.push(
        `${A.name}|${B.name} ${s.axis}=${s.at}: ${n} samples inside cutouts, ${bad} mismatches, max |dz| ${maxDz.toExponential(2)}; ` +
          `wall faces ${fmt(faceA, 1)} / ${fmt(faceB, 1)} mm^2 vs unsplit cross-sections ${fmt(expA, 1)} / ${fmt(expB, 1)} (${fmt(relA * 100, 3)} % / ${fmt(relB * 100, 3)} %)`,
      );
      expect(bad, `${A.name}|${B.name}`).toBe(0);
      expect(Math.abs(relA), `${A.name} wall face`).toBeLessThan(2e-3);
      expect(Math.abs(relB), `${B.name} wall face`).toBeLessThan(2e-3);
    }
    console.log(`[multi] seams:\n  ${lines.join('\n  ')}`);
    expect(cutSamples).toBeGreaterThan(50); // pockets really cross seams
  });

  it('STEP: at every seam the pocket floor continues on both sides', async () => {
    const solids = await readStepSolids(ex.step!.bytes);
    try {
      const H = ex.plan.heightMm;
      let probes = 0;
      const bad: string[] = [];
      for (const s of seams(ex.plan.pieces)) {
        for (let u = s.from + 4.5; u <= s.to - 4.5; u += 1.5) {
          const zr = ref.top(s.axis === 'x' ? s.at - 0.4 : u, s.axis === 'x' ? u : s.at - 0.4);
          const zr2 = ref.top(s.axis === 'x' ? s.at + 0.4 : u, s.axis === 'x' ? u : s.at + 0.4);
          if (zr === null || zr2 === null || !(zr < H - 0.01) || Math.abs(zr - zr2) > 1e-6) continue;
          for (const [k, off] of [[s.a, -0.4], [s.b, 0.4]] as const) {
            const x = s.axis === 'x' ? s.at + off : u;
            const y = s.axis === 'x' ? u : s.at + off;
            for (const [z, want] of [[zr - 0.3, true], [zr + 0.3, false]] as const) {
              probes++;
              if (stepContains(solids.oc, solids.solids[k]!, x, y, z) !== want) bad.push(`piece ${k} (${fmt(x, 2)},${fmt(y, 2)},${fmt(z, 2)})`);
            }
          }
        }
      }
      console.log(`[multi] STEP seam probes: ${probes}, failures ${bad.length}`);
      expect(probes).toBeGreaterThan(20);
      expect(bad.slice(0, 5)).toEqual([]);
    } finally {
      solids.free();
    }
  });

  it('3MF: one named object per piece, laid out on the plate without overlap', () => {
    const tm = parse3mf(ex.threeMf.bytes);
    expect(tm.objects.map((o) => o.name)).toEqual(ex.plan.pieces.map((p) => p.name));
    const boxes = tm.objects.map((o) => soupBBox(toSoup(o.positions, o.indices, o.transform)));
    boxes.forEach((b, i) => {
      expect(b.min[2]).toBeCloseTo(0, 4);
      expect(b.max[0] - b.min[0]).toBeLessThanOrEqual(ex.bin.bedSizeMm.x + 1e-3);
      expect(b.max[1] - b.min[1]).toBeLessThanOrEqual(ex.bin.bedSizeMm.y + 1e-3);
      expect(b.min[0], `piece ${i}`).toBeGreaterThanOrEqual(-1e-3);
      expect(b.min[1], `piece ${i}`).toBeGreaterThanOrEqual(-1e-3);
    });
    let minGap = Infinity;
    for (let i = 0; i < boxes.length; i++)
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]!;
        const b = boxes[j]!;
        const gx = Math.max(b.min[0] - a.max[0], a.min[0] - b.max[0]);
        const gy = Math.max(b.min[1] - a.max[1], a.min[1] - b.max[1]);
        const gap = Math.max(gx, gy);
        minGap = Math.min(minGap, gap);
        expect(gap, `${i}/${j}`).toBeGreaterThan(0);
      }
    console.log(`[multi] 3MF plate: ${boxes.map((b) => `[${b.min.slice(0, 2).map((v) => fmt(v, 1))}]..[${b.max.map((v) => fmt(v, 1))}]`).join(' ')}; min gap ${fmt(minGap, 2)} mm`);
    expect(minGap).toBeCloseTo(PLATE_GAP_MM, 3);
  });

  it('writes samples/output/multi-tool-holder.{3mf,step} (only with GTT_WRITE_SAMPLES=1)', () => {
    if (!WRITE_SAMPLES) return;
    const out = [writeSample(ex.threeMf.name, ex.threeMf.bytes), writeSample(ex.step!.name, ex.step!.bytes)];
    const tm = parse3mf(ex.threeMf.bytes);
    console.log(
      `[samples] wrote ${out.join(', ')} (${ex.threeMf.bytes.byteLength} B, ${ex.step!.bytes.byteLength} B)\n` +
        tm.objects
          .map((o, i) => {
            const b = soupBBox(toSoup(o.positions, o.indices, o.transform));
            const st = ex.stepReport!.pieces[i]!.stats;
            return `  ${o.name}: ${o.indices.length / 3} triangles, plate bbox [${b.min.map((v) => fmt(v, 2))}]..[${b.max.map((v) => fmt(v, 2))}]; STEP ${st.faceCount} faces, bbox ${JSON.stringify(st.bbox)}`;
          })
          .join('\n'),
    );
  });
});
