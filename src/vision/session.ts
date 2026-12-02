/**
 * PhotoSession: one photo + everything that only depends on its pixels (working image,
 * background model, coin candidates), so that re-running the analysis after a slider change or a
 * brush stroke only repeats the cheap part (threshold, cleanup, contours).
 *
 * A session owns plain typed arrays only (no WASM memory), so dropping the reference is enough to
 * free it. It keeps a reference to the full-resolution RGBA (needed to refine coin edges at full
 * resolution); do not mutate the pixels while the session is alive.
 */
import { rdpSimplifyClosed } from '@/core/geometry2d';
import type {
  CoinCandidate,
  DetectedBlob,
  EllipsePx,
  ImageSize,
  MaskStroke,
  PhotoAnalysis,
  RgbaImage,
  Ring,
  SegmentationParams,
  Vec2,
} from '@/core/types';
import type { OpenCv } from '@/core/wasm/loadOpenCv';
import { estimateBackground, type BackgroundModel } from './background';
import { estimateCameraTiltDeg, tiltAutoThresholds } from './calibration';
import {
  dedupeEllipses,
  detectEllipseCandidates,
  rankCoinCandidates,
  refineEllipse,
  scoreCoin,
  SMALL_COIN_PX,
  coinResolutionFactor,
  UNCERTAIN_COIN_SCORE,
  type PixelSource,
  type RefineOptions,
  type RefineResult,
} from './coin';
import { ellipseToRing, normalizeEllipse, pointInEllipse } from './ellipse';
import { rasterizeStrokes } from './raster';
import { computeScore, segment, sensitivityGain, thresholdScore, type SegmentStages, type WorkBlob } from './segment';
import { buildWorkImage, MatPool, type WorkImage } from './work';

/** Coin candidates below this score are not reported at all. */
const MIN_CANDIDATE_SCORE = 0.08;
/**
 * The best candidate must reach this score to be returned as `coin` at all ("is it a coin?";
 * the resolution factor of the score is left out of this question: a small coin is still a
 * coin). Between this and UNCERTAIN_COIN_SCORE (0.5) it is a best guess for the UI to show,
 * and comes with an explicit warning to check and adjust the ring.
 */
const MIN_COIN_SCORE = 0.3;
/** Vertex reduction tolerance for blob rings, in work px (~0.03 mm in a typical photo). */
const RING_SIMPLIFY_TOL = 0.25;
/** A kept blob smaller than this multiple of the minimum area is labelled 'noise'. */
const NOISE_AREA_FACTOR = 3;
/** Mean score (threshold = 1, seed level = 1.8) below which a blob is a faint smear, not a tool. */
const FAINT_BLOB_SCORE = 1.5;

/** Coarse (working-resolution) radial search: the start may be off by a lot. */
const COARSE: RefineOptions = {
  tMin: 0.6,
  tMax: 1.5,
  tol: 0.012,
  minTolPx: 0.7,
  guideTol: 0.04,
  samples: 40,
  maxShells: 4,
};
/** Fine (full-resolution) radial search around a coarse result. */
const FINE: RefineOptions = { tMin: 0.85, tMax: 1.15, tol: 0.006, minTolPx: 0.6, guideTol: 0.03, samples: 80, maxShells: 6 };

export interface AnalyzeOptions {
  /**
   * Manually placed coin (full-res photo px). When given, it is used as the coin: its area is
   * kept out of the tool blobs and it is returned as `coin` with score 1. Automatic candidates
   * are still listed in `coinCandidates`.
   */
  coinOverride?: EllipsePx | null;
  /** Receives intermediate data (debug overlays, tests). */
  debug?: AnalysisDebug;
}

export interface AnalysisDebug {
  work?: WorkImage;
  background?: BackgroundModel;
  score?: Float32Array;
  stages?: SegmentStages;
  timings?: Record<string, number>;
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function clamp01(v: number, fallback: number): number {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback;
}

/** Normalise user parameters (clamp, defaults for junk). */
export function sanitizeParams(p: SegmentationParams): SegmentationParams {
  return {
    sensitivity: clamp01(p.sensitivity, 0.5),
    shadowRejection: clamp01(p.shadowRejection, 0.5),
    cleanup: clamp01(p.cleanup, 0.5),
    minAreaFraction: Number.isFinite(p.minAreaFraction) ? Math.min(0.5, Math.max(0, p.minAreaFraction)) : 0.0005,
    refine: p.refine === 'grabcut' ? 'grabcut' : 'none',
  };
}

export class PhotoSession {
  readonly size: ImageSize;
  private readonly cv: OpenCv;
  private readonly img: RgbaImage;
  private readonly work: WorkImage;
  private readonly bg: BackgroundModel;
  private readonly scores = new Map<number, Float32Array>();
  private coins: CoinCandidate[] | null = null;
  private defaultMask: Uint8Array | null = null;
  private defaultLabels: { labels: Int32Array; areas: Int32Array; stats: Int32Array } | null = null;
  private memo: { key: string; result: PhotoAnalysis } | null = null;
  /** ms spent building the session (working image + background model) */
  readonly setupMs: number;

  constructor(cv: OpenCv, img: RgbaImage) {
    const t0 = now();
    this.cv = cv;
    this.img = img;
    this.size = { width: img.width, height: img.height };
    this.work = buildWorkImage(cv, img);
    this.bg = estimateBackground({ w: this.work.w, h: this.work.h, L: this.work.L, a: this.work.a, b: this.work.b });
    this.setupMs = now() - t0;
  }

  private scoreFor(shadowRejection: number): Float32Array {
    const key = Math.round(shadowRejection * 1000);
    let s = this.scores.get(key);
    if (!s) {
      s = computeScore(this.work, this.bg, shadowRejection);
      // keep the default plus the two most recent maps
      if (this.scores.size >= 3) {
        for (const k of this.scores.keys()) {
          if (k !== 500) {
            this.scores.delete(k);
            break;
          }
        }
      }
      this.scores.set(key, s);
    }
    return s;
  }

  /** Raw foreground mask (work grid, 0/1) with default parameters; used to judge coin isolation. */
  private tableMask(): Uint8Array {
    if (!this.defaultMask) {
      this.defaultMask = thresholdScore(this.cv, this.scoreFor(0.5), this.work.w, this.work.h, sensitivityGain(0.5));
    }
    return this.defaultMask;
  }

  /** Connected components of the default-parameter foreground mask (work grid). */
  private tableLabels(): { labels: Int32Array; areas: Int32Array; stats: Int32Array } {
    if (!this.defaultLabels) {
      const { w, h } = this.work;
      const mask = this.tableMask();
      const m255 = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) m255[i] = mask[i] ? 255 : 0;
      const pool = new MatPool();
      try {
        const cv = this.cv;
        const src = pool.add(cv.matFromArray(h, w, cv.CV_8UC1, m255));
        const labelsMat = pool.add(new cv.Mat());
        const statsMat = pool.add(new cv.Mat());
        const centMat = pool.add(new cv.Mat());
        const count = cv.connectedComponentsWithStats(src, labelsMat, statsMat, centMat, 8, cv.CV_32S);
        const stats = new Int32Array(statsMat.data32S);
        const areas = new Int32Array(count);
        for (let k = 0; k < count; k++) areas[k] = stats[k * 5 + 4]!;
        this.defaultLabels = { labels: new Int32Array(labelsMat.data32S), areas, stats };
      } finally {
        pool.free();
      }
    }
    return this.defaultLabels;
  }

  /**
   * True if a (work-px) ellipse is a round PART of a much bigger object (the ring end of a
   * wrench, a pivot bolt, a socket in a rail): the foreground blob under its rim extends far
   * beyond it. A coin is its own blob (or, without colour contrast, no blob at all).
   */
  private attached(e: EllipsePx): boolean {
    const { labels, areas } = this.tableLabels();
    const { w, h } = this.work;
    const ca = Math.cos(e.angleRad);
    const sa = Math.sin(e.angleRad);
    const votes = new Map<number, number>();
    let total = 0;
    for (const shrink of [0.9, 0.75]) {
      for (let k = 0; k < 48; k++) {
        const t = (k / 48) * 2 * Math.PI;
        const u = e.rx * shrink * Math.cos(t);
        const v = e.ry * shrink * Math.sin(t);
        const x = Math.floor(e.cx + u * ca - v * sa);
        const y = Math.floor(e.cy + u * sa + v * ca);
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        total++;
        const l = labels[y * w + x]!;
        if (l > 0) votes.set(l, (votes.get(l) ?? 0) + 1);
      }
    }
    const ellipseArea = Math.PI * e.rx * e.ry;
    for (const [label, n] of votes) {
      if (n >= 0.35 * total && areas[label]! > 2 * ellipseArea) return true;
    }
    return false;
  }

  private workSource(): PixelSource {
    return { data: this.work.rgb, width: this.work.w, height: this.work.h, channels: 3 };
  }

  private fullSource(): PixelSource {
    return { data: this.img.data, width: this.img.width, height: this.img.height, channels: 4 };
  }

  private toFull(e: EllipsePx): EllipsePx {
    const { sx, sy, scale } = this.work;
    return { cx: e.cx / sx, cy: e.cy / sy, rx: e.rx / scale, ry: e.ry / scale, angleRad: e.angleRad };
  }

  private toWork(e: EllipsePx): EllipsePx {
    const { sx, sy, scale } = this.work;
    return { cx: e.cx * sx, cy: e.cy * sy, rx: e.rx * scale, ry: e.ry * scale, angleRad: e.angleRad };
  }

  /** Fraction of the ring just outside a (work-px) ellipse that is not foreground. */
  private isolation(e: EllipsePx): number {
    const mask = this.tableMask();
    const { w, h } = this.work;
    const ca = Math.cos(e.angleRad);
    const sa = Math.sin(e.angleRad);
    let total = 0;
    let free = 0;
    for (const grow of [1.15, 1.25, 1.35]) {
      for (let k = 0; k < 72; k++) {
        const t = (k / 72) * 2 * Math.PI;
        const u = e.rx * grow * Math.cos(t);
        const v = e.ry * grow * Math.sin(t);
        const x = Math.floor(e.cx + u * ca - v * sa);
        const y = Math.floor(e.cy + u * sa + v * ca);
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        total++;
        if (!mask[y * w + x]) free++;
      }
    }
    return total > 0 ? free / total : 0;
  }

  /** Coarse (work image) then fine (full resolution) refinement of one start ellipse (work px). */
  private refineBoth(startWork: EllipsePx, coarse: RefineOptions): { result: RefineResult; work: EllipsePx } | null {
    const centreW = { x: this.work.w / 2, y: this.work.h / 2 };
    const c = refineEllipse(this.cv, this.workSource(), startWork, { ...coarse, imageCentre: centreW });
    if (!c) return null;
    return this.refineFine(c);
  }

  private refineFine(c: RefineResult): { result: RefineResult; work: EllipsePx } | null {
    const centreF = { x: this.img.width / 2, y: this.img.height / 2 };
    const opts = { ...FINE, imageCentre: centreF };
    let start = this.toFull(c.ellipse);
    let f = refineEllipse(this.cv, this.fullSource(), start, opts);
    if (!f) return null;
    // The search is local (rays from the start centre, +-15 % of the start radius). While the
    // result moves away from where the search started, search again around the result: a ring
    // that was at or beyond the rim of the previous search (the coin's real outer edge, when the
    // start sat on a relief ring) is then well inside it.
    for (let pass = 0; pass < 3; pass++) {
      const moved =
        Math.hypot(f.ellipse.cx - start.cx, f.ellipse.cy - start.cy) > 0.02 * start.rx ||
        Math.abs(f.ellipse.rx / start.rx - 1) > 0.03 ||
        Math.abs(f.ellipse.ry / start.ry - 1) > 0.03;
      if (!moved) break;
      start = f.ellipse;
      const again = refineEllipse(this.cv, this.fullSource(), start, opts);
      if (!again || !again.closed) break;
      f = again;
    }
    // Outward probe. A search that started on an inner ring (the groove, the inner edge of the
    // rim) and did not move has never looked beyond +15 % of that ring. Search once more around a
    // 10 % larger start: both the ring found so far and whatever lies up to 26 % outside it are
    // then in range, and the same outermost-ring rule decides. Only a concentric, clearly larger
    // closed outline replaces the result.
    for (let probe = 0; f.closed && probe < 2; probe++) {
      const s = f.ellipse;
      const outer = refineEllipse(this.cv, this.fullSource(), { ...s, rx: s.rx * 1.1, ry: s.ry * 1.1 }, opts);
      if (!outer || !outer.closed) break;
      const o = outer.ellipse;
      const larger = o.rx * o.ry > 1.03 * s.rx * s.ry && o.ry > s.ry && o.rx > s.rx;
      const concentric = Math.hypot(o.cx - s.cx, o.cy - s.cy) <= Math.max(1.5, 0.02 * s.rx);
      if (!larger || !concentric) break;
      f = outer;
    }
    return { result: f, work: this.toWork(f.ellipse) };
  }

  /** All automatic coin candidates (full-res px), best first. Cached. */
  coinCandidates(): CoinCandidate[] {
    if (this.coins) return this.coins;
    const cv = this.cv;
    const { w, h } = this.work;
    // detection image: long side <= 720
    const ds = Math.min(1, 720 / Math.max(w, h));
    const dw = Math.max(1, Math.round(w * ds));
    const dh = Math.max(1, Math.round(h * ds));
    let det: Uint8Array = this.work.gray;
    if (ds < 1) {
      const pool = new MatPool();
      try {
        const src = pool.add(cv.matFromArray(h, w, cv.CV_8UC1, this.work.gray));
        const dst = pool.add(new cv.Mat());
        cv.resize(src, dst, new cv.Size(dw, dh), 0, 0, cv.INTER_AREA);
        det = new Uint8Array(dst.data);
      } finally {
        pool.free();
      }
    }
    const longDet = Math.max(dw, dh);
    // radius range searched: 1.1 % .. 13 % of the long side (a 30 mm coin fills 13 % in a photo
    // only 115 mm long; anything bigger leaves no room for a tool)
    const rough = detectEllipseCandidates(cv, det, dw, dh, Math.max(5, 0.011 * longDet), 0.13 * longDet).map((e) => ({
      cx: (e.cx * w) / dw,
      cy: (e.cy * h) / dh,
      rx: e.rx / ds,
      ry: e.ry / ds,
      angleRad: e.angleRad,
    }));
    // Round blobs of the colour segmentation are candidates too: a coin that differs from the
    // table in colour but not in lightness has no edge in the grey image at all.
    {
      const { areas, stats } = this.tableLabels();
      const longW = Math.max(w, h);
      const minR = Math.max(5 / ds, 0.011 * longW);
      const maxR = 0.13 * longW;
      for (let k = 1; k < areas.length; k++) {
        const bw = stats[k * 5 + 2]!;
        const bh = stats[k * 5 + 3]!;
        const r = (bw + bh) / 4;
        if (r < minR || r > maxR) continue;
        const aspect = bw / bh;
        const fill = areas[k]! / ((Math.PI / 4) * bw * bh);
        if (aspect < 0.75 || aspect > 1.33 || fill < 0.8 || fill > 1.12) continue;
        rough.push({ cx: stats[k * 5]! + bw / 2, cy: stats[k * 5 + 1]! + bh / 2, rx: bw / 2, ry: bh / 2, angleRad: 0 });
      }
    }
    // bigger first: when two rough fits coincide, either will do
    rough.sort((p, q) => q.rx - p.rx || p.cy - q.cy || p.cx - q.cx);
    const starts = dedupeEllipses(rough, (e) => e, 0.15).slice(0, 48);
    const coarse: RefineResult[] = [];
    for (const s of starts) {
      const r = refineEllipse(cv, this.workSource(), s, { ...COARSE, imageCentre: { x: w / 2, y: h / 2 } });
      if (r && r.support >= 0.5) coarse.push(r);
    }
    coarse.sort((p, q) => q.support * q.coverage - p.support * p.coverage || q.ellipse.rx - p.ellipse.rx);
    const unique = dedupeEllipses(coarse, (r) => r.ellipse, 0.06).slice(0, 8);
    const longFull = Math.max(this.img.width, this.img.height);
    const cands: CoinCandidate[] = [];
    for (const c of unique) {
      const fine = this.refineFine(c);
      if (!fine) continue;
      let score = scoreCoin({ result: fine.result, imageLongSide: longFull, isolation: this.isolation(fine.work) });
      if (this.attached(fine.work)) score *= 0.2;
      cands.push({ ellipse: fine.result.ellipse, score });
    }
    const centreF = { x: this.img.width / 2, y: this.img.height / 2 };
    const ranked = rankCoinCandidates(dedupeEllipses(cands.sort((p, q) => q.score - p.score), (c) => c.ellipse, 0.04), centreF).filter(
      (c) => c.score >= MIN_CANDIDATE_SCORE,
    );
    this.coins = ranked.slice(0, 8);
    return this.coins;
  }

  /**
   * Refine a coin ellipse near a user-indicated circle (centre + radius in full-res photo px; the
   * radius may be off by a factor of ~2 and the centre anywhere on the coin).
   */
  refineCoinAt(approx: { cx: number; cy: number; r: number }): CoinCandidate | null {
    if (![approx.cx, approx.cy, approx.r].every(Number.isFinite) || !(approx.r > 0)) return null;
    const cv = this.cv;
    const { w, h, sx, sy, scale } = this.work;
    const ax = approx.cx * sx;
    const ay = approx.cy * sy;
    const ar = Math.max(4, approx.r * scale);
    const starts: EllipsePx[] = [{ cx: ax, cy: ay, rx: ar, ry: ar, angleRad: 0 }];
    // local candidates from a crop of the working grey image
    const half = Math.ceil(2.6 * ar + 8);
    const x0 = Math.max(0, Math.floor(ax - half));
    const y0 = Math.max(0, Math.floor(ay - half));
    const x1 = Math.min(w, Math.ceil(ax + half));
    const y1 = Math.min(h, Math.ceil(ay + half));
    const cw = x1 - x0;
    const ch = y1 - y0;
    if (cw >= 16 && ch >= 16) {
      const crop = new Uint8Array(cw * ch);
      for (let j = 0; j < ch; j++) crop.set(this.work.gray.subarray((y0 + j) * w + x0, (y0 + j) * w + x0 + cw), j * cw);
      // shrink big crops: candidates only need to be rough
      const f = Math.min(1, 420 / Math.max(cw, ch));
      let det = crop;
      let dw = cw;
      let dh = ch;
      if (f < 1) {
        dw = Math.max(8, Math.round(cw * f));
        dh = Math.max(8, Math.round(ch * f));
        const pool = new MatPool();
        try {
          const src = pool.add(cv.matFromArray(ch, cw, cv.CV_8UC1, crop));
          const dst = pool.add(new cv.Mat());
          cv.resize(src, dst, new cv.Size(dw, dh), 0, 0, cv.INTER_AREA);
          det = new Uint8Array(dst.data);
        } finally {
          pool.free();
        }
      }
      const fx = dw / cw;
      const fy = dh / ch;
      const fm = (fx + fy) / 2;
      for (const e of detectEllipseCandidates(cv, det, dw, dh, Math.max(4, 0.35 * ar * fm), 2.4 * ar * fm)) {
        starts.push({ cx: e.cx / fx + x0, cy: e.cy / fy + y0, rx: e.rx / fm, ry: e.ry / fm, angleRad: e.angleRad });
      }
    }
    // (The cached automatic candidates are deliberately NOT used as starts: the answer must not
    // depend on whether an analysis happened to run before.)
    // Round colour blobs under the click, as in the automatic detection.
    {
      const { labels, areas, stats } = this.tableLabels();
      const xi = Math.min(w - 1, Math.max(0, Math.floor(ax)));
      const yi = Math.min(h - 1, Math.max(0, Math.floor(ay)));
      const k = labels[yi * w + xi]!;
      if (k > 0) {
        const bw = stats[k * 5 + 2]!;
        const bh = stats[k * 5 + 3]!;
        const fill = areas[k]! / ((Math.PI / 4) * bw * bh);
        if (bw / bh > 0.75 && bw / bh < 1.33 && fill > 0.8 && fill < 1.12) {
          starts.push({ cx: stats[k * 5]! + bw / 2, cy: stats[k * 5 + 1]! + bh / 2, rx: bw / 2, ry: bh / 2, angleRad: 0 });
        }
      }
    }

    const plausible = starts.filter((e) => {
      const d = Math.hypot(e.cx - ax, e.cy - ay);
      return (d <= Math.max(ar, e.rx) || pointInEllipse(e, ax, ay)) && e.rx >= 0.3 * ar && e.rx <= 3 * ar;
    });
    const unique = dedupeEllipses(plausible, (e) => e, 0.1).slice(0, 16);
    const longFull = Math.max(this.img.width, this.img.height);
    const scored: CoinCandidate[] = [];
    for (let i = 0; i < unique.length; i++) {
      const start = unique[i]!;
      // the user's own circle may be far off: search wider around it
      const opts: RefineOptions = i === 0 ? { ...COARSE, tMin: 0.45, tMax: 1.9 } : COARSE;
      const r = this.refineBoth(start, opts);
      if (!r) continue;
      const e = r.work;
      const d = Math.hypot(e.cx - ax, e.cy - ay);
      // must still be "the thing the user pointed at"
      if (d > Math.max(ar, e.rx) && !pointInEllipse(e, ax, ay)) continue;
      const base = scoreCoin({ result: r.result, imageLongSide: longFull, isolation: null });
      // Which object the user means is decided by where the click is, mildly. The SIZE of the
      // guess plays no part: a small circle drawn on a coin must not favour its inner rings.
      const proximity = Math.exp(-0.5 * Math.pow(d / Math.max(ar, e.rx), 2));
      scored.push({ ellipse: r.result.ellipse, score: base * (0.6 + 0.4 * proximity) });
    }
    if (scored.length === 0) return null;
    // prefer the outer one of concentric fits, exactly like the automatic detection
    const ranked = rankCoinCandidates(dedupeEllipses(scored.sort((p, q) => q.score - p.score), (c) => c.ellipse, 0.04), {
      x: this.img.width / 2,
      y: this.img.height / 2,
    });
    const best = ranked[0]!;
    return best.score >= 0.12 ? { ellipse: normalizeEllipse(best.ellipse), score: Math.min(1, best.score) } : null;
  }

  private toDetected(blob: WorkBlob, id: string, kind: DetectedBlob['kind']): DetectedBlob {
    const { sx, sy } = this.work;
    const map = (ring: Vec2[]): Ring => {
      const simple = ring.length > 8 ? rdpSimplifyClosed(ring, RING_SIMPLIFY_TOL) : ring;
      return simple.map((p) => ({ x: p.x / sx, y: p.y / sy }));
    };
    return {
      id,
      outerPx: map(blob.outer),
      holesPx: blob.holes.map(map),
      areaPx: blob.area / (sx * sy),
      bboxPx: { x: blob.bbox.x / sx, y: blob.bbox.y / sy, w: blob.bbox.w / sx, h: blob.bbox.h / sy },
      centroidPx: { x: blob.centroid.x / sx, y: blob.centroid.y / sy },
      touchesBorder: blob.touchesBorder,
      kind,
    };
  }

  private coinBlob(e: EllipsePx): DetectedBlob {
    const ring = ellipseToRing(e, 128);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of ring) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
    const touches = minX <= 1 || minY <= 1 || maxX >= this.img.width - 1 || maxY >= this.img.height - 1;
    return {
      id: 'coin',
      outerPx: ring,
      holesPx: [],
      areaPx: Math.PI * e.rx * e.ry,
      bboxPx: { x: minX, y: minY, w: maxX - minX, h: maxY - minY },
      centroidPx: { x: e.cx, y: e.cy },
      touchesBorder: touches,
      kind: 'coin',
    };
  }

  /** Segment the photo and find the coin. Results are memoised for identical inputs. */
  analyze(paramsIn: SegmentationParams, strokes?: readonly MaskStroke[], opts: AnalyzeOptions = {}): PhotoAnalysis {
    const t0 = now();
    const params = sanitizeParams(paramsIn);
    const override = opts.coinOverride ? normalizeEllipse(opts.coinOverride) : null;
    const key = JSON.stringify([params, strokes ?? [], override]);
    if (!opts.debug && this.memo && this.memo.key === key) {
      return { ...this.memo.result, elapsedMs: now() - t0 };
    }
    const timings: Record<string, number> = { setup: this.setupMs };
    const warnings: string[] = [];
    const { w, h, scale } = this.work;

    let t = now();
    const candidates = this.coinCandidates();
    timings.coin = now() - t;
    let coin: CoinCandidate | null = null;
    if (override) coin = { ellipse: override, score: 1 };
    else if (candidates.length > 0 && candidates[0]!.score >= MIN_COIN_SCORE * coinResolutionFactor(candidates[0]!.ellipse)) coin = candidates[0]!;

    t = now();
    const score = this.scoreFor(params.shadowRejection);
    const constraints = rasterizeStrokes(strokes, scale, w, h);
    const stages: SegmentStages | undefined = opts.debug ? {} : undefined;
    const workBlobs = segment({
      cv: this.cv,
      work: this.work,
      score,
      params,
      constraints,
      coin: coin ? this.toWork(coin.ellipse) : null,
      stages,
    });
    timings.segment = now() - t;

    // deterministic order: largest first, ties by position
    workBlobs.sort((p, q) => q.area - p.area || p.centroid.y - q.centroid.y || p.centroid.x - q.centroid.x);
    const minArea = Math.max(4, params.minAreaFraction * w * h);
    const blobs: DetectedBlob[] = [];
    let index = 0;
    for (const b of workBlobs) {
      index++;
      let kind: DetectedBlob['kind'] = 'tool';
      if (!b.painted) {
        const meanWidth = b.perimeter > 0 ? (2 * b.area) / b.perimeter : 0;
        if (b.area < NOISE_AREA_FACTOR * minArea) kind = 'noise';
        else if (meanWidth < 2.5) kind = 'noise'; // hairline: a wire, a scratch, a table edge
        else if (b.touchesBorder && b.meanScore < 1.6) kind = 'noise'; // faint smear at the photo edge
        // A patch that is only just above the threshold on average hangs on a few seed pixels:
        // table texture brought out by a high sensitivity. (A real object, however faint, is
        // above the SEED level, 1.8, over most of its area.)
        else if (b.meanScore < FAINT_BLOB_SCORE) kind = 'noise';
      }
      blobs.push(this.toDetected(b, `b${index}`, kind));
    }
    if (coin) blobs.push(this.coinBlob(coin.ellipse));

    // ---- warnings ----
    if (!coin) {
      warnings.push(
        candidates.length > 0
          ? 'No coin was found with confidence. Click the coin in the photo to mark it (a click works on faint and small coins as well).'
          : 'No coin found. Click the coin in the photo to mark it (a click works on faint and small coins as well).',
      );
    } else {
      const e = coin.ellipse;
      if (!override && coin.score < UNCERTAIN_COIN_SCORE) {
        warnings.push(
          'The coin ring is a low-confidence guess. Check that it sits on the outer edge of the coin and drag it into place if it is off: every size in the result depends on it.',
        );
      }
      // Tilt: only speak up when the coin is flatter than fit noise plus an ordinary hand-held
      // "straight down" photo can explain at this position in the frame (see calibration.ts).
      // An off-centre coin exaggerates a small tilt, so the figure quoted is the position-aware
      // estimate, and deliberately vague.
      const flattening = 1 - e.ry / e.rx;
      const limits = tiltAutoThresholds(e, { imageSize: this.size });
      if (flattening > limits.start) {
        const pct = (flattening * 100).toFixed(flattening < 0.0995 ? 1 : 0);
        // a LOWER bound (see estimateCameraTiltDeg), hence "or more"
        const deg = Math.max(1, Math.round(estimateCameraTiltDeg(e, this.size)));
        if (!override && coin.score < UNCERTAIN_COIN_SCORE) {
          // an oval GUESS says more about the fit than about the camera
          warnings.push(
            `The coin ring is oval (${pct} % narrower one way). With a ring this uncertain that may be the fit rather than the camera angle: set the ring on the coin first.`,
          );
        } else {
          warnings.push(
            flattening > limits.full
              ? `The coin looks clearly oval (${pct} % narrower one way): the photo was taken at an angle, about ${deg} degrees or more. Retake it from straight above for accurate sizes.`
              : `The coin looks slightly oval (${pct} % narrower one way), more than a level camera explains: the photo may have been taken at an angle of about ${deg} degrees or more. Sizes away from the coin can be off by a few percent; a photo from straight above is more accurate.`,
          );
        }
      }
      if (e.rx * 2 < SMALL_COIN_PX) {
        const px = Math.round(e.rx * 2);
        warnings.push(
          `The coin is only ${px} px across in this photo, so one pixel is ${(100 / px).toFixed(1)} % of its size and its rim is hard to make out. For accurate sizes take the photo from closer up or at a higher resolution, and check the ring.`,
        );
      }
      const m = 2;
      if (e.cx - e.rx < m || e.cy - e.rx < m || e.cx + e.rx > this.img.width - m || e.cy + e.rx > this.img.height - m) {
        warnings.push('The coin touches the edge of the photo. It must be fully visible.');
      }
    }
    const tools = blobs.filter((b) => b.kind === 'tool');
    if (tools.length === 0) {
      warnings.push('No objects were found. Try a higher sensitivity, or a background that contrasts more with the tools.');
    }
    const cut = tools.filter((b) => b.touchesBorder).length;
    if (cut > 0) {
      warnings.push(
        cut === 1
          ? 'An object touches the edge of the photo and is probably cut off.'
          : `${cut} objects touch the edge of the photo and are probably cut off.`,
      );
    }
    let fgArea = 0;
    for (const b of tools) fgArea += b.areaPx;
    if (fgArea > 0.6 * this.img.width * this.img.height || this.bg.tableFraction < 0.25) {
      warnings.push(
        'Most of the photo is detected as objects. The background may be too busy or too similar to the tools; a plain, contrasting surface works best.',
      );
    }

    const result: PhotoAnalysis = {
      size: { ...this.size },
      blobs,
      coin,
      coinCandidates: candidates,
      warnings,
      elapsedMs: now() - t0,
    };
    if (opts.debug) {
      opts.debug.work = this.work;
      opts.debug.background = this.bg;
      opts.debug.score = score;
      opts.debug.stages = stages;
      opts.debug.timings = timings;
    } else {
      this.memo = { key, result };
    }
    return result;
  }
}
