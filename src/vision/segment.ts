/**
 * Foreground segmentation on the working image.
 *
 *   score map  ->  hysteresis threshold  ->  morphological cleanup  ->  brush strokes  ->
 *   coin carve-out  ->  small-blob removal  ->  [GrabCut]  ->  sub-pixel edge refinement  ->
 *   contour tracing
 *
 * THE SCORE (see `computeScore`) is a shadow-aware distance to the background model, normalised
 * so that 1.0 is the automatic decision threshold:
 *   - chroma term: distance in (a*, b*) to the table chroma. For pixels darker than the table the
 *     reference is the whole segment between the table chroma and that chroma scaled down with
 *     the lightness (a shadow dims a surface but keeps its hue; how much of the saturation
 *     survives depends on the light and the camera);
 *   - bright term: how much lighter than the table the pixel is;
 *   - dark term: how much darker than the table it is BEYOND what a shadow may explain. The
 *     allowance grows with `shadowRejection` (0 = none: plain Lab distance; 0.5 = a surface dimmed
 *     to ~47 % of its lightness still counts as shadowed table; 1 = anything). On a coloured
 *     table the allowance is somewhat deeper (down to 40 %), because there the chroma term
 *     already catches grey / black objects. Independently of the table's colour and of the white
 *     balance, a pixel darker than 30 % of the table is always an object (black rubber, steel).
 * Thresholds adapt to the measured table noise / texture (robust sigma), with sane floors.
 *
 * `sensitivity` multiplies the score by 3^(2 s - 1) (0.5 = automatic), then a hysteresis threshold
 * is applied (seeds need 1.8 x the threshold, weaker pixels are kept only when connected to a
 * seed). Every step up to and including the cleanup is monotone: a higher sensitivity can only
 * add pixels.
 *
 * `cleanup` (0.5 = default) sets the opening radius (hairlines and thin bridges between blobs:
 * 1 px up to 0.5, 4 px at 1), the closing radius (narrow gaps), the size of the pinholes that
 * are filled, and the smallest detached blob that is kept (`minAreaFraction` x 1/4 at 0, x 1 at
 * 0.5, x 4 at 1). On a clean mask none of this changes anything visible, which is as it should
 * be; on a noisy one (textured table, high sensitivity) the specks go step by step.
 *
 * SUB-PIXEL EDGES: thresholding puts the boundary wherever the score crosses the threshold, which
 * is biased outwards for high-contrast objects and jagged. After the cleanup, pixels in a 2 px
 * band around the boundary get a matting-style coverage value alpha = how far their colour is
 * from the local background colour towards the local object colour (both estimated from nearby
 * confidently classified pixels, so a shadow next to the tool is part of the "background" there).
 * The mix is evaluated in linear light (a half-covered sensor pixel is half-way between the two
 * colours only before the camera's gamma). The contour is then traced at alpha = 0.5 with
 * marching squares, i.e. at the true half-way point of the edge, with sub-pixel vertices.
 *
 * KNOWN LIMITS
 *  - An object that differs from the table only by being DARKER, with the table's own hue (dark
 *    wood on wood, grey steel on a grey bench), is indistinguishable from a shadow: lower
 *    `shadowRejection`, or paint it with an 'add' stroke.
 *  - Shiny metal mirrors its surroundings; where it mirrors the table it is the table. Expect
 *    holes or nibbled edges on chrome tools lying on a neutral grey or white surface.
 *  - A shadow darker than about 40 % of the table's lightness right next to a black part of a
 *    tool is taken for the tool (raise `shadowRejection`, or erase it).
 */
import type { EllipsePx, SegmentationParams, Vec2 } from '@/core/types';
import type { OpenCv } from '@/core/wasm/loadOpenCv';
import type { BackgroundModel } from './background';
import { STROKE_ADD, STROKE_ERASE, traceContours } from './raster';
import { MatPool, type WorkImage } from './work';

// ---- tuning constants (Lab units unless noted) ----

/** Automatic chroma threshold: max(floor, K * sigmaC). */
const CHROMA_FLOOR = 4.0;
const CHROMA_K = 6.0;
/** Automatic lightness threshold: max(floor, K * sigmaL). */
const LIGHT_FLOOR = 7.0;
const LIGHT_K = 5.0;
/** Fraction of the table lightness that a shadow may remove per unit of shadowRejection. */
const SHADOW_MAX_DEPTH = 1.06;
/**
 * A neutral (grey / black) object is distinguishable from a shadow by chroma as long as the
 * dimmed table chroma exceeds this multiple of the chroma threshold.
 */
const CHROMA_REACH = 1.3;
/** The expected chroma of a shadowed table never drops below this fraction of the lit table's. */
const CHROMA_FOLLOW_MIN = 0.35;
/** A pixel darker than this fraction of the table's lightness is always an object. */
const DARK_ALWAYS = 0.3;
/** Score given to such a pixel (above the seed level of the hysteresis threshold). */
const DARK_OBJECT_SCORE = 2.2;
/** Width (in lightness ratio) of the ramp from "maybe shadow" to that score. */
const DARK_RAMP = 0.05;
/** Sensitivity gain range: score is multiplied by GAIN_BASE^(2 s - 1). */
const GAIN_BASE = 3;
/** Hysteresis: seeds must exceed the threshold by this factor. */
const SEED_FACTOR = 1.8;
/** Half-width (work px) of the band in which edges are re-estimated. */
const EDGE_BAND = 2;
/** Radius (work px) of the neighbourhood used for the local object / background colours. */
const EDGE_WINDOW = 5;
/**
 * Local object and background colours must differ by at least this much (linear light, 0..255
 * scale, RGB distance) to re-estimate an edge; otherwise the thresholded mask is kept there.
 */
const EDGE_MIN_CONTRAST = 4.0;

export function sensitivityGain(sensitivity: number): number {
  const s = Math.min(1, Math.max(0, Number.isFinite(sensitivity) ? sensitivity : 0.5));
  return Math.pow(GAIN_BASE, 2 * s - 1);
}

/** The automatic thresholds derived from the background noise (exposed for diagnostics). */
export function autoThresholds(bg: BackgroundModel): { chroma: number; light: number } {
  return {
    chroma: Math.max(CHROMA_FLOOR, CHROMA_K * bg.sigmaC),
    light: Math.max(LIGHT_FLOOR, LIGHT_K * bg.sigmaL),
  };
}

/**
 * Shadow-aware distance to the background, normalised so that 1 = automatic threshold.
 * Depends on the image, the background model and `shadowRejection` only.
 */
export function computeScore(work: WorkImage, bg: BackgroundModel, shadowRejection: number): Float32Array {
  const n = work.w * work.h;
  const out = new Float32Array(n);
  const sr = Math.min(1, Math.max(0, Number.isFinite(shadowRejection) ? shadowRejection : 0));
  const { chroma: tC, light: tL } = autoThresholds(bg);
  const invC = 1 / tC;
  const invL = 1 / tL;
  // how strongly the expected chroma follows the lightness (fully on from sr = 0.25)
  const chromaFollow = Math.min(1, sr * 4);
  // Shadow floor from the slider: a table pixel may be dimmed down to this fraction of its
  // lightness and still count as shadow.
  const sliderFloor = Math.max(0.02, 1 - SHADOW_MAX_DEPTH * sr);
  // On a COLOURED table the chroma term already separates grey / black objects from shadows down
  // to the lightness where the table's own (dimmed) chroma fades into the noise; darkness alone
  // need not count above that. This is what keeps the dark core of a shadow right next to a tool
  // out of the mask on wood, without making shadows on a grey table any deeper.
  const chromaTrust = Math.min(1, sr * 2);
  const chromaReach = CHROMA_REACH * tC;
  const { L, a, b } = work;
  const { L0, a0, b0 } = bg;
  for (let i = 0; i < n; i++) {
    const l0 = L0[i]! > 1 ? L0[i]! : 1;
    const l = L[i]!;
    const dL = l - l0;
    let k = l / l0;
    if (k > 1) k = 1;
    // A shadowed patch of table keeps its hue, with a chroma anywhere between the lit table's
    // and that scaled down with the lightness (cameras rarely do the full physical scaling):
    // measure the distance to that SEGMENT of the chroma plane, not to a point.
    // (never all the way to grey: a shadow keeps at least a good third of the table's chroma,
    // whereas a black object on a coloured table has none)
    let fLo = 1 - chromaFollow * (1 - k);
    if (fLo < CHROMA_FOLLOW_MIN) fLo = CHROMA_FOLLOW_MIN;
    const ca = a0[i]!;
    const cb = b0[i]!;
    const cc = ca * ca + cb * cb;
    let t = cc > 1e-6 ? (a[i]! * ca + b[i]! * cb) / cc : 1;
    t = t < fLo ? fLo : t > 1 ? 1 : t;
    const da = a[i]! - ca * t;
    const db = b[i]! - cb * t;
    let eL: number;
    if (dL >= 0) {
      eL = dL * invL;
    } else {
      let floor = sliderFloor;
      // lightness ratio below which a neutral object is no longer told apart by chroma; the
      // allowance is never deepened below DARK_ALWAYS + a margin, see below
      let kChroma = cc > chromaReach * chromaReach ? chromaReach / Math.sqrt(cc) : 1;
      if (kChroma < DARK_ALWAYS + 0.1) kChroma = DARK_ALWAYS + 0.1;
      if (kChroma < floor) floor -= chromaTrust * (floor - kChroma);
      const excess = floor * l0 - l;
      eL = excess > 0 ? excess * invL : 0;
      // Whatever the table's colour (and the white balance), a pixel darker than DARK_ALWAYS x
      // the table is an object, not a shadow: ramp up to a firm "object" from 0.05 above that.
      // (With the slider near its maximum the user asks for even deeper shadows to be ignored.)
      const always = sliderFloor - 0.05 < DARK_ALWAYS ? sliderFloor - 0.05 : DARK_ALWAYS;
      if (k < always + DARK_RAMP) {
        const firm = k <= always ? DARK_OBJECT_SCORE + (always - k) * 10 : (DARK_OBJECT_SCORE * (always + DARK_RAMP - k)) / DARK_RAMP;
        if (firm > eL) eL = firm;
      }
    }
    out[i] = Math.sqrt((da * da + db * db) * invC * invC + eL * eL);
  }
  return out;
}

/** Hysteresis threshold of `score * gain`: returns a 0/1 mask. */
export function thresholdScore(cv: OpenCv, score: Float32Array, w: number, h: number, gain: number): Uint8Array {
  const n = w * h;
  const low = new Uint8Array(n);
  const lowT = 1 / gain;
  const highT = SEED_FACTOR / gain;
  let any = false;
  for (let i = 0; i < n; i++) {
    if (score[i]! >= lowT) {
      low[i] = 255;
      any = true;
    }
  }
  const out = new Uint8Array(n);
  if (!any) return out;
  const pool = new MatPool();
  try {
    const src = pool.add(cv.matFromArray(h, w, cv.CV_8UC1, low));
    const labelsMat = pool.add(new cv.Mat());
    const count = cv.connectedComponents(src, labelsMat, 8, cv.CV_32S);
    const labels = new Int32Array(labelsMat.data32S);
    const keep = new Uint8Array(count);
    for (let i = 0; i < n; i++) if (score[i]! >= highT) keep[labels[i]!] = 1;
    keep[0] = 0;
    for (let i = 0; i < n; i++) out[i] = keep[labels[i]!]!;
  } finally {
    pool.free();
  }
  return out;
}

function ellipseKernel(cv: OpenCv, pool: MatPool, radius: number) {
  const k = 2 * radius + 1;
  return pool.add(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(k, k)));
}

/**
 * `cleanup` also scales the smallest blob that is kept: x 1 at the default 0.5, down to x 1/4 at
 * 0 (every speck shows) and up to x 4 at 1 (detached specks up to four times the minimum area
 * are dropped).
 */
export function cleanupAreaScale(cleanup: number): number {
  const c = Math.min(1, Math.max(0, Number.isFinite(cleanup) ? cleanup : 0.5));
  return Math.pow(4, 2 * c - 1);
}

/**
 * Radii (work px) of the cleanup operations for a given `cleanup` strength and image size. The
 * opening (which removes hairlines and thin bridges between blobs) stays at 1 px up to the
 * default 0.5 and then grows to 4 px at 1, i.e. bridges up to 9 px (1400 px image) are cut.
 */
export function cleanupRadii(cleanup: number, longSide: number): { open: number; close: number; holeArea: number } {
  const c = Math.min(1, Math.max(0, Number.isFinite(cleanup) ? cleanup : 0));
  const rel = longSide / 1400;
  return {
    open: c <= 0 ? 0 : Math.max(1, Math.round((c <= 0.5 ? 2.6 * c : 1.3 + 5.4 * (c - 0.5)) * rel)),
    close: c <= 0 ? 0 : Math.max(1, Math.round(6 * c * rel)),
    // holes smaller than this (work px^2) are filled: (longSide * 0.036 * c)^2, ~25 px square at 0.5
    holeArea: Math.pow(longSide * 0.036 * c, 2),
  };
}

/**
 * Morphological cleanup of a 0/1 mask: opening (drops specks and hairlines), closing (bridges
 * narrow gaps) and filling of small enclosed holes. All three are monotone in the mask.
 */
export function cleanupMask(cv: OpenCv, mask: Uint8Array, w: number, h: number, cleanup: number): Uint8Array {
  const radii = cleanupRadii(cleanup, Math.max(w, h));
  if (radii.open === 0 && radii.close === 0 && radii.holeArea <= 0) return mask.slice();
  const n = w * h;
  const pool = new MatPool();
  try {
    const m255 = new Uint8Array(n);
    for (let i = 0; i < n; i++) m255[i] = mask[i] ? 255 : 0;
    const cur = pool.add(cv.matFromArray(h, w, cv.CV_8UC1, m255));
    // constant 0 border so that objects are not "protected" by the image edge
    const border = new cv.Scalar(0, 0, 0, 0);
    const anchor = new cv.Point(-1, -1);
    if (radii.open > 0) {
      cv.morphologyEx(cur, cur, cv.MORPH_OPEN, ellipseKernel(cv, pool, radii.open), anchor, 1, cv.BORDER_CONSTANT, border);
    }
    if (radii.close > 0) {
      // pad so that the closing does not glue objects to the image border
      const pad = radii.close + 1;
      const padded = pool.add(new cv.Mat());
      cv.copyMakeBorder(cur, padded, pad, pad, pad, pad, cv.BORDER_CONSTANT, border);
      cv.morphologyEx(padded, padded, cv.MORPH_CLOSE, ellipseKernel(cv, pool, radii.close), anchor, 1, cv.BORDER_CONSTANT, border);
      const roi = pool.add(padded.roi(new cv.Rect(pad, pad, w, h)));
      roi.copyTo(cur);
    }
    const out = new Uint8Array(n);
    const data = new Uint8Array(cur.data);
    for (let i = 0; i < n; i++) out[i] = data[i] ? 1 : 0;
    if (radii.holeArea > 0) fillSmallHoles(cv, out, w, h, radii.holeArea);
    return out;
  } finally {
    pool.free();
  }
}

/** Fill enclosed background regions smaller than `maxArea` px^2 (in place, 0/1 mask). */
export function fillSmallHoles(cv: OpenCv, mask: Uint8Array, w: number, h: number, maxArea: number): void {
  const n = w * h;
  const pool = new MatPool();
  try {
    const inv = new Uint8Array(n);
    let anyBg = false;
    for (let i = 0; i < n; i++) {
      if (!mask[i]) {
        inv[i] = 255;
        anyBg = true;
      }
    }
    if (!anyBg) return;
    const src = pool.add(cv.matFromArray(h, w, cv.CV_8UC1, inv));
    const labelsMat = pool.add(new cv.Mat());
    const statsMat = pool.add(new cv.Mat());
    const centMat = pool.add(new cv.Mat());
    const count = cv.connectedComponentsWithStats(src, labelsMat, statsMat, centMat, 4, cv.CV_32S);
    const stats = new Int32Array(statsMat.data32S);
    const fill = new Uint8Array(count);
    let anyFill = false;
    for (let k = 1; k < count; k++) {
      const x = stats[k * 5]!;
      const y = stats[k * 5 + 1]!;
      const bw = stats[k * 5 + 2]!;
      const bh = stats[k * 5 + 3]!;
      const area = stats[k * 5 + 4]!;
      const touches = x <= 0 || y <= 0 || x + bw >= w || y + bh >= h;
      if (!touches && area < maxArea) {
        fill[k] = 1;
        anyFill = true;
      }
    }
    if (!anyFill) return;
    const labels = new Int32Array(labelsMat.data32S);
    for (let i = 0; i < n; i++) if (fill[labels[i]!]) mask[i] = 1;
  } finally {
    pool.free();
  }
}

/** Force stroke constraints onto a 0/1 mask (in place). */
export function applyConstraints(mask: Uint8Array, constraints: Int8Array | null): void {
  if (!constraints) return;
  for (let i = 0; i < mask.length; i++) {
    const c = constraints[i]!;
    if (c === STROKE_ADD) mask[i] = 1;
    else if (c === STROKE_ERASE) mask[i] = 0;
  }
}

/** Clear the mask inside the ellipse grown by `growPx` (in place). Coordinates: work px. */
export function carveEllipse(mask: Uint8Array | Float32Array, w: number, h: number, e: EllipsePx, growPx: number): void {
  const rx = e.rx + growPx;
  const ry = e.ry + growPx;
  const ca = Math.cos(e.angleRad);
  const sa = Math.sin(e.angleRad);
  const x0 = Math.max(0, Math.floor(e.cx - rx - 1));
  const x1 = Math.min(w - 1, Math.ceil(e.cx + rx + 1));
  const y0 = Math.max(0, Math.floor(e.cy - rx - 1));
  const y1 = Math.min(h - 1, Math.ceil(e.cy + rx + 1));
  for (let j = y0; j <= y1; j++) {
    const dy = j + 0.5 - e.cy;
    for (let i = x0; i <= x1; i++) {
      const dx = i + 0.5 - e.cx;
      const u = (dx * ca + dy * sa) / rx;
      const v = (-dx * sa + dy * ca) / ry;
      if (u * u + v * v <= 1) mask[j * w + i] = 0;
    }
  }
}

/**
 * Remove connected components that are too small (unless the user painted them) and the
 * crescent-shaped residue of the coin's own shadow / rim around the carved coin. In place.
 */
export function removeSmallComponents(
  cv: OpenCv,
  mask: Uint8Array,
  w: number,
  h: number,
  minArea: number,
  constraints: Int8Array | null,
  coin: EllipsePx | null,
): void {
  const n = w * h;
  const pool = new MatPool();
  try {
    const m255 = new Uint8Array(n);
    let any = false;
    for (let i = 0; i < n; i++) {
      if (mask[i]) {
        m255[i] = 255;
        any = true;
      }
    }
    if (!any) return;
    const src = pool.add(cv.matFromArray(h, w, cv.CV_8UC1, m255));
    const labelsMat = pool.add(new cv.Mat());
    const statsMat = pool.add(new cv.Mat());
    const centMat = pool.add(new cv.Mat());
    const count = cv.connectedComponentsWithStats(src, labelsMat, statsMat, centMat, 8, cv.CV_32S);
    const stats = new Int32Array(statsMat.data32S);
    const labels = new Int32Array(labelsMat.data32S);
    const drop = new Uint8Array(count);
    for (let k = 1; k < count; k++) if (stats[k * 5 + 4]! < minArea) drop[k] = 1;
    if (coin) {
      // components that live almost entirely in the ring right around the coin are its shadow
      const near = new Int32Array(count);
      const grow = 1.5;
      const rx = coin.rx * grow;
      const ry = coin.ry * grow;
      const ca = Math.cos(coin.angleRad);
      const sa = Math.sin(coin.angleRad);
      const x0 = Math.max(0, Math.floor(coin.cx - rx - 1));
      const x1 = Math.min(w - 1, Math.ceil(coin.cx + rx + 1));
      const y0 = Math.max(0, Math.floor(coin.cy - rx - 1));
      const y1 = Math.min(h - 1, Math.ceil(coin.cy + rx + 1));
      for (let j = y0; j <= y1; j++) {
        const dy = j + 0.5 - coin.cy;
        for (let i = x0; i <= x1; i++) {
          const l = labels[j * w + i]!;
          if (!l) continue;
          const dx = i + 0.5 - coin.cx;
          const u = (dx * ca + dy * sa) / rx;
          const v = (-dx * sa + dy * ca) / ry;
          if (u * u + v * v <= 1) near[l] = near[l]! + 1;
        }
      }
      const coinArea = Math.PI * coin.rx * coin.ry;
      for (let k = 1; k < count; k++) {
        const area = stats[k * 5 + 4]!;
        if (area < 1.5 * coinArea && near[k]! >= 0.7 * area) drop[k] = 1;
      }
    }
    if (constraints) {
      for (let i = 0; i < n; i++) if (constraints[i] === STROKE_ADD && labels[i]) drop[labels[i]!] = 0;
    }
    for (let i = 0; i < n; i++) if (drop[labels[i]!]) mask[i] = 0;
  } finally {
    pool.free();
  }
}

/**
 * Optional GrabCut refinement of a 0/1 mask (in place). The current mask seeds the colour models:
 * its eroded core is definite foreground, everything far from it definite background, the band
 * in between is left to the graph cut. Stroke constraints are hard labels. Runs on a reduced copy
 * (long side <= 640) for speed; the sub-pixel edge refinement afterwards restores edge precision.
 */
export function grabCutRefine(
  cv: OpenCv,
  work: WorkImage,
  mask: Uint8Array,
  constraints: Int8Array | null,
  iterations = 2,
): boolean {
  const { w, h } = work;
  const n = w * h;
  let fgCount = 0;
  for (let i = 0; i < n; i++) fgCount += mask[i]!;
  if (fgCount === 0 || fgCount === n) return false;
  const f = Math.min(1, 640 / Math.max(w, h));
  const gw = Math.max(8, Math.round(w * f));
  const gh = Math.max(8, Math.round(h * f));
  const pool = new MatPool();
  try {
    const rgbFull = pool.add(cv.matFromArray(h, w, cv.CV_8UC3, work.rgb));
    const rgb = pool.add(new cv.Mat());
    cv.resize(rgbFull, rgb, new cv.Size(gw, gh), 0, 0, cv.INTER_AREA);
    const m255 = new Uint8Array(n);
    for (let i = 0; i < n; i++) m255[i] = mask[i] ? 255 : 0;
    const mFull = pool.add(cv.matFromArray(h, w, cv.CV_8UC1, m255));
    const m = pool.add(new cv.Mat());
    cv.resize(mFull, m, new cv.Size(gw, gh), 0, 0, cv.INTER_AREA);
    cv.threshold(m, m, 127, 255, cv.THRESH_BINARY);
    const border = new cv.Scalar(0, 0, 0, 0);
    const anchor = new cv.Point(-1, -1);
    const sureFg = pool.add(new cv.Mat());
    const maybe = pool.add(new cv.Mat());
    const rIn = Math.max(2, Math.round(0.006 * Math.max(gw, gh)));
    const rOut = Math.max(6, Math.round(0.03 * Math.max(gw, gh)));
    cv.erode(m, sureFg, ellipseKernel(cv, pool, rIn), anchor, 1, cv.BORDER_CONSTANT, border);
    cv.dilate(m, maybe, ellipseKernel(cv, pool, rOut), anchor, 1, cv.BORDER_CONSTANT, border);
    const mData = new Uint8Array(m.data);
    const fgData = new Uint8Array(sureFg.data);
    const maybeData = new Uint8Array(maybe.data);
    const gc = new Uint8Array(gw * gh);
    let nFg = 0;
    let nBg = 0;
    for (let i = 0; i < gw * gh; i++) {
      let v: number;
      if (fgData[i]) v = cv.GC_FGD;
      else if (mData[i]) v = cv.GC_PR_FGD;
      else if (maybeData[i]) v = cv.GC_PR_BGD;
      else v = cv.GC_BGD;
      gc[i] = v;
    }
    if (constraints) {
      // nearest-neighbour projection of the stroke constraints
      for (let j = 0; j < gh; j++) {
        const sj = Math.min(h - 1, Math.floor(((j + 0.5) * h) / gh));
        for (let i = 0; i < gw; i++) {
          const si = Math.min(w - 1, Math.floor(((i + 0.5) * w) / gw));
          const c = constraints[sj * w + si]!;
          if (c === STROKE_ADD) gc[j * gw + i] = cv.GC_FGD;
          else if (c === STROKE_ERASE) gc[j * gw + i] = cv.GC_BGD;
        }
      }
    }
    for (let i = 0; i < gw * gh; i++) {
      if (gc[i] === cv.GC_FGD || gc[i] === cv.GC_PR_FGD) nFg++;
      else nBg++;
    }
    if (nFg < 16 || nBg < 16) return false;
    const gcMat = pool.add(cv.matFromArray(gh, gw, cv.CV_8UC1, gc));
    const bgdModel = pool.add(new cv.Mat());
    const fgdModel = pool.add(new cv.Mat());
    cv.grabCut(rgb, gcMat, new cv.Rect(0, 0, gw, gh), bgdModel, fgdModel, iterations, cv.GC_INIT_WITH_MASK);
    const res = new Uint8Array(gcMat.data);
    // nearest-neighbour back to the working grid
    for (let j = 0; j < h; j++) {
      const gj = Math.min(gh - 1, Math.floor(((j + 0.5) * gh) / h));
      for (let i = 0; i < w; i++) {
        const gi = Math.min(gw - 1, Math.floor(((i + 0.5) * gw) / w));
        const v = res[gj * gw + gi]!;
        mask[j * w + i] = v === cv.GC_FGD || v === cv.GC_PR_FGD ? 1 : 0;
      }
    }
    return true;
  } finally {
    pool.free();
  }
}

/** sRGB byte -> linear light, scaled back to 0..255. */
const SRGB_TO_LINEAR_255 = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LINEAR_255[i] = 255 * (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
}

/**
 * Sub-pixel edge refinement: returns a coverage field in [0, 1] that equals the mask away from
 * its boundary and, inside a narrow band around the boundary, the position of the pixel's colour
 * between the local background colour (0) and the local object colour (1).
 *
 * The mixing is evaluated in LINEAR light: a sensor pixel that is half covered by the tool
 * receives half of each light, but after the camera's gamma its value is not half-way between
 * the two colours (a black tool on a light table would come out about half a pixel too thin,
 * a light tool on a dark table too fat).
 */
export function refineEdges(cv: OpenCv, work: WorkImage, mask: Uint8Array): Float32Array {
  const { w, h, rgb } = work;
  const n = w * h;
  const field = new Float32Array(n);
  for (let i = 0; i < n; i++) field[i] = mask[i]!;
  const pool = new MatPool();
  let core: Uint8Array;
  let far: Uint8Array;
  try {
    const m255 = new Uint8Array(n);
    const inv = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (mask[i]) m255[i] = 255;
      else inv[i] = 255;
    }
    const kernel = ellipseKernel(cv, pool, EDGE_BAND);
    const anchor = new cv.Point(-1, -1);
    const mm = pool.add(cv.matFromArray(h, w, cv.CV_8UC1, m255));
    const mi = pool.add(cv.matFromArray(h, w, cv.CV_8UC1, inv));
    // foreground core: treat outside-the-image as background (0); background core: as background
    cv.erode(mm, mm, kernel, anchor, 1, cv.BORDER_CONSTANT, new cv.Scalar(0, 0, 0, 0));
    cv.erode(mi, mi, kernel, anchor, 1, cv.BORDER_CONSTANT, new cv.Scalar(255, 255, 255, 255));
    core = new Uint8Array(mm.data);
    far = new Uint8Array(mi.data);
  } finally {
    pool.free();
  }
  // band pixels
  const band: number[] = [];
  for (let i = 0; i < n; i++) if (!core[i] && !far[i]) band.push(i);
  if (band.length === 0 || band.length > 400_000) return field;

  // window offsets with Gaussian weights
  const R = EDGE_WINDOW;
  const offs: { dx: number; dy: number; wgt: number }[] = [];
  for (let dy = -R; dy <= R; dy++) {
    for (let dx = -R; dx <= R; dx++) {
      const d2 = dx * dx + dy * dy;
      if (d2 > R * R) continue;
      // strongly local: a tool's colour right at its edge often differs from its middle
      // (rounded handles, shaded metal), and so does the table's (shadow)
      offs.push({ dx, dy, wgt: Math.exp(-d2 / (2 * 1.8 * 1.8)) });
    }
  }
  const LUT = SRGB_TO_LINEAR_255;
  const minC2 = EDGE_MIN_CONTRAST * EDGE_MIN_CONTRAST;
  for (const idx of band) {
    const x = idx % w;
    const y = (idx - x) / w;
    let wf = 0;
    let f0 = 0;
    let f1 = 0;
    let f2 = 0;
    let wb = 0;
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    for (let q = 0; q < offs.length; q++) {
      const o = offs[q]!;
      const xx = x + o.dx;
      const yy = y + o.dy;
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const p = yy * w + xx;
      if (core[p]) {
        wf += o.wgt;
        f0 += o.wgt * LUT[rgb[p * 3]!]!;
        f1 += o.wgt * LUT[rgb[p * 3 + 1]!]!;
        f2 += o.wgt * LUT[rgb[p * 3 + 2]!]!;
      } else if (far[p]) {
        wb += o.wgt;
        b0 += o.wgt * LUT[rgb[p * 3]!]!;
        b1 += o.wgt * LUT[rgb[p * 3 + 1]!]!;
        b2 += o.wgt * LUT[rgb[p * 3 + 2]!]!;
      }
    }
    if (wf < 0.05 || wb < 0.05) continue;
    f0 /= wf;
    f1 /= wf;
    f2 /= wf;
    b0 /= wb;
    b1 /= wb;
    b2 /= wb;
    const d0 = f0 - b0;
    const d1 = f1 - b1;
    const d2 = f2 - b2;
    const dd = d0 * d0 + d1 * d1 + d2 * d2;
    if (dd < minC2) continue;
    const t = ((LUT[rgb[idx * 3]!]! - b0) * d0 + (LUT[rgb[idx * 3 + 1]!]! - b1) * d1 + (LUT[rgb[idx * 3 + 2]!]! - b2) * d2) / dd;
    // far outside [0, 1]: the pixel is not a mix of the two local colours (a dark rim on a
    // shiny tool, a highlight); the two-colour model does not apply, keep the mask's verdict
    if (t < -0.35 || t > 1.35) continue;
    field[idx] = t < 0 ? 0 : t > 1 ? 1 : t;
  }
  return field;
}

export interface WorkBlob {
  /** Outer ring in work px (pixel-corner convention), positive shoelace area in the y-down frame. */
  outer: Vec2[];
  holes: Vec2[][];
  /** Area in work px^2 (outer minus holes). */
  area: number;
  bbox: { x: number; y: number; w: number; h: number };
  centroid: Vec2;
  touchesBorder: boolean;
  /** The user painted (part of) this blob with an 'add' stroke. */
  painted: boolean;
  /** Mean of score * gain over the blob (1 = at the automatic threshold). */
  meanScore: number;
  /** Outer perimeter in work px. */
  perimeter: number;
}

function ringArea(pts: readonly Vec2[]): number {
  let a2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    a2 += p.x * q.y - q.x * p.y;
  }
  return a2 / 2;
}

function ringCentroidTimesArea(pts: readonly Vec2[]): { ax: number; ay: number; a: number } {
  let a2 = 0;
  let cx = 0;
  let cy = 0;
  const x0 = pts[0]!.x;
  const y0 = pts[0]!.y;
  for (let i = 0; i < pts.length; i++) {
    const px = pts[i]!.x - x0;
    const py = pts[i]!.y - y0;
    const qx = pts[(i + 1) % pts.length]!.x - x0;
    const qy = pts[(i + 1) % pts.length]!.y - y0;
    const cr = px * qy - qx * py;
    a2 += cr;
    cx += (px + qx) * cr;
    cy += (py + qy) * cr;
  }
  const a = a2 / 2;
  return { ax: cx / 6 + x0 * a, ay: cy / 6 + y0 * a, a };
}

/**
 * Trace the blobs of a coverage field (foreground = field >= 0.5). Components smaller than
 * `minArea` work px^2 are dropped unless painted; holes smaller than `minHoleArea` are filled.
 */
export function extractBlobs(
  cv: OpenCv,
  field: Float32Array,
  w: number,
  h: number,
  minArea: number,
  minHoleArea: number,
  constraints: Int8Array | null,
  scoreTimesGain: { score: Float32Array; gain: number } | null,
): WorkBlob[] {
  const n = w * h;
  const bin = new Uint8Array(n);
  let any = false;
  for (let i = 0; i < n; i++) {
    if (field[i]! >= 0.5) {
      bin[i] = 255;
      any = true;
    }
  }
  if (!any) return [];
  const pool = new MatPool();
  let labels: Int32Array;
  let stats: Int32Array;
  let count: number;
  try {
    const src = pool.add(cv.matFromArray(h, w, cv.CV_8UC1, bin));
    const labelsMat = pool.add(new cv.Mat());
    const statsMat = pool.add(new cv.Mat());
    const centMat = pool.add(new cv.Mat());
    count = cv.connectedComponentsWithStats(src, labelsMat, statsMat, centMat, 8, cv.CV_32S);
    labels = new Int32Array(labelsMat.data32S);
    stats = new Int32Array(statsMat.data32S);
  } finally {
    pool.free();
  }
  const painted = new Uint8Array(count);
  const scoreSum = new Float64Array(count);
  if (constraints || scoreTimesGain) {
    for (let i = 0; i < n; i++) {
      const l = labels[i]!;
      if (!l) continue;
      if (constraints && constraints[i] === STROKE_ADD) painted[l] = 1;
      if (scoreTimesGain) scoreSum[l] = scoreSum[l]! + scoreTimesGain.score[i]!;
    }
  }
  const rings = traceContours(field, w, h, 0.5);
  const outers: (Vec2[] | null)[] = new Array<Vec2[] | null>(count).fill(null);
  const outerArea = new Float64Array(count);
  const holes: Vec2[][][] = Array.from({ length: count }, () => []);
  for (const ring of rings) {
    const l = labels[ring.seedPixel]!;
    if (!l) continue;
    if (ring.signedArea > 0) {
      if (ring.signedArea > outerArea[l]!) {
        outerArea[l] = ring.signedArea;
        outers[l] = ring.points;
      }
    } else if (-ring.signedArea >= minHoleArea) {
      holes[l]!.push(ring.points);
    }
  }
  const blobs: WorkBlob[] = [];
  for (let l = 1; l < count; l++) {
    const outer = outers[l];
    if (!outer) continue;
    let area = outerArea[l]!;
    const oc = ringCentroidTimesArea(outer);
    let ax = oc.ax;
    let ay = oc.ay;
    for (const hole of holes[l]!) {
      const hc = ringCentroidTimesArea(hole); // negative area
      area += hc.a;
      ax += hc.ax;
      ay += hc.ay;
    }
    if (!(area > 0)) continue;
    if (area < minArea && !painted[l]) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let per = 0;
    for (let i = 0; i < outer.length; i++) {
      const p = outer[i]!;
      const q = outer[(i + 1) % outer.length]!;
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
      per += Math.hypot(q.x - p.x, q.y - p.y);
    }
    const sx = stats[l * 5]!;
    const sy = stats[l * 5 + 1]!;
    const sw = stats[l * 5 + 2]!;
    const sh = stats[l * 5 + 3]!;
    const pixArea = stats[l * 5 + 4]!;
    blobs.push({
      outer,
      holes: holes[l]!,
      area,
      bbox: { x: minX, y: minY, w: maxX - minX, h: maxY - minY },
      centroid: { x: ax / area, y: ay / area },
      touchesBorder: sx <= 0 || sy <= 0 || sx + sw >= w || sy + sh >= h,
      painted: painted[l] === 1,
      meanScore: scoreTimesGain && pixArea > 0 ? (scoreSum[l]! / pixArea) * scoreTimesGain.gain : Infinity,
      perimeter: per,
    });
  }
  return blobs;
}

export { ringArea };

export interface SegmentStages {
  /** 0/1 mask right after the hysteresis threshold */
  raw?: Uint8Array;
  /** 0/1 mask after cleanup, strokes, coin carve-out and small-blob removal (and GrabCut) */
  clean?: Uint8Array;
  /** final coverage field (contours are traced at 0.5) */
  field?: Float32Array;
}

export interface SegmentInput {
  cv: OpenCv;
  work: WorkImage;
  /** from `computeScore` for `params.shadowRejection` */
  score: Float32Array;
  params: SegmentationParams;
  /** stroke constraints on the working grid, or null */
  constraints: Int8Array | null;
  /** coin ellipse in work px, or null */
  coin: EllipsePx | null;
  /** receives intermediate masks (debugging / tests) */
  stages?: SegmentStages;
}

/** Run the segmentation pipeline (see the file header) and return the traced blobs. */
export function segment(input: SegmentInput): WorkBlob[] {
  const { cv, work, score, params, constraints, coin } = input;
  const { w, h } = work;
  const n = w * h;
  const gain = sensitivityGain(params.sensitivity);
  const raw = thresholdScore(cv, score, w, h, gain);
  if (input.stages) input.stages.raw = raw;
  const mask = cleanupMask(cv, raw, w, h, params.cleanup);
  applyConstraints(mask, constraints);
  if (coin) carveEllipse(mask, w, h, coin, 1.5);
  const minFrac = Math.max(0, Number.isFinite(params.minAreaFraction) ? params.minAreaFraction : 0);
  const minArea = Math.max(4, minFrac * n * cleanupAreaScale(params.cleanup));
  removeSmallComponents(cv, mask, w, h, minArea, constraints, coin);
  if (params.refine === 'grabcut') {
    if (grabCutRefine(cv, work, mask, constraints)) {
      const radii = cleanupRadii(Math.min(params.cleanup, 0.5), Math.max(w, h));
      if (radii.holeArea > 0) fillSmallHoles(cv, mask, w, h, radii.holeArea);
      applyConstraints(mask, constraints);
      if (coin) carveEllipse(mask, w, h, coin, 1.5);
      removeSmallComponents(cv, mask, w, h, minArea, constraints, coin);
    }
  }
  if (input.stages) input.stages.clean = mask.slice();
  const field = refineEdges(cv, work, mask);
  if (constraints) {
    for (let i = 0; i < n; i++) {
      const c = constraints[i]!;
      if (c === STROKE_ADD) field[i] = 1;
      else if (c === STROKE_ERASE) field[i] = 0;
    }
  }
  if (coin) carveEllipse(field, w, h, coin, 1.5);
  if (input.stages) input.stages.field = field;
  const holeArea = cleanupRadii(params.cleanup, Math.max(w, h)).holeArea;
  return extractBlobs(cv, field, w, h, minArea, holeArea, constraints, { score, gain });
}
