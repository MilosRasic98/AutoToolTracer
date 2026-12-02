/**
 * OpenCascade execution of a BinPiece's PlanOps (raw kernel API, every object freed).
 *
 * - Profiles -> exact planar faces: rounded rect = lines + tangent arcs, circle = full circle,
 *   smooth polygon = fitted B-spline(s) from ./splineFit (with its own fallbacks), plain polygon =
 *   polyline; holes become inner wires.
 * - prism = BRepPrimAPI_MakePrism of the face along (0, 0, h), or along the slanted vector
 *   (sx, sy, h) for a sheared prism (`shearMm`): an exact oblique prism (planar caps, side faces
 *   are surfaces of linear extrusion along the slanted direction).
 *   loft = ruled BRepOffsetAPI_ThruSections.
 * - Consecutive ops of the same mode are executed as ONE multi-argument boolean
 *   (BRepAlgoAPI_Fuse / BRepAlgoAPI_Cut with SetArguments + SetTools), then
 *   ShapeUpgrade_UnifySameDomain merges coplanar / co-cylindrical faces.
 */
import type {
  OpenCascadeInstance,
  TopoDS_Edge,
  TopoDS_Face,
  TopoDS_Shape,
  TopoDS_Wire,
} from 'replicad-opencascadejs';
import { profileToPoly } from '@/core/geometry2d';
import type { BinPiece, PlanOp, Profile2D, RoundedRectProfile, Vec2 } from '@/core/types';
import {
  cleanRing,
  evalSpline,
  fitSmoothRing,
  polylineFit,
  polylinesSimpleAndDisjoint,
  sampleRingFit,
  SAG_CAP_MM,
  type BSpline2,
  type FitLevel,
  type RingFit,
} from './splineFit';

type OC = OpenCascadeInstance;

interface Deletable {
  delete(): void;
}

/** Collects kernel objects and deletes them in reverse order. */
export class Bag {
  private items: Deletable[] = [];
  add<T extends Deletable>(x: T): T {
    this.items.push(x);
    return x;
  }
  /** Remove x from the bag without deleting it (ownership moves to the caller). */
  release<T extends Deletable>(x: T): T {
    const i = this.items.lastIndexOf(x);
    if (i >= 0) this.items.splice(i, 1);
    return x;
  }
  free(): void {
    for (let i = this.items.length - 1; i >= 0; i--) {
      try {
        this.items[i]!.delete();
      } catch {
        /* already deleted */
      }
    }
    this.items = [];
  }
}

export interface PieceBuildOptions {
  /** spline acceptance tolerance (mm), default 0.03 */
  fitTolMm?: number;
  /** highest fit level allowed for smooth polygons (fallback / testing) */
  maxFitLevel?: FitLevel;
  /**
   * Use the BOP "glue shift" option for the first add run (about 2x faster fuse; only valid when
   * the solids merely touch). Default 'auto': on when the ops' bounding boxes only touch (true for
   * Gridfinity feet + body); if a glued attempt fails it is retried without glue.
   */
  glueAdds?: boolean | 'auto';
  /** split fitted B-splines into edges of about this many knot spans (0 = never; default 64) */
  chunkSpans?: number;
  /** cut the fixed features (lip, holes) and the tool cutouts as two batches (default true) */
  splitCuts?: boolean;
  /** unify same-domain faces (default true) */
  unify?: boolean;
  onStage?: (stage: string, fraction: number) => void;
}

export interface ProfileFitInfo {
  opIndex: number;
  ring: 'outer' | `hole${number}`;
  /** false for plain (smooth: false) polygons, which are always polylines */
  smooth: boolean;
  points: number;
  level: FitLevel;
  segments: number;
  poles: number;
  vertexDeviationMm: number;
  polygonDeviationMm: number;
  notes: string[];
}

export interface ShapeStats {
  solids: number;
  valid: boolean;
  volumeMm3: number;
  faceCount: number;
  bbox: { min: [number, number, number]; max: [number, number, number] };
}

export interface PieceBuildResult {
  /** the single solid (owned by the caller; delete it) */
  solid: TopoDS_Shape;
  stats: ShapeStats;
  fits: ProfileFitInfo[];
  /** worst fit level actually used by a smooth polygon profile ('spline' if there is none) */
  levelUsed: FitLevel;
  warnings: string[];
  timingsMs: Record<string, number>;
}

// ------------------------------------------------------------------------------------------
// Edges / wires / faces
// ------------------------------------------------------------------------------------------

function pnt(oc: OC, bag: Bag, x: number, y: number, z: number) {
  return bag.add(new oc.gp_Pnt(x, y, z));
}

function lineEdge(oc: OC, bag: Bag, a: Vec2, b: Vec2, z: number): TopoDS_Edge {
  const mk = bag.add(new oc.BRepBuilderAPI_MakeEdge(pnt(oc, bag, a.x, a.y, z), pnt(oc, bag, b.x, b.y, z)));
  if (!mk.IsDone()) throw new Error('line edge failed');
  return bag.add(mk.Edge());
}

/** CCW arc (about +Z) of the circle centre c, radius r, from a to b. */
function arcEdge(oc: OC, bag: Bag, c: Vec2, r: number, a: Vec2, b: Vec2, z: number): TopoDS_Edge {
  const ax = bag.add(new oc.gp_Ax2(pnt(oc, bag, c.x, c.y, z), bag.add(new oc.gp_Dir(0, 0, 1))));
  const circ = bag.add(new oc.gp_Circ(ax, r));
  const mk = bag.add(new oc.BRepBuilderAPI_MakeEdge(circ, pnt(oc, bag, a.x, a.y, z), pnt(oc, bag, b.x, b.y, z)));
  if (!mk.IsDone()) throw new Error('arc edge failed');
  return bag.add(mk.Edge());
}

function circleEdge(oc: OC, bag: Bag, c: Vec2, r: number, z: number): TopoDS_Edge {
  const ax = bag.add(new oc.gp_Ax2(pnt(oc, bag, c.x, c.y, z), bag.add(new oc.gp_Dir(0, 0, 1))));
  const circ = bag.add(new oc.gp_Circ(ax, r));
  const mk = bag.add(new oc.BRepBuilderAPI_MakeEdge(circ));
  if (!mk.IsDone()) throw new Error('circle edge failed');
  return bag.add(mk.Edge());
}

/**
 * OCC periodic B-spline pole k (0-based) corresponds to our pole (k + PERIODIC_POLE_SHIFT) mod M.
 * Verified at runtime against our evaluator (see bsplineEdge).
 */
const PERIODIC_POLE_SHIFT = -3;

export const DEFAULT_CHUNK_SPANS = 64;

/**
 * B-spline -> edge(s). With `chunkSpans` > 0 a long curve is split (exactly, at knots, via
 * Geom_BSplineCurve.Segment) into pieces of about that many spans: identical C2 geometry, but
 * several smaller wall faces, which makes later booleans much cheaper (bounding-box filtering
 * skips the faces far from a tool; surface-surface intersection cost grows with the span count).
 */
function bsplineEdges(oc: OC, bag: Bag, s: BSpline2, z: number, chunkSpans: number): TopoDS_Edge[] {
  const M = s.poles.length;
  const tryShift = (shift: number) => {
    const poles = bag.add(new oc.NCollection_Array1_gp_Pnt(1, M));
    for (let k = 0; k < M; k++) {
      const p = s.poles[s.periodic ? (((k + shift) % M) + M) % M : k]!;
      poles.SetValue(k + 1, pnt(oc, bag, p.x, p.y, z));
    }
    let nk: number;
    let knotVals: number[];
    let mults: number[];
    if (s.periodic) {
      knotVals = [...s.knots, s.knots[0]! + s.period];
      mults = knotVals.map(() => 1);
    } else {
      knotVals = s.knots;
      mults = knotVals.map((_, i) => (i === 0 || i === knotVals.length - 1 ? 4 : 1));
    }
    nk = knotVals.length;
    const knots = bag.add(new oc.NCollection_Array1_double(1, nk));
    const mu = bag.add(new oc.NCollection_Array1_int(1, nk));
    for (let i = 0; i < nk; i++) {
      knots.SetValue(i + 1, knotVals[i]!);
      mu.SetValue(i + 1, mults[i]!);
    }
    return bag.add(new oc.Geom_BSplineCurve(poles, knots, mu, 3, s.periodic));
  };
  const matches = (curve: InstanceType<OC['Geom_BSplineCurve']>) => {
    const [a, b] = s.periodic ? [s.knots[0]!, s.knots[0]! + s.period] : [s.knots[0]!, s.knots[s.knots.length - 1]!];
    for (let k = 0; k < 7; k++) {
      const t = a + ((b - a) * (k + 0.3)) / 7;
      const q = bag.add(curve.Value(t));
      const p = evalSpline(s, t);
      if (Math.hypot(q.X() - p.x, q.Y() - p.y) > 1e-6 || Math.abs(q.Z() - z) > 1e-9) return false;
    }
    return true;
  };
  let curve = tryShift(PERIODIC_POLE_SHIFT);
  if (!matches(curve)) {
    let found = false;
    if (s.periodic) {
      for (const shift of [-3, -2, -1, 1, 2, 3]) {
        curve = tryShift(PERIODIC_POLE_SHIFT + shift);
        if (matches(curve)) {
          found = true;
          break;
        }
      }
    }
    if (!found) throw new Error('B-spline conversion mismatch');
  }
  const knotVals = s.periodic ? [...s.knots, s.knots[0]! + s.period] : s.knots;
  const nSpans = knotVals.length - 1;
  const pieces = chunkSpans > 0 ? Math.ceil(nSpans / chunkSpans) : 1;
  const curves: InstanceType<OC['Geom_BSplineCurve']>[] = [];
  if (pieces <= 1) curves.push(curve);
  else {
    for (let i = 0; i < pieces; i++) {
      const a = knotVals[Math.round((i * nSpans) / pieces)]!;
      const b = knotVals[Math.round(((i + 1) * nSpans) / pieces)]!;
      const c = bag.add(new oc.Geom_BSplineCurve(curve));
      c.Segment(a, b, 1e-9);
      curves.push(c);
    }
  }
  return curves.map((c) => {
    const mk = bag.add(new oc.BRepBuilderAPI_MakeEdge(c));
    if (!mk.IsDone()) throw new Error('bspline edge failed');
    return bag.add(mk.Edge());
  });
}

function wireFromEdges(oc: OC, bag: Bag, edges: TopoDS_Edge[]): TopoDS_Wire {
  const mk = bag.add(new oc.BRepBuilderAPI_MakeWire());
  for (const e of edges) mk.Add(e);
  if (!mk.IsDone()) throw new Error('wire failed');
  return bag.add(mk.Wire());
}

function roundedRectEdges(oc: OC, bag: Bag, p: RoundedRectProfile, z: number): TopoDS_Edge[] {
  const hw = Math.abs(p.w) / 2;
  const hh = Math.abs(p.h) / 2;
  const r = Math.max(0, Math.min(p.r, hw, hh));
  const th = (p.rotationDeg * Math.PI) / 180;
  const c = Math.cos(th);
  const s = Math.sin(th);
  const T = (x: number, y: number): Vec2 => ({ x: p.cx + x * c - y * s, y: p.cy + x * s + y * c });
  const eps = 1e-7;
  if (r <= eps) {
    const q = [T(-hw, -hh), T(hw, -hh), T(hw, hh), T(-hw, hh)];
    return q.map((a, i) => lineEdge(oc, bag, a, q[(i + 1) % 4]!, z));
  }
  const edges: TopoDS_Edge[] = [];
  const line = (x0: number, y0: number, x1: number, y1: number) => {
    if (Math.hypot(x1 - x0, y1 - y0) > eps) edges.push(lineEdge(oc, bag, T(x0, y0), T(x1, y1), z));
  };
  const arc = (cx: number, cy: number, x0: number, y0: number, x1: number, y1: number) =>
    edges.push(arcEdge(oc, bag, T(cx, cy), r, T(x0, y0), T(x1, y1), z));
  // CCW, starting with the bottom side (matching corners for lofts)
  line(-hw + r, -hh, hw - r, -hh);
  arc(hw - r, -hh + r, hw - r, -hh, hw, -hh + r);
  line(hw, -hh + r, hw, hh - r);
  arc(hw - r, hh - r, hw, hh - r, hw - r, hh);
  line(hw - r, hh, -hw + r, hh);
  arc(-hw + r, hh - r, -hw + r, hh, -hw, hh - r);
  line(-hw, hh - r, -hw, -hh + r);
  arc(-hw + r, -hh + r, -hw, -hh + r, -hw + r, -hh);
  return edges;
}

function fitEdges(oc: OC, bag: Bag, fit: RingFit, z: number, chunkSpans: number): TopoDS_Edge[] {
  return fit.segments.flatMap((seg) => (seg.kind === 'line' ? [lineEdge(oc, bag, seg.a, seg.b, z)] : bsplineEdges(oc, bag, seg, z, chunkSpans)));
}

function signedArea(pts: Vec2[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    a += p.x * q.y - q.x * p.y;
  }
  return a / 2;
}

export interface PolygonFits {
  outer: RingFit;
  holes: RingFit[];
}

/** Fit all rings of a polygon profile at the given level cap; rings checked to be disjoint. */
function fitPolygon(profile: Extract<Profile2D, { kind: 'polygon' }>, tol: number, maxLevel: FitLevel): PolygonFits {
  const poly = profileToPoly(profile);
  const fitRing = (ring: Vec2[]) =>
    profile.smooth && maxLevel !== 'polyline' ? fitSmoothRing(ring, { tolMm: tol, maxLevel }) : polylineFit(cleanRing(ring));
  let fits: PolygonFits = { outer: fitRing(poly.outer), holes: poly.holes.map(fitRing) };
  if (poly.holes.length > 0 && [fits.outer, ...fits.holes].some((f) => f.level !== 'polyline')) {
    const rings = [fits.outer, ...fits.holes].map((f) => sampleRingFit(f));
    if (!polylinesSimpleAndDisjoint(rings)) {
      const note = 'rings intersect after fitting; using polylines';
      fits = {
        outer: polylineFit(cleanRing(poly.outer), [note]),
        holes: poly.holes.map((h) => polylineFit(cleanRing(h), [note])),
      };
    }
  }
  return fits;
}

function faceFromWires(oc: OC, bag: Bag, outer: TopoDS_Wire, holes: TopoDS_Wire[]): TopoDS_Face {
  const mk = bag.add(new oc.BRepBuilderAPI_MakeFace(outer, true));
  for (const h of holes) mk.Add(h);
  if (!mk.IsDone()) throw new Error('face failed');
  return bag.add(mk.Face());
}

function faceArea(oc: OC, bag: Bag, face: TopoDS_Shape): number {
  const props = bag.add(new oc.GProp_GProps());
  // NB: the fixed-order overload is badly wrong for B-spline boundaries with many spans
  oc.BRepGProp.SurfaceProperties(face, props, 1e-7, false);
  return props.Mass();
}

function isValid(oc: OC, bag: Bag, s: TopoDS_Shape): boolean {
  return bag.add(new oc.BRepCheck_Analyzer(s, true, false, false)).IsValid();
}

interface ProfileFaceResult {
  face: TopoDS_Face;
  fits?: PolygonFits;
}

export function profileFace(
  oc: OC,
  bag: Bag,
  profile: Profile2D,
  z: number,
  tol: number,
  maxLevel: FitLevel,
  cache: Map<Profile2D, PolygonFits>,
  chunkSpans = DEFAULT_CHUNK_SPANS,
): ProfileFaceResult {
  if (profile.kind === 'roundedRect') return { face: faceFromWires(oc, bag, wireFromEdges(oc, bag, roundedRectEdges(oc, bag, profile, z)), []) };
  if (profile.kind === 'circle') return { face: faceFromWires(oc, bag, wireFromEdges(oc, bag, [circleEdge(oc, bag, { x: profile.cx, y: profile.cy }, profile.r, z)]), []) };
  let fits = cache.get(profile);
  if (!fits) {
    fits = fitPolygon(profile, tol, maxLevel);
    cache.set(profile, fits);
  }
  const build = (f: PolygonFits) =>
    faceFromWires(oc, bag, wireFromEdges(oc, bag, fitEdges(oc, bag, f.outer, z, chunkSpans)), f.holes.map((h) => wireFromEdges(oc, bag, fitEdges(oc, bag, h, z, chunkSpans))));
  // Reference: the INPUT polygon. A curve that stays within the fit tolerance (+ sagitta cap) of
  // the polygon can change the area by at most perimeter * that distance.
  const input = profileToPoly(profile);
  const rings = [input.outer, ...input.holes];
  const inputArea = Math.abs(signedArea(input.outer)) - input.holes.reduce((a, h) => a + Math.abs(signedArea(h)), 0);
  const perimeter = rings.reduce((a, r) => a + r.reduce((q, p, i) => q + Math.hypot(r[(i + 1) % r.length]!.x - p.x, r[(i + 1) % r.length]!.y - p.y), 0), 0);
  const areaTol = perimeter * (tol + SAG_CAP_MM) + 1e-6 * Math.max(1, inputArea);
  /** null if fine, else the reason */
  const check = (face: TopoDS_Face): string | null => {
    if (!isValid(oc, bag, face)) return 'face invalid';
    const got = faceArea(oc, bag, face);
    if (Math.abs(got - inputArea) > areaTol) return `face area ${got.toFixed(3)} differs from the input polygon area ${inputArea.toFixed(3)}`;
    return null;
  };
  let face: TopoDS_Face | null = null;
  let reason = '';
  try {
    face = build(fits);
    const r = check(face);
    if (r) {
      reason = r;
      face = null;
    }
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
    face = null;
  }
  if (!face) {
    const poly = profileToPoly(profile);
    const note = `OCC face from fitted curves rejected (${reason}); using polylines`;
    fits = { outer: polylineFit(cleanRing(poly.outer), [note]), holes: poly.holes.map((h) => polylineFit(cleanRing(h), [note])) };
    cache.set(profile, fits);
    face = build(fits);
  }
  return { face, fits };
}

// ------------------------------------------------------------------------------------------
// Solids for ops
// ------------------------------------------------------------------------------------------

function prismSolid(oc: OC, bag: Bag, face: TopoDS_Face, h: number, shear?: Vec2): TopoDS_Shape {
  const sx = shear?.x ?? 0;
  const sy = shear?.y ?? 0;
  if (!Number.isFinite(sx) || !Number.isFinite(sy)) throw new Error('non-finite prism shear');
  const mk = bag.add(new oc.BRepPrimAPI_MakePrism(face, bag.add(new oc.gp_Vec(sx, sy, h)), false, true));
  if (!mk.IsDone()) throw new Error('prism failed');
  return bag.add(mk.Shape());
}

/** Shrink applied to the radius of a stadium / circle-like rounded rect in a loft whose other end
 *  has a different edge structure, so that both wires have 4 lines + 4 arcs (geometric change
 *  <= this value, far below print and CAD tolerances). */
const LOFT_DEGENERATE_EPS = 5e-4;

function clampedR(p: RoundedRectProfile): number {
  return Math.max(0, Math.min(p.r, Math.abs(p.w) / 2, Math.abs(p.h) / 2));
}

/** Which straight sides vanish: [bottom/top (along w), left/right (along h)]. */
function vanishingSides(p: RoundedRectProfile): [boolean, boolean] {
  const r = clampedR(p);
  return [Math.abs(p.w) - 2 * r <= 1e-7, Math.abs(p.h) - 2 * r <= 1e-7];
}

function rrArea(w: number, h: number, r: number): number {
  return w * h - (4 - Math.PI) * r * r;
}

function loftSolid(oc: OC, bag: Bag, op: Extract<PlanOp, { type: 'loft' }>): TopoDS_Shape {
  let b = op.bottom;
  let t = op.top;
  const vb = vanishingSides(b);
  const vt = vanishingSides(t);
  if (vb[0] !== vt[0] || vb[1] !== vt[1]) {
    if (vb[0] || vb[1]) b = { ...b, r: clampedR(b) - LOFT_DEGENERATE_EPS };
    if (vt[0] || vt[1]) t = { ...t, r: clampedR(t) - LOFT_DEGENERATE_EPS };
  }
  const w0 = wireFromEdges(oc, bag, roundedRectEdges(oc, bag, b, op.z0));
  const w1 = wireFromEdges(oc, bag, roundedRectEdges(oc, bag, t, op.z1));
  const mk = bag.add(new oc.BRepOffsetAPI_ThruSections(true, true, 1e-6));
  mk.AddWire(w0);
  mk.AddWire(w1);
  mk.CheckCompatibility(false);
  mk.Build(bag.add(new oc.Message_ProgressRange()));
  if (!mk.IsDone()) throw new Error('loft failed');
  const solid = bag.add(mk.Shape());
  // Verify: a valid solid whose volume matches the ruled interpolation of the two rounded rects
  // (exact by Simpson's rule: the section area is quadratic in z). Only checkable when both ends
  // share the rotation (otherwise the loft is twisted and not a convex hull anyway).
  const props = bag.add(new oc.GProp_GProps());
  oc.BRepGProp.VolumePropertiesGK(solid, props, 1e-7, false, true, false, false, false);
  const vol = props.Mass();
  if (!isValid(oc, bag, solid) || !(vol > 0)) throw new Error('loft produced an invalid solid');
  if (Math.abs(b.rotationDeg - t.rotationDeg) < 1e-9) {
    const area = (u: number) =>
      rrArea(
        Math.abs(b.w) + (Math.abs(t.w) - Math.abs(b.w)) * u,
        Math.abs(b.h) + (Math.abs(t.h) - Math.abs(b.h)) * u,
        clampedR(b) + (clampedR(t) - clampedR(b)) * u,
      );
    const expected = ((op.z1 - op.z0) / 6) * (area(0) + 4 * area(0.5) + area(1));
    if (Math.abs(vol - expected) > 1e-4 * expected + 1e-6) {
      throw new Error(`loft volume ${vol.toFixed(4)} != expected ${expected.toFixed(4)}`);
    }
  }
  return solid;
}

// ------------------------------------------------------------------------------------------
// Booleans + analysis
// ------------------------------------------------------------------------------------------

function boolRun(
  oc: OC,
  bag: Bag,
  mode: 'add' | 'cut',
  base: TopoDS_Shape,
  tools: TopoDS_Shape[],
  glue: boolean,
): TopoDS_Shape {
  const op = bag.add(mode === 'add' ? new oc.BRepAlgoAPI_Fuse() : new oc.BRepAlgoAPI_Cut());
  const args = bag.add(new oc.NCollection_List_TopoDS_Shape());
  bag.add(args.Append(base)); // Append returns a wrapper of the stored item: free it too
  const tl = bag.add(new oc.NCollection_List_TopoDS_Shape());
  for (const t of tools) bag.add(tl.Append(t));
  op.SetArguments(args);
  op.SetTools(tl);
  op.SetRunParallel(false);
  if (glue) op.SetGlue(oc.BOPAlgo_GlueEnum.BOPAlgo_GlueShift);
  op.Build(bag.add(new oc.Message_ProgressRange()));
  if (op.HasErrors() || !op.IsDone()) throw new Error(`boolean ${mode} failed`);
  return bag.add(op.Shape());
}

function unify(oc: OC, bag: Bag, s: TopoDS_Shape): TopoDS_Shape {
  const u = bag.add(new oc.ShapeUpgrade_UnifySameDomain(s, true, true, false));
  u.AllowInternalEdges(false);
  u.Build();
  return bag.add(u.Shape());
}

function subShapes(oc: OC, bag: Bag, s: TopoDS_Shape, kind: 'TopAbs_SOLID' | 'TopAbs_FACE'): TopoDS_Shape[] {
  const out: TopoDS_Shape[] = [];
  const ex = bag.add(new oc.TopExp_Explorer(s, oc.TopAbs_ShapeEnum[kind], oc.TopAbs_ShapeEnum.TopAbs_SHAPE));
  for (; ex.More(); ex.Next()) out.push(bag.add(ex.Current()));
  return out;
}

export function shapeStats(oc: OC, s: TopoDS_Shape): ShapeStats {
  const bag = new Bag();
  try {
    const solids = subShapes(oc, bag, s, 'TopAbs_SOLID').length;
    const faceCount = subShapes(oc, bag, s, 'TopAbs_FACE').length;
    const valid = isValid(oc, bag, s);
    const props = bag.add(new oc.GProp_GProps());
    // Gauss-Kronrod per knot span: the fixed-order VolumeProperties overload is off by >10 % on
    // prisms of B-splines with many spans.
    oc.BRepGProp.VolumePropertiesGK(s, props, 1e-6, false, true, false, false, false);
    const box = bag.add(new oc.Bnd_Box());
    oc.BRepBndLib.AddOptimal(s, box, false, false);
    return {
      solids,
      valid,
      volumeMm3: props.Mass(),
      faceCount,
      bbox: {
        min: [box.GetXMin(), box.GetYMin(), box.GetZMin()],
        max: [box.GetXMax(), box.GetYMax(), box.GetZMax()],
      },
    };
  } finally {
    bag.free();
  }
}

/** Translate a shape (copying geometry so the STEP has plain coordinates). Caller owns the result. */
export function translated(oc: OC, s: TopoDS_Shape, dx: number, dy: number, dz: number): TopoDS_Shape {
  const bag = new Bag();
  try {
    const tr = bag.add(new oc.gp_Trsf());
    tr.SetTranslation(bag.add(new oc.gp_Vec(dx, dy, dz)));
    const mk = bag.add(new oc.BRepBuilderAPI_Transform(s, tr, true, false));
    return mk.Shape();
  } finally {
    bag.free();
  }
}

// ------------------------------------------------------------------------------------------
// Piece
// ------------------------------------------------------------------------------------------

type Box3 = [number, number, number, number, number, number];

function opBox(op: PlanOp): Box3 {
  const tol = 0.01;
  const rings = op.type === 'loft' ? [profileToPoly(op.bottom, tol).outer, profileToPoly(op.top, tol).outer] : [profileToPoly(op.profile, tol).outer];
  // a sheared prism also covers its translated top section
  if (op.type === 'prism' && op.shearMm && (op.shearMm.x !== 0 || op.shearMm.y !== 0)) {
    const { x: sx, y: sy } = op.shearMm;
    rings.push(rings[0]!.map((p) => ({ x: p.x + sx, y: p.y + sy })));
  }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const r of rings)
    for (const p of r) {
      x0 = Math.min(x0, p.x);
      y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x);
      y1 = Math.max(y1, p.y);
    }
  // vertices lie on arcs (chord error <= tol) and fitted splines stay within 0.03 mm of the
  // polygon, so a small in-plane pad makes the box conservative; z ranges are exact
  const pad = 0.05;
  return [x0 - pad, y0 - pad, op.z0, x1 + pad, y1 + pad, op.z1];
}

/**
 * True if no two ops can overlap in volume: every pair of bounding boxes is either disjoint or
 * touches with zero thickness along z (stacked layers). Conservative; O(n^2) on ~100 ops.
 */
export function onlyTouching(ops: PlanOp[]): boolean {
  const boxes = ops.map(opBox);
  const eps = 1e-7;
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      const ox = Math.min(a[3], b[3]) - Math.max(a[0], b[0]);
      const oy = Math.min(a[4], b[4]) - Math.max(a[1], b[1]);
      const oz = Math.min(a[5], b[5]) - Math.max(a[2], b[2]);
      if (ox > 0 && oy > 0 && oz > eps) return false;
    }
  return true;
}

/**
 * Where to split a run of cut ops into two sequential cuts: before the first prism of a polygon
 * profile or the first sheared prism (the first tool / feature cutout in a buildBinPlan piece), if
 * there is at least one op before it.
 * Returns 0 for "no split". Purely a performance choice; the result is the same either way.
 */
export function cutSplitIndex(ops: PlanOp[], enabled = true): number {
  if (!enabled) return 0;
  // leaning (sheared) cuts are tool / feature cutouts too, whatever their profile
  const k = ops.findIndex((op) => op.type === 'prism' && (op.profile.kind === 'polygon' || !!op.shearMm));
  return k > 0 ? k : 0;
}

function buildAttempt(
  oc: OC,
  piece: BinPiece,
  opts: PieceBuildOptions,
  maxLevel: FitLevel,
  timings: Record<string, number>,
): { solid: TopoDS_Shape | null; stats: ShapeStats | null; fits: ProfileFitInfo[]; error?: string; usedGlue?: boolean; fatal?: boolean } {
  const bag = new Bag();
  const tol = opts.fitTolMm ?? 0.03;
  const stage = opts.onStage ?? (() => {});
  const cache = new Map<Profile2D, PolygonFits>();
  const fits: ProfileFitInfo[] = [];
  const now = () => performance.now();
  let usedGlue = false;
  try {
    // 1. op solids
    let t = now();
    const solids: { mode: 'add' | 'cut'; shape: TopoDS_Shape; op: PlanOp }[] = [];
    piece.ops.forEach((op, i) => {
      if (i % 8 === 0) stage(`Building solids (${i + 1}/${piece.ops.length})`, 0.4 * (i / piece.ops.length));
      if (op.type === 'loft') {
        solids.push({ mode: op.mode, shape: loftSolid(oc, bag, op), op });
        return;
      }
      if (!(op.z1 > op.z0)) return;
      const { face, fits: pf } = profileFace(oc, bag, op.profile, op.z0, tol, maxLevel, cache, opts.chunkSpans ?? DEFAULT_CHUNK_SPANS);
      if (pf && op.profile.kind === 'polygon') {
        const rings: [string, RingFit, number][] = [
          ['outer', pf.outer, op.profile.poly.outer.length],
          ...pf.holes.map((h, k): [string, RingFit, number] => [`hole${k}`, h, op.profile.kind === 'polygon' ? op.profile.poly.holes[k]!.length : 0]),
        ];
        for (const [name, f, n] of rings)
          fits.push({
            opIndex: i,
            ring: name as ProfileFitInfo['ring'],
            smooth: op.profile.kind === 'polygon' && op.profile.smooth,
            points: n,
            level: f.level,
            segments: f.segments.length,
            poles: f.poleCount,
            vertexDeviationMm: f.vertexDeviationMm,
            polygonDeviationMm: f.polygonDeviationMm,
            notes: f.notes,
          });
      }
      solids.push({ mode: op.mode, shape: prismSolid(oc, bag, face, op.z1 - op.z0, op.shearMm), op });
    });
    timings.solids = (timings.solids ?? 0) + now() - t;

    // 2. booleans, one per run of equal mode
    let result: TopoDS_Shape | null = null;
    let k = 0;
    while (k < solids.length) {
      const mode = solids[k]!.mode;
      const run: TopoDS_Shape[] = [];
      const runOps: PlanOp[] = [];
      while (k < solids.length && solids[k]!.mode === mode) {
        runOps.push(solids[k]!.op);
        run.push(solids[k++]!.shape);
      }
      t = now();
      if (mode === 'add') {
        stage(`Fusing ${run.length} solids`, 0.45);
        const glue = opts.glueAdds === undefined || opts.glueAdds === 'auto' ? onlyTouching(runOps) : opts.glueAdds;
        if (!result) {
          usedGlue = glue && run.length > 1;
          result = run.length === 1 ? run[0]! : boolRun(oc, bag, 'add', run[0]!, run.slice(1), glue);
        }
        else result = boolRun(oc, bag, 'add', result, run, false);
        timings.fuse = (timings.fuse ?? 0) + now() - t;
      } else if (result) {
        // Subtraction is order-independent (A - B - C = A - (B u C)), so any split of a cut run
        // is exact. A multi-tool cut also intersects the tools with EACH OTHER; the expensive pairs
        // are the tool cutouts against the stacking-lip cavity (which spans the whole bin). So the
        // fixed features of a buildBinPlan piece (lip cavity, magnet and screw holes: everything
        // before the first polygon prism) are cut first, the cutouts (pockets in polygon form and
        // the finger cutouts after them) second. 9.6 s -> 2.8 s on a real 5x5 with a lip.
        const split = cutSplitIndex(runOps, opts.splitCuts ?? true);
        const batches = split > 0 ? [run.slice(0, split), run.slice(split)] : [run];
        batches.forEach((batch, b) => {
          stage(batches.length > 1 ? (b === 0 ? `Cutting ${batch.length} fixed features` : `Cutting ${batch.length} pockets and finger cutouts`) : `Cutting ${batch.length} pockets and holes`, 0.6 + 0.1 * b);
          result = boolRun(oc, bag, 'cut', result!, batch, false);
        });
        timings.cut = (timings.cut ?? 0) + now() - t;
      }
    }
    if (!result) return { solid: null, stats: null, fits, error: 'piece has no add ops', usedGlue, fatal: true };

    // 3. merge same-domain faces
    if (opts.unify ?? true) {
      t = now();
      stage('Merging faces', 0.8);
      result = unify(oc, bag, result);
      timings.unify = (timings.unify ?? 0) + now() - t;
    }

    // 4. validate
    t = now();
    stage('Validating', 0.9);
    const solidsOut = subShapes(oc, bag, result, 'TopAbs_SOLID');
    if (solidsOut.length !== 1) {
      timings.validate = (timings.validate ?? 0) + now() - t;
      const msg =
        solidsOut.length > 1
          ? `the plan splits the piece into ${solidsOut.length} separate solids (a cut runs through the bin?)`
          : 'boolean result contains no solid';
      return { solid: null, stats: null, fits, error: msg, usedGlue, fatal: solidsOut.length > 1 };
    }
    const solid = solidsOut[0]!;
    const stats = shapeStats(oc, solid);
    timings.validate = (timings.validate ?? 0) + now() - t;
    if (!stats.valid) return { solid: null, stats, fits, error: 'shape checker reports an invalid solid', usedGlue };
    if (!(stats.volumeMm3 > 0)) return { solid: null, stats, fits, error: 'non-positive volume', usedGlue };
    bag.release(solid);
    return { solid, stats, fits, usedGlue };
  } catch (err) {
    return { solid: null, stats: null, fits, error: (err as Error).message ?? String(err), usedGlue };
  } finally {
    bag.free();
  }
}

/**
 * Execute a piece's ops (piece-local frame). Tries the requested fit level first and falls back
 * to lower levels (multi-spline, then polylines) if the resulting solid is not a single valid
 * solid. Throws if even the polyline version fails.
 */
export function buildPieceSolid(oc: OC, piece: BinPiece, opts: PieceBuildOptions = {}): PieceBuildResult {
  const levels: FitLevel[] = ['spline', 'multiSpline', 'polyline'];
  const hasSmooth = piece.ops.some((op) => op.type === 'prism' && op.profile.kind === 'polygon' && op.profile.smooth);
  const warnings: string[] = [];
  const timings: Record<string, number> = {};
  let glue = opts.glueAdds;
  let li = levels.indexOf(opts.maxFitLevel ?? 'spline');
  while (li < levels.length) {
    const level = levels[li]!;
    let res = buildAttempt(oc, piece, { ...opts, glueAdds: glue }, level, timings);
    if (!res.solid && res.usedGlue && !res.fatal) {
      // the glued fuse is the only optimisation that could be at fault: retry once without it
      warnings.push(`piece "${piece.name}" with ${level} profiles (glued fuse): ${res.error}`);
      glue = false;
      res = buildAttempt(oc, piece, { ...opts, glueAdds: false }, level, timings);
    }
    if (res.solid && res.stats) {
      const smooth = res.fits.filter((f) => f.smooth);
      const used = smooth.length ? levels[Math.max(...smooth.map((f) => levels.indexOf(f.level)))]! : 'spline';
      return { solid: res.solid, stats: res.stats, fits: res.fits, levelUsed: used, warnings, timingsMs: timings };
    }
    warnings.push(`piece "${piece.name}" with ${level} profiles: ${res.error}`);
    if (res.fatal || !hasSmooth) break; // retrying cannot change a property of the plan
    // Lowering the cap only changes something if a smooth profile is currently fitted above it.
    const smooth = res.fits.filter((f) => f.smooth);
    const best = smooth.length ? Math.min(...smooth.map((f) => levels.indexOf(f.level))) : li;
    li = Math.max(li + 1, best + 1);
  }
  throw new StepPlanError(`STEP: could not build a valid solid for piece "${piece.name}": ${warnings.join('; ')}`);
}

/** A deterministic failure caused by the plan (retrying or reloading the kernel will not help). */
export class StepPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StepPlanError';
  }
}
