/**
 * 3MF export (zip container via fflate). One object per item, units = millimetre.
 *
 * Follows the 3MF Core Specification 1.3: OPC package with `[Content_Types].xml`, `_rels/.rels`
 * (StartPart relationship to `/3D/3dmodel.model`), core namespace
 * `http://schemas.microsoft.com/3dmanufacturing/core/2015/02`, one `<object type="model">` per
 * item with a `<mesh>` (triangles CCW seen from outside = outward normals), and one `<build>`
 * `<item>` per object whose `transform` carries the translation.
 */
import { strToU8, zipSync } from 'fflate';
import type { MeshData } from '@/core/types';

const CORE_NS = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
</Types>
`;

const RELS = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>
`;

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

/** Decimal number without exponent notation, 5 decimals max, no "-0". */
function num(v: number): string {
  if (!Number.isFinite(v)) return '0';
  const r = Math.round(v * 1e5) / 1e5;
  if (r === 0) return '0';
  const s = String(r);
  return s.includes('e') ? r.toFixed(5).replace(/\.?0+$/, '') : s;
}

/** Build the 3D model XML part (no filtering; `build3mf` drops empty meshes first). Exported for tests. */
export function build3mfModelXml(
  items: { name: string; mesh: MeshData; offsetMm?: { x: number; y: number; z: number } }[],
): string {
  const parts: string[] = [];
  parts.push(
    `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="${CORE_NS}">\n`,
    ` <metadata name="Application">Gridfinity Tool Tool</metadata>\n`,
    ` <resources>\n`,
  );
  items.forEach((item, k) => {
    const { positions: p, indices: idx } = item.mesh;
    parts.push(`  <object id="${k + 1}" type="model" name="${escapeXml(item.name)}">\n   <mesh>\n    <vertices>\n`);
    const nv = Math.floor(p.length / 3);
    const vs: string[] = new Array(nv);
    for (let v = 0; v < nv; v++) {
      vs[v] = `     <vertex x="${num(p[v * 3]!)}" y="${num(p[v * 3 + 1]!)}" z="${num(p[v * 3 + 2]!)}"/>\n`;
    }
    parts.push(vs.join(''), `    </vertices>\n    <triangles>\n`);
    const nt = Math.floor(idx.length / 3);
    const ts: string[] = [];
    for (let t = 0; t < nt; t++) {
      const a = idx[t * 3]!;
      const b = idx[t * 3 + 1]!;
      const c = idx[t * 3 + 2]!;
      if (a === b || b === c || a === c) continue; // the spec forbids degenerate index triples
      ts.push(`     <triangle v1="${a}" v2="${b}" v3="${c}"/>\n`);
    }
    parts.push(ts.join(''), `    </triangles>\n   </mesh>\n  </object>\n`);
  });
  parts.push(` </resources>\n <build>\n`);
  items.forEach((item, k) => {
    const o = item.offsetMm ?? { x: 0, y: 0, z: 0 };
    parts.push(`  <item objectid="${k + 1}" transform="1 0 0 0 1 0 0 0 1 ${num(o.x)} ${num(o.y)} ${num(o.z)}"/>\n`);
  });
  parts.push(` </build>\n</model>\n`);
  return parts.join('');
}

/** Build a .3mf file containing every item as a separate object, optionally offset on the plate. */
export function build3mf(
  items: { name: string; mesh: MeshData; offsetMm?: { x: number; y: number; z: number } }[],
): Uint8Array {
  // An <object> without vertices/triangles is invalid 3MF: drop empty meshes, refuse if nothing is left.
  const valid = items.filter((it) => it.mesh.positions.length >= 9 && it.mesh.indices.length >= 3);
  if (valid.length === 0) throw new Error('build3mf: nothing to export (every mesh is empty)');
  items = valid;
  return zipSync(
    {
      '[Content_Types].xml': strToU8(CONTENT_TYPES),
      '_rels/.rels': strToU8(RELS),
      '3D/3dmodel.model': strToU8(build3mfModelXml(items)),
    },
    { level: 6 },
  );
}
