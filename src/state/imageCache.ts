/**
 * Photo pixels live here, outside the store: the original Blob (for saving), an object URL (for
 * display), a decoded ImageBitmap (for cut-outs and for handing RGBA to the vision worker), and
 * per-tool "cut-outs" (the photo clipped to a tool's raw outline) used by the 2D canvas and the
 * 3D preview.
 *
 * Besides photos the cache holds the stand-alone pictures of tools that came from the tool vault
 * (`ToolItem.imageId`). They are registered and looked up exactly like photos, so a vault tool's
 * cut-out goes through the same code as a photographed one; they are simply never part of
 * `Project.photos`, so nothing analyses them.
 */
import { applyAffine, bbox, invertAffine } from '@/core/geometry2d';
import type { ImageSize, PxBox, RgbaImage, Ring, ToolItem } from '@/core/types';

interface PhotoAsset {
  blob: Blob;
  url: string;
  size: ImageSize;
  bitmap?: Promise<ImageBitmap>;
  /** small display copy (see `getPhotoThumb`); made on first request, null when making it failed */
  thumb?: Promise<string | null>;
  /** how often making the thumbnail was started (bounded by THUMB_MAX_ATTEMPTS) */
  thumbAttempts?: number;
  /** the resolved `thumb` URL, for synchronous reads */
  thumbUrl?: string;
}

const assets = new Map<string, PhotoAsset>();
/**
 * Pictures whose pixels could not be decoded in this session (memory pressure, a browser hiccup):
 * the Blob is kept so the project can still be saved and exported with it, and the next session
 * tries again. They cannot be displayed or analysed meanwhile.
 */
const unreadable = new Map<string, Blob>();
/** Bumped whenever the cache is emptied: work started for an earlier project must not land in it. */
let generation = 0;

/**
 * Photos are worked on at no more than this many pixels along the long side. Everything called
 * "photo px" in the app (PhotoRecord.size, blobs, strokes, the coin) is in this possibly reduced
 * frame. 4096 px across a 300 mm scene is still 0.07 mm per pixel, far finer than a printer, and
 * it keeps a 48 MP phone photo from costing ~200 MB per transfer to the vision worker.
 */
export const MAX_PHOTO_SIDE_PX = 4096;

type Decoder = (blob: Blob) => Promise<ImageBitmap>;
let decoderOverride: Decoder | null = null;

/** Tests only: decode images with `fn` (node has no createImageBitmap). Pass null to restore. */
export function setImageDecoder(fn: ((blob: Blob) => Promise<{ width: number; height: number }>) | null): void {
  decoderOverride = fn
    ? async (blob) => {
        const d = await fn(blob);
        return { width: d.width, height: d.height, close: () => {} } as unknown as ImageBitmap;
      }
    : null;
}

async function decode(blob: Blob): Promise<ImageBitmap> {
  if (decoderOverride) return decoderOverride(blob);
  // EXIF orientation is applied ('from-image' is also what <img> / SVG <image> do by default).
  const full = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  const long = Math.max(full.width, full.height);
  if (long <= MAX_PHOTO_SIDE_PX) return full;
  const k = MAX_PHOTO_SIDE_PX / long;
  try {
    const small = await createImageBitmap(full, {
      resizeWidth: Math.max(1, Math.round(full.width * k)),
      resizeHeight: Math.max(1, Math.round(full.height * k)),
      resizeQuality: 'high',
    });
    full.close();
    return small;
  } catch {
    return full; // resize options unsupported: work at full size
  }
}

/** Why a file could not be used as a photo, in words a user can act on. */
export function describeUndecodable(name: string, type: string): string {
  if (/heic|heif/i.test(type) || /\.(heic|heif)$/i.test(name)) {
    return `"${name}" is a HEIC photo, which this browser cannot read. Convert it to JPEG or PNG first (on an iPhone: Settings > Camera > Formats > Most Compatible, or export it from Photos as JPEG).`;
  }
  if (/\.(dng|cr2|cr3|nef|arw|raf|orf|rw2|tif|tiff)$/i.test(name)) {
    return `"${name}" is a RAW / TIFF file, which this browser cannot read. Convert it to JPEG or PNG first.`;
  }
  return `"${name}" could not be read as an image. Use a JPEG or PNG file.`;
}

/** Register a photo. Decodes it once to learn its (orientation-corrected) size. */
export async function registerPhoto(id: string, blob: Blob): Promise<{ url: string; size: ImageSize }> {
  const existing = assets.get(id);
  if (existing) return { url: existing.url, size: existing.size };
  const bitmap = await decode(blob);
  // decoded twice at the same time (a second caller got here first): one asset is enough
  const raced = assets.get(id);
  if (raced) {
    bitmap.close?.();
    return { url: raced.url, size: raced.size };
  }
  unreadable.delete(id);
  const asset: PhotoAsset = {
    blob,
    url: URL.createObjectURL(blob),
    size: { width: bitmap.width, height: bitmap.height },
    bitmap: Promise.resolve(bitmap),
  };
  assets.set(id, asset);
  return { url: asset.url, size: asset.size };
}

/**
 * Keep the Blob of a picture that could not be decoded (see `unreadable`). It stays part of the
 * project: saved, exported, and decoded again next time.
 */
export function keepUnreadablePhoto(id: string, blob: Blob): void {
  if (!assets.has(id)) unreadable.set(id, blob);
}

/** True for a picture that is part of the project but could not be decoded in this session. */
export function isPhotoUnreadable(id: string): boolean {
  return unreadable.has(id) && !assets.has(id);
}

/** Forget one picture again (work that registered it was overtaken by a project switch). */
export function unregisterPhoto(id: string): void {
  unreadable.delete(id);
  const a = assets.get(id);
  if (!a) return;
  assets.delete(id);
  URL.revokeObjectURL(a.url);
  revokeThumb(a);
  void a.bitmap?.then((b) => b.close()).catch(() => {});
}

/** True when the pixels of this picture are available (decoded) in this session. */
export function hasPhoto(id: string): boolean {
  return assets.has(id);
}

/** Id of the image a tool's cut-out is taken from: its vault picture, or else its photo. */
export function toolImageSource(tool: Pick<ToolItem, 'photoId' | 'imageId'>): string {
  return tool.imageId || tool.photoId;
}

/** True when the pixels behind a tool's cut-out are available (false for demo tools). */
export function hasToolImage(tool: Pick<ToolItem, 'photoId' | 'imageId'>): boolean {
  return assets.has(toolImageSource(tool));
}

/** The original Blob of a picture of the open project (also when it could not be decoded). */
export function getPhotoBlob(id: string): Blob | null {
  return assets.get(id)?.blob ?? unreadable.get(id) ?? null;
}

export function getPhotoUrl(id: string): string | null {
  return assets.get(id)?.url ?? null;
}

export async function getPhotoBitmap(id: string): Promise<ImageBitmap | null> {
  const a = assets.get(id);
  if (!a) return null;
  if (!a.bitmap) a.bitmap = decode(a.blob);
  return a.bitmap;
}

/** Full-resolution RGBA pixels of a photo (a fresh buffer every call: it is transferred away). */
export async function getPhotoRgba(id: string): Promise<RgbaImage | null> {
  const bitmap = await getPhotoBitmap(id);
  if (!bitmap) return null;
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(bitmap, 0, 0);
  const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  return { data: data.data, width: data.width, height: data.height };
}

/** Forget every photo (new / loaded project). */
export function clearPhotos(): void {
  generation++;
  unreadable.clear();
  for (const a of assets.values()) {
    URL.revokeObjectURL(a.url);
    revokeThumb(a);
    void a.bitmap?.then((b) => b.close()).catch(() => {});
  }
  assets.clear();
  // a fresh queue: a job of the old project that never settles must not hold up the new one
  thumbQueue = Promise.resolve();
  for (const entry of cutoutCache.values()) revoke(entry);
  cutoutCache.clear();
}

// ------------------------------------------------------------------------------------------
// Photo thumbnails
// ------------------------------------------------------------------------------------------

/**
 * Longest side of a photo thumbnail, px: enough for the 34 x 28 CSS px sidebar thumbnail at 3x
 * density. Showing the original (4000 px) photos there instead made the browser re-decode
 * hundreds of megapixels while painting and froze the UI for half a second at a time.
 */
export const PHOTO_THUMB_SIDE = 128;

/** Size of the thumbnail of a `width` x `height` image: at most `maxSide` long, never upscaled, never 0. */
export function photoThumbSize(width: number, height: number, maxSide = PHOTO_THUMB_SIDE): ImageSize {
  const w = Number.isFinite(width) && width > 0 ? width : 1;
  const h = Number.isFinite(height) && height > 0 ? height : 1;
  const k = Math.min(1, Math.max(1, maxSide) / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

export interface ThumbSource {
  /** the original file */
  blob: Blob;
  /** the decoded working bitmap (orientation applied), when there is one */
  bitmap: ImageBitmap | null;
}

type ThumbMaker = (src: ThumbSource, out: ImageSize) => Promise<Blob | null>;
let thumbMakerOverride: ThumbMaker | null = null;

/** A thumbnail job that has not settled after this long counts as failed and frees the queue. */
const THUMB_TIMEOUT_MS = 10_000;
let thumbTimeoutMs = THUMB_TIMEOUT_MS;
/**
 * Making a photo's thumbnail is started at most this many times per registration: a transient
 * failure is tried again on a later request, a photo that keeps failing is not retried for ever.
 */
export const THUMB_MAX_ATTEMPTS = 3;

/**
 * Tests only: make thumbnails with `fn` (node has no canvas), optionally with another job
 * timeout. Pass null to restore both.
 */
export function setThumbMaker(fn: ThumbMaker | null, timeoutMs?: number): void {
  thumbMakerOverride = fn;
  thumbTimeoutMs = fn && timeoutMs !== undefined ? timeoutMs : THUMB_TIMEOUT_MS;
}

async function makeThumbBlob(src: ThumbSource, out: ImageSize): Promise<Blob | null> {
  const resize = { resizeWidth: out.width, resizeHeight: out.height, resizeQuality: 'high' as const };
  // From the working bitmap when there is one (its orientation is already applied); otherwise
  // straight from the file at the small size, so no full-size bitmap is kept for a thumbnail.
  const small = src.bitmap
    ? await createImageBitmap(src.bitmap, resize)
    : await createImageBitmap(src.blob, { ...resize, imageOrientation: 'from-image' });
  try {
    // drawn at `out` size also when a browser ignored the resize options
    const canvas = new OffscreenCanvas(out.width, out.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(small, 0, 0, out.width, out.height);
    return await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  } finally {
    small.close();
  }
}

/** Thumbnails are made one at a time: opening a project must not start 20 decodes at once. */
let thumbQueue: Promise<unknown> = Promise.resolve();

function queueThumb(id: string, asset: PhotoAsset): Promise<string | null> {
  const started = generation;
  let timedOut = false;
  // still the same picture of the same project, and still wanted? (unregistered, another
  // project opened, or given up on after the timeout: a late result then creates no URL)
  const current = () => !timedOut && started === generation && assets.get(id) === asset;
  const run = async (): Promise<string | null> => {
    if (!current()) return null;
    const bitmap = asset.bitmap ? await asset.bitmap.catch(() => null) : null;
    if (!current()) return null;
    const out = photoThumbSize(bitmap?.width ?? asset.size.width, bitmap?.height ?? asset.size.height);
    const blob = await (thumbMakerOverride ?? makeThumbBlob)({ blob: asset.blob, bitmap }, out);
    if (!blob || !current()) return null;
    const url = URL.createObjectURL(blob);
    asset.thumbUrl = url;
    return url;
  };
  // A job that never settles (a hung decode or encode) must not hold up the queue for ever.
  const timed = () =>
    new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        timedOut = true;
        resolve(null);
      }, thumbTimeoutMs);
      run()
        .catch(() => null)
        .then((url) => {
          clearTimeout(timer);
          resolve(url);
        });
    });
  const job = thumbQueue.then(timed, timed);
  thumbQueue = job;
  return job;
}

function revokeThumb(a: PhotoAsset): void {
  a.thumbUrl = undefined;
  void a.thumb?.then((url) => url && URL.revokeObjectURL(url)).catch(() => {});
}

/**
 * Object URL of a small copy of a picture (longest side PHOTO_THUMB_SIDE), for showing it at
 * thumbnail size. Made once per registered picture, on first request; null when the picture is
 * not registered or the thumbnail could not be made. A failed (or timed-out) attempt is tried
 * again on a later request, up to THUMB_MAX_ATTEMPTS times; after that the null is kept. Revoked
 * when the picture is unregistered or the cache is cleared. Memory only: nothing is stored.
 */
export function getPhotoThumb(id: string): Promise<string | null> {
  const a = assets.get(id);
  if (!a) return Promise.resolve(null);
  if (!a.thumb) {
    const attempts = (a.thumbAttempts ?? 0) + 1;
    a.thumbAttempts = attempts;
    const attempt: Promise<string | null> = queueThumb(id, a).then((url) => {
      // forget the failure so a later request can try again (before any caller sees it)
      if (!url && a.thumb === attempt && assets.get(id) === a && attempts < THUMB_MAX_ATTEMPTS) a.thumb = undefined;
      return url;
    });
    a.thumb = attempt;
  }
  return a.thumb;
}

/** The thumbnail URL of a picture if it is already made (see `getPhotoThumb`), else null. */
export function peekPhotoThumb(id: string): string | null {
  return assets.get(id)?.thumbUrl ?? null;
}

// ------------------------------------------------------------------------------------------
// Tool cut-outs
// ------------------------------------------------------------------------------------------

export interface ToolCutout {
  /** PNG object URL: the photo clipped to the raw outline, transparent elsewhere */
  url: string;
  /** the same pixels as a canvas (texture source for the 3D preview) */
  canvas: HTMLCanvasElement;
  /** the photo-px rectangle the cut-out image covers */
  pxRect: PxBox;
}

const CUTOUT_MAX_SIDE = 1400;
const CUTOUT_CACHE_MAX = 48;

interface CutoutEntry {
  promise: Promise<ToolCutout | null>;
  /** mounted views currently showing this cut-out's URL */
  refs: number;
}

const cutoutCache = new Map<string, CutoutEntry>();
const ringIds = new WeakMap<object, number>();
let ringSeq = 1;

function ringId(ring: object): number {
  let id = ringIds.get(ring);
  if (!id) {
    id = ringSeq++;
    ringIds.set(ring, id);
  }
  return id;
}

function tracePx(ctx: CanvasRenderingContext2D, ring: Ring, ox: number, oy: number, sx: number, sy: number): void {
  ring.forEach((p, i) => {
    const x = (p.x - ox) * sx;
    const y = (p.y - oy) * sy;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.closePath();
}

async function buildCutout(tool: ToolItem): Promise<ToolCutout | null> {
  const started = generation;
  const bitmap = await getPhotoBitmap(toolImageSource(tool));
  // another project was opened while the picture was being decoded: this cut-out is nobody's
  if (!bitmap || tool.outline.length < 3 || started !== generation) return null;
  const localToPx = invertAffine(tool.pxToLocal);
  const outerPx = tool.outline.map((p) => applyAffine(localToPx, p));
  const holesPx = tool.holes.map((h) => h.map((p) => applyAffine(localToPx, p)));
  const bb = bbox(outerPx);
  const pad = 2;
  const x0 = Math.max(0, Math.floor(bb.minX - pad));
  const y0 = Math.max(0, Math.floor(bb.minY - pad));
  const x1 = Math.min(bitmap.width, Math.ceil(bb.maxX + pad));
  const y1 = Math.min(bitmap.height, Math.ceil(bb.maxY + pad));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 2 || h < 2) return null;
  const s = Math.min(1, CUTOUT_MAX_SIDE / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * s));
  canvas.height = Math.max(1, Math.round(h * s));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const sx = canvas.width / w;
  const sy = canvas.height / h;
  ctx.save();
  ctx.beginPath();
  tracePx(ctx, outerPx, x0, y0, sx, sy);
  for (const hole of holesPx) tracePx(ctx, hole, x0, y0, sx, sy);
  ctx.clip('evenodd');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, x0, y0, w, h, 0, 0, canvas.width, canvas.height);
  ctx.restore();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob || started !== generation) return null;
  return { url: URL.createObjectURL(blob), canvas, pxRect: { x: x0, y: y0, w, h } };
}

function cutoutKey(tool: ToolItem): string {
  return `${toolImageSource(tool)}|${ringId(tool.outline)}|${ringId(tool.holes)}|${tool.pxToLocal.join(',')}`;
}

function revoke(entry: CutoutEntry): void {
  void entry.promise.then((v) => v && URL.revokeObjectURL(v.url)).catch(() => {});
}

/** Drop the oldest cut-outs nobody is showing. Entries in use are never revoked. */
function evictCutouts(): void {
  if (cutoutCache.size <= CUTOUT_CACHE_MAX) return;
  for (const [key, entry] of cutoutCache) {
    if (cutoutCache.size <= CUTOUT_CACHE_MAX) break;
    if (entry.refs > 0) continue;
    cutoutCache.delete(key);
    revoke(entry);
  }
}

function cutoutEntry(tool: ToolItem): CutoutEntry {
  const key = cutoutKey(tool);
  let entry = cutoutCache.get(key);
  if (entry) {
    cutoutCache.delete(key); // refresh its place in the LRU order
    cutoutCache.set(key, entry);
    return entry;
  }
  entry = { promise: buildCutout(tool).catch(() => null), refs: 0 };
  cutoutCache.set(key, entry);
  evictCutouts();
  return entry;
}

/**
 * The photo clipped to the tool's raw outline. Cached per (photo, outline, holes, pxToLocal);
 * resolves with null for tools without a photo (demo tools).
 *
 * The result's `url` may be revoked once the cache moves on: views that put the URL on screen
 * must use `acquireToolCutout` and release it when they stop showing it. The `canvas` stays
 * valid for as long as the caller holds it.
 */
export function getToolCutout(tool: ToolItem): Promise<ToolCutout | null> {
  if (!hasToolImage(tool)) return Promise.resolve(null);
  return cutoutEntry(tool).promise;
}

/** Like `getToolCutout`, and keeps the URL alive until `release()` is called. */
export function acquireToolCutout(tool: ToolItem): { promise: Promise<ToolCutout | null>; release: () => void } {
  if (!hasToolImage(tool)) return { promise: Promise.resolve(null), release: () => {} };
  const entry = cutoutEntry(tool);
  entry.refs++;
  let released = false;
  return {
    promise: entry.promise,
    release: () => {
      if (released) return;
      released = true;
      entry.refs = Math.max(0, entry.refs - 1);
      evictCutouts();
    },
  };
}
