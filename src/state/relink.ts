/**
 * Keeping tools attached to detected blobs across re-detections (pure, no store access).
 *
 * Blob ids are only ranks by area, so a tool remembers the bounding box of its blob
 * (`ToolItem.blobBoxPx`) and is re-attached by overlap.
 *
 * Rules
 * - One blob, one tool: blobs are assigned to tools one-to-one by best overlap (tools the user
 *   has worked on win ties). The exception is deliberate: a tool made with "Duplicate" carries
 *   `duplicateOf` and simply follows its source's blob.
 * - A re-attached tool gets a fresh `outline` / `holes` (unless edited by hand) IN ITS EXISTING
 *   FRAME: the tool-local origin stays on the same photo pixel (see './toolGeometry'), so the
 *   pocket, the finger cutouts, the photo cut-out and the placement all stay registered even when
 *   the blob grows on one side. Name, settings, cutouts and placement are kept.
 * - A changed calibration (coin size, coin position) rescales every tool about its origin:
 *   traced outlines are rebuilt, hand-edited outlines and cutout positions are mapped.
 * - A tool's real-size correction is re-applied after every rebuild.
 * - A tool whose blob vanished: if it was created automatically and never touched (`pristine`)
 *   it is removed again; otherwise it is kept as it was and flagged `detached`.
 * - A new 'tool' blob that no tool claims becomes a new unplaced, pristine tool, unless the user
 *   excluded that spot before (`PhotoRecord.excludedBlobs`). It starts with the PROJECT's settings
 *   (`ProjectDefaults`): it follows the project's pocket-shape settings, takes the default pocket
 *   depth, and gets a suggested finger cutout if the project asks for one.
 * - Tools that carry their own picture (`imageId`: tools from the vault) belong to no photo and
 *   are never touched here.
 */
import { defaultProjectDefaults } from '@/core/defaults';
import { composeAffine, invertAffine, signedArea } from '@/core/geometry2d';
import type { Calibration, DetectedBlob, PhotoAnalysis, ProjectDefaults, PxBox, Ring, ToolItem } from '@/core/types';
import { computePocket, suggestFingerCutouts } from '@/outline';
import { blobToOutline } from '@/vision/calibration';
import { affineDiffers, anchoredPxToLocal, clampSizeCorrection, mapCutouts, mapRing, toolAnchorPx } from './toolGeometry';

/** Intersection-over-union of two px boxes. */
export function boxIoU(a: PxBox, b: PxBox): number {
  const ix = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const iy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (ix <= 0 || iy <= 0) return 0;
  const inter = ix * iy;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

export const MATCH_MIN_IOU = 0.3;

/** The blob overlapping `box` best (IoU >= MATCH_MIN_IOU), skipping ids in `taken`. */
export function matchBlobByBox(
  blobs: readonly DetectedBlob[],
  box: PxBox,
  taken?: ReadonlySet<string>,
): DetectedBlob | null {
  let best: DetectedBlob | null = null;
  let bestIoU = 0;
  for (const b of blobs) {
    if (taken?.has(b.id)) continue;
    const iou = boxIoU(box, b.bboxPx);
    if (iou > bestIoU) {
      bestIoU = iou;
      best = b;
    }
  }
  return bestIoU >= MATCH_MIN_IOU ? best : null;
}

export function isExcluded(blob: DetectedBlob, excluded: readonly PxBox[]): boolean {
  return excluded.some((box) => boxIoU(box, blob.bboxPx) >= MATCH_MIN_IOU);
}

function sameRing(a: Ring, b: Ring): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const p = a[i]!;
    const q = b[i]!;
    if (Math.abs(p.x - q.x) > 1e-7 || Math.abs(p.y - q.y) > 1e-7) return false;
  }
  return true;
}

function sameRings(a: Ring[], b: Ring[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameRing(a[i]!, b[i]!)) return false;
  return true;
}

/** Next free "Tool N" name. */
export function nextToolName(tools: readonly ToolItem[]): string {
  const used = new Set(tools.map((t) => t.name));
  for (let n = tools.length + 1; ; n++) {
    const name = `Tool ${n}`;
    if (!used.has(name)) return name;
  }
}

/**
 * A new, unplaced tool for a blob, with the project's settings (`defaults`; the app's defaults
 * when omitted) and, if they ask for it, a suggested finger cutout. Its local origin is the
 * blob's centroid. `pristine` marks tools the detection made on its own.
 */
export function makeToolFromBlob(args: {
  id: string;
  name: string;
  photoId: string;
  blob: DetectedBlob;
  calibration: Calibration;
  newId: () => string;
  pristine?: boolean;
  defaults?: ProjectDefaults;
}): ToolItem {
  const { outline, holes, pxToLocal } = blobToOutline(args.blob, args.calibration);
  const defaults = args.defaults ?? defaultProjectDefaults();
  const outlineParams = { ...defaults.outline };
  let fingerCutouts: ToolItem['fingerCutouts'] = [];
  if (defaults.autoFingerCutout) {
    try {
      const pocket = computePocket(outline, holes, outlineParams);
      fingerCutouts = suggestFingerCutouts(outline, pocket).map((c) => ({ ...c, id: args.newId() }));
    } catch {
      fingerCutouts = [];
    }
  }
  const tool: ToolItem = {
    id: args.id,
    name: args.name,
    photoId: args.photoId,
    blobId: args.blob.id,
    outline,
    holes,
    pxToLocal,
    outlineParams,
    pocketDepthMm: defaults.pocketDepthMm,
    fingerCutouts,
    placement: null,
    blobBoxPx: { ...args.blob.bboxPx },
    useProjectDefaults: true,
  };
  if (args.pristine) tool.pristine = true;
  return tool;
}

/** Outline and holes of a blob in a tool's existing (anchored) frame. */
function traceInFrame(blob: DetectedBlob, pxToLocal: ToolItem['pxToLocal']): { outline: Ring; holes: Ring[] } {
  const outline = mapRing(pxToLocal, blob.outerPx);
  const holes: Ring[] = [];
  for (const h of blob.holesPx) {
    if (h.length < 3) continue;
    const ring = mapRing(pxToLocal, h, true);
    if (Math.abs(signedArea(ring)) > 1e-9) holes.push(ring);
  }
  return { outline, holes };
}

/**
 * A tool brought up to date with its blob (null = keep what it has) and the calibration.
 * Returns the same object when nothing changed.
 */
export function refreshTool(tool: ToolItem, blob: DetectedBlob | null, calibration: Calibration | null): ToolItem {
  let next: ToolItem = tool;
  const patch = (p: Partial<ToolItem>) => {
    next = { ...next, ...p };
  };
  if (blob) {
    if (tool.detached) patch({ detached: false });
    if (tool.blobId !== blob.id) patch({ blobId: blob.id });
    const box = blob.bboxPx;
    const old = tool.blobBoxPx;
    if (!old || old.x !== box.x || old.y !== box.y || old.w !== box.w || old.h !== box.h) patch({ blobBoxPx: { ...box } });
  }
  if (!calibration) return next;

  const k = clampSizeCorrection(tool.sizeCorrection);
  const frame = anchoredPxToLocal(calibration, toolAnchorPx(tool.pxToLocal), k);
  const frameChanged = affineDiffers(frame, tool.pxToLocal);
  const pxToLocal = frameChanged ? frame : tool.pxToLocal;
  // old tool-local -> new tool-local (a scale / slight shear about the origin: the anchor is kept)
  const m = frameChanged ? composeAffine(frame, invertAffine(tool.pxToLocal)) : null;

  if (blob && !tool.manualOutline) {
    const fresh = traceInFrame(blob, pxToLocal);
    if (!sameRing(tool.outline, fresh.outline) || !sameRings(tool.holes, fresh.holes)) {
      patch({ outline: fresh.outline, holes: fresh.holes });
    }
  } else if (m) {
    // hand-edited (or currently blob-less) geometry cannot be rebuilt from the photo: map it
    patch({
      outline: mapRing(m, tool.outline),
      holes: tool.holes.map((h) => mapRing(m, h, true)).filter((h) => Math.abs(signedArea(h)) > 1e-9),
    });
  }
  if (m) {
    if (tool.fingerCutouts.length > 0) patch({ fingerCutouts: mapCutouts(tool.fingerCutouts, m) });
    patch({ pxToLocal });
  }
  return next;
}

export interface RelinkResult {
  /** all tools of the project, in order; untouched tools keep their identity */
  tools: ToolItem[];
  /** ids of tools created for new blobs */
  createdIds: string[];
  /** ids of pristine tools removed because their blob is gone */
  removedIds: string[];
}

export function relinkTools(args: {
  photoId: string;
  tools: readonly ToolItem[];
  analysis: PhotoAnalysis;
  calibration: Calibration | null;
  excluded: readonly PxBox[];
  newId: () => string;
  /** settings new tools start with (the app's defaults when omitted) */
  defaults?: ProjectDefaults;
}): RelinkResult {
  const { photoId, analysis, calibration, excluded, newId } = args;
  const candidates = analysis.blobs.filter((b) => b.kind !== 'coin');
  const ofPhoto = (t: ToolItem): boolean => t.photoId === photoId && !t.imageId;
  const mine = args.tools.filter(ofPhoto);
  const mineIds = new Set(mine.map((t) => t.id));
  // A duplicate follows its source; if the source is gone it stands on its own.
  const follows = (t: ToolItem): boolean => !!t.duplicateOf && t.duplicateOf !== t.id && mineIds.has(t.duplicateOf);

  // ---- one-to-one assignment of blobs to independent tools, best overlap first ----
  interface Pair {
    tool: ToolItem;
    blob: DetectedBlob;
    iou: number;
    order: number;
  }
  const pairs: Pair[] = [];
  mine.forEach((tool, order) => {
    if (follows(tool)) return;
    for (const blob of candidates) {
      const iou = tool.blobBoxPx ? boxIoU(tool.blobBoxPx, blob.bboxPx) : blob.id === tool.blobId ? 1 : 0;
      if (iou >= MATCH_MIN_IOU) pairs.push({ tool, blob, iou, order });
    }
  });
  pairs.sort(
    (p, q) =>
      q.iou - p.iou ||
      Number(!!p.tool.pristine) - Number(!!q.tool.pristine) || // a tool the user worked on wins a tie
      p.order - q.order,
  );
  const assigned = new Map<string, DetectedBlob>();
  const taken = new Set<string>();
  for (const p of pairs) {
    if (assigned.has(p.tool.id) || taken.has(p.blob.id)) continue;
    assigned.set(p.tool.id, p.blob);
    taken.add(p.blob.id);
  }
  for (const tool of mine) {
    if (!follows(tool)) continue;
    const blob = assigned.get(tool.duplicateOf as string);
    if (blob) assigned.set(tool.id, blob);
  }

  // ---- bring every tool up to date ----
  const out: ToolItem[] = [];
  const removedIds: string[] = [];
  for (const tool of args.tools) {
    if (!ofPhoto(tool)) {
      out.push(tool);
      continue;
    }
    const blob = assigned.get(tool.id) ?? null;
    if (!blob && tool.pristine) {
      removedIds.push(tool.id);
      continue;
    }
    let next = refreshTool(tool, blob, calibration);
    if (!blob && !next.detached) next = { ...next, detached: true };
    out.push(next);
  }

  // ---- unclaimed tool blobs become new tools ----
  const createdIds: string[] = [];
  if (calibration) {
    const usedIds = new Set(args.tools.map((t) => t.id));
    for (const blob of candidates) {
      if (blob.kind !== 'tool' || taken.has(blob.id)) continue;
      if (isExcluded(blob, excluded)) continue;
      // Tool ids are the identity everything else hangs on: never hand out one that is in use.
      let id = newId();
      for (let guard = 0; usedIds.has(id) && guard < 1000; guard++) id = newId();
      usedIds.add(id);
      out.push(makeToolFromBlob({ id, name: nextToolName(out), photoId, blob, calibration, newId, pristine: true, defaults: args.defaults }));
      createdIds.push(id);
    }
  }
  return { tools: out, createdIds, removedIds };
}
