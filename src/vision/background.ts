/**
 * Background model: a smooth per-pixel estimate of what the empty table looks like (Lab), plus
 * robust noise scales. Pure JS on a coarse grid (illumination is low-frequency), no OpenCV.
 *
 * Method (all on a block-averaged grid of about 160 cells on the long side):
 *  1. Seed from the image border (assumed to be mostly table): robust plane fit of L, a, b.
 *  2. Grow: every cell whose chroma matches the model (and which is not much darker) is taken as
 *     table; fit a cubic surface to L and quadratic surfaces to a, b with iteratively re-weighted
 *     least squares, so tools, the coin and shadows are ignored wherever they are.
 *  3. Correct the residual, medium-frequency lighting (broad soft shadows, hot spots) with a
 *     masked Gaussian average ("normalised convolution") of the table cells' residuals. Under a
 *     tool the correction is interpolated from the table around it; far from any table cell it
 *     fades back to the polynomial.
 *
 * The model deliberately does NOT follow the sharp, deep shadows right next to objects: those are
 * handled by the shadow-aware colour distance in `segment.ts`.
 */
import { median, solveLinear } from './ellipse';

export interface LabPlanes {
  w: number;
  h: number;
  /** CIE L*, 0..100 */
  L: Float32Array;
  /** CIE a*, roughly -127..127 */
  a: Float32Array;
  /** CIE b*, roughly -127..127 */
  b: Float32Array;
}

export interface BackgroundModel {
  w: number;
  h: number;
  /** Expected table colour per pixel (same grid as the input planes). */
  L0: Float32Array;
  a0: Float32Array;
  b0: Float32Array;
  /** Robust noise / texture scale of the table lightness (L* units). */
  sigmaL: number;
  /** Robust noise / texture scale of the table chroma (a*, b* units, per channel). */
  sigmaC: number;
  /** Fraction of the coarse cells that were accepted as table (diagnostic, 0..1). */
  tableFraction: number;
}

const COARSE_LONG_SIDE = 160;

/** Monomials x^i y^j with i + j <= degree, in a fixed order. */
function basis(degree: number, x: number, y: number, out: Float64Array): number {
  let k = 0;
  for (let d = 0; d <= degree; d++) {
    for (let j = 0; j <= d; j++) {
      const i = d - j;
      out[k++] = Math.pow(x, i) * Math.pow(y, j);
    }
  }
  return k;
}

function termCount(degree: number): number {
  return ((degree + 1) * (degree + 2)) / 2;
}

interface Surface {
  degree: number;
  coef: number[];
}

/** Weighted least-squares polynomial surface through the selected cells; null if ill-posed. */
function fitSurface(
  values: Float32Array,
  weights: Float32Array,
  gw: number,
  gh: number,
  degree: number,
): Surface | null {
  const m = termCount(degree);
  const ATA = Array.from({ length: m }, () => new Array<number>(m).fill(0));
  const ATb = new Array<number>(m).fill(0);
  const phi = new Float64Array(m);
  let used = 0;
  for (let j = 0; j < gh; j++) {
    const y = gh > 1 ? (2 * j) / (gh - 1) - 1 : 0;
    for (let i = 0; i < gw; i++) {
      const wgt = weights[j * gw + i]!;
      if (!(wgt > 0)) continue;
      const x = gw > 1 ? (2 * i) / (gw - 1) - 1 : 0;
      basis(degree, x, y, phi);
      const v = values[j * gw + i]!;
      for (let r = 0; r < m; r++) {
        const pr = phi[r]! * wgt;
        ATb[r] = ATb[r]! + pr * v;
        const row = ATA[r]!;
        for (let c = r; c < m; c++) row[c] = row[c]! + pr * phi[c]!;
      }
      used++;
    }
  }
  if (used < m * 4) return null;
  for (let r = 0; r < m; r++) {
    for (let c = 0; c < r; c++) ATA[r]![c] = ATA[c]![r]!;
    ATA[r]![r] = ATA[r]![r]! * (1 + 1e-9) + 1e-9; // tiny ridge
  }
  const coef = solveLinear(ATA, ATb);
  return coef ? { degree, coef } : null;
}

function evalSurface(s: Surface, gw: number, gh: number, out: Float32Array): void {
  const m = termCount(s.degree);
  const phi = new Float64Array(m);
  for (let j = 0; j < gh; j++) {
    const y = gh > 1 ? (2 * j) / (gh - 1) - 1 : 0;
    for (let i = 0; i < gw; i++) {
      const x = gw > 1 ? (2 * i) / (gw - 1) - 1 : 0;
      basis(s.degree, x, y, phi);
      let v = 0;
      for (let k = 0; k < m; k++) v += s.coef[k]! * phi[k]!;
      out[j * gw + i] = v;
    }
  }
}

/** Robust (Tukey IRLS) surface fit restricted to `mask` cells. Falls back to lower degrees. */
function robustSurface(
  values: Float32Array,
  mask: Uint8Array,
  gw: number,
  gh: number,
  degree: number,
  minScale: number,
): { fitted: Float32Array; scale: number } {
  const n = gw * gh;
  const weights = new Float32Array(n);
  for (let i = 0; i < n; i++) weights[i] = mask[i] ? 1 : 0;
  const fitted = new Float32Array(n);
  let scale = minScale;
  let ok = false;
  for (let deg = degree; deg >= 0 && !ok; deg--) {
    for (let i = 0; i < n; i++) weights[i] = mask[i] ? 1 : 0;
    let failed = false;
    for (let it = 0; it < 5; it++) {
      const s = fitSurface(values, weights, gw, gh, deg);
      if (!s) {
        failed = true;
        break;
      }
      evalSurface(s, gw, gh, fitted);
      const res: number[] = [];
      for (let i = 0; i < n; i++) if (mask[i]) res.push(Math.abs(values[i]! - fitted[i]!));
      scale = Math.max(minScale, 1.4826 * median(res));
      const c = 4.685 * scale;
      for (let i = 0; i < n; i++) {
        if (!mask[i]) continue;
        const u = Math.abs(values[i]! - fitted[i]!) / c;
        weights[i] = u < 1 ? (1 - u * u) * (1 - u * u) : 0;
      }
    }
    ok = !failed;
  }
  if (!ok) {
    // not enough data for anything: constant = median of whatever is selected (or of everything)
    const sel: number[] = [];
    for (let i = 0; i < n; i++) if (mask[i]) sel.push(values[i]!);
    const m = sel.length ? median(sel) : median(values);
    fitted.fill(m);
  }
  return { fitted, scale };
}

/** Separable Gaussian blur on a small float grid (clamped borders). */
function gaussianBlur(src: Float32Array, gw: number, gh: number, sigma: number): Float32Array {
  const radius = Math.max(1, Math.ceil(sigma * 2.5));
  const kernel = new Float32Array(2 * radius + 1);
  let ks = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + radius] = v;
    ks += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] = kernel[i]! / ks;
  const tmp = new Float32Array(gw * gh);
  const out = new Float32Array(gw * gh);
  for (let j = 0; j < gh; j++) {
    for (let i = 0; i < gw; i++) {
      let s = 0;
      for (let q = -radius; q <= radius; q++) {
        const ii = i + q < 0 ? 0 : i + q >= gw ? gw - 1 : i + q;
        s += src[j * gw + ii]! * kernel[q + radius]!;
      }
      tmp[j * gw + i] = s;
    }
  }
  for (let j = 0; j < gh; j++) {
    for (let i = 0; i < gw; i++) {
      let s = 0;
      for (let q = -radius; q <= radius; q++) {
        const jj = j + q < 0 ? 0 : j + q >= gh ? gh - 1 : j + q;
        s += tmp[jj * gw + i]! * kernel[q + radius]!;
      }
      out[j * gw + i] = s;
    }
  }
  return out;
}

/** Bilinear upsampling of a coarse grid (cell centres) to the full plane size. */
function upsample(src: Float32Array, gw: number, gh: number, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  const sx = gw / w;
  const sy = gh / h;
  const xi0 = new Int32Array(w);
  const xf = new Float32Array(w);
  for (let i = 0; i < w; i++) {
    let x = (i + 0.5) * sx - 0.5;
    x = x < 0 ? 0 : x > gw - 1 ? gw - 1 : x;
    const i0 = Math.min(gw - 2 < 0 ? 0 : gw - 2, Math.floor(x));
    xi0[i] = i0;
    xf[i] = gw > 1 ? x - i0 : 0;
  }
  for (let j = 0; j < h; j++) {
    let y = (j + 0.5) * sy - 0.5;
    y = y < 0 ? 0 : y > gh - 1 ? gh - 1 : y;
    const j0 = Math.min(gh - 2 < 0 ? 0 : gh - 2, Math.floor(y));
    const fy = gh > 1 ? y - j0 : 0;
    const r0 = j0 * gw;
    const r1 = (gh > 1 ? j0 + 1 : j0) * gw;
    const o = j * w;
    for (let i = 0; i < w; i++) {
      const i0 = xi0[i]!;
      const i1 = gw > 1 ? i0 + 1 : i0;
      const fx = xf[i]!;
      const top = src[r0 + i0]! * (1 - fx) + src[r0 + i1]! * fx;
      const bot = src[r1 + i0]! * (1 - fx) + src[r1 + i1]! * fx;
      out[o + i] = top * (1 - fy) + bot * fy;
    }
  }
  return out;
}

/** Estimate the table (background) appearance of a photo given its Lab planes. */
export function estimateBackground(lab: LabPlanes): BackgroundModel {
  const { w, h } = lab;
  const block = Math.max(1, Math.round(Math.max(w, h) / COARSE_LONG_SIDE));
  const gw = Math.max(1, Math.floor(w / block));
  const gh = Math.max(1, Math.floor(h / block));
  const n = gw * gh;

  // block means
  const gL = new Float32Array(n);
  const ga = new Float32Array(n);
  const gb = new Float32Array(n);
  const inv = 1 / (block * block);
  for (let j = 0; j < gh; j++) {
    for (let i = 0; i < gw; i++) {
      let sL = 0;
      let sa = 0;
      let sb = 0;
      for (let y = j * block; y < (j + 1) * block; y++) {
        const o = y * w;
        for (let x = i * block; x < (i + 1) * block; x++) {
          sL += lab.L[o + x]!;
          sa += lab.a[o + x]!;
          sb += lab.b[o + x]!;
        }
      }
      gL[j * gw + i] = sL * inv;
      ga[j * gw + i] = sa * inv;
      gb[j * gw + i] = sb * inv;
    }
  }

  // 1. seed: border band
  const band = Math.max(2, Math.round(0.07 * Math.min(gw, gh)));
  const mask = new Uint8Array(n);
  for (let j = 0; j < gh; j++) {
    for (let i = 0; i < gw; i++) {
      if (i < band || j < band || i >= gw - band || j >= gh - band) mask[j * gw + i] = 1;
    }
  }
  let fL = robustSurface(gL, mask, gw, gh, 1, 0.5);
  let fa = robustSurface(ga, mask, gw, gh, 1, 0.25);
  let fb = robustSurface(gb, mask, gw, gh, 1, 0.25);

  // 2. grow over the whole image, twice (the second pass uses the better lightness model)
  let tableCells = 0;
  for (let pass = 0; pass < 3; pass++) {
    const tolC = Math.max(3.0, 4 * Math.hypot(fa.scale, fb.scale));
    const tolL = pass === 0 ? Infinity : Math.max(6, 4 * fL.scale);
    tableCells = 0;
    for (let i = 0; i < n; i++) {
      const l0 = Math.max(1, fL.fitted[i]!);
      const k = Math.min(1, gL[i]! / l0);
      // a mild shadow shrinks chroma roughly in proportion to lightness
      const dC = Math.hypot(ga[i]! - fa.fitted[i]! * k, gb[i]! - fb.fitted[i]! * k);
      const dL = gL[i]! - fL.fitted[i]!;
      const okL = pass === 0 ? k > 0.6 : Math.abs(dL) < tolL;
      mask[i] = dC < tolC && okL ? 1 : 0;
      tableCells += mask[i]!;
    }
    if (tableCells < n * 0.05) {
      // segmentation of the table failed (e.g. cluttered photo): keep the border model
      for (let j = 0; j < gh; j++) {
        for (let i = 0; i < gw; i++) {
          mask[j * gw + i] = i < band || j < band || i >= gw - band || j >= gh - band ? 1 : 0;
        }
      }
      break;
    }
    fL = robustSurface(gL, mask, gw, gh, 3, 0.5);
    fa = robustSurface(ga, mask, gw, gh, 2, 0.25);
    fb = robustSurface(gb, mask, gw, gh, 2, 0.25);
  }

  // 3. masked Gaussian average of the residuals of confident table cells
  const sigma = Math.max(2, 0.045 * Math.max(gw, gh));
  const wgt = new Float32Array(n);
  const rL = new Float32Array(n);
  const ra = new Float32Array(n);
  const rb = new Float32Array(n);
  const tolL = Math.max(6, 4 * fL.scale);
  const tolC = Math.max(3.0, 4 * Math.hypot(fa.scale, fb.scale));
  for (let i = 0; i < n; i++) {
    const dL = gL[i]! - fL.fitted[i]!;
    const da = ga[i]! - fa.fitted[i]!;
    const db = gb[i]! - fb.fitted[i]!;
    if (mask[i] && Math.abs(dL) < tolL && Math.hypot(da, db) < tolC) {
      wgt[i] = 1;
      rL[i] = dL;
      ra[i] = da;
      rb[i] = db;
    }
  }
  const bw = gaussianBlur(wgt, gw, gh, sigma);
  const bL = gaussianBlur(rL, gw, gh, sigma);
  const ba = gaussianBlur(ra, gw, gh, sigma);
  const bb = gaussianBlur(rb, gw, gh, sigma);
  const EPS = 0.08; // fades the correction out where there is hardly any table within reach
  const cL = new Float32Array(n);
  const ca = new Float32Array(n);
  const cb = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const d = bw[i]! + EPS;
    cL[i] = fL.fitted[i]! + bL[i]! / d;
    ca[i] = fa.fitted[i]! + ba[i]! / d;
    cb[i] = fb.fitted[i]! + bb[i]! / d;
  }

  const L0 = upsample(cL, gw, gh, w, h);
  const a0 = upsample(ca, gw, gh, w, h);
  const b0 = upsample(cb, gw, gh, w, h);

  // noise / texture scales at full plane resolution, from pixels inside accepted table cells
  const resL: number[] = [];
  const resC: number[] = [];
  const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 60000)));
  for (let y = Math.floor(step / 2); y < h; y += step) {
    const gj = Math.min(gh - 1, Math.floor(y / block));
    for (let x = Math.floor(step / 2); x < w; x += step) {
      const gi = Math.min(gw - 1, Math.floor(x / block));
      if (!wgt[gj * gw + gi]) continue;
      const o = y * w + x;
      resL.push(Math.abs(lab.L[o]! - L0[o]!));
      resC.push(Math.hypot(lab.a[o]! - a0[o]!, lab.b[o]! - b0[o]!));
    }
  }
  const sigmaL = resL.length > 50 ? 1.4826 * median(resL) : fL.scale;
  // |(da, db)| of isotropic Gaussian noise is Rayleigh distributed: median = 1.1774 * sigma
  const sigmaC = resC.length > 50 ? median(resC) / 1.1774 : Math.hypot(fa.scale, fb.scale) / Math.SQRT2;

  return { w, h, L0, a0, b0, sigmaL, sigmaC, tableFraction: tableCells / n };
}
