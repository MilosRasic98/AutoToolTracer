/**
 * INTEGRATION 2 (the key one): the pocket in the exported FILES is where, and which way round, the
 * tool is in the PHOTO.
 *
 * Photo pixels well inside the detected blob and well outside it are mapped into the bin frame
 * with a mapping derived here from first principles (photo y DOWN -> table y UP seen from above,
 * isotropic coin scale, tool origin = area centroid of the blob, then the documented placement
 * T * R * optional mirrorX). That mapping is checked against the app's `pxToLocal` + placement,
 * then each point is probed in the exported bytes:
 *   - STL bytes (parsed back) and 3MF bytes (unzipped, parsed, build transforms applied): a
 *     vertical ray from above must hit the pocket floor (H - depth) for inside pixels and the top
 *     face (H) for outside pixels, unless the point falls in the finger slot (finger floor).
 *   - STEP bytes (read back by the OpenCascade reader): inside pixels are air at mid-pocket depth
 *     and solid just below the floor; outside pixels are solid just below the top face.
 * Scenarios: the app's own auto-arranged layout, a 37 degree rotation, flipped (mirrored mapping),
 * and a split bin whose pocket crosses the seam. Negative controls show that a mirrored or
 * mis-rotated mapping fails the very same check on these strongly asymmetric pliers.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { defaultBinSpec } from '@/core/defaults';
import { applyAffine, centroid, pointInPoly, profileToPoly } from '@/core/geometry2d';
import type { Affine, BinSpec, Calibration, DetectedBlob, Placement, ToolItem, Vec2 } from '@/core/types';
import { collectCutouts, usableArea } from '@/layout';
import { arrangeAndFit } from '@/state/actions';
import { plateOffsets } from '@/state/exportFiles';
import {
  analyseSample,
  exportAll,
  fitBin,
  FULL,
  fmt,
  parse3mf,
  parseBinaryStl,
  pieceAt,
  pxToBin,
  RayCaster,
  readStepSolids,
  samplePixels,
  sampleTool,
  signedDistToRing,
  stepContains,
  toSoup,
  type Exported,
} from './helpers';

const N_MESH = FULL ? 600 : 300; // pixels per class probed in the meshes
const N_STEP = FULL ? 200 : 60; // pixels per class probed in the STEP solid
const Z_TOL = 0.02;
/** finger-slot boundary band (mm) in which outside pixels are not judged */
const FINGER_BAND_MM = 0.5;

let blob: DetectedBlob;
let cal: Calibration;
let baseTool: ToolItem;

beforeAll(async () => {
  const { analysis } = await analyseSample();
  const s = sampleTool(analysis, 26);
  blob = s.blob;
  cal = s.calibration;
  baseTool = s.tool;
});

/**
 * px -> bin from first principles (does not use pxToLocal / placementToAffine):
 * local = s * (x - cx, cy - y) with (cx, cy) the blob's area centroid in px; mirror x if flipped;
 * rotate CCW; translate.
 */
function independentPxToBin(placement: Placement): (p: Vec2) => Vec2 {
  const s = cal.mmPerPx;
  const c = centroid(blob.outerPx);
  const a = (placement.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  return (p) => {
    let x = s * (p.x - c.x);
    const y = s * (c.y - p.y);
    if (placement.flipped) x = -x;
    return { x: placement.x + cos * x - sin * y, y: placement.y + sin * x + cos * y };
  };
}

type Mapping = (p: Vec2) => Vec2;

interface Probe {
  px: Vec2;
  q: Vec2;
  cls: 'inside' | 'outside';
  /** expected topmost surface z */
  z: number;
}

/** Expected surface for every pixel under a given mapping; ambiguous ones (finger band, off bin, seam gap) are dropped. */
function probesFor(ex: Exported, tool: ToolItem, map: Mapping, pixels: { inside: Vec2[]; outside: Vec2[] }): { probes: Probe[]; skipped: number } {
  const H = ex.plan.heightMm;
  const floor = H - tool.pocketDepthMm;
  const fingers = collectCutouts([tool])
    .filter((c) => c.kind === 'finger')
    .map((c) => ({ poly: profileToPoly(c.profile), z: H - c.depthMm }));
  const usable = usableArea(ex.bin, 1);
  const probes: Probe[] = [];
  let skipped = 0;
  for (const [cls, list] of [['inside', pixels.inside], ['outside', pixels.outside]] as const) {
    for (const px of list) {
      const q = map(px);
      if (!pointInPoly(q, usable) || pieceAt(ex.plan.pieces, q, 0.3) < 0) {
        skipped++;
        continue;
      }
      let z = cls === 'inside' ? floor : H;
      let ambiguous = false;
      for (const f of fingers) {
        const sd = signedDistToRing(q, f.poly.outer);
        if (Math.abs(sd) < FINGER_BAND_MM && f.z < z) ambiguous = true;
        else if (sd < 0) z = Math.min(z, f.z);
      }
      if (ambiguous) {
        skipped++;
        continue;
      }
      probes.push({ px, q, cls, z });
    }
  }
  return { probes, skipped };
}

interface Targets {
  /** per piece: ray caster over the STL bytes (piece frame) */
  stl: RayCaster[];
  /** one ray caster over every 3MF object, in plate coordinates */
  tmf: RayCaster;
  offsets: { x: number; y: number }[];
}

function targets(ex: Exported): Targets {
  const stl = ex.stls.map((s) => new RayCaster(parseBinaryStl(s.bytes).soup));
  const tm = parse3mf(ex.threeMf.bytes);
  const soups = tm.objects.map((o) => toSoup(o.positions, o.indices, o.transform));
  const all = new Float32Array(soups.reduce((n, s) => n + s.length, 0));
  let o = 0;
  for (const s of soups) {
    all.set(s, o);
    o += s.length;
  }
  return { stl, tmf: new RayCaster(all), offsets: plateOffsets(ex.plan.pieces) };
}

/** Probe every point in the STL and the 3MF; returns the failures. */
function meshFailures(ex: Exported, t: Targets, probes: Probe[]): { stl: Probe[]; tmf: Probe[]; maxDevStl: number } {
  const stl: Probe[] = [];
  const tmf: Probe[] = [];
  let maxDevStl = 0;
  for (const pr of probes) {
    const k = pieceAt(ex.plan.pieces, pr.q, 0.3);
    const piece = ex.plan.pieces[k]!;
    const lx = pr.q.x - piece.originMm.x;
    const ly = pr.q.y - piece.originMm.y;
    const zs = t.stl[k]!.top(lx, ly);
    if (zs === null || Math.abs(zs - pr.z) > Z_TOL) stl.push(pr);
    else maxDevStl = Math.max(maxDevStl, Math.abs(zs - pr.z));
    const zt = t.tmf.top(lx + t.offsets[k]!.x, ly + t.offsets[k]!.y);
    if (zt === null || Math.abs(zt - pr.z) > Z_TOL) tmf.push(pr);
  }
  return { stl, tmf, maxDevStl };
}

const describeFail = (f: Probe[], t: RayCaster[] | null, ex: Exported) =>
  f.slice(0, 5).map((p) => {
    const k = pieceAt(ex.plan.pieces, p.q, 0.3);
    const pc = ex.plan.pieces[k]!;
    const got = t ? t[k]!.top(p.q.x - pc.originMm.x, p.q.y - pc.originMm.y) : null;
    return `${p.cls} px(${fmt(p.px.x, 1)},${fmt(p.px.y, 1)}) -> bin(${fmt(p.q.x, 2)},${fmt(p.q.y, 2)}) expected z ${fmt(p.z)} got ${got === null ? 'miss' : fmt(got)}`;
  });

interface Scenario {
  name: string;
  /** build the layout from the app's freshly created tool */
  layout: (tool: ToolItem) => { tools: ToolItem[]; bin: BinSpec };
  minPieces: number;
}

const placedAt = (tool: ToolItem, placement: Placement, bin: Partial<BinSpec> = {}) =>
  fitBin([{ ...tool, placement }], { ...defaultBinSpec(), ...bin });

const scenarios: Scenario[] = [
  { name: 'app auto-arrange', layout: (t) => arrangeAndFit([t], defaultBinSpec()), minPieces: 1 },
  { name: 'rotated 37 deg', layout: (t) => placedAt(t, { x: 0, y: 0, rotationDeg: 37, flipped: false }), minPieces: 1 },
  { name: 'flipped, rotated -20 deg', layout: (t) => placedAt(t, { x: 0, y: 0, rotationDeg: -20, flipped: true }), minPieces: 1 },
  {
    name: 'split bin (max 2 units per piece), pocket across the seam, rotated 180 deg',
    layout: (t) => placedAt(t, { x: 0, y: 0, rotationDeg: 180, flipped: false }, { maxPieceUnitsX: 2 }),
    minPieces: 2,
  },
];

describe('orientation: photo pixels -> exported bytes', () => {
  for (const sc of scenarios) {
    describe(sc.name, () => {
      let ex: Exported;
      let tool: ToolItem;
      let t: Targets;
      let pixels: { inside: Vec2[]; outside: Vec2[] };

      beforeAll(async () => {
        const lay = sc.layout(baseTool);
        ex = await exportAll(lay.tools, lay.bin, 'orientation');
        tool = ex.tools[0]!;
        t = targets(ex);
        const map = independentPxToBin(tool.placement!);
        const usable = usableArea(ex.bin, 1.5);
        const mmToPx = 1 / cal.mmPerPx;
        pixels = samplePixels(blob, {
          n: N_MESH,
          marginPx: 1.0 * mmToPx,
          outsidePx: 3.0 * mmToPx,
          searchPx: 40 * mmToPx,
          seed: 1234,
          keepOutside: (p) => pointInPoly(map(p), usable),
        });
      });

      it('layout is clean and the piece count is as intended', () => {
        expect(ex.issues).toEqual([]);
        expect(ex.plan.warnings).toEqual([]);
        expect(ex.plan.pieces.length).toBeGreaterThanOrEqual(sc.minPieces);
        if (sc.minPieces > 1) {
          // the pocket really crosses a seam: inside pixels land in more than one piece
          const map = independentPxToBin(tool.placement!);
          const used = new Set(pixels.inside.map((p) => pieceAt(ex.plan.pieces, map(p))).filter((k) => k >= 0));
          expect(used.size).toBeGreaterThan(1);
        }
      });

      it("the first-principles px -> bin mapping equals the app's pxToLocal + placement", () => {
        const map = independentPxToBin(tool.placement!);
        const app: Affine = pxToBin(tool);
        let dev = 0;
        for (const p of [...pixels.inside.slice(0, 50), ...pixels.outside.slice(0, 50), ...blob.outerPx.slice(0, 50)]) {
          const a = map(p);
          const b = applyAffine(app, p);
          dev = Math.max(dev, Math.hypot(a.x - b.x, a.y - b.y));
        }
        expect(dev).toBeLessThan(1e-6);
        // determinant of px -> bin: negative (y flip) unless flipped (two mirrors)
        const det = app[0] * app[3] - app[1] * app[2];
        expect(Math.sign(det)).toBe(tool.placement!.flipped ? 1 : -1);
      });

      it('STL and 3MF: inside pixels hit the pocket floor, outside pixels the top face', () => {
        const { probes, skipped } = probesFor(ex, tool, independentPxToBin(tool.placement!), pixels);
        const nIn = probes.filter((p) => p.cls === 'inside').length;
        const nOut = probes.length - nIn;
        const nFinger = probes.filter((p) => p.cls === 'outside' && p.z < ex.plan.heightMm - 1e-6).length;
        const f = meshFailures(ex, t, probes);
        console.log(
          `[orientation] ${sc.name}: ${ex.plan.pieces.length} piece(s), ${nIn} inside / ${nOut} outside probes (${nFinger} in the finger slot), ${skipped} skipped; ` +
            `failures STL ${f.stl.length}, 3MF ${f.tmf.length}; max |dz| ${f.maxDevStl.toExponential(2)} mm`,
        );
        expect(nIn).toBeGreaterThan(0.9 * N_MESH);
        expect(nOut).toBeGreaterThan(0.5 * N_MESH);
        expect(describeFail(f.stl, t.stl, ex)).toEqual([]);
        expect(describeFail(f.tmf, null, ex)).toEqual([]);
      });

      it('negative controls: a mirrored or mis-rotated mapping fails the same check', () => {
        const pl = tool.placement!;
        const c = centroid(blob.outerPx);
        // [label, wrong mapping, minimum fraction of probes that must fail]
        const wrong: [string, Mapping, number][] = [
          // left-right mirror (flip ignored / applied twice): jaws and handles swap ends
          ['mirror x (flip state inverted)', independentPxToBin({ ...pl, flipped: !pl.flipped }), 0.3],
          // the y flip of the photo forgotten: mirror about the tool's long axis. Flush cutters are
          // nearly symmetric about that axis, so few probes fail, but more than the zero allowed.
          ['mirror y (photo y-down not flipped)', (p) => independentPxToBin(pl)({ x: p.x, y: 2 * c.y - p.y }), 0.01],
          ['rotation sign inverted', independentPxToBin({ ...pl, rotationDeg: -pl.rotationDeg }), Math.abs(Math.sin((pl.rotationDeg * Math.PI) / 180)) > 0.2 ? 0.2 : 0],
          ['rotation off by 5 deg', independentPxToBin({ ...pl, rotationDeg: pl.rotationDeg + 5 }), 0.03],
          ['rotated 180 deg', independentPxToBin({ ...pl, rotationDeg: pl.rotationDeg + 180 }), 0.3],
          ['shifted 4 mm in x and y (sub-margin shifts: see scale.test.ts)', (p) => {
            const q = independentPxToBin(pl)(p);
            return { x: q.x + 4, y: q.y + 4 };
          }, 0.01],
        ];
        const lines: string[] = [];
        for (const [label, map, minFrac] of wrong) {
          const { probes } = probesFor(ex, tool, map, pixels);
          const f = meshFailures(ex, t, probes);
          const inside = probes.filter((p) => p.cls === 'inside');
          const insideFail = f.stl.filter((p) => p.cls === 'inside').length / Math.max(1, inside.length);
          const all = f.stl.length / Math.max(1, probes.length);
          lines.push(`${label}: ${f.stl.length} probes = ${fmt(all * 100, 1)} % fail (${fmt(insideFail * 100, 1)} % of inside pixels)`);
          // the real check allows 0 failures; every wrong mapping produces several
          if (minFrac > 0) {
            expect(f.stl.length, label).toBeGreaterThanOrEqual(5);
            expect(all, label).toBeGreaterThan(minFrac);
          }
        }
        console.log(`[orientation] ${sc.name} negative controls:\n  ${lines.join('\n  ')}`);
      });

      it('STEP (read back from the file bytes): inside pixels are air at mid-depth and solid below the floor; outside pixels are solid below the top', async () => {
        const solids = await readStepSolids(ex.step!.bytes);
        try {
          expect(solids.solids.length).toBe(ex.plan.pieces.length);
          const { probes } = probesFor(ex, tool, independentPxToBin(tool.placement!), pixels);
          const pick = [...probes.filter((p) => p.cls === 'inside').slice(0, N_STEP), ...probes.filter((p) => p.cls === 'outside').slice(0, N_STEP)];
          const H = ex.plan.heightMm;
          const bad: string[] = [];
          let wrongMirror = 0;
          const mirrored = independentPxToBin({ ...tool.placement!, flipped: !tool.placement!.flipped });
          for (const pr of pick) {
            const k = pieceAt(ex.plan.pieces, pr.q, 0.3);
            const solid = solids.solids[k]!; // STEP solids are written in the bin frame, in piece order
            const checks: [number, boolean][] = [
              [pr.z - 0.3, true], // just below the expected surface: material
              [pr.z + 0.3, false], // just above it: air
            ];
            if (pr.cls === 'inside') checks.push([(H + pr.z) / 2, false]);
            for (const [z, want] of checks) {
              if (z > H + 0.5) continue; // above the top face
              const got = stepContains(solids.oc, solid, pr.q.x, pr.q.y, z);
              if (got !== want) bad.push(`${pr.cls} bin(${fmt(pr.q.x, 2)},${fmt(pr.q.y, 2)}) z ${fmt(z, 2)}: ${got ? 'solid' : 'air'}, expected ${want ? 'solid' : 'air'}`);
            }
            // negative control on the STEP solid: under the mirrored mapping inside pixels often land on material
            if (pr.cls === 'inside') {
              const m = mirrored(pr.px);
              const km = pieceAt(ex.plan.pieces, m, 0.3);
              if (km >= 0 && stepContains(solids.oc, solids.solids[km]!, m.x, m.y, (H + pr.z) / 2)) wrongMirror++;
            }
          }
          console.log(`[orientation] ${sc.name} STEP: ${pick.length} probes, ${bad.length} failures; mirrored mapping puts ${wrongMirror} inside pixels into material`);
          expect(bad.slice(0, 5)).toEqual([]);
          expect(wrongMirror).toBeGreaterThan(0.1 * N_STEP);
        } finally {
          solids.free();
        }
      });
    });
  }
});
