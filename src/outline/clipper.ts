/**
 * Thin wrapper around clipper-lib working on MultiPoly in mm.
 *
 * Clipper works on integers: mm are scaled by SCALE (1 unit = 1 micrometre). In a y-up frame
 * Clipper's "positive orientation" is CCW, i.e. the same as our convention (outer CCW, holes CW),
 * so outputs converted through `treeToMultiPoly` follow the mm-frame winding convention.
 */
import ClipperLib from 'clipper-lib';
import type { MultiPoly, Poly, Ring } from '@/core/types';

export const SCALE = 1000;

export type Path = ClipperLib.Path;
export type Paths = ClipperLib.Paths;

const CT = ClipperLib.ClipType;
const PT = ClipperLib.PolyType;
const PFT = ClipperLib.PolyFillType;
const JT = ClipperLib.JoinType;
const ET = ClipperLib.EndType;

/** Default arc tolerance for round joins, mm (max chord error of generated arcs). */
export const DEFAULT_ARC_TOL_MM = 0.005;

/**
 * clipper-lib reports internal failures through `ClipperLib.Error`, which calls `alert()` (a modal
 * dialog in the browser, after which clipper carries on with garbage; a ReferenceError in Node).
 * Every clipper call in this module runs with it temporarily replaced by a plain `throw`, so callers
 * can catch and fall back. The global is restored afterwards (other modules are unaffected).
 */
export function guarded<T>(fn: () => T): T {
  const lib = ClipperLib as unknown as { Error: (m: string) => void };
  const prev = lib.Error;
  lib.Error = (m: string) => {
    throw new Error(`clipper: ${m}`);
  };
  try {
    return fn();
  } finally {
    lib.Error = prev;
  }
}

export function ringToPath(ring: Ring): Path {
  const out: Path = new Array(ring.length);
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i]!;
    out[i] = { X: Math.round(p.x * SCALE), Y: Math.round(p.y * SCALE) };
  }
  return out;
}

export function pathToRing(path: Path): Ring {
  const out: Ring = new Array(path.length);
  for (let i = 0; i < path.length; i++) {
    const p = path[i]!;
    out[i] = { x: p.X / SCALE, y: p.Y / SCALE };
  }
  return out;
}

/** All rings of a MultiPoly as clipper paths (orientation as given). */
export function multiPolyToPaths(mp: readonly Poly[]): Paths {
  const out: Paths = [];
  for (const poly of mp) {
    if (poly.outer.length >= 3) out.push(ringToPath(poly.outer));
    for (const h of poly.holes) if (h.length >= 3) out.push(ringToPath(h));
  }
  return out;
}

/** Signed area of a clipper path in mm^2 (positive = CCW). */
export function pathAreaMm2(path: Path): number {
  return ClipperLib.Clipper.Area(path) / (SCALE * SCALE);
}

/** Convert a PolyTree to a MultiPoly (outer CCW, holes CW; islands inside holes become separate polys). */
export function treeToMultiPoly(tree: ClipperLib.PolyTree): MultiPoly {
  const out: MultiPoly = [];
  const visitOuter = (node: ClipperLib.PolyNode): void => {
    const outerPath = node.Contour();
    if (outerPath.length < 3) return;
    const outer = pathToRing(outerPath);
    if (pathAreaMm2(outerPath) < 0) outer.reverse();
    const holes: Ring[] = [];
    for (const hole of node.Childs()) {
      const hp = hole.Contour();
      if (hp.length >= 3) {
        const h = pathToRing(hp);
        if (pathAreaMm2(hp) > 0) h.reverse();
        holes.push(h);
      }
      for (const island of hole.Childs()) visitOuter(island);
    }
    out.push({ outer, holes });
  };
  for (const node of tree.Childs()) visitOuter(node);
  return out;
}

/** Run a boolean op and return the result as paths. */
function clipPathsRaw(
  op: 'union' | 'difference' | 'intersection',
  subj: Paths,
  clip: Paths,
  fill: ClipperLib.PolyFillType = PFT.pftNonZero,
): Paths {
  const c = new ClipperLib.Clipper();
  if (subj.length) c.AddPaths(subj, PT.ptSubject, true);
  if (clip.length) c.AddPaths(clip, PT.ptClip, true);
  const sol: Paths = [];
  const ct = op === 'union' ? CT.ctUnion : op === 'difference' ? CT.ctDifference : CT.ctIntersection;
  c.Execute(ct, sol, fill, fill);
  return sol;
}

/** Run a boolean op and return a PolyTree-derived MultiPoly. */
function clipToMultiPolyRaw(
  op: 'union' | 'difference' | 'intersection',
  subj: Paths,
  clip: Paths,
  fill: ClipperLib.PolyFillType = PFT.pftNonZero,
): MultiPoly {
  const c = new ClipperLib.Clipper();
  c.StrictlySimple = true;
  if (subj.length) c.AddPaths(subj, PT.ptSubject, true);
  if (clip.length) c.AddPaths(clip, PT.ptClip, true);
  const tree = new ClipperLib.PolyTree();
  const ct = op === 'union' ? CT.ctUnion : op === 'difference' ? CT.ctDifference : CT.ctIntersection;
  c.Execute(ct, tree, fill, fill);
  return treeToMultiPoly(tree);
}

/**
 * Offset of closed paths (outer positive, holes negative orientation). Round joins by default;
 * 'miter' (limit 2) adds no arc vertices and still contains the round offset.
 */
function offsetPathsRaw(
  paths: Paths,
  deltaMm: number,
  arcTolMm: number = DEFAULT_ARC_TOL_MM,
  join: 'round' | 'miter' = 'round',
): Paths {
  if (paths.length === 0) return [];
  if (deltaMm === 0) return clipPaths('union', paths, []);
  const co = new ClipperLib.ClipperOffset(2, Math.max(1, arcTolMm * SCALE));
  co.AddPaths(paths, join === 'round' ? JT.jtRound : JT.jtMiter, ET.etClosedPolygon);
  const sol: Paths = [];
  co.Execute(sol, deltaMm * SCALE);
  return sol;
}

/** Round offset of closed rings treated as closed LINES (a band around each ring; keeps zero-area spikes). */
function offsetLinePathsRaw(paths: Paths, deltaMm: number, arcTolMm: number = DEFAULT_ARC_TOL_MM): Paths {
  if (paths.length === 0 || !(deltaMm > 0)) return [];
  const co = new ClipperLib.ClipperOffset(2, Math.max(1, arcTolMm * SCALE));
  co.AddPaths(paths, JT.jtRound, ET.etClosedLine);
  const sol: Paths = [];
  co.Execute(sol, deltaMm * SCALE);
  return sol;
}

/** Round offset of open paths (a band of half-width delta around each, round ends). */
function offsetOpenPathsRaw(paths: Paths, deltaMm: number, arcTolMm: number = DEFAULT_ARC_TOL_MM): Paths {
  if (paths.length === 0 || !(deltaMm > 0)) return [];
  const co = new ClipperLib.ClipperOffset(2, Math.max(1, arcTolMm * SCALE));
  co.AddPaths(paths, JT.jtRound, ET.etOpenRound);
  const sol: Paths = [];
  co.Execute(sol, deltaMm * SCALE);
  return sol;
}

// ---- public, error-guarded entry points ----

export function clipPaths(...args: Parameters<typeof clipPathsRaw>): ReturnType<typeof clipPathsRaw> {
  return guarded(() => clipPathsRaw(...args));
}

export function clipToMultiPoly(...args: Parameters<typeof clipToMultiPolyRaw>): ReturnType<typeof clipToMultiPolyRaw> {
  return guarded(() => clipToMultiPolyRaw(...args));
}

export function offsetPaths(...args: Parameters<typeof offsetPathsRaw>): ReturnType<typeof offsetPathsRaw> {
  return guarded(() => offsetPathsRaw(...args));
}


export function offsetLinePaths(...args: Parameters<typeof offsetLinePathsRaw>): ReturnType<typeof offsetLinePathsRaw> {
  return guarded(() => offsetLinePathsRaw(...args));
}

export function offsetOpenPaths(...args: Parameters<typeof offsetOpenPathsRaw>): ReturnType<typeof offsetOpenPathsRaw> {
  return guarded(() => offsetOpenPathsRaw(...args));
}

/**
 * Remove degenerate micro-geometry from paths: vertices within `distMm` of a neighbour or of the
 * line through their neighbours (this includes tiny back-steps / zero-width zigzags that clipper's
 * round offsets occasionally emit at nearly straight concave joins).
 */
export function cleanPaths(paths: Paths, distMm: number): Paths {
  return ClipperLib.Clipper.CleanPolygons(paths, distMm * SCALE).filter((p) => p.length >= 3);
}

/** Total signed area (mm^2) of a set of paths (holes count negative). */
export function pathsAreaMm2(paths: Paths): number {
  let a = 0;
  for (const p of paths) a += pathAreaMm2(p);
  return a;
}

export const FILL = PFT;
