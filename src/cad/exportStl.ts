/** Binary STL export. */
import type { MeshData } from '@/core/types';

/** Build a binary .stl file (80-byte header, uint32 triangle count, 50 bytes per triangle). */
export function buildBinaryStl(mesh: MeshData, header: string = 'Gridfinity Tool Tool binary STL, mm'): Uint8Array {
  const { positions: p, indices: idx } = mesh;
  const nTri = Math.floor(idx.length / 3);
  const out = new Uint8Array(84 + nTri * 50);
  const dv = new DataView(out.buffer);
  // ASCII header; must not start with "solid" (some readers then try ASCII parsing).
  const h = header.startsWith('solid') ? `bin ${header}` : header;
  for (let i = 0; i < Math.min(80, h.length); i++) out[i] = h.charCodeAt(i) & 0x7f;
  dv.setUint32(80, nTri, true);
  let o = 84;
  for (let t = 0; t < nTri; t++) {
    const a = idx[t * 3]! * 3;
    const b = idx[t * 3 + 1]! * 3;
    const c = idx[t * 3 + 2]! * 3;
    const ux = p[b]! - p[a]!;
    const uy = p[b + 1]! - p[a + 1]!;
    const uz = p[b + 2]! - p[a + 2]!;
    const vx = p[c]! - p[a]!;
    const vy = p[c + 1]! - p[a + 1]!;
    const vz = p[c + 2]! - p[a + 2]!;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len > 0) {
      nx /= len;
      ny /= len;
      nz /= len;
    } else {
      nx = ny = nz = 0;
    }
    dv.setFloat32(o, nx, true);
    dv.setFloat32(o + 4, ny, true);
    dv.setFloat32(o + 8, nz, true);
    o += 12;
    for (const v of [a, b, c]) {
      dv.setFloat32(o, p[v]!, true);
      dv.setFloat32(o + 4, p[v + 1]!, true);
      dv.setFloat32(o + 8, p[v + 2]!, true);
      o += 12;
    }
    dv.setUint16(o, 0, true);
    o += 2;
  }
  return out;
}
