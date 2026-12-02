/**
 * Smart snapping for dragging a tool on the bin (pure).
 *
 * The moving tool is represented by the bounding box of its footprint. Per axis the nearest
 * candidate within `tol` wins:
 *   - the usable bin edge kept `wall` away (so a snapped tool raises no near-edge warning),
 *   - next to another tool with exactly `wall` between the footprints,
 *   - flush with another tool's edge, or centred on it,
 *   - centred in the bin.
 */
export interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface SnapResult {
  dx: number;
  dy: number;
  /** x positions of vertical guide lines to draw (bin mm) */
  guidesX: number[];
  /** y positions of horizontal guide lines */
  guidesY: number[];
}

interface Cand {
  /** correction to add to the box position */
  delta: number;
  guide: number;
}

function best(cands: Cand[], tol: number): Cand | null {
  let b: Cand | null = null;
  for (const c of cands) {
    if (Math.abs(c.delta) > tol) continue;
    if (!b || Math.abs(c.delta) < Math.abs(b.delta) - 1e-9) b = c;
  }
  return b;
}

function axis(
  lo: number,
  hi: number,
  areaLo: number,
  areaHi: number,
  others: { lo: number; hi: number }[],
  wall: number,
  tol: number,
): Cand | null {
  const mid = (lo + hi) / 2;
  const cands: Cand[] = [
    { delta: areaLo - lo, guide: areaLo },
    { delta: areaHi - hi, guide: areaHi },
    { delta: (areaLo + areaHi) / 2 - mid, guide: (areaLo + areaHi) / 2 },
  ];
  for (const o of others) {
    cands.push({ delta: o.hi + wall - lo, guide: o.hi + wall / 2 });
    cands.push({ delta: o.lo - wall - hi, guide: o.lo - wall / 2 });
    cands.push({ delta: o.lo - lo, guide: o.lo });
    cands.push({ delta: o.hi - hi, guide: o.hi });
    cands.push({ delta: (o.lo + o.hi) / 2 - mid, guide: (o.lo + o.hi) / 2 });
  }
  return best(cands, tol);
}

/**
 * @param box    footprint bbox of the moving tool at its un-snapped position
 * @param others footprint bboxes of the other placed tools
 * @param area   usable bin area already inset by the wall
 * @param wall   minimum wall, mm
 * @param tol    snap distance, mm
 */
export function snapMove(box: Box, others: readonly Box[], area: Box, wall: number, tol: number): SnapResult {
  // Only tools that overlap in the other axis are relevant as neighbours for the gap snap, but
  // edge / centre alignment is useful across the whole bin, so all are offered.
  const sx = axis(box.minX, box.maxX, area.minX, area.maxX, others.map((o) => ({ lo: o.minX, hi: o.maxX })), wall, tol);
  const sy = axis(box.minY, box.maxY, area.minY, area.maxY, others.map((o) => ({ lo: o.minY, hi: o.maxY })), wall, tol);
  return {
    dx: sx ? sx.delta : 0,
    dy: sy ? sy.delta : 0,
    guidesX: sx ? [sx.guide] : [],
    guidesY: sy ? [sy.guide] : [],
  };
}
