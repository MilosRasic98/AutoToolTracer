/** Diagnostics worker: load manifold-3d in a module Web Worker and run a trivial boolean. */
import { expose } from 'comlink';
import { loadManifold } from '@/core/wasm/loadManifold';
import { assertClose, runDiag, type DiagWorkerApi } from './diagApi';

const api: DiagWorkerApi = {
  run: () =>
    runDiag(loadManifold, ({ Manifold, CrossSection }) => {
      const cube = Manifold.cube([20, 20, 10], true);
      const cyl = Manifold.cylinder(20, 5, 5, 128, true);
      const result = cube.subtract(cyl);
      const cs = new CrossSection(
        [
          [
            [0, 0],
            [30, 0],
            [30, 20],
            [0, 20],
          ],
          [
            [10, 5],
            [10, 15],
            [20, 15],
            [20, 5],
          ],
        ],
        'Positive',
      );
      const prism = cs.extrude(7);
      try {
        const volume = result.volume();
        assertClose(volume, 4000 - Math.PI * 250, 2, 'cube - cylinder volume');
        if (result.status() !== 'NoError') throw new Error(`status ${result.status()}`);
        assertClose(prism.volume(), 3500, 1e-3, 'extruded polygon-with-hole volume');
        const mesh = result.getMesh();
        return `cube-cylinder volume ${volume.toFixed(1)} mm3, ${mesh.triVerts.length / 3} tris, genus ${result.genus()}; holed prism ${prism.volume().toFixed(0)} mm3`;
      } finally {
        cube.delete();
        cyl.delete();
        result.delete();
        cs.delete();
        prism.delete();
      }
    }),
};

expose(api);
