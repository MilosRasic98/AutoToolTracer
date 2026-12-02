import { describe, expect, it } from 'vitest';
import { loadManifold, polyToManifold } from '@/core/wasm/loadManifold';
import type { Poly } from '@/core/types';

describe('manifold-3d (WASM) in Node', () => {
  it('initialises and exposes the API', async () => {
    const wasm = await loadManifold();
    expect(typeof wasm.Manifold.cube).toBe('function');
    expect(typeof wasm.CrossSection.square).toBe('function');
    // cached singleton
    expect(await loadManifold()).toBe(wasm);
  });

  it('cube minus cylinder: volume + valid manifold', async () => {
    const { Manifold } = await loadManifold();
    const cube = Manifold.cube([20, 20, 10], true);
    const cyl = Manifold.cylinder(20, 5, 5, 256, true);
    const result = cube.subtract(cyl);
    try {
      expect(result.status()).toBe('NoError');
      expect(result.isEmpty()).toBe(false);
      expect(result.genus()).toBe(1); // a through hole
      const expected = 20 * 20 * 10 - Math.PI * 5 * 5 * 10;
      expect(result.volume()).toBeGreaterThan(expected * 0.999);
      expect(result.volume()).toBeLessThan(expected * 1.002);

      const mesh = result.getMesh();
      expect(mesh.numProp).toBe(3);
      expect(mesh.triVerts.length % 3).toBe(0);
      expect(mesh.triVerts.length).toBeGreaterThan(0);
      // Closed 2-manifold check on the output triangles: every directed edge has its opposite.
      const edges = new Map<string, number>();
      for (let t = 0; t < mesh.triVerts.length; t += 3) {
        for (let k = 0; k < 3; k++) {
          const a = mesh.triVerts[t + k]!;
          const b = mesh.triVerts[t + ((k + 1) % 3)]!;
          edges.set(`${a}_${b}`, (edges.get(`${a}_${b}`) ?? 0) + 1);
        }
      }
      for (const [key, count] of edges) {
        const [a, b] = key.split('_');
        expect(count).toBe(1);
        expect(edges.get(`${b}_${a}`)).toBe(1);
      }
    } finally {
      cube.delete();
      cyl.delete();
      result.delete();
    }
  });

  it('CrossSection: extrude a polygon with a hole', async () => {
    const { CrossSection } = await loadManifold();
    // 30 x 20 rectangle (CCW) with a 10 x 10 square hole (CW) -> our Ring convention.
    const poly: Poly = {
      outer: [
        { x: 0, y: 0 },
        { x: 30, y: 0 },
        { x: 30, y: 20 },
        { x: 0, y: 20 },
      ],
      holes: [
        [
          { x: 10, y: 5 },
          { x: 10, y: 15 },
          { x: 20, y: 15 },
          { x: 20, y: 5 },
        ],
      ],
    };
    const cs = new CrossSection(polyToManifold(poly), 'Positive');
    const solid = cs.extrude(7);
    const grown = cs.offset(1, 'Round', 2, 64);
    try {
      expect(cs.area()).toBeCloseTo(30 * 20 - 10 * 10, 6);
      expect(cs.numContour()).toBe(2);
      expect(solid.status()).toBe('NoError');
      expect(solid.genus()).toBe(1);
      expect(solid.volume()).toBeCloseTo((30 * 20 - 10 * 10) * 7, 3);
      const bb = solid.boundingBox();
      expect(bb.min[2]).toBeCloseTo(0, 6);
      expect(bb.max[2]).toBeCloseTo(7, 6);
      // Round offset by +1: outer grows (rounded corners), hole shrinks to 8 x 8.
      const expectedGrown = 30 * 20 + 2 * (30 + 20) * 1 + Math.PI * 1 * 1 - 8 * 8;
      expect(grown.area()).toBeGreaterThan(expectedGrown - 0.05);
      expect(grown.area()).toBeLessThan(expectedGrown + 0.05);
      // toPolygons: outer CCW (positive area), hole CW (negative area)
      const polys = cs.toPolygons();
      const areas = polys.map((ring) => {
        let a = 0;
        for (let i = 0; i < ring.length; i++) {
          const p = ring[i]!;
          const q = ring[(i + 1) % ring.length]!;
          a += p[0] * q[1] - q[0] * p[1];
        }
        return a / 2;
      });
      expect(areas.filter((a) => a > 0)).toHaveLength(1);
      expect(areas.filter((a) => a < 0)).toHaveLength(1);
    } finally {
      cs.delete();
      solid.delete();
      grown.delete();
    }
  });
});
