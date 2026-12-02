/**
 * The tool vault: a library of saved tools, separate from projects.
 *
 * STORAGE (see './kv')
 *   gtt2/vault/entry/<entryId>    the VaultEntry as JSON (geometry, settings, thumbnail)
 *   gtt2/vault/image/<entryId>    the Blob of the tool's photo cut-out (absent for tools that had
 *                                 no photo)
 * An entry is written picture first and deleted entry first, so an interrupted write or delete
 * leaves at worst an invisible orphan picture, never an entry without its picture.
 *
 * A vault file (.gttvault) is a zip: `vault.json` plus `images/<entryId>`.
 *
 * The entry holds the tool's FINAL geometry in tool-local mm (any real-size correction is already
 * in the outline), so a tool made from it needs no photo and no calibration.
 */
import { strFromU8, strToU8, zipSync } from 'fflate';
import { create } from 'zustand';
import { composeAffine, scaling, translation } from '@/core/geometry2d';
import type { Affine, Feature, FingerCutout, ImageSize, OutlineParams, ProjectDefaults, PxBox, Ring, ToolItem } from '@/core/types';
import { childKeys, enqueue, isSafeId, kv, plain } from './kv';
import { bytesToBlob, MAX_FILE_JSON_BYTES, MAX_FILE_PICTURE_BYTES, MAX_FILE_PICTURES, MAX_FILE_TOTAL_BYTES, unzipOnly } from './projectFile';
import { feature as normalizeFeature, sameOutlineParams, tool as normalizeTool } from './projectSchema';
import { outlineSpan } from './toolGeometry';

export const VAULT_ENTRY_PREFIX = 'gtt2/vault/entry/';
export const VAULT_IMAGE_PREFIX = 'gtt2/vault/image/';

/** The cut-out picture of a vault entry: a cropped image and how its pixels map to the tool. */
export interface VaultImageInfo {
  size: ImageSize;
  /** image px (x right, y down) -> tool-local mm (y up) */
  pxToLocal: Affine;
}

export interface VaultEntry {
  id: string;
  name: string;
  tags: string[];
  notes: string;
  /** printed and checked: the pocket fits the real tool */
  verified: boolean;
  createdAt: number;
  updatedAt: number;
  /** raw tool shape, tool-local mm (CCW), real-size correction baked in */
  outline: Ring;
  /** holes of the tool, tool-local mm (CW) */
  holes: Ring[];
  /** longest dimension of the outline, mm */
  longestMm: number;
  pocketDepthMm: number;
  outlineParams: OutlineParams;
  /**
   * false = the pocket settings were simply the project's when the tool was saved (a project that
   * takes this tool applies its own); true = a deliberate override that stays with the tool.
   */
  paramsAreOverride: boolean;
  fingerCutouts: FingerCutout[];
  /**
   * What is attached to the tool (its label spot, a tray next to it ...), with x / y / rotation in
   * the tool-local frame and no `parentToolId`: they are attached again when the tool is added to
   * a project. Entries saved before features existed have none.
   */
  features: Feature[];
  image: VaultImageInfo | null;
  /** small preview as a data URL, '' = none (the outline is drawn instead) */
  thumb: string;
}

export interface VaultState {
  ready: boolean;
  entries: VaultEntry[];
  error: string | null;
}

export const useVault = create<VaultState>()(() => ({ ready: false, entries: [], error: null }));

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const MAX_TAGS = 12;
const MAX_THUMB_CHARS = 200_000;

/** Tags as typed ("pliers, Knipex  ,pliers") -> clean, unique, bounded list. */
export function cleanTags(input: string | readonly string[]): string[] {
  const parts = typeof input === 'string' ? input.split(/[,;\n]/) : input;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    const t = String(p).replace(/\s+/g, ' ').trim().slice(0, 32);
    const key = t.toLowerCase();
    if (!t || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/** Make untrusted data (storage, an imported file) safe to use as a vault entry; null = not an entry. */
export function normalizeVaultEntry(raw: unknown): VaultEntry | null {
  // the id names the entry and its picture in storage: only a safe key part is an id
  if (!isObj(raw) || !isSafeId(raw.id)) return null;
  // The geometry obeys the same rules as a tool's: reuse that validation.
  const t = normalizeTool({
    id: raw.id,
    name: raw.name,
    outline: raw.outline,
    holes: raw.holes,
    outlineParams: raw.outlineParams,
    pocketDepthMm: raw.pocketDepthMm,
    fingerCutouts: raw.fingerCutouts,
    pxToLocal: isObj(raw.image) ? raw.image.pxToLocal : undefined,
  });
  if (!t) return null;
  let image: VaultImageInfo | null = null;
  const img = raw.image;
  if (isObj(img) && isObj(img.size) && isNum(img.size.width) && isNum(img.size.height) && img.size.width > 0 && img.size.height > 0) {
    const m = img.pxToLocal;
    const sound = Array.isArray(m) && m.length === 6 && m.every(isNum) && Math.abs(m[0] * m[3] - m[1] * m[2]) > 1e-12;
    if (sound) image = { size: { width: img.size.width, height: img.size.height }, pxToLocal: t.pxToLocal };
  }
  const span = outlineSpan(t.outline);
  return {
    id: raw.id,
    name: t.name,
    tags: cleanTags(Array.isArray(raw.tags) ? raw.tags.filter((x): x is string => typeof x === 'string') : []),
    notes: typeof raw.notes === 'string' ? raw.notes.slice(0, 4000) : '',
    verified: raw.verified === true,
    createdAt: isNum(raw.createdAt) ? raw.createdAt : 0,
    updatedAt: isNum(raw.updatedAt) ? raw.updatedAt : 0,
    outline: t.outline,
    holes: t.holes,
    longestMm: span?.lengthMm ?? 0,
    pocketDepthMm: t.pocketDepthMm,
    outlineParams: t.outlineParams,
    paramsAreOverride: raw.paramsAreOverride === true,
    fingerCutouts: t.fingerCutouts,
    features: entryFeatures(raw.features),
    image,
    thumb: typeof raw.thumb === 'string' && raw.thumb.startsWith('data:image/') && raw.thumb.length <= MAX_THUMB_CHARS ? raw.thumb : '',
  };
}

/** Features as an entry stores them: validated, detached, at most a handful. */
function entryFeatures(raw: unknown): Feature[] {
  const out: Feature[] = [];
  const seen = new Set<string>();
  for (const [i, f] of (Array.isArray(raw) ? raw : []).slice(0, 50).entries()) {
    const ok = normalizeFeature(f, i);
    if (!ok || seen.has(ok.id)) continue;
    seen.add(ok.id);
    delete ok.parentToolId;
    out.push(ok);
  }
  return out;
}

// ------------------------------------------------------------------------------------------
// Tool <-> entry (pure)
// ------------------------------------------------------------------------------------------

/**
 * The affine that maps the pixels of a cut-out picture to tool-local mm. The picture shows the
 * rectangle `pxRect` of the tool's source image (whose pixels `pxToLocal` maps), resampled to
 * `imageSize`.
 */
export function cutoutImageToLocal(pxToLocal: Affine, pxRect: PxBox, imageSize: ImageSize): Affine {
  return composeAffine(pxToLocal, translation(pxRect.x, pxRect.y), scaling(pxRect.w / imageSize.width, pxRect.h / imageSize.height));
}

const cloneRing = (r: Ring): Ring => r.map((p) => ({ x: p.x, y: p.y }));

/**
 * The vault entry for a tool. `previous` is the entry being updated: its id, tags, notes and
 * creation date are kept; "verified" is kept unless something that affects the fit changed.
 */
export function entryFromTool(
  tool: ToolItem,
  opts: { id: string; now: number; image: VaultImageInfo | null; thumb: string; previous?: VaultEntry | null; features?: readonly Feature[] },
): VaultEntry {
  const prev = opts.previous ?? null;
  // A name the tool was merely GIVEN (the "X 2" of a second copy) is not a rename of the entry.
  const renamed = !prev || tool.name !== (tool.vaultName ?? prev.name);
  const entry: VaultEntry = {
    id: opts.id,
    name: renamed ? tool.name : prev.name,
    tags: prev ? [...prev.tags] : [],
    notes: prev?.notes ?? '',
    verified: false,
    createdAt: prev?.createdAt || opts.now,
    updatedAt: opts.now,
    outline: cloneRing(tool.outline),
    holes: tool.holes.map(cloneRing),
    longestMm: outlineSpan(tool.outline)?.lengthMm ?? 0,
    pocketDepthMm: tool.pocketDepthMm,
    outlineParams: { ...tool.outlineParams },
    paramsAreOverride: tool.useProjectDefaults === false,
    fingerCutouts: tool.fingerCutouts.map((c) => ({ ...c })),
    features: entryFeatures(JSON.parse(JSON.stringify(opts.features ?? []))),
    image: opts.image ? { size: { ...opts.image.size }, pxToLocal: [...opts.image.pxToLocal] as Affine } : null,
    thumb: opts.thumb,
  };
  entry.verified = !!prev?.verified && !fitDiffers(entry, prev);
  return entry;
}

/**
 * A new, unplaced tool from a vault entry. It belongs to no photo (`photoId` is ''); `imageId`
 * names the picture registered for it in the project (null = the entry has no picture).
 * An entry saved with project settings takes THIS project's settings; a deliberate override
 * stays an override.
 */
export function toolFromEntry(
  entry: VaultEntry,
  opts: { id: string; imageId: string | null; defaults: ProjectDefaults; newId: () => string; name?: string },
): ToolItem {
  const override = entry.paramsAreOverride;
  const tool: ToolItem = {
    id: opts.id,
    name: opts.name ?? entry.name,
    photoId: '',
    blobId: '',
    outline: cloneRing(entry.outline),
    holes: entry.holes.map(cloneRing),
    pxToLocal: entry.image && opts.imageId ? ([...entry.image.pxToLocal] as Affine) : [1, 0, 0, -1, 0, 0],
    outlineParams: override ? { ...entry.outlineParams } : { ...opts.defaults.outline },
    pocketDepthMm: entry.pocketDepthMm,
    fingerCutouts: entry.fingerCutouts.map((c) => ({ ...c, id: opts.newId() })),
    placement: null,
    useProjectDefaults: !override,
    vaultId: entry.id,
    vaultName: opts.name ?? entry.name,
    // Its shape is final: there is no detection that could trace it again.
    manualOutline: true,
  };
  if (entry.image && opts.imageId) tool.imageId = opts.imageId;
  return tool;
}

/**
 * The features of an entry as features attached to the tool `toolId` that was made from it
 * (fresh ids; their tool-local pose is what the entry stores).
 */
export function featuresFromEntry(entry: VaultEntry, toolId: string, newId: () => string): Feature[] {
  return entry.features.map((f) => ({ ...(JSON.parse(JSON.stringify(f)) as Feature), id: newId(), parentToolId: toolId }));
}

const EPS = 1e-6;

/** A feature without what identifies it or ties it to a tool: what two copies have in common. */
function featureShape(f: Feature): string {
  const { id: _id, parentToolId: _p, ...rest } = f;
  return JSON.stringify(rest, (_k, v: unknown) => (typeof v === 'number' ? Math.round(v * 1e4) / 1e4 : v));
}

/** Do two lists hold the same features (same order), ids aside? */
export function sameFeatures(a: readonly Feature[], b: readonly Feature[]): boolean {
  return a.length === b.length && a.every((f, i) => featureShape(f) === featureShape(b[i]!));
}

function sameRing(a: Ring, b: Ring): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i]!.x - b[i]!.x) > EPS || Math.abs(a[i]!.y - b[i]!.y) > EPS) return false;
  }
  return true;
}

function sameRings(a: Ring[], b: Ring[]): boolean {
  return a.length === b.length && a.every((r, i) => sameRing(r, b[i]!));
}

function sameCutouts(a: readonly FingerCutout[], b: readonly FingerCutout[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((c, i) => {
    const d = b[i]!;
    return (
      c.shape === d.shape &&
      Math.abs(c.x - d.x) < EPS &&
      Math.abs(c.y - d.y) < EPS &&
      Math.abs(c.diameterMm - d.diameterMm) < EPS &&
      Math.abs(c.lengthMm - d.lengthMm) < EPS &&
      Math.abs(c.rotationDeg - d.rotationDeg) < EPS &&
      (c.depthMm ?? null) === (d.depthMm ?? null)
    );
  });
}

type FitFields = Pick<VaultEntry, 'outline' | 'holes' | 'pocketDepthMm' | 'outlineParams' | 'paramsAreOverride'>;

/**
 * Do two entries differ in something that decides whether the tool fits its pocket? The pocket
 * settings count only when they are the tool's own (an override): settings that were simply the
 * project's say nothing about the tool, and differ from project to project.
 */
export function fitDiffers(a: FitFields, b: FitFields): boolean {
  if (!sameRing(a.outline, b.outline) || !sameRings(a.holes, b.holes)) return true;
  if (Math.abs(a.pocketDepthMm - b.pocketDepthMm) > EPS) return true;
  if (a.paramsAreOverride !== b.paramsAreOverride) return true;
  return a.paramsAreOverride ? !sameOutlineParams(a.outlineParams, b.outlineParams) : false;
}

const differCache = new WeakMap<ToolItem, WeakMap<VaultEntry, boolean>>();

/**
 * Has a tool changed since it was saved to / taken from `entry` (name, shape, depth, pocket
 * settings, finger cutouts, and `attached`: the features attached to it)? The pocket settings of
 * a tool that follows its project's settings are not compared with an entry that was saved the
 * same way: they belong to the project.
 */
export function toolDiffersFromEntry(tool: ToolItem, entry: VaultEntry, attached: readonly Feature[] = []): boolean {
  // what is attached to the tool is part of what the vault keeps
  if (!sameFeatures(attached, entry.features)) return true;
  let byEntry = differCache.get(tool);
  if (!byEntry) {
    byEntry = new WeakMap();
    differCache.set(tool, byEntry);
  }
  const hit = byEntry.get(entry);
  if (hit !== undefined) return hit;
  const override = tool.useProjectDefaults === false;
  const differs =
    // a rename by the user; not the name the tool was linked under (see `ToolItem.vaultName`)
    tool.name !== (tool.vaultName ?? entry.name) ||
    !sameRing(tool.outline, entry.outline) ||
    !sameRings(tool.holes, entry.holes) ||
    Math.abs(tool.pocketDepthMm - entry.pocketDepthMm) > EPS ||
    override !== entry.paramsAreOverride ||
    (override && !sameOutlineParams(tool.outlineParams, entry.outlineParams)) ||
    !sameCutouts(tool.fingerCutouts, entry.fingerCutouts);
  byEntry.set(entry, differs);
  return differs;
}

// ------------------------------------------------------------------------------------------
// Storage
// ------------------------------------------------------------------------------------------

const byName = (a: VaultEntry, b: VaultEntry): number => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) || (a.id < b.id ? -1 : 1);

function setEntries(entries: VaultEntry[]): void {
  useVault.setState({ entries: [...entries].sort(byName) });
}

/** Read the whole vault (start-up, and after an import). Never rejects. */
export async function loadVault(): Promise<void> {
  try {
    const entries = await enqueue(async () => {
      const out: VaultEntry[] = [];
      for (const key of await childKeys(VAULT_ENTRY_PREFIX)) {
        const entry = normalizeVaultEntry(await kv.get(key));
        if (entry && VAULT_ENTRY_PREFIX + entry.id === key) out.push(entry);
      }
      return out;
    });
    useVault.setState({ ready: true, error: null });
    setEntries(entries);
  } catch (e) {
    useVault.setState({ ready: true, entries: [], error: `The tool vault could not be read: ${errorText(e)}` });
  }
}

/** Queued job: write an entry (picture first) and show it. */
async function writeEntry(entry: VaultEntry, image?: Blob | null): Promise<void> {
  if (image) await kv.set(VAULT_IMAGE_PREFIX + entry.id, image);
  await kv.set(VAULT_ENTRY_PREFIX + entry.id, plain(entry));
  if (image === null) await kv.del(VAULT_IMAGE_PREFIX + entry.id);
  setEntries([...useVault.getState().entries.filter((e) => e.id !== entry.id), entry]);
}

/**
 * Store an entry. `image`: a Blob replaces the picture, null removes it, undefined keeps what is
 * stored. Rejects when the browser storage refuses the write.
 */
export function putVaultEntry(entry: VaultEntry, image?: Blob | null): Promise<void> {
  return enqueue(() => writeEntry(entry, image));
}

/**
 * Change the descriptive fields of an entry (name, tags, notes, verified). The entry is read when
 * the change is applied, after every change queued before it, so two edits made in quick
 * succession (leaving one field by clicking a checkbox) never overwrite each other.
 */
export function patchVaultEntry(
  id: string,
  patch: Partial<Pick<VaultEntry, 'name' | 'notes' | 'verified'>> & { tags?: string | readonly string[] },
  now: number = Date.now(),
): Promise<void> {
  return enqueue(async () => {
    const cur = useVault.getState().entries.find((e) => e.id === id);
    if (!cur) return;
    const next: VaultEntry = { ...cur, updatedAt: now };
    if (patch.name !== undefined && patch.name.trim()) next.name = patch.name.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (patch.tags !== undefined) next.tags = cleanTags(patch.tags);
    if (patch.notes !== undefined) next.notes = patch.notes.slice(0, 4000);
    if (patch.verified !== undefined) next.verified = patch.verified;
    await writeEntry(next);
  });
}

export function deleteVaultEntry(id: string): Promise<void> {
  return enqueue(async () => {
    await kv.del(VAULT_ENTRY_PREFIX + id);
    await kv.del(VAULT_IMAGE_PREFIX + id);
    setEntries(useVault.getState().entries.filter((e) => e.id !== id));
  });
}

/** The stored cut-out picture of an entry, or null. */
export async function getVaultImage(id: string): Promise<Blob | null> {
  const blob = await enqueue(() => kv.get(VAULT_IMAGE_PREFIX + id));
  return blob instanceof Blob ? blob : null;
}

// ------------------------------------------------------------------------------------------
// Vault files
// ------------------------------------------------------------------------------------------

export const VAULT_FILE_FORMAT = 'gridfinity-tool-tool-vault';

/** Pure: build the vault zip. */
export function packVaultFile(entries: readonly VaultEntry[], images: ReadonlyMap<string, Uint8Array>, now: number = Date.now()): Uint8Array {
  const files: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {
    'vault.json': strToU8(JSON.stringify({ format: VAULT_FILE_FORMAT, version: 1, exportedAt: now, entries })),
  };
  for (const e of entries) {
    const bytes = images.get(e.id);
    if (bytes) files[`images/${e.id}`] = [bytes, { level: 0 }];
  }
  return zipSync(files, { level: 6 });
}

/**
 * Pure: read a vault zip. Entries that are not sound are skipped and counted. Only `vault.json`
 * and the pictures of the entries it lists are inflated (with size and count caps); an entry
 * whose id is not safe to use in a storage key gets a fresh one.
 */
export function unpackVaultFile(bytes: Uint8Array): { entries: VaultEntry[]; images: Map<string, Uint8Array>; skipped: number } {
  let head: Record<string, Uint8Array>;
  try {
    head = unzipOnly(bytes, new Set(['vault.json', 'project.json']), MAX_FILE_JSON_BYTES, 2 * MAX_FILE_JSON_BYTES);
  } catch {
    throw new Error('The file is not a tool vault (it is not a zip archive).');
  }
  const json = head['vault.json'];
  if (!json) {
    throw new Error(head['project.json'] ? 'This is a project file, not a tool vault. Use "Import from file" in the Projects dialog.' : 'The file is not a tool vault (vault.json is missing).');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(strFromU8(json));
  } catch {
    throw new Error('The vault file is damaged (vault.json is not valid JSON).');
  }
  if (!isObj(raw) || raw.format !== VAULT_FILE_FORMAT || raw.version !== 1 || !Array.isArray(raw.entries)) {
    throw new Error('The file is not a tool vault of this app (version 1).');
  }
  const entries: VaultEntry[] = [];
  const seen = new Set<string>();
  /** entry id -> name of its picture in the file */
  const pictureName = new Map<string, string>();
  let skipped = 0;
  for (const r of raw.entries as unknown[]) {
    const fileId = isObj(r) && typeof r.id === 'string' ? r.id : '';
    // an id that cannot be a key part: keep the tool, give it a fresh id
    const entry = normalizeVaultEntry(isObj(r) && fileId && !isSafeId(fileId) ? { ...r, id: crypto.randomUUID() } : r);
    if (!entry || seen.has(entry.id)) {
      skipped++;
      continue;
    }
    seen.add(entry.id);
    if (pictureName.size < MAX_FILE_PICTURES) pictureName.set(entry.id, `images/${fileId}`);
    entries.push(entry);
  }
  const wanted = new Set(pictureName.values());
  const files = wanted.size > 0 ? unzipOnly(bytes, wanted, MAX_FILE_PICTURE_BYTES, MAX_FILE_TOTAL_BYTES) : {};
  const images = new Map<string, Uint8Array>();
  for (const entry of entries) {
    const img = files[pictureName.get(entry.id) ?? ''];
    if (img) images.set(entry.id, img);
    else entry.image = null; // a picture that did not travel cannot be registered
  }
  return { entries, images, skipped };
}

/** The whole vault as one file. */
export async function exportVault(): Promise<Uint8Array> {
  const entries = useVault.getState().entries;
  const images = new Map<string, Uint8Array>();
  for (const e of entries) {
    const blob = await getVaultImage(e.id);
    if (blob) images.set(e.id, new Uint8Array(await blob.arrayBuffer()));
  }
  return packVaultFile(entries, images);
}

export interface VaultImportResult {
  added: number;
  updated: number;
  /** already in the vault in the same or a newer version */
  unchanged: number;
  /** entries of the file that were not sound */
  skipped: number;
}

/**
 * Merge a vault file into the vault. An entry that is already there (same id) is replaced only
 * by a newer version; nothing is ever removed.
 */
export async function importVaultFile(file: Blob): Promise<VaultImportResult> {
  const unpacked = unpackVaultFile(new Uint8Array(await file.arrayBuffer()));
  const result: VaultImportResult = { added: 0, updated: 0, unchanged: 0, skipped: unpacked.skipped };
  const have = new Map(useVault.getState().entries.map((e) => [e.id, e]));
  for (const entry of unpacked.entries) {
    const mine = have.get(entry.id);
    if (mine && mine.updatedAt >= entry.updatedAt) {
      result.unchanged++;
      continue;
    }
    const bytes = unpacked.images.get(entry.id);
    await putVaultEntry(entry, bytes ? bytesToBlob(bytes) : null);
    if (mine) result.updated++;
    else result.added++;
  }
  return result;
}

/** All tags in use, most used first. */
export function allTags(entries: readonly VaultEntry[]): string[] {
  const count = new Map<string, number>();
  for (const e of entries) for (const t of e.tags) count.set(t, (count.get(t) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
}

/** Entries matching a search text (name, tags, notes), a tag and the verified filter. */
export function filterVault(
  entries: readonly VaultEntry[],
  f: { text?: string; tag?: string | null; verifiedOnly?: boolean },
): VaultEntry[] {
  const words = (f.text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter((e) => {
    if (f.verifiedOnly && !e.verified) return false;
    if (f.tag && !e.tags.some((t) => t.toLowerCase() === f.tag!.toLowerCase())) return false;
    if (words.length === 0) return true;
    const hay = `${e.name} ${e.tags.join(' ')} ${e.notes}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** Tests only. */
export function resetVaultForTests(): void {
  useVault.setState({ ready: false, entries: [], error: null });
}
