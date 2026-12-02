/**
 * The worker-side service and the main-thread client logic, exercised under Node without a
 * Worker: the client is wired straight to the service (comlink only adds the message hop).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_SEG_PARAMS } from '@/core/defaults';
import type { PhotoAnalysis, RgbaImage, SegmentationParams } from '@/core/types';
import { analyzePhoto } from '@/vision';
import { createVisionClientFor } from '@/vision/client';
import { createVisionService, type VisionWorkerApi } from '@/vision/service';
import { renderScene, type Scene } from './synth';

const PARAMS: SegmentationParams = { ...DEFAULT_SEG_PARAMS };

let scene: Scene;
let reference: PhotoAnalysis;

function copyOf(img: RgbaImage): RgbaImage {
  return { data: new Uint8ClampedArray(img.data), width: img.width, height: img.height };
}

function strip(a: PhotoAnalysis): PhotoAnalysis {
  return { ...a, elapsedMs: 0 };
}

beforeAll(async () => {
  scene = renderScene({
    seed: 5,
    width: 600,
    height: 800,
    pxPerMm: 5,
    cameraDistanceMm: 400,
    background: 'bench',
    tools: [{ kind: 'block', material: 'red', x: 0, y: 30, rotationDeg: 8, blockW: 70, blockH: 28 }],
    coin: { x: 25, y: -45, diameterMm: 26, thicknessMm: 1.9, metal: 'brass' },
    noiseSigma: 2,
  });
  reference = await analyzePhoto(copyOf(scene.image), PARAMS);
});

describe('vision service (worker side)', () => {
  it('keeps images per photo id and serves analyses identical to analyzePhoto', async () => {
    const service = createVisionService();
    await service.warmUp();
    expect(await service.hasImage('p1')).toBe(false);
    expect(await service.setImage('p1', copyOf(scene.image))).toEqual({ width: 600, height: 800 });
    expect(await service.hasImage('p1')).toBe(true);
    const reply = await service.analyze('p1', PARAMS, [], 1);
    expect(reply.superseded).toBe(false);
    if (reply.superseded) return;
    expect(strip(reply.analysis)).toEqual(strip(reference));
    expect(reply.analysis.coin).not.toBeNull();
    expect(reply.analysis.blobs.filter((b) => b.kind === 'tool').length).toBe(1);

    // slider change on the cached session: same coin, much faster than the first call
    const t0 = performance.now();
    const second = await service.analyze('p1', { ...PARAMS, sensitivity: 0.6 }, [], 2);
    const ms = performance.now() - t0;
    expect(second.superseded).toBe(false);
    if (!second.superseded) expect(second.analysis.coin).toEqual(reply.analysis.coin);
    expect(ms).toBeLessThan(Math.max(250, reference.elapsedMs));

    const gt = scene.coinEllipse!;
    const coin = await service.refineCoinAt('p1', { cx: gt.cx + 10, cy: gt.cy - 8, r: gt.rx * 0.7 }, 1);
    expect(coin.superseded).toBe(false);
    if (!coin.superseded) {
      expect(coin.coin).not.toBeNull();
      expect(Math.hypot(coin.coin!.ellipse.cx - gt.cx, coin.coin!.ellipse.cy - gt.cy)).toBeLessThan(1.5);
    }

    // the override travels through
    const override = { cx: 100, cy: 100, rx: 20, ry: 20, angleRad: 0 };
    const withOverride = await service.analyze('p1', PARAMS, [], 3, { coinOverride: override });
    if (!withOverride.superseded) expect(withOverride.analysis.coin).toEqual({ ellipse: override, score: 1 });

    await service.releaseImage('p1');
    expect(await service.hasImage('p1')).toBe(false);
    await expect(service.analyze('p1', PARAMS, [], 4)).rejects.toThrow(/no image/);
    await service.releaseImage('never-set'); // harmless
  });

  it('skips requests that were superseded while they waited in the queue', async () => {
    const service = createVisionService();
    await service.setImage('p', copyOf(scene.image));
    // three slider positions arrive before the worker gets to the first
    const a = service.analyze('p', { ...PARAMS, sensitivity: 0.3 }, [], 1);
    const b = service.analyze('p', { ...PARAMS, sensitivity: 0.4 }, [], 2);
    const c = service.analyze('p', { ...PARAMS, sensitivity: 0.5 }, [], 3);
    const [ra, rb, rc] = await Promise.all([a, b, c]);
    expect(ra).toEqual({ superseded: true });
    expect(rb).toEqual({ superseded: true });
    expect(rc.superseded).toBe(false);
    if (!rc.superseded) expect(strip(rc.analysis)).toEqual(strip(reference));
    // coin refinements have their own queue: they do not cancel analyses and vice versa
    const gt = scene.coinEllipse!;
    const r1 = service.refineCoinAt('p', { cx: gt.cx, cy: gt.cy, r: gt.rx }, 1);
    const an = service.analyze('p', PARAMS, [], 4);
    const r2 = service.refineCoinAt('p', { cx: gt.cx + 3, cy: gt.cy, r: gt.rx }, 2);
    expect(await r1).toEqual({ superseded: true });
    expect((await an).superseded).toBe(false);
    expect((await r2).superseded).toBe(false);
    // other photos are independent
    await service.setImage('q', copyOf(scene.image));
    const pq = await Promise.all([service.analyze('p', PARAMS, [], 5), service.analyze('q', PARAMS, [], 1)]);
    expect(pq.every((r) => !r.superseded)).toBe(true);
  });

  it('drops calls whose photo was released or replaced while they waited', async () => {
    const service = createVisionService();
    await service.setImage('p', copyOf(scene.image));
    // released while waiting: superseded, not an error
    const pending = service.analyze('p', PARAMS, [], 1);
    const pendingCoin = service.refineCoinAt('p', { cx: 100, cy: 100, r: 30 }, 1);
    const released = service.releaseImage('p');
    expect(await pending).toEqual({ superseded: true });
    expect(await pendingCoin).toEqual({ superseded: true });
    await released;
    // replaced while waiting: the stale call must not run on the new image
    await service.setImage('p', copyOf(scene.image));
    const stale = service.analyze('p', PARAMS, [], 2);
    const other: RgbaImage = { data: new Uint8ClampedArray(120 * 90 * 4).fill(200), width: 120, height: 90 };
    const replaced = service.setImage('p', other);
    expect(await stale).toEqual({ superseded: true });
    expect(await replaced).toEqual({ width: 120, height: 90 });
    const fresh = await service.analyze('p', PARAMS, [], 3);
    expect(fresh.superseded).toBe(false);
    if (!fresh.superseded) expect(fresh.analysis.size).toEqual({ width: 120, height: 90 });
    // a call for a photo that was never set is still an error
    await expect(service.analyze('nope', PARAMS, [], 1)).rejects.toThrow(/no image/);
  });

  it('reports bad input as errors', async () => {
    const service = createVisionService();
    await expect(service.setImage('bad', { data: new Uint8ClampedArray(3), width: 10, height: 10 })).rejects.toThrow(/invalid image/);
    await expect(service.refineCoinAt('nope', { cx: 1, cy: 1, r: 1 }, 1)).rejects.toThrow(/no image/);
  });
});

describe('vision client (main-thread side)', () => {
  function connect(api: VisionWorkerApi = createVisionService()) {
    let disposed = 0;
    let moved = 0;
    const client = createVisionClientFor(
      api,
      null,
      () => {
        disposed++;
      },
      (img) => {
        moved++;
        return img;
      },
    );
    return { client, counts: () => ({ disposed, moved }) };
  }

  it('wraps the service: setImage once, then analyze / refineCoinAt / releaseImage', async () => {
    const { client, counts } = connect();
    await client.warmUp();
    expect(await client.setImage('p', copyOf(scene.image))).toEqual({ width: 600, height: 800 });
    expect(counts().moved).toBe(1);
    const a = await client.analyze('p', PARAMS);
    expect(a).not.toBeNull();
    expect(strip(a!)).toEqual(strip(reference));
    const gt = scene.coinEllipse!;
    const coin = await client.refineCoinAt('p', { cx: gt.cx, cy: gt.cy, r: gt.rx });
    expect(coin).toBeTruthy();
    expect(await client.refineCoinAt('p', { cx: 60, cy: 60, r: 30 })).toBeNull(); // bare table: null, not undefined
    await client.releaseImage('p');
    await expect(client.analyze('p', PARAMS)).rejects.toThrow(/no image/);
    client.dispose();
    expect(counts().disposed).toBe(1);
  });

  it('releaseImage or a new setImage while a call is pending resolves that call empty', async () => {
    const { client } = connect();
    await client.setImage('p', copyOf(scene.image));
    const pending = client.analyze('p', PARAMS);
    const pendingCoin = client.refineCoinAt('p', { cx: 100, cy: 100, r: 30 });
    const released = client.releaseImage('p');
    expect(await pending).toBeNull();
    expect(await pendingCoin).toBeUndefined();
    await released;
    await client.setImage('p', copyOf(scene.image));
    const stale = client.analyze('p', PARAMS);
    const replaced = client.setImage('p', copyOf(scene.image));
    expect(await stale).toBeNull();
    await replaced;
    expect(await client.analyze('p', PARAMS)).not.toBeNull();
  });

  it('later requests supersede earlier ones for the same photo: the stale ones resolve empty', async () => {
    const { client } = connect();
    await client.setImage('p', copyOf(scene.image));
    await client.setImage('q', copyOf(scene.image));
    const first = client.analyze('p', { ...PARAMS, sensitivity: 0.2 });
    const second = client.analyze('p', { ...PARAMS, sensitivity: 0.45 });
    const other = client.analyze('q', PARAMS);
    const third = client.analyze('p', PARAMS, []);
    expect(await first).toBeNull();
    expect(await second).toBeNull();
    expect(await other).not.toBeNull();
    const last = await third;
    expect(strip(last!)).toEqual(strip(reference));
    const gt = scene.coinEllipse!;
    const c1 = client.refineCoinAt('p', { cx: gt.cx, cy: gt.cy, r: gt.rx });
    const c2 = client.refineCoinAt('p', { cx: gt.cx + 2, cy: gt.cy, r: gt.rx });
    expect(await c1).toBeUndefined();
    expect(await c2).toBeTruthy();
  });

  it('drops a result that arrives after a newer request was issued, even if the worker computed it', async () => {
    // a worker that is already busy with request 1 when request 2 is issued cannot skip it
    const real = createVisionService();
    await real.setImage('p', copyOf(scene.image));
    const slow: VisionWorkerApi = {
      ...real,
      analyze: async (photoId, params, strokes, _seq, opts) => {
        // ignores superseding on purpose: always computes
        const reply = await real.analyze(photoId, params, strokes, Number.MAX_SAFE_INTEGER, opts);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return reply;
      },
    };
    const { client } = connect(slow);
    const first = client.analyze('p', PARAMS);
    const second = client.analyze('p', PARAMS);
    expect(await first).toBeNull();
    expect(await second).not.toBeNull();
    // replacing the image also invalidates what is in flight for the old one
    const pending = client.analyze('p', PARAMS);
    const replaced = client.setImage('p', copyOf(scene.image));
    expect(await pending).toBeNull();
    await replaced;
  });

  it('fails every call when the worker dies', async () => {
    let die: (err: Error) => void = () => {};
    const failed = new Promise<never>((_, reject) => {
      die = reject;
    });
    failed.catch(() => {});
    const never: VisionWorkerApi = {
      warmUp: () => new Promise(() => {}),
      setImage: () => new Promise(() => {}),
      hasImage: () => new Promise(() => {}),
      analyze: () => new Promise(() => {}),
      refineCoinAt: () => new Promise(() => {}),
      releaseImage: () => new Promise(() => {}),
    };
    const client = createVisionClientFor(never, failed, () => {});
    const pending = client.analyze('p', PARAMS);
    die(new Error('worker failed to load'));
    await expect(pending).rejects.toThrow(/worker failed to load/);
    await expect(client.warmUp()).rejects.toThrow(/worker failed to load/);
  });
});
