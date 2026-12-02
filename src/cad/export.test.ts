import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { defaultBinSpec } from '@/core/defaults';
import { buildBinPlan } from '@/gridfinity';
import { build3mf } from './export3mf';
import { buildBinaryStl } from './exportStl';
import { meshPiece } from './mesh';

async function sampleMeshes() {
  const plan = buildBinPlan({ ...defaultBinSpec(), unitsX: 7, unitsY: 1, heightUnits: 2, magnetHoles: true }, [
    { toolId: 't', kind: 'pocket', profile: { kind: 'circle', cx: 168, cy: 21, r: 10 }, depthMm: 5 },
  ]);
  const meshes = await Promise.all(plan.pieces.map((p) => meshPiece(p, { tolMm: 0.1 })));
  return { plan, meshes };
}

describe('binary STL', () => {
  it('has the right size, count and outward unit normals', async () => {
    const { meshes } = await sampleMeshes();
    const mesh = meshes[0]!;
    const nTri = mesh.indices.length / 3;
    const stl = buildBinaryStl(mesh);
    expect(stl.length).toBe(84 + 50 * nTri);
    const dv = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
    expect(dv.getUint32(80, true)).toBe(nTri);
    expect(String.fromCharCode(...stl.subarray(0, 5))).not.toBe('solid');
    // normals: unit length, consistent with the vertex winding; the area-weighted normal sum of
    // a closed surface is 0 and the signed volume (outward normals) is positive.
    let vol = 0;
    const sum = [0, 0, 0];
    for (let t = 0; t < nTri; t++) {
      const o = 84 + 50 * t;
      const n = [0, 1, 2].map((k) => dv.getFloat32(o + 4 * k, true));
      const v = [0, 1, 2].map((i) => [0, 1, 2].map((k) => dv.getFloat32(o + 12 + 12 * i + 4 * k, true)));
      const [a, b, c] = v as [number[], number[], number[]];
      const u = [b[0]! - a[0]!, b[1]! - a[1]!, b[2]! - a[2]!];
      const w = [c[0]! - a[0]!, c[1]! - a[1]!, c[2]! - a[2]!];
      const cr = [u[1]! * w[2]! - u[2]! * w[1]!, u[2]! * w[0]! - u[0]! * w[2]!, u[0]! * w[1]! - u[1]! * w[0]!];
      const len = Math.hypot(...cr);
      if (len > 1e-9) {
        expect(Math.hypot(...n)).toBeCloseTo(1, 4);
        const dot = (cr[0]! * n[0]! + cr[1]! * n[1]! + cr[2]! * n[2]!) / len;
        expect(dot).toBeGreaterThan(0.999);
      }
      for (let k = 0; k < 3; k++) sum[k]! += (cr[k]! / 2);
      vol += (a[0]! * (b[1]! * c[2]! - b[2]! * c[1]!) - a[1]! * (b[0]! * c[2]! - b[2]! * c[0]!) + a[2]! * (b[0]! * c[1]! - b[1]! * c[0]!)) / 6;
    }
    for (const s of sum) expect(Math.abs(s)).toBeLessThan(1e-2);
    expect(vol).toBeGreaterThan(10000);
  });
});

describe('3MF', () => {
  it('unzips into a valid core package with one object + build item per piece', async () => {
    const { plan, meshes } = await sampleMeshes();
    const items = plan.pieces.map((p, k) => ({ name: p.name, mesh: meshes[k]!, offsetMm: { x: 10 + 180 * k, y: 20, z: 0 } }));
    items[1]!.name = 'bin-2of2 <&"\'>';
    const zip = build3mf(items);
    const files = unzipSync(zip);
    expect(Object.keys(files).sort()).toEqual(['3D/3dmodel.model', '[Content_Types].xml', '_rels/.rels']);
    const ct = strFromU8(files['[Content_Types].xml']!);
    expect(ct).toContain('Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"');
    expect(ct).toContain('Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"');
    const rels = strFromU8(files['_rels/.rels']!);
    expect(rels).toContain('Target="/3D/3dmodel.model"');
    expect(rels).toContain('Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"');
    const model = strFromU8(files['3D/3dmodel.model']!);
    expect(model).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>\n<model unit="millimeter"/);
    expect(model).toContain('xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"');
    const count = (re: RegExp) => (model.match(re) ?? []).length;
    expect(count(/<object /g)).toBe(2);
    expect(count(/<item /g)).toBe(2);
    expect(count(/<vertex /g)).toBe(meshes.reduce((s, m) => s + m.positions.length / 3, 0));
    expect(count(/<triangle /g)).toBe(meshes.reduce((s, m) => s + m.indices.length / 3, 0));
    expect(model).toContain('<object id="1" type="model" name="bin-1of2">');
    expect(model).toContain('name="bin-2of2 &lt;&amp;&quot;&apos;&gt;"');
    expect(model).toContain('<item objectid="2" transform="1 0 0 0 1 0 0 0 1 190 20 0"/>');
    expect(model).not.toMatch(/="[^"]*e[-+]?\d/); // no exponent notation in numbers
    // indices of each object stay within its vertex list
    const objects = model.split('<object ').slice(1);
    objects.forEach((o, k) => {
      const nv = meshes[k]!.positions.length / 3;
      for (const m of o.matchAll(/v[123]="(\d+)"/g)) expect(Number(m[1])).toBeLessThan(nv);
    });
  });
});

describe('3MF empty meshes', () => {
  it('skips empty meshes and refuses when nothing is left', async () => {
    const { meshes } = await sampleMeshes();
    const empty = { positions: new Float32Array(0), indices: new Uint32Array(0) };
    const files = unzipSync(build3mf([{ name: 'e', mesh: empty }, { name: 'a', mesh: meshes[0]! }]));
    const model = strFromU8(files['3D/3dmodel.model']!);
    expect((model.match(/<object /g) ?? []).length).toBe(1);
    expect(model).toContain('name="a"');
    expect(() => build3mf([{ name: 'e', mesh: empty }])).toThrow(/nothing to export/);
  });
});
