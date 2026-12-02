/**
 * Splitting a set of grid cells into rectangular printable pieces.
 *
 * - A full rectangle is split per axis (every piece shares the same column and row lines):
 *   'balanced' = the fewest pieces with balanced sizes, larger ones first (exactly `splitGrid`);
 *   'avoid-cutouts' = per axis, the set of cut lines with the least seam cost (see below), then
 *   the fewest pieces, then the most balanced sizes (smallest sum of squared sizes). Optimal for
 *   that axis-aligned family (1D dynamic programme per axis).
 * - Any other cell set (L shapes, holes, several islands) is split by a GUILLOTINE dynamic
 *   programme over sub-rectangles: a sub-rectangle is first shrunk to the bounding box of its cells;
 *   if that box is full it is split per axis as above, otherwise every straight cut through it is
 *   tried and the best pair of halves kept. Scores are compared lexicographically:
 *     'balanced':      (pieces, sum of squared piece areas, sum of piece perimeters)
 *     'avoid-cutouts': (seam cost, pieces, sum of squared piece areas, sum of piece perimeters)
 *   Guillotine partitions are not always the global minimum for exotic shapes (a pinwheel needs
 *   one more piece), but they are deterministic, compact and fast (<= 30 x 30 cells).
 *
 * Seam cost: `SeamCosts.v[x][j]` is the cost of a seam on the vertical grid line x (1..ux-1)
 * across row j, `h[y][i]` the cost of a seam on the horizontal line y across column i. The planner
 * fills them with the length (mm) of that grid-line segment that runs through a cutout or within
 * wallMm of one; a seam between two pieces only costs where both neighbouring cells are holder.
 */

export interface CellRect {
  i0: number;
  j0: number;
  nx: number;
  ny: number;
}

export interface SeamCosts {
  /** v[x][j], x = 0..ux (only 1..ux-1 are used), j = 0..uy-1 */
  v: number[][];
  /** h[y][i], y = 0..uy (only 1..uy-1 are used), i = 0..ux-1 */
  h: number[][];
}

export type SeamMode = 'balanced' | 'avoid-cutouts';

const COST_EPS = 1e-6;

/** Split `units` into the fewest sizes <= max, balanced, larger ones first: 7 / 5 -> [4, 3]. */
export function balancedSplit(units: number, max: number): number[] {
  const n = Math.max(1, Math.ceil(units / Math.max(1, max)));
  const base = Math.floor(units / n);
  const rem = units - base * n;
  return Array.from({ length: n }, (_, k) => base + (k < rem ? 1 : 0));
}

/**
 * 1D: split [0, L) into segments of length <= cap, using at most `maxCount` segments (default:
 * the balanced count + 1), minimising (sum of lineCost at the cut positions, segment count, sum
 * of squared lengths). Returns the segment lengths in order.
 */
export function cheapestSplit(L: number, cap: number, lineCost: (p: number) => number, maxCount?: number): number[] {
  cap = Math.max(1, cap);
  if (L <= cap && L > 0) return [L];
  const minN = Math.ceil(L / cap);
  const maxN = Math.max(minN, Math.min(L, maxCount ?? minN + 1));
  type S = { cost: number; sq: number; prev: number };
  // best[n][p]: exactly n segments covering [0, p)
  const best: (S | null)[][] = Array.from({ length: maxN + 1 }, () => Array.from({ length: L + 1 }, () => null));
  best[0]![0] = { cost: 0, sq: 0, prev: -1 };
  for (let n = 1; n <= maxN; n++)
    for (let p = 1; p <= L; p++) {
      // q descending: on a full tie the smaller LAST segment wins, i.e. larger segments come first
      for (let q = p - 1; q >= Math.max(0, p - cap); q--) {
        const b = best[n - 1]![q];
        if (!b) continue;
        const cand: S = { cost: b.cost + (q > 0 ? lineCost(q) : 0), sq: b.sq + (p - q) * (p - q), prev: q };
        const cur = best[n]![p];
        if (!cur || better([cand.cost, cand.sq], [cur.cost, cur.sq])) best[n]![p] = cand;
      }
    }
  let bn = -1;
  for (let n = minN; n <= maxN; n++) {
    const c = best[n]![L];
    if (!c) continue;
    const b = bn < 0 ? null : best[bn]![L]!;
    if (!b || better([c.cost, n, c.sq], [b.cost, bn, b.sq])) bn = n;
  }
  const out: number[] = [];
  let p = L;
  for (let n = bn; n > 0; n--) {
    const q = best[n]![p]!.prev;
    out.unshift(p - q);
    p = q;
  }
  return out;
}

/** a strictly better than b, lexicographically, with a tolerance on every component */
function better(a: number[], b: number[]): boolean {
  for (let k = 0; k < a.length; k++) {
    if (a[k]! < b[k]! - COST_EPS) return true;
    if (a[k]! > b[k]! + COST_EPS) return false;
  }
  return false;
}

/** Decompositions of recent inputs (the planner runs on every edit): key -> result. */
const CACHE_MAX = 32;
const cache = new Map<string, CellRect[]>();

/** Forget memoised decompositions (benchmarks / tests). */
export function clearDecomposeCache(): void {
  cache.clear();
}

/** Cut lines tried for an irregular rectangle of more than this many cells are pruned (see below). */
const PRUNE_AREA = 48;

/**
 * Split the cells with `mask[j][i] === true` (j = row, i = column) into rectangles of at most
 * capX x capY cells. Output order: row-major from the lower-left (by j0, then i0).
 *
 * Speed: results are memoised on (cell set, caps, mode, seam costs); 4-connected components are
 * solved independently; an irregular component whose bounding box exceeds EXACT_AREA (225)
 * cells is first cut into blocks of at most 2 caps per axis (balanced lines, or the cheapest
 * lines with seam costs) and each block solved exactly, so its optimum is only local; the guillotine programme keeps its scores in typed arrays; and in an
 * irregular rectangle of more than PRUNE_AREA cells only these cut lines are tried: lines where
 * the cell pattern changes (hole / region edges), lines within one cap of either side (so the
 * cap can always be met), and with 'avoid-cutouts' free lines next to a costly one (dodges). A full
 * rectangle is always a per-axis split, so the classic cases are unaffected.
 */
export function decomposeCells(
  mask: boolean[][],
  ux: number,
  uy: number,
  capX: number,
  capY: number,
  mode: SeamMode = 'balanced',
  costs?: SeamCosts,
): CellRect[] {
  const avoid = mode === 'avoid-cutouts' && !!costs;
  let key = `${ux}x${uy}|${capX}x${capY}|${avoid ? 'a' : 'b'}|`;
  for (let j = 0; j < uy; j++) for (let i = 0; i < ux; i++) key += mask[j]?.[i] ? '1' : '0';
  if (avoid) key += '|' + costs!.v.map((r) => r.map((c) => Math.round(c * 1e4)).join(',')).join(';') + '|' + costs!.h.map((r) => r.map((c) => Math.round(c * 1e4)).join(',')).join(';');
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit.map((r) => ({ ...r }));
  }
  // 4-connected components
  const comp = Array.from({ length: uy }, () => new Int32Array(ux).fill(-1));
  let nComp = 0;
  for (let j = 0; j < uy; j++)
    for (let i = 0; i < ux; i++) {
      if (!mask[j]?.[i] || comp[j]![i]! >= 0) continue;
      const stack: [number, number][] = [[i, j]];
      comp[j]![i] = nComp;
      while (stack.length) {
        const [a, b] = stack.pop()!;
        for (const [da, db] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          const x = a + da;
          const y = b + db;
          if (x >= 0 && y >= 0 && x < ux && y < uy && mask[y]?.[x] && comp[y]![x]! < 0) {
            comp[y]![x] = nComp;
            stack.push([x, y]);
          }
        }
      }
      nComp++;
    }
  const out: CellRect[] = [];
  const c2 = avoid ? costs : undefined;
  // bounding boxes of the components
  const boxes = Array.from({ length: nComp }, () => [Infinity, Infinity, -Infinity, -Infinity]);
  for (let j = 0; j < uy; j++)
    for (let i = 0; i < ux; i++) {
      const c = comp[j]![i]!;
      if (c < 0) continue;
      const b = boxes[c]!;
      b[0] = Math.min(b[0]!, i); b[1] = Math.min(b[1]!, j); b[2] = Math.max(b[2]!, i + 1); b[3] = Math.max(b[3]!, j + 1);
    }
  /** solve the cells of component c inside [x0, x1) x [y0, y1) on a cropped grid */
  const solveBox = (c: number, x0: number, y0: number, x1: number, y1: number) => {
    const w = x1 - x0;
    const h = y1 - y0;
    const lm = Array.from({ length: h }, (_, j) => Array.from({ length: w }, (_, i) => comp[y0 + j]![x0 + i] === c));
    const lc: SeamCosts | undefined = c2 && {
      v: Array.from({ length: w + 1 }, (_, x) => Array.from({ length: h }, (_, j) => c2.v[x0 + x]?.[y0 + j] ?? 0)),
      h: Array.from({ length: h + 1 }, (_, y) => Array.from({ length: w }, (_, i) => c2.h[y0 + y]?.[x0 + i] ?? 0)),
    };
    let res = decomposeComponent(lm, w, h, capX, capY, lc);
    if (lc) {
      // bounded: at most about one extra piece per axis compared with 'balanced'; otherwise the
      // fewest pieces first and the seam cost only as a tie-break
      const nb = decomposeComponent(lm, w, h, capX, capY, undefined).length;
      if (res.length > nb + 2) res = decomposeComponent(lm, w, h, capX, capY, lc, true);
    }
    for (const r of res) out.push({ ...r, i0: r.i0 + x0, j0: r.j0 + y0 });
  };
  for (let c = 0; c < nComp; c++) {
    const [bi0, bj0, bi1, bj1] = boxes[c]! as [number, number, number, number];
    const full = (bi1 - bi0) * (bj1 - bj0);
    let cells = 0;
    for (let j = bj0; j < bj1; j++) for (let i = bi0; i < bi1; i++) if (comp[j]![i] === c) cells++;
    if (cells === full || full <= EXACT_AREA) {
      solveBox(c, bi0, bj0, bi1, bj1);
      continue;
    }
    // Large irregular component: pre-split its box along per-axis lines into blocks of at most
    // 2 caps (balanced, or the cheapest lines with seam costs), then solve every block exactly.
    const bx = c2
      ? cheapestSplit(bi1 - bi0, 2 * capX, (p) => sumCol(c2.v[bi0 + p], bj0, bj1))
      : balancedSplit(bi1 - bi0, 2 * capX);
    const by = c2
      ? cheapestSplit(bj1 - bj0, 2 * capY, (p) => sumCol(c2.h[bj0 + p], bi0, bi1))
      : balancedSplit(bj1 - bj0, 2 * capY);
    let y = bj0;
    for (const h of by) {
      let x = bi0;
      for (const w of bx) {
        solveBox(c, x, y, x + w, y + h);
        x += w;
      }
      y += h;
    }
  }
  out.sort((a, b) => a.j0 - b.j0 || a.i0 - b.i0);
  cache.set(key, out);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return out.map((r) => ({ ...r }));
}

/** Irregular components with a bounding box up to this many cells are solved exactly in one go. */
const EXACT_AREA = 225;

const sumCol = (row: number[] | undefined, a: number, b: number) => {
  let t = 0;
  for (let k = a; k < b; k++) t += row?.[k] ?? 0;
  return t;
};

/** The guillotine programme for one cell set (seam costs given = 'avoid-cutouts'). */
function decomposeComponent(
  mask: boolean[][],
  ux: number,
  uy: number,
  capX: number,
  capY: number,
  costs: SeamCosts | undefined,
  countFirst = false,
): CellRect[] {
  const avoid = !!costs;
  const W = ux + 1;
  const pre = new Int32Array((ux + 1) * (uy + 1));
  for (let j = 0; j < uy; j++)
    for (let i = 0; i < ux; i++)
      pre[(j + 1) * W + (i + 1)] = (mask[j]?.[i] ? 1 : 0) + pre[j * W + (i + 1)]! + pre[(j + 1) * W + i]! - pre[j * W + i]!;
  const count = (i0: number, j0: number, i1: number, j1: number) => pre[j1 * W + i1]! - pre[j0 * W + i1]! - pre[j1 * W + i0]! + pre[j0 * W + i0]!;
  const has = (i: number, j: number) => !!mask[j]?.[i];
  // prefix sums along each grid line: seam cost (all / where both sides are cells) and pattern change
  const vAll: Float64Array[] = [], vAdj: Float64Array[] = [], vChg: Int32Array[] = [];
  for (let x = 0; x <= ux; x++) {
    const a = new Float64Array(uy + 1), b = new Float64Array(uy + 1), c = new Int32Array(uy + 1);
    for (let j = 0; j < uy; j++) {
      const k = avoid ? (costs!.v[x]?.[j] ?? 0) : 0;
      a[j + 1] = a[j]! + k;
      b[j + 1] = b[j]! + (has(x - 1, j) && has(x, j) ? k : 0);
      c[j + 1] = c[j]! + (has(x - 1, j) !== has(x, j) ? 1 : 0);
    }
    vAll.push(a); vAdj.push(b); vChg.push(c);
  }
  const hAll: Float64Array[] = [], hAdj: Float64Array[] = [], hChg: Int32Array[] = [];
  for (let y = 0; y <= uy; y++) {
    const a = new Float64Array(ux + 1), b = new Float64Array(ux + 1), c = new Int32Array(ux + 1);
    for (let i = 0; i < ux; i++) {
      const k = avoid ? (costs!.h[y]?.[i] ?? 0) : 0;
      a[i + 1] = a[i]! + k;
      b[i + 1] = b[i]! + (has(i, y - 1) && has(i, y) ? k : 0);
      c[i + 1] = c[i]! + (has(i, y - 1) !== has(i, y) ? 1 : 0);
    }
    hAll.push(a); hAdj.push(b); hChg.push(c);
  }
  const vCost = (x: number, j0: number, j1: number, adj: boolean) => (adj ? vAdj : vAll)[x]![j1]! - (adj ? vAdj : vAll)[x]![j0]!;
  const hCost = (y: number, i0: number, i1: number, adj: boolean) => (adj ? hAdj : hAll)[y]![i1]! - (adj ? hAdj : hAll)[y]![i0]!;

  // a free line next to a costly one: where a seam can dodge a cutout
  const dodgeV = (x: number, j0: number, j1: number) =>
    vCost(x, j0, j1, true) === 0 && ((x > 1 && vCost(x - 1, j0, j1, true) > 0) || (x + 1 < ux && vCost(x + 1, j0, j1, true) > 0));
  const dodgeH = (y: number, i0: number, i1: number) =>
    hCost(y, i0, i1, true) === 0 && ((y > 1 && hCost(y - 1, i0, i1, true) > 0) || (y + 1 < uy && hCost(y + 1, i0, i1, true) > 0));

  /** full rectangle, split per axis */
  const fullSplit = (i0: number, j0: number, nx: number, ny: number): { pieces: CellRect[]; cost: number } => {
    const xs = avoid ? cheapestSplit(nx, capX, (p) => vCost(i0 + p, j0, j0 + ny, false)) : balancedSplit(nx, capX);
    const ys = avoid ? cheapestSplit(ny, capY, (p) => hCost(j0 + p, i0, i0 + nx, false)) : balancedSplit(ny, capY);
    const pieces: CellRect[] = [];
    let cost = 0;
    let y = j0;
    for (const h of ys) {
      let x = i0;
      for (const w of xs) {
        pieces.push({ i0: x, j0: y, nx: w, ny: h });
        x += w;
      }
      y += h;
    }
    let x = i0;
    for (const w of xs.slice(0, -1)) cost += vCost((x += w), j0, j0 + ny, false);
    y = j0;
    for (const h of ys.slice(0, -1)) cost += hCost((y += h), i0, i0 + nx, false);
    return { pieces, cost };
  };

  // state storage (typed, grown on demand)
  let cap = 1024;
  let S = [new Float64Array(cap), new Float64Array(cap), new Float64Array(cap), new Float64Array(cap)];
  let childA = new Int32Array(cap);
  let childB = new Int32Array(cap);
  const leaves: (CellRect[] | undefined)[] = [];
  let n = 0;
  const grow = () => {
    cap *= 2;
    S = S.map((a) => {
      const b = new Float64Array(cap);
      b.set(a);
      return b;
    });
    const a2 = new Int32Array(cap); a2.set(childA); childA = a2;
    const b2 = new Int32Array(cap); b2.set(childB); childB = b2;
  };
  const key = (i0: number, j0: number, i1: number, j1: number) => ((i0 * 31 + j0) * 31 + i1) * 31 + j1;
  const memo = new Map<number, number>(); // shrunk key -> state id
  const raw = new Map<number, number>(); // raw key -> state id or -1 (empty)

  const shrink = (i0: number, j0: number, i1: number, j1: number): [number, number, number, number] | null => {
    if (count(i0, j0, i1, j1) === 0) return null;
    while (count(i0, j0, i0 + 1, j1) === 0) i0++;
    while (count(i1 - 1, j0, i1, j1) === 0) i1--;
    while (count(i0, j0, i1, j0 + 1) === 0) j0++;
    while (count(i0, j1 - 1, i1, j1) === 0) j1--;
    return [i0, j0, i1, j1];
  };
  const solve = (ri0: number, rj0: number, ri1: number, rj1: number): number => {
    const rk = key(ri0, rj0, ri1, rj1);
    const known = raw.get(rk);
    if (known !== undefined) return known;
    const s = shrink(ri0, rj0, ri1, rj1);
    const res = s ? solveShrunk(s[0], s[1], s[2], s[3]) : -1;
    raw.set(rk, res);
    return res;
  };
  const newState = (): number => {
    if (n >= cap) grow();
    return n++;
  };
  const solveShrunk = (i0: number, j0: number, i1: number, j1: number): number => {
    const k = key(i0, j0, i1, j1);
    const m = memo.get(k);
    if (m !== undefined) return m;
    const nx = i1 - i0;
    const ny = j1 - j0;
    if (count(i0, j0, i1, j1) === nx * ny) {
      const { pieces, cost } = fullSplit(i0, j0, nx, ny);
      const id = newState();
      const cnt = pieces.length;
      const sq = pieces.reduce((t, p) => t + (p.nx * p.ny) ** 2, 0);
      const per = pieces.reduce((t, p) => t + 2 * (p.nx + p.ny), 0);
      const sc = avoid ? (countFirst ? [cnt, cost, sq, per] : [cost, cnt, sq, per]) : [cnt, sq, per, 0];
      for (let q = 0; q < 4; q++) S[q]![id] = sc[q]!;
      leaves[id] = pieces;
      memo.set(k, id);
      return id;
    }
    let b0 = Infinity, b1 = 0, b2 = 0, b3 = 0, bA = -1, bB = -1;
    const prune = nx * ny > PRUNE_AREA;
    const consider = (a: number, b: number, seam: number) => {
      let s0 = avoid && !countFirst ? seam : 0, s1 = avoid && countFirst ? seam : 0, s2 = 0, s3 = 0;
      if (a >= 0) { s0 += S[0]![a]!; s1 += S[1]![a]!; s2 += S[2]![a]!; s3 += S[3]![a]!; }
      if (b >= 0) { s0 += S[0]![b]!; s1 += S[1]![b]!; s2 += S[2]![b]!; s3 += S[3]![b]!; }
      const e = COST_EPS;
      const isBetter =
        s0 < b0 - e || (s0 <= b0 + e && (s1 < b1 - e || (s1 <= b1 + e && (s2 < b2 - e || (s2 <= b2 + e && s3 < b3 - e)))));
      if (isBetter) { b0 = s0; b1 = s1; b2 = s2; b3 = s3; bA = a; bB = b; }
    };
    for (let x = i0 + 1; x < i1; x++) {
      if (prune && x - i0 > capX && i1 - x > capX && vChg[x]![j1]! - vChg[x]![j0]! === 0 && !(avoid && dodgeV(x, j0, j1))) continue;
      consider(solve(i0, j0, x, j1), solve(x, j0, i1, j1), vCost(x, j0, j1, true));
    }
    for (let y = j0 + 1; y < j1; y++) {
      if (prune && y - j0 > capY && j1 - y > capY && hChg[y]![i1]! - hChg[y]![i0]! === 0 && !(avoid && dodgeH(y, i0, i1))) continue;
      consider(solve(i0, j0, i1, y), solve(i0, y, i1, j1), hCost(y, i0, i1, true));
    }
    const id = newState();
    S[0]![id] = b0; S[1]![id] = b1; S[2]![id] = b2; S[3]![id] = b3;
    childA[id] = bA;
    childB[id] = bB;
    memo.set(k, id);
    return id;
  };

  const out: CellRect[] = [];
  const collect = (id: number) => {
    if (id < 0) return;
    const leaf = leaves[id];
    if (leaf) out.push(...leaf);
    else {
      collect(childA[id]!);
      collect(childB[id]!);
    }
  };
  collect(solve(0, 0, ux, uy));
  return out;
}
