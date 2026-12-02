/**
 * Shared helpers for the end-to-end integration tests (photo pixels -> exported bytes).
 *
 * Everything that the app itself does is done through the app's own pure glue functions
 * (relinkTools / arrangeAndFit / derive / assembleMeshExports / stepExportFile); the helpers in
 * this file only READ the results back: an STL / 3MF parser, a vertical ray caster over a triangle
 * soup, a 2-manifold check, and point classification against the solids of an exported STEP file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import type { OpenCascadeInstance, TopoDS_Shape } from 'replicad-opencascadejs';
import { computeCalibration } from '@/vision/calibration';
import { analyzePhoto } from '@/vision';
import { DEFAULT_SEG_PARAMS } from '@/core/defaults';
import { applyAffine, composeAffine, distancePointToRing, placementToAffine, pointInRing, scaling } from '@/core/geometry2d';
import type { Affine, BinPiece, BinPlan, BinSpec, Calibration, DetectedBlob, MeshData, PhotoAnalysis, Placement, RgbaImage, ToolItem, Vec2 } from '@/core/types';
import { loadOpenCascade } from '@/core/wasm/loadOpenCascade';
import { meshPiece } from '@/cad/mesh';
import { buildStepDetailed, type StepResult } from '@/cad/step';
import { Bag } from '@/cad/step/occ';
import { fitBinToTools, type LayoutIssue } from '@/layout';
import { derive } from '@/state/derived';
import { assembleMeshExports, stepExportFile, type ExportFile } from '@/state/exportFiles';
import { relinkTools } from '@/state/relink';
import { loadRgbaImage, PROJECT_ROOT, SAMPLE_PHOTO_PATH } from '../helpers/images';

/** Same options as `EXPORT_MESH_OPTS` in src/ui/export/ExportDialog.tsx (a .tsx UI module; not imported here). */
export const EXPORT_MESH_OPTS = { tolMm: 0.01, polygonTolMm: 0 };

export const SAMPLES_OUT_DIR = path.join(PROJECT_ROOT, 'samples', 'output');
export const WRITE_SAMPLES = process.env.GTT_WRITE_SAMPLES === '1';
/** Heavier sweeps (more parameter combinations, more STEP probes) only with GTT_INTEGRATION_FULL=1. */
export const FULL = process.env.GTT_INTEGRATION_FULL === '1';

export const PHOTO_ID = 'photo-1';

// ------------------------------------------------------------------------------------------
// photo -> tool, exactly like the app (state/actions.ts syncPhoto -> relinkTools -> makeToolFromBlob)
// ------------------------------------------------------------------------------------------

let samplePromise: Promise<{ img: RgbaImage; analysis: PhotoAnalysis; ms: number }> | null = null;

/** Decode + analyse the bundled sample photo once per test file (default segmentation params). */
export function analyseSample(): Promise<{ img: RgbaImage; analysis: PhotoAnalysis; ms: number }> {
  if (!samplePromise) {
    samplePromise = (async () => {
      const img = loadRgbaImage(SAMPLE_PHOTO_PATH);
      const t0 = performance.now();
      const analysis = await analyzePhoto(img, { ...DEFAULT_SEG_PARAMS }, []);
      return { img, analysis, ms: performance.now() - t0 };
    })();
  }
  return samplePromise;
}

let idCounter = 0;
export const newId = (): string => `id-${++idCounter}`;

export interface SampleTool {
  tool: ToolItem;
  blob: DetectedBlob;
  calibration: Calibration;
}

/** The tool the app creates for the sample photo's single tool blob, calibrated with `coinMm`. */
export function sampleTool(analysis: PhotoAnalysis, coinMm = 26): SampleTool {
  if (!analysis.coin) throw new Error('no coin');
  const calibration = computeCalibration(analysis.coin.ellipse, coinMm);
  const res = relinkTools({ photoId: PHOTO_ID, tools: [], analysis, calibration, excluded: [], newId });
  if (res.tools.length !== 1) throw new Error(`expected exactly one tool, got ${res.tools.length}`);
  const tool = res.tools[0]!;
  const blob = analysis.blobs.find((b) => b.id === tool.blobId)!;
  return { tool, blob, calibration };
}

/** photo px -> bin frame for a placed tool. `mirror` injects a deliberate error (negative controls). */
export function pxToBin(tool: ToolItem, placement: Placement = tool.placement!, wrong?: 'mirrorX' | 'mirrorY' | 'noFlip'): Affine {
  let local: Affine = tool.pxToLocal;
  if (wrong === 'mirrorX') local = composeAffine(scaling(-1, 1), local);
  if (wrong === 'mirrorY') local = composeAffine(scaling(1, -1), local);
  const p = wrong === 'noFlip' ? { ...placement, flipped: !placement.flipped } : placement;
  return composeAffine(placementToAffine(p), local);
}

// ------------------------------------------------------------------------------------------
// pixel sampling
// ------------------------------------------------------------------------------------------

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function inBlob(p: Vec2, blob: DetectedBlob): boolean {
  if (!pointInRing(p, blob.outerPx)) return false;
  for (const h of blob.holesPx) if (pointInRing(p, h)) return false;
  return true;
}

function distToBlob(p: Vec2, blob: DetectedBlob): number {
  let d = distancePointToRing(p, blob.outerPx);
  for (const h of blob.holesPx) d = Math.min(d, distancePointToRing(p, h));
  return d;
}

/**
 * Pixel centres (x + 0.5, y + 0.5) of the photo: `n` inside the blob at least `marginPx` from its
 * boundary, and `n` outside it at least `outsidePx` from it, within `searchPx` of the blob's box.
 * Outside candidates are additionally filtered by `keepOutside` (e.g. "lands inside the bin").
 */
export function samplePixels(
  blob: DetectedBlob,
  opts: { n: number; marginPx: number; outsidePx: number; searchPx: number; seed: number; keepOutside?: (p: Vec2) => boolean },
): { inside: Vec2[]; outside: Vec2[] } {
  const r = rng(opts.seed);
  const b = blob.bboxPx;
  const inside: Vec2[] = [];
  const outside: Vec2[] = [];
  for (let k = 0; k < 200000 && inside.length < opts.n; k++) {
    const p = { x: Math.floor(b.x + r() * b.w) + 0.5, y: Math.floor(b.y + r() * b.h) + 0.5 };
    if (inBlob(p, blob) && distToBlob(p, blob) >= opts.marginPx) inside.push(p);
  }
  const s = opts.searchPx;
  for (let k = 0; k < 400000 && outside.length < opts.n; k++) {
    const p = { x: Math.floor(b.x - s + r() * (b.w + 2 * s)) + 0.5, y: Math.floor(b.y - s + r() * (b.h + 2 * s)) + 0.5 };
    // outside the OUTER boundary (tool holes are filled by the pocket unless keepHoles)
    if (pointInRing(p, blob.outerPx) || distancePointToRing(p, blob.outerPx) < opts.outsidePx) continue;
    if (opts.keepOutside && !opts.keepOutside(p)) continue;
    outside.push(p);
  }
  return { inside, outside };
}

/** Signed distance (mm) of a bin point to a ring: negative inside. */
export function signedDistToRing(p: Vec2, ring: Vec2[]): number {
  const d = distancePointToRing(p, ring);
  return pointInRing(p, ring) ? -d : d;
}

// ------------------------------------------------------------------------------------------
// file parsers
// ------------------------------------------------------------------------------------------

/** Triangle soup: 9 floats per triangle (a, b, c), in file coordinates. */
export type Soup = Float32Array;

export function parseBinaryStl(bytes: Uint8Array): { soup: Soup; header: string; normals: Float32Array } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = String.fromCharCode(...bytes.subarray(0, 80)).replace(/\0+$/, '');
  const n = dv.getUint32(80, true);
  if (bytes.byteLength !== 84 + 50 * n) throw new Error(`STL size ${bytes.byteLength} != 84 + 50 * ${n}`);
  const soup = new Float32Array(n * 9);
  const normals = new Float32Array(n * 3);
  for (let t = 0; t < n; t++) {
    const o = 84 + t * 50;
    for (let k = 0; k < 3; k++) normals[t * 3 + k] = dv.getFloat32(o + 4 * k, true);
    for (let k = 0; k < 9; k++) soup[t * 9 + k] = dv.getFloat32(o + 12 + 4 * k, true);
  }
  return { soup, header, normals };
}

export interface ThreeMfObject {
  id: number;
  name: string;
  positions: Float64Array;
  indices: Uint32Array;
  /** build item transform (3x4, row-major as in the file: m00 m01 m02 m10 m11 m12 m20 m21 m22 tx ty tz) */
  transform: number[];
}

/** Unzip a .3mf and parse its model part: objects with their meshes and build-item transforms. */
export function parse3mf(bytes: Uint8Array): { files: string[]; xml: string; unit: string; objects: ThreeMfObject[] } {
  const zip = unzipSync(bytes);
  const files = Object.keys(zip);
  const xml = strFromU8(zip['3D/3dmodel.model']!);
  const unit = /<model[^>]*\sunit="([^"]+)"/.exec(xml)?.[1] ?? '';
  const objects: ThreeMfObject[] = [];
  const objRe = /<object id="(\d+)" type="model" name="([^"]*)">([\s\S]*?)<\/object>/g;
  for (let m = objRe.exec(xml); m; m = objRe.exec(xml)) {
    const body = m[3]!;
    const vs: number[] = [];
    const vRe = /<vertex x="([^"]+)" y="([^"]+)" z="([^"]+)"\/>/g;
    for (let v = vRe.exec(body); v; v = vRe.exec(body)) vs.push(Number(v[1]), Number(v[2]), Number(v[3]));
    const ts: number[] = [];
    const tRe = /<triangle v1="(\d+)" v2="(\d+)" v3="(\d+)"\/>/g;
    for (let t = tRe.exec(body); t; t = tRe.exec(body)) ts.push(Number(t[1]), Number(t[2]), Number(t[3]));
    objects.push({ id: Number(m[1]), name: m[2]!, positions: new Float64Array(vs), indices: new Uint32Array(ts), transform: [] });
  }
  const itemRe = /<item objectid="(\d+)" transform="([^"]+)"\/>/g;
  for (let m = itemRe.exec(xml); m; m = itemRe.exec(xml)) {
    const obj = objects.find((o) => o.id === Number(m![1]));
    if (obj) obj.transform = m[2]!.trim().split(/\s+/).map(Number);
  }
  return { files, xml, unit, objects };
}

/** Indexed mesh -> soup, applying a 3MF build transform (p' = p * M + t, 3MF row-vector convention). */
export function toSoup(positions: ArrayLike<number>, indices: ArrayLike<number>, transform?: number[]): Soup {
  const m = transform && transform.length === 12 ? transform : [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
  const out = new Float32Array(indices.length * 3);
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i]! * 3;
    const x = positions[v]!;
    const y = positions[v + 1]!;
    const z = positions[v + 2]!;
    out[i * 3] = x * m[0]! + y * m[3]! + z * m[6]! + m[9]!;
    out[i * 3 + 1] = x * m[1]! + y * m[4]! + z * m[7]! + m[10]!;
    out[i * 3 + 2] = x * m[2]! + y * m[5]! + z * m[8]! + m[11]!;
  }
  return out;
}

// ------------------------------------------------------------------------------------------
// mesh analysis
// ------------------------------------------------------------------------------------------

export interface Box3 {
  min: [number, number, number];
  max: [number, number, number];
}

export function soupBBox(soup: Soup): Box3 {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < soup.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = soup[i + k]!;
      if (v < min[k]!) min[k] = v;
      if (v > max[k]!) max[k] = v;
    }
  }
  return { min, max };
}

/** Signed volume of a closed soup (divergence theorem); positive for outward-facing triangles. */
export function soupVolume(soup: Soup): number {
  let v = 0;
  for (let t = 0; t < soup.length; t += 9) {
    const ax = soup[t]!, ay = soup[t + 1]!, az = soup[t + 2]!;
    const bx = soup[t + 3]!, by = soup[t + 4]!, bz = soup[t + 5]!;
    const cx = soup[t + 6]!, cy = soup[t + 7]!, cz = soup[t + 8]!;
    v += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  return v / 6;
}

/**
 * Closed, oriented 2-manifold check on a soup: vertices welded by exact coordinates, every
 * directed edge used exactly once and its reverse exactly once, no degenerate triangles.
 */
export function manifoldReport(soup: Soup): { triangles: number; vertices: number; badEdges: number; degenerate: number; boundaryEdges: number; eulerChar: number } {
  const ids = new Map<string, number>();
  const vid = (i: number) => {
    const k = `${soup[i]},${soup[i + 1]},${soup[i + 2]}`;
    let id = ids.get(k);
    if (id === undefined) {
      id = ids.size;
      ids.set(k, id);
    }
    return id;
  };
  const directed = new Map<string, number>();
  let degenerate = 0;
  const nt = soup.length / 9;
  for (let t = 0; t < nt; t++) {
    const a = vid(t * 9), b = vid(t * 9 + 3), c = vid(t * 9 + 6);
    if (a === b || b === c || a === c) {
      degenerate++;
      continue;
    }
    for (const [p, q] of [[a, b], [b, c], [c, a]] as const) {
      const k = `${p}>${q}`;
      directed.set(k, (directed.get(k) ?? 0) + 1);
    }
  }
  let badEdges = 0;
  let boundaryEdges = 0;
  for (const [k, n] of directed) {
    const [p, q] = k.split('>');
    const rev = directed.get(`${q}>${p}`) ?? 0;
    if (n !== 1) badEdges++;
    if (rev === 0) boundaryEdges++;
    else if (rev !== 1) badEdges++;
  }
  const edges = directed.size / 2;
  return { triangles: nt, vertices: ids.size, badEdges, degenerate, boundaryEdges, eulerChar: ids.size - edges + (nt - degenerate) };
}

export function meshToSoup(mesh: MeshData, offset: { x: number; y: number; z: number } = { x: 0, y: 0, z: 0 }): Soup {
  return toSoup(mesh.positions, mesh.indices, [1, 0, 0, 0, 1, 0, 0, 0, 1, offset.x, offset.y, offset.z]);
}

/** Vertical ray caster over a triangle soup, bucketed on a 2D grid. */
export class RayCaster {
  private readonly cell: number;
  private readonly x0: number;
  private readonly y0: number;
  private readonly nx: number;
  private readonly ny: number;
  private readonly buckets: number[][];
  readonly bbox: Box3;

  constructor(private readonly soup: Soup, cellMm = 2) {
    this.cell = cellMm;
    this.bbox = soupBBox(soup);
    this.x0 = this.bbox.min[0];
    this.y0 = this.bbox.min[1];
    this.nx = Math.max(1, Math.ceil((this.bbox.max[0] - this.x0) / cellMm) + 1);
    this.ny = Math.max(1, Math.ceil((this.bbox.max[1] - this.y0) / cellMm) + 1);
    this.buckets = Array.from({ length: this.nx * this.ny }, () => []);
    for (let t = 0; t < soup.length / 9; t++) {
      const o = t * 9;
      const xs = [soup[o]!, soup[o + 3]!, soup[o + 6]!];
      const ys = [soup[o + 1]!, soup[o + 4]!, soup[o + 7]!];
      const i0 = Math.floor((Math.min(...xs) - this.x0) / cellMm);
      const i1 = Math.floor((Math.max(...xs) - this.x0) / cellMm);
      const j0 = Math.floor((Math.min(...ys) - this.y0) / cellMm);
      const j1 = Math.floor((Math.max(...ys) - this.y0) / cellMm);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) this.buckets[j * this.nx + i]!.push(t);
    }
  }

  /** z of every crossing of the vertical line through (x, y), sorted descending. */
  hits(x: number, y: number): number[] {
    const i = Math.floor((x - this.x0) / this.cell);
    const j = Math.floor((y - this.y0) / this.cell);
    if (i < 0 || j < 0 || i >= this.nx || j >= this.ny) return [];
    const s = this.soup;
    const out: number[] = [];
    for (const t of this.buckets[j * this.nx + i]!) {
      const o = t * 9;
      const ax = s[o]!, ay = s[o + 1]!, az = s[o + 2]!;
      const bx = s[o + 3]!, by = s[o + 4]!, bz = s[o + 5]!;
      const cx = s[o + 6]!, cy = s[o + 7]!, cz = s[o + 8]!;
      const d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (Math.abs(d) < 1e-14) continue; // vertical triangle
      const l1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / d;
      const l2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / d;
      const l3 = 1 - l1 - l2;
      if (l1 < 0 || l2 < 0 || l3 < 0) continue;
      out.push(l1 * az + l2 * bz + l3 * cz);
    }
    return out.sort((a, b) => b - a);
  }

  /** Topmost surface z at (x, y), or null if the ray misses the mesh. */
  top(x: number, y: number): number | null {
    const h = this.hits(x, y);
    return h.length ? h[0]! : null;
  }
}

// ------------------------------------------------------------------------------------------
// STEP read-back + point classification (OpenCascade reader, the same kernel Fusion's importer
// would not be, but an independent read of the written bytes)
// ------------------------------------------------------------------------------------------

export interface StepSolids {
  oc: OpenCascadeInstance;
  solids: TopoDS_Shape[];
  names: string[];
  free(): void;
}

let stepFileCounter = 0;

/** Read a STEP file and return its solids (caller must `free()`). */
export async function readStepSolids(bytes: Uint8Array): Promise<StepSolids> {
  const oc = await loadOpenCascade();
  const bag = new Bag();
  const fileName = `/gtt-it-${++stepFileCounter}.step`;
  oc.FS.writeFile(fileName, bytes);
  try {
    const reader = bag.add(new oc.STEPControl_Reader());
    const status = reader.ReadFile(fileName);
    if (status !== oc.IFSelect_ReturnStatus.IFSelect_RetDone) throw new Error(`STEP read failed: ${String(status)}`);
    reader.TransferRoots(bag.add(new oc.Message_ProgressRange()));
    const shape = bag.add(reader.OneShape());
    const ex = bag.add(new oc.TopExp_Explorer(shape, oc.TopAbs_ShapeEnum.TopAbs_SOLID, oc.TopAbs_ShapeEnum.TopAbs_SHAPE));
    const solids: TopoDS_Shape[] = [];
    for (; ex.More(); ex.Next()) solids.push(bag.add(ex.Current()));
    const text = new TextDecoder().decode(bytes);
    const names = [...text.matchAll(/MANIFOLD_SOLID_BREP\('([^']*)'/g)].map((m) => m[1]!);
    return { oc, solids, names, free: () => bag.free() };
  } finally {
    try {
      oc.FS.unlink(fileName);
    } catch {
      /* ignore */
    }
  }
}

/** Is the point strictly inside (or on) the solid? (BRepExtrema_DistShapeShape: distance 0 / inner solution.) */
export function stepContains(oc: OpenCascadeInstance, solid: TopoDS_Shape, x: number, y: number, z: number): boolean {
  const bag = new Bag();
  try {
    const v = bag.add(new oc.BRepBuilderAPI_MakeVertex(bag.add(new oc.gp_Pnt(x, y, z))));
    const vert = bag.add(v.Vertex());
    const d = bag.add(new oc.BRepExtrema_DistShapeShape());
    d.LoadS1(vert);
    d.LoadS2(solid);
    if (!d.Perform(bag.add(new oc.Message_ProgressRange()))) throw new Error('DistShapeShape failed');
    return d.Value() < 1e-6 || d.InnerSolution();
  } finally {
    bag.free();
  }
}

// ------------------------------------------------------------------------------------------
// the export chain, exactly as the Export dialog runs it
// ------------------------------------------------------------------------------------------

export interface Exported {
  tools: ToolItem[];
  bin: BinSpec;
  plan: BinPlan;
  issues: LayoutIssue[];
  meshes: MeshData[];
  files: ExportFile[];
  threeMf: ExportFile;
  /** one STL per piece (unzipped when the app zipped them) */
  stls: { name: string; bytes: Uint8Array }[];
  step: ExportFile | null;
  stepReport: StepResult | null;
  timings: Record<string, number>;
}

/** derive -> meshPiece (export quality) -> assembleMeshExports (3MF + STL) -> buildStepDetailed -> stepExportFile. */
export async function exportAll(tools: ToolItem[], bin: BinSpec, baseName: string, opts: { step?: boolean } = {}): Promise<Exported> {
  const timings: Record<string, number> = {};
  let t = performance.now();
  const d = derive(tools, bin);
  if (!d.plan) throw new Error(`no plan: ${d.error}`);
  const plan = d.plan;
  timings.planMs = performance.now() - t;
  t = performance.now();
  const meshes: MeshData[] = [];
  for (const p of plan.pieces) meshes.push(await meshPiece(p, EXPORT_MESH_OPTS));
  timings.meshMs = performance.now() - t;
  t = performance.now();
  const files = assembleMeshExports({ baseName, pieces: plan.pieces, meshes, threeMf: true, stl: true });
  timings.assembleMs = performance.now() - t;
  const threeMf = files.find((f) => f.name.endsWith('.3mf'))!;
  const stlFile = files.find((f) => f.name.endsWith('.stl') || f.name.endsWith('-stl.zip'))!;
  const stls = stlFile.name.endsWith('.zip')
    ? Object.entries(unzipSync(stlFile.bytes)).map(([name, bytes]) => ({ name, bytes }))
    : [{ name: stlFile.name, bytes: stlFile.bytes }];
  let step: ExportFile | null = null;
  let stepReport: StepResult | null = null;
  if (opts.step !== false) {
    t = performance.now();
    stepReport = await buildStepDetailed(plan.pieces);
    step = stepExportFile(baseName, stepReport.bytes);
    timings.stepMs = performance.now() - t;
  }
  return { tools, bin, plan, issues: d.issues, meshes, files, threeMf, stls, step, stepReport, timings };
}

/** `fitBinNow` from state/actions.ts without the store: fit the grid to the placed tools and shift them. */
export function fitBin(tools: ToolItem[], bin: BinSpec): { tools: ToolItem[]; bin: BinSpec } {
  const fit = fitBinToTools(tools, bin);
  return {
    bin: { ...bin, unitsX: fit.unitsX, unitsY: fit.unitsY },
    tools: tools.map((t) => (t.placement ? { ...t, placement: { ...t.placement, x: t.placement.x + fit.shift.x, y: t.placement.y + fit.shift.y } } : t)),
  };
}

// ------------------------------------------------------------------------------------------
// misc
// ------------------------------------------------------------------------------------------

/** Which piece's BODY (grid footprint inset 0.25) contains a bin point (with an inner margin). */
export function pieceAt(pieces: readonly BinPiece[], p: Vec2, marginMm = 0): number {
  return pieces.findIndex(
    (pc) =>
      p.x >= pc.originMm.x + 0.25 + marginMm &&
      p.x <= pc.originMm.x + 0.25 + pc.sizeMm.x - marginMm &&
      p.y >= pc.originMm.y + 0.25 + marginMm &&
      p.y <= pc.originMm.y + 0.25 + pc.sizeMm.y - marginMm,
  );
}

export function writeSample(name: string, bytes: Uint8Array): string {
  fs.mkdirSync(SAMPLES_OUT_DIR, { recursive: true });
  const p = path.join(SAMPLES_OUT_DIR, name);
  fs.writeFileSync(p, bytes);
  return p;
}

export const fmt = (v: number, d = 3): string => v.toFixed(d);

export function applyPts(m: Affine, pts: readonly Vec2[]): Vec2[] {
  return pts.map((p) => applyAffine(m, p));
}

export type { BinSpec };
