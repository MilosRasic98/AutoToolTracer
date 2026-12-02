/**
 * Independent scene renderer for the vision review (does NOT share code or assumptions with
 * tests/vision/synth.ts). Everything is defined directly in photo px (corner convention: pixel
 * (i, j) covers [i, i+1) x [j, j+1)), orthographic top-down camera.
 *
 * Rendering: linear light, 4x4 supersampling where any shape edge is within 2 px of the pixel
 * centre (box-filtered sensor pixel), optional Gaussian PSF in linear light, sensor noise, sRGB.
 */
import type { RgbaImage, Vec2 } from '@/core/types';

export type Rgb = [number, number, number];
export type Sdf = (x: number, y: number) => number; // px, positive outside

export function srgbToLin(v: number): number {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
export function linToSrgb(v: number): number {
  const c = v <= 0 ? 0 : v >= 1 ? 1 : v;
  return (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055) * 255;
}
export const lin3 = (c: Rgb): Rgb => [srgbToLin(c[0]), srgbToLin(c[1]), srgbToLin(c[2])];

export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    // xorshift32
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}
export function gauss(r: () => number): number {
  const u = Math.max(1e-12, r());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
}

// ---- SDFs ----
export const circle = (cx: number, cy: number, r: number): Sdf => (x, y) => Math.hypot(x - cx, y - cy) - r;
export function box(cx: number, cy: number, hw: number, hh: number, deg = 0, round = 0): Sdf {
  const c = Math.cos((deg * Math.PI) / 180);
  const s = Math.sin((deg * Math.PI) / 180);
  return (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    const u = Math.abs(dx * c + dy * s) - (hw - round);
    const v = Math.abs(-dx * s + dy * c) - (hh - round);
    const out = Math.hypot(Math.max(u, 0), Math.max(v, 0));
    return out + Math.min(Math.max(u, v), 0) - round;
  };
}
export function capsule(ax: number, ay: number, bx: number, by: number, r: number): Sdf {
  return (x, y) => {
    const dx = bx - ax;
    const dy = by - ay;
    let t = ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy);
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(x - ax - t * dx, y - ay - t * dy) - r;
  };
}
/** Tapered capsule: radius ra at a, rb at b (approximate SDF, exact enough for thin parts). */
export function taper(ax: number, ay: number, bx: number, by: number, ra: number, rb: number): Sdf {
  return (x, y) => {
    const dx = bx - ax;
    const dy = by - ay;
    const L2 = dx * dx + dy * dy;
    let t = ((x - ax) * dx + (y - ay) * dy) / L2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(x - ax - t * dx, y - ay - t * dy) - (ra + (rb - ra) * t);
  };
}
export const union = (...f: Sdf[]): Sdf => (x, y) => {
  let m = Infinity;
  for (const g of f) m = Math.min(m, g(x, y));
  return m;
};
export const subtract = (a: Sdf, b: Sdf): Sdf => (x, y) => Math.max(a(x, y), -b(x, y));
/** Polygon SDF (any simple polygon). */
export function polygon(pts: Vec2[]): Sdf {
  return (x, y) => {
    let d = Infinity;
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[i]!;
      const b = pts[j]!;
      const ex = b.x - a.x;
      const ey = b.y - a.y;
      let t = ((x - a.x) * ex + (y - a.y) * ey) / (ex * ex + ey * ey);
      t = Math.max(0, Math.min(1, t));
      d = Math.min(d, Math.hypot(x - a.x - t * ex, y - a.y - t * ey));
      if (a.y > y !== b.y > y && x < a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y)) inside = !inside;
    }
    return inside ? -d : d;
  };
}

// ---- layers ----
export interface Layer {
  sdf: Sdf;
  /** linear RGB colour at a point (inside the shape) */
  color: (x: number, y: number) => Rgb;
  /** quick bounding box for speed [x0, y0, x1, y1] */
  bbox: [number, number, number, number];
}
export interface ShadowLayer {
  /** returns a multiplicative factor in [0, 1] (1 = no shadow); smooth, evaluated per pixel */
  factor: (x: number, y: number) => number;
  bbox: [number, number, number, number];
}
export interface SceneDef {
  width: number;
  height: number;
  table: (x: number, y: number) => Rgb; // linear
  shadows: ShadowLayer[];
  layers: Layer[]; // painted in order
  psfSigma: number; // px, linear light
  noise: number; // sigma in 8-bit sRGB levels
  seed: number;
}

export function bboxOfCircle(cx: number, cy: number, r: number, m = 3): [number, number, number, number] {
  return [cx - r - m, cy - r - m, cx + r + m, cy + r + m];
}

export function render(def: SceneDef): RgbaImage {
  const { width: W, height: H } = def;
  const buf = new Float32Array(W * H * 3);
  const SS = 4;
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const pcx = i + 0.5;
      const pcy = j + 0.5;
      // relevant layers
      const rel: Layer[] = [];
      let needSS = false;
      for (const L of def.layers) {
        const b = L.bbox;
        if (pcx < b[0] - 2 || pcx > b[2] + 2 || pcy < b[1] - 2 || pcy > b[3] + 2) continue;
        rel.push(L);
        if (Math.abs(L.sdf(pcx, pcy)) < 2) needSS = true;
      }
      let sh = 1;
      for (const S of def.shadows) {
        const b = S.bbox;
        if (pcx < b[0] || pcx > b[2] || pcy < b[1] || pcy > b[3]) continue;
        sh *= S.factor(pcx, pcy);
      }
      let r = 0;
      let g = 0;
      let bl = 0;
      const n = needSS ? SS : 1;
      for (let sj = 0; sj < n; sj++) {
        for (let si = 0; si < n; si++) {
          const x = needSS ? i + (si + 0.5) / SS : pcx;
          const y = needSS ? j + (sj + 0.5) / SS : pcy;
          let c: Rgb | null = null;
          for (const L of rel) if (L.sdf(x, y) <= 0) c = L.color(x, y);
          if (!c) {
            const t = def.table(x, y);
            c = [t[0] * sh, t[1] * sh, t[2] * sh];
          }
          r += c[0];
          g += c[1];
          bl += c[2];
        }
      }
      const o = (j * W + i) * 3;
      buf[o] = r / (n * n);
      buf[o + 1] = g / (n * n);
      buf[o + 2] = bl / (n * n);
    }
  }
  const blurred = def.psfSigma > 0 ? blur3(buf, W, H, def.psfSigma) : buf;
  const R = rng(def.seed * 7919 + 13);
  const data = new Uint8ClampedArray(W * H * 4);
  for (let p = 0; p < W * H; p++) {
    for (let c = 0; c < 3; c++) {
      data[p * 4 + c] = Math.round(linToSrgb(blurred[p * 3 + c]!) + def.noise * gauss(R));
    }
    data[p * 4 + 3] = 255;
  }
  return { data, width: W, height: H };
}

function blur3(src: Float32Array, W: number, H: number, sigma: number): Float32Array {
  const rad = Math.ceil(3 * sigma);
  const k = new Float32Array(2 * rad + 1);
  let s = 0;
  for (let i = -rad; i <= rad; i++) s += k[i + rad] = Math.exp((-i * i) / (2 * sigma * sigma));
  for (let i = 0; i < k.length; i++) k[i] = k[i]! / s;
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  for (let j = 0; j < H; j++)
    for (let i = 0; i < W; i++)
      for (let c = 0; c < 3; c++) {
        let a = 0;
        for (let q = -rad; q <= rad; q++) {
          const ii = Math.min(W - 1, Math.max(0, i + q));
          a += src[(j * W + ii) * 3 + c]! * k[q + rad]!;
        }
        tmp[(j * W + i) * 3 + c] = a;
      }
  for (let j = 0; j < H; j++)
    for (let i = 0; i < W; i++)
      for (let c = 0; c < 3; c++) {
        let a = 0;
        for (let q = -rad; q <= rad; q++) {
          const jj = Math.min(H - 1, Math.max(0, j + q));
          a += tmp[(jj * W + i) * 3 + c]! * k[q + rad]!;
        }
        out[(j * W + i) * 3 + c] = a;
      }
  return out;
}

// ---- tables ----
export function plainTable(c: Rgb, gradient = 0, seed = 1, grain = 0): (x: number, y: number) => Rgb {
  const base = lin3(c);
  const R = rng(seed);
  const ph = R() * 6.28;
  return (x, y) => {
    let f = 1 + gradient * (y / 1000 - 0.5);
    if (grain > 0) f *= 1 + grain * Math.sin(y * 0.11 + 2 * Math.sin(x * 0.013 + ph)) * 0.5;
    return [base[0] * f, base[1] * f, base[2] * f];
  };
}

// ---- coin ----
export interface CoinOpts {
  cx: number;
  cy: number;
  r: number;
  face: Rgb; // sRGB
  rim?: Rgb; // sRGB, outer annulus of width rimW*r
  rimW?: number;
  groove?: boolean; // dark thin ring at 0.86 r
  relief?: number; // number of relief blobs
  /** visible side wall: offset (px) of the bottom face relative to the top face */
  wall?: { dx: number; dy: number; color: Rgb };
  seed?: number;
}
export function coinLayers(o: CoinOpts): Layer[] {
  const out: Layer[] = [];
  const face = lin3(o.face);
  const rim = lin3(o.rim ?? o.face);
  const rimW = o.rimW ?? 0.07;
  const R = rng(o.seed ?? 5);
  const blobs: { x: number; y: number; r: number; k: number }[] = [];
  for (let i = 0; i < (o.relief ?? 0); i++) {
    const a = R() * 6.283;
    const d = R() * 0.6 * o.r;
    blobs.push({ x: o.cx + d * Math.cos(a), y: o.cy + d * Math.sin(a), r: (0.05 + 0.1 * R()) * o.r, k: R() < 0.5 ? 0.7 : 1.3 });
  }
  if (o.wall) {
    const wc = lin3(o.wall.color);
    const bx = o.cx + o.wall.dx;
    const by = o.cy + o.wall.dy;
    // the wall: union of discs between the bottom and top faces (swept circle)
    out.push({
      sdf: capsule(o.cx, o.cy, bx, by, o.r),
      color: () => wc,
      bbox: [Math.min(o.cx, bx) - o.r - 3, Math.min(o.cy, by) - o.r - 3, Math.max(o.cx, bx) + o.r + 3, Math.max(o.cy, by) + o.r + 3],
    });
  }
  out.push({
    sdf: circle(o.cx, o.cy, o.r),
    color: (x, y) => {
      const d = Math.hypot(x - o.cx, y - o.cy) / o.r;
      if (d > 1 - rimW) return rim;
      if (o.groove && Math.abs(d - 0.86) < 0.012) return [face[0] * 0.55, face[1] * 0.55, face[2] * 0.55];
      let k = 1;
      for (const b of blobs) if (Math.hypot(x - b.x, y - b.y) < b.r) k = b.k;
      return [face[0] * k, face[1] * k, face[2] * k];
    },
    bbox: bboxOfCircle(o.cx, o.cy, o.r),
  });
  return out;
}

/** Soft cast shadow of a disc offset by (dx, dy), penumbra width pw, depth (0..1 darkening). */
export function discShadow(cx: number, cy: number, r: number, dx: number, dy: number, pw: number, depth: number): ShadowLayer {
  const sx = cx + dx;
  const sy = cy + dy;
  return {
    factor: (x, y) => {
      const d = Math.hypot(x - sx, y - sy) - r;
      const t = Math.min(1, Math.max(0, 0.5 - d / pw));
      const s = t * t * (3 - 2 * t);
      return 1 - depth * s;
    },
    bbox: bboxOfCircle(sx, sy, r + pw, 2),
  };
}
/** Soft shadow following any SDF, offset by (dx, dy). */
export function sdfShadow(sdf: Sdf, dx: number, dy: number, pw: number, depth: number, bbox: [number, number, number, number]): ShadowLayer {
  return {
    factor: (x, y) => {
      const d = sdf(x - dx, y - dy);
      const t = Math.min(1, Math.max(0, 0.5 - d / pw));
      const s = t * t * (3 - 2 * t);
      return 1 - depth * s;
    },
    bbox: [bbox[0] + dx - pw, bbox[1] + dy - pw, bbox[2] + dx + pw, bbox[3] + dy + pw],
  };
}

/** Exact coverage of an SDF shape per pixel (16x16 supersampling) for IoU. */
export function coverage(sdf: Sdf, W: number, H: number, bbox: [number, number, number, number]): Float32Array {
  const out = new Float32Array(W * H);
  const x0 = Math.max(0, Math.floor(bbox[0]) - 2);
  const y0 = Math.max(0, Math.floor(bbox[1]) - 2);
  const x1 = Math.min(W - 1, Math.ceil(bbox[2]) + 2);
  const y1 = Math.min(H - 1, Math.ceil(bbox[3]) + 2);
  for (let j = y0; j <= y1; j++)
    for (let i = x0; i <= x1; i++) {
      const d = sdf(i + 0.5, j + 0.5);
      if (d > 1) continue;
      if (d < -1) {
        out[j * W + i] = 1;
        continue;
      }
      let c = 0;
      for (let sj = 0; sj < 8; sj++) for (let si = 0; si < 8; si++) if (sdf(i + (si + 0.5) / 8, j + (sj + 0.5) / 8) <= 0) c++;
      out[j * W + i] = c / 64;
    }
  return out;
}

export function iou(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let inter = 0;
  let uni = 0;
  for (let i = 0; i < a.length; i++) {
    inter += Math.min(a[i]!, b[i]!);
    uni += Math.max(a[i]!, b[i]!);
  }
  return uni > 0 ? inter / uni : 0;
}

/** Mean / median signed distance (px, + = outside the true shape) of the outline vertices, length-weighted. */
export function outlineOffset(ring: Vec2[], sdf: Sdf): { mean: number; median: number; p95abs: number } {
  const ds: number[] = [];
  let sw = 0;
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i]!;
    const q = ring[(i + 1) % ring.length]!;
    const len = Math.hypot(q.x - p.x, q.y - p.y);
    const m = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
    const d = sdf(m.x, m.y);
    ds.push(d);
    s += d * len;
    sw += len;
  }
  const sorted = ds.slice().sort((a, b) => a - b);
  const abs = ds.map(Math.abs).sort((a, b) => a - b);
  return { mean: s / sw, median: sorted[Math.floor(sorted.length / 2)]!, p95abs: abs[Math.floor(abs.length * 0.95)]! };
}

export function cloneRgba(img: RgbaImage): RgbaImage {
  return { data: new Uint8ClampedArray(img.data), width: img.width, height: img.height };
}
