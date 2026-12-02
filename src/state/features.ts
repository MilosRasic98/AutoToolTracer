/**
 * Features (label spots, trays, hole and slot arrays): the store actions. Adding them at a free
 * spot, editing, moving, turning, attaching to / detaching from a tool. The frame rules and
 * everything pure are in './featureGeometry'.
 *
 * Every edit goes through `patchFeature`, which keeps the values within the same limits the
 * project loader enforces.
 */
import { defaultHoleArrayFeature, defaultRecessFeature, defaultSlotArrayFeature } from '@/core/defaults';
import { featurePresetById } from '@/core/featurePresets';
import { bbox } from '@/core/geometry2d';
import type { Feature, Project, Vec2 } from '@/core/types';
import { MAX_TILT_DEG, toolFootprintLocal } from '@/layout';
import { uid } from './actions';
import { attachedPose, detachedPose, featureBinPosition, parentIsFlipped, placeNewFeature, storedPositionFor } from './featureGeometry';
import { cleanAngleDeg, clampUnits, round3 } from './limits';
import { feature as normalizeFeature } from './projectSchema';
import { getProject, useProjectStore, type UpdateOptions } from './store';
import { useUi } from './ui';

const update = (fn: (p: Project) => void, opts?: UpdateOptions) => useProjectStore.getState().update(fn, opts);

// ------------------------------------------------------------------------------------------
// Store actions
// ------------------------------------------------------------------------------------------

/** `name`, or "name 2", "name 3" ... when another feature already has it. */
function freeName(name: string, features: readonly Feature[]): string {
  const used = new Set(features.map((f) => f.name));
  if (!used.has(name)) return name;
  for (let n = 2; ; n++) if (!used.has(`${name} ${n}`)) return `${name} ${n}`;
}

/**
 * Add a feature to the project and select it. A free feature goes to a free spot (see
 * `placeNewFeature`); with `attachTo` it is attached to that tool at the given tool-local
 * position. One undo step. Returns the new id.
 */
export function addFeature(feature: Feature, opts: { attachTo?: string; localAt?: Vec2 } = {}): string {
  const project = getProject();
  const base: Feature = { ...feature, id: uid(), name: freeName(feature.name, project.features) };
  delete base.parentToolId;
  const clean = normalizeFeature(base) ?? base;
  const ui = useUi.getState();
  if (opts.attachTo && project.tools.some((t) => t.id === opts.attachTo)) {
    const next: Feature = { ...clean, x: round3(opts.localAt?.x ?? 0), y: round3(opts.localAt?.y ?? 0), parentToolId: opts.attachTo };
    update((p) => {
      p.features.push(next);
      const t = p.tools.find((x) => x.id === opts.attachTo);
      if (t?.pristine) delete t.pristine; // giving it a label is working with it
    });
  } else {
    const spot = placeNewFeature(project, clean);
    const next: Feature = { ...clean, x: spot.at.x, y: spot.at.y };
    update((p) => {
      p.features.push(next);
      if (spot.units) {
        p.bin.unitsX = spot.units.unitsX;
        p.bin.unitsY = spot.units.unitsY;
      }
    });
    if (spot.crowded) ui.toast(`There is no free spot for "${next.name}", so it sits in the middle: drag it where you want it.`);
  }
  ui.set({ view: 'workbench' });
  ui.select({ kind: 'feature', id: clean.id });
  return clean.id;
}

/** Add the feature a preset describes. Returns its id, or null for an unknown preset. */
export function addFeatureFromPreset(presetId: string): string | null {
  const preset = featurePresetById(presetId);
  return preset ? addFeature(preset.make()) : null;
}

/** The plain starting feature of each kind ("Custom" in the picker, and the direct menu entries). */
export function blankFeature(kind: 'label' | 'tray' | 'holes' | 'slots'): Feature {
  if (kind === 'holes') return defaultHoleArrayFeature();
  if (kind === 'slots') return defaultSlotArrayFeature();
  return defaultRecessFeature(kind);
}

/**
 * "Add a label for this tool": a label spot attached to the tool, centred just below everything
 * the tool cuts (in the tool's own frame, so it stays there however the tool is turned).
 */
export function addLabelForTool(toolId: string): string | null {
  const tool = getProject().tools.find((t) => t.id === toolId);
  if (!tool) return null;
  const label = defaultRecessFeature('label');
  // everything the tool cuts: its pocket and its finger cutouts (a slot across it sticks out on both sides)
  const pts = toolFootprintLocal(tool).flatMap((p) => p.outer);
  const b = bbox(pts.length ? pts : tool.outline);
  const wall = Math.max(0.8, getProject().bin.wallMm || 0);
  // never wider than the tool is long
  const width = Math.max(12, Math.min(label.widthMm, Math.round(b.w)));
  const localAt = { x: (b.minX + b.maxX) / 2, y: b.minY - wall - label.heightMm / 2 };
  return addFeature({ ...label, name: `${tool.name} label`, widthMm: width }, { attachTo: toolId, localAt });
}

const FEATURE_FIELDS_KEPT = new Set(['id', 'kind', 'parentToolId']);

/** Does any number in the feature (a field, or an entry of a list such as `sizesMm`) fail to be finite? */
function hasNonFinite(f: Feature): boolean {
  return Object.values(f).some((v) => (typeof v === 'number' ? !Number.isFinite(v) : Array.isArray(v) && v.some((x) => typeof x === 'number' && !Number.isFinite(x))));
}

/**
 * A user edit of one feature. An edit that leaves any number non-finite (NaN, Infinity) is
 * rejected as a whole. After `fn` the feature is brought back within the limits every stored
 * feature obeys (sizes, counts, depths, at most MAX_FEATURE_CUTS cuts); a lean that `fn` changed
 * is limited to MAX_TILT_DEG, the steepest that prints.
 */
export function patchFeature(id: string, fn: (f: Feature) => void, opts?: UpdateOptions): void {
  const cur = getProject().features.find((x) => x.id === id);
  if (!cur) return;
  // worked out on a copy first: an edit that leaves no valid feature changes nothing at all
  const edited = JSON.parse(JSON.stringify(cur)) as Feature;
  const tiltBefore = edited.kind === 'recess' ? 0 : edited.tiltDeg;
  fn(edited);
  if (hasNonFinite(edited)) return;
  if (edited.kind !== 'recess' && edited.tiltDeg !== tiltBefore && Number.isFinite(edited.tiltDeg)) edited.tiltDeg = Math.min(MAX_TILT_DEG, Math.max(0, edited.tiltDeg));
  const clean = normalizeFeature(edited);
  if (!clean || clean.kind !== cur.kind) return;
  const before = cur as unknown as Record<string, unknown>;
  const after = clean as unknown as Record<string, unknown>;
  const same = (a: unknown, b: unknown) => (Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((v, i) => v === b[i]) : a === b);
  const changed = Object.keys(after).filter((key) => !FEATURE_FIELDS_KEPT.has(key) && !same(before[key], after[key]));
  const dropped = Object.keys(before).filter((key) => !FEATURE_FIELDS_KEPT.has(key) && !(key in after));
  if (changed.length === 0 && dropped.length === 0) return;
  update((p) => {
    const f = p.features.find((x) => x.id === id) as unknown as Record<string, unknown> | undefined;
    if (!f) return;
    for (const key of changed) f[key] = after[key];
    for (const key of dropped) delete f[key];
  }, opts);
}

/** Change fields of a feature (repeated edits of the same fields share one undo step). */
export function setFeatureFields(id: string, patch: Record<string, unknown>, opts?: UpdateOptions): void {
  patchFeature(id, (f) => void Object.assign(f, patch), opts ?? { coalesceKey: `feature:${id}:${Object.keys(patch).sort().join(',')}` });
}

export function renameFeature(id: string, name: string): void {
  const clean = name.replace(/\s+/g, ' ').trim().slice(0, 80);
  if (clean) patchFeature(id, (f) => void (f.name = clean), { coalesceKey: `feature:${id}:name` });
}

/** Put the feature's centre at a bin-frame position (converted to its parent's frame when attached). */
export function setFeatureBinPosition(id: string, binPos: Vec2, opts?: UpdateOptions): void {
  const project = getProject();
  const f = project.features.find((x) => x.id === id);
  if (!f || !Number.isFinite(binPos.x) || !Number.isFinite(binPos.y)) return;
  const stored = storedPositionFor(f, project.tools, binPos);
  if (!stored) return;
  patchFeature(id, (x) => void Object.assign(x, stored), opts ?? { coalesceKey: `feature:${id}:pos` });
}

/** Move a feature by a distance on the bin (mm, bin axes), whatever frame it is stored in. */
export function nudgeFeature(id: string, dx: number, dy: number): void {
  const project = getProject();
  const f = project.features.find((x) => x.id === id);
  const at = f ? featureBinPosition(f, project.tools) : null;
  if (f && at) setFeatureBinPosition(id, { x: at.x + dx, y: at.y + dy }, { coalesceKey: `nudge:${id}` });
}

/**
 * Turn a feature by `deltaDeg` AS SEEN ON THE BIN (counter-clockwise positive). On a flipped
 * parent the stored angle runs the other way, which this takes care of.
 */
export function rotateFeature(id: string, deltaDeg: number): void {
  if (!Number.isFinite(deltaDeg) || deltaDeg === 0) return;
  const project = getProject();
  const f = project.features.find((x) => x.id === id);
  if (!f) return;
  const d = parentIsFlipped(f, project.tools) ? -deltaDeg : deltaDeg;
  patchFeature(id, (x) => void (x.rotationDeg = cleanAngleDeg(x.rotationDeg + d)), Math.abs(deltaDeg) < 45 ? { coalesceKey: `rot:${id}` } : undefined);
}

/** Set a feature's stored rotation (degrees; relative to its tool when attached). */
export function setFeatureRotation(id: string, deg: number, opts?: UpdateOptions): void {
  if (!Number.isFinite(deg)) return;
  patchFeature(id, (x) => void (x.rotationDeg = cleanAngleDeg(deg)), opts ?? { coalesceKey: `rot:${id}` });
}

/** Attach a free (or differently attached) feature to a tool on the bin, without moving its cuts. */
export function attachFeature(id: string, toolId: string): boolean {
  const project = getProject();
  const f = project.features.find((x) => x.id === id);
  const parent = project.tools.find((t) => t.id === toolId);
  if (!f || !parent?.placement) return false;
  const centre = { x: clampUnits(project.bin.unitsX) * 21, y: clampUnits(project.bin.unitsY) * 21 };
  const free = f.parentToolId ? detachedPose(f, project.tools.find((t) => t.id === f.parentToolId), centre) : f;
  const next = attachedPose(free, parent);
  if (!next) return false;
  update((p) => {
    const i = p.features.findIndex((x) => x.id === id);
    if (i >= 0) p.features[i] = next;
    const t = p.tools.find((x) => x.id === toolId);
    if (t?.pristine) delete t.pristine;
  });
  return true;
}

/** Make an attached feature a free one, without moving its cuts. */
export function detachFeature(id: string): void {
  const project = getProject();
  const f = project.features.find((x) => x.id === id);
  if (!f?.parentToolId) return;
  const centre = { x: clampUnits(project.bin.unitsX) * 21, y: clampUnits(project.bin.unitsY) * 21 };
  const parent = project.tools.find((t) => t.id === f.parentToolId);
  const next = detachedPose(f, parent, centre);
  update((p) => {
    const i = p.features.findIndex((x) => x.id === id);
    if (i >= 0) p.features[i] = next;
  });
  // its tool is in the tray: there was no place on the bin to keep, so it went to the middle
  if (!parent?.placement) useUi.getState().toast(`"${f.name}" is now free on the bin, in the middle: its tool is in the tray.`);
}

export function deleteFeature(id: string): void {
  if (!getProject().features.some((f) => f.id === id)) return;
  update((p) => {
    p.features = p.features.filter((f) => f.id !== id);
  });
  const ui = useUi.getState();
  if (ui.selection?.kind === 'feature' && ui.selection.id === id) ui.select(null);
}

/** A copy next to the original (same parent, if any), selected. */
export function duplicateFeature(id: string): string | null {
  const project = getProject();
  const src = project.features.find((f) => f.id === id);
  if (!src) return null;
  // offset on the bin (right and down), whatever frame the feature is stored in
  const at = featureBinPosition(src, project.tools);
  const pos = (at && storedPositionFor(src, project.tools, { x: at.x + 8, y: at.y - 8 })) ?? { x: round3(src.x + 8), y: round3(src.y - 8) };
  const copy: Feature = { ...(JSON.parse(JSON.stringify(src)) as Feature), id: uid(), name: freeName(`${src.name} copy`, project.features), x: pos.x, y: pos.y };
  update((p) => {
    const i = p.features.findIndex((f) => f.id === id);
    p.features.splice(i + 1, 0, copy);
  });
  useUi.getState().select({ kind: 'feature', id: copy.id });
  return copy.id;
}
