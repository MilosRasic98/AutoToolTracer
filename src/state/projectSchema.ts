/**
 * Validation of untrusted project data (an older autosave, a hand-edited or damaged file). Pure.
 *
 * Nothing that is not a finite number of the right kind may reach the geometry kernels: bad
 * entries are dropped (a tool with a broken outline, a cutout with a text coordinate), missing or
 * out-of-range values get defaults / are clamped to the same limits the UI enforces.
 */
import { DEFAULT_COIN_DIAMETER_MM } from '@/core/coins';
import {
  defaultBinSpec,
  defaultHoleArrayFeature,
  defaultOutlineParams,
  defaultProjectDefaults,
  defaultSegParams,
  defaultSlotArrayFeature,
  defaultStandardBinParams,
  DEFAULT_POCKET_DEPTH_MM,
} from '@/core/defaults';
import type {
  Affine,
  BinSpec,
  DetectedBlob,
  EllipsePx,
  Feature,
  FingerCutout,
  GridRegion,
  MaskStroke,
  OutlineParams,
  PhotoAnalysis,
  PhotoRecord,
  Placement,
  Project,
  ProjectDefaults,
  PxBox,
  Ring,
  SegmentationParams,
  StandardBinParams,
  ToolItem,
  Vec2,
} from '@/core/types';
import { MAX_GRID_UNITS, MAX_HEIGHT_UNITS, validateRegions } from '@/gridfinity';
import { MAX_FEATURE_COLUMNS, MAX_FEATURE_ROWS, MAX_SLOTS } from '@/layout';
import { computeCalibration } from '@/vision/calibration';
import { coinCalibrationSource } from './coinCalibration';
import { isSafeId } from './kv';
import { MAX_FEATURE_CUTS } from './limits';
import { clampSizeCorrection } from './toolGeometry';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const num = (v: unknown, d: number): number => (isNum(v) ? v : d);
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const numIn = (v: unknown, d: number, lo: number, hi: number): number => clamp(num(v, d), lo, hi);
const str = (v: unknown, d: string): string => (typeof v === 'string' && v ? v : d);

/** Positions are kept within a generous, finite range (the largest bin plus a parking margin). */
const MAX_COORD_MM = MAX_GRID_UNITS * 42 + 1000;
const MAX_PX = 1e6;

function vec(v: unknown, limit: number): Vec2 | null {
  if (!isObj(v) || !isNum(v.x) || !isNum(v.y)) return null;
  if (Math.abs(v.x) > limit || Math.abs(v.y) > limit) return null;
  return { x: v.x, y: v.y };
}

/** A ring of at least 3 valid points, or null if anything in it is not a finite coordinate. */
function ring(v: unknown, limit: number): Ring | null {
  if (!Array.isArray(v) || v.length < 3) return null;
  const out: Ring = [];
  for (const p of v) {
    const q = vec(p, limit);
    if (!q) return null;
    out.push(q);
  }
  return out;
}

function rings(v: unknown, limit: number): Ring[] {
  if (!Array.isArray(v)) return [];
  const out: Ring[] = [];
  for (const r of v) {
    const ok = ring(r, limit);
    if (ok) out.push(ok);
  }
  return out;
}

function affine(v: unknown): Affine | null {
  if (!Array.isArray(v) || v.length !== 6 || !v.every(isNum)) return null;
  const m = v as number[];
  const det = m[0]! * m[3]! - m[1]! * m[2]!;
  if (!(Math.abs(det) > 1e-12)) return null;
  return [m[0]!, m[1]!, m[2]!, m[3]!, m[4]!, m[5]!];
}

function pxBox(v: unknown): PxBox | null {
  if (!isObj(v) || !isNum(v.x) || !isNum(v.y) || !isNum(v.w) || !isNum(v.h)) return null;
  if (!(v.w > 0) || !(v.h > 0)) return null;
  return { x: v.x, y: v.y, w: v.w, h: v.h };
}

function ellipse(v: unknown): EllipsePx | null {
  if (!isObj(v) || !isNum(v.cx) || !isNum(v.cy) || !isNum(v.rx) || !isNum(v.ry) || !isNum(v.angleRad)) return null;
  if (!(v.rx > 0) || !(v.ry > 0)) return null;
  return { cx: v.cx, cy: v.cy, rx: v.rx, ry: v.ry, angleRad: v.angleRad };
}

export function outlineParams(v: unknown): OutlineParams {
  const d = defaultOutlineParams();
  if (!isObj(v)) return d;
  return {
    clearanceMm: numIn(v.clearanceMm, d.clearanceMm, 0, 50),
    smoothingMm: numIn(v.smoothingMm, d.smoothingMm, 0, 100),
    gapFillMm: numIn(v.gapFillMm, d.gapFillMm, 0, 200),
    cornerRadiusMm: numIn(v.cornerRadiusMm, d.cornerRadiusMm, 0, 100),
    guaranteeFit: typeof v.guaranteeFit === 'boolean' ? v.guaranteeFit : d.guaranteeFit,
    keepHoles: typeof v.keepHoles === 'boolean' ? v.keepHoles : d.keepHoles,
    shape: v.shape === 'hull' || v.shape === 'box' || v.shape === 'outline' ? v.shape : d.shape,
  };
}

function cutout(v: unknown, index: number): FingerCutout | null {
  if (!isObj(v)) return null;
  if (v.shape !== 'circle' && v.shape !== 'slot') return null;
  if (!isNum(v.x) || !isNum(v.y) || !isNum(v.diameterMm) || !(v.diameterMm > 0)) return null;
  if (Math.abs(v.x) > MAX_COORD_MM || Math.abs(v.y) > MAX_COORD_MM) return null;
  const diameterMm = clamp(v.diameterMm, 1, 200);
  const depth = v.depthMm === null || v.depthMm === undefined ? null : isNum(v.depthMm) && v.depthMm > 0 ? clamp(v.depthMm, 0.2, 150) : null;
  return {
    id: str(v.id, `cutout-${index + 1}`),
    shape: v.shape,
    x: v.x,
    y: v.y,
    diameterMm,
    lengthMm: clamp(num(v.lengthMm, diameterMm), diameterMm, 1000),
    rotationDeg: num(v.rotationDeg, 0),
    depthMm: depth,
  };
}

function placement(v: unknown): Placement | null {
  if (!isObj(v) || !isNum(v.x) || !isNum(v.y)) return null;
  return {
    x: clamp(v.x, -MAX_COORD_MM, MAX_COORD_MM),
    y: clamp(v.y, -MAX_COORD_MM, MAX_COORD_MM),
    rotationDeg: num(v.rotationDeg, 0),
    flipped: v.flipped === true,
  };
}

/** Cutouts are addressed by id (selection, handles): two with the same id in one tool get distinct ones. */
function uniqueCutoutIds(cutouts: FingerCutout[]): FingerCutout[] {
  const seen = new Set<string>();
  return cutouts.map((c) => {
    let id = c.id;
    for (let n = 2; seen.has(id); n++) id = `${c.id}-${n}`;
    seen.add(id);
    return id === c.id ? c : { ...c, id };
  });
}

export function tool(v: unknown): ToolItem | null {
  if (!isObj(v) || typeof v.id !== 'string' || !v.id) return null;
  const outline = ring(v.outline, MAX_COORD_MM);
  if (!outline) return null; // a tool without a sound outline is no tool
  const out: ToolItem = {
    id: v.id,
    name: str(v.name, 'Tool'),
    photoId: typeof v.photoId === 'string' ? v.photoId : '',
    blobId: typeof v.blobId === 'string' ? v.blobId : '',
    outline,
    holes: rings(v.holes, MAX_COORD_MM),
    pxToLocal: affine(v.pxToLocal) ?? [1, 0, 0, -1, 0, 0],
    outlineParams: outlineParams(v.outlineParams),
    pocketDepthMm: numIn(v.pocketDepthMm, DEFAULT_POCKET_DEPTH_MM, 0.2, 150),
    fingerCutouts: uniqueCutoutIds(
      (Array.isArray(v.fingerCutouts) ? v.fingerCutouts : [])
        .map((c: unknown, i: number) => cutout(c, i))
        .filter((c: FingerCutout | null): c is FingerCutout => c !== null),
    ),
    placement: placement(v.placement),
  };
  const box = pxBox(v.blobBoxPx);
  if (box) out.blobBoxPx = box;
  if (v.manualOutline === true) out.manualOutline = true;
  if (v.detached === true) out.detached = true;
  if (v.pristine === true) out.pristine = true;
  if (typeof v.duplicateOf === 'string' && v.duplicateOf) out.duplicateOf = v.duplicateOf;
  if (isNum(v.sizeCorrection) && Math.abs(v.sizeCorrection - 1) > 1e-9) out.sizeCorrection = clampSizeCorrection(v.sizeCorrection);
  if (typeof v.useProjectDefaults === 'boolean') out.useProjectDefaults = v.useProjectDefaults;
  if (typeof v.vaultId === 'string' && v.vaultId) {
    out.vaultId = v.vaultId;
    if (typeof v.vaultName === 'string' && v.vaultName) out.vaultName = v.vaultName;
  }
  if (isSafeId(v.imageId)) {
    // A vault tool carries its own picture and belongs to no photo. (The id names the picture in
    // storage, so one that is not safe as a key part is not an id: the tool is drawn without.)
    out.imageId = v.imageId;
    out.photoId = '';
    out.blobId = '';
    delete out.blobBoxPx;
    delete out.detached;
    delete out.pristine;
  }
  return out;
}

export function sameOutlineParams(a: OutlineParams, b: OutlineParams): boolean {
  return (
    a.clearanceMm === b.clearanceMm &&
    a.smoothingMm === b.smoothingMm &&
    a.gapFillMm === b.gapFillMm &&
    a.cornerRadiusMm === b.cornerRadiusMm &&
    a.guaranteeFit === b.guaranteeFit &&
    a.keepHoles === b.keepHoles &&
    a.shape === b.shape
  );
}

export function projectDefaults(v: unknown): ProjectDefaults {
  const d = defaultProjectDefaults();
  if (!isObj(v)) return d;
  return {
    outline: outlineParams(v.outline),
    pocketDepthMm: numIn(v.pocketDepthMm, d.pocketDepthMm, 0.2, 150),
    autoFingerCutout: typeof v.autoFingerCutout === 'boolean' ? v.autoFingerCutout : d.autoFingerCutout,
  };
}

/** Max depth of any feature cut (same limit as pocket depths). */
const MAX_DEPTH_MM = 150;
/**
 * A stored lean is kept as it is up to this (degrees): the geometry cuts at MAX_TILT_DEG (45) and
 * the layout check warns about anything steeper, so a larger stored value must stay visible
 * instead of being silently rewritten. Only nonsense (90 and beyond) is pulled back.
 */
const MAX_STORED_TILT_DEG = 89;
/*
 * Counts are kept within what the geometry builds (MAX_FEATURE_COLUMNS holes per row,
 * MAX_FEATURE_ROWS rows, MAX_SLOTS slots) and to MAX_FEATURE_CUTS cuts in all, so the numbers
 * shown are always the ones cut. A hole array over the total keeps its columns and loses rows.
 */

/** A feature, or null if it is malformed (unknown kind, no id, non-finite placement). */
export function feature(v: unknown, index = 0): Feature | null {
  if (!isObj(v) || typeof v.id !== 'string' || !v.id) return null;
  if (!isNum(v.x) || !isNum(v.y) || Math.abs(v.x) > MAX_COORD_MM || Math.abs(v.y) > MAX_COORD_MM) return null;
  const base = {
    id: v.id,
    name: str(v.name, `Feature ${index + 1}`),
    x: v.x,
    y: v.y,
    rotationDeg: num(v.rotationDeg, 0),
    ...(typeof v.parentToolId === 'string' && v.parentToolId ? { parentToolId: v.parentToolId } : {}),
  };
  const preset = typeof v.presetId === 'string' && v.presetId ? { presetId: v.presetId } : {};
  const count = (x: unknown, d: number, max: number) => clamp(Math.round(num(x, d)), 1, max);
  if (v.kind === 'recess') {
    if (v.use !== 'label' && v.use !== 'tray') return null;
    const widthMm = numIn(v.widthMm, v.use === 'label' ? 40 : 60, 0.5, MAX_COORD_MM);
    const heightMm = numIn(v.heightMm, v.use === 'label' ? 12 : 40, 0.5, MAX_COORD_MM);
    return {
      ...base,
      ...preset,
      kind: 'recess',
      use: v.use,
      widthMm,
      heightMm,
      cornerRadiusMm: numIn(v.cornerRadiusMm, 0, 0, Math.min(widthMm, heightMm) / 2),
      depthMm: numIn(v.depthMm, v.use === 'label' ? 0.6 : 12, 0.1, MAX_DEPTH_MM),
    };
  }
  if (v.kind === 'holes') {
    const d = defaultHoleArrayFeature();
    if (v.shape !== 'round' && v.shape !== 'hex' && v.shape !== 'square') return null;
    const sizes = (Array.isArray(v.sizesMm) ? v.sizesMm : []).filter(isNum).filter((x) => x > 0).slice(0, MAX_FEATURE_COLUMNS);
    if (sizes.length === 0) return null;
    const maxRows = Math.max(1, Math.min(MAX_FEATURE_ROWS, Math.floor(MAX_FEATURE_CUTS / sizes.length)));
    return {
      ...base,
      ...preset,
      kind: 'holes',
      shape: v.shape,
      sizesMm: sizes.map((x) => clamp(x, 0.5, 200)),
      rows: count(v.rows, d.rows, maxRows),
      clearanceMm: numIn(v.clearanceMm, d.clearanceMm, 0, 10),
      gapMm: numIn(v.gapMm, d.gapMm, 0, 100),
      rowGapMm: numIn(v.rowGapMm, d.rowGapMm, 0, 100),
      stagger: v.stagger === true,
      ...(v.staggerPhase === 1 ? { staggerPhase: 1 as const } : {}),
      depthMm: numIn(v.depthMm, d.depthMm, 0.1, MAX_DEPTH_MM),
      rowDepthStepMm: numIn(v.rowDepthStepMm, d.rowDepthStepMm, -MAX_DEPTH_MM, MAX_DEPTH_MM),
      tiltDeg: numIn(v.tiltDeg, d.tiltDeg, 0, MAX_STORED_TILT_DEG),
    };
  }
  if (v.kind === 'slots') {
    const d = defaultSlotArrayFeature();
    const slotLengthMm = numIn(v.slotLengthMm, d.slotLengthMm, 0.5, MAX_COORD_MM);
    const slotWidthMm = numIn(v.slotWidthMm, d.slotWidthMm, 0.2, MAX_COORD_MM);
    return {
      ...base,
      ...preset,
      kind: 'slots',
      count: count(v.count, d.count, Math.min(MAX_SLOTS, MAX_FEATURE_CUTS)),
      slotLengthMm,
      slotWidthMm,
      endRadiusMm: numIn(v.endRadiusMm, d.endRadiusMm, 0, Math.min(slotWidthMm, slotLengthMm) / 2),
      gapMm: numIn(v.gapMm, d.gapMm, 0, 100),
      depthMm: numIn(v.depthMm, d.depthMm, 0.1, MAX_DEPTH_MM),
      rowDepthStepMm: numIn(v.rowDepthStepMm, d.rowDepthStepMm, -MAX_DEPTH_MM, MAX_DEPTH_MM),
      tiltDeg: numIn(v.tiltDeg, d.tiltDeg, 0, MAX_STORED_TILT_DEG),
    };
  }
  return null;
}

export function standardBin(v: unknown): StandardBinParams {
  const d = defaultStandardBinParams();
  if (!isObj(v)) return d;
  const n = (x: unknown, def: number) => clamp(Math.round(num(x, def)), 1, 20);
  return {
    compartmentsX: n(v.compartmentsX, d.compartmentsX),
    compartmentsY: n(v.compartmentsY, d.compartmentsY),
    wallMm: numIn(v.wallMm, d.wallMm, 0.4, 20),
    dividerMm: numIn(v.dividerMm, d.dividerMm, 0.4, 20),
    floorTopMm: numIn(v.floorTopMm, d.floorTopMm, 0, MAX_HEIGHT_UNITS * 7),
    labelTab: v.labelTab === true,
    labelTabDepthMm: numIn(v.labelTabDepthMm, d.labelTabDepthMm, 1, 100),
  };
}

/** A region, or null if it is malformed (unknown kind, no id, no sound cell block). */
export function region(v: unknown, index = 0): GridRegion | null {
  if (!isObj(v) || typeof v.id !== 'string' || !v.id) return null;
  if (v.kind !== 'bin' && v.kind !== 'empty') return null;
  const c = v.cell;
  if (!isObj(c) || !isNum(c.i0) || !isNum(c.j0) || !isNum(c.nx) || !isNum(c.ny)) return null;
  const i0 = Math.round(c.i0);
  const j0 = Math.round(c.j0);
  const nx = Math.round(c.nx);
  const ny = Math.round(c.ny);
  if (i0 < 0 || j0 < 0 || nx < 1 || ny < 1 || i0 + nx > MAX_GRID_UNITS || j0 + ny > MAX_GRID_UNITS) return null;
  const out: GridRegion = {
    id: v.id,
    name: str(v.name, v.kind === 'bin' ? `Bin ${index + 1}` : `Empty ${index + 1}`),
    kind: v.kind,
    cell: { i0, j0, nx, ny },
  };
  if (v.kind === 'bin') out.bin = standardBin(v.bin);
  return out;
}

/** Valid, de-duplicated (by id) entries of an array. */
function list<T extends { id: string }>(v: unknown, parse: (x: unknown, i: number) => T | null): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  (Array.isArray(v) ? v : []).forEach((x: unknown, i: number) => {
    const ok = parse(x, i);
    if (ok && !seen.has(ok.id)) {
      seen.add(ok.id);
      out.push(ok);
    }
  });
  return out;
}

function seg(v: unknown): SegmentationParams {
  const d = defaultSegParams();
  if (!isObj(v)) return d;
  return {
    sensitivity: numIn(v.sensitivity, d.sensitivity, 0, 1),
    shadowRejection: numIn(v.shadowRejection, d.shadowRejection, 0, 1),
    cleanup: numIn(v.cleanup, d.cleanup, 0, 1),
    minAreaFraction: numIn(v.minAreaFraction, d.minAreaFraction, 0, 1),
    refine: v.refine === 'grabcut' ? 'grabcut' : 'none',
  };
}

function strokes(v: unknown): MaskStroke[] {
  if (!Array.isArray(v)) return [];
  const out: MaskStroke[] = [];
  for (const s of v) {
    if (!isObj(s) || (s.mode !== 'add' && s.mode !== 'erase') || !isNum(s.radiusPx) || !(s.radiusPx > 0) || !Array.isArray(s.points)) continue;
    const points: Vec2[] = [];
    let ok = true;
    for (const p of s.points) {
      const q = vec(p, MAX_PX);
      if (!q) {
        ok = false;
        break;
      }
      points.push(q);
    }
    if (ok && points.length > 0) out.push({ mode: s.mode, radiusPx: Math.min(s.radiusPx, MAX_PX), points });
  }
  return out;
}

function blob(v: unknown): DetectedBlob | null {
  if (!isObj(v) || typeof v.id !== 'string') return null;
  const outerPx = ring(v.outerPx, MAX_PX);
  const bboxPx = pxBox(v.bboxPx);
  const centroidPx = vec(v.centroidPx, MAX_PX);
  if (!outerPx || !bboxPx || !centroidPx || !isNum(v.areaPx)) return null;
  if (v.kind !== 'coin' && v.kind !== 'tool' && v.kind !== 'noise') return null;
  return { id: v.id, outerPx, holesPx: rings(v.holesPx, MAX_PX), areaPx: v.areaPx, bboxPx, centroidPx, touchesBorder: v.touchesBorder === true, kind: v.kind };
}

/** A stored analysis, or null if any part of it is unsound (it is then simply computed again). */
function analysis(v: unknown): PhotoAnalysis | null {
  if (!isObj(v) || !Array.isArray(v.blobs) || !isObj(v.size) || !isNum(v.size.width) || !isNum(v.size.height)) return null;
  const blobs: DetectedBlob[] = [];
  for (const b of v.blobs) {
    const ok = blob(b);
    if (!ok) return null;
    blobs.push(ok);
  }
  const cand = (c: unknown) => {
    if (!isObj(c)) return null;
    const e = ellipse(c.ellipse);
    return e ? { ellipse: e, score: numIn(c.score, 0, 0, 1) } : null;
  };
  const coin = v.coin === null || v.coin === undefined ? null : cand(v.coin);
  if (v.coin && !coin) return null;
  return {
    size: { width: v.size.width, height: v.size.height },
    blobs,
    coin,
    coinCandidates: (Array.isArray(v.coinCandidates) ? v.coinCandidates : []).map(cand).filter((c): c is NonNullable<typeof c> => c !== null),
    warnings: (Array.isArray(v.warnings) ? v.warnings : []).filter((w): w is string => typeof w === 'string'),
    elapsedMs: num(v.elapsedMs, 0),
  };
}

function photo(v: unknown): PhotoRecord | null {
  // the id names the photo's pixels in storage: one that is not safe as a key part is no photo
  if (!isObj(v) || !isSafeId(v.id) || !isObj(v.size)) return null;
  const coinDiameterMm = numIn(v.coinDiameterMm, DEFAULT_COIN_DIAMETER_MM, 1, 200);
  const coinOverride = ellipse(v.coinOverride);
  const an = analysis(v.analysis);
  // The calibration is derived data: recompute it from what it derives from instead of trusting it.
  let calibration: PhotoRecord['calibration'] = null;
  const src = coinCalibrationSource(coinOverride, an?.coin);
  const size = { width: Math.max(0, num(v.size.width, 0)), height: Math.max(0, num(v.size.height, 0)) };
  if (src) {
    try {
      calibration = computeCalibration(
        src.ellipse,
        coinDiameterMm,
        size.width > 0 && size.height > 0 ? { tilt: src.tilt, imageSize: size } : { tilt: src.tilt },
      );
    } catch {
      calibration = null;
    }
  }
  const out: PhotoRecord = {
    id: v.id,
    name: str(v.name, 'photo'),
    size,
    url: '',
    coinDiameterMm,
    seg: seg(v.seg),
    strokes: strokes(v.strokes),
    coinOverride,
    analysis: an,
    calibration,
    excludedBlobs: (Array.isArray(v.excludedBlobs) ? v.excludedBlobs : []).map(pxBox).filter((b): b is PxBox => b !== null),
  };
  if (an && typeof v.analysisKey === 'string') out.analysisKey = v.analysisKey;
  return out;
}

export function bin(v: unknown): BinSpec {
  const d = defaultBinSpec();
  const b = isObj(v) ? v : {};
  const bed = isObj(b.bedSizeMm) ? b.bedSizeMm : {};
  const units = (x: unknown, def: number, max: number) => clamp(Math.round(num(x, def)), 1, max);
  return {
    unitsX: units(b.unitsX, d.unitsX, MAX_GRID_UNITS),
    unitsY: units(b.unitsY, d.unitsY, MAX_GRID_UNITS),
    heightUnits: isNum(b.heightUnits) ? units(b.heightUnits, 3, MAX_HEIGHT_UNITS) : 'auto',
    floorMm: numIn(b.floorMm, d.floorMm, 0, 100),
    wallMm: numIn(b.wallMm, d.wallMm, 0, 100),
    stackingLip: b.stackingLip === true,
    magnetHoles: b.magnetHoles === true,
    screwHoles: b.screwHoles === true,
    bedSizeMm: { x: numIn(bed.x, d.bedSizeMm.x, 1, 10000), y: numIn(bed.y, d.bedSizeMm.y, 1, 10000) },
    maxPieceUnitsX: units(b.maxPieceUnitsX, d.maxPieceUnitsX, MAX_GRID_UNITS),
    maxPieceUnitsY: units(b.maxPieceUnitsY, d.maxPieceUnitsY, MAX_GRID_UNITS),
    coverage: b.coverage === 'full' || b.coverage === 'used-cells' ? b.coverage : d.coverage,
    seams: b.seams === 'balanced' || b.seams === 'avoid-cutouts' ? b.seams : d.seams,
  };
}

/**
 * Make an untrusted object safe to use as a Project. Throws if it is not a project at all.
 */
export function normalizeProject(raw: unknown): Project {
  if (!isObj(raw) || raw.version !== 1 || !Array.isArray(raw.photos) || !Array.isArray(raw.tools)) {
    throw new Error('This is not a Gridfinity Tool Tool project (version 1).');
  }
  const photos: PhotoRecord[] = [];
  const seenPhotos = new Set<string>();
  for (const p of raw.photos as unknown[]) {
    const ok = photo(p);
    if (ok && !seenPhotos.has(ok.id)) {
      seenPhotos.add(ok.id);
      photos.push(ok);
    }
  }
  const tools: ToolItem[] = [];
  const seenTools = new Set<string>();
  for (const t of raw.tools as unknown[]) {
    const ok = tool(t);
    if (ok && !seenTools.has(ok.id)) {
      seenTools.add(ok.id);
      tools.push(ok);
    }
  }
  const defaults = projectDefaults(raw.defaults);
  // A tool follows the project defaults only when its stored outline parameters already equal
  // them (tools saved before project defaults existed included), so no tuned pocket ever changes.
  for (const t of tools) t.useProjectDefaults = t.useProjectDefaults !== false && sameOutlineParams(t.outlineParams, defaults.outline);
  const out: Project = {
    version: 1,
    // the id becomes part of storage keys: anything but a plain id is replaced
    id: isSafeId(raw.id) ? raw.id : crypto.randomUUID(),
    name: str(raw.name, 'Untitled'),
    kind: raw.kind === 'drawer' ? 'drawer' : 'single',
    defaults,
    photos,
    tools,
    features: list(raw.features, feature),
    regions: list(raw.regions, region),
    bin: bin(raw.bin),
  };
  // A feature attached to a tool that is not in the file is kept as a free one, at its stored numbers.
  for (const f of out.features) if (f.parentToolId && !seenTools.has(f.parentToolId)) delete f.parentToolId;
  // Regions by the planner's own rules (inside the grid, clipped; none overlapping an earlier one),
  // so what is stored is exactly what is built.
  out.regions = validateRegions(out.regions, out.bin.unitsX, out.bin.unitsY);
  // Tools, features and regions are all addressed by id (selection, pieces): one id, one item. A
  // repeated entry of one list was dropped above; an id that another kind already uses is replaced.
  const usedIds = new Set(tools.map((t) => t.id));
  for (const item of [...out.features, ...out.regions]) {
    while (usedIds.has(item.id)) item.id = crypto.randomUUID();
    usedIds.add(item.id);
  }
  const inner = raw.drawerInnerMm;
  if (isObj(inner) && isNum(inner.x) && isNum(inner.y) && inner.x > 0 && inner.y > 0) {
    out.drawerInnerMm = { x: Math.min(inner.x, MAX_COORD_MM), y: Math.min(inner.y, MAX_COORD_MM) };
  }
  return out;
}
