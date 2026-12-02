import { describe, expect, it } from 'vitest';
import { loadOpenCascade, loadReplicad } from '@/core/wasm/loadOpenCascade';

describe('replicad + replicad-opencascadejs (WASM) in Node', () => {
  it('initialises the kernel', async () => {
    const oc = await loadOpenCascade();
    // This OpenCascade.js build has real overloaded constructors (no `gp_Pnt_3` style suffixes).
    const p = new oc.gp_Pnt(1, 2, 3);
    expect(p.X() + p.Y() + p.Z()).toBe(6);
    p.delete();
    const r = await loadReplicad();
    expect(r.getOC()).toBe(oc);
    expect(await loadReplicad()).toBe(r);
  });

  it('box with a spline-profile pocket -> STEP', async () => {
    const r = await loadReplicad();

    // 60 x 40 x 20 block, origin at its lower-left-bottom corner (like a bin piece).
    const box = r.makeBox([0, 0, 0], [60, 40, 20]);
    expect(r.measureVolume(box)).toBeCloseTo(60 * 40 * 20, 6);

    // A smooth closed outline sampled densely (three-lobed blob), like a detected tool outline.
    const N = 96;
    const pts: [number, number][] = [];
    for (let i = 0; i < N; i++) {
      const a = (i / N) * 2 * Math.PI;
      const rad = 10 + 3 * Math.cos(3 * a);
      pts.push([30 + rad * Math.cos(a), 20 + rad * Math.sin(a)]);
    }
    // Repeat the first point so the fitted B-spline closes on itself (otherwise replicad closes
    // the loop with a straight segment).
    pts.push(pts[0]!);
    const profile = r.drawPointsInterpolation(pts, { tolerance: 0.005 }, { closeShape: true });

    // Pocket: 12 mm deep from the top face (z = 8 .. 20), cutter overshoots the top by 1 mm.
    const depth = 12;
    const sketch = profile.sketchOnPlane('XY', 20 - depth) as import('replicad').Sketch;
    const cutter = sketch.extrude(depth + 1);
    const result = box.cut(cutter);

    const profileArea = Math.PI * 100 + (Math.PI * 9) / 2; // 0.5 * integral of (10 + 3cos3a)^2
    const expected = 60 * 40 * 20 - profileArea * depth;
    const volume = r.measureVolume(result);
    // The profile is a B-spline APPROXIMATION of the sample points (deviation ~0.02 mm), so allow
    // 1 % of the pocket volume.
    const tol = profileArea * depth * 0.01;
    expect(volume).toBeGreaterThan(expected - tol);
    expect(volume).toBeLessThan(expected + tol);

    // Single-shape export
    const step = await result.blobSTEP().text();
    expect(step.startsWith('ISO-10303-21')).toBe(true);
    expect(step).toContain('B_SPLINE_CURVE_WITH_KNOTS');
    expect(step).toContain('MANIFOLD_SOLID_BREP');
    expect(step.trimEnd().endsWith('END-ISO-10303-21;')).toBe(true);

    // Named assembly export in millimetres
    const blob = r.exportSTEP([{ shape: result, name: 'piece-1' }], { unit: 'MM' });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const head = new TextDecoder().decode(bytes.subarray(0, 12));
    expect(head).toBe('ISO-10303-21');
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain('piece-1');
    expect(text).toMatch(/SI_UNIT\(\.MILLI\.,\.METRE\.\)/);

    // Tessellation also works (used for previews of B-rep results if ever needed).
    const mesh = result.mesh({ tolerance: 0.05, angularTolerance: 0.3 });
    expect(mesh.triangles.length).toBeGreaterThan(100);
    expect(mesh.vertices.length % 3).toBe(0);
  });
});
