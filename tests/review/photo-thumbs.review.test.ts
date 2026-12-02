/**
 * Regression tests for the sidebar photo thumbnails (src/state/imageCache.ts).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearPhotos, getPhotoThumb, registerPhoto, setImageDecoder, setThumbMaker } from '@/state/imageCache';

const blob = () => new Blob(['photo'], { type: 'image/jpeg' });
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
/** resolves with 'pending' when `p` has not settled within `ms` */
const settledWithin = <T>(p: Promise<T>, ms = 50) =>
  Promise.race([p, new Promise<'pending'>((r) => setTimeout(() => r('pending'), ms))]);

describe('review: photo thumbnails', () => {
  beforeEach(() => {
    clearPhotos();
    setImageDecoder(async () => ({ width: 4000, height: 3000 }));
  });

  afterEach(() => {
    clearPhotos();
    setImageDecoder(null);
    setThumbMaker(null);
  });

  it('a transient failure is not cached as "no thumbnail" for the rest of the session', async () => {
    let fail = true;
    setThumbMaker(async () => {
      if (fail) throw new Error('out of memory');
      return new Blob(['thumb']);
    });
    await registerPhoto('p1', blob());
    expect(await getPhotoThumb('p1')).toBeNull();
    fail = false; // the browser has recovered
    // a later request (a remount of the row) should be able to try again
    expect(await getPhotoThumb('p1')).toBeTruthy();
  });

  it('a thumbnail job that never settles does not block thumbnails of the next project', async () => {
    let first = true;
    setThumbMaker(() => {
      if (first) {
        first = false;
        return new Promise<Blob>(() => {}); // hung decode / convertToBlob
      }
      return Promise.resolve(new Blob(['thumb']));
    });
    await registerPhoto('stuck', blob());
    void getPhotoThumb('stuck');
    await tick();
    // the user opens another project
    clearPhotos();
    await registerPhoto('p1', blob());
    expect(await settledWithin(getPhotoThumb('p1'))).not.toBe('pending');
  });
});
