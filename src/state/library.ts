/**
 * The project library: many projects stored in the browser, one of them open in the store.
 *
 * STORAGE LAYOUT (all under the `gtt2/` prefix; see './kv' for the read-only legacy keys)
 *   gtt2/index                           LibraryIndex: one ProjectMeta per project (what the Projects
 *                                        dialog lists), the id of the open project, a trash list of
 *                                        deletions in progress and the legacy-import marker
 *   gtt2/project/<projectId>             the Project as JSON (photo URLs blanked)
 *   gtt2/photo/<projectId>/<photoId>     the photo Blob
 *   gtt2/image/<projectId>/<imageId>     the Blob of a stand-alone tool picture (vault tools)
 *
 * CRASH SAFETY. The project records are the truth and the index is a list of them:
 *   - a project is written pictures first, then its record, then the index entry; `reconcile`
 *     (run at start-up) lists any record the index does not know, drops entries whose record
 *     is gone, and sweeps pictures that belong to no stored project (an interrupted import);
 *   - a project is deleted by first moving its id to `index.trash` (it disappears from the list
 *     at once), then removing its keys, then clearing the trash entry; `reconcile` finishes
 *     interrupted deletions.
 *
 * WHEN THE STORAGE FAILS. Reads failing (a private window, storage blocked) means there is
 * nothing to work with: the session carries on in memory and says so loudly. WRITES failing
 * while reads work (the disk is full) must never hide what is stored: the library is shown from
 * what can be read, the corrected index is kept in memory until a write succeeds, saves keep
 * being retried, and exporting the open project always packs what is on screen, not what last
 * made it to storage.
 *
 * IDS. A project id becomes part of storage keys, so only ids that `isSafeId` accepts are ever
 * used (a file with any other id gets a fresh one on import), prefix scans only see direct
 * children of the prefix, and the id of the legacy import is reserved: no imported file can
 * claim it.
 *
 * AUTOSAVE writes only the open project. A save is a snapshot taken synchronously (the project
 * object and the Blobs it needs), so a save that is still queued when the user switches project
 * can never write one project's data under another's id.
 *
 * LEGACY IMPORT. See `importLegacyAutosave`.
 */
import { create } from 'zustand';
import { emptyProject } from '@/core/defaults';
import { placementToAffine, rdpSimplifyClosed, transformRing } from '@/core/geometry2d';
import type { BinSpec, PhotoRecord, Project, ProjectDefaults, Ring } from '@/core/types';
import { featureBinGeom } from '@/layout';
import { sanitizeBaseName } from './exportFiles';
import { clearPhotos, getPhotoBlob, keepUnreadablePhoto, registerPhoto } from './imageCache';
import {
  childKeys,
  enqueue,
  fallBackToMemory,
  isSafeId,
  isStorageFallback,
  kv,
  LEGACY_PHOTO_PREFIX,
  LEGACY_PROJECT_KEY,
  onStorageBackendChange,
  plain,
} from './kv';
import { bytesToBlob, packProjectFile, projectImageIds, serializableProject, unpackProjectFile } from './projectFile';
import { normalizeProject } from './projectSchema';
import { getProject, useProjectStore } from './store';
import { useUi } from './ui';

export const INDEX_KEY = 'gtt2/index';
export const PROJECT_PREFIX = 'gtt2/project/';
export const projectKey = (projectId: string): string => `${PROJECT_PREFIX}${projectId}`;
export const photoPrefix = (projectId: string): string => `gtt2/photo/${projectId}/`;
export const imagePrefix = (projectId: string): string => `gtt2/image/${projectId}/`;
export const photoKey = (projectId: string, photoId: string): string => photoPrefix(projectId) + photoId;
export const imageKey = (projectId: string, imageId: string): string => imagePrefix(projectId) + imageId;

/** Id the imported legacy autosave gets: fixed, so that importing twice cannot create two projects. */
export const LEGACY_IMPORT_ID = 'legacy-autosave';

export interface ProjectMeta {
  id: string;
  name: string;
  kind: Project['kind'];
  unitsX: number;
  unitsY: number;
  heightUnits: number | 'auto';
  toolCount: number;
  photoCount: number;
  createdAt: number;
  updatedAt: number;
  /** SVG path (bin frame mm, y up) of the placed tools and features, for the layout thumbnail; '' = nothing placed */
  thumb: string;
  /** drawer regions (regular bins, empty areas) as cell blocks, for the thumbnail */
  regions?: { i0: number; j0: number; nx: number; ny: number; kind: 'bin' | 'empty' }[];
}

export interface LibraryIndex {
  version: 1;
  projects: ProjectMeta[];
  /** the project to open at start-up */
  openId: string | null;
  /** ids whose deletion has started but may not have finished */
  trash: string[];
  /** set once the legacy autosave has been dealt with: it is never imported a second time */
  legacy: { at: number; projectId: string | null } | null;
}

export interface LibraryState {
  /** false until `initLibrary` has finished */
  ready: boolean;
  projects: ProjectMeta[];
  /** id of the project in the store; null = no project is open (empty library) */
  openId: string | null;
  /** an open / create / switch / import is in progress: the UI blocks input meanwhile */
  busy: boolean;
  /** a storage problem worth showing (a failed autosave, an unreadable library) */
  error: string | null;
  /** time of the last successful save of the open project (ms), null = not saved in this session */
  savedAt: number | null;
  /**
   * true = the browser's storage could not be read, so this session lives in memory only and
   * NOTHING is kept when the tab closes (the UI shows it permanently)
   */
  memoryOnly: boolean;
}

export const useLibrary = create<LibraryState>()(() => ({
  ready: false,
  projects: [],
  openId: null,
  busy: false,
  error: null,
  savedAt: null,
  memoryOnly: false,
}));

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ------------------------------------------------------------------------------------------
// Index
// ------------------------------------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);

function emptyIndex(): LibraryIndex {
  return { version: 1, projects: [], openId: null, trash: [], legacy: null };
}

function normalizeMeta(v: unknown): ProjectMeta | null {
  if (!isObj(v) || typeof v.id !== 'string' || !v.id) return null;
  return {
    id: v.id,
    name: typeof v.name === 'string' && v.name ? v.name : 'Untitled',
    kind: v.kind === 'drawer' ? 'drawer' : 'single',
    unitsX: Math.max(1, Math.round(finite(v.unitsX, 1))),
    unitsY: Math.max(1, Math.round(finite(v.unitsY, 1))),
    heightUnits: typeof v.heightUnits === 'number' && Number.isFinite(v.heightUnits) ? v.heightUnits : 'auto',
    toolCount: Math.max(0, Math.round(finite(v.toolCount, 0))),
    photoCount: Math.max(0, Math.round(finite(v.photoCount, 0))),
    createdAt: finite(v.createdAt, 0),
    updatedAt: finite(v.updatedAt, 0),
    thumb: typeof v.thumb === 'string' ? v.thumb : '',
    ...(Array.isArray(v.regions)
      ? {
          regions: v.regions
            .filter((r): r is Record<string, unknown> => isObj(r) && [r.i0, r.j0, r.nx, r.ny].every((n) => typeof n === 'number' && Number.isFinite(n)))
            .slice(0, 200)
            .map((r) => ({ i0: r.i0 as number, j0: r.j0 as number, nx: r.nx as number, ny: r.ny as number, kind: r.kind === 'empty' ? ('empty' as const) : ('bin' as const) })),
        }
      : {}),
  };
}

/** Make whatever is stored under the index key safe to use (a damaged index is simply rebuilt). */
export function normalizeIndex(raw: unknown): LibraryIndex {
  if (!isObj(raw)) return emptyIndex();
  const projects: ProjectMeta[] = [];
  const seen = new Set<string>();
  for (const m of Array.isArray(raw.projects) ? raw.projects : []) {
    const ok = normalizeMeta(m);
    if (ok && !seen.has(ok.id)) {
      seen.add(ok.id);
      projects.push(ok);
    }
  }
  const legacy = isObj(raw.legacy) ? { at: finite(raw.legacy.at, 0), projectId: typeof raw.legacy.projectId === 'string' ? raw.legacy.projectId : null } : null;
  return {
    version: 1,
    projects,
    openId: typeof raw.openId === 'string' && seen.has(raw.openId) ? raw.openId : null,
    trash: (Array.isArray(raw.trash) ? raw.trash : []).filter((x): x is string => typeof x === 'string' && !!x),
    legacy,
  };
}

/**
 * The index as it should be stored when the last write of it failed (storage full). Until a write
 * succeeds this copy is the index: reading the stale stored one back would lose what it corrects.
 */
let pendingIndex: LibraryIndex | null = null;

async function readIndex(): Promise<LibraryIndex> {
  if (pendingIndex) return normalizeIndex(plain(pendingIndex));
  return normalizeIndex(await kv.get(INDEX_KEY));
}

async function writeIndex(index: LibraryIndex): Promise<void> {
  useLibrary.setState({ projects: index.projects });
  try {
    await kv.set(INDEX_KEY, plain(index));
    pendingIndex = null;
  } catch (e) {
    pendingIndex = normalizeIndex(plain(index));
    throw e;
  }
}

/** Read-modify-write of the index. Call only from inside a queued storage job. */
async function mutateIndex(fn: (index: LibraryIndex) => void): Promise<LibraryIndex> {
  const index = await readIndex();
  fn(index);
  await writeIndex(index);
  return index;
}

// ------------------------------------------------------------------------------------------
// Project meta
// ------------------------------------------------------------------------------------------

const f1 = (v: number): string => (Math.round(v * 10) / 10).toString();

function ringD(ring: Ring): string {
  let d = '';
  for (let i = 0; i < ring.length; i++) d += `${i === 0 ? 'M' : 'L'}${f1(ring[i]!.x)} ${f1(ring[i]!.y)}`;
  return d ? `${d}Z` : '';
}

const simplified = new WeakMap<object, Map<number, Ring>>();

function simplifiedRing(ring: Ring, tol: number): Ring {
  let byTol = simplified.get(ring);
  if (!byTol) {
    byTol = new Map();
    simplified.set(ring, byTol);
  }
  let r = byTol.get(tol);
  if (!r) {
    r = ring.length > 8 ? rdpSimplifyClosed(ring, tol) : ring;
    byTol.set(tol, r);
  }
  return r;
}

const THUMB_MAX_CHARS = 9000;

/**
 * A light outline drawing of the layout: the placed tools' raw outlines and the footprints of the
 * features (label spots, trays, hole and slot arrays) in the bin frame.
 */
export function layoutThumb(project: Pick<Project, 'tools'> & Partial<Pick<Project, 'features'>>): string {
  const build = (tol: number): string => {
    let d = '';
    for (const tool of project.tools) {
      if (!tool.placement || tool.outline.length < 3) continue;
      d += ringD(transformRing(placementToAffine(tool.placement), simplifiedRing(tool.outline, tol)));
    }
    for (const f of project.features ?? []) {
      // an array of many small holes is drawn as the outline of the whole array
      for (const poly of featureBinGeom(f, project.tools).footprint.slice(0, tol > 2 ? 1 : 40)) d += ringD(simplifiedRing(poly.outer, tol));
    }
    return d;
  };
  let d = build(1.2);
  if (d.length > THUMB_MAX_CHARS) d = build(4);
  return d.length > THUMB_MAX_CHARS * 2 ? '' : d;
}

export function metaOf(project: Project, prev: Pick<ProjectMeta, 'createdAt'> | undefined, now: number): ProjectMeta {
  return {
    id: project.id,
    name: project.name,
    kind: project.kind,
    unitsX: project.bin.unitsX,
    unitsY: project.bin.unitsY,
    heightUnits: project.bin.heightUnits,
    toolCount: project.tools.length,
    photoCount: project.photos.length,
    createdAt: prev?.createdAt || now,
    updatedAt: now,
    thumb: layoutThumb(project),
    ...(project.kind === 'drawer' && project.regions.length > 0 ? { regions: project.regions.slice(0, 200).map((r) => ({ ...r.cell, kind: r.kind })) } : {}),
  };
}

function upsertMeta(index: LibraryIndex, meta: ProjectMeta): void {
  const i = index.projects.findIndex((p) => p.id === meta.id);
  if (i >= 0) index.projects[i] = meta;
  else index.projects.push(meta);
}

/** "Drawer · 10 × 7 · 3U" / "Single holder": the chip shown next to a project's name. */
export function projectKindLabel(p: Pick<ProjectMeta, 'kind' | 'unitsX' | 'unitsY' | 'heightUnits'>): string {
  if (p.kind !== 'drawer') return 'Single holder';
  return `Drawer · ${p.unitsX} × ${p.unitsY} · ${typeof p.heightUnits === 'number' ? `${p.heightUnits}U` : 'auto height'}`;
}

/** A usable project name from user text (trimmed, never empty, bounded). */
export function cleanProjectName(name: string, fallback = 'Untitled'): string {
  const s = name.replace(/\s+/g, ' ').trim().slice(0, 80);
  return s || fallback;
}

/** `name`, or "name 2", "name 3" ... when it is taken. */
export function uniqueName(name: string, taken: readonly string[]): string {
  const used = new Set(taken);
  if (!used.has(name)) return name;
  for (let n = 2; ; n++) {
    const candidate = `${name} ${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

// ------------------------------------------------------------------------------------------
// Reading and writing project records
// ------------------------------------------------------------------------------------------

/** Keys of blobs known to be in storage (so a save does not write a photo twice). */
const storedBlobs = new Set<string>();
onStorageBackendChange(() => {
  storedBlobs.clear();
  pendingIndex = null;
});

function assertSafeId(id: string): void {
  if (!isSafeId(id)) throw new Error('This is not a valid project id.');
}

interface StoredProject {
  project: Project;
  /** photo id / image id -> Blob */
  blobs: Map<string, Blob>;
}

/** Load a project record and its pictures. Throws when the record is missing or not a project. */
async function readStored(id: string): Promise<StoredProject> {
  assertSafeId(id);
  const raw = await kv.get(projectKey(id));
  if (!raw) throw new Error('This project is no longer in the browser storage.');
  const project = { ...normalizeProject(raw), id };
  const blobs = new Map<string, Blob>();
  for (const photo of project.photos) {
    const key = photoKey(id, photo.id);
    const blob = await kv.get(key);
    if (blob instanceof Blob) {
      blobs.set(photo.id, blob);
      storedBlobs.add(key);
    }
  }
  for (const imageId of projectImageIds(project)) {
    const key = imageKey(id, imageId);
    const blob = await kv.get(key);
    if (blob instanceof Blob) {
      blobs.set(imageId, blob);
      storedBlobs.add(key);
    }
  }
  return { project, blobs };
}

/** Remove every key of a project (only keys that are directly its own: see `childKeys`). */
async function purgeProject(id: string): Promise<void> {
  assertSafeId(id);
  await kv.del(projectKey(id));
  for (const prefix of [photoPrefix(id), imagePrefix(id)]) {
    for (const key of await childKeys(prefix)) {
      await kv.del(key);
      storedBlobs.delete(key);
    }
  }
}

/**
 * Drop stored pictures the project RECORD no longer refers to, i.e. those of photos the user
 * removed (and that removal was saved). A photo that merely could not be decoded keeps its
 * record (see `adoptProject`), so its pixels are never pruned.
 */
async function pruneBlobs(id: string, project: Project): Promise<void> {
  assertSafeId(id);
  const keep = new Set<string>();
  for (const p of project.photos) keep.add(photoKey(id, p.id));
  for (const imageId of projectImageIds(project)) keep.add(imageKey(id, imageId));
  for (const prefix of [photoPrefix(id), imagePrefix(id)]) {
    for (const key of await childKeys(prefix)) {
      if (keep.has(key)) continue;
      await kv.del(key);
      storedBlobs.delete(key);
    }
  }
}

/**
 * Pictures that belong to NO stored project (an import or a copy that was cut off before its
 * record was written). Only keys of exactly the form "<prefix><project id>/<picture id>" are
 * judged; anything else, and every legacy key, is left alone. Pictures of an existing project
 * are that project's business (`pruneBlobs`, when it is opened).
 */
async function sweepOrphanBlobs(allKeys: readonly unknown[], projectIds: ReadonlySet<string>): Promise<void> {
  for (const prefix of ['gtt2/photo/', 'gtt2/image/']) {
    for (const k of allKeys) {
      if (typeof k !== 'string' || !k.startsWith(prefix)) continue;
      const parts = k.slice(prefix.length).split('/');
      if (parts.length !== 2 || !isSafeId(parts[0]) || !isSafeId(parts[1])) continue;
      if (projectIds.has(parts[0]!)) continue;
      await kv.del(k);
      storedBlobs.delete(k);
    }
  }
}

// ------------------------------------------------------------------------------------------
// Legacy import
// ------------------------------------------------------------------------------------------

function legacyName(raw: unknown): string {
  const name = isObj(raw) && typeof raw.name === 'string' ? raw.name.trim() : '';
  return name && name !== 'Untitled' ? cleanProjectName(name) : 'My tool holder';
}

/**
 * Import the pre-library autosave (`gtt/project` + `gtt/photo/<id>`) as a project of the library.
 * Returns the imported project's id, or null when there is nothing to do.
 *
 * - The legacy keys are only ever READ. They stay in the browser as the user's backup.
 * - It runs at most once per browser: the index carries a marker, written in the same index
 *   write that lists the imported project. Deleting the imported project later does not bring it
 *   back.
 * - The imported project has a FIXED id and is written photos first, then the record, then the
 *   index. An import that was interrupted is simply run again: the same keys are written again,
 *   so nothing is duplicated; and when the record is already there (only the index write was
 *   missing) it is listed as it is, never overwritten.
 * - A legacy autosave without photos and tools (the old "empty project") is not imported.
 *
 * Call from inside a queued storage job.
 */
export async function importLegacyAutosave(now: number = Date.now()): Promise<string | null> {
  const index = await readIndex();
  if (index.legacy) return null;
  const raw = await kv.get(LEGACY_PROJECT_KEY);
  if (!raw) return null; // nothing stored by the old version (checked again next time: it is cheap)
  const id = LEGACY_IMPORT_ID;
  let project: Project;
  const existing = await kv.get(projectKey(id));
  if (existing) {
    // A previous attempt got as far as the record: its pictures were written before it.
    project = { ...normalizeProject(existing), id };
  } else {
    project = { ...normalizeProject(raw), id, name: legacyName(raw) };
    if (project.photos.length === 0 && project.tools.length === 0) return null;
    for (const photo of project.photos) {
      const blob = await kv.get(LEGACY_PHOTO_PREFIX + photo.id);
      if (blob instanceof Blob) await kv.set(photoKey(id, photo.id), blob);
    }
    await kv.set(projectKey(id), plain(serializableProject(project)));
  }
  upsertMeta(index, metaOf(project, index.projects.find((p) => p.id === id), now));
  index.legacy = { at: now, projectId: id };
  index.openId ??= id;
  await writeIndex(index);
  return id;
}

interface Reconciled {
  index: LibraryIndex;
  /** set when the repairs could not be written (storage full): `index` is then only in memory */
  writeError: unknown;
}

/**
 * Bring the index in line with the stored records (see the header). Queued job.
 *
 * It READS first and decides everything from what it read; a failing read rejects (there is no
 * library to show). The repairs are then WRITTEN as far as the storage allows: a failing write
 * does not reject, the corrected index simply stays in memory (`pendingIndex`) and is reported.
 */
async function reconcile(now: number): Promise<Reconciled> {
  // ---- read ----
  const index = await readIndex();
  const allKeys = await kv.keys();
  const trash = new Set(index.trash);
  const recordIds = (await childKeys(PROJECT_PREFIX, allKeys)).map((k) => k.slice(PROJECT_PREFIX.length)).filter((id) => !trash.has(id));
  const present = new Set(recordIds);
  const known = new Set(index.projects.map((p) => p.id));
  let changed = false;
  for (const id of recordIds) {
    if (known.has(id)) continue;
    const raw = await kv.get(projectKey(id));
    try {
      index.projects.push(metaOf({ ...normalizeProject(raw), id }, undefined, now));
      changed = true;
    } catch {
      /* not a project record: leave it alone */
    }
  }
  const before = index.projects.length;
  index.projects = index.projects.filter((p) => present.has(p.id));
  if (index.projects.length !== before) changed = true;
  if (index.openId && !present.has(index.openId)) {
    index.openId = null;
    changed = true;
  }
  useLibrary.setState({ projects: index.projects });

  // ---- write (best effort) ----
  let writeError: unknown = null;
  try {
    for (const id of [...index.trash]) {
      await purgeProject(id);
      index.trash = index.trash.filter((x) => x !== id);
      changed = true;
    }
    await sweepOrphanBlobs(allKeys, present);
    if (changed) await writeIndex(index);
  } catch (e) {
    writeError = e;
    pendingIndex = normalizeIndex(plain(index));
  }
  return { index, writeError };
}

// ------------------------------------------------------------------------------------------
// Putting a project into the store
// ------------------------------------------------------------------------------------------

/** The project last written to (or read from) storage: a save of this very object is skipped. */
let lastSaved: Project | null = null;

/**
 * Register a project's pictures in the image cache.
 *
 * A photo whose pixels are not in storage at all is dropped (its tools hold their outlines). A
 * photo whose pixels ARE there but could not be decoded this time (memory pressure, a browser
 * hiccup) stays in the project, Blob and all: it cannot be shown or analysed in this session,
 * but it is saved and exported as before and the next session decodes it again. Dropping its
 * record would let the next save and the next open delete the pixels for good.
 */
async function adoptProject(project: Project, blobs: ReadonlyMap<string, Blob>): Promise<Project> {
  clearPhotos();
  const photos: PhotoRecord[] = [];
  for (const photo of project.photos) {
    const blob = blobs.get(photo.id);
    if (!blob) continue; // its pixels are gone: drop the photo, keep the tools (they hold their outlines)
    try {
      const reg = await registerPhoto(photo.id, blob);
      const next: PhotoRecord = { ...photo, url: reg.url, size: reg.size };
      // A stored analysis for a different pixel frame (e.g. saved before large photos were
      // down-sized on load) cannot be used: detect again.
      const a = photo.analysis;
      if (a && (a.size.width !== reg.size.width || a.size.height !== reg.size.height)) {
        next.analysis = null;
        next.calibration = null;
        next.analysisKey = undefined;
      }
      photos.push(next);
    } catch {
      keepUnreadablePhoto(photo.id, blob);
      photos.push({ ...photo, url: '' });
    }
  }
  for (const imageId of projectImageIds(project)) {
    const blob = blobs.get(imageId);
    if (!blob) continue; // the tool keeps its shape and is drawn without a picture
    try {
      await registerPhoto(imageId, blob);
    } catch {
      keepUnreadablePhoto(imageId, blob); // drawn without its picture this time, kept all the same
    }
  }
  return { ...project, photos };
}

/** Reset the transient UI state for a freshly opened project. */
function resetUiFor(project: Project): void {
  const ui = useUi.getState();
  ui.select(null);
  ui.set({
    selectedPhotoId: project.photos[0]?.id ?? null,
    selectedCutoutId: null,
    editOutlineToolId: null,
    spanToolId: null,
    inspectorPanel: 'selection',
    view: project.tools.length > 0 || project.photos.length === 0 ? 'workbench' : 'photo',
    busyPhotos: {},
    photoErrors: {},
    exportOpen: false,
    fitNonce: ui.fitNonce + 1,
  });
}

function showProject(project: Project): void {
  useProjectStore.getState().replace(project);
  lastSaved = getProject();
  useLibrary.setState({ openId: project.id, savedAt: null });
  resetUiFor(project);
}

/** Leave the store with no project open (the library is empty). */
function showNothing(): void {
  clearPhotos();
  useProjectStore.getState().replace(emptyProject());
  lastSaved = null;
  useLibrary.setState({ openId: null, savedAt: null });
  resetUiFor(getProject());
}

let busyDepth = 0;
let switching: Promise<unknown> = Promise.resolve();

/**
 * Run an operation that changes WHICH project is open. They run strictly one after another (two
 * overlapping switches would mix one project's pictures into the other), and the UI is told to
 * block input meanwhile.
 */
async function whileBusy<T>(fn: () => Promise<T>): Promise<T> {
  busyDepth++;
  useLibrary.setState({ busy: true });
  const run = switching.then(fn, fn);
  switching = run.catch(() => {});
  try {
    return await run;
  } finally {
    busyDepth--;
    if (busyDepth === 0) useLibrary.setState({ busy: false });
  }
}

// ------------------------------------------------------------------------------------------
// Autosave
// ------------------------------------------------------------------------------------------

interface Snapshot {
  project: Project;
  blobs: { key: string; blob: Blob }[];
}

/** Everything a save of the open project needs, captured NOW (see the header). */
function snapshotOpen(): Snapshot | null {
  const id = useLibrary.getState().openId;
  const project = getProject();
  if (!id || project.id !== id) return null;
  const blobs: Snapshot['blobs'] = [];
  const want = (key: string, sourceId: string) => {
    if (storedBlobs.has(key)) return;
    const blob = getPhotoBlob(sourceId);
    if (blob) blobs.push({ key, blob });
  };
  for (const photo of project.photos) want(photoKey(id, photo.id), photo.id);
  for (const imageId of projectImageIds(project)) want(imageKey(id, imageId), imageId);
  return { project, blobs };
}

async function writeSnapshot(s: Snapshot, now: number): Promise<void> {
  const id = s.project.id;
  // Never bring back a project whose deletion has begun.
  const before = await readIndex();
  if (before.trash.includes(id)) return;
  for (const b of s.blobs) {
    if (storedBlobs.has(b.key)) continue;
    await kv.set(b.key, b.blob);
    storedBlobs.add(b.key);
  }
  await kv.set(projectKey(id), plain(serializableProject(s.project)));
  await mutateIndex((index) => {
    if (index.trash.includes(id)) return;
    upsertMeta(index, metaOf(s.project, index.projects.find((p) => p.id === id), now));
  });
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;

/** One save attempt. Resolves with false when the browser could not store the project. */
function saveOnce(): Promise<boolean> {
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  const snap = snapshotOpen();
  if (!snap || snap.project === lastSaved) return Promise.resolve(true);
  const previous = lastSaved;
  lastSaved = snap.project;
  return enqueue(() => writeSnapshot(snap, Date.now())).then(
    () => {
      if (useLibrary.getState().openId === snap.project.id) useLibrary.setState({ savedAt: Date.now(), error: null });
      return true;
    },
    (e: unknown) => {
      if (lastSaved === snap.project) lastSaved = previous; // try again on the next change
      useLibrary.setState({ error: `Saving in the browser failed: ${errorText(e)}. Export the project to a file to be safe. ${STORAGE_FULL_HELP}` });
      return false;
    },
  );
}

/**
 * Write the open project to the library now (no-op when it has not changed since the last save).
 * Never rejects: a failure is reported through `useLibrary().error` and the next save tries again.
 */
export function saveNow(): Promise<void> {
  return saveOnce().then(() => undefined);
}

export const AUTOSAVE_DELAY_MS = 700;

/** Save the open project on every change (debounced). Returns the stop function. */
export function startAutosave(): () => void {
  let last = getProject();
  const unsub = useProjectStore.subscribe((s) => {
    if (s.project === last) return;
    last = s.project;
    const lib = useLibrary.getState();
    if (lib.busy || !lib.openId || s.project.id !== lib.openId) return;
    if (saveTimer !== undefined) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      void saveNow();
    }, AUTOSAVE_DELAY_MS);
  });
  return () => {
    unsub();
    if (saveTimer !== undefined) clearTimeout(saveTimer);
    saveTimer = undefined;
  };
}

// ------------------------------------------------------------------------------------------
// Library operations
// ------------------------------------------------------------------------------------------

const byRecency = (a: ProjectMeta, b: ProjectMeta): number => b.updatedAt - a.updatedAt || (a.name < b.name ? -1 : 1);

async function openStored(id: string): Promise<void> {
  const stored = await enqueue(() => readStored(id));
  const adopted = await adoptProject(stored.project, stored.blobs);
  showProject(adopted);
  void enqueue(async () => {
    await pruneBlobs(id, stored.project);
    await mutateIndex((index) => {
      if (index.projects.some((p) => p.id === id)) index.openId = id;
    });
  }).catch(() => {});
}

/** Open the most recently changed project that can be opened, or leave no project open. */
async function openMostRecent(prefer: string | null, skip?: string): Promise<void> {
  const projects = useLibrary.getState().projects;
  const order = [...projects].sort(byRecency).map((p) => p.id);
  const candidates = prefer ? [prefer, ...order.filter((id) => id !== prefer)] : order;
  for (const id of candidates) {
    if (id === skip || !projects.some((p) => p.id === id)) continue;
    try {
      await openStored(id);
      return;
    } catch (e) {
      const prev = useLibrary.getState().error;
      const mine = `A stored project could not be opened: ${errorText(e)}`;
      useLibrary.setState({ error: prev && !prev.includes(mine) ? `${prev} ${mine}` : mine });
    }
  }
  showNothing();
}

/**
 * Save the open project before leaving it. If the browser cannot store it, leaving would throw
 * the unsaved work away without a word, so this refuses instead (the caller's action fails with
 * a message that says what to do).
 */
async function saveBeforeLeaving(): Promise<void> {
  // (a result arriving while the save runs makes the project newer than the save: save again)
  for (let attempt = 0; attempt < 4; attempt++) {
    const ok = await saveOnce();
    if (!ok) {
      throw new Error('The open project has changes the browser could not save (its storage is full). Export it to a file first, or free up space, then try again.');
    }
    const id = useLibrary.getState().openId;
    if (!id || getProject().id !== id || lastSaved === getProject()) return;
  }
}

export const STORAGE_FULL_HELP =
  'Free up space (delete projects or vault tools you no longer need, or clear the data of other websites in the browser settings) and export anything important to a file.';

/** What the user is told when the storage takes no more writes. */
function storageFullMessage(e: unknown): string {
  return `The browser's storage is full or refuses to be written (${errorText(e)}). Your stored projects are all still here, but changes are NOT being saved. ${STORAGE_FULL_HELP}`;
}

/**
 * Start-up: import the legacy autosave if there is one, tidy the index, and open the project
 * that was open last (else the most recent one). Resolves with what happened.
 *
 * Only a storage that cannot be READ sends the session to memory. When it can be read but not
 * written (full), everything stored is listed and opened as usual and the problem is reported.
 */
export async function initLibrary(): Promise<{ openId: string | null; importedLegacy: boolean }> {
  return whileBusy(async () => {
    let importedLegacy = false;
    let legacyError: unknown = null;
    try {
      importedLegacy = (await enqueue(() => importLegacyAutosave())) !== null;
    } catch (e) {
      legacyError = e ?? new Error('unknown error');
    }
    let rec: Reconciled;
    try {
      rec = await enqueue(() => reconcile(Date.now()));
    } catch (e) {
      // The storage cannot even be read (a private window, storage blocked): the app must still
      // work. Carry on in memory and say, where it cannot be missed, that nothing is kept.
      fallBackToMemory();
      showNothing();
      useLibrary.setState({
        ready: true,
        projects: [],
        memoryOnly: true,
        error: `This browser does not let the app store anything (${errorText(e)}). You can work, but projects and the tool vault are NOT kept when the tab closes: export them to files.`,
      });
      return { openId: null, importedLegacy: false };
    }
    let error: string | null = null;
    if (rec.writeError) error = storageFullMessage(rec.writeError);
    if (legacyError) {
      const legacy = `The project saved by the previous version could not be imported yet (${errorText(legacyError)}). It is still in the browser storage, untouched, and is imported at the next start that has room for it.`;
      error = error ? `${error} ${legacy}` : legacy;
    }
    useLibrary.setState({ projects: rec.index.projects, error, memoryOnly: isStorageFallback() });
    try {
      await openMostRecent(rec.index.openId);
    } finally {
      useLibrary.setState({ ready: true });
    }
    return { openId: useLibrary.getState().openId, importedLegacy };
  });
}

export interface NewProjectInput {
  name: string;
  kind: Project['kind'];
  bin: BinSpec;
  defaults: ProjectDefaults;
  /** drawers: the measured inner size of the drawer, if the user gave it */
  drawerInnerMm?: { x: number; y: number } | null;
}

/** The project a "New project" dialog result describes (values validated like any stored project). */
export function buildNewProject(input: NewProjectInput, id: string = crypto.randomUUID()): Project {
  const base = emptyProject();
  const inner = input.kind === 'drawer' && input.drawerInnerMm ? { drawerInnerMm: input.drawerInnerMm } : {};
  const project = normalizeProject(plain({ ...base, kind: input.kind, bin: input.bin, defaults: input.defaults, ...inner }));
  return { ...project, id, name: cleanProjectName(input.name) };
}

/** Save the open project, create a new one, and open it. Resolves with the new id. */
export async function createProject(input: NewProjectInput): Promise<string> {
  return whileBusy(async () => {
    await saveBeforeLeaving();
    const project = buildNewProject(input);
    await enqueue(async () => {
      await kv.set(projectKey(project.id), plain(serializableProject(project)));
      await mutateIndex((index) => {
        upsertMeta(index, metaOf(project, undefined, Date.now()));
        index.openId = project.id;
      });
    });
    clearPhotos();
    showProject(project);
    return project.id;
  });
}

/** Save the open project and open another one. The undo history starts afresh. */
export async function openProject(id: string): Promise<void> {
  if (useLibrary.getState().openId === id) return;
  return whileBusy(async () => {
    if (useLibrary.getState().openId === id) return; // an earlier switch already got here
    await saveBeforeLeaving();
    await openStored(id);
  });
}

/** Rename any project of the library (the open one included). */
export async function renameProject(id: string, name: string): Promise<void> {
  const clean = cleanProjectName(name, '');
  if (!clean) return;
  if (useLibrary.getState().openId === id) {
    if (getProject().name === clean) return;
    // A name is not an edit: no undo step, and no undo or redo may bring the old name back.
    useProjectStore.getState().update((p) => void (p.name = clean), { history: 'meta' });
    await saveNow();
    return;
  }
  assertSafeId(id);
  await enqueue(async () => {
    const raw = await kv.get(projectKey(id));
    if (!raw) throw new Error('This project is no longer in the browser storage.');
    const project = { ...normalizeProject(raw), id, name: clean };
    await kv.set(projectKey(id), plain(serializableProject(project)));
    await mutateIndex((index) => {
      const meta = index.projects.find((p) => p.id === id);
      if (meta) {
        meta.name = clean;
        meta.updatedAt = Date.now();
      }
    });
  });
}

/** Copy a project (record and pictures) under a new id. It is listed but not opened. */
export async function duplicateProject(id: string): Promise<string> {
  assertSafeId(id);
  if (useLibrary.getState().openId === id) await saveNow();
  return enqueue(async () => {
    const raw = await kv.get(projectKey(id));
    if (!raw) throw new Error('This project is no longer in the browser storage.');
    const newId = crypto.randomUUID();
    const index = await readIndex();
    const source = normalizeProject(raw);
    const name = uniqueName(`${source.name} copy`, index.projects.map((p) => p.name));
    const copy: Project = { ...source, id: newId, name };
    for (const [from, to] of [
      [photoPrefix(id), photoPrefix(newId)],
      [imagePrefix(id), imagePrefix(newId)],
    ] as const) {
      for (const key of await childKeys(from)) {
        const blob = await kv.get(key);
        if (blob instanceof Blob) await kv.set(to + key.slice(from.length), blob);
      }
    }
    await kv.set(projectKey(newId), plain(serializableProject(copy)));
    await mutateIndex((idx) => upsertMeta(idx, metaOf(copy, undefined, Date.now())));
    return newId;
  });
}

/**
 * Delete a project and its pictures. When it is the open one, the most recently changed other
 * project is opened (or none when the library is now empty).
 */
export async function deleteProject(id: string): Promise<void> {
  assertSafeId(id);
  return whileBusy(async () => {
    const wasOpen = useLibrary.getState().openId === id;
    if (wasOpen) {
      // Nothing of it may be written any more: forget the pending save and close it first.
      if (saveTimer !== undefined) clearTimeout(saveTimer);
      saveTimer = undefined;
      lastSaved = getProject();
      useLibrary.setState({ openId: null });
    }
    await enqueue(async () => {
      await mutateIndex((index) => {
        index.projects = index.projects.filter((p) => p.id !== id);
        if (!index.trash.includes(id)) index.trash.push(id);
        if (index.openId === id) index.openId = null;
      });
      await purgeProject(id);
      await mutateIndex((index) => {
        index.trash = index.trash.filter((x) => x !== id);
      });
    });
    if (wasOpen) await openMostRecent(null, id);
  });
}

/**
 * A project of the library as a .gtt file.
 *
 * The OPEN project is packed from what is on screen: the live project and the pictures held in
 * memory (a picture that is not in memory, e.g. one that could not be decoded, is read from
 * storage). It does not depend on the browser having saved anything, because the moment a save
 * fails is exactly when the user is told to export. Any other project is read from storage.
 */
export async function exportProject(id: string): Promise<{ fileName: string; bytes: Uint8Array }> {
  if (useLibrary.getState().openId === id && getProject().id === id) {
    await saveNow(); // worth trying; the file does not depend on it
    const project = getProject();
    const bytesOf = async (cacheId: string, key: string): Promise<Uint8Array | null> => {
      let blob: Blob | null = getPhotoBlob(cacheId);
      if (!blob && isSafeId(cacheId)) {
        const stored = await enqueue(() => kv.get(key)).catch(() => undefined);
        blob = stored instanceof Blob ? stored : null;
      }
      return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
    };
    const photoBytes = new Map<string, Uint8Array>();
    const imageBytes = new Map<string, Uint8Array>();
    for (const photo of project.photos) {
      const bytes = await bytesOf(photo.id, photoKey(id, photo.id));
      if (bytes) photoBytes.set(photo.id, bytes);
    }
    for (const imageId of projectImageIds(project)) {
      const bytes = await bytesOf(imageId, imageKey(id, imageId));
      if (bytes) imageBytes.set(imageId, bytes);
    }
    return { fileName: `${sanitizeBaseName(project.name)}.gtt`, bytes: packProjectFile(project, photoBytes, imageBytes) };
  }
  const stored = await enqueue(() => readStored(id));
  const photoBytes = new Map<string, Uint8Array>();
  const imageBytes = new Map<string, Uint8Array>();
  const photoIds = new Set(stored.project.photos.map((p) => p.id));
  for (const [key, blob] of stored.blobs) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (photoIds.has(key)) photoBytes.set(key, bytes);
    else imageBytes.set(key, bytes);
  }
  return { fileName: `${sanitizeBaseName(stored.project.name)}.gtt`, bytes: packProjectFile(stored.project, photoBytes, imageBytes) };
}

/**
 * Add a .gtt file to the library as a new project and open it. The file is parsed completely
 * before anything is written, so a damaged file changes nothing.
 *
 * The file's project id is kept only when it is free. It gets a fresh one when the id is in use
 * (importing the same file twice gives two projects), when it is the id reserved for the legacy
 * import (every migrated project carries it; a file must never be mistaken for that import), and
 * when it is not a safe key part at all (`unpackProjectFile` has already replaced those).
 *
 * `opts.name` replaces the name stored in the file (made unique in the library all the same).
 */
export async function importProjectFile(file: Blob, opts: { name?: string } = {}): Promise<string> {
  const unpacked = unpackProjectFile(new Uint8Array(await file.arrayBuffer()));
  if (opts.name !== undefined) unpacked.project.name = cleanProjectName(opts.name, unpacked.project.name);
  return whileBusy(async () => {
    await saveBeforeLeaving();
    const project = await enqueue(async () => {
      const index = await readIndex();
      const fileId = unpacked.project.id;
      const taken =
        !isSafeId(fileId) ||
        fileId === LEGACY_IMPORT_ID ||
        index.projects.some((p) => p.id === fileId) ||
        index.trash.includes(fileId) ||
        !!(await kv.get(projectKey(fileId)));
      const id = taken ? crypto.randomUUID() : fileId;
      const next: Project = { ...unpacked.project, id, name: uniqueName(unpacked.project.name, index.projects.map((p) => p.name)) };
      for (const [photoId, bytes] of unpacked.photoBytes) if (isSafeId(photoId)) await kv.set(photoKey(id, photoId), bytesToBlob(bytes));
      for (const [imageId, bytes] of unpacked.imageBytes) if (isSafeId(imageId)) await kv.set(imageKey(id, imageId), bytesToBlob(bytes));
      await kv.set(projectKey(id), plain(serializableProject(next)));
      await mutateIndex((idx) => upsertMeta(idx, metaOf(next, undefined, Date.now())));
      return next;
    });
    await openStored(project.id);
    return project.id;
  });
}

/** Tests only: forget everything this module remembers about the session. */
export function resetLibraryForTests(): void {
  if (saveTimer !== undefined) clearTimeout(saveTimer);
  saveTimer = undefined;
  lastSaved = null;
  storedBlobs.clear();
  pendingIndex = null;
  busyDepth = 0;
  switching = Promise.resolve();
  useLibrary.setState({ ready: false, projects: [], openId: null, busy: false, error: null, savedAt: null, memoryOnly: false });
}
