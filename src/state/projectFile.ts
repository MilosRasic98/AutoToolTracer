/**
 * Project files (pure, plus the browser download helper).
 *
 * A project file (.gtt) is a zip: `project.json`, `photos/<photoId>` for every photo, and
 * `images/<imageId>` for every stand-alone tool picture (tools added from the vault). Files
 * written before the vault existed simply have no `images/` entries.
 *
 * READING IS DEFENSIVE. A file is somebody else's data: only the entries the project names are
 * inflated (never whatever else the archive holds), sizes and counts are capped, and ids that are
 * not safe to use in storage keys are replaced by fresh ones (consistently, so the photos still
 * find their tools).
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { Project } from '@/core/types';
import { isSafeId } from './kv';
import { normalizeProject } from './projectSchema';

/** Largest JSON document (project.json / vault.json) that is read from a file, bytes. */
export const MAX_FILE_JSON_BYTES = 128 * 1024 * 1024;
/** Largest single picture that is read from a file, bytes. */
export const MAX_FILE_PICTURE_BYTES = 128 * 1024 * 1024;
/** Most pictures read from one file. */
export const MAX_FILE_PICTURES = 4000;
/** Most picture bytes read from one file in total. */
export const MAX_FILE_TOTAL_BYTES = 1024 * 1024 * 1024;

/**
 * Inflate ONLY the entries of a zip whose names are in `names`, each at most `maxEach` bytes and
 * at most `maxTotal` together; anything else in the archive is never inflated. Throws when the
 * bytes are not a zip.
 */
export function unzipOnly(bytes: Uint8Array, names: ReadonlySet<string>, maxEach: number, maxTotal: number = maxEach): Record<string, Uint8Array> {
  let total = 0;
  const taken = new Set<string>();
  return unzipSync(bytes, {
    filter: (f) => {
      if (!names.has(f.name) || taken.has(f.name)) return false;
      if (!(f.originalSize <= maxEach) || total + f.originalSize > maxTotal) return false;
      total += f.originalSize;
      taken.add(f.name);
      return true;
    },
  });
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Make the picture ids of raw project data safe to use in storage keys BEFORE it is normalised:
 * an id that is not is replaced by a fresh one, in the photo record and in every tool that refers
 * to it. Returns, per (new) id, the id the file used: that is the name its bytes are stored under.
 */
function safePictureIds(raw: unknown): { photos: Map<string, string>; images: Map<string, string> } {
  const photos = new Map<string, string>();
  const images = new Map<string, string>();
  if (!isObj(raw)) return { photos, images };
  const renamedPhoto = new Map<string, string>();
  for (const ph of Array.isArray(raw.photos) ? raw.photos : []) {
    if (!isObj(ph) || typeof ph.id !== 'string' || !ph.id) continue;
    const old = ph.id;
    if (!isSafeId(old)) {
      const fresh = renamedPhoto.get(old) ?? crypto.randomUUID();
      renamedPhoto.set(old, fresh);
      ph.id = fresh;
    }
    if (!photos.has(ph.id as string)) photos.set(ph.id as string, old);
  }
  const renamedImage = new Map<string, string>();
  for (const t of Array.isArray(raw.tools) ? raw.tools : []) {
    if (!isObj(t)) continue;
    if (typeof t.photoId === 'string' && renamedPhoto.has(t.photoId)) t.photoId = renamedPhoto.get(t.photoId);
    if (typeof t.imageId === 'string' && t.imageId) {
      const old = t.imageId;
      if (!isSafeId(old)) {
        const fresh = renamedImage.get(old) ?? `img-${crypto.randomUUID()}`;
        renamedImage.set(old, fresh);
        t.imageId = fresh;
      }
      if (!images.has(t.imageId as string)) images.set(t.imageId as string, old);
    }
  }
  return { photos, images };
}

/** The project as stored: object URLs are session-only, so they are blanked. */
export function serializableProject(project: Project): Project {
  return { ...project, photos: project.photos.map((p) => ({ ...p, url: '' })) };
}

/** Ids of the stand-alone tool pictures a project uses (each once). */
export function projectImageIds(project: Pick<Project, 'tools'>): string[] {
  const ids = new Set<string>();
  for (const t of project.tools) if (t.imageId) ids.add(t.imageId);
  return [...ids];
}

/** Pure: build the .gtt zip from a project, its photo bytes and its tool-picture bytes. */
export function packProjectFile(
  project: Project,
  photoBytes: ReadonlyMap<string, Uint8Array>,
  imageBytes: ReadonlyMap<string, Uint8Array> = new Map(),
): Uint8Array {
  const entries: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {
    'project.json': strToU8(JSON.stringify(serializableProject(project))),
  };
  for (const photo of project.photos) {
    const bytes = photoBytes.get(photo.id);
    if (bytes) entries[`photos/${photo.id}`] = [bytes, { level: 0 }]; // already compressed images
  }
  for (const id of projectImageIds(project)) {
    const bytes = imageBytes.get(id);
    if (bytes) entries[`images/${id}`] = [bytes, { level: 0 }];
  }
  return zipSync(entries, { level: 6 });
}

export interface UnpackedProjectFile {
  project: Project;
  photoBytes: Map<string, Uint8Array>;
  imageBytes: Map<string, Uint8Array>;
}

/** Pure: read a .gtt zip (see "READING IS DEFENSIVE" above). */
export function unpackProjectFile(bytes: Uint8Array): UnpackedProjectFile {
  let head: Record<string, Uint8Array>;
  try {
    head = unzipOnly(bytes, new Set(['project.json']), MAX_FILE_JSON_BYTES);
  } catch {
    throw new Error('The file is not a Gridfinity Tool Tool project (it is not a zip archive).');
  }
  const json = head['project.json'];
  if (!json) throw new Error('The file is not a Gridfinity Tool Tool project (project.json is missing or far too large).');
  let raw: unknown;
  try {
    raw = JSON.parse(strFromU8(json));
  } catch {
    throw new Error('The project file is damaged (project.json is not valid JSON).');
  }
  const names = safePictureIds(raw);
  const project = normalizeProject(raw);
  // which entries are worth inflating: the pictures this project really uses, no more than the cap
  const wanted = new Map<string, { id: string; kind: 'photo' | 'image' }>();
  for (const photo of project.photos) {
    if (wanted.size >= MAX_FILE_PICTURES) break;
    wanted.set(`photos/${names.photos.get(photo.id) ?? photo.id}`, { id: photo.id, kind: 'photo' });
  }
  for (const id of projectImageIds(project)) {
    if (wanted.size >= MAX_FILE_PICTURES) break;
    wanted.set(`images/${names.images.get(id) ?? id}`, { id, kind: 'image' });
  }
  const files = wanted.size > 0 ? unzipOnly(bytes, new Set(wanted.keys()), MAX_FILE_PICTURE_BYTES, MAX_FILE_TOTAL_BYTES) : {};
  const photoBytes = new Map<string, Uint8Array>();
  const imageBytes = new Map<string, Uint8Array>();
  for (const [name, target] of wanted) {
    const b = files[name];
    if (b) (target.kind === 'photo' ? photoBytes : imageBytes).set(target.id, b);
  }
  return { project, photoBytes, imageBytes };
}

/** Image MIME type from the first bytes (the zip stores pictures without a type). */
export function sniffImageType(b: Uint8Array): string {
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return 'image/webp';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  return '';
}

export function bytesToBlob(bytes: Uint8Array): Blob {
  return new Blob([bytes as BlobPart], { type: sniffImageType(bytes) });
}

/** Trigger a browser download of some bytes. */
export function downloadBytes(name: string, bytes: Uint8Array, mime: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** Let the user pick one file; resolves with null when the picker is dismissed. */
export function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}
