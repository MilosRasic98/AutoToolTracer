/**
 * Domain actions: every change the UI makes to the project goes through one of these.
 */
import { DEFAULT_COIN_DIAMETER_MM } from '@/core/coins';
import { defaultBinSpec, defaultProjectDefaults, defaultSegParams, DEFAULT_POCKET_DEPTH_MM } from '@/core/defaults';
import { centroid, normalizeAngleDeg } from '@/core/geometry2d';
import type {
  BinSpec,
  Calibration,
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
  Ring,
  SegmentationParams,
  ToolItem,
} from '@/core/types';
import { applyAffine, composeAffine, invertAffine } from '@/core/geometry2d';
import { MAX_HEIGHT_UNITS } from '@/gridfinity';
import { alignToGridRotationDeg, autoArrange, fitBinToTools, toolPocketLocal, type LayoutExtras } from '@/layout';
import { suggestFingerCutouts } from '@/outline';
import { barShape, centreOn, pliersShape, wrenchShape } from '@/outline/testShapes';
import { computeCalibration } from '@/vision/calibration';
import { coinCalibrationSource } from './coinCalibration';
import { activeRegions, copiesForTool, dropOrphanFeatures, scaleAttachedFeatures } from './featureGeometry';
import { describeUndecodable, registerPhoto, unregisterPhoto } from './imageCache';
import { clampUnits, cleanAngleDeg, hasFixedGrid } from './limits';
import { outlineParams as normalizeOutlineParams, sameOutlineParams } from './projectSchema';
import { boxIoU, makeToolFromBlob, MATCH_MIN_IOU, nextToolName, relinkTools } from './relink';
import { getProject, projectToken, useProjectStore, type UpdateOptions } from './store';
import { clampSizeCorrection, sizeCorrectionForRealSpan, sizeCorrectionPatch } from './toolGeometry';
import { useUi } from './ui';
import { vision } from './visionService';

export const uid = (): string => crypto.randomUUID();

const update = (fn: Parameters<ReturnType<typeof useProjectStore.getState>['update']>[0], opts?: UpdateOptions) =>
  useProjectStore.getState().update(fn, opts);

// ------------------------------------------------------------------------------------------
// Limits shared by every input path
// ------------------------------------------------------------------------------------------

/** How far outside the grid footprint a tool's origin may be parked, mm. */
export const PLACEMENT_MARGIN_MM = 150;
export const POCKET_DEPTH_MIN_MM = 0.2;
export const POCKET_DEPTH_MAX_MM = 150;

const finiteOr = (v: number, fallback: number): number => (Number.isFinite(v) ? v : fallback);

export { clampUnits, cleanAngleDeg, hasFixedGrid } from './limits';

/** Keep a placement finite and within the bin plus a parking margin. */
export function clampPlacement(pl: Placement, bin: Pick<BinSpec, 'unitsX' | 'unitsY'>): Placement {
  const w = clampUnits(bin.unitsX) * 42;
  const h = clampUnits(bin.unitsY) * 42;
  const x = Math.min(w + PLACEMENT_MARGIN_MM, Math.max(-PLACEMENT_MARGIN_MM, finiteOr(pl.x, w / 2)));
  const y = Math.min(h + PLACEMENT_MARGIN_MM, Math.max(-PLACEMENT_MARGIN_MM, finiteOr(pl.y, h / 2)));
  const rotationDeg = finiteOr(pl.rotationDeg, 0);
  if (x === pl.x && y === pl.y && rotationDeg === pl.rotationDeg) return pl;
  return { x, y, rotationDeg, flipped: !!pl.flipped };
}

// ------------------------------------------------------------------------------------------
// Placement helpers
// ------------------------------------------------------------------------------------------

export interface ArrangeOptions {
  /** a drawer: the grid stays exactly as it is */
  fixedGrid?: boolean;
  /** features of the project: attached ones are packed with their tool, free ones are obstacles */
  features?: Feature[];
  /** drawer regions (regular bins, empty areas): obstacles */
  regions?: GridRegion[];
}

export interface ArrangeResult {
  tools: ToolItem[];
  bin: BinSpec;
  /** the features, with the free ones moved along when a single holder was re-centred */
  features: Feature[];
  /** ids of the tools that found no room: they are where they were (or still in the tray) */
  notPlaced: string[];
}

/** One unit more along the shorter side (the squarer result), or null at the grid limit. */
function grownBin(bin: BinSpec): BinSpec | null {
  const ux = clampUnits(bin.unitsX);
  const uy = clampUnits(bin.unitsY);
  const next = ux <= uy ? { unitsX: clampUnits(ux + 1), unitsY: uy } : { unitsX: ux, unitsY: clampUnits(uy + 1) };
  if (next.unitsX === ux && next.unitsY === uy) {
    const other = { unitsX: clampUnits(ux + 1), unitsY: clampUnits(uy + 1) };
    return other.unitsX === ux && other.unitsY === uy ? null : { ...bin, ...other };
  }
  return { ...bin, ...next };
}

/**
 * Auto-arrange ALL tools. Pure.
 *
 * Single holder (default): the bin is resized to fit them, as tightly as the grid allows.
 * `fixedGrid` (a drawer): the grid stays exactly as it is and the tools are packed inside it,
 * centred; if they cannot all fit they are still centred and the layout check reports what
 * sticks out.
 *
 * With obstacles (`regions`, free `features`) the tools go into the free space around them and
 * nothing is re-centred afterwards. A tool that finds no room is listed in `notPlaced` and left
 * where it was; a single holder first grows, a unit at a time, to make room.
 */
export function arrangeAndFit(tools: ToolItem[], bin: BinSpec, opts: ArrangeOptions = {}): ArrangeResult {
  const features = opts.features ?? [];
  if (tools.length === 0) return { tools, bin, features, notPlaced: [] };
  const regions = opts.fixedGrid ? (opts.regions ?? []) : [];
  const toolIds = new Set(tools.map((t) => t.id));
  const obstacles = regions.length > 0 || features.some((f) => !f.parentToolId || !toolIds.has(f.parentToolId));
  const extras: LayoutExtras | undefined = features.length > 0 || regions.length > 0 ? { features, regions } : undefined;
  const arrange = (b: BinSpec) => (extras ? autoArrange(tools, b, extras) : autoArrange(tools, b));

  let workBin = bin;
  let placements = arrange(workBin);
  if (!opts.fixedGrid && obstacles) {
    // make room instead of leaving tools out: this bin may grow
    for (let guard = 0; guard < 12 && tools.some((t) => !placements[t.id]); guard++) {
      const bigger = grownBin(workBin);
      if (!bigger) break;
      workBin = bigger;
      placements = arrange(workBin);
    }
  }
  const notPlaced = tools.filter((t) => !placements[t.id]).map((t) => t.id);
  let next = tools.map((t) => (placements[t.id] ? { ...t, placement: placements[t.id]! } : t));
  let nextFeatures = features;
  let nextBin = workBin;

  if (opts.fixedGrid) {
    if (!obstacles) {
      // `fit.shift` centres the tools in the fitted grid; centre them in the actual one instead.
      const fit = features.length > 0 ? fitBinToTools(next, workBin, { features }) : fitBinToTools(next, workBin);
      const shift = {
        x: fit.shift.x + ((clampUnits(workBin.unitsX) - fit.unitsX) * 42) / 2,
        y: fit.shift.y + ((clampUnits(workBin.unitsY) - fit.unitsY) * 42) / 2,
      };
      if (Math.abs(shift.x) > 1e-6 || Math.abs(shift.y) > 1e-6) {
        next = next.map((t) => (t.placement ? { ...t, placement: { ...t.placement, x: t.placement.x + shift.x, y: t.placement.y + shift.y } } : t));
      }
    }
  } else {
    // everything that has a footprint counts; the shift moves the tools and the FREE features
    const fit = extras ? fitBinToTools(next, workBin, { features }) : fitBinToTools(next, workBin);
    const unitsX = clampUnits(fit.unitsX, workBin.unitsX);
    const unitsY = clampUnits(fit.unitsY, workBin.unitsY);
    if (unitsX !== bin.unitsX || unitsY !== bin.unitsY) nextBin = { ...bin, unitsX, unitsY };
    else nextBin = bin;
    const { shift } = fit;
    if (Math.abs(shift.x) > 1e-6 || Math.abs(shift.y) > 1e-6) {
      next = next.map((t) => (t.placement ? { ...t, placement: { ...t.placement, x: t.placement.x + shift.x, y: t.placement.y + shift.y } } : t));
      if (features.some((f) => !f.parentToolId)) {
        nextFeatures = features.map((f) => (f.parentToolId ? f : { ...f, x: Math.round((f.x + shift.x) * 1000) / 1000, y: Math.round((f.y + shift.y) * 1000) / 1000 }));
      }
    }
  }
  next = next.map((t) => {
    if (!t.placement) return t;
    const pl = clampPlacement(t.placement, nextBin);
    return pl === t.placement ? t : { ...t, placement: pl };
  });
  return { tools: next, bin: nextBin, features: nextFeatures, notPlaced };
}

/** What `arrangeAndFit` needs to know about a project besides its tools and bin. */
export function arrangeOptionsFor(project: Pick<Project, 'kind' | 'features' | 'regions'>): ArrangeOptions {
  return { fixedGrid: hasFixedGrid(project), features: project.features, regions: activeRegions(project) };
}

function sameCalibration(a: Calibration | null, b: Calibration | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.coinDiameterMm === b.coinDiameterMm && a.pxToMm.every((v, i) => v === b.pxToMm[i]);
}

export function calibrationFor(
  photo: Pick<PhotoRecord, 'coinOverride' | 'analysis' | 'coinDiameterMm' | 'size'>,
): Calibration | null {
  const src = coinCalibrationSource(photo.coinOverride, photo.analysis?.coin);
  if (!src || !(photo.coinDiameterMm > 0)) return null;
  try {
    // The image size lets the 'auto' tilt rule account for where the coin sits in the frame.
    const sized = photo.size.width > 0 && photo.size.height > 0;
    return computeCalibration(src.ellipse, photo.coinDiameterMm, sized ? { tilt: src.tilt, imageSize: photo.size } : { tilt: src.tilt });
  } catch {
    return null;
  }
}

/**
 * The derived changes of a photo sync, addressed by id so that the same patch can be applied to
 * the live project and (when a drag is in progress) to the drag's base state.
 */
export interface SyncPatch {
  photoId: string;
  /** undefined = leave as is */
  calibration?: Calibration | null;
  /** changed fields per tool id */
  tools: Map<string, Partial<ToolItem>>;
  removed: Set<string>;
  created: ToolItem[];
  /** set when the first tools were arranged automatically */
  placements?: Record<string, Placement | null>;
  bin?: { unitsX: number; unitsY: number };
  /** free features that moved along when the first layout was centred, by id */
  featurePositions?: Record<string, { x: number; y: number }>;
}

const SYNCED_FIELDS = ['outline', 'holes', 'pxToLocal', 'blobId', 'blobBoxPx', 'detached', 'fingerCutouts'] as const;

/** Work out what a photo's current analysis / calibration means for the tools. Pure. */
export function planPhotoSync(project: Project, photoId: string, newId: () => string = uid): SyncPatch | null {
  const photo = project.photos.find((p) => p.id === photoId);
  if (!photo) return null;
  const calibration = calibrationFor(photo);
  const patch: SyncPatch = { photoId, tools: new Map(), removed: new Set(), created: [] };
  if (!sameCalibration(photo.calibration, calibration)) patch.calibration = calibration;
  if (photo.analysis) {
    const res = relinkTools({
      photoId,
      tools: project.tools,
      analysis: photo.analysis,
      calibration,
      excluded: photo.excludedBlobs ?? [],
      newId,
      defaults: project.defaults,
    });
    const byId = new Map(res.tools.map((t) => [t.id, t]));
    for (const old of project.tools) {
      const next = byId.get(old.id);
      if (!next || next === old) continue;
      const diff: Partial<ToolItem> = {};
      for (const key of SYNCED_FIELDS) {
        if (next[key] !== old[key]) (diff as Record<string, unknown>)[key] = next[key];
      }
      if (Object.keys(diff).length > 0) patch.tools.set(old.id, diff);
    }
    for (const id of res.removedIds) patch.removed.add(id);
    patch.created = res.tools.filter((t) => res.createdIds.includes(t.id));
    const hadPlaced = project.tools.some((t) => t.placement && !patch.removed.has(t.id));
    if (patch.created.length > 0 && !hadPlaced) {
      // The first tools of the project: lay them out and (single holder) size the bin for them.
      const arranged = arrangeAndFit(res.tools, project.bin, arrangeOptionsFor(project));
      patch.placements = {};
      for (const t of arranged.tools) patch.placements[t.id] = t.placement;
      patch.bin = { unitsX: arranged.bin.unitsX, unitsY: arranged.bin.unitsY };
      if (arranged.features !== project.features) {
        patch.featurePositions = {};
        arranged.features.forEach((f, i) => {
          const old = project.features[i];
          if (old && (old.x !== f.x || old.y !== f.y)) patch.featurePositions![f.id] = { x: f.x, y: f.y };
        });
      }
    }
  }
  const empty =
    patch.calibration === undefined && patch.tools.size === 0 && patch.removed.size === 0 && patch.created.length === 0 && !patch.placements;
  return empty ? null : patch;
}

/** Apply a SyncPatch to a project draft (tolerates tools / photos that are not there). */
export function applySyncPatch(p: Project, patch: SyncPatch): void {
  if (patch.calibration !== undefined) {
    const ph = p.photos.find((x) => x.id === patch.photoId);
    if (ph) ph.calibration = patch.calibration;
  }
  if (patch.removed.size > 0) {
    p.tools = p.tools.filter((t) => !patch.removed.has(t.id));
    dropOrphanFeatures(p);
  }
  if (patch.tools.size > 0) {
    for (const t of p.tools) {
      const diff = patch.tools.get(t.id);
      if (!diff) continue;
      if (diff.pxToLocal && p.features.some((f) => f.parentToolId === t.id)) {
        // The tool's frame was rescaled about its origin (a corrected coin): what is attached to
        // the tool keeps its place on it, exactly like the finger cutouts do.
        try {
          const m = composeAffine(diff.pxToLocal, invertAffine(t.pxToLocal));
          scaleAttachedFeatures(p, t.id, (v) => applyAffine(m, v));
        } catch {
          /* a singular frame: leave the features where they are */
        }
      }
      Object.assign(t, diff);
    }
  }
  for (const t of patch.created) if (!p.tools.some((x) => x.id === t.id)) p.tools.push(t);
  if (patch.placements) {
    for (const t of p.tools) {
      const pl = patch.placements[t.id];
      if (pl !== undefined) t.placement = pl;
    }
  }
  if (patch.bin) {
    p.bin.unitsX = patch.bin.unitsX;
    p.bin.unitsY = patch.bin.unitsY;
  }
  if (patch.featurePositions) {
    for (const f of p.features) {
      const pos = patch.featurePositions[f.id];
      if (pos && !f.parentToolId) {
        f.x = pos.x;
        f.y = pos.y;
      }
    }
  }
}

/**
 * Apply a change to a photo, then bring everything that depends on it up to date: the
 * calibration, the tools linked to its blobs (outlines refreshed in place, new blobs become
 * tools, untouched tools of vanished blobs go), and - when these are the first tools of the
 * project - the layout and the bin size. The derived part is never its own undo step.
 */
function syncPhoto(photoId: string, mutate: ((photo: PhotoRecord) => void) | null, opts?: UpdateOptions): void {
  if (!getProject().photos.some((p) => p.id === photoId)) return;
  update((p) => {
    const photo = p.photos.find((ph) => ph.id === photoId);
    if (photo && mutate) mutate(photo);
  }, opts);
  const mid = getProject();
  const patch = planPhotoSync(mid, photoId);
  if (!patch) return;
  if (patch.created.length > 0 && !patch.placements) {
    // The user already has a layout: do not disturb it, new tools wait in the tray.
    const n = patch.created.length;
    useUi.getState().toast(`${n} new ${n === 1 ? 'tool is' : 'tools are'} waiting in the tray of the Workbench.`);
  }
  update((p) => applySyncPatch(p, patch), { history: 'skip' });
  const ui = useUi.getState();
  if (ui.selectedToolId && patch.removed.has(ui.selectedToolId)) ui.selectTool(null);
  // The first tools have just been laid out: select one, so that its settings panel is what the
  // user finds on the workbench (it is not obvious that clicking a tool opens it).
  if (patch.placements && patch.created.length > 0) selectFirstIfNone(patch.created.map((t) => t.id));
}

/** With nothing selected, select the first of `toolIds` that is on the bin (else the first). */
export function selectFirstIfNone(toolIds: readonly string[]): void {
  const ui = useUi.getState();
  if (ui.selection || toolIds.length === 0) return;
  const tools = getProject().tools.filter((t) => toolIds.includes(t.id));
  const pick = tools.find((t) => t.placement) ?? tools[0];
  if (pick) ui.selectTool(pick.id);
}

// ------------------------------------------------------------------------------------------
// Photos
// ------------------------------------------------------------------------------------------

/**
 * Add a photo to the open project. Decoding a large photo takes a moment: if another project has
 * been opened by the time it is done, the photo belonged to the project that is no longer open
 * and is dropped (never added to whatever is open now). Resolves with the photo id, or null.
 */
export async function addPhotoBlob(blob: Blob, name: string, stillOpen: () => boolean = projectToken()): Promise<string | null> {
  const id = uid();
  vision.warmUp(); // OpenCV loads while the photo is decoded
  let reg: { url: string; size: { width: number; height: number } };
  try {
    reg = await registerPhoto(id, blob);
  } catch {
    if (stillOpen()) useUi.getState().toast(describeUndecodable(name, blob.type), 'error');
    return null;
  }
  if (!stillOpen()) {
    unregisterPhoto(id);
    return null;
  }
  update((p) => {
    p.photos.push({
      id,
      name,
      size: reg.size,
      url: reg.url,
      coinDiameterMm: DEFAULT_COIN_DIAMETER_MM,
      seg: defaultSegParams(),
      strokes: [],
      coinOverride: null,
      analysis: null,
      calibration: null,
      excludedBlobs: [],
    });
  });
  useUi.getState().set({ selectedPhotoId: id, view: 'photo', photoTool: 'pan' });
  return id;
}

export async function addPhotoFiles(files: readonly File[]): Promise<void> {
  const images = files.filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif|bmp|gif|avif|tiff?)$/i.test(f.name));
  if (images.length === 0 && files.length > 0) {
    useUi.getState().toast('Drop image files (JPEG, PNG, WebP).', 'error');
    return;
  }
  // every file of this drop goes to the project that was open when it was dropped, or nowhere
  const stillOpen = projectToken();
  for (const f of images) {
    if (!stillOpen()) return;
    await addPhotoBlob(f, f.name, stillOpen);
  }
}

export const SAMPLE_PHOTO_URL = `${import.meta.env?.BASE_URL ?? './'}samples/pliers-coin.jpg`;

export async function loadSamplePhoto(): Promise<string | null> {
  const stillOpen = projectToken();
  try {
    const res = await fetch(SAMPLE_PHOTO_URL);
    if (!res.ok) throw new Error(String(res.status));
    const blob = await res.blob();
    return stillOpen() ? await addPhotoBlob(blob, 'pliers-coin.jpg', stillOpen) : null;
  } catch {
    if (stillOpen()) useUi.getState().toast('The sample photo could not be loaded.', 'error');
    return null;
  }
}

export function removePhoto(photoId: string): void {
  update((p) => {
    p.photos = p.photos.filter((ph) => ph.id !== photoId);
    p.tools = p.tools.filter((t) => t.photoId !== photoId);
    dropOrphanFeatures(p); // what was attached to those tools goes with them
  });
  const ui = useUi.getState();
  const project = getProject();
  if (ui.selectedPhotoId === photoId) ui.set({ selectedPhotoId: project.photos[0]?.id ?? null });
  if (ui.selectedToolId && !project.tools.some((t) => t.id === ui.selectedToolId)) ui.selectTool(null);
  if (project.photos.length === 0) ui.set({ view: 'workbench' });
}

export function setCoinDiameter(photoId: string, mm: number): void {
  syncPhoto(photoId, (ph) => void (ph.coinDiameterMm = mm), { coalesceKey: `coin-d:${photoId}` });
}

export function setCoinOverride(photoId: string, ellipse: EllipsePx | null, opts?: UpdateOptions): void {
  syncPhoto(photoId, (ph) => void (ph.coinOverride = ellipse), opts);
}

export function patchSeg(photoId: string, patch: Partial<SegmentationParams>): void {
  const key = Object.keys(patch).sort().join(',');
  update(
    (p) => {
      const ph = p.photos.find((x) => x.id === photoId);
      if (ph) Object.assign(ph.seg, patch);
    },
    { coalesceKey: `seg:${photoId}:${key}` },
  );
}

export function resetSeg(photoId: string): void {
  update((p) => {
    const ph = p.photos.find((x) => x.id === photoId);
    if (ph) ph.seg = defaultSegParams();
  });
}

export function addStroke(photoId: string, stroke: MaskStroke): void {
  update((p) => {
    const ph = p.photos.find((x) => x.id === photoId);
    if (ph) ph.strokes.push(stroke);
  });
}

export function clearStrokes(photoId: string): void {
  update((p) => {
    const ph = p.photos.find((x) => x.id === photoId);
    if (ph && ph.strokes.length) ph.strokes = [];
  });
}

/** A finished detection: store it and re-attach the tools. Not an undo step. */
export function applyAnalysis(photoId: string, analysis: PhotoAnalysis, key: string): void {
  syncPhoto(
    photoId,
    (ph) => {
      ph.analysis = analysis;
      ph.analysisKey = key;
    },
    { history: 'skip' },
  );
}

/** Use / stop using a detected blob as a tool. */
export function toggleBlobUse(photoId: string, blobId: string): void {
  const project = getProject();
  const photo = project.photos.find((p) => p.id === photoId);
  const blob = photo?.analysis?.blobs.find((b) => b.id === blobId);
  if (!photo || !blob || blob.kind === 'coin') return;
  const linked = project.tools.filter(
    (t) => t.photoId === photoId && !t.detached && t.blobBoxPx && boxIoU(t.blobBoxPx, blob.bboxPx) >= MATCH_MIN_IOU,
  );
  if (linked.length > 0) {
    const ids = new Set(linked.map((t) => t.id));
    update((p) => {
      p.tools = p.tools.filter((t) => !ids.has(t.id));
      dropOrphanFeatures(p);
      const ph = p.photos.find((x) => x.id === photoId);
      if (ph) (ph.excludedBlobs ??= []).push({ ...blob.bboxPx });
    });
    const ui = useUi.getState();
    if (ui.selectedToolId && ids.has(ui.selectedToolId)) ui.selectTool(null);
    ui.toast(`"${linked[0]!.name}" is no longer a tool. Click the outline again or undo to bring it back.`);
    return;
  }
  if (!photo.calibration) {
    useUi.getState().toast('Set the coin first: without it the tool has no scale.', 'error');
    return;
  }
  const hadPlaced = project.tools.some((t) => t.placement);
  const tool = makeToolFromBlob({
    id: uid(),
    name: nextToolName(project.tools),
    photoId,
    blob,
    calibration: photo.calibration,
    newId: uid,
    defaults: project.defaults,
  });
  let tools = [...project.tools, tool];
  let bin = project.bin;
  let features = project.features;
  if (!hadPlaced) ({ tools, bin, features } = arrangeAndFit(tools, bin, arrangeOptionsFor(project)));
  update((p) => {
    const ph = p.photos.find((x) => x.id === photoId);
    if (ph) ph.excludedBlobs = (ph.excludedBlobs ?? []).filter((box) => boxIoU(box, blob.bboxPx) < MATCH_MIN_IOU);
    p.tools = tools;
    p.bin = bin;
    if (features !== project.features) p.features = features;
  });
  if (!hadPlaced) selectFirstIfNone([tool.id]);
}

// ------------------------------------------------------------------------------------------
// Tools
// ------------------------------------------------------------------------------------------

/**
 * A user edit of one tool. Besides running `fn` it marks the tool as touched (a detection will
 * no longer remove it on its own) and keeps its numbers within the shared limits.
 */
export function patchTool(toolId: string, fn: (tool: ToolItem) => void, opts?: UpdateOptions): void {
  update((p) => {
    const t = p.tools.find((x) => x.id === toolId);
    if (!t) return;
    fn(t);
    if (t.pristine) delete t.pristine;
    if (t.placement) {
      const pl = clampPlacement(t.placement, p.bin);
      if (pl !== t.placement) t.placement = pl;
    }
    if (!Number.isFinite(t.pocketDepthMm)) t.pocketDepthMm = DEFAULT_POCKET_DEPTH_MM;
    t.pocketDepthMm = Math.min(POCKET_DEPTH_MAX_MM, Math.max(POCKET_DEPTH_MIN_MM, t.pocketDepthMm));
  }, opts);
}

/**
 * Change a tool's own pocket-shape settings. A tool that followed the project's settings becomes
 * an override by this (the UI only offers the controls once "Use project settings" is unticked).
 */
export function patchOutlineParams(toolId: string, patch: Partial<OutlineParams>): void {
  const key = Object.keys(patch).sort().join(',');
  patchTool(
    toolId,
    (t) => {
      Object.assign(t.outlineParams, patch);
      if (t.useProjectDefaults !== false && !sameOutlineParams(t.outlineParams, getProject().defaults.outline)) t.useProjectDefaults = false;
    },
    { coalesceKey: `op:${toolId}:${key}` },
  );
}

// ---- project-wide pocket settings and the tools that follow them ----

/**
 * Give every tool that follows the project's settings (`useProjectDefaults !== false`) the
 * project's pocket-shape settings. Only tools whose values actually differ are written, so the
 * others keep their identity (and everything memoised on it). Returns how many changed.
 * Call inside a store update: the caller's update is the one undo step.
 */
export function mirrorProjectDefaults(p: Project): number {
  let changed = 0;
  for (const t of p.tools) {
    if (t.useProjectDefaults === false) continue;
    if (sameOutlineParams(t.outlineParams, p.defaults.outline)) continue;
    t.outlineParams = { ...p.defaults.outline };
    changed++;
  }
  return changed;
}

export interface ProjectDefaultsPatch {
  outline?: Partial<OutlineParams>;
  pocketDepthMm?: number;
  autoFingerCutout?: boolean;
}

function applyDefaultsPatch(d: ProjectDefaults, patch: ProjectDefaultsPatch): void {
  if (patch.outline) {
    const clean = normalizeOutlineParams({ ...d.outline, ...patch.outline });
    for (const key of Object.keys(clean) as (keyof OutlineParams)[]) {
      if (d.outline[key] !== clean[key]) (d.outline as unknown as Record<string, unknown>)[key] = clean[key];
    }
  }
  if (patch.pocketDepthMm !== undefined && Number.isFinite(patch.pocketDepthMm)) {
    d.pocketDepthMm = Math.min(POCKET_DEPTH_MAX_MM, Math.max(POCKET_DEPTH_MIN_MM, patch.pocketDepthMm));
  }
  if (patch.autoFingerCutout !== undefined) d.autoFingerCutout = !!patch.autoFingerCutout;
}

/**
 * Change the project-wide pocket settings. Tools that follow them change with them, in the same
 * undo step; tools with their own settings are not touched. The default pocket depth and the
 * automatic finger cutout only apply to tools created from now on.
 */
export function patchProjectDefaults(patch: ProjectDefaultsPatch, coalesceKey?: string): void {
  const keys = [...Object.keys(patch.outline ?? {}), ...Object.keys(patch).filter((k) => k !== 'outline')].sort().join(',');
  update(
    (p) => {
      applyDefaultsPatch(p.defaults, patch);
      mirrorProjectDefaults(p);
    },
    { coalesceKey: coalesceKey ?? `defaults:${keys}` },
  );
}

/**
 * Tick / untick "Use project settings" on a tool. Ticking snaps its pocket-shape settings back
 * to the project's; unticking keeps the current values, which become the tool's own.
 */
export function setUseProjectDefaults(toolId: string, on: boolean): void {
  patchTool(toolId, (t) => {
    t.useProjectDefaults = on;
    if (on) {
      const d = getProject().defaults.outline;
      if (!sameOutlineParams(t.outlineParams, d)) t.outlineParams = { ...d };
    }
  });
}

/**
 * Make one tool's pocket-shape settings the project's settings: the tool follows the project
 * from now on, and so does every other tool that does (one undo step). Returns how many OTHER
 * tools changed.
 */
export function makeToolSettingsProjectDefaults(toolId: string): number {
  const src = getProject().tools.find((t) => t.id === toolId);
  if (!src) return 0;
  let changed = 0;
  update((p) => {
    applyDefaultsPatch(p.defaults, { outline: { ...src.outlineParams } });
    const t = p.tools.find((x) => x.id === toolId);
    if (t) {
      if (t.useProjectDefaults === false) t.useProjectDefaults = true;
      if (t.pristine) delete t.pristine;
    }
    changed = mirrorProjectDefaults(p);
  });
  return changed;
}

export function setPlacement(toolId: string, placement: Placement | null, opts?: UpdateOptions): void {
  patchTool(toolId, (t) => void (t.placement = placement), opts);
}

export function renameTool(toolId: string, name: string): void {
  const clean = name.trim();
  if (!clean) return;
  patchTool(toolId, (t) => void (t.name = clean), { coalesceKey: `name:${toolId}` });
}

export function deleteTool(toolId: string): void {
  const tool = getProject().tools.find((t) => t.id === toolId);
  if (!tool) return;
  update((p) => {
    p.tools = p.tools.filter((t) => t.id !== toolId);
    // Its label and whatever else is attached to it go with it (and come back with one undo).
    dropOrphanFeatures(p);
    // Duplicates of the deleted tool: the first one becomes the owner of the blob.
    const dups = p.tools.filter((t) => t.duplicateOf === toolId);
    if (dups.length > 0) {
      const head = dups[0]!;
      delete head.duplicateOf;
      for (const d of dups.slice(1)) d.duplicateOf = head.id;
    }
    // The blob must not come back as a new tool on the next detection (unless a duplicate still uses it).
    const box = tool.blobBoxPx;
    const ph = p.photos.find((x) => x.id === tool.photoId);
    const stillUsed = p.tools.some((t) => t.photoId === tool.photoId && t.blobBoxPx && box && boxIoU(t.blobBoxPx, box) >= MATCH_MIN_IOU);
    if (ph && box && !stillUsed) (ph.excludedBlobs ??= []).push({ ...box });
  });
  const ui = useUi.getState();
  if (ui.selectedToolId === toolId) ui.selectTool(null);
}

export function duplicateTool(toolId: string): string | null {
  const project = getProject();
  const tool = project.tools.find((t) => t.id === toolId);
  if (!tool) return null;
  const id = uid();
  const copy: ToolItem = {
    ...tool,
    id,
    name: `${tool.name} copy`,
    outlineParams: { ...tool.outlineParams },
    fingerCutouts: tool.fingerCutouts.map((c) => ({ ...c, id: uid() })),
    placement: tool.placement
      ? clampPlacement({ ...tool.placement, x: tool.placement.x + 8, y: tool.placement.y - 8 }, project.bin)
      : null,
    // A duplicate deliberately shares its source's blob (and follows it through re-detections).
    duplicateOf: tool.duplicateOf ?? tool.id,
  };
  delete copy.pristine;
  // what is attached to the tool is copied with it
  const attached = copiesForTool(project.features, toolId, id, uid);
  update((p) => {
    const i = p.tools.findIndex((t) => t.id === toolId);
    p.tools.splice(i + 1, 0, copy);
    const src = p.tools[i];
    if (src?.pristine) delete src.pristine; // duplicating it is working with it
    if (attached.length > 0) p.features.push(...attached);
  });
  useUi.getState().selectTool(id);
  return id;
}

/** Back to what a new tool of this project gets: the project's pocket settings and default depth. */
export function resetToolSettings(toolId: string): void {
  const d = getProject().defaults;
  patchTool(toolId, (t) => {
    if (t.useProjectDefaults === false) t.useProjectDefaults = true;
    if (!sameOutlineParams(t.outlineParams, d.outline)) t.outlineParams = { ...d.outline };
    t.pocketDepthMm = d.pocketDepthMm;
  });
}

// ---- finger cutouts ----

export function addFingerCutout(toolId: string, shape: FingerCutout['shape']): string | null {
  const tool = getProject().tools.find((t) => t.id === toolId);
  if (!tool) return null;
  const id = uid();
  const cutout: FingerCutout = {
    id,
    shape,
    x: 0,
    y: 0,
    diameterMm: 20,
    lengthMm: shape === 'slot' ? 44 : 20,
    rotationDeg: 90,
    depthMm: null,
  };
  patchTool(toolId, (t) => void t.fingerCutouts.push(cutout));
  useUi.getState().set({ selectedCutoutId: id });
  return id;
}

export function suggestCutoutsFor(toolId: string): void {
  const tool = getProject().tools.find((t) => t.id === toolId);
  if (!tool) return;
  const suggested = suggestFingerCutouts(tool.outline, toolPocketLocal(tool)).map((c) => ({ ...c, id: uid() }));
  patchTool(toolId, (t) => void (t.fingerCutouts = suggested));
  useUi.getState().set({ selectedCutoutId: suggested[0]?.id ?? null });
}

export function patchFingerCutout(
  toolId: string,
  cutoutId: string,
  patch: Partial<FingerCutout>,
  opts?: UpdateOptions,
): void {
  patchTool(
    toolId,
    (t) => {
      const c = t.fingerCutouts.find((x) => x.id === cutoutId);
      if (!c) return;
      Object.assign(c, patch);
      if (c.shape === 'slot' && c.lengthMm < c.diameterMm) c.lengthMm = c.diameterMm;
    },
    opts ?? { coalesceKey: `fc:${cutoutId}:${Object.keys(patch).sort().join(',')}` },
  );
}

export function deleteFingerCutout(toolId: string, cutoutId: string): void {
  patchTool(toolId, (t) => void (t.fingerCutouts = t.fingerCutouts.filter((c) => c.id !== cutoutId)));
  const ui = useUi.getState();
  if (ui.selectedCutoutId === cutoutId) ui.set({ selectedCutoutId: null });
}

// ---- outline editing ----

/** Replace the raw outline with a hand-edited ring (tool-local mm, CCW). Holes are kept. */
export function setManualOutline(toolId: string, outline: Ring, opts?: UpdateOptions): void {
  if (outline.length < 3 || outline.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return;
  patchTool(
    toolId,
    (t) => {
      t.outline = outline;
      t.manualOutline = true;
    },
    opts,
  );
}

// ---- real-size correction ----

/** Set a tool's real-size correction factor (0.7..1.3): scales its geometry about its origin. */
export function setSizeCorrection(toolId: string, k: number): void {
  const tool = getProject().tools.find((t) => t.id === toolId);
  if (!tool) return;
  const next = clampSizeCorrection(k);
  const patch = sizeCorrectionPatch(tool, next);
  if (Object.keys(patch).length === 0) return;
  const ratio = next / clampSizeCorrection(tool.sizeCorrection);
  const store = useProjectStore.getState();
  // the tool and what is attached to it change together: one undo step
  const own = !store.gestureBase && getProject().features.some((f) => f.parentToolId === toolId);
  if (own) store.beginGesture();
  patchTool(toolId, (t) => void Object.assign(t, patch), { coalesceKey: `size:${toolId}` });
  if (getProject().features.some((f) => f.parentToolId === toolId)) {
    update((p) => scaleAttachedFeatures(p, toolId, (v) => ({ x: v.x * ratio, y: v.y * ratio })), { coalesceKey: `size:${toolId}` });
  }
  if (own) useProjectStore.getState().endGesture();
}

/** Pin the tool's longest dimension to what the user measured with calipers. */
export function setRealSpan(toolId: string, realMm: number): void {
  const tool = getProject().tools.find((t) => t.id === toolId);
  if (!tool) return;
  const k = sizeCorrectionForRealSpan(tool, realMm);
  if (k !== null) setSizeCorrection(toolId, k);
}

/** Drop the hand-edited outline and take the detected one again. */
export function resetOutline(toolId: string): void {
  const tool = getProject().tools.find((t) => t.id === toolId);
  if (!tool || tool.imageId) return; // a vault tool has no detection to go back to
  patchTool(toolId, (t) => void (t.manualOutline = false));
  syncPhoto(tool.photoId, null);
}

// ---- placement ----

export function placeTool(toolId: string, at?: { x: number; y: number }): void {
  const project = getProject();
  const tool = project.tools.find((t) => t.id === toolId);
  if (!tool) return;
  const x = at?.x ?? (project.bin.unitsX * 42) / 2;
  const y = at?.y ?? (project.bin.unitsY * 42) / 2;
  const rotationDeg = tool.placement?.rotationDeg ?? alignToGridRotationDeg(tool);
  setPlacement(toolId, clampPlacement({ x, y, rotationDeg, flipped: tool.placement?.flipped ?? false }, project.bin));
  useUi.getState().selectTool(toolId);
}

export function unplaceTool(toolId: string): void {
  setPlacement(toolId, null);
}

export function nudgeTool(toolId: string, dx: number, dy: number): void {
  patchTool(
    toolId,
    (t) => {
      if (!t.placement) return;
      t.placement.x = Math.round((t.placement.x + dx) * 1000) / 1000;
      t.placement.y = Math.round((t.placement.y + dy) * 1000) / 1000;
    },
    { coalesceKey: `nudge:${toolId}` },
  );
}

/** Turn a placed tool by `deltaDeg` (CCW positive). Repeated small turns share one undo step. */
export function rotateTool(toolId: string, deltaDeg: number): void {
  if (!Number.isFinite(deltaDeg) || deltaDeg === 0) return;
  patchTool(
    toolId,
    (t) => {
      if (t.placement) t.placement.rotationDeg = cleanAngleDeg(t.placement.rotationDeg + deltaDeg);
    },
    Math.abs(deltaDeg) < 45 ? { coalesceKey: `rot:${toolId}` } : undefined,
  );
}

/** Set a placed tool's rotation (degrees CCW). */
export function setToolRotation(toolId: string, deg: number, opts?: UpdateOptions): void {
  if (!Number.isFinite(deg)) return;
  patchTool(
    toolId,
    (t) => {
      if (t.placement) t.placement.rotationDeg = cleanAngleDeg(deg);
    },
    opts ?? { coalesceKey: `rot:${toolId}` },
  );
}

export function flipTool(toolId: string): void {
  patchTool(toolId, (t) => {
    if (t.placement) t.placement.flipped = !t.placement.flipped;
  });
}

export function autoAlignTool(toolId: string): void {
  const tool = getProject().tools.find((t) => t.id === toolId);
  if (!tool?.placement) return;
  const rotationDeg = alignToGridRotationDeg(tool);
  patchTool(toolId, (t) => {
    if (t.placement) t.placement.rotationDeg = rotationDeg;
  });
}

/**
 * Pack every tool: a single holder is resized to fit, a drawer keeps its grid (tools are packed
 * inside it, around its regular bins, empty areas and free-standing features). Returns how many
 * tools found no room; they stay where they were.
 */
export function autoArrangeAll(): number {
  const project = getProject();
  if (project.tools.length === 0) return 0;
  const { tools, bin, features, notPlaced } = arrangeAndFit(project.tools, project.bin, arrangeOptionsFor(project));
  update((p) => {
    p.tools = tools;
    p.bin = bin;
    if (features !== project.features) p.features = features;
  });
  return notPlaced.length;
}

/** Shrink / grow a single holder to the smallest grid that holds its tools and features. A drawer's grid is fixed: no-op. */
export function fitBinNow(): void {
  const project = getProject();
  if (hasFixedGrid(project)) return;
  const hasFeatures = project.features.length > 0;
  if (!project.tools.some((t) => t.placement) && !project.features.some((f) => !f.parentToolId)) return;
  const fit = hasFeatures ? fitBinToTools(project.tools, project.bin, { features: project.features }) : fitBinToTools(project.tools, project.bin);
  update((p) => {
    p.bin.unitsX = clampUnits(fit.unitsX, p.bin.unitsX);
    p.bin.unitsY = clampUnits(fit.unitsY, p.bin.unitsY);
    for (const t of p.tools) {
      if (!t.placement) continue;
      t.placement = clampPlacement({ ...t.placement, x: t.placement.x + fit.shift.x, y: t.placement.y + fit.shift.y }, p.bin);
    }
    // free features move with everything else (attached ones follow their tool)
    for (const f of p.features) {
      if (f.parentToolId) continue;
      f.x = Math.round((f.x + fit.shift.x) * 1000) / 1000;
      f.y = Math.round((f.y + fit.shift.y) * 1000) / 1000;
    }
  });
}

// ------------------------------------------------------------------------------------------
// Bin / project
// ------------------------------------------------------------------------------------------

/** Change bin settings. Units are clamped to what the planner accepts, whatever the caller passes. */
export function patchBin(patch: Partial<BinSpec>, coalesceKey?: string): void {
  const clean: Partial<BinSpec> = { ...patch };
  if (clean.unitsX !== undefined) clean.unitsX = clampUnits(clean.unitsX, getProject().bin.unitsX);
  if (clean.unitsY !== undefined) clean.unitsY = clampUnits(clean.unitsY, getProject().bin.unitsY);
  if (typeof clean.heightUnits === 'number') {
    clean.heightUnits = Math.min(MAX_HEIGHT_UNITS, Math.max(1, Math.round(finiteOr(clean.heightUnits, 3))));
  }
  for (const key of ['floorMm', 'wallMm'] as const) {
    const v = clean[key];
    if (v !== undefined && !Number.isFinite(v)) delete clean[key];
  }
  if (clean.bedSizeMm && !(Number.isFinite(clean.bedSizeMm.x) && Number.isFinite(clean.bedSizeMm.y))) delete clean.bedSizeMm;
  update(
    (p) => {
      // a smaller grid: the store cuts the regions back to it (one that is entirely outside goes)
      Object.assign(p.bin, clean);
    },
    { coalesceKey: coalesceKey ?? `bin:${Object.keys(patch).sort().join(',')}` },
  );
}

/** Project-level fields that are neither the bin nor the pocket defaults. */
export function patchProject(patch: {
  kind?: Project['kind'];
  drawerInnerMm?: { x: number; y: number } | null;
  /** when `kind` becomes 'drawer' and the height was automatic: the height to fix it at (default 3) */
  fixedHeightUnits?: number;
}): void {
  update(
    (p) => {
      if (patch.kind && patch.kind !== p.kind) {
        p.kind = patch.kind;
        // A drawer has one height for everything: "auto" becomes a fixed number of units.
        if (patch.kind === 'drawer' && typeof p.bin.heightUnits !== 'number') {
          p.bin.heightUnits = Math.min(MAX_HEIGHT_UNITS, Math.max(1, Math.round(finiteOr(patch.fixedHeightUnits ?? 3, 3))));
        }
      }
      if (patch.drawerInnerMm !== undefined) {
        const v = patch.drawerInnerMm;
        if (v && Number.isFinite(v.x) && Number.isFinite(v.y) && v.x > 0 && v.y > 0) p.drawerInnerMm = { x: v.x, y: v.y };
        else delete p.drawerInnerMm;
      }
    },
    { coalesceKey: `project:${Object.keys(patch).sort().join(',')}` },
  );
}

/**
 * Add ready-made tools (from the tool vault) to the project in one undo step, together with the
 * features attached to them. They arrive the way detected tools do: if nothing is on the bin yet
 * everything is arranged (and a single holder is sized for it), otherwise they wait in the tray.
 * Returns true when they were arranged.
 */
export function addReadyTools(newTools: ToolItem[], newFeatures: Feature[] = []): boolean {
  if (newTools.length === 0) return false;
  const project = getProject();
  const used = new Set(project.tools.map((t) => t.name));
  const named = newTools.map((t) => {
    let name = t.name;
    for (let n = 2; used.has(name); n++) name = `${t.name} ${n}`;
    used.add(name);
    if (name === t.name) return t;
    // an automatic name is not a rename by the user: the vault link remembers it as the tool's own
    return t.vaultId ? { ...t, name, vaultName: name } : { ...t, name };
  });
  const hadPlaced = project.tools.some((t) => t.placement);
  let tools = [...project.tools, ...named];
  let bin = project.bin;
  let features = newFeatures.length > 0 ? [...project.features, ...newFeatures] : project.features;
  if (!hadPlaced) ({ tools, bin, features } = arrangeAndFit(tools, bin, { ...arrangeOptionsFor(project), features }));
  update((p) => {
    p.tools = tools;
    p.bin = bin;
    if (features !== project.features) p.features = features;
  });
  const ui = useUi.getState();
  ui.set({ view: 'workbench' });
  ui.select(null);
  selectFirstIfNone(named.map((t) => t.id));
  return !hadPlaced;
}

/** Synthetic tools (no photo) for trying the workbench: a wrench, pliers and two bars. */
export function demoTools(defaults: ProjectDefaults = defaultProjectDefaults()): ToolItem[] {
  const shapes = [
    { name: 'Combination wrench', shape: wrenchShape(1, true), depth: 8 },
    { name: 'Pliers', shape: pliersShape(2, true), depth: 12 },
    { name: 'Pin punch', shape: barShape(110, 9, 3, true), depth: 9 },
    { name: 'Bit holder', shape: barShape(62, 14, 4, true), depth: 12 },
  ];
  return shapes.map(({ name, shape, depth }) => {
    const centred = centreOn(shape, centroid(shape.outline));
    const tool: ToolItem = {
      id: uid(),
      name,
      photoId: 'demo',
      blobId: '',
      outline: centred.outline,
      holes: centred.holes,
      pxToLocal: [1, 0, 0, -1, 0, 0],
      outlineParams: { ...defaults.outline },
      pocketDepthMm: depth,
      fingerCutouts: [],
      placement: null,
      useProjectDefaults: true,
    };
    if (defaults.autoFingerCutout) {
      tool.fingerCutouts = suggestFingerCutouts(tool.outline, toolPocketLocal(tool)).map((c) => ({ ...c, id: uid() }));
    }
    return tool;
  });
}

export function loadDemo(): void {
  const project = getProject();
  const fixedGrid = hasFixedGrid(project);
  const demo = demoTools(project.defaults);
  const startBin = project.tools.length || fixedGrid ? project.bin : { ...project.bin, unitsX: defaultBinSpec().unitsX, unitsY: defaultBinSpec().unitsY };
  const { tools, bin, features } = arrangeAndFit([...project.tools, ...demo], startBin, arrangeOptionsFor(project));
  update((p) => {
    p.tools = tools;
    p.bin = bin;
    if (features !== project.features) p.features = features;
  });
  const ui = useUi.getState();
  ui.set({ view: 'workbench' });
  ui.select(null);
  selectFirstIfNone(demo.map((t) => t.id));
}
