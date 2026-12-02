import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ToolItem } from '@/core/types';
import { acquireToolCutout, getPhotoThumb, peekPhotoThumb, type ToolCutout } from '@/state/imageCache';

/** Content-box size of an element, tracked with a ResizeObserver. */
export function useElementSize<T extends HTMLElement>(ref: RefObject<T | null>): { w: number; h: number } {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      setSize((s) => (s.w === w && s.h === h ? s : { w, h }));
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

/** The photo cut-out of a tool (null while loading or for tools without a photo). */
export function useToolCutout(tool: ToolItem): ToolCutout | null {
  const [cutout, setCutout] = useState<ToolCutout | null>(null);
  const { photoId, imageId, outline, holes, pxToLocal } = tool;
  useEffect(() => {
    let alive = true;
    // Hold a reference for as long as this view shows the cut-out's URL: the cache must not
    // revoke it under a mounted <image>.
    const handle = acquireToolCutout(tool);
    void handle.promise.then((c) => {
      if (alive) setCutout(c);
    });
    return () => {
      alive = false;
      handle.release();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photoId, imageId, outline, holes, pxToLocal]);
  return cutout;
}

/**
 * Object URL of the small thumbnail of a photo (null while it is being made, when making it
 * failed, or when the photo is not decoded in this session). Never the full-size photo: see
 * `getPhotoThumb`.
 */
export function usePhotoThumb(photoId: string, photoUrl: string | null | undefined): string | null {
  // a photo registered again (the same project reopened) has a new URL and a new thumbnail
  const key = photoUrl ? `${photoId}|${photoUrl}` : '';
  const [got, setGot] = useState<{ key: string; thumb: string | null }>({ key: '', thumb: null });
  useEffect(() => {
    if (!key) return;
    let alive = true;
    void getPhotoThumb(photoId).then((thumb) => {
      if (alive) setGot({ key, thumb });
    });
    return () => {
      alive = false;
    };
  }, [key, photoId]);
  if (!key) return null;
  return got.key === key ? got.thumb : peekPhotoThumb(photoId);
}

/** Always-current ref to a value (for event handlers registered once). */
export function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

/** Call `onOutside` on a pointer press outside the element or on Escape. */
export function useDismiss<T extends HTMLElement>(ref: RefObject<T | null>, open: boolean, onOutside: () => void): void {
  const cb = useLatest(onOutside);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) cb.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cb.current();
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, ref, cb]);
}
