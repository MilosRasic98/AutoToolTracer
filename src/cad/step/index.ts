/**
 * CAD / STEP backend: executes `PlanOp`s with the OpenCascade B-rep kernel (raw kernel API via
 * `loadOpenCascade()`) and writes a STEP file. Smooth polygon profiles (`PolygonProfile.smooth`)
 * are fitted with splines (./splineFit, verified, with fallbacks); rounded rects / circles stay
 * exact. Heavy (23 MB WASM): only ever call this inside a Web Worker (see ./client.ts).
 *
 * Per piece: one multi-argument fuse of all 'add' solids, one multi-argument cut of all 'cut'
 * solids (runs of equal mode, so ops are honoured in order), unify-same-domain, then validation
 * (exactly one solid, BRepCheck valid, volume > 0). If a piece with fitted splines fails, it is
 * rebuilt with the next fit level (multi-spline, then polylines) before giving up.
 */
import type { OpenCascadeInstance, TopoDS_Shape } from 'replicad-opencascadejs';
import { loadOpenCascade } from '@/core/wasm/loadOpenCascade';
import type { BinPiece } from '@/core/types';
import { Bag, buildPieceSolid, shapeStats, StepPlanError, translated, type PieceBuildOptions, type PieceBuildResult, type ProfileFitInfo, type ShapeStats } from './occ';
import type { FitLevel } from './splineFit';

export type { FitLevel } from './splineFit';
export type { ProfileFitInfo, ShapeStats } from './occ';
export { StepPlanError } from './occ';

export type StepProgress = (stage: string, fraction: number) => void;

export interface StepOptions {
  /** progress callback: human-readable stage, overall fraction 0..1 */
  onProgress?: StepProgress;
  /** spline fit acceptance tolerance in mm (default 0.03) */
  fitTolMm?: number;
  /** cap the fit level for smooth polygons ('polyline' = no splines) */
  maxFitLevel?: FitLevel;
  /** surface colour written to the STEP file (default light grey) */
  color?: string;
}

export interface StepPieceReport {
  id: string;
  name: string;
  stats: ShapeStats;
  levelUsed: FitLevel;
  fits: ProfileFitInfo[];
  warnings: string[];
  timingsMs: Record<string, number>;
}

export interface StepResult {
  bytes: Uint8Array;
  pieces: StepPieceReport[];
  totalMs: number;
}

function pieceOpts(opts: StepOptions, onStage?: (s: string, f: number) => void): PieceBuildOptions {
  return { fitTolMm: opts.fitTolMm, maxFitLevel: opts.maxFitLevel, onStage };
}

function uniqueNames(pieces: BinPiece[]): string[] {
  const seen = new Map<string, number>();
  return pieces.map((p, i) => {
    const base = (p.name || p.id || `piece-${i + 1}`).trim() || `piece-${i + 1}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base} (${n + 1})`;
  });
}

function hexToRgb(hex: string): [number, number, number] {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.replace(/(.)/g, '$1$1');
  const v = Number.parseInt(h, 16);
  if (!Number.isFinite(v) || h.length !== 6) return [0.8, 0.8, 0.8];
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}

/** sRGB component (0..1) -> linear RGB: Quantity_ColorRGBA takes linear values and the STEP
 *  writer converts them back to sRGB. */
function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

let fileCounter = 0;

/** Write named shapes into one STEP file (AP214 IS, millimetres) with the XCAF writer. */
function writeStep(oc: OpenCascadeInstance, shapes: { shape: TopoDS_Shape; name: string }[], color: string): Uint8Array {
  const bag = new Bag();
  const fileName = `/gtt-export-${++fileCounter}.step`;
  try {
    const doc = bag.add(new oc.TDocStd_Document(bag.add(new oc.TCollection_ExtendedString('XmlOcaf', true))));
    oc.XCAFDoc_ShapeTool.SetAutoNaming(false);
    const main = bag.add(doc.Main());
    const tool = bag.add(oc.XCAFDoc_DocumentTool.ShapeTool(main));
    const ctool = bag.add(oc.XCAFDoc_DocumentTool.ColorTool(main));
    const [r, g, b] = hexToRgb(color).map(srgbToLinear) as [number, number, number];
    const rgba = bag.add(new oc.Quantity_ColorRGBA(r, g, b, 1));
    for (const { shape, name } of shapes) {
      const label = bag.add(tool.NewShape());
      tool.SetShape(label, shape);
      bag.add(oc.TDataStd_Name.Set(label, bag.add(new oc.TCollection_ExtendedString(name, true))));
      ctool.SetColor(label, rgba, oc.XCAFDoc_ColorType.XCAFDoc_ColorSurf);
    }
    tool.UpdateAssemblies();
    // units: the kernel works in mm and the file declares mm
    bag.add(new oc.STEPCAFControl_Writer());
    oc.Interface_Static.SetCVal('xstep.cascade.unit', 'MM');
    oc.Interface_Static.SetCVal('write.step.unit', 'MM');
    const session = bag.add(new oc.XSControl_WorkSession());
    const writer = bag.add(new oc.STEPCAFControl_Writer(session, false));
    writer.SetColorMode(true);
    writer.SetLayerMode(true);
    writer.SetNameMode(true);
    oc.Interface_Static.SetIVal('write.surfacecurve.mode', 1);
    oc.Interface_Static.SetIVal('write.precision.mode', 0);
    oc.Interface_Static.SetIVal('write.step.assembly', 2);
    // 4 = AP214 IS (AUTOMOTIVE_DESIGN): the most widely readable schema (older CAD/CAM included);
    // nothing here (solids, names, colours) needs AP242.
    oc.Interface_Static.SetIVal('write.step.schema', 4);
    const ok = writer.Perform(doc, fileName, bag.add(new oc.Message_ProgressRange()));
    if (!ok) throw new Error('STEP writer failed');
    const bytes = oc.FS.readFile(fileName) as Uint8Array;
    return new Uint8Array(bytes); // own copy, independent of the wasm heap
  } finally {
    try {
      oc.FS.unlink(fileName);
    } catch {
      /* not written */
    }
    bag.free();
  }
}

/** Build all pieces and the STEP file, with per-piece diagnostics. */
export async function buildStepDetailed(pieces: BinPiece[], opts: StepOptions = {}): Promise<StepResult> {
  const t0 = performance.now();
  // fractions never go backwards (a fallback rebuild of a piece restarts its stages)
  let last = 0;
  const report = (stage: string, f: number) => {
    last = Math.max(last, Math.min(1, f));
    opts.onProgress?.(stage, last);
  };
  if (pieces.length === 0) throw new StepPlanError('STEP: nothing to export');
  report('Loading CAD kernel', 0);
  const oc = await loadOpenCascade();
  const names = uniqueNames(pieces);
  const built: { res: PieceBuildResult; moved: TopoDS_Shape }[] = [];
  const reports: StepPieceReport[] = [];
  // kernel load ~ 10 %, pieces 10..90 %, writing 90..100 %
  try {
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      const f0 = 0.1 + (0.8 * i) / pieces.length;
      const span = 0.8 / pieces.length;
      const prefix = pieces.length > 1 ? `Piece ${i + 1}/${pieces.length}: ` : '';
      const res = buildPieceSolid(oc, piece, pieceOpts(opts, (s, f) => report(prefix + s, f0 + span * f)));
      let moved: TopoDS_Shape;
      try {
        moved = translated(oc, res.solid, piece.originMm.x, piece.originMm.y, 0);
      } catch (err) {
        res.solid.delete();
        throw err;
      }
      built.push({ res, moved });
      reports.push({
        id: piece.id,
        name: names[i]!,
        stats: res.stats,
        levelUsed: res.levelUsed,
        fits: res.fits,
        warnings: res.warnings,
        timingsMs: res.timingsMs,
      });
      // yield so progress messages flush in environments that need it
      await Promise.resolve();
    }
    report('Writing STEP file', 0.92);
    const tw = performance.now();
    const bytes = writeStep(
      oc,
      built.map((b, i) => ({ shape: b.moved, name: names[i]! })),
      opts.color ?? '#c8ccd0',
    );
    if (reports[0]) reports[0].timingsMs.writeStep = performance.now() - tw;
    report('Done', 1);
    return { bytes, pieces: reports, totalMs: performance.now() - t0 };
  } finally {
    for (const b of built) {
      b.res.solid.delete();
      b.moved.delete();
    }
  }
}

/** Build one STEP file (ISO-10303-21, millimetres) containing every piece as a named solid. */
export async function buildStep(pieces: BinPiece[], opts: StepOptions = {}): Promise<Uint8Array> {
  return (await buildStepDetailed(pieces, opts)).bytes;
}

export interface StepPieceMeasure {
  volumeMm3: number;
  /** piece-local frame (as the mesh kernel), mm */
  bbox: { min: [number, number, number]; max: [number, number, number] };
  faceCount: number;
  valid: boolean;
  levelUsed: FitLevel;
  fits: ProfileFitInfo[];
}

/** Build one piece with the B-rep kernel and measure it (piece-local frame). For cross-kernel tests. */
export async function measureStepPiece(piece: BinPiece, opts: StepOptions = {}): Promise<StepPieceMeasure> {
  const oc = await loadOpenCascade();
  const res = buildPieceSolid(oc, piece, pieceOpts(opts));
  try {
    return {
      volumeMm3: res.stats.volumeMm3,
      bbox: res.stats.bbox,
      faceCount: res.stats.faceCount,
      valid: res.stats.valid && res.stats.solids === 1,
      levelUsed: res.levelUsed,
      fits: res.fits,
    };
  } finally {
    res.solid.delete();
  }
}

export interface StepFileInfo {
  solids: { volumeMm3: number; valid: boolean; faceCount: number; bbox: ShapeStats['bbox'] }[];
}

/** Read a STEP file back with the kernel's reader and measure every solid in it. */
export async function inspectStep(bytes: Uint8Array): Promise<StepFileInfo> {
  const oc = await loadOpenCascade();
  const bag = new Bag();
  const fileName = `/gtt-import-${++fileCounter}.step`;
  try {
    oc.FS.writeFile(fileName, bytes);
    const reader = bag.add(new oc.STEPControl_Reader());
    const status = reader.ReadFile(fileName);
    if (status !== oc.IFSelect_ReturnStatus.IFSelect_RetDone) throw new Error(`STEP read failed: ${String(status)}`);
    reader.TransferRoots(bag.add(new oc.Message_ProgressRange()));
    const shape = bag.add(reader.OneShape());
    const ex = bag.add(new oc.TopExp_Explorer(shape, oc.TopAbs_ShapeEnum.TopAbs_SOLID, oc.TopAbs_ShapeEnum.TopAbs_SHAPE));
    const solids: StepFileInfo['solids'] = [];
    for (; ex.More(); ex.Next()) {
      const s = bag.add(ex.Current());
      const st: ShapeStats = shapeStats(oc, s);
      solids.push({ volumeMm3: st.volumeMm3, valid: st.valid, faceCount: st.faceCount, bbox: st.bbox });
    }
    return { solids };
  } finally {
    try {
      oc.FS.unlink(fileName);
    } catch {
      /* ignore */
    }
    bag.free();
  }
}
