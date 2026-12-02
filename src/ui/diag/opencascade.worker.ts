/** Diagnostics worker: load OpenCascade (replicad) in a module Web Worker and export a STEP. */
import { expose } from 'comlink';
import { loadReplicad } from '@/core/wasm/loadOpenCascade';
import { assertClose, runDiag, type DiagWorkerApi } from './diagApi';

const api: DiagWorkerApi = {
  run: () =>
    runDiag(loadReplicad, async (r) => {
      const box = r.makeBox([0, 0, 0], [60, 40, 20]);
      const pts: [number, number][] = [];
      const n = 64;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * 2 * Math.PI;
        const rad = 10 + 3 * Math.cos(3 * a);
        pts.push([30 + rad * Math.cos(a), 20 + rad * Math.sin(a)]);
      }
      pts.push(pts[0]!);
      const profile = r.drawPointsInterpolation(pts, { tolerance: 0.005 }, { closeShape: true });
      const sketch = profile.sketchOnPlane('XY', 8) as import('replicad').Sketch;
      const cutter = sketch.extrude(13);
      const result = box.cut(cutter);
      const volume = r.measureVolume(result);
      const expected = 48000 - (Math.PI * 100 + Math.PI * 4.5) * 12;
      assertClose(volume, expected, 40, 'box with spline pocket volume');
      const step = await result.blobSTEP().text();
      if (!step.startsWith('ISO-10303-21')) throw new Error('STEP output does not start with ISO-10303-21');
      return `spline pocket volume ${volume.toFixed(1)} mm3, STEP ${(step.length / 1024).toFixed(0)} kB starts with "${step.slice(0, 12)}"`;
    }),
};

expose(api);
