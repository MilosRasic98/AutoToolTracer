/**
 * Selection-agnostic item actions.
 *
 * The workbench selection is an `ItemRef` (see './ui'): a tool, a feature (label spot, tray,
 * hole / slot array) or a drawer region (regular bin, empty area). Everything the keyboard, the
 * toolbar and the canvas do to "the selected thing" goes through this module, which looks up the
 * operations of the item's kind in `OPS`.
 *
 * Turns and nudges are AS SEEN ON THE BIN (counter-clockwise positive, bin axes), whatever frame
 * the item stores its numbers in: a feature attached to a flipped tool is the case that matters.
 */
import type { Project, Vec2 } from '@/core/types';
import { duplicateTool, flipTool, nudgeTool, rotateTool, setPlacement, setToolRotation, unplaceTool } from './actions';
import { featureBinPosition } from './featureGeometry';
import { deleteFeature, duplicateFeature, nudgeFeature, rotateFeature, setFeatureBinPosition, setFeatureRotation } from './features';
import { deleteRegion, moveRegion } from './regions';
import { getProject, type UpdateOptions } from './store';
import { useUi, type ItemKind, type ItemRef } from './ui';

export interface ItemOps {
  /** Does the project contain this item? */
  exists(project: Project, id: string): boolean;
  /** Display name, null when the item does not exist. */
  name(project: Project, id: string): string | null;
  /** Stored rotation in degrees, or null when the item cannot be rotated right now. */
  rotation(project: Project, id: string): number | null;
  /** Turn by a delta as seen on the bin (CCW positive). */
  rotate(id: string, deltaDeg: number): void;
  /** Set the stored rotation (see `rotation`). */
  setRotation(id: string, deg: number, opts?: UpdateOptions): void;
  /** Where the item is on the bin (its reference point, bin mm), or null when it is not on it. */
  position(project: Project, id: string): Vec2 | null;
  /** Put the item's reference point at a bin position (no-op for kinds that live on cells). */
  moveTo(id: string, binPos: Vec2, opts?: UpdateOptions): void;
  /** Move by a distance in bin mm. */
  nudge(id: string, dxMm: number, dyMm: number): void;
  /** What the Delete key does to the item. */
  remove(id: string): void;
  /** Make a copy and return its id (null when the kind cannot be duplicated). */
  duplicate(id: string): string | null;
  /** Mirror the item (no-op for kinds that have no mirror image). */
  flip(id: string): void;
}

const toolOps: ItemOps = {
  exists: (p, id) => p.tools.some((t) => t.id === id),
  name: (p, id) => p.tools.find((t) => t.id === id)?.name ?? null,
  rotation: (p, id) => p.tools.find((t) => t.id === id)?.placement?.rotationDeg ?? null,
  rotate: rotateTool,
  setRotation: setToolRotation,
  position: (p, id) => {
    const pl = p.tools.find((t) => t.id === id)?.placement;
    return pl ? { x: pl.x, y: pl.y } : null;
  },
  moveTo: (id, pos, opts) => {
    const pl = getProject().tools.find((t) => t.id === id)?.placement;
    if (pl) setPlacement(id, { ...pl, x: pos.x, y: pos.y }, opts);
  },
  nudge: nudgeTool,
  remove: (id) => {
    if (getProject().tools.find((t) => t.id === id)?.placement) unplaceTool(id);
  },
  duplicate: duplicateTool,
  flip: flipTool,
};

/** Features: free-standing cuts with their own x / y / rotation (bin frame, or their parent tool's frame). */
const featureOps: ItemOps = {
  exists: (p, id) => p.features.some((f) => f.id === id),
  name: (p, id) => p.features.find((f) => f.id === id)?.name ?? null,
  rotation: (p, id) => {
    const f = p.features.find((x) => x.id === id);
    // a feature whose tool is in the tray is not on the bin: nothing to turn
    return f && featureBinPosition(f, p.tools) ? f.rotationDeg : null;
  },
  rotate: rotateFeature,
  setRotation: setFeatureRotation,
  position: (p, id) => {
    const f = p.features.find((x) => x.id === id);
    return f ? featureBinPosition(f, p.tools) : null;
  },
  moveTo: setFeatureBinPosition,
  nudge: nudgeFeature,
  remove: deleteFeature,
  duplicate: duplicateFeature,
  flip: () => {},
};

/** Regions are blocks of whole grid cells: they move one cell at a time and do not rotate. */
const regionOps: ItemOps = {
  exists: (p, id) => p.regions.some((r) => r.id === id),
  name: (p, id) => p.regions.find((r) => r.id === id)?.name ?? null,
  rotation: () => null,
  rotate: () => {},
  setRotation: () => {},
  position: (p, id) => {
    const r = p.regions.find((x) => x.id === id);
    return r ? { x: (r.cell.i0 + r.cell.nx / 2) * 42, y: (r.cell.j0 + r.cell.ny / 2) * 42 } : null;
  },
  moveTo: () => {},
  nudge: (id, dx, dy) => void moveRegion(id, Math.sign(dx), Math.sign(dy)),
  remove: deleteRegion,
  duplicate: () => null,
  flip: () => {},
};

const OPS: Record<ItemKind, ItemOps> = { tool: toolOps, feature: featureOps, region: regionOps };

/** The operations for a kind of item. */
export function itemOps(kind: ItemKind): ItemOps {
  return OPS[kind];
}

/** The kind of the item with this id (ids are unique across kinds), or null. */
export function refForId(project: Project, id: string): ItemRef | null {
  for (const kind of ['tool', 'feature', 'region'] as const) if (OPS[kind].exists(project, id)) return { kind, id };
  return null;
}

/** The selected item if it (still) exists in the project. */
export function selectedItem(): ItemRef | null {
  const ref = useUi.getState().selection;
  return ref && OPS[ref.kind].exists(getProject(), ref.id) ? ref : null;
}

export function rotateItem(ref: ItemRef, deltaDeg: number): void {
  OPS[ref.kind].rotate(ref.id, deltaDeg);
}

export function setItemRotation(ref: ItemRef, deg: number, opts?: UpdateOptions): void {
  OPS[ref.kind].setRotation(ref.id, deg, opts);
}

export function itemRotation(ref: ItemRef): number | null {
  return OPS[ref.kind].rotation(getProject(), ref.id);
}

export function itemPosition(ref: ItemRef): Vec2 | null {
  return OPS[ref.kind].position(getProject(), ref.id);
}

export function moveItemTo(ref: ItemRef, binPos: Vec2, opts?: UpdateOptions): void {
  OPS[ref.kind].moveTo(ref.id, binPos, opts);
}

/** Turn whatever is selected by `deltaDeg` (CCW positive). Returns false when nothing rotatable is selected. */
export function rotateSelected(deltaDeg: number): boolean {
  const ref = selectedItem();
  if (!ref || itemRotation(ref) === null) return false;
  rotateItem(ref, deltaDeg);
  return true;
}

/**
 * The quarter turn of the "Rotate 90°" buttons and the R key, in ONE place: clockwise as seen on
 * the bin (the way the rotate icon's arrow points), counter-clockwise with `reverse` (Shift).
 */
export function quarterTurnDeg(reverse = false): number {
  return reverse ? 90 : -90;
}

/** Tooltip of the "Rotate 90°" buttons, matching `quarterTurnDeg`. */
export const QUARTER_TURN_TIP = 'Rotate 90° clockwise (R) · Shift: counter-clockwise';

/** Quarter turn of an item (see `quarterTurnDeg`). */
export function rotateQuarter(ref: ItemRef, reverse = false): void {
  rotateItem(ref, quarterTurnDeg(reverse));
}

/** Quarter turn of the selected item (see `quarterTurnDeg`). False when nothing rotatable is selected. */
export function rotateSelectedQuarter(reverse = false): boolean {
  return rotateSelected(quarterTurnDeg(reverse));
}

export function nudgeSelected(dxMm: number, dyMm: number): boolean {
  const ref = selectedItem();
  if (!ref) return false;
  OPS[ref.kind].nudge(ref.id, dxMm, dyMm);
  return true;
}

export function removeSelected(): boolean {
  const ref = selectedItem();
  if (!ref) return false;
  OPS[ref.kind].remove(ref.id);
  return true;
}

export function duplicateSelected(): string | null {
  const ref = selectedItem();
  return ref ? OPS[ref.kind].duplicate(ref.id) : null;
}

/** Flip the selected tool over. Returns false when no tool is selected (features and regions do not flip). */
export function flipSelected(): boolean {
  const ref = selectedItem();
  if (!ref || ref.kind !== 'tool') return false;
  OPS[ref.kind].flip(ref.id);
  return true;
}
