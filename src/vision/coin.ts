/**
 * Coin detection: edge-based, independent of the colour segmentation (a brass coin on beige wood
 * has almost no colour contrast, but it always has an edge).
 *
 * 1. CANDIDATES (`detectEllipseCandidates`, on a small grey image): ellipse fits to Canny edge
 *    contours plus Hough circles that have an edge under most of their circumference. Rough is
 *    fine here.
 * 2. RADIAL REFINEMENT (`refineEllipse`; coarse on the working image, then at FULL resolution in
 *    a crop around the candidate). Rays are cast from the approximate centre and every sub-pixel
 *    gradient peak along each ray is recorded. Details that matter for accuracy:
 *      - the crop is converted to LINEAR light before blurring (see `collectPeaks`);
 *      - each ray's profile is averaged with its neighbours, which lifts faint ring edges out of
 *        the noise;
 *      - the gradient is taken over all three colour channels, so a pure colour edge (a grey coin
 *        on beige wood of the same lightness) counts.
 *    A coin produces several edges per ray: its outer edge, both sides of the rim, relief, and
 *    outside it the bottom of its side wall, its contact shadow and the fringe of its cast
 *    shadow. Which of them is the rim of the top face, the one true circle?
 *      a. Hypotheses. Peaks on neighbouring rays at the same radius are linked into CHAINS, each
 *         a piece of one physical edge. Every long chain seeds an outline: fit, add the chains
 *         that lie on the fit, refit (`growFromChain`). A second generator covers fragmented
 *         edges: peaks are grouped into concentric "shells" around a robustly re-centred start
 *         and a seeded RANSAC looks for ellipses inside each shell. Every seed is then converged
 *         over all peaks with a robust fit (Tukey IRLS) and a TIGHT tolerance (~0.6 px). The
 *         tight tolerance is what exposes "blends": a free ellipse can otherwise run along the
 *         outer edge on most of the circle and along the inner edge of the rim where the outer
 *         edge is invisible (bright rim on a bright table), 3 px off, with full support.
 *         (Relief rings cannot serve as a guide to the outer edge: they are shading boundaries
 *         and sit up to 2 % of the radius off-centre, depending on the light.)
 *      b. Choice: the OUTERMOST closed ring of the coin wins, however faint its edge.
 *         - "Closed" = an edge on at least half of the rays, spread over more than half of the
 *           circle, counted with a loose tolerance (a faint or half-merged edge is located less
 *           precisely on each ray).
 *         - The walk starts at the ANCHOR, the most reliable ring (well supported and tight),
 *           whichever edge of the coin that is. Shells outside it are searched once more with
 *           the loose tolerance; this is what finds a rim barely lighter than the table.
 *         - Hypotheses within 3.5 % of the radius of each other describe the same edge
 *           neighbourhood; the most reliable one represents it.
 *         - Going outwards, a ring is taken only if it encloses the previous one and shares the
 *           anchor's centre: the rings of a coin's face are nested and concentric, an outline
 *           that includes the cast shadow is neither.
 *         - If another ring-like edge lies just outside the result and is not explained as wall
 *           or shadow, the result is marked AMBIGUOUS (the score is then capped below 0.5).
 *         The session repeats the search around the result while it moves, and once more around
 *         a 10 % larger start, so that a search which began on an inner ring still gets to see
 *         the outer edge (`refineFine` in session.ts).
 *      c. Fringes (`preferInner`). A thick coin shows a sliver of its side wall on the side
 *         facing the image centre, has a thin dark contact shadow at its foot and a cast shadow
 *         beside it; each adds an edge just OUTSIDE the rim of the top face. An outer outline is
 *         not taken (and the anchor is left for an inner ring) when the narrow band between
 *         them is darker than both of its neighbours (wall, contact shadow, shadow boundary), or
 *         darker than the coin next to a complete inner ring (cast shadow), or when the outer
 *         outline is the inner one plus a one-sided bulge that is large or faces the image
 *         centre. The inner outline must be about as complete as the outer one for this: the
 *         edge of a coin next to its own shadow is a strong one, whereas a mix of the outline
 *         with some ring on the coin's face is not.
 *      d. Polish: geometric (radial-distance) least squares on the supporting edge points.
 * 3. SCORE (`scoreCoin`): support around the circumference, residual, roundness, size,
 *    resolution and (for automatic detection) isolation: a coin lies on bare table, whereas a
 *    pivot bolt, a socket or the ring end of a wrench is part of a bigger object. Below 0.5 the
 *    ring is a guess that the user is asked to check; an ambiguous outline and a coin of 120 px
 *    across or less always are.
 *
 * KNOWN LIMITS
 *  - Where the rim has no contrast against the table the outer edge is simply not there. The fit
 *    then rests on the remaining arcs; below about half of the circumference an inner ring can
 *    win (several percent too small) and the score drops accordingly.
 *  - Edges closer together than about 2.5 px merge into one gradient peak. For a small coin
 *    (under ~190 px across) the rim, a bevel line just inside it and the contact shadow / wall
 *    just outside it merge, and the fit lands up to 1 - 1.5 px off (1 - 2 % at that size, a few
 *    tenths of a percent on a 12 MP photo); a rim only 2 - 3 px wide that is as bright as the
 *    table leaves no outer edge at all and the fit sits on the rim's INNER edge (7 - 9 % small).
 *    Neither can be told from the data, which is why small coins are scored as guesses.
 *  - The search is local and several self-consistent outlines can coexist around a real coin;
 *    different starts occasionally settle on outlines that differ by a pixel in one axis.
 */
import type { CoinCandidate, EllipsePx, Vec2 } from '@/core/types';
import type { OpenCv } from '@/core/wasm/loadOpenCv';
import { ellipseRadiusAt, fitEllipseDirect, fitEllipseRobust, normalizeEllipse, radialDistanceFn } from './ellipse';
import { MatPool } from './work';

/** Interleaved 8-bit image (3 = RGB or 4 = RGBA channels). */
export interface PixelSource {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
  channels: 3 | 4;
}

export interface RefineOptions {
  /** Search range along each ray, as fractions of the start radius. */
  tMin: number;
  tMax: number;
  /** Tight inlier tolerance as a fraction of the radius ... */
  tol: number;
  /** ... but at least this many px. */
  minTolPx: number;
  /** Half-width of a shell when grouping peaks (fraction of the radius; at least 1.5 px). */
  guideTol: number;
  /** RANSAC samples per shell (default 30; 0 disables the RANSAC generator). */
  samples?: number;
  /** How many shells the RANSAC generator examines (default 4). */
  maxShells?: number;
  /** How many of the longest edge chains seed a hypothesis (default 10). */
  maxSeeds?: number;
  /** Upper limit for the number of rays (default 720; one ray per ~1.25 px of circumference). */
  maxRays?: number;
  /** Gaussian blur sigma in px; default depends on the radius. */
  blurSigma?: number;
  /** Image centre (principal point) in the same px frame; enables the side-wall rule. */
  imageCentre?: Vec2;
  /** Receives every gradient peak and whether it supports the final ellipse (debug overlays). */
  debugPeaks?: { x: number; y: number; g: number; used: boolean }[];
  /** Receives every outline hypothesis that was considered (debugging). */
  debugHypotheses?: { ellipse: EllipsePx; support: number; sectors: number; rms: number; /** support with the loose tolerance, -1 if never needed */ looseSupport: number }[];
}

export interface RefineResult {
  ellipse: EllipsePx;
  /** Fraction (0..1) of the rays on which an edge was found on the ellipse. */
  support: number;
  /** Fraction (0..1) of the rays that stay inside the image over the search range. */
  coverage: number;
  /** RMS radial residual of the supporting edge points, px. */
  rms: number;
  /** Mean gradient magnitude of the supporting edge points (8-bit levels per px). */
  strength: number;
  /** How many of the 12 thirty-degree sectors of the circumference carry the edge. */
  sectors: number;
  /** False if no shell qualified as a closed outline and the best partial one was used. */
  closed: boolean;
  /**
   * True if another ring-like edge lies a little outside the result and could not be ruled out
   * as the coin's real outline (nor confirmed). The result may be an inner ring: low confidence.
   */
  ambiguous: boolean;
}

interface Peaks {
  n: number;
  x: Float64Array;
  y: Float64Array;
  /** gradient magnitude along the ray */
  g: Float64Array;
  /** unit edge normal (direction of the 2D luminance gradient) */
  nx: Float64Array;
  ny: Float64Array;
  ray: Int32Array;
  /** distance from the ray origin (the start centre) */
  r: Float64Array;
  /** 1 = a soft edge (clearly wider than the sharp edges in this crop): shadow penumbra */
  soft: Uint8Array;
  rayCount: number;
  rayValid: Uint8Array;
  /** per ray: linear-light luminance (sum of channels) at radius rayR0 + q * rayStep, q < rayLen */
  lum: Float32Array;
  lumStride: number;
  rayR0: Float64Array;
  rayLen: Int32Array;
  rayStep: number;
  /** ray origin */
  ox: number;
  oy: number;
}

/** sRGB byte -> linear light, scaled back to 0..255. */
const SRGB_TO_LINEAR_255 = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LINEAR_255[i] = 255 * (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
}

/** Sample gradient peaks along rays from the ellipse centre. Coordinates: pixel-corner convention. */
/**
 * The rays are sampled this much (x the start radius) beyond the search range. No edges are
 * looked for there; the extra rings only serve the noise estimate (and the brightness just
 * outside an outline), see `collectPeaks`.
 */
const NOISE_EXT = 0.15;

function collectPeaks(cv: OpenCv, src: PixelSource, e: EllipsePx, opts: RefineOptions): Peaks | null {
  const reach = e.rx * (opts.tMax + NOISE_EXT) + 4;
  const x0 = Math.max(0, Math.floor(e.cx - reach));
  const y0 = Math.max(0, Math.floor(e.cy - reach));
  const x1 = Math.min(src.width, Math.ceil(e.cx + reach));
  const y1 = Math.min(src.height, Math.ceil(e.cy + reach));
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (cw < 8 || ch < 8) return null;
  // Blurred float crop, 3 channels, in LINEAR light (scaled to 0..255). Optical blur happens
  // before the camera's gamma, so only in linear light is the steepest point of a blurred edge at
  // the true edge; in gamma-encoded values it sits ~0.3 px towards the dark side of a
  // high-contrast edge, which would make a bright coin on a dark table look 0.3 - 0.5 % too big.
  const crop = new Float32Array(cw * ch * 3);
  const sc = src.channels;
  const LUT = SRGB_TO_LINEAR_255;
  for (let j = 0; j < ch; j++) {
    let so = ((y0 + j) * src.width + x0) * sc;
    let o = j * cw * 3;
    for (let i = 0; i < cw; i++) {
      crop[o] = LUT[src.data[so]!]!;
      crop[o + 1] = LUT[src.data[so + 1]!]!;
      crop[o + 2] = LUT[src.data[so + 2]!]!;
      o += 3;
      so += sc;
    }
  }
  const sigma = opts.blurSigma ?? Math.min(2.5, Math.max(1.0, e.rx / 90));
  let blurred: Float32Array;
  const pool = new MatPool();
  try {
    const m = pool.add(cv.matFromArray(ch, cw, cv.CV_32FC3, crop));
    cv.GaussianBlur(m, m, new cv.Size(0, 0), sigma, sigma, cv.BORDER_REPLICATE);
    blurred = new Float32Array(m.data32F);
  } finally {
    pool.free();
  }
  /** bilinear luminance (sum of channels) at array coordinates; caller guarantees the range */
  const lum = (fx: number, fy: number): number => {
    const xi = Math.floor(fx);
    const yi = Math.floor(fy);
    const tx = fx - xi;
    const ty = fy - yi;
    const o = (yi * cw + xi) * 3;
    const o2 = o + cw * 3;
    const a = blurred[o]! + blurred[o + 1]! + blurred[o + 2]!;
    const b = blurred[o + 3]! + blurred[o + 4]! + blurred[o + 5]!;
    const c = blurred[o2]! + blurred[o2 + 1]! + blurred[o2 + 2]!;
    const d = blurred[o2 + 3]! + blurred[o2 + 4]! + blurred[o2 + 5]!;
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  };

  const rayCount = Math.min(opts.maxRays ?? 720, Math.max(120, Math.round((2 * Math.PI * e.rx) / 1.25)));
  const step = 0.5;
  const maxSamples = Math.ceil((e.rx * (opts.tMax + NOISE_EXT) - e.ry * opts.tMin) / step) + 3;
  // pass 1: sample every ray's profile. Sample s of ray k lies at the radius (tMin + s * dt) times
  // the start ellipse's radius in that direction, so equal s = equal "ring" on neighbouring rays.
  const stride = maxSamples * 3;
  const profiles = new Float32Array(rayCount * stride);
  const counts = new Int32Array(rayCount);
  /** per ray: number of samples inside the search range (the rest is the noise extension) */
  const coreCounts = new Int32Array(rayCount);
  const rayR0 = new Float64Array(rayCount);
  const rayUx = new Float64Array(rayCount);
  const rayUy = new Float64Array(rayCount);
  const rayValid = new Uint8Array(rayCount);
  const lumProf = new Float32Array(rayCount * maxSamples);
  for (let k = 0; k < rayCount; k++) {
    const th = (k / rayCount) * 2 * Math.PI;
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const re = ellipseRadiusAt(e, th);
    const r0 = re * opts.tMin;
    const r1 = re * opts.tMax;
    rayR0[k] = r0;
    rayUx[k] = ux;
    rayUy[k] = uy;
    const wantCore = Math.floor((r1 - r0) / step) + 1;
    const want = Math.min(maxSamples, Math.floor((re * (opts.tMax + NOISE_EXT) - r0) / step) + 1);
    const base = k * stride;
    let count = 0;
    for (let q = 0; q < want; q++) {
      const r = r0 + q * step;
      // array coordinates of the sample (pixel centres at integer indices)
      const fx = e.cx + ux * r - 0.5 - x0;
      const fy = e.cy + uy * r - 0.5 - y0;
      if (fx < 1 || fy < 1 || fx > cw - 2.001 || fy > ch - 2.001) break;
      const xi = Math.floor(fx);
      const yi = Math.floor(fy);
      const tx = fx - xi;
      const ty = fy - yi;
      const o = (yi * cw + xi) * 3;
      const o2 = o + cw * 3;
      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;
      for (let c = 0; c < 3; c++) {
        profiles[base + q * 3 + c] =
          blurred[o + c]! * w00 + blurred[o + 3 + c]! * w10 + blurred[o2 + c]! * w01 + blurred[o2 + 3 + c]! * w11;
      }
      count++;
    }
    counts[k] = count;
    const core = Math.min(count, wantCore);
    coreCounts[k] = core;
    rayValid[k] = core >= 0.6 * wantCore && core >= 5 ? 1 : 0;
    for (let q = 0; q < count; q++) {
      lumProf[k * maxSamples + q] = profiles[base + q * 3]! + profiles[base + q * 3 + 1]! + profiles[base + q * 3 + 2]!;
    }
  }
  // pass 2: gradient along each ray of the profile averaged with its neighbours (weights 1 2 3 2
  // 1). A ring edge is coherent from ray to ray while noise and relief are not, so this more than
  // halves the noise and lets faint outer edges (a rim barely lighter than the table) through.
  const TAN = [1, 2, 3, 2, 1];
  const grad = new Float32Array(maxSamples);
  const rays: { r0: number; count: number; g: Float32Array; ux: number; uy: number }[] = [];
  const sm = new Float32Array(stride);
  for (let k = 0; k < rayCount; k++) {
    if (!rayValid[k]) {
      rays.push({ r0: rayR0[k]!, count: 0, g: new Float32Array(0), ux: rayUx[k]!, uy: rayUy[k]! });
      continue;
    }
    let count = counts[k]!;
    sm.fill(0, 0, count * 3);
    let wsum = 0;
    for (let d = -2; d <= 2; d++) {
      const k2 = (k + d + rayCount) % rayCount;
      if (!rayValid[k2]) continue;
      const wgt = TAN[d + 2]!;
      if (counts[k2]! < count) count = counts[k2]!;
      const base = k2 * stride;
      const lim = counts[k]! * 3;
      for (let q = 0; q < lim; q++) sm[q] = sm[q]! + wgt * profiles[base + q]!;
      wsum += wgt;
    }
    const inv = 1 / wsum;
    grad[0] = 0;
    grad[count - 1] = 0;
    for (let q = 1; q < count - 1; q++) {
      const d0 = (sm[(q + 1) * 3]! - sm[(q - 1) * 3]!) * inv;
      const d1 = (sm[(q + 1) * 3 + 1]! - sm[(q - 1) * 3 + 1]!) * inv;
      const d2 = (sm[(q + 1) * 3 + 2]! - sm[(q - 1) * 3 + 2]!) * inv;
      // per-channel RMS so that a grey edge of contrast c gives c / px
      grad[q] = Math.sqrt((d0 * d0 + d1 * d1 + d2 * d2) / 3) / (2 * step);
    }
    const g = grad.slice(0, count);
    rays.push({ r0: rayR0[k]!, count, g, ux: rayUx[k]!, uy: rayUy[k]! });
  }
  // Noise floor. Around a coin most of the search range can lie on real edges (rim, groove,
  // wall, shadow), and how much depends on where the search happens to start: any statistic
  // over ALL samples (median, a low percentile) then moves with the start and can swallow a
  // faint outer edge. Instead take the typical gradient ring by ring (same sample index on every
  // ray) and use the quietest rings: a ring on bare table or on the flat part of the coin shows
  // pure noise, whatever else is in range. On a small coin the search range (+-15 % of the
  // radius, a few px) may contain no quiet ring at all, which is why the rays extend a little
  // further out than the search does.
  const ringMedians: number[] = [];
  {
    let maxCount = 0;
    let validRays = 0;
    for (let k = 0; k < rayCount; k++) {
      if (!rayValid[k]) continue;
      validRays++;
      if (rays[k]!.count > maxCount) maxCount = rays[k]!.count;
    }
    if (validRays < 12 || maxCount < 6) return null;
    const ring = new Float32Array(validRays);
    for (let q = 1; q < maxCount - 1; q += 2) {
      let n = 0;
      for (let k = 0; k < rayCount; k++) if (rayValid[k] && q < rays[k]!.count - 1) ring[n++] = rays[k]!.g[q]!;
      if (n < 12 || n < 0.5 * validRays) continue;
      const part = ring.subarray(0, n);
      part.sort();
      ringMedians.push(part[Math.floor(n * 0.75)]!);
    }
  }
  if (ringMedians.length < 3) return null;
  ringMedians.sort((p, q) => p - q);
  // (Upper quartile rather than median of each ring: on a textured table (wood grain) the
  // gradient has a long tail that a median does not see, and the floor must clear it. For plain
  // sensor noise the two are equivalent: quartile = 1.32 x median, so this is 3 x the median.)
  const noise = ringMedians[Math.floor(ringMedians.length * 0.1)]!;
  const gMin = Math.max(0.6, 2.27 * noise);

  const px: number[] = [];
  const py: number[] = [];
  const pg: number[] = [];
  const pnx: number[] = [];
  const pny: number[] = [];
  const pr: number[] = [];
  const prad: number[] = [];
  const pwid: number[] = [];
  for (let k = 0; k < rayCount; k++) {
    const ray = rays[k]!;
    const g = ray.g;
    const sEnd = Math.min(ray.count - 1, coreCounts[k]! - 1);
    for (let s = 1; s < sEnd; s++) {
      const v = g[s]!;
      if (v < gMin || v <= g[s - 1]! || v < g[s + 1]!) continue;
      // parabolic sub-sample peak position
      const denom = g[s - 1]! - 2 * v + g[s + 1]!;
      let ds = denom < 0 ? (0.5 * (g[s - 1]! - g[s + 1]!)) / denom : 0;
      ds = ds < -0.5 ? -0.5 : ds > 0.5 ? 0.5 : ds;
      const r = ray.r0 + (s + ds) * step;
      const x = e.cx + ray.ux * r;
      const y = e.cy + ray.uy * r;
      // 2D luminance gradient at the peak -> edge normal
      const fx = Math.min(cw - 2.001, Math.max(1, x - 0.5 - x0));
      const fy = Math.min(ch - 2.001, Math.max(1, y - 0.5 - y0));
      let gx = lum(Math.min(cw - 1.001, fx + 1), fy) - lum(fx - 1, fy);
      let gy = lum(fx, Math.min(ch - 1.001, fy + 1)) - lum(fx, fy - 1);
      const gn = Math.hypot(gx, gy);
      if (gn > 1e-6) {
        gx /= gn;
        gy /= gn;
      } else {
        gx = ray.ux;
        gy = ray.uy;
      }
      px.push(x);
      py.push(y);
      pg.push(v);
      pnx.push(gx);
      pny.push(gy);
      pr.push(k);
      prad.push(r);
      // Edge width (sigma of a Gaussian-blurred step, px) from the curvature of the peak,
      // measured over +-1.5 px; Infinity when the peak is too flat to tell. (A half-maximum
      // width would be more robust against noise ripples, but the rim of a coin sits within a
      // few px of the wall and contact-shadow edges, so its flanks never drop to half.)
      let width = Infinity;
      if (s >= 3 && s + 3 < ray.count) {
        const span = 3 * step;
        const curv = (g[s - 3]! - 2 * v + g[s + 3]!) / (span * span);
        if (curv < 0) width = Math.sqrt(v / -curv);
      }
      pwid.push(width);
    }
  }
  // "Soft" = clearly wider than this crop's sharp edges (their lower quartile is the reference,
  // so a generally blurry photo is not penalised). Shadow penumbrae are soft; rims are not.
  const strong: number[] = [];
  for (let i = 0; i < pwid.length; i++) if (pg[i]! >= 2 * gMin && Number.isFinite(pwid[i]!)) strong.push(pwid[i]!);
  strong.sort((p, q) => p - q);
  const refWidth = strong.length >= 8 ? strong[Math.floor(strong.length * 0.25)]! : Math.hypot(sigma, 0.8);
  const softLimit = 1.6 * refWidth + 0.3;
  const soft = new Uint8Array(pwid.length);
  for (let i = 0; i < pwid.length; i++) soft[i] = pwid[i]! > softLimit ? 1 : 0;
  return {
    n: px.length,
    x: Float64Array.from(px),
    y: Float64Array.from(py),
    g: Float64Array.from(pg),
    nx: Float64Array.from(pnx),
    ny: Float64Array.from(pny),
    ray: Int32Array.from(pr),
    r: Float64Array.from(prad),
    soft,
    rayCount,
    rayValid,
    lum: lumProf,
    lumStride: maxSamples,
    rayR0,
    rayLen: counts,
    rayStep: step,
    ox: e.cx,
    oy: e.cy,
  };
}

/** Luminance on ray k at radius r (NaN outside the sampled range). */
function lumAt(peaks: Peaks, k: number, r: number): number {
  const q = Math.round((r - peaks.rayR0[k]!) / peaks.rayStep);
  if (q < 0 || q >= peaks.rayLen[k]!) return NaN;
  return peaks.lum[k * peaks.lumStride + q]!;
}

function validRayCount(peaks: Peaks): number {
  let v = 0;
  for (let k = 0; k < peaks.rayCount; k++) v += peaks.rayValid[k]!;
  return v;
}

/**
 * Common centre of concentric rings: robust least-squares intersection of the edge normals.
 * The tolerance shrinks step by step (graduated robustness), so relief, wood grain and stray
 * edges, whose normals pass far from the centre, drop out.
 */
function estimateCentre(peaks: Peaks, cx0: number, cy0: number, R: number): { cx: number; cy: number } {
  let cx = cx0;
  let cy = cy0;
  let gCap = 0;
  {
    const sorted = Float64Array.from(peaks.g).sort();
    gCap = sorted[Math.floor(sorted.length * 0.75)] ?? 1;
  }
  const scales = [0.35 * R, 0.2 * R, 0.1 * R, 0.05 * R, Math.max(1.5, 0.03 * R)];
  for (const scale of scales) {
    for (let iter = 0; iter < 2; iter++) {
      let a11 = 0;
      let a12 = 0;
      let a22 = 0;
      let b1 = 0;
      let b2 = 0;
      for (let i = 0; i < peaks.n; i++) {
        // tangent of the edge; distance from the centre to the normal line = (c - p) . t
        const tx = -peaks.ny[i]!;
        const ty = peaks.nx[i]!;
        const d = (cx - peaks.x[i]!) * tx + (cy - peaks.y[i]!) * ty;
        const u = d / scale;
        if (u <= -1 || u >= 1) continue;
        const w = Math.min(peaks.g[i]!, gCap) * (1 - u * u) * (1 - u * u);
        const tp = tx * peaks.x[i]! + ty * peaks.y[i]!;
        a11 += w * tx * tx;
        a12 += w * tx * ty;
        a22 += w * ty * ty;
        b1 += w * tx * tp;
        b2 += w * ty * tp;
      }
      const det = a11 * a22 - a12 * a12;
      if (!(det > 1e-9 * (a11 + a22) * (a11 + a22)) || !(a11 + a22 > 0)) return { cx, cy };
      const nx = (b1 * a22 - b2 * a12) / det;
      const ny = (a11 * b2 - a12 * b1) / det;
      if (!Number.isFinite(nx + ny) || Math.hypot(nx - cx0, ny - cy0) > 0.8 * R) return { cx, cy };
      cx = nx;
      cy = ny;
    }
  }
  return { cx, cy };
}

const BIN = 0.5; // px

/** Number of RAYS with a peak within +-`win` px of each radial-offset bin. */
function shellHistogram(peaks: Peaks, offsets: Float64Array, dMin: number, dMax: number, win: number): Int32Array {
  const bins = Math.max(1, Math.ceil((dMax - dMin) / BIN) + 1);
  const counts = new Int32Array(bins);
  const last = new Int32Array(bins).fill(-1);
  const half = Math.max(0, Math.round(win / BIN));
  for (let i = 0; i < peaks.n; i++) {
    const b = Math.round((offsets[i]! - dMin) / BIN);
    if (b < -half || b >= bins + half) continue;
    const k = peaks.ray[i]!;
    const lo = b - half < 0 ? 0 : b - half;
    const hi = b + half >= bins ? bins - 1 : b + half;
    for (let q = lo; q <= hi; q++) {
      if (last[q] !== k) {
        last[q] = k;
        counts[q] = counts[q]! + 1;
      }
    }
  }
  return counts;
}

/** Local maxima of a histogram, strongest first, at least `minSep` bins apart. */
function histogramMaxima(counts: Int32Array, minCount: number, minSep: number, limit: number): number[] {
  const idx: number[] = [];
  for (let b = 0; b < counts.length; b++) {
    const c = counts[b]!;
    if (c < minCount) continue;
    const left = b > 0 ? counts[b - 1]! : -1;
    const right = b + 1 < counts.length ? counts[b + 1]! : -1;
    if (c > left && c >= right) {
      let e = b;
      while (e + 1 < counts.length && counts[e + 1]! === c) e++;
      idx.push(Math.round((b + e) / 2));
      b = e;
    }
  }
  idx.sort((p, q) => counts[q]! - counts[p]! || q - p);
  const out: number[] = [];
  for (const b of idx) {
    if (out.every((o) => Math.abs(o - b) >= minSep)) out.push(b);
    if (out.length >= limit) break;
  }
  return out;
}

function offsetsFrom(peaks: Peaks, e: EllipsePx, out?: Float64Array): Float64Array {
  const o = out ?? new Float64Array(peaks.n);
  const d = radialDistanceFn(e);
  for (let i = 0; i < peaks.n; i++) o[i] = d(peaks.x[i]!, peaks.y[i]!);
  return o;
}

/** Per ray, the peak whose value is nearest to `target` within `tol` (-1 = none). */
function pickNearest(peaks: Peaks, values: Float64Array, target: number, tol: number): Int32Array {
  const pick = new Int32Array(peaks.rayCount).fill(-1);
  const best = new Float64Array(peaks.rayCount).fill(Infinity);
  for (let i = 0; i < peaks.n; i++) {
    const d = Math.abs(values[i]! - target);
    if (d > tol) continue;
    const k = peaks.ray[i]!;
    if (d < best[k]!) {
      best[k] = d;
      pick[k] = i;
    }
  }
  return pick;
}

const SECTORS = 12;

interface Support {
  /** per ray: index of the supporting peak, or -1 */
  pick: Int32Array;
  count: number;
  /** count / valid rays */
  support: number;
  /** how many of the 12 thirty-degree sectors are at least 40 % supported */
  sectors: number;
  rms: number;
  strength: number;
  /** fraction of the supporting edges that are soft (see `Peaks.soft`) */
  softFraction: number;
}

/** Edge support of an ellipse: rays with a peak within `tol` px of it. */
function supportOf(peaks: Peaks, e: EllipsePx, tol: number, scratch?: Float64Array): Support {
  const off = offsetsFrom(peaks, e, scratch);
  const pick = pickNearest(peaks, off, 0, tol);
  let count = 0;
  let ss = 0;
  let sg = 0;
  let softCount = 0;
  const secHit = new Int32Array(SECTORS);
  const secAll = new Int32Array(SECTORS);
  let valid = 0;
  for (let k = 0; k < peaks.rayCount; k++) {
    if (!peaks.rayValid[k]) continue;
    valid++;
    const sec = Math.min(SECTORS - 1, Math.floor((k / peaks.rayCount) * SECTORS));
    secAll[sec] = secAll[sec]! + 1;
    const i = pick[k]!;
    if (i < 0) continue;
    secHit[sec] = secHit[sec]! + 1;
    count++;
    ss += off[i]! * off[i]!;
    sg += peaks.g[i]!;
    softCount += peaks.soft[i]!;
  }
  let sectors = 0;
  for (let q = 0; q < SECTORS; q++) if (secAll[q]! > 0 && secHit[q]! >= 0.4 * secAll[q]!) sectors++;
  return {
    pick,
    count,
    support: valid > 0 ? count / valid : 0,
    sectors,
    rms: count > 0 ? Math.sqrt(ss / count) : Infinity,
    strength: count > 0 ? sg / count : 0,
    softFraction: count > 0 ? softCount / count : 0,
  };
}

function fitPicked(peaks: Peaks, pick: Int32Array, polish: boolean): EllipsePx | null {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let k = 0; k < peaks.rayCount; k++) {
    const i = pick[k]!;
    if (i < 0) continue;
    xs.push(peaks.x[i]!);
    ys.push(peaks.y[i]!);
  }
  if (xs.length < 12) return null;
  const fit = fitEllipseRobust(xs, ys, { minSigma: 0.25, maxSigma: 1.5, iterations: 4, polish });
  return fit ? fit.ellipse : null;
}

function sane(e: EllipsePx | null, ref: EllipsePx, opts: RefineOptions): e is EllipsePx {
  if (!e) return false;
  if (!Number.isFinite(e.cx + e.cy + e.rx + e.ry + e.angleRad)) return false;
  if (e.ry / e.rx < 0.5) return false;
  if (e.rx > ref.rx * opts.tMax * 1.1 || e.ry < ref.ry * opts.tMin * 0.8) return false;
  if (Math.hypot(e.cx - ref.cx, e.cy - ref.cy) > ref.rx * 0.8) return false;
  return true;
}

/** Small deterministic PRNG (mulberry32): the detection must give identical results every run. */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * RANSAC inside one shell selection (at most one peak per ray): fit ellipses to small, angularly
 * spread subsets and keep the ones that the most selected peaks agree with to within `tight` px.
 * This is what separates a true outline from a "blend" that runs along one edge on part of the
 * circle and along a neighbouring edge on the rest.
 */
function ransacShell(
  peaks: Peaks,
  pick: Int32Array,
  tight: number,
  samples: number,
  rng: () => number,
  ref: EllipsePx,
  opts: RefineOptions,
): EllipsePx[] {
  const GROUPS = 6;
  const groups: number[][] = Array.from({ length: GROUPS }, () => []);
  const sel: number[] = [];
  for (let k = 0; k < peaks.rayCount; k++) {
    const i = pick[k]!;
    if (i < 0) continue;
    sel.push(i);
    groups[Math.min(GROUPS - 1, Math.floor((k / peaks.rayCount) * GROUPS))]!.push(i);
  }
  const filled = groups.filter((g) => g.length > 0);
  if (sel.length < 12 || filled.length < 4) return [];
  const xs = new Float64Array(6);
  const ys = new Float64Array(6);
  const found: { e: EllipsePx; count: number }[] = [];
  for (let s = 0; s < samples; s++) {
    // one random peak from each angular group; top up from random groups when some are empty
    for (let j = 0; j < 6; j++) {
      const g = j < filled.length ? filled[j]! : filled[Math.floor(rng() * filled.length)]!;
      const i = g[Math.floor(rng() * g.length)]!;
      xs[j] = peaks.x[i]!;
      ys[j] = peaks.y[i]!;
    }
    const e = fitEllipseDirect(xs, ys);
    if (!sane(e, ref, opts)) continue;
    let count = 0;
    const d = radialDistanceFn(e);
    for (const i of sel) if (Math.abs(d(peaks.x[i]!, peaks.y[i]!)) <= tight) count++;
    if (count < 0.35 * sel.length) continue;
    found.push({ e, count });
  }
  found.sort((p, q) => q.count - p.count);
  // best few that are genuinely different
  const out: EllipsePx[] = [];
  for (const f of found) {
    if (out.some((o) => sameEllipse(o, f.e, 0.012))) continue;
    out.push(f.e);
    if (out.length >= 3) break;
  }
  return out;
}

interface Hypothesis {
  e: EllipsePx;
  /** support within the tight tolerance (precision) */
  s: Support;
  /** support within the loose tolerance (is there an edge at all); filled in before the choice */
  l?: Support;
}

interface Chain {
  /** peak indices, one per ray, in ray order */
  idx: number[];
}

/**
 * Link peaks on neighbouring rays that lie at (nearly) the same radius into chains. A chain is a
 * piece of ONE physical edge, so hypotheses built from whole chains cannot mix two edges within
 * an arc.
 */
function buildChains(peaks: Peaks, linkTol: number, minLen: number): Chain[] {
  const first = new Int32Array(peaks.rayCount + 1);
  // peaks are stored ray by ray in increasing radius
  {
    let i = 0;
    for (let k = 0; k < peaks.rayCount; k++) {
      first[k] = i;
      while (i < peaks.n && peaks.ray[i] === k) i++;
    }
    first[peaks.rayCount] = peaks.n;
  }
  const next = new Int32Array(peaks.n).fill(-1);
  const hasPrev = new Uint8Array(peaks.n);
  const nearestOn = (i: number, k: number): number => {
    let best = -1;
    let bestD = linkTol;
    for (let j = first[k]!; j < first[k + 1]!; j++) {
      const d = Math.abs(peaks.r[j]! - peaks.r[i]!);
      if (d <= bestD) {
        bestD = d;
        best = j;
      }
    }
    return best;
  };
  for (let k = 0; k < peaks.rayCount; k++) {
    for (let i = first[k]!; i < first[k + 1]!; i++) {
      // the next ray, or the one after it when the edge skips a ray
      for (let step = 1; step <= 2; step++) {
        const k2 = (k + step) % peaks.rayCount;
        const j = nearestOn(i, k2);
        if (j < 0 || hasPrev[j]) continue;
        // mutual: i must be the nearest peak of its ray for j as well
        if (nearestOn(j, k) !== i) continue;
        next[i] = j;
        hasPrev[j] = 1;
        break;
      }
    }
  }
  const chains: Chain[] = [];
  const seen = new Uint8Array(peaks.n);
  const walk = (start: number): void => {
    const idx: number[] = [];
    let i = start;
    while (i >= 0 && !seen[i]) {
      seen[i] = 1;
      idx.push(i);
      i = next[i]!;
    }
    if (idx.length >= minLen) chains.push({ idx });
  };
  for (let i = 0; i < peaks.n; i++) if (!hasPrev[i]) walk(i);
  for (let i = 0; i < peaks.n; i++) if (!seen[i]) walk(i); // closed rings have no start
  chains.sort((p, q) => q.idx.length - p.idx.length || p.idx[0]! - q.idx[0]!);
  return chains;
}

/**
 * Least-squares fit of an ellipse with a PRESCRIBED axis ratio and orientation (3 unknowns:
 * centre and size). Stable on short arcs, where a free ellipse fit is not.
 */
function fitSimilar(xs: number[], ys: number[], q: number, angle: number): EllipsePx | null {
  const n = xs.length;
  if (n < 5) return null;
  const ca = Math.cos(angle);
  const sa = Math.sin(angle);
  // in (u, v / q) coordinates the ellipse is a circle: algebraic circle fit, centred data
  let mu = 0;
  let mv = 0;
  const us = new Float64Array(n);
  const vs = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    us[i] = xs[i]! * ca + ys[i]! * sa;
    vs[i] = (-xs[i]! * sa + ys[i]! * ca) / q;
    mu += us[i]!;
    mv += vs[i]!;
  }
  mu /= n;
  mv /= n;
  let suu = 0;
  let suv = 0;
  let svv = 0;
  let suz = 0;
  let svz = 0;
  let sz = 0;
  for (let i = 0; i < n; i++) {
    const u = us[i]! - mu;
    const v = vs[i]! - mv;
    const z = u * u + v * v;
    suu += u * u;
    suv += u * v;
    svv += v * v;
    suz += u * z;
    svz += v * z;
    sz += z;
  }
  const det = suu * svv - suv * suv;
  if (!(Math.abs(det) > 1e-9 * (suu + svv) * (suu + svv))) return null;
  const uc = (suz * svv - svz * suv) / (2 * det);
  const vc = (suu * svz - suv * suz) / (2 * det);
  const r2 = uc * uc + vc * vc + sz / n;
  if (!(r2 > 0)) return null;
  const cu = uc + mu;
  const cv = (vc + mv) * q;
  const r = Math.sqrt(r2);
  return normalizeEllipse({ cx: cu * ca - cv * sa, cy: cu * sa + cv * ca, rx: r, ry: r * q, angleRad: angle });
}

/**
 * Grow an outline hypothesis from one seed chain: fit, add every other chain that lies on the
 * fit and does not run alongside a chain that is already in, refit, repeat. While less than
 * ~150 degrees are covered the fit keeps the start's shape (ratio, orientation) and only solves
 * for centre and size; after that it is a free ellipse.
 */
function growFromChain(
  peaks: Peaks,
  chains: Chain[],
  seed: number,
  shape: EllipsePx,
  tight: number,
  ref: EllipsePx,
  opts: RefineOptions,
): EllipsePx | null {
  const member = new Uint8Array(chains.length);
  member[seed] = 1;
  const rayUsed = new Uint8Array(peaks.rayCount);
  let e: EllipsePx | null = null;
  for (let iter = 0; iter < 8; iter++) {
    const xs: number[] = [];
    const ys: number[] = [];
    rayUsed.fill(0);
    for (let c = 0; c < chains.length; c++) {
      if (!member[c]) continue;
      for (const i of chains[c]!.idx) {
        xs.push(peaks.x[i]!);
        ys.push(peaks.y[i]!);
        rayUsed[peaks.ray[i]!] = 1;
      }
    }
    let covered = 0;
    for (let k = 0; k < peaks.rayCount; k++) covered += rayUsed[k]!;
    const wide = covered >= 0.42 * peaks.rayCount; // ~150 degrees
    const fit: EllipsePx | null = wide ? fitEllipseDirect(xs, ys) : fitSimilar(xs, ys, shape.ry / shape.rx, shape.angleRad);
    if (!sane(fit, ref, opts)) break;
    e = fit;
    const accept = wide ? tight * 1.3 : Math.max(tight * 2, 0.012 * ref.rx);
    let changed = false;
    const dist = radialDistanceFn(fit);
    for (let c = 0; c < chains.length; c++) {
      if (member[c]) continue;
      const idx = chains[c]!.idx;
      let on = 0;
      let overlap = 0;
      for (const i of idx) {
        if (Math.abs(dist(peaks.x[i]!, peaks.y[i]!)) <= accept) on++;
        if (rayUsed[peaks.ray[i]!]) overlap++;
      }
      if (on >= 0.75 * idx.length && overlap <= 0.3 * idx.length) {
        member[c] = 1;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return e;
}

/** Converge a seed ellipse over ALL peaks with the tight tolerance; null if it falls apart. */
function converge(
  peaks: Peaks,
  seed: EllipsePx,
  tight: number,
  ref: EllipsePx,
  opts: RefineOptions,
  scratch: Float64Array,
): Hypothesis | null {
  let e = seed;
  for (let it = 0; it < 3; it++) {
    const s = supportOf(peaks, e, tight * (it === 0 ? 1.5 : 1), scratch);
    const fit = fitPicked(peaks, s.pick, false);
    if (!sane(fit, ref, opts)) break;
    e = fit;
  }
  const s = supportOf(peaks, e, tight, scratch);
  return s.support >= 0.3 ? { e, s } : null;
}

/** Gap statistics between two nested outlines, sampled along rays from (ox, oy). */
function nestedGaps(
  inner: EllipsePx,
  outer: EllipsePx,
  ox: number,
  oy: number,
  towards: number,
): { n: number; same: number; minGap: number; maxGap: number; /** cosine between the bulge direction and `towards` */ facing: number; gaps: Float64Array } {
  const N = 144;
  const touch = Math.max(0.6, 0.006 * inner.rx);
  const gaps = new Float64Array(N).fill(NaN);
  let n = 0;
  let same = 0;
  let minGap = Infinity;
  let maxGap = -Infinity;
  // gap-weighted mean direction of the bulge
  let bx = 0;
  let by = 0;
  for (let k = 0; k < N; k++) {
    const th = (k / N) * 2 * Math.PI;
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const ra = rayHit(inner, ox, oy, ux, uy);
    const rb = rayHit(outer, ox, oy, ux, uy);
    if (!(ra > 0) || !(rb > 0)) continue;
    const gap = rb - ra;
    gaps[k] = gap;
    n++;
    if (gap < minGap) minGap = gap;
    if (gap > maxGap) maxGap = gap;
    if (Math.abs(gap) <= touch) same++;
    else if (gap > touch) {
      bx += gap * ux;
      by += gap * uy;
    }
  }
  const bn = Math.hypot(bx, by);
  const facing = bn > 0 ? (bx * Math.cos(towards) + by * Math.sin(towards)) / bn : 0;
  return { n, same, minGap, maxGap, facing, gaps };
}

/**
 * Is the outer outline `outer` just the inner one plus a one-sided FRINGE? Geometric test: the
 * two are nested (up to a hair) and truly TOUCH along part of the circle, i.e. they share an arc
 * of the same physical edge. (A relief ring pushed off-centre by the lighting comes close to the
 * outer edge on one side but does not touch it; two fits of the same edge differ by less than a
 * px everywhere.) Then:
 *  - a bulge of more than 12 % of the radius is the coin's SHADOW (or a neighbouring object): the
 *    outer outline runs along the coin on one side and along the shadow boundary on the other;
 *  - a smaller bulge that points towards the image centre is the visible SIDE WALL of a thick,
 *    off-centre coin (wall height / diameter is 7 - 10 % for real coins and only part of it
 *    shows); the inner outline is the rim of the top face, i.e. the true circle;
 *  - a smaller bulge pointing elsewhere is ambiguous (it could equally be the true edge next to a
 *    bright double edge of the rim), so the pair is left alone.
 */
function isFringePair(inner: EllipsePx, outer: EllipsePx, imageCentre: Vec2 | undefined): boolean {
  const touch = Math.max(0.6, 0.006 * inner.rx);
  const towards = imageCentre ? Math.atan2(imageCentre.y - inner.cy, imageCentre.x - inner.cx) : 0;
  const g = nestedGaps(inner, outer, inner.cx, inner.cy, towards);
  if (g.n === 0) return false;
  if (g.minGap < -Math.max(2 * touch, 0.015 * inner.rx) || g.minGap > touch) return false; // not nested / not touching
  if (g.maxGap <= 2 * touch) return false; // the same outline
  if (g.maxGap > 0.12 * inner.rx) return true;
  if (!imageCentre) return false;
  const offCentre = Math.hypot(imageCentre.x - inner.cx, imageCentre.y - inner.cy) > 1.5 * inner.rx;
  return offCentre && g.facing > 0.5;
}

/**
 * Brightness of the band between two nested outlines relative to its neighbours: per ray the
 * median luminance of the middle half of the band, divided by the luminance just inside the
 * inner outline (`vsInside`) and by the DARKER of that and the luminance just outside the outer
 * outline (`vsDarker`); then the median over the rays on which the outer outline has an edge and
 * the band is at least 1.5 px wide. Below 1 = darker. NaN when the band is too thin to measure.
 */
function bandBrightness(
  peaks: Peaks,
  inner: EllipsePx,
  outer: EllipsePx,
  outerPick: Int32Array,
): { vsDarker: number; vsInside: number } {
  const darker: number[] = [];
  const inside: number[] = [];
  const vals: number[] = [];
  for (let k = 0; k < peaks.rayCount; k++) {
    // only where the outer outline really follows an edge: elsewhere it merely extrapolates
    // across plain table and there is no band to speak of
    if (!peaks.rayValid[k] || outerPick[k]! < 0) continue;
    const th = (k / peaks.rayCount) * 2 * Math.PI;
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const rIn = rayHit(inner, peaks.ox, peaks.oy, ux, uy);
    const rOut = rayHit(outer, peaks.ox, peaks.oy, ux, uy);
    const gap = rOut - rIn;
    if (!(rIn > 0) || !(rOut > 0) || gap < 1.5) continue;
    vals.length = 0;
    for (let r = rIn + 0.25 * gap; r <= rOut - 0.25 * gap + 1e-9; r += peaks.rayStep) {
      const v = lumAt(peaks, k, r);
      if (Number.isFinite(v)) vals.push(v);
    }
    if (vals.length === 0) continue;
    vals.sort((p, q) => p - q);
    const mid = vals[Math.floor(vals.length / 2)]!;
    const margin = Math.max(1.5, 0.3 * gap);
    const lin = lumAt(peaks, k, rIn - margin);
    const lout = lumAt(peaks, k, rOut + margin);
    if (Number.isFinite(lin) && lin > 0.5) inside.push(mid / lin);
    const ref = Math.min(lin, lout);
    if (Number.isFinite(ref) && ref > 0.5) darker.push(mid / ref);
  }
  const med = (a: number[]): number => {
    if (a.length < 8) return NaN;
    a.sort((p, q) => p - q);
    return a[Math.floor(a.length / 2)]!;
  };
  return { vsDarker: med(darker), vsInside: med(inside) };
}

/**
 * A band darker than this fraction of BOTH its neighbours is a wall / contact shadow. (Measured
 * in linear light. The contact shadow at the foot of a coin dims the table by 25 - 30 %.)
 */
const DARK_BAND = 0.85;
/** Looser limit for a poorly supported outer outline: any band darker than both neighbours. */
const FAINT_BAND = 0.97;

/**
 * Should the inner hypothesis `a` be preferred over the outer one `b`? Three cases:
 *  - DARK BAND: `b` lies a little outside `a` (at most 12 % of the radius) and the band between
 *    them is darker than both the coin just inside `a` and the table just outside `b`. That band
 *    is the coin's side wall and / or the thin contact shadow at its foot, and `b` is merely its
 *    outer boundary. (The rim between a relief groove and the true edge is NOT darker than its
 *    neighbours, so true edges survive. The cap on the width keeps the wide outer ring of a
 *    bimetallic coin from being mistaken for a wall.)
 *  - CAST SHADOW: the same narrow band, darker than the coin just inside `a` but fading into the
 *    table outside (so not darker than "both"), next to an `a` that is a complete ring and much
 *    better supported than `b`: `b` is a contour inside the penumbra of the coin's cast shadow.
 *    (Known cost: a coin with a narrow rim darker than its field, lying on an equally dark table,
 *    whose true edge is faint, would lose its rim here.)
 *  - FRINGE: `b` is "`a` plus a one-sided bulge" (see `isFringePair`) and, where the two differ,
 *    BOTH follow a real edge. (Where an outline merely extrapolates across an arc without any
 *    edge, the other one is a blend with a neighbouring edge and must not win.)
 */
function preferInner(peaks: Peaks, a: Hypothesis, b: Hypothesis, origin: EllipsePx, imageCentre: Vec2 | undefined): boolean {
  // The edge of a coin next to its own shadow or wall is a strong one: the outline WITHOUT the
  // fringe is at least about as complete as the one with it. A clearly less complete inner
  // outline is a mix of the outer one with some ring on the coin's face instead.
  if (a.s.support < b.s.support - 0.1) return false;
  const touch = Math.max(0.6, 0.006 * a.e.rx);
  const g = nestedGaps(a.e, b.e, a.e.cx, a.e.cy, 0);
  // A fringe either starts where the two outlines touch (side wall, cast shadow: one-sided) or
  // runs all the way round at about the same width (contact shadow: the outlines share their
  // centre). Two outlines that do neither are different rings, or mixes of rings, of the coin.
  const fringeLike = g.minGap <= touch || Math.hypot(a.e.cx - b.e.cx, a.e.cy - b.e.cy) <= Math.max(1, 0.015 * a.e.rx);
  if (g.n > 0 && fringeLike && g.minGap > -touch && g.maxGap > 2 * touch && g.maxGap <= 0.12 * a.e.rx) {
    const band = bandBrightness(peaks, a.e, b.e, b.s.pick);
    // A poorly supported outer outline, or one whose distance from the inner outline varies
    // round the circle, only needs to enclose a band that is darker than both sides at all (the
    // boundary of the coin's shadow). A well supported one at a constant distance may equally be
    // the far edge of a groove on the coin's face: it must enclose a clearly dark band (wall,
    // contact shadow) to count as a fringe.
    const shadowLike = b.s.support < 0.65 || g.minGap < 0.6 * g.maxGap;
    if (band.vsDarker < (shadowLike ? FAINT_BAND : DARK_BAND)) return true;
    const complete = a.s.support >= 0.85 && a.s.sectors >= 10 && a.s.support >= b.s.support + 0.15;
    if (complete && band.vsInside < DARK_BAND) return true;
  }
  if (!isFringePair(a.e, b.e, imageCentre)) return false;
  let differ = 0;
  let aOn = 0;
  let bOn = 0;
  for (let k = 0; k < peaks.rayCount; k++) {
    if (!peaks.rayValid[k]) continue;
    const th = (k / peaks.rayCount) * 2 * Math.PI;
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const ra = rayHit(a.e, origin.cx, origin.cy, ux, uy);
    const rb = rayHit(b.e, origin.cx, origin.cy, ux, uy);
    if (!(ra > 0) || !(rb > 0) || rb - ra <= touch) continue;
    differ++;
    if (a.s.pick[k]! >= 0) aOn++;
    if (b.s.pick[k]! >= 0) bOn++;
  }
  return differ > 0 && aOn >= 0.45 * differ && bOn >= 0.4 * differ;
}

/** Distance from (ox, oy) along the unit direction (ux, uy) to the ellipse (origin inside it). */
function rayHit(e: EllipsePx, ox: number, oy: number, ux: number, uy: number): number {
  const ca = Math.cos(e.angleRad);
  const sa = Math.sin(e.angleRad);
  const px = ((ox - e.cx) * ca + (oy - e.cy) * sa) / e.rx;
  const py = (-(ox - e.cx) * sa + (oy - e.cy) * ca) / e.ry;
  const dx = (ux * ca + uy * sa) / e.rx;
  const dy = (-ux * sa + uy * ca) / e.ry;
  const A = dx * dx + dy * dy;
  const B = 2 * (px * dx + py * dy);
  const C = px * px + py * py - 1;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return NaN;
  return (-B + Math.sqrt(disc)) / (2 * A);
}

/**
 * Refine an ellipse on the image around a start estimate (see the file header). Returns null if
 * nothing ellipse-like with enough support is found.
 */
export function refineEllipse(cv: OpenCv, src: PixelSource, start: EllipsePx, opts: RefineOptions): RefineResult | null {
  const e0 = normalizeEllipse(start);
  if (!(e0.rx >= 3) || !(e0.ry >= 2)) return null;
  const peaks = collectPeaks(cv, src, e0, opts);
  if (!peaks || peaks.n < 24) return null;
  const valid = validRayCount(peaks);
  if (valid < peaks.rayCount * 0.5) return null;
  const R = e0.rx;
  const tight = Math.max(opts.minTolPx, opts.tol * R);
  const scratch = new Float64Array(peaks.n);
  const hyps: Hypothesis[] = [];
  const add = (seed: EllipsePx | null): void => {
    if (!sane(seed, e0, opts)) return;
    const h = converge(peaks, seed, tight, e0, opts, scratch);
    if (!h) return;
    if (hyps.some((o) => sameEllipse(o.e, h.e, 0.004))) return;
    hyps.push(h);
  };

  // hypotheses from edge chains (deterministic; the normal case)
  const chains = buildChains(peaks, 0.6, Math.max(6, Math.round(0.02 * peaks.rayCount)));
  const seeds = Math.min(chains.length, opts.maxSeeds ?? 10);
  for (let c = 0; c < seeds; c++) add(growFromChain(peaks, chains, c, e0, tight, e0, opts));

  // hypotheses from shells + RANSAC (covers fragmented edges that form no long chains)
  if ((opts.samples ?? 30) > 0) {
    const rng = makeRng(0x9e3779b9);
    const guide = Math.max(1.5, opts.guideTol * R);
    const dMin = (opts.tMin - 1) * R;
    const dMax = (opts.tMax - 1) * R;
    const c = estimateCentre(peaks, e0.cx, e0.cy, R);
    const base: EllipsePx = { ...e0, cx: c.cx, cy: c.cy };
    const off = offsetsFrom(peaks, base);
    const counts = shellHistogram(peaks, off, dMin, dMax, guide);
    const maxima = histogramMaxima(counts, 0.3 * valid, Math.max(2, Math.round(guide / BIN)), opts.maxShells ?? 4);
    for (const b of maxima) {
      const sel = pickNearest(peaks, off, dMin + b * BIN, guide);
      for (const seed of ransacShell(peaks, sel, tight, opts.samples ?? 30, rng, e0, opts)) add(seed);
    }
  }
  if (hyps.length === 0) return null;

  // ---- choice ----
  // Precision is judged with the tight tolerance; whether an outline exists at all with a loose
  // one: a faint edge (a rim barely lighter than the table) is located less precisely on each
  // ray, and where two edges merge at low resolution the peak sits between them.
  const loose = Math.max(1.2, 2 * tight);
  const area = (h: Hypothesis): number => h.e.rx * h.e.ry;
  const looseOf = (h: Hypothesis): Support => (h.l ??= supportOf(peaks, h.e, loose, scratch));
  const isClosed = (h: Hypothesis): boolean => looseOf(h).support >= 0.5 && looseOf(h).sectors >= 7;
  /** precise AND well supported: the ring to start from */
  const reliability = (h: Hypothesis): number => h.s.support * (1 - Math.min(1, h.s.rms / 0.5));
  const encloses = (outer: Hypothesis, inner: Hypothesis): boolean => {
    const g = nestedGaps(inner.e, outer.e, inner.e.cx, inner.e.cy, 0);
    return g.n > 0 && g.minGap > -Math.max(0.6, 0.006 * inner.e.rx);
  };
  /** The rings of a coin's face share one centre; an outline that includes shadow or wall does not. */
  const concentricTol = Math.max(1, 0.015 * R);
  const concentric = (p: Hypothesis, q: Hypothesis): boolean => Math.hypot(p.e.cx - q.e.cx, p.e.cy - q.e.cy) <= concentricTol;
  /** fraction of p's edge points that are q's edge points too */
  const shared = (p: Hypothesis, q: Hypothesis): number => {
    let n = 0;
    let both = 0;
    for (let k = 0; k < peaks.rayCount; k++) {
      const i = p.s.pick[k]!;
      if (i < 0) continue;
      n++;
      if (q.s.pick[k] === i) both++;
    }
    return n > 0 ? both / n : 0;
  };
  /**
   * `h` is a "blend" inside `outer`: it follows `outer` on one side and, on the other, an inner
   * ring that is concentric with `outer` (a bevel, the inner edge of the rim). Such a mix looks
   * just like a top face next to its side wall, but it is no outline of anything.
   */
  const isBlendWithin = (h: Hypothesis, outer: Hypothesis): boolean => {
    const withOuter = shared(h, outer);
    if (withOuter < 0.2) return false;
    const touch = Math.max(0.6, 0.006 * outer.e.rx);
    for (const c of hyps) {
      if (c === h || c === outer || c.s.support < 0.3 || !concentric(c, outer)) continue;
      const g = nestedGaps(c.e, outer.e, c.e.cx, c.e.cy, 0);
      if (g.n === 0 || g.minGap <= touch) continue;
      const withInner = shared(h, c);
      if (withInner >= 0.2 && withInner + withOuter >= 0.7) return true;
    }
    return false;
  };

  let chosen: Hypothesis;
  let closed = true;
  let ambiguous = false;
  const tightClosed = hyps.filter((h) => h.s.support >= 0.5 && h.s.sectors >= 7);
  if (tightClosed.length > 0 || hyps.some(isClosed)) {
    // 1. Anchor: the most reliable ring, whichever edge of the coin it is.
    const pool = tightClosed.length > 0 ? tightClosed : hyps.filter(isClosed);
    let anchor = pool[0]!;
    for (const h of pool) if (reliability(h) > reliability(anchor)) anchor = h;

    // 2. More hypotheses: walk the concentric shells outside the anchor with the loose
    //    tolerance. This is what finds a faint or half-merged outer edge that no tight fit
    //    could represent.
    {
      const off = offsetsFrom(peaks, anchor.e);
      const guide = Math.max(1.5, 0.025 * R);
      const dLo = Math.max(2, 0.025 * anchor.e.rx);
      const dHi = Math.max(dLo + 2, e0.rx * opts.tMax - anchor.e.rx);
      const counts = shellHistogram(peaks, off, dLo, dHi, guide);
      const maxima = histogramMaxima(counts, 0.4 * valid, Math.max(2, Math.round(guide / BIN)), 4);
      for (const b of maxima) {
        let e: EllipsePx | null = fitPicked(peaks, pickNearest(peaks, off, dLo + b * BIN, guide), false);
        for (let it = 0; it < 2 && sane(e, e0, opts); it++) {
          const next: EllipsePx | null = fitPicked(peaks, supportOf(peaks, e, loose, scratch).pick, false);
          if (!sane(next, e0, opts)) break;
          e = next;
        }
        if (!sane(e, e0, opts)) continue;
        const shell = e;
        if (hyps.some((o) => sameEllipse(o.e, shell, 0.004))) continue;
        hyps.push({ e: shell, s: supportOf(peaks, shell, tight, scratch) });
      }
    }

    // 3. One representative per edge neighbourhood: outlines within 3.5 % of the radius of each
    //    other everywhere are the same edge and its "blends" with a neighbour; a blend mixes two
    //    edges, so it is supported less well or fits less tightly: the most reliable one is kept.
    const closedHyps = hyps.filter((h) => h !== anchor && isClosed(h)).sort((p, q) => reliability(q) - reliability(p));
    const reps: Hypothesis[] = [anchor];
    for (const h of closedHyps) {
      const near = reps.some((r) => {
        const g = nestedGaps(h.e, r.e, h.e.cx, h.e.cy, 0);
        return g.n > 0 && Math.max(Math.abs(g.minGap), Math.abs(g.maxGap)) <= 0.035 * R;
      });
      if (!near) reps.push(h);
    }
    reps.sort((p, q) => area(p) - area(q)); // inside out

    // 4. If the anchor itself is an inner ring plus a fringe (side wall, shadow), step inside.
    for (let guard = 0; guard < 4; guard++) {
      let inner: Hypothesis | null = null;
      for (const h of reps) {
        if (area(h) >= area(anchor)) break;
        if (isBlendWithin(h, anchor)) continue;
        if (preferInner(peaks, h, anchor, e0, opts.imageCentre)) inner = h; // keeps the largest
      }
      if (!inner) break;
      anchor = inner;
    }

    // 5. Outward: the OUTERMOST closed outline wins, however faint its edge, as long as each
    //    step encloses the previous outline and shares the anchor's centre (the rings of a coin
    //    are nested and concentric; a blend with the shadow is neither) and is not merely that
    //    outline plus a fringe.
    chosen = anchor;
    for (const h of reps) {
      if (area(h) <= area(chosen) || h === chosen) continue;
      if (!encloses(h, chosen) || !concentric(h, anchor)) continue;
      if (preferInner(peaks, chosen, h, e0, opts.imageCentre)) continue;
      chosen = h;
    }

    // 6. Doubt: an edge that runs round at least a third of the circle a little outside the
    //    result, encloses it, and is not explained as wall / shadow, may be the real outline.
    for (const h of hyps) {
      if (h === chosen || area(h) <= area(chosen)) continue;
      const lh = looseOf(h);
      if (lh.support < 0.3 || lh.sectors < 4) continue;
      const g = nestedGaps(chosen.e, h.e, chosen.e.cx, chosen.e.cy, 0);
      if (g.n === 0 || g.minGap < -loose || g.maxGap <= 0.035 * R || g.maxGap > 0.14 * chosen.e.rx) continue;
      if (preferInner(peaks, chosen, h, e0, opts.imageCentre)) continue;
      if (bandBrightness(peaks, chosen.e, h.e, lh.pick).vsDarker < FAINT_BAND) continue;
      ambiguous = true;
      break;
    }
  } else {
    closed = false;
    // nothing closes: outermost outline covering at least half the circle, else the best supported
    const partial = hyps.filter((h) => h.s.support >= 0.4 && h.s.sectors >= 6).sort((p, q) => area(q) - area(p));
    chosen = partial[0] ?? hyps.slice().sort((p, q) => q.s.support - p.s.support)[0]!;
    if (chosen.s.support < 0.35) return null;
  }

  // final polish on the geometric error (on the loosely selected edge points when the tight
  // selection covers less than half of the circle: a faint or half-merged edge)
  let e = chosen.e;
  const faint = chosen.s.support < 0.5 || chosen.s.sectors < 7;
  const polished = fitPicked(peaks, faint && closed ? looseOf(chosen).pick : chosen.s.pick, true);
  if (sane(polished, e0, opts)) e = polished;
  const s = supportOf(peaks, e, faint && closed ? loose : tight, scratch);
  if (opts.debugPeaks) {
    const used = new Uint8Array(peaks.n);
    for (let k = 0; k < peaks.rayCount; k++) if (s.pick[k]! >= 0) used[s.pick[k]!] = 1;
    for (let i = 0; i < peaks.n; i++) {
      opts.debugPeaks.push({ x: peaks.x[i]!, y: peaks.y[i]!, g: peaks.g[i]!, used: used[i] === 1 });
    }
  }
  if (opts.debugHypotheses) {
    for (const h of hyps) {
      opts.debugHypotheses.push({ ellipse: h.e, support: h.s.support, sectors: h.s.sectors, rms: h.s.rms, looseSupport: h.l ? h.l.support : -1 });
    }
  }
  return {
    ellipse: e,
    support: s.support,
    coverage: valid / peaks.rayCount,
    rms: s.rms,
    strength: s.strength,
    sectors: s.sectors,
    closed,
    ambiguous,
  };
}

// ------------------------------------------------------------------------------------------
// candidate generation
// ------------------------------------------------------------------------------------------

/**
 * Rough ellipse candidates on an 8-bit grey image: ellipse fits to Canny edge contours (two
 * threshold pairs) and Hough circles. Radii are limited to [minR, maxR] px. Coordinates use the
 * pixel-corner convention of that image.
 */
export function detectEllipseCandidates(
  cv: OpenCv,
  gray: Uint8Array,
  w: number,
  h: number,
  minR: number,
  maxR: number,
): EllipsePx[] {
  const out: EllipsePx[] = [];
  const pool = new MatPool();
  try {
    const src = pool.add(cv.matFromArray(h, w, cv.CV_8UC1, gray));
    const blur = pool.add(new cv.Mat());
    cv.GaussianBlur(src, blur, new cv.Size(5, 5), 1.2, 1.2, cv.BORDER_REPLICATE);
    const edges = pool.add(new cv.Mat());
    // Two fixed threshold pairs, plus a low pair scaled to this image's own gradient noise: a
    // coin only ten grey levels off the table is invisible to the fixed pairs. (Sobel units:
    // 4 x the central difference.)
    const passes: [number, number][] = [
      [18, 45],
      [45, 110],
    ];
    {
      const data = blur.data;
      const diffs: number[] = [];
      const stepX = Math.max(1, Math.floor(w / 80));
      const stepY = Math.max(1, Math.floor(h / 80));
      for (let y = 1; y < h - 1; y += stepY) {
        for (let x = 1; x < w - 1; x += stepX) {
          const o = y * w + x;
          diffs.push(Math.hypot(data[o + 1]! - data[o - 1]!, data[o + w]! - data[o - w]!));
        }
      }
      diffs.sort((p, q) => p - q);
      const noiseSobel = 4 * (diffs[Math.floor(diffs.length / 2)] ?? 0);
      const hi = Math.max(10, Math.min(40, 3.5 * noiseSobel));
      if (hi <= 34) passes.unshift([Math.max(4, 0.4 * hi), hi]);
    }
    for (const [lo, hi] of passes) {
      cv.Canny(blur, edges, lo, hi, 3, true);
      const contours = pool.add(new cv.MatVector());
      const hierarchy = pool.add(new cv.Mat());
      cv.findContours(edges, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_NONE);
      const total = contours.size();
      const minPts = Math.max(20, Math.round(2.5 * minR));
      for (let i = 0; i < total; i++) {
        const c = contours.get(i);
        try {
          const npts = c.rows;
          if (npts < minPts) continue;
          let fit: { center: { x: number; y: number }; size: { width: number; height: number }; angle: number };
          try {
            fit = cv.fitEllipse(c);
          } catch {
            continue;
          }
          const major = Math.max(fit.size.width, fit.size.height) / 2;
          const minor = Math.min(fit.size.width, fit.size.height) / 2;
          if (!Number.isFinite(major + minor + fit.center.x + fit.center.y)) continue;
          if (major > maxR * 1.2 || minor < minR * 0.8 || minor / major < 0.6) continue;
          const angleDeg = fit.size.width >= fit.size.height ? fit.angle : fit.angle + 90;
          const e = normalizeEllipse({
            cx: fit.center.x + 0.5,
            cy: fit.center.y + 0.5,
            rx: major,
            ry: minor,
            angleRad: (angleDeg * Math.PI) / 180,
          });
          // residual + angular coverage of the contour on its own fit
          const pts = c.data32S;
          const stride = Math.max(1, Math.floor(npts / 96));
          let sum = 0;
          let cnt = 0;
          const sectors = new Uint8Array(24);
          const dist = radialDistanceFn(e);
          for (let k = 0; k < npts; k += stride) {
            const x = pts[k * 2]! + 0.5;
            const y = pts[k * 2 + 1]! + 0.5;
            sum += Math.abs(dist(x, y));
            cnt++;
            const a = Math.atan2(y - e.cy, x - e.cx);
            sectors[Math.min(23, Math.floor(((a + Math.PI) / (2 * Math.PI)) * 24))] = 1;
          }
          let covered = 0;
          for (let k = 0; k < 24; k++) covered += sectors[k]!;
          if (cnt === 0 || sum / cnt > 0.05 * major + 0.8 || covered < 9) continue;
          out.push(e);
        } finally {
          c.delete();
        }
      }
    }
    // Hough circles: robust to broken edges. The transform happily reports big circles that
    // merely graze a tool in a few places, and each of those would cost a full radial
    // refinement; keep only circles with an edge under at least 60 % of their circumference.
    try {
      cv.Canny(blur, edges, 18, 45, 3, true);
      const edgeMap = new Uint8Array(edges.data);
      const edgeNear = (x: number, y: number): boolean => {
        const xi = Math.round(x - 0.5);
        const yi = Math.round(y - 0.5);
        for (let dy = -1; dy <= 1; dy++) {
          const yy = yi + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = xi + dx;
            if (xx >= 0 && xx < w && edgeMap[yy * w + xx]) return true;
          }
        }
        return false;
      };
      const circles = pool.add(new cv.Mat());
      const minDist = Math.max(4, minR * 1.5);
      cv.HoughCircles(
        blur,
        circles,
        cv.HOUGH_GRADIENT,
        1.5,
        minDist,
        90,
        Math.max(18, Math.min(40, Math.round(2.2 * minR))),
        Math.max(1, Math.floor(minR)),
        Math.ceil(maxR),
      );
      const data = circles.data32F;
      const count = Math.min(32, Math.floor(data.length / 3));
      for (let i = 0; i < count; i++) {
        const cx = data[i * 3]! + 0.5;
        const cy = data[i * 3 + 1]! + 0.5;
        const r = data[i * 3 + 2]!;
        if (!(r > 0)) continue;
        const n = Math.max(24, Math.min(96, Math.round(2 * r)));
        let hits = 0;
        for (let k = 0; k < n; k++) {
          const t = (k / n) * 2 * Math.PI;
          // the Hough radius is coarse: accept an edge a little inside or outside as well
          const ux = Math.cos(t);
          const uy = Math.sin(t);
          if (edgeNear(cx + ux * r, cy + uy * r) || edgeNear(cx + ux * (r - 2.5), cy + uy * (r - 2.5)) || edgeNear(cx + ux * (r + 2.5), cy + uy * (r + 2.5))) hits++;
        }
        if (hits >= 0.6 * n) out.push({ cx, cy, rx: r, ry: r, angleRad: 0 });
      }
    } catch {
      /* Hough is a bonus; contour fits alone are fine */
    }
  } finally {
    pool.free();
  }
  return out;
}

/** True if two ellipses describe (nearly) the same outline. */
export function sameEllipse(a: EllipsePx, b: EllipsePx, tol = 0.12): boolean {
  const r = Math.max(a.rx, b.rx);
  return (
    Math.hypot(a.cx - b.cx, a.cy - b.cy) < tol * r &&
    Math.abs(a.rx - b.rx) < tol * r &&
    Math.abs(a.ry - b.ry) < tol * r
  );
}

/** Drop near-duplicates, keeping the first of each group (so sort by preference first). */
export function dedupeEllipses<T>(items: T[], ellipseOf: (t: T) => EllipsePx, tol = 0.12): T[] {
  const out: T[] = [];
  for (const it of items) {
    const e = ellipseOf(it);
    if (!out.some((o) => sameEllipse(ellipseOf(o), e, tol))) out.push(it);
  }
  return out;
}

// ------------------------------------------------------------------------------------------
// scoring
// ------------------------------------------------------------------------------------------

function ramp(v: number, lo: number, hi: number): number {
  return v <= lo ? 0 : v >= hi ? 1 : (v - lo) / (hi - lo);
}

export interface CoinScoreInput {
  result: RefineResult;
  /** long side of the photo, px (same frame as the ellipse) */
  imageLongSide: number;
  /**
   * Fraction (0..1) of the ring just outside the ellipse that looks like bare table, or null when
   * unknown (user-indicated coin).
   */
  isolation: number | null;
}

/** A score below this means "a guess: check the ring" (the UI and the warnings key on it). */
export const UNCERTAIN_COIN_SCORE = 0.5;
/** Coins smaller than this (px across) get a warning: one pixel is over 0.5 % of the diameter. */
export const SMALL_COIN_PX = 200;

/**
 * Confidence (0..1) that a refined ellipse is the reference coin AND that it sits on its outer
 * edge.
 *  - support: an edge on >= 70 % of the circumference -> 1, <= 35 % -> 0. Real coins rarely
 *    exceed 70 - 80 %: part of the rim usually has no contrast.
 *  - residual: RMS radial error small against the radius
 *  - roundness: axis ratio >= 0.85 -> 1 (tilt <= ~32 deg), 0.5 -> 0
 *  - size: radius between 2 % and 13 % of the long side (a 20 mm coin in a photo no more than
 *    half a metre long, a 30 mm coin in one at least 115 mm long), fading out down to 0.8 % (a
 *    round speck is no reference coin) and up to 20 %
 *  - coverage: the whole coin is inside the photo
 *  - isolation: bare table all around (when known)
 *  - closed: the outline qualified as a closed one (see `refineEllipse`)
 * and two caps that keep a possibly wrong ring from looking certain:
 *  - ambiguous (another unexplained ring-like edge just outside): at most 0.45;
 *  - resolution: below about 190 px across the rim of a coin (5 - 8 % of the radius) is only a
 *    few px wide and its edges start to merge with each other and with the shadow line at the
 *    foot of the coin, so the outline may be off by a pixel (1 - 2 % of the size) or sit on the
 *    rim's INNER edge without any sign of it in the data. The score is scaled down from 190 px,
 *    to 0.45 x at 120 px and below (which always means "uncertain").
 */
/** The resolution factor of `scoreCoin`: 1 from 190 px across, 0.45 at 120 px and below. */
export function coinResolutionFactor(e: EllipsePx): number {
  return 0.45 + 0.55 * ramp(2 * e.rx, 120, 190);
}

export function scoreCoin(input: CoinScoreInput): number {
  const { result, imageLongSide, isolation } = input;
  const e = result.ellipse;
  const support = ramp(result.support, 0.35, 0.7);
  const rmsRel = result.rms / (0.006 * e.rx + 0.3);
  const residual = Math.exp(-0.5 * rmsRel * rmsRel);
  const round = ramp(e.ry / e.rx, 0.5, 0.85);
  const rel = e.rx / imageLongSide;
  const size = Math.min(ramp(rel, 0.008, 0.02), 1 - ramp(rel, 0.13, 0.2));
  const coverage = ramp(result.coverage, 0.6, 0.95);
  const contrast = ramp(result.strength, 2, 8);
  const iso = isolation === null ? 1 : 0.15 + 0.85 * ramp(isolation, 0.5, 0.85);
  const closed = result.closed ? 1 : 0.5;
  const resolution = coinResolutionFactor(e);
  let score =
    (0.2 + 0.8 * support) *
    (0.4 + 0.6 * residual) *
    round *
    size *
    (0.3 + 0.7 * coverage) *
    (0.5 + 0.5 * contrast) *
    iso *
    closed *
    resolution;
  if (result.ambiguous && score > 0.45) score = 0.45;
  return score;
}

/**
 * Sort candidates best-first, resolving nested pairs first:
 *  - an ellipse nested inside a slightly bigger one all the way round is a relief ring or the
 *    inner edge of the rim: the coin is the OUTER one, even if its edge is fainter and its score
 *    lower (down to half); demote the inner. (An outline that crosses the other one is a blend
 *    with the shadow and gets no such bonus.)
 *  - a bigger ellipse that is an inner one plus a fringe (the coin's shadow or side wall, see
 *    `isFringePair`) is not the reference circle: demote the outer.
 */
export function rankCoinCandidates(cands: CoinCandidate[], imageCentre?: Vec2): CoinCandidate[] {
  const out = cands.map((c) => ({ ellipse: c.ellipse, score: c.score }));
  const original = out.map((c) => c.score);
  for (let i = 0; i < out.length; i++) {
    for (let j = 0; j < out.length; j++) {
      if (i === j) continue;
      const a = out[i]!; // candidate inner
      const b = out[j]!; // candidate outer
      if (a.ellipse.rx * a.ellipse.ry >= b.ellipse.rx * b.ellipse.ry) continue;
      if (Math.hypot(a.ellipse.cx - b.ellipse.cx, a.ellipse.cy - b.ellipse.cy) > 0.5 * b.ellipse.rx) continue;
      if (isFringePair(a.ellipse, b.ellipse, imageCentre)) {
        if (original[i]! >= 0.4 * original[j]!) b.score = Math.min(b.score, 0.4 * original[i]!);
      } else if (a.ellipse.rx < 0.97 * b.ellipse.rx && original[j]! >= 0.5 * original[i]!) {
        const towards = 0;
        const g = nestedGaps(a.ellipse, b.ellipse, a.ellipse.cx, a.ellipse.cy, towards);
        const touch = Math.max(0.6, 0.006 * a.ellipse.rx);
        // concentric rings of one coin: nested all the way round and not far apart
        if (g.n > 0 && g.minGap > touch && g.maxGap < 0.25 * b.ellipse.rx) a.score = Math.min(a.score, 0.4 * original[j]!);
      }
    }
  }
  out.sort((p, q) => q.score - p.score || p.ellipse.cy - q.ellipse.cy || p.ellipse.cx - q.ellipse.cx);
  return out;
}
