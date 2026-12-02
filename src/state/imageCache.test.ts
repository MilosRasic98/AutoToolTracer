/**
 * Photo thumbnails in the image cache: the size arithmetic, and that a thumbnail is made once,
 * one at a time, revoked with its photo, and never lands in a project opened meanwhile. Node-only:
 * the decoder and the thumbnail maker are replaced by test hooks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearPhotos,
  getPhotoThumb,
  peekPhotoThumb,
  PHOTO_THUMB_SIDE,
  photoThumbSize,
  registerPhoto,
  setImageDecoder,
  setThumbMaker,
  THUMB_MAX_ATTEMPTS,
  unregisterPhoto,
} from './imageCache';

describe('photoThumbSize', () => {
  it('fits a landscape photo into the long side', () => {
    expect(photoThumbSize(4032, 3024)).toEqual({ width: PHOTO_THUMB_SIDE, height: 96 });
  });

  it('fits a portrait photo into the long side', () => {
    expect(photoThumbSize(3024, 4032)).toEqual({ width: 96, height: PHOTO_THUMB_SIDE });
  });

  it('keeps an image that is already small, and never upscales', () => {
    expect(photoThumbSize(100, 60)).toEqual({ width: 100, height: 60 });
    expect(photoThumbSize(1, 1)).toEqual({ width: 1, height: 1 });
    expect(photoThumbSize(128, 128)).toEqual({ width: 128, height: 128 });
  });

  it('never yields a zero side', () => {
    expect(photoThumbSize(100_000, 10)).toEqual({ width: 128, height: 1 });
    expect(photoThumbSize(10, 100_000)).toEqual({ width: 1, height: 128 });
    expect(photoThumbSize(0, 0)).toEqual({ width: 1, height: 1 });
    expect(photoThumbSize(Number.NaN, 50)).toEqual({ width: 1, height: 50 });
    expect(photoThumbSize(400, 300, 0)).toEqual({ width: 1, height: 1 });
  });
});

describe('photo thumbnails', () => {
  const made: { width: number; height: number }[] = [];
  let created: string[];
  let revoked: string[];

  beforeEach(() => {
    clearPhotos();
    made.length = 0;
    setImageDecoder(async () => ({ width: 4000, height: 3000 }));
    setThumbMaker(async (_src, out) => {
      made.push(out);
      return new Blob(['thumb'], { type: 'image/jpeg' });
    });
    created = [];
    revoked = [];
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      const url = create(b);
      created.push(url);
      return url;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      revoked.push(url);
      revoke(url);
    });
  });

  afterEach(() => {
    clearPhotos();
    setImageDecoder(null);
    setThumbMaker(null);
    vi.restoreAllMocks();
  });

  const blob = () => new Blob(['photo'], { type: 'image/jpeg' });
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('is made once per photo, small, and is not the photo URL', async () => {
    const reg = await registerPhoto('p1', blob());
    expect(peekPhotoThumb('p1')).toBeNull();
    const [a, b] = await Promise.all([getPhotoThumb('p1'), getPhotoThumb('p1')]);
    expect(a).toBeTruthy();
    expect(b).toBe(a);
    expect(await getPhotoThumb('p1')).toBe(a);
    expect(peekPhotoThumb('p1')).toBe(a);
    expect(a).not.toBe(reg.url);
    expect(made).toEqual([{ width: 128, height: 96 }]);
  });

  it('is null for a photo that is not registered, and when making it fails', async () => {
    expect(await getPhotoThumb('nope')).toBeNull();
    setThumbMaker(async () => {
      throw new Error('no canvas');
    });
    await registerPhoto('p1', blob());
    expect(await getPhotoThumb('p1')).toBeNull();
    expect(peekPhotoThumb('p1')).toBeNull();
  });

  it('makes thumbnails one at a time', async () => {
    let running = 0;
    let most = 0;
    setThumbMaker(async () => {
      running++;
      most = Math.max(most, running);
      await flush();
      running--;
      return new Blob(['thumb']);
    });
    for (let i = 0; i < 5; i++) await registerPhoto(`p${i}`, blob());
    const urls = await Promise.all([0, 1, 2, 3, 4].map((i) => getPhotoThumb(`p${i}`)));
    expect(urls.every(Boolean)).toBe(true);
    expect(new Set(urls).size).toBe(5);
    expect(most).toBe(1);
  });

  it('is revoked when its photo is unregistered', async () => {
    await registerPhoto('p1', blob());
    const thumb = await getPhotoThumb('p1');
    unregisterPhoto('p1');
    await flush();
    expect(revoked).toContain(thumb);
    expect(peekPhotoThumb('p1')).toBeNull();
    expect(await getPhotoThumb('p1')).toBeNull();
  });

  it('is revoked when the cache is cleared', async () => {
    await registerPhoto('p1', blob());
    await registerPhoto('p2', blob());
    const t1 = await getPhotoThumb('p1');
    const t2 = await getPhotoThumb('p2');
    clearPhotos();
    await flush();
    expect(revoked).toEqual(expect.arrayContaining([t1, t2]));
  });

  it('started for a previous project does not land in the next one', async () => {
    let finish: () => void = () => {};
    setThumbMaker(
      () =>
        new Promise<Blob>((resolve) => {
          finish = () => resolve(new Blob(['old']));
        }),
    );
    await registerPhoto('p1', blob());
    const pending = getPhotoThumb('p1');
    await flush();
    // another project is opened, with a photo of the same id
    clearPhotos();
    await registerPhoto('p1', blob());
    const before = created.length;
    finish();
    expect(await pending).toBeNull();
    expect(created.length).toBe(before); // no URL was made for the stale thumbnail
    expect(peekPhotoThumb('p1')).toBeNull();
    // the new project's photo gets its own thumbnail
    setThumbMaker(async () => new Blob(['new']));
    const fresh = await getPhotoThumb('p1');
    expect(fresh).toBeTruthy();
    expect(peekPhotoThumb('p1')).toBe(fresh);
  });

  it('is tried again after a transient failure, a bounded number of times', async () => {
    let calls = 0;
    let fail = true;
    setThumbMaker(async () => {
      calls++;
      if (fail) throw new Error('transient');
      return new Blob(['t']);
    });
    await registerPhoto('p1', blob());
    expect(await getPhotoThumb('p1')).toBeNull();
    fail = false;
    const url = await getPhotoThumb('p1');
    expect(url).toBeTruthy();
    expect(calls).toBe(2);
    expect(await getPhotoThumb('p1')).toBe(url); // cached once made
    expect(calls).toBe(2);
  });

  it('stops trying a photo that keeps failing', async () => {
    let calls = 0;
    setThumbMaker(async () => {
      calls++;
      return null;
    });
    await registerPhoto('p1', blob());
    for (let i = 0; i < 10; i++) expect(await getPhotoThumb('p1')).toBeNull();
    expect(calls).toBe(THUMB_MAX_ATTEMPTS);
  });

  it('a stuck job times out and frees the queue; finishing late makes no URL', async () => {
    let finishStuck: () => void = () => {};
    let first = true;
    setThumbMaker(() => {
      if (first) {
        first = false;
        return new Promise<Blob>((resolve) => {
          finishStuck = () => resolve(new Blob(['late']));
        });
      }
      return Promise.resolve(new Blob(['ok']));
    }, 30);
    await registerPhoto('stuck', blob());
    await registerPhoto('next', blob());
    const stuck = getPhotoThumb('stuck');
    const next = await getPhotoThumb('next'); // queued behind the stuck one
    expect(next).toBeTruthy();
    expect(await stuck).toBeNull();
    const before = created.length;
    finishStuck();
    await flush();
    expect(created.length).toBe(before); // the late result created no URL
    // its retry works, and every thumbnail URL is revoked exactly once
    const retried = await getPhotoThumb('stuck');
    expect(retried).toBeTruthy();
    clearPhotos();
    await flush();
    for (const url of [next, retried]) expect(revoked.filter((u) => u === url)).toHaveLength(1);
  });

  it('a job that never settles does not block the next project', async () => {
    let first = true;
    setThumbMaker(() => {
      if (first) {
        first = false;
        return new Promise<Blob>(() => {});
      }
      return Promise.resolve(new Blob(['ok']));
    }); // default (long) timeout: only the fresh queue can let the next project through
    await registerPhoto('stuck', blob());
    void getPhotoThumb('stuck');
    await flush();
    clearPhotos();
    await registerPhoto('p1', blob());
    expect(await getPhotoThumb('p1')).toBeTruthy();
  });

  it('queued for a previous project is skipped without being made', async () => {
    let finish: () => void = () => {};
    let calls = 0;
    setThumbMaker(() => {
      calls++;
      return new Promise<Blob>((resolve) => {
        finish = () => resolve(new Blob(['x']));
      });
    });
    await registerPhoto('a', blob());
    await registerPhoto('b', blob());
    const ta = getPhotoThumb('a');
    const tb = getPhotoThumb('b'); // waits behind 'a'
    await flush();
    clearPhotos();
    finish();
    expect(await ta).toBeNull();
    expect(await tb).toBeNull();
    expect(calls).toBe(1);
  });
});
