/**
 * Regular open Gridfinity bins (GridRegion kind 'bin'): the cavity cuts of one bin piece.
 *
 * The foot, body, stacking lip and magnet / screw holes are the SAME ops as a holder piece (built
 * by the planner); this module only adds the compartment cuts, so every op is an ordinary 'cut'
 * after all 'add's (no add-after-cut is needed).
 *
 * Construction (piece-local frame, body W x D centred on (nx*21, ny*21), top face at H):
 * - inner span = body minus `wallMm` per side; compartments are equal, separated by `dividerMm`;
 *   each compartment is a rounded-rect cut from `floorTopMm` up past the top (+1 mm overshoot,
 *   past the lip top when there is a lip). Dividers and walls are the material left in between.
 * - Corner radius of every compartment: rc = max(0.5, 3.75 - wallMm), so the outer corners are
 *   concentric with the 3.75 mm body corner (constant wall) and the divider junctions get the
 *   same fillet; reduced 1:1 with the ramps where two sides of a corner ramp together (see
 *   below) and clamped to half the compartment section.
 * - Every side of a compartment may be pushed inwards near the top by a 45 degree ramp that
 *   reaches `d` at the top face (inset(z) = max(0, d - (H - z))):
 *     lip support: outer sides with a stacking lip, d = LIP_DEPTH_MM (2.6) - wallMm, so the wall
 *       thickens at 45 degrees exactly up to the lip's inner face at its base (no flat overhang);
 *     label tab:   the +y side of every compartment, d = labelTabDepthMm, giving a ledge whose
 *       top is flush with the top face and whose underside is a 45 degree chamfer.
 *   The section is piecewise linear in z, so the cut is a prism up to the first ramp start, ruled
 *   lofts between consecutive ramp starts (every loft keeps the corner radius; the moving sides are
 *   planes at 45 degrees), and a prism of the top section through the overshoot. Inside the bin no
 *   downward-facing surface is flatter than 45 degrees.
 */
import { BIN_CORNER_RADIUS_MM, LIP_DEPTH_MM } from '@/core/constants';
import { defaultStandardBinParams } from '@/core/defaults';
import type { PlanOp, RoundedRectProfile, StandardBinParams } from '@/core/types';

/** Thinnest outer wall / divider accepted (two 0.4 mm perimeters). */
export const MIN_BIN_WALL_MM = 0.8;
/** Smallest compartment opening (each axis) accepted. */
export const MIN_COMPARTMENT_MM = 5;
/** Smallest corner radius of a compartment. */
export const MIN_COMPARTMENT_RADIUS_MM = 0.5;
/** Shallowest compartment: the floor top is clamped to at most H - this. */
export const MIN_COMPARTMENT_DEPTH_MM = 1;
/** Label tab: at least this much opening is left in front of the tab. */
export const MIN_TAB_OPENING_MM = 5;
/** Label tab: shallower tabs are dropped. */
export const MIN_TAB_DEPTH_MM = 1;

export interface BinGeometry {
  /** body size */
  W: number;
  D: number;
  /** body centre, piece-local */
  cx: number;
  cy: number;
  /** top face of the body */
  H: number;
  /** z where every cut ends (top + overshoot) */
  cutTopZ: number;
  lip: boolean;
  /** lowest allowed floor top (feet / screw-hole top + minimum floor) */
  minFloorTopMm: number;
}

const fmt = (n: number) => String(Math.round(n * 100) / 100);

/**
 * Clamp the parameters of one bin to something buildable. Warnings are plain sentences that
 * start with `label`. Returns null for the cavity when the bin is too short to have one.
 */
export function sanitizeBinParams(
  pIn: StandardBinParams | undefined,
  g: BinGeometry,
  label: string,
  warnings: string[],
): { p: StandardBinParams; cavity: boolean } {
  const d = defaultStandardBinParams();
  const p0 = pIn ?? d;
  const num = (v: unknown, def: number) => (typeof v === 'number' && Number.isFinite(v) ? v : def);
  const p: StandardBinParams = {
    compartmentsX: num(p0.compartmentsX, d.compartmentsX),
    compartmentsY: num(p0.compartmentsY, d.compartmentsY),
    wallMm: num(p0.wallMm, d.wallMm),
    dividerMm: num(p0.dividerMm, d.dividerMm),
    floorTopMm: num(p0.floorTopMm, d.floorTopMm),
    labelTab: !!p0.labelTab,
    labelTabDepthMm: num(p0.labelTabDepthMm, d.labelTabDepthMm),
  };
  const small = Math.min(g.W, g.D);
  const maxWall = Math.max(MIN_BIN_WALL_MM, (small - MIN_COMPARTMENT_MM) / 2);
  if (p.wallMm < MIN_BIN_WALL_MM || p.wallMm > maxWall) {
    const c = Math.min(maxWall, Math.max(MIN_BIN_WALL_MM, p.wallMm));
    warnings.push(`${label}: wall ${fmt(p.wallMm)} mm is out of range (${MIN_BIN_WALL_MM}..${fmt(maxWall)} mm); using ${fmt(c)} mm.`);
    p.wallMm = c;
  }
  if (p.dividerMm < MIN_BIN_WALL_MM) {
    warnings.push(`${label}: dividers thinner than ${MIN_BIN_WALL_MM} mm do not print; using ${MIN_BIN_WALL_MM} mm.`);
    p.dividerMm = MIN_BIN_WALL_MM;
  }
  const innerW = g.W - 2 * p.wallMm;
  const innerD = g.D - 2 * p.wallMm;
  const maxDiv = Math.max(MIN_BIN_WALL_MM, Math.min(innerW, innerD) / 2 - MIN_COMPARTMENT_MM);
  if (p.dividerMm > maxDiv && (p.compartmentsX > 1 || p.compartmentsY > 1)) {
    warnings.push(`${label}: divider ${fmt(p.dividerMm)} mm is too thick for this bin; using ${fmt(maxDiv)} mm.`);
    p.dividerMm = maxDiv;
  }
  for (const [axis, key, inner] of [['x', 'compartmentsX', innerW], ['y', 'compartmentsY', innerD]] as const) {
    const v = p[key];
    const maxN = Math.max(1, Math.floor((inner + p.dividerMm) / (MIN_COMPARTMENT_MM + p.dividerMm) + 1e-9));
    let n = Math.round(v);
    if (n < 1) {
      warnings.push(`${label}: ${fmt(v)} compartments along ${axis}; using 1.`);
      n = 1;
    } else if (n > maxN) {
      warnings.push(`${label}: ${n} compartments along ${axis} would be narrower than ${MIN_COMPARTMENT_MM} mm; using ${maxN}.`);
      n = maxN;
    } else if (n !== v) {
      warnings.push(`${label}: ${fmt(v)} compartments along ${axis} is not a whole number; using ${n}.`);
    }
    p[key] = n;
  }
  const maxFloor = g.H - MIN_COMPARTMENT_DEPTH_MM;
  let cavity = true;
  if (maxFloor < g.minFloorTopMm) {
    warnings.push(`${label}: the ${fmt(g.H)} mm bin is too short for a cavity above the base; it is printed solid. Increase the bin height.`);
    cavity = false;
    p.floorTopMm = g.H;
  } else if (p.floorTopMm < g.minFloorTopMm) {
    warnings.push(`${label}: floor top ${fmt(p.floorTopMm)} mm would open holes into the base; using ${fmt(g.minFloorTopMm)} mm.`);
    p.floorTopMm = g.minFloorTopMm;
  } else if (p.floorTopMm > maxFloor) {
    warnings.push(`${label}: floor top ${fmt(p.floorTopMm)} mm is above the top of the ${fmt(g.H)} mm bin; using ${fmt(maxFloor)} mm.`);
    p.floorTopMm = maxFloor;
  }
  if (p.labelTab && cavity) {
    const cd = (innerD - (p.compartmentsY - 1) * p.dividerMm) / p.compartmentsY;
    const maxTab = Math.min(cd - MIN_TAB_OPENING_MM, g.H - p.floorTopMm);
    if (!(maxTab >= MIN_TAB_DEPTH_MM)) {
      warnings.push(`${label}: the compartments are too small for a label tab; tab left out.`);
      p.labelTab = false;
    } else if (p.labelTabDepthMm < MIN_TAB_DEPTH_MM) {
      warnings.push(`${label}: label tab depth ${fmt(p.labelTabDepthMm)} mm is too small; tab left out.`);
      p.labelTab = false;
    } else if (p.labelTabDepthMm > maxTab) {
      warnings.push(`${label}: label tab depth ${fmt(p.labelTabDepthMm)} mm does not fit the compartments; using ${fmt(maxTab)} mm.`);
      p.labelTabDepthMm = maxTab;
    }
  }
  return { p, cavity };
}

/** snap to 1e-9 mm so that the same section computed twice is bit-identical and free of float noise */
const snap = (v: number) => Math.round(v * 1e9) / 1e9;

function rrFromSides(x0: number, y0: number, x1: number, y1: number, r: number): RoundedRectProfile {
  return { kind: 'roundedRect', cx: snap((x0 + x1) / 2), cy: snap((y0 + y1) / 2), w: snap(x1 - x0), h: snap(y1 - y0), r: snap(r), rotationDeg: 0 };
}

/** The compartment cut ops of one bin (call with sanitised params and cavity = true). */
export function compartmentCuts(p: StandardBinParams, g: BinGeometry): PlanOp[] {
  const ops: PlanOp[] = [];
  const nX = p.compartmentsX;
  const nY = p.compartmentsY;
  const ax = g.cx - g.W / 2 + p.wallMm;
  const ay = g.cy - g.D / 2 + p.wallMm;
  const cw = (g.W - 2 * p.wallMm - (nX - 1) * p.dividerMm) / nX;
  const ch = (g.D - 2 * p.wallMm - (nY - 1) * p.dividerMm) / nY;
  const support = g.lip ? Math.max(0, LIP_DEPTH_MM - p.wallMm) : 0;
  const tab = p.labelTab ? p.labelTabDepthMm : 0;
  const H = g.H;
  const zf = p.floorTopMm;
  for (let iy = 0; iy < nY; iy++) {
    for (let ix = 0; ix < nX; ix++) {
      const x0 = ax + ix * (cw + p.dividerMm);
      const y0 = ay + iy * (ch + p.dividerMm);
      const x1 = x0 + cw;
      const y1 = y0 + ch;
      // final inset at the top face per side: [left, bottom, right, top]
      const d = [
        ix === 0 ? support : 0,
        iy === 0 ? support : 0,
        ix === nX - 1 ? support : 0,
        Math.max(iy === nY - 1 ? support : 0, tab),
      ];
      const inset = (k: number, z: number) => Math.max(0, d[k]! - (H - z));
      // Corner radius: r0 = max(0.5, 3.75 - wall) (concentric with the body corner), reduced 1:1
      // while both sides of some corner are ramping, so a corner whose two sides move inwards is a
      // true 45 degree offset (concentric arcs) instead of a diagonal shift (which would be ~35
      // degrees). With a lip that ends at 3.75 - 2.6 = 1.15 mm, the lip's own inner corner radius.
      const r0 = Math.max(MIN_COMPARTMENT_RADIUS_MM, BIN_CORNER_RADIUS_MM - p.wallMm);
      const both = (z: number) => Math.max(...[0, 1, 2, 3].map((k) => Math.min(inset(k, z), inset((k + 1) % 4, z))));
      const radius = (z: number) => {
        const w = cw - inset(0, z) - inset(2, z);
        const h = ch - inset(1, z) - inset(3, z);
        return Math.max(0, Math.min(r0 - both(z), w / 2, h / 2));
      };
      const section = (z: number) => rrFromSides(x0 + inset(0, z), y0 + inset(1, z), x1 - inset(2, z), y1 - inset(3, z), radius(z));
      // breakpoints: floor, every ramp start inside (floor, H), top face
      const zs = [...new Set([zf, ...d.filter((v) => v > 0).map((v) => Math.min(H, Math.max(zf, H - v))), H])].sort((a, b) => a - b);
      let k = 0;
      while (k + 1 < zs.length) {
        const za = zs[k]!;
        const zb = zs[k + 1]!;
        const sa = section(za);
        const sb = section(zb);
        const same = sa.cx === sb.cx && sa.cy === sb.cy && sa.w === sb.w && sa.h === sb.h && sa.r === sb.r;
        if (zb - za > 1e-9) {
          if (same) ops.push({ type: 'prism', mode: 'cut', profile: sa, z0: za, z1: zb });
          else ops.push({ type: 'loft', mode: 'cut', bottom: sa, top: sb, z0: za, z1: zb });
        }
        k++;
      }
      ops.push({ type: 'prism', mode: 'cut', profile: section(H), z0: H, z1: g.cutTopZ });
    }
  }
  // merge a leading prism with the top prism when nothing ramps (one prism per compartment)
  return mergeStackedPrisms(ops);
}

/** Merge consecutive cut prisms of identical profile that stack exactly (z1 of one = z0 of the next). */
function mergeStackedPrisms(ops: PlanOp[]): PlanOp[] {
  const out: PlanOp[] = [];
  for (const op of ops) {
    const last = out[out.length - 1];
    if (
      last &&
      last.type === 'prism' &&
      op.type === 'prism' &&
      !last.shearMm &&
      !op.shearMm &&
      last.z1 === op.z0 &&
      JSON.stringify(last.profile) === JSON.stringify(op.profile)
    ) {
      out[out.length - 1] = { ...last, z1: op.z1 };
    } else out.push(op);
  }
  return out;
}

/** Compartment opening size (x, y) at the floor, for tests and UI. */
export function compartmentSize(p: StandardBinParams, W: number, D: number): { w: number; h: number } {
  return {
    w: (W - 2 * p.wallMm - (p.compartmentsX - 1) * p.dividerMm) / p.compartmentsX,
    h: (D - 2 * p.wallMm - (p.compartmentsY - 1) * p.dividerMm) / p.compartmentsY,
  };
}
