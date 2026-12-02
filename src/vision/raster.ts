/**
 * Pure raster helpers for the vision module (no OpenCV): brush-stroke rasterisation, sub-pixel
 * contour tracing (marching squares) and a scanline polygon rasteriser.
 *
 * PIXEL CONVENTION used by every coordinate this module returns: the photo px frame has its
 * origin at the top-left CORNER of the top-left pixel, so the centre of pixel (i, j) is at
 * (i + 0.5, j + 0.5). That is the canvas / `drawImage` convention, so outlines drawn over the
 * photo line up without a half-pixel shift.
 */
import type { MaskStroke, Vec2 } from '@/core/types';

/** Constraint value for pixels painted with an 'add' stroke. */
export const STROKE_ADD = 1;
/** Constraint value for pixels painted with an 'erase' stroke. */
export const STROKE_ERASE = -1;

/**
 * Rasterise brush strokes into a constraint map on a `w` x `h` grid whose pixels are `1 / scale`
 * photo px wide: +1 = forced foreground, -1 = forced background, 0 = untouched. Later strokes
 * override earlier ones. A stroke is the union of discs of `radiusPx` swept along its polyline
 * (a single point is one disc; non-finite points are skipped). Returns null when there is
 * nothing to draw.
 */
export function rasterizeStrokes(
  strokes: readonly MaskStroke[] | undefined,
  scale: number,
  w: number,
  h: number,
): Int8Array | null {
  if (!strokes || strokes.length === 0) return null;
  let out: Int8Array | null = null;
  for (const stroke of strokes) {
    const pts = (stroke.points ?? []).filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
    if (pts.length === 0) continue;
    const value = stroke.mode === 'add' ? STROKE_ADD : STROKE_ERASE;
    // at least ~0.7 px so a tiny brush still marks the pixel under it
    const r = Math.max(0.71, Math.abs(stroke.radiusPx) * scale);
    const r2 = r * r;
    const count = Math.max(1, pts.length - 1);
    for (let k = 0; k < count; k++) {
      const p = pts[k]!;
      const q = pts[Math.min(pts.length - 1, k + 1)]!;
      const ax = p.x * scale;
      const ay = p.y * scale;
      const bx = q.x * scale;
      const by = q.y * scale;
      const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - r));
      const x1 = Math.min(w - 1, Math.ceil(Math.max(ax, bx) + r));
      const y0 = Math.max(0, Math.floor(Math.min(ay, by) - r));
      const y1 = Math.min(h - 1, Math.ceil(Math.max(ay, by) + r));
      if (x1 < x0 || y1 < y0) continue;
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy;
      out ??= new Int8Array(w * h);
      for (let j = y0; j <= y1; j++) {
        const py = j + 0.5;
        for (let i = x0; i <= x1; i++) {
          const px = i + 0.5;
          let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const ex = px - (ax + t * dx);
          const ey = py - (ay + t * dy);
          if (ex * ex + ey * ey <= r2) out[j * w + i] = value;
        }
      }
    }
  }
  return out;
}

export interface TracedRing {
  /** Vertices in grid coordinates (pixel centres at +0.5), sub-pixel accurate. */
  points: Vec2[];
  /** Shoelace area in the y-down grid frame: > 0 for outer boundaries, < 0 for holes. */
  signedArea: number;
  /** Linear index (j * w + i) of a foreground pixel adjacent to this ring. */
  seedPixel: number;
}

/**
 * Trace the iso-contours of a scalar field at `level` (marching squares with linear
 * interpolation). A sample counts as foreground when `field >= level`. The field is treated as
 * surrounded by background, so every contour is a closed ring; rings that run along the image
 * border lie exactly on it. Diagonal foreground neighbours are treated as CONNECTED (matches
 * 8-connected component labelling).
 *
 * Orientation: outer boundaries are returned with POSITIVE shoelace area in the y-down grid frame
 * (clockwise on screen), holes negative. `transformRing` with a y-flipping px->mm affine therefore
 * yields CCW outers and CW holes directly.
 */
export function traceContours(field: Float32Array | Uint8Array, w: number, h: number, level: number): TracedRing[] {
  // Padded grid: (w + 2) x (h + 2) samples, background outside. Cell (i, j) has corners
  // TL = (i, j), TR = (i + 1, j), BR = (i + 1, j + 1), BL = (i, j + 1) in padded sample indices.
  const pw = w + 2;
  const ph = h + 2;
  // Samples outside the image count as 0 (background); the field is expected to be >= 0 and the
  // level > 0 (masks / alpha maps in [0, 1] with level 0.5).
  const val = (pi: number, pj: number): number => {
    const i = pi - 1;
    const j = pj - 1;
    if (i < 0 || j < 0 || i >= w || j >= h) return 0;
    return field[j * w + i]!;
  };
  // Edge ids: horizontal edge from sample (i, j) to (i + 1, j): 2 * (j * pw + i);
  //           vertical edge from sample (i, j) to (i, j + 1):   2 * (j * pw + i) + 1.
  const next = new Int32Array(2 * pw * ph).fill(-1);
  const fg = new Uint8Array(pw * ph);
  for (let j = 0; j < h; j++) {
    const row = (j + 1) * pw + 1;
    for (let i = 0; i < w; i++) if (field[j * w + i]! >= level) fg[row + i] = 1;
  }
  for (let j = 0; j < ph - 1; j++) {
    for (let i = 0; i < pw - 1; i++) {
      const o = j * pw + i;
      const tl = fg[o]!;
      const tr = fg[o + 1]!;
      const bl = fg[o + pw]!;
      const br = fg[o + pw + 1]!;
      const code = tl | (tr << 1) | (br << 2) | (bl << 3);
      if (code === 0 || code === 15) continue;
      const eT = 2 * o;
      const eB = 2 * (o + pw);
      const eL = 2 * o + 1;
      const eR = 2 * (o + 1) + 1;
      // Going clockwise (on screen) round the cell, an edge A->B with A foreground and B
      // background is an EXIT, the opposite an ENTRY; that keeps the foreground on the left of
      // the direction of travel as seen on screen.
      if (code === 5) {
        // TL + BR foreground, joined diagonally: isolate the background corners TR and BL
        next[eR] = eT;
        next[eL] = eB;
        continue;
      }
      if (code === 10) {
        // TR + BL foreground: isolate TL and BR
        next[eT] = eL;
        next[eB] = eR;
        continue;
      }
      let entry = -1;
      let exit = -1;
      if (tl !== tr) {
        if (tl) exit = eT;
        else entry = eT;
      }
      if (tr !== br) {
        if (tr) exit = eR;
        else entry = eR;
      }
      if (br !== bl) {
        if (br) exit = eB;
        else entry = eB;
      }
      if (bl !== tl) {
        if (bl) exit = eL;
        else entry = eL;
      }
      next[entry] = exit;
    }
  }

  /** Crossing position (0..1 from a to b) between two samples on opposite sides of the level. */
  const clampT = (a: number, b: number): number => {
    const d = b - a;
    if (d === 0) return 0.5;
    return Math.min(1, Math.max(0, (level - a) / d));
  };
  const vertexOf = (edge: number): Vec2 => {
    const o = edge >> 1;
    const pi = o % pw;
    const pj = (o - pi) / pw;
    if (edge & 1) {
      const t = clampT(val(pi, pj), val(pi, pj + 1));
      return { x: pi - 1 + 0.5, y: pj - 1 + t + 0.5 };
    }
    const t = clampT(val(pi, pj), val(pi + 1, pj));
    return { x: pi - 1 + t + 0.5, y: pj - 1 + 0.5 };
  };
  /** The foreground pixel (unpadded linear index) at one end of a crossing edge. */
  const seedOf = (edge: number): number => {
    const o = edge >> 1;
    const fgIdx = fg[o] ? o : edge & 1 ? o + pw : o + 1;
    const fi = (fgIdx % pw) - 1;
    const fj = Math.floor(fgIdx / pw) - 1;
    return fj * w + fi;
  };

  const rings: TracedRing[] = [];
  for (let start = 0; start < next.length; start++) {
    if (next[start]! < 0) continue;
    const points: Vec2[] = [];
    let e = start;
    while (e >= 0 && next[e]! >= 0) {
      points.push(vertexOf(e));
      const n = next[e]!;
      next[e] = -2; // visited
      e = n;
      if (e === start) break;
    }
    if (points.length < 3) continue;
    // shoelace area (y-down grid frame)
    let a2 = 0;
    for (let i = 0; i < points.length; i++) {
      const p = points[i]!;
      const q = points[(i + 1) % points.length]!;
      a2 += p.x * q.y - q.x * p.y;
    }
    // As traced, the foreground is on the left on screen: outers come out with negative shoelace
    // area. Reverse so that outers are positive (see the function comment).
    points.reverse();
    rings.push({ points, signedArea: -a2 / 2, seedPixel: seedOf(start) });
  }
  return rings;
}

/**
 * Even-odd scanline fill of a set of rings (outer + holes, any winding) into a `w` x `h` coverage
 * buffer, sampled at `ss` x `ss` sub-samples per pixel. Ring coordinates use the pixel-corner
 * convention (pixel (i, j) covers [i, i+1) x [j, j+1)). Returns coverage in [0, 1].
 */
export function rasterizeRings(rings: readonly (readonly Vec2[])[], w: number, h: number, ss = 1): Float32Array {
  const out = new Float32Array(w * h);
  const inc = 1 / (ss * ss);
  const xsBuf: number[] = [];
  for (let sj = 0; sj < h * ss; sj++) {
    const y = (sj + 0.5) / ss;
    xsBuf.length = 0;
    for (const ring of rings) {
      const n = ring.length;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const a = ring[i]!;
        const b = ring[j]!;
        if (a.y > y !== b.y > y) xsBuf.push(a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y));
      }
    }
    if (xsBuf.length < 2) continue;
    xsBuf.sort((p, q) => p - q);
    const row = Math.floor(sj / ss) * w;
    for (let k = 0; k + 1 < xsBuf.length; k += 2) {
      // sub-samples whose centre (si + 0.5) / ss lies in [x0, x1)
      const s0 = Math.max(0, Math.ceil(xsBuf[k]! * ss - 0.5));
      const s1 = Math.min(w * ss - 1, Math.ceil(xsBuf[k + 1]! * ss - 0.5) - 1);
      for (let si = s0; si <= s1; si++) out[row + Math.floor(si / ss)] = out[row + Math.floor(si / ss)]! + inc;
    }
  }
  return out;
}
