/**
 * Synthetic "photo of tools next to a coin" generator with exact ground truth (Node tests only).
 *
 * A scene lives on the table plane in millimetres (x right, y UP, z up). It is rendered through a
 * real pinhole camera (or an orthographic one) that may be tilted, so the px <-> mm relation is
 * known exactly:
 *   - `scene.project(p)`   table mm (optionally at a height) -> photo px
 *   - `scene.unproject(px)` photo px -> table mm
 * Rendering is done in linear light and converted to sRGB: shadows are multiplicative, as in a
 * real photo. Shapes are signed distance functions, anti-aliased analytically.
 *
 * What a scene contains
 *   - a textured background (wood grain, cutting mat, speckled bench, dark slate) under a smooth
 *     lighting gradient plus a broad soft shade;
 *   - tools (wrench with a ring end, screwdriver, pliers, block, hex key) in dark, coloured or
 *     shaded metal with a specular streak, each casting a soft shadow;
 *   - a coin: rim, groove, relief blotches, optional thickness (its side wall becomes visible
 *     off-centre, exactly as in a real photo), a soft shadow;
 *   - optics blur and sensor noise.
 */
import type { EllipsePx, RgbaImage, Vec2 } from '@/core/types';
import { fitEllipseDirect } from '@/vision/ellipse';

// ---------------------------------------------------------------------------------------------
// random numbers / noise
// ---------------------------------------------------------------------------------------------

export function makeRng(seed: number): () => number {
  let a = (seed * 2654435761) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(ix: number, iy: number, seed: number): number {
  let h = (ix * 374761393 + iy * 668265263 + seed * 1442695041) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Smooth value noise in [0, 1]. */
function vnoise(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy, seed);
  const b = hash2(ix + 1, iy, seed);
  const c = hash2(ix, iy + 1, seed);
  const d = hash2(ix + 1, iy + 1, seed);
  return (a * (1 - sx) + b * sx) * (1 - sy) + (c * (1 - sx) + d * sx) * sy;
}

// ---------------------------------------------------------------------------------------------
// colour
// ---------------------------------------------------------------------------------------------

type Rgb = [number, number, number];

const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function lin(c: Rgb): Rgb {
  return [SRGB_TO_LIN[c[0]]!, SRGB_TO_LIN[c[1]]!, SRGB_TO_LIN[c[2]]!];
}
function toSrgb(v: number): number {
  const c = v <= 0 ? 0 : v >= 1 ? 1 : v;
  return (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055) * 255;
}

// ---------------------------------------------------------------------------------------------
// signed distance shapes (mm, table frame)
// ---------------------------------------------------------------------------------------------

export type Sdf = (x: number, y: number) => number;

export function sdCircle(cx: number, cy: number, r: number): Sdf {
  return (x, y) => Math.hypot(x - cx, y - cy) - r;
}

export function sdCapsule(ax: number, ay: number, bx: number, by: number, r: number): Sdf {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  return (x, y) => {
    let t = len2 > 0 ? ((x - ax) * dx + (y - ay) * dy) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return Math.hypot(x - (ax + t * dx), y - (ay + t * dy)) - r;
  };
}

/** Rounded box centred on (cx, cy): full size w x h, corner radius r, rotated CCW by deg. */
export function sdRoundedBox(cx: number, cy: number, w: number, h: number, r: number, deg: number): Sdf {
  const c = Math.cos((deg * Math.PI) / 180);
  const s = Math.sin((deg * Math.PI) / 180);
  const hx = w / 2 - r;
  const hy = h / 2 - r;
  return (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    const u = Math.abs(dx * c + dy * s) - hx;
    const v = Math.abs(-dx * s + dy * c) - hy;
    const ox = u > 0 ? u : 0;
    const oy = v > 0 ? v : 0;
    return Math.hypot(ox, oy) + Math.min(Math.max(u, v), 0) - r;
  };
}

export function sdUnion(...fs: Sdf[]): Sdf {
  return (x, y) => {
    let d = Infinity;
    for (const f of fs) {
      const v = f(x, y);
      if (v < d) d = v;
    }
    return d;
  };
}

export function sdSubtract(a: Sdf, b: Sdf): Sdf {
  return (x, y) => Math.max(a(x, y), -b(x, y));
}

// ---------------------------------------------------------------------------------------------
// scene description
// ---------------------------------------------------------------------------------------------

export type Material = 'dark' | 'red' | 'blue' | 'yellow' | 'green' | 'orange' | 'metal';
export type BackgroundKind = 'wood' | 'mat' | 'bench' | 'slate';
export type ToolKind = 'wrench' | 'screwdriver' | 'pliers' | 'block' | 'hexkey' | 'disc';

export interface ToolSpec {
  kind: ToolKind;
  material: Material;
  /** position of the tool's reference point, table mm */
  x: number;
  y: number;
  /** rotation, degrees CCW */
  rotationDeg: number;
  /** overall size factor (1 = nominal) */
  size?: number;
  /** block: full width / height in mm (before rotation); disc: blockW is its diameter */
  blockW?: number;
  blockH?: number;
  /** 0..1: fade the tool's colour towards the table's (1 = invisible); for contrast ladders */
  fade?: number;
}

export interface CoinSpec {
  x: number;
  y: number;
  diameterMm: number;
  /** 0 = flat disc */
  thicknessMm?: number;
  metal: 'brass' | 'silver' | 'copper';
  /** 0..1: how much the coin's colour is pulled towards the background (1 = same colour) */
  camouflage?: number;
  /**
   * 0..1 depth of the thin dark contact line where the coin meets the table (ambient occlusion;
   * every real coin has one). Default 0.3; 0 = none.
   */
  contactShadow?: number;
}

export interface SceneSpec {
  seed: number;
  width: number;
  height: number;
  /** image scale at the centre of the photo, px per mm */
  pxPerMm: number;
  /** camera tilt away from straight-down, degrees */
  tiltDeg?: number;
  /** direction (in the table plane, degrees CCW from +x) of the axis the camera is tilted about */
  tiltAxisDeg?: number;
  /** camera distance in mm; undefined / Infinity = orthographic (pure affine tilt) */
  cameraDistanceMm?: number;
  background: BackgroundKind;
  tools: ToolSpec[];
  coin: CoinSpec | null;
  /** shadow displacement in mm (table frame) */
  shadowOffsetMm?: Vec2;
  /** half-width of the shadow's soft edge, mm */
  shadowSoftMm?: number;
  /** 0..1 fraction of light removed in the core of a shadow (linear light) */
  shadowStrength?: number;
  /** relative brightness change from one side of the photo to the other */
  lightGradient?: number;
  /** sensor noise sigma in 8-bit levels */
  noiseSigma?: number;
  /** optics blur sigma in px */
  blurSigma?: number;
}

export interface RenderedTool {
  spec: ToolSpec;
  sdf: Sdf;
  /** exact coverage (0..1) of the tool per photo pixel */
  coverage: Float32Array;
  /** area in mm^2 measured on the table */
  areaPx: number;
}

export interface Scene {
  spec: SceneSpec;
  image: RgbaImage;
  tools: RenderedTool[];
  /** image of the coin's TOP face outline (the true circle), or null without a coin */
  coinEllipse: EllipsePx | null;
  /** mm per px at the coin (true, isotropic part: along the untilted direction) */
  mmPerPx: number;
  /** table mm (at height z, default 0) -> photo px (pixel-corner convention) */
  project: (x: number, y: number, z?: number) => Vec2;
  /** photo px -> table mm (z = 0) */
  unproject: (u: number, v: number) => Vec2;
}

// ---------------------------------------------------------------------------------------------
// tools
// ---------------------------------------------------------------------------------------------

function placed(local: Sdf, spec: ToolSpec): Sdf {
  const c = Math.cos((spec.rotationDeg * Math.PI) / 180);
  const s = Math.sin((spec.rotationDeg * Math.PI) / 180);
  const k = spec.size ?? 1;
  return (x, y) => {
    const dx = x - spec.x;
    const dy = y - spec.y;
    return local((dx * c + dy * s) / k, (-dx * s + dy * c) / k) * k;
  };
}

/** Build the outline of a tool (local frame: long axis along x, reference point at the origin). */
export function toolSdf(spec: ToolSpec): Sdf {
  switch (spec.kind) {
    case 'wrench': {
      // 130 mm combination wrench: shaft, open-end head with a notch, ring end with a hole
      const shaft = sdRoundedBox(0, 0, 100, 9, 3, 0);
      const head = sdSubtract(sdCircle(-56, 0, 12), sdRoundedBox(-66, 0, 16, 9, 1, 0));
      const ring = sdSubtract(sdCircle(56, 0, 11), sdCircle(56, 0, 6));
      return placed(sdUnion(shaft, head, ring), spec);
    }
    case 'screwdriver': {
      const handle = sdRoundedBox(-35, 0, 60, 22, 9, 0);
      const shaft = sdCapsule(-10, 0, 60, 0, 2.6);
      return placed(sdUnion(handle, shaft), spec);
    }
    case 'pliers': {
      const upper = sdCapsule(0, 0, 80, 18, 6.5);
      const lower = sdCapsule(0, 0, 80, -18, 6.5);
      const jawA = sdCapsule(0, 0, -30, 5, 4);
      const jawB = sdCapsule(0, 0, -30, -5, 4);
      return placed(sdUnion(upper, lower, jawA, jawB, sdCircle(0, 0, 9)), spec);
    }
    case 'block':
      return placed(sdRoundedBox(0, 0, spec.blockW ?? 60, spec.blockH ?? 25, 4, 0), spec);
    case 'hexkey': {
      return placed(sdUnion(sdCapsule(0, 0, 70, 0, 2.2), sdCapsule(0, 0, 0, 24, 2.2)), spec);
    }
    case 'disc':
      return placed(sdCircle(0, 0, (spec.blockW ?? 10) / 2), spec);
  }
}

/** Conservative radius (mm) of a tool around its reference point, for culling. */
function toolReach(spec: ToolSpec): number {
  const k = spec.size ?? 1;
  switch (spec.kind) {
    case 'wrench':
      return 75 * k;
    case 'screwdriver':
      return 72 * k;
    case 'pliers':
      return 95 * k;
    case 'block':
      return (Math.hypot(spec.blockW ?? 60, spec.blockH ?? 25) / 2 + 2) * k;
    case 'hexkey':
      return 76 * k;
    case 'disc':
      return ((spec.blockW ?? 10) / 2 + 2) * k;
  }
}

const MATERIAL_RGB: Record<Exclude<Material, 'metal'>, Rgb> = {
  dark: [32, 32, 36],
  red: [186, 44, 38],
  blue: [42, 84, 168],
  yellow: [228, 180, 44],
  green: [44, 138, 74],
  orange: [230, 112, 34],
};

/** Linear-light colour of a tool at a point; `d` = distance inside the outline in mm (>= 0). */
function toolColor(material: Material, x: number, y: number, d: number, seed: number, out: Rgb): void {
  if (material === 'metal') {
    // cylinder-like shading: dark at the edge, bright in the middle, plus a specular streak
    const t = Math.min(1, d / 3.5);
    let v = 0.2 + 0.5 * t * (2 - t);
    const streak = Math.exp(-Math.pow((d - 2.2) / 0.5, 2));
    v += 0.28 * streak;
    v *= 0.94 + 0.12 * vnoise(x * 0.9, y * 0.9, seed + 7);
    out[0] = v * 0.97;
    out[1] = v;
    out[2] = v * 1.04;
    return;
  }
  const base = lin(MATERIAL_RGB[material]);
  // gentle rounding shade + fine texture
  const t = Math.min(1, d / 4);
  const shade = (0.78 + 0.22 * t) * (0.92 + 0.16 * vnoise(x * 1.3, y * 1.3, seed + 3));
  out[0] = base[0] * shade;
  out[1] = base[1] * shade;
  out[2] = base[2] * shade;
}

// ---------------------------------------------------------------------------------------------
// background
// ---------------------------------------------------------------------------------------------

const BACKGROUND_RGB: Record<BackgroundKind, Rgb> = {
  wood: [204, 178, 146],
  mat: [62, 122, 92],
  bench: [150, 162, 176],
  slate: [76, 78, 82],
};

function backgroundTexture(kind: BackgroundKind, x: number, y: number, seed: number): number {
  switch (kind) {
    case 'wood': {
      // grain along x: stripes whose phase wanders, plus blotches
      const wobble = 6 * vnoise(x * 0.02, y * 0.05, seed + 11);
      const grain = Math.sin((y + wobble) * 1.9) * 0.5 + Math.sin((y + wobble * 1.7) * 4.3 + 1.3) * 0.5;
      return 1 + 0.035 * grain + 0.06 * (vnoise(x * 0.03, y * 0.12, seed + 12) - 0.5) + 0.03 * (vnoise(x * 0.8, y * 2.5, seed + 13) - 0.5);
    }
    case 'mat': {
      // faint printed grid every 10 mm
      const gx = Math.abs(((x % 10) + 10) % 10 - 5);
      const gy = Math.abs(((y % 10) + 10) % 10 - 5);
      const line = Math.max(0, 1 - Math.min(5 - gx, 5 - gy) / 0.2);
      return 1 + 0.05 * line + 0.05 * (vnoise(x * 0.9, y * 0.9, seed + 21) - 0.5);
    }
    case 'bench':
      return 1 + 0.07 * (vnoise(x * 1.8, y * 1.8, seed + 31) - 0.5) + 0.05 * (vnoise(x * 0.08, y * 0.08, seed + 32) - 0.5);
    case 'slate':
      return 1 + 0.12 * (vnoise(x * 0.25, y * 0.25, seed + 41) - 0.5) + 0.08 * (vnoise(x * 2.2, y * 2.2, seed + 42) - 0.5);
  }
}

// ---------------------------------------------------------------------------------------------
// camera
// ---------------------------------------------------------------------------------------------

type V3 = [number, number, number];

function rotateAbout(v: V3, axis: V3, angle: number): V3 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const d = v[0] * axis[0] + v[1] * axis[1] + v[2] * axis[2];
  const cr: V3 = [axis[1] * v[2] - axis[2] * v[1], axis[2] * v[0] - axis[0] * v[2], axis[0] * v[1] - axis[1] * v[0]];
  return [
    v[0] * c + cr[0] * s + axis[0] * d * (1 - c),
    v[1] * c + cr[1] * s + axis[1] * d * (1 - c),
    v[2] * c + cr[2] * s + axis[2] * d * (1 - c),
  ];
}

interface Camera {
  project: (x: number, y: number, z?: number) => Vec2;
  /** ray through a pixel: point on it and its direction (z component < 0) */
  ray: (u: number, v: number) => { o: V3; d: V3 };
}

function makeCamera(spec: SceneSpec): Camera {
  const tilt = ((spec.tiltDeg ?? 0) * Math.PI) / 180;
  const axisAngle = ((spec.tiltAxisDeg ?? 0) * Math.PI) / 180;
  const axis: V3 = [Math.cos(axisAngle), Math.sin(axisAngle), 0];
  // untilted: image x = world +x, image y (down) = world -y, viewing direction = world -z
  const xc = rotateAbout([1, 0, 0], axis, tilt);
  const yc = rotateAbout([0, -1, 0], axis, tilt);
  const zc = rotateAbout([0, 0, -1], axis, tilt);
  const cu = spec.width / 2;
  const cv = spec.height / 2;
  const s = spec.pxPerMm;
  const D = spec.cameraDistanceMm;
  if (D === undefined || !Number.isFinite(D)) {
    // orthographic: scale s everywhere
    return {
      project: (x, y, z = 0) => ({
        x: cu + s * (xc[0] * x + xc[1] * y + xc[2] * z),
        y: cv + s * (yc[0] * x + yc[1] * y + yc[2] * z),
      }),
      ray: (u, v) => {
        const a = (u - cu) / s;
        const b = (v - cv) / s;
        return { o: [xc[0] * a + yc[0] * b, xc[1] * a + yc[1] * b, xc[2] * a + yc[2] * b], d: zc };
      },
    };
  }
  const f = s * D;
  const C: V3 = [-D * zc[0], -D * zc[1], -D * zc[2]];
  return {
    project: (x, y, z = 0) => {
      const px = x - C[0];
      const py = y - C[1];
      const pz = z - C[2];
      const depth = zc[0] * px + zc[1] * py + zc[2] * pz;
      return {
        x: cu + (f * (xc[0] * px + xc[1] * py + xc[2] * pz)) / depth,
        y: cv + (f * (yc[0] * px + yc[1] * py + yc[2] * pz)) / depth,
      };
    },
    ray: (u, v) => {
      const a = (u - cu) / f;
      const b = (v - cv) / f;
      return { o: C, d: [xc[0] * a + yc[0] * b + zc[0], xc[1] * a + yc[1] * b + zc[1], xc[2] * a + yc[2] * b + zc[2]] };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------------------------

const COIN_RGB: Record<CoinSpec['metal'], Rgb> = {
  brass: [186, 160, 104],
  silver: [184, 186, 182],
  copper: [172, 112, 80],
};

function gaussianBlurPlane(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  if (!(sigma > 0.05)) return src;
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const kernel = new Float32Array(2 * radius + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    kernel[i + radius] = Math.exp(-(i * i) / (2 * sigma * sigma));
    sum += kernel[i + radius]!;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] = kernel[i]! / sum;
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      let s = 0;
      for (let q = -radius; q <= radius; q++) {
        const ii = i + q < 0 ? 0 : i + q >= w ? w - 1 : i + q;
        s += src[j * w + ii]! * kernel[q + radius]!;
      }
      tmp[j * w + i] = s;
    }
  }
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      let s = 0;
      for (let q = -radius; q <= radius; q++) {
        const jj = j + q < 0 ? 0 : j + q >= h ? h - 1 : j + q;
        s += tmp[jj * w + i]! * kernel[q + radius]!;
      }
      out[j * w + i] = s;
    }
  }
  return out;
}

/** Render a scene and return the image with its ground truth. */
export function renderScene(spec: SceneSpec): Scene {
  const { width: w, height: h, pxPerMm } = spec;
  const cam = makeCamera(spec);
  const rng = makeRng(spec.seed);
  const n = w * h;
  const R = new Float32Array(n);
  const G = new Float32Array(n);
  const B = new Float32Array(n);
  const bgLin = lin(BACKGROUND_RGB[spec.background]);
  const shOff = spec.shadowOffsetMm ?? { x: 3, y: -2.5 };
  const shSoft = Math.max(0.2, spec.shadowSoftMm ?? 3);
  const shStrength = spec.shadowStrength ?? 0.4;
  const grad = spec.lightGradient ?? 0.25;
  const gradAngle = rng() * 2 * Math.PI;
  const gdx = Math.cos(gradAngle);
  const gdy = Math.sin(gradAngle);
  // a broad soft shade (somebody's arm, the phone itself)
  const shadeX = (rng() - 0.5) * (w / pxPerMm) * 0.6;
  const shadeY = (rng() - 0.5) * (h / pxPerMm) * 0.6;
  const shadeR = (0.25 + 0.2 * rng()) * (Math.max(w, h) / pxPerMm);
  const shadeDepth = 0.08 + 0.1 * rng();

  const toolSdfs = spec.tools.map((t) => toolSdf(t));
  const toolReaches = spec.tools.map((t) => toolReach(t) + 2);
  const coverages = spec.tools.map(() => new Float32Array(n));
  const coin = spec.coin;
  const coinR = coin ? coin.diameterMm / 2 : 0;
  const coinT = coin ? (coin.thicknessMm ?? 0) : 0;
  const coinContact = coin ? (coin.contactShadow ?? 0.3) : 0;
  let coinLin: Rgb = [0, 0, 0];
  if (coin) {
    const base = lin(COIN_RGB[coin.metal]);
    const k = coin.camouflage ?? 0;
    coinLin = [base[0] + (bgLin[0] - base[0]) * k, base[1] + (bgLin[1] - base[1]) * k, base[2] + (bgLin[2] - base[2]) * k];
  }
  const col: Rgb = [0, 0, 0];
  const halfDiag = Math.hypot(w, h) / 2;

  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const u = i + 0.5;
      const v = j + 0.5;
      const ray = cam.ray(u, v);
      const l0 = -ray.o[2] / ray.d[2];
      const x = ray.o[0] + l0 * ray.d[0];
      const y = ray.o[1] + l0 * ray.d[1];

      // illumination: gradient + vignette + broad shade
      const nx = (u - w / 2) / halfDiag;
      const ny = (v - h / 2) / halfDiag;
      let light = 1 + grad * (nx * gdx + ny * gdy) - 0.12 * (nx * nx + ny * ny);
      const sd = Math.hypot(x - shadeX, y - shadeY) / shadeR;
      light *= 1 - shadeDepth * Math.exp(-sd * sd * 1.5);

      // shadows cast on the table
      let shadow = 0;
      for (let t = 0; t < toolSdfs.length; t++) {
        const ts = spec.tools[t]!;
        if (Math.abs(x - shOff.x - ts.x) > toolReaches[t]! + shSoft || Math.abs(y - shOff.y - ts.y) > toolReaches[t]! + shSoft) continue;
        const d = toolSdfs[t]!(x - shOff.x, y - shOff.y);
        const m = d <= -shSoft ? 1 : d >= shSoft ? 0 : 0.5 - d / (2 * shSoft);
        if (m > shadow) shadow = m;
      }
      if (coin) {
        const d = Math.hypot(x - shOff.x * 0.5 - coin.x, y - shOff.y * 0.5 - coin.y) - coinR;
        const soft = shSoft * 0.5;
        const m = d <= -soft ? 1 : d >= soft ? 0 : 0.5 - d / (2 * soft);
        if (m > shadow) shadow = m;
      }
      const tex = backgroundTexture(spec.background, x, y, spec.seed);
      let lit = light * (1 - shStrength * shadow * shadow * (3 - 2 * shadow));
      if (coin && coinContact > 0) {
        const d = Math.hypot(x - coin.x, y - coin.y) - coinR;
        if (d > -0.5 && d < 0.8) lit *= 1 - coinContact * Math.exp(-(d * d) / (2 * 0.15 * 0.15));
      }
      let r = bgLin[0] * tex * lit;
      let g = bgLin[1] * tex * lit;
      let b = bgLin[2] * tex * lit;

      // tools (flat on the table)
      for (let t = 0; t < toolSdfs.length; t++) {
        const ts = spec.tools[t]!;
        if (Math.abs(x - ts.x) > toolReaches[t]! || Math.abs(y - ts.y) > toolReaches[t]!) continue;
        const d = toolSdfs[t]!(x, y);
        const cov = 0.5 - d * pxPerMm;
        if (cov <= 0) continue;
        const a = cov >= 1 ? 1 : cov;
        coverages[t]![j * w + i] = a;
        toolColor(ts.material, x, y, Math.max(0, -d), spec.seed + t * 101, col);
        const fade = ts.fade ?? 0;
        if (fade > 0) {
          col[0] += (bgLin[0] * tex - col[0]) * fade;
          col[1] += (bgLin[1] * tex - col[1]) * fade;
          col[2] += (bgLin[2] * tex - col[2]) * fade;
        }
        r += (col[0] * light - r) * a;
        g += (col[1] * light - g) * a;
        b += (col[2] * light - b) * a;
      }

      // coin: bottom disc (seen where the wall shows), then the top face
      if (coin) {
        const dBot = Math.hypot(x - coin.x, y - coin.y) - coinR;
        let dTop = dBot;
        let tx = x;
        let ty = y;
        if (coinT > 0) {
          // where this pixel's ray crosses the plane of the top face
          const lt = (coinT - ray.o[2]) / ray.d[2];
          tx = ray.o[0] + lt * ray.d[0];
          ty = ray.o[1] + lt * ray.d[1];
          dTop = Math.hypot(tx - coin.x, ty - coin.y) - coinR;
        }
        if (Math.min(dBot, dTop) * pxPerMm < 1.5) {
          if (coinT > 0) {
            // side wall: dark, reeded
            const covW = Math.min(1, Math.max(0, 0.5 - dBot * pxPerMm));
            if (covW > 0) {
              const ang = Math.atan2(y - coin.y, x - coin.x);
              const reed = 0.32 + 0.08 * Math.sin(ang * 90);
              r += (coinLin[0] * reed * light - r) * covW;
              g += (coinLin[1] * reed * light - g) * covW;
              b += (coinLin[2] * reed * light - b) * covW;
            }
          }
          const covT = Math.min(1, Math.max(0, 0.5 - dTop * pxPerMm));
          if (covT > 0) {
            const rr = Math.hypot(tx - coin.x, ty - coin.y) / coinR;
            // face shading: lit from one side, relief blotches, groove, bright rim
            let v2 = 0.92 + 0.1 * ((tx - coin.x) * gdx - (ty - coin.y) * gdy) / coinR;
            if (rr < 0.86) v2 *= 0.8 + 0.4 * vnoise(tx * 0.9 + 50, ty * 0.9 + 50, spec.seed + 77);
            else if (rr < 0.9) v2 *= 0.62;
            else v2 *= 1.12;
            r += (coinLin[0] * v2 * light - r) * covT;
            g += (coinLin[1] * v2 * light - g) * covT;
            b += (coinLin[2] * v2 * light - b) * covT;
          }
        }
      }
      R[j * w + i] = r;
      G[j * w + i] = g;
      B[j * w + i] = b;
    }
  }

  // optics blur (linear light), sRGB, sensor noise
  const blur = spec.blurSigma ?? 0.7;
  const Rb = gaussianBlurPlane(R, w, h, blur);
  const Gb = gaussianBlurPlane(G, w, h, blur);
  const Bb = gaussianBlurPlane(B, w, h, blur);
  const noise = spec.noiseSigma ?? 2;
  const data = new Uint8ClampedArray(n * 4);
  const gauss = (): number => {
    // Box-Muller
    const a = Math.max(1e-12, rng());
    return Math.sqrt(-2 * Math.log(a)) * Math.cos(2 * Math.PI * rng());
  };
  for (let p = 0; p < n; p++) {
    data[p * 4] = toSrgb(Rb[p]!) + noise * gauss();
    data[p * 4 + 1] = toSrgb(Gb[p]!) + noise * gauss();
    data[p * 4 + 2] = toSrgb(Bb[p]!) + noise * gauss();
    data[p * 4 + 3] = 255;
  }

  // ground truth
  let coinEllipse: EllipsePx | null = null;
  if (coin) {
    const xs: number[] = [];
    const ys: number[] = [];
    for (let k = 0; k < 360; k++) {
      const a = (k / 360) * 2 * Math.PI;
      const p = cam.project(coin.x + coinR * Math.cos(a), coin.y + coinR * Math.sin(a), coinT);
      xs.push(p.x);
      ys.push(p.y);
    }
    coinEllipse = fitEllipseDirect(xs, ys);
  }
  const tools: RenderedTool[] = spec.tools.map((t, k) => {
    let area = 0;
    const cov = coverages[k]!;
    for (let p = 0; p < n; p++) area += cov[p]!;
    return { spec: t, sdf: toolSdfs[k]!, coverage: cov, areaPx: area };
  });
  const unproject = (u: number, v: number): Vec2 => {
    const ray = cam.ray(u, v);
    const l0 = -ray.o[2] / ray.d[2];
    return { x: ray.o[0] + l0 * ray.d[0], y: ray.o[1] + l0 * ray.d[1] };
  };
  // true mm per px at the coin: along the tilt axis there is no foreshortening
  let mmPerPx = 1 / pxPerMm;
  if (coin && coinEllipse) mmPerPx = coin.diameterMm / (2 * coinEllipse.rx);
  return {
    spec,
    image: { data, width: w, height: h },
    tools,
    coinEllipse,
    mmPerPx,
    project: cam.project,
    unproject,
  };
}

/** Intersection over union of two coverage maps (values in [0, 1]). */
export function coverageIoU(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let inter = 0;
  let union = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    inter += x < y ? x : y;
    union += x > y ? x : y;
  }
  return union > 0 ? inter / union : 1;
}

/**
 * A varied scene for a seed: random background, 2 - 3 tools of mixed materials, a thick coin seen
 * through a perspective camera 280 - 500 mm away (no tilt). `overrides.width / height / pxPerMm`
 * are taken into account by the layout; everything else in `overrides` simply replaces the
 * generated value.
 */
export function randomScene(seed: number, overrides: Partial<SceneSpec> = {}): SceneSpec {
  const rng = makeRng(seed * 7919 + 13);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;
  const width = overrides.width ?? 900;
  const height = overrides.height ?? 1200;
  // the photo always spans about 140 - 175 mm across, whatever its resolution
  const pxPerMm = overrides.pxPerMm ?? (width / 900) * (5.2 + rng() * 1.2);
  const background = pick<BackgroundKind>(['wood', 'mat', 'bench', 'slate', 'wood']);
  // materials that make sense on each background (a dark tool on dark slate, or a green tool on
  // the green mat, has no contrast: nobody photographs that and expects it to work)
  const materials: Record<BackgroundKind, Material[]> = {
    wood: ['dark', 'red', 'blue', 'green', 'metal', 'orange'],
    mat: ['dark', 'red', 'yellow', 'orange', 'metal', 'blue'],
    bench: ['dark', 'red', 'yellow', 'green', 'orange'],
    slate: ['red', 'yellow', 'orange', 'metal', 'blue'],
  };
  const halfW = width / pxPerMm / 2;
  const halfH = height / pxPerMm / 2;
  // layout: tools stacked in horizontal bands in the upper part, coin in a lower corner
  const kinds: ToolKind[] = ['wrench', 'screwdriver', 'pliers', 'block', 'hexkey'];
  const tools: ToolSpec[] = [];
  const bands = [halfH * 0.62, halfH * 0.12, -halfH * 0.36];
  // centre of each tool's outline in its local frame (the reference point is not the middle)
  const localCentre: Record<ToolKind, Vec2> = {
    wrench: { x: 0, y: 0 },
    screwdriver: { x: -1.2, y: 0 },
    pliers: { x: 26, y: 0 },
    block: { x: 0, y: 0 },
    hexkey: { x: 35, y: 12 },
    disc: { x: 0, y: 0 },
  };
  const count = 2 + Math.floor(rng() * 2);
  for (let k = 0; k < count; k++) {
    // no two tools of a kind; the wide pliers never go in the band right above the coin
    const kind = pick(kinds.filter((q) => !tools.some((t) => t.kind === q) && !(k === 2 && q === 'pliers')));
    const size = Math.min(1, (halfW * 2 * 0.8) / (kind === 'pliers' ? 125 : 150));
    const rotationDeg = (rng() - 0.5) * 16 + (rng() < 0.5 ? 0 : 180);
    const c = Math.cos((rotationDeg * Math.PI) / 180);
    const sn = Math.sin((rotationDeg * Math.PI) / 180);
    const lc = localCentre[kind];
    const cx = (rng() - 0.5) * halfW * 0.2;
    const cy = bands[k]! + (rng() - 0.5) * 6;
    tools.push({
      kind,
      material: pick(materials[background]),
      x: cx - (lc.x * c - lc.y * sn) * size,
      y: cy - (lc.x * sn + lc.y * c) * size,
      rotationDeg,
      size,
      blockW: 50 + rng() * 30,
      blockH: 20 + rng() * 12,
    });
  }
  const coinSide = rng() < 0.5 ? -1 : 1;
  const coin: CoinSpec = {
    x: coinSide * halfW * (0.45 + 0.2 * rng()),
    y: -halfH * (0.72 + 0.08 * rng()),
    diameterMm: pick([26, 23.25, 24.26, 25.75, 21.25]),
    thicknessMm: 1.6 + rng() * 0.7,
    metal: pick(['brass', 'silver', 'copper'] as const),
    camouflage: background === 'wood' ? 0.3 * rng() : 0,
  };
  const shAngle = rng() * 2 * Math.PI;
  const shLen = 2 + rng() * 2.5;
  return {
    seed,
    width,
    height,
    pxPerMm,
    background,
    tools,
    coin,
    shadowOffsetMm: { x: Math.cos(shAngle) * shLen, y: Math.sin(shAngle) * shLen },
    shadowSoftMm: 1.5 + rng() * 3,
    shadowStrength: 0.25 + rng() * 0.25,
    lightGradient: 0.15 + rng() * 0.25,
    noiseSigma: 1.5 + rng() * 1.5,
    blurSigma: 0.6 + rng() * 0.3,
    cameraDistanceMm: 280 + rng() * 220,
    ...overrides,
  };
}
