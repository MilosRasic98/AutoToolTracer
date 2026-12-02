/**
 * Hand-built BinPiece fixtures for the STEP backend tests (independent of src/gridfinity, which
 * is written elsewhere). Follows the op sequence documented in src/gridfinity/index.ts.
 */
import {
  BASE_PROFILE_SECTIONS,
  BIN_CORNER_RADIUS_MM,
  GRID_PITCH_MM,
  HEIGHT_UNIT_MM,
  HOLE_OFFSETS_MM,
  MAGNET_HOLE_DEPTH_MM,
  MAGNET_HOLE_DIAMETER_MM,
  binOuterSizeMm,
} from '@/core/constants';
import type { BinPiece, PlanOp, Profile2D, RoundedRectProfile, Vec2 } from '@/core/types';

export function rr(cx: number, cy: number, w: number, h: number, r: number, rotationDeg = 0): RoundedRectProfile {
  return { kind: 'roundedRect', cx, cy, w, h, r, rotationDeg };
}

// ---------------- analytic volumes ----------------

/** Area of a rounded square of side s, corner radius r. */
export function rrArea(w: number, h: number, r: number): number {
  return w * h - (4 - Math.PI) * r * r;
}

/** Volume of the ruled loft (convex hull) between two concentric rounded rects (frustum-like). */
export function rrLoftVolume(w0: number, h0: number, r0: number, w1: number, h1: number, r1: number, dz: number): number {
  // cross-section at fraction s: w = lerp, h = lerp, r = lerp (ruled surfaces between matching edges)
  // area(s) is quadratic in s -> Simpson is exact.
  const a = (s: number) => rrArea(w0 + (w1 - w0) * s, h0 + (h1 - h0) * s, r0 + (r1 - r0) * s);
  return (dz / 6) * (a(0) + 4 * a(0.5) + a(1));
}

/** Volume of one foot (z 0 .. 4.75). */
export function footVolume(): number {
  const S = BASE_PROFILE_SECTIONS;
  let v = 0;
  for (let k = 0; k + 1 < S.length; k++) {
    const a = S[k]!;
    const b = S[k + 1]!;
    v += rrLoftVolume(a.size, a.size, a.radius, b.size, b.size, b.radius, b.z - a.z);
  }
  return v;
}

// ---------------- plan builders ----------------

export interface BinOpts {
  nx: number;
  ny: number;
  heightUnits: number;
  magnets?: boolean;
  cuts?: { profile: Profile2D; depthMm: number }[];
}

export function binPiece(id: string, o: BinOpts, originMm: Vec2 = { x: 0, y: 0 }): BinPiece {
  const H = o.heightUnits * HEIGHT_UNIT_MM;
  const ops: PlanOp[] = [];
  const S = BASE_PROFILE_SECTIONS;
  for (let j = 0; j < o.ny; j++)
    for (let i = 0; i < o.nx; i++) {
      const cx = (i + 0.5) * GRID_PITCH_MM;
      const cy = (j + 0.5) * GRID_PITCH_MM;
      ops.push({ type: 'loft', mode: 'add', bottom: rr(cx, cy, S[0]!.size, S[0]!.size, S[0]!.radius), top: rr(cx, cy, S[1]!.size, S[1]!.size, S[1]!.radius), z0: S[0]!.z, z1: S[1]!.z });
      ops.push({ type: 'prism', mode: 'add', profile: rr(cx, cy, S[1]!.size, S[1]!.size, S[1]!.radius), z0: S[1]!.z, z1: S[2]!.z });
      ops.push({ type: 'loft', mode: 'add', bottom: rr(cx, cy, S[2]!.size, S[2]!.size, S[2]!.radius), top: rr(cx, cy, S[3]!.size, S[3]!.size, S[3]!.radius), z0: S[2]!.z, z1: S[3]!.z });
    }
  const W = binOuterSizeMm(o.nx);
  const D = binOuterSizeMm(o.ny);
  ops.push({ type: 'prism', mode: 'add', profile: rr(o.nx * 21, o.ny * 21, W, D, BIN_CORNER_RADIUS_MM), z0: S[3]!.z, z1: H });
  if (o.magnets) {
    for (let j = 0; j < o.ny; j++)
      for (let i = 0; i < o.nx; i++)
        for (const h of HOLE_OFFSETS_MM)
          ops.push({
            type: 'prism',
            mode: 'cut',
            profile: { kind: 'circle', cx: (i + 0.5) * GRID_PITCH_MM + h.x, cy: (j + 0.5) * GRID_PITCH_MM + h.y, r: MAGNET_HOLE_DIAMETER_MM / 2 },
            z0: -1,
            z1: MAGNET_HOLE_DEPTH_MM,
          });
  }
  for (const c of o.cuts ?? []) ops.push({ type: 'prism', mode: 'cut', profile: c.profile, z0: H - c.depthMm, z1: H + 1 });
  return {
    id,
    name: id,
    cell: { i0: Math.round(originMm.x / 42), j0: Math.round(originMm.y / 42), nx: o.nx, ny: o.ny },
    originMm,
    sizeMm: { x: o.nx * 42, y: o.ny * 42, z: H },
    ops,
  };
}

/** Volume of a plain bin without cuts. */
export function plainBinVolume(nx: number, ny: number, heightUnits: number): number {
  const H = heightUnits * HEIGHT_UNIT_MM;
  const body = rrArea(binOuterSizeMm(nx), binOuterSizeMm(ny), BIN_CORNER_RADIUS_MM) * (H - BASE_PROFILE_SECTIONS[3]!.z);
  return nx * ny * footVolume() + body;
}

// ---------------- smooth outlines ----------------

interface PathPiece {
  kind: 'line' | 'arc';
  a: Vec2;
  b: Vec2;
  c?: Vec2;
  r?: number;
  a0?: number;
  sweep?: number;
  length: number;
}

/**
 * Polygon (CCW) with every corner filleted with radius r: a C1 closed curve of lines and arcs.
 * Returns the exact curve pieces and the exact enclosed area.
 */
export function filletedPolygon(verts: Vec2[], r: number): { pieces: PathPiece[]; area: number } {
  const n = verts.length;
  let polyArea = 0;
  for (let i = 0; i < n; i++) {
    const a = verts[i]!;
    const b = verts[(i + 1) % n]!;
    polyArea += (a.x * b.y - b.x * a.y) / 2;
  }
  const tangents: { p0: Vec2; p1: Vec2; c: Vec2; phi: number }[] = [];
  let area = polyArea;
  for (let i = 0; i < n; i++) {
    const p = verts[(i + n - 1) % n]!;
    const v = verts[i]!;
    const q = verts[(i + 1) % n]!;
    const u1 = norm({ x: v.x - p.x, y: v.y - p.y });
    const u2 = norm({ x: q.x - v.x, y: q.y - v.y });
    const phi = Math.atan2(u1.x * u2.y - u1.y * u2.x, u1.x * u2.x + u1.y * u2.y); // signed turning
    const d = r * Math.tan(Math.abs(phi) / 2);
    const p0 = { x: v.x - u1.x * d, y: v.y - u1.y * d };
    const p1 = { x: v.x + u2.x * d, y: v.y + u2.y * d };
    // centre: left of u1 for a left turn (CCW), right for a right turn
    const s = Math.sign(phi);
    const c = { x: p0.x - u1.y * r * s, y: p0.y + u1.x * r * s };
    tangents.push({ p0, p1, c, phi });
    area -= s * r * r * (Math.tan(Math.abs(phi) / 2) - Math.abs(phi) / 2);
  }
  const pieces: PathPiece[] = [];
  for (let i = 0; i < n; i++) {
    const t = tangents[i]!;
    const a0 = Math.atan2(t.p0.y - t.c.y, t.p0.x - t.c.x);
    pieces.push({ kind: 'arc', a: t.p0, b: t.p1, c: t.c, r, a0, sweep: t.phi, length: r * Math.abs(t.phi) });
    const next = tangents[(i + 1) % n]!;
    const L = Math.hypot(next.p0.x - t.p1.x, next.p0.y - t.p1.y);
    pieces.push({ kind: 'line', a: t.p1, b: next.p0, length: L });
  }
  return { pieces, area };
}

function norm(v: Vec2): Vec2 {
  const l = Math.hypot(v.x, v.y);
  return { x: v.x / l, y: v.y / l };
}

/** Uniform arc-length samples of a path (closing point not repeated). */
export function samplePath(pieces: PathPiece[], count: number, phase = 0.37): Vec2[] {
  const total = pieces.reduce((s, p) => s + p.length, 0);
  const out: Vec2[] = [];
  let pi = 0;
  let acc = 0;
  for (let k = 0; k < count; k++) {
    const s = ((k + phase) / count) * total;
    while (pi < pieces.length - 1 && acc + pieces[pi]!.length < s) {
      acc += pieces[pi]!.length;
      pi++;
    }
    const p = pieces[pi]!;
    const f = p.length > 0 ? (s - acc) / p.length : 0;
    if (p.kind === 'line') out.push({ x: p.a.x + (p.b.x - p.a.x) * f, y: p.a.y + (p.b.y - p.a.y) * f });
    else {
      const ang = p.a0! + p.sweep! * f;
      out.push({ x: p.c!.x + p.r! * Math.cos(ang), y: p.c!.y + p.r! * Math.sin(ang) });
    }
  }
  return out;
}

/** Distance from p to the exact path. */
export function distToPath(pieces: PathPiece[], p: Vec2): number {
  let best = Infinity;
  for (const q of pieces) {
    if (q.kind === 'line') {
      const dx = q.b.x - q.a.x;
      const dy = q.b.y - q.a.y;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - q.a.x) * dx + (p.y - q.a.y) * dy) / l2)) : 0;
      best = Math.min(best, Math.hypot(p.x - q.a.x - t * dx, p.y - q.a.y - t * dy));
    } else {
      const ang = Math.atan2(p.y - q.c!.y, p.x - q.c!.x);
      let rel = ang - q.a0!;
      const sw = q.sweep!;
      // bring rel into the sweep direction range
      if (sw >= 0) rel = ((rel % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
      else rel = -((((-rel) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI));
      if (Math.abs(rel) <= Math.abs(sw)) best = Math.min(best, Math.abs(Math.hypot(p.x - q.c!.x, p.y - q.c!.y) - q.r!));
      else best = Math.min(best, Math.hypot(p.x - q.a.x, p.y - q.a.y), Math.hypot(p.x - q.b.x, p.y - q.b.y));
    }
  }
  return best;
}

/** A combination-wrench-like outline (CCW, mm), centred near (cx, cy), long axis along x. */
export function wrenchVerts(cx: number, cy: number, length = 70, scale = 1): Vec2[] {
  const L = length / 2;
  const raw: [number, number][] = [
    // right head (open-end jaw opening to the right)
    [L - 14, -5], [L - 4, -10], [L + 4, -8], [L + 7, -3], [L - 1, -3], [L - 1, 3], [L + 7, 3], [L + 4, 8], [L - 4, 10], [L - 14, 5],
    // handle top
    [-L + 14, 4],
    // left head (ring end)
    [-L + 6, 9], [-L - 3, 8], [-L - 8, 0], [-L - 3, -8], [-L + 6, -9],
    [-L + 14, -4],
  ];
  return raw.map(([x, y]) => ({ x: cx + x * scale, y: cy + y * scale }));
}

/** Smooth circle samples (CCW, or CW for holes). */
export function circleSamples(cx: number, cy: number, r: number, n: number, cw = false): Vec2[] {
  const out: Vec2[] = [];
  for (let k = 0; k < n; k++) {
    const a = ((cw ? -1 : 1) * 2 * Math.PI * (k + 0.21)) / n;
    out.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
  }
  return out;
}
