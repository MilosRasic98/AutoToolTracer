/**
 * Making the pictures of a vault entry from a tool's photo cut-out (browser only: canvas).
 */
import type { ToolItem } from '@/core/types';
import { getToolCutout } from './imageCache';
import { cutoutImageToLocal, type VaultImageInfo } from './vault';

/** Longest side of the stored cut-out picture, px (about 0.15 mm per pixel for a 180 mm tool). */
export const VAULT_IMAGE_MAX_SIDE = 1200;
/** Longest side of the thumbnail shown on the vault card, px. */
export const VAULT_THUMB_SIDE = 200;

export interface VaultPicture {
  blob: Blob;
  info: VaultImageInfo;
  /** data URL */
  thumb: string;
}

function scaled(src: HTMLCanvasElement, maxSide: number): HTMLCanvasElement {
  const s = Math.min(1, maxSide / Math.max(src.width, src.height));
  if (s >= 1) return src;
  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(src.width * s));
  out.height = Math.max(1, Math.round(src.height * s));
  const ctx = out.getContext('2d');
  if (!ctx) return src;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, out.width, out.height);
  return out;
}

function encode(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/**
 * The stored picture of a tool: its cut-out (the photo clipped to the outline, transparent
 * elsewhere), reduced to VAULT_IMAGE_MAX_SIDE, with the affine that maps its pixels to tool-local
 * mm and a small thumbnail. Null for tools without pixels (demo tools).
 * WebP keeps the transparency at a fraction of the size of PNG; browsers that cannot encode it
 * fall back to PNG on their own.
 */
export async function makeVaultPicture(tool: ToolItem): Promise<VaultPicture | null> {
  const cutout = await getToolCutout(tool);
  if (!cutout) return null;
  const canvas = scaled(cutout.canvas, VAULT_IMAGE_MAX_SIDE);
  const blob = (await encode(canvas, 'image/webp', 0.92)) ?? (await encode(canvas, 'image/png', 1));
  if (!blob) return null;
  const size = { width: canvas.width, height: canvas.height };
  const small = scaled(canvas, VAULT_THUMB_SIDE);
  let thumb = '';
  try {
    thumb = small.toDataURL('image/webp', 0.85);
    if (!thumb.startsWith('data:image/')) thumb = '';
  } catch {
    thumb = '';
  }
  return { blob, info: { size, pxToLocal: cutoutImageToLocal(tool.pxToLocal, cutout.pxRect, size) }, thumb };
}
