/**
 * Tests for the second round of state-layer work: the photo-anchored tool frame, the real-size
 * correction, one-to-one blob assignment and duplicates, full-resolution outline editing, shared
 * input limits. Pure / node-only. (The storage rules are tested in library.test.ts.)
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { emptyProject } from '@/core/defaults';
import { applyAffine, bbox, signedArea } from '@/core/geometry2d';
import type { Calibration, DetectedBlob, PhotoAnalysis, PhotoRecord, Project, Ring, ToolItem, Vec2 } from '@/core/types';
import { MAX_GRID_UNITS } from '@/gridfinity';
import { fitBinToTools } from '@/layout';
import { pliersShape } from '@/outline/testShapes';
import {
  PLACEMENT_MARGIN_MM,
  applySyncPatch,
  arrangeAndFit,
  clampPlacement,
  clampUnits,
  deleteTool,
  demoTools,
  duplicateTool,
  patchBin,
  patchTool,
  planPhotoSync,
  setPlacement,
  setRealSpan,
  setSizeCorrection,
} from './actions';
import { detectionKey } from './detection';
import { HANDLE_TOL_MM, deleteHandle, dragHandle, handleIndices, insertVertex } from './outlineEdit';
import { relinkTools } from './relink';
import { useProjectStore } from './store';
import {
  SIZE_CORRECTION_MAX,
  SIZE_CORRECTION_MIN,
  anchoredPxToLocal,
  clampSizeCorrection,
  measuredSpanMm,
  outlineSpan,
  sizeCorrectionForRealSpan,
  sizeCorrectionPatch,
  toolAnchorPx,
} from './toolGeometry';

function rect(x: number, y: number, w: number, h: number): Vec2[] {
  return [
    { x, y },
    { x: x + w, y },
    { x: x + w, y: y + h },
    { x, y: y + h },
  ];
}

function blob(id: string, x: number, y: number, w: number, h: number, kind: DetectedBlob['kind'] = 'tool'): DetectedBlob {
  return {
    id,
    outerPx: rect(x, y, w, h),
    holesPx: [],
    areaPx: w * h,
    bboxPx: { x, y, w, h },
    centroidPx: { x: x + w / 2, y: y + h / 2 },
    touchesBorder: false,
    kind,
  };
}

function analysis(blobs: DetectedBlob[]): PhotoAnalysis {
  return { size: { width: 3000, height: 2000 }, blobs, coin: null, coinCandidates: [], warnings: [], elapsedMs: 1 };
}

function cal(mmPerPx: number, coin: Vec2 = { x: 0, y: 0 }): Calibration {
  return {
    coinDiameterMm: 26,
    ellipse: { cx: coin.x, cy: coin.y, rx: 13 / mmPerPx, ry: 13 / mmPerPx, angleRad: 0 },
    pxToMm: [mmPerPx, 0, 0, -mmPerPx, -mmPerPx * coin.x, mmPerPx * coin.y],
    mmPerPx,
    tiltDeg: 0,
  };
}

let seq = 0;
const newId = () => `t${++seq}`;

function made(b: DetectedBlob, c: Calibration): ToolItem {
  return relinkTools({ photoId: 'p', tools: [], analysis: analysis([b]), calibration: c, excluded: [], newId }).tools[0]!;
}

const width = (r: Ring) => {
  const b = bbox(r);
  return b.w;
};

// ------------------------------------------------------------------------------------------
describe('photo-anchored tool frame', () => {
  it('the tool-local origin stays on the same photo pixel when the blob changes shape', () => {
    const c = cal(0.1);
    const t0 = made(blob('b1', 100, 100, 1200, 300), c);
    const anchor0 = toolAnchorPx(t0.pxToLocal);
    expect(anchor0.x).toBeCloseTo(700, 6);
    expect(anchor0.y).toBeCloseTo(250, 6);
    const t1 = relinkTools({ photoId: 'p', tools: [t0], analysis: analysis([blob('b1', -100, 60, 1400, 380)]), calibration: c, excluded: [], newId }).tools[0]!;
    const anchor1 = toolAnchorPx(t1.pxToLocal);
    expect(anchor1.x).toBeCloseTo(700, 6);
    expect(anchor1.y).toBeCloseTo(250, 6);
    // the outline is the new blob, traced in the old frame: registered with the photo
    for (const px of [{ x: -100, y: 60 }, { x: 1300, y: 440 }]) {
      const p = applyAffine(t1.pxToLocal, px);
      expect(t1.outline.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 1e-6)).toBe(true);
    }
    expect(signedArea(t1.outline)).toBeGreaterThan(0);
    expect(t1.pxToLocal).toBe(t0.pxToLocal); // nothing about the frame changed
  });

  it('moving the coin marker (a pure shift of the mm frame) changes nothing on the tool', () => {
    const t0 = made(blob('b1', 100, 100, 1200, 300), cal(0.1, { x: 0, y: 0 }));
    const res = relinkTools({ photoId: 'p', tools: [t0], analysis: analysis([blob('b1', 100, 100, 1200, 300)]), calibration: cal(0.1, { x: 500, y: 900 }), excluded: [], newId });
    expect(res.tools[0]).toBe(t0);
  });

  it('anchoredPxToLocal maps the anchor to the origin for any calibration and correction', () => {
    const m = anchoredPxToLocal(cal(0.137, { x: 400, y: 300 }), { x: 812, y: 455 }, 0.9);
    const o = applyAffine(m, { x: 812, y: 455 });
    expect(Math.hypot(o.x, o.y)).toBeLessThan(1e-9);
    // 100 px to the right = 13.7 mm x 0.9, and y is flipped
    const p = applyAffine(m, { x: 912, y: 355 });
    expect(p.x).toBeCloseTo(13.7 * 0.9, 9);
    expect(p.y).toBeCloseTo(13.7 * 0.9, 9);
  });
});

// ------------------------------------------------------------------------------------------
describe('real-size correction', () => {
  const c = cal(0.1);
  const base = () => {
    const t = made(blob('b1', 100, 100, 1200, 300), c);
    const cut = { ...t.fingerCutouts[0]!, shape: 'circle' as const, x: 50, y: 10, diameterMm: 20, lengthMm: 20 };
    return { ...t, fingerCutouts: [cut] };
  };

  it('measures the longest dimension between the two extreme outline points', () => {
    const t = base();
    const span = outlineSpan(t.outline)!;
    expect(span.lengthMm).toBeCloseTo(Math.hypot(120, 30), 6); // the diagonal of the 120 x 30 mm box
    expect(measuredSpanMm(t)).toBeCloseTo(Math.hypot(120, 30), 6);
    expect(outlineSpan(t.outline)).toBe(span); // cached
    expect(outlineSpan([])).toBeNull();
  });

  it('scales outline, holes, pxToLocal and cutout positions about the origin; cutout sizes stay', () => {
    const t = base();
    const patch = sizeCorrectionPatch(t, 0.9);
    const t1 = { ...t, ...patch };
    expect(t1.sizeCorrection).toBe(0.9);
    expect(width(t1.outline)).toBeCloseTo(108, 6);
    expect(t1.fingerCutouts[0]!.x).toBeCloseTo(45, 9);
    expect(t1.fingerCutouts[0]!.y).toBeCloseTo(9, 9);
    expect(t1.fingerCutouts[0]!.diameterMm).toBe(20);
    // the photo cut-out stays registered: every blob pixel still maps onto the outline
    for (const px of rect(100, 100, 1200, 300)) {
      const p = applyAffine(t1.pxToLocal, px);
      expect(t1.outline.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 1e-6)).toBe(true);
    }
    // and the tool does not move on the bin: the origin is still the same photo pixel
    const a0 = toolAnchorPx(t.pxToLocal);
    const a1 = toolAnchorPx(t1.pxToLocal);
    expect(Math.hypot(a0.x - a1.x, a0.y - a1.y)).toBeLessThan(1e-6);
    // the measured (uncorrected) dimension is unchanged, the real one is 90 %
    expect(measuredSpanMm(t1)).toBeCloseTo(measuredSpanMm(t)!, 6);
    expect(outlineSpan(t1.outline)!.lengthMm).toBeCloseTo(0.9 * measuredSpanMm(t)!, 6);
  });

  it('is relative to the current correction, clamps, and resetting restores the original exactly', () => {
    const t = base();
    const a = { ...t, ...sizeCorrectionPatch(t, 0.8) };
    const b = { ...a, ...sizeCorrectionPatch(a, 1.2) };
    expect(width(b.outline)).toBeCloseTo(144, 6);
    const back = { ...b, ...sizeCorrectionPatch(b, 1) };
    expect(width(back.outline)).toBeCloseTo(120, 6);
    expect(back.fingerCutouts[0]!.x).toBeCloseTo(50, 9);
    expect(sizeCorrectionPatch(t, 1)).toEqual({});
    expect(clampSizeCorrection(5)).toBe(SIZE_CORRECTION_MAX);
    expect(clampSizeCorrection(0.1)).toBe(SIZE_CORRECTION_MIN);
    expect(clampSizeCorrection(Number.NaN)).toBe(1);
    expect(clampSizeCorrection(undefined)).toBe(1);
  });

  it('"real longest dimension" gives the factor real / measured (the 138 -> 125 mm case)', () => {
    const t = made(blob('b1', 100, 100, 1381, 50), c); // ~138.2 mm diagonal
    const measured = measuredSpanMm(t)!;
    const k = sizeCorrectionForRealSpan(t, 125)!;
    expect(k).toBeCloseTo(125 / measured, 9);
    const t1 = { ...t, ...sizeCorrectionPatch(t, k) };
    expect(outlineSpan(t1.outline)!.lengthMm).toBeCloseTo(125, 6);
    // typing a second value is again relative to the photo, not to the first correction
    expect(sizeCorrectionForRealSpan(t1, 130)).toBeCloseTo(130 / measured, 9);
    expect(sizeCorrectionForRealSpan(t, 0)).toBeNull();
    expect(sizeCorrectionForRealSpan(t, 1000)).toBe(SIZE_CORRECTION_MAX);
  });

  it('a re-detection keeps the correction: the new outline is the blob scaled by it', () => {
    const t = base();
    const t1 = { ...t, ...sizeCorrectionPatch(t, 0.9) };
    const res = relinkTools({ photoId: 'p', tools: [t1], analysis: analysis([blob('b1', 100, 100, 1300, 300)]), calibration: c, excluded: [], newId });
    const t2 = res.tools[0]!;
    expect(t2.sizeCorrection).toBe(0.9);
    expect(width(t2.outline)).toBeCloseTo(130 * 0.9, 6);
    expect(t2.fingerCutouts).toBe(t1.fingerCutouts); // same frame: the cutout stays on its spot
    // unchanged detection: nothing is rebuilt at all
    const same = relinkTools({ photoId: 'p', tools: [t1], analysis: analysis([blob('b1', 100, 100, 1200, 300)]), calibration: c, excluded: [], newId });
    expect(same.tools[0]).toBe(t1);
  });

  it('a coin-diameter change keeps the correction and moves the cutouts with the tool', () => {
    const t = base();
    const t1 = { ...t, ...sizeCorrectionPatch(t, 0.9) };
    const res = relinkTools({ photoId: 'p', tools: [t1], analysis: analysis([blob('b1', 100, 100, 1200, 300)]), calibration: cal(0.11), excluded: [], newId });
    const t2 = res.tools[0]!;
    expect(t2.sizeCorrection).toBe(0.9);
    expect(width(t2.outline)).toBeCloseTo(120 * 1.1 * 0.9, 6);
    expect(t2.fingerCutouts[0]!.x).toBeCloseTo(45 * 1.1, 6);
    expect(t2.fingerCutouts[0]!.diameterMm).toBe(20);
    const a1 = toolAnchorPx(t1.pxToLocal);
    const a2 = toolAnchorPx(t2.pxToLocal);
    expect(Math.hypot(a1.x - a2.x, a1.y - a2.y)).toBeLessThan(1e-6);
  });

  it('a hand-edited outline follows a coin-diameter change, with its holes', () => {
    const t = made(blob('b1', 100, 100, 1200, 300), c);
    const hole: Ring = [
      { x: -5, y: -5 },
      { x: -5, y: 5 },
      { x: 5, y: 5 },
      { x: 5, y: -5 },
    ];
    const manual: ToolItem = { ...t, manualOutline: true, holes: [hole] };
    const res = relinkTools({ photoId: 'p', tools: [manual], analysis: analysis([blob('b1', 100, 100, 1200, 300)]), calibration: cal(0.15), excluded: [], newId });
    const t2 = res.tools[0]!;
    expect(width(t2.outline)).toBeCloseTo(180, 6);
    expect(width(t2.holes[0]!)).toBeCloseTo(15, 6);
    expect(signedArea(t2.holes[0]!)).toBeLessThan(0);
    expect(t2.manualOutline).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------
describe('store actions on tools', () => {
  const s = () => useProjectStore.getState();
  const load = (tools: ToolItem[]) => {
    const p = emptyProject();
    s().replace({ ...p, tools, bin: { ...p.bin, unitsX: 4, unitsY: 3 } });
  };
  beforeEach(() => load([]));

  it('setSizeCorrection / setRealSpan go through one clamped path and are undoable', () => {
    const t = made(blob('b1', 100, 100, 1200, 300), cal(0.1));
    load([{ ...t, placement: { x: 80, y: 60, rotationDeg: 0, flipped: false } }]);
    setRealSpan(t.id, 100);
    const t1 = s().project.tools[0]!;
    expect(outlineSpan(t1.outline)!.lengthMm).toBeCloseTo(100, 6);
    expect(t1.placement).toEqual({ x: 80, y: 60, rotationDeg: 0, flipped: false });
    expect(t1.pristine).toBeUndefined(); // the user worked on it
    setSizeCorrection(t.id, 99);
    expect(s().project.tools[0]!.sizeCorrection).toBe(SIZE_CORRECTION_MAX);
    s().undo();
    expect(s().project.tools[0]!.sizeCorrection).toBeUndefined();
    expect(width(s().project.tools[0]!.outline)).toBeCloseTo(120, 6);
  });

  it('a duplicate copies the size correction, follows its source through re-detection, and takes over when the source is deleted', () => {
    const c = cal(0.1);
    const t = made(blob('b1', 100, 100, 1200, 300), c);
    load([{ ...t, ...sizeCorrectionPatch(t, 0.9), placement: { x: 80, y: 60, rotationDeg: 0, flipped: false } }]);
    const dupId = duplicateTool(t.id)!;
    let [src, dup] = s().project.tools as [ToolItem, ToolItem];
    expect(dup.duplicateOf).toBe(t.id);
    expect(dup.sizeCorrection).toBe(0.9);
    expect(dup.pristine).toBeUndefined();
    expect(src.pristine).toBeUndefined();
    // a re-detection with a changed blob updates both, and creates no third tool
    const res = relinkTools({ photoId: 'p', tools: s().project.tools, analysis: analysis([blob('b7', 100, 100, 1300, 300)]), calibration: c, excluded: [], newId });
    expect(res.tools.length).toBe(2);
    expect(res.createdIds).toEqual([]);
    for (const x of res.tools) {
      expect(x.blobId).toBe('b7');
      expect(x.detached).toBeFalsy();
      expect(width(x.outline)).toBeCloseTo(130 * 0.9, 6);
    }
    // a duplicate of a duplicate still points at the original source
    const dup2Id = duplicateTool(dupId)!;
    expect(s().project.tools.find((x) => x.id === dup2Id)!.duplicateOf).toBe(t.id);
    // deleting the source promotes the first duplicate; the other one follows it
    deleteTool(t.id);
    [src, dup] = s().project.tools as [ToolItem, ToolItem];
    expect(src.id).toBe(dupId);
    expect(src.duplicateOf).toBeUndefined();
    expect(dup.duplicateOf).toBe(dupId);
    const after = relinkTools({ photoId: 'p', tools: s().project.tools, analysis: analysis([blob('b1', 100, 100, 1200, 300)]), calibration: c, excluded: [], newId });
    expect(after.tools.every((x) => !x.detached)).toBe(true);
    expect(after.createdIds).toEqual([]);
  });

  it('any user edit clears the pristine flag, so a detection no longer removes the tool', () => {
    const c = cal(0.1);
    const t = made(blob('b1', 100, 100, 1200, 300), c);
    expect(t.pristine).toBe(true);
    load([t]);
    patchTool(t.id, (x) => void (x.pocketDepthMm = 7));
    const touched = s().project.tools[0]!;
    expect(touched.pristine).toBeUndefined();
    const gone = relinkTools({ photoId: 'p', tools: [touched], analysis: analysis([]), calibration: c, excluded: [], newId });
    expect(gone.tools.length).toBe(1);
    expect(gone.tools[0]!.detached).toBe(true);
  });

  it('positions and units are clamped on every path', () => {
    const t = made(blob('b1', 100, 100, 1200, 300), cal(0.1));
    load([t]);
    setPlacement(t.id, { x: 1e9, y: -1e9, rotationDeg: Number.NaN, flipped: false });
    const pl = s().project.tools[0]!.placement!;
    expect(pl.x).toBe(4 * 42 + PLACEMENT_MARGIN_MM);
    expect(pl.y).toBe(-PLACEMENT_MARGIN_MM);
    expect(pl.rotationDeg).toBe(0);
    patchTool(t.id, (x) => void (x.pocketDepthMm = Number.NaN));
    expect(Number.isFinite(s().project.tools[0]!.pocketDepthMm)).toBe(true);
    patchBin({ unitsX: 5000, unitsY: Number.NaN, heightUnits: 999 });
    expect(s().project.bin.unitsX).toBe(MAX_GRID_UNITS);
    expect(s().project.bin.unitsY).toBe(3); // not a number: unchanged
    expect(s().project.bin.heightUnits).toBe(30);
    patchBin({ floorMm: Number.NaN });
    expect(s().project.bin.floorMm).toBe(1.2);
    expect(clampUnits(0)).toBe(1);
    expect(clampUnits(2.6)).toBe(3);
    expect(clampPlacement({ x: 10, y: 10, rotationDeg: 5, flipped: true }, { unitsX: 2, unitsY: 2 })).toEqual({ x: 10, y: 10, rotationDeg: 5, flipped: true });
  });

  it('Fit bin and auto-arrange never exceed the shared grid limit', () => {
    const tools = demoTools().map((t, i) => ({ ...t, placement: { x: i * 3000, y: 50, rotationDeg: 0, flipped: false } }));
    const fit = fitBinToTools(tools, emptyProject().bin);
    expect(fit.unitsX).toBeLessThanOrEqual(MAX_GRID_UNITS);
    expect(fit.unitsY).toBeLessThanOrEqual(MAX_GRID_UNITS);
    const arranged = arrangeAndFit(demoTools(), emptyProject().bin);
    expect(arranged.bin.unitsX).toBeLessThanOrEqual(MAX_GRID_UNITS);
    expect(arranged.bin.unitsY).toBeLessThanOrEqual(MAX_GRID_UNITS);
  });
});

// ------------------------------------------------------------------------------------------
describe('photo sync as an id-addressed patch', () => {
  const c = cal(0.1);
  const photo = (a: PhotoAnalysis): PhotoRecord => ({
    id: 'p',
    name: 'p.jpg',
    size: { width: 3000, height: 2000 },
    url: '',
    coinDiameterMm: 26,
    seg: { sensitivity: 0.5, shadowRejection: 0.5, cleanup: 0.5, minAreaFraction: 0.0005, refine: 'none' },
    strokes: [],
    coinOverride: { cx: 0, cy: 0, rx: 130, ry: 130, angleRad: 0 },
    analysis: a,
    calibration: null,
  });

  it('the first tools are created, arranged and the bin is sized for them', () => {
    const project: Project = { ...emptyProject(), photos: [photo(analysis([blob('b1', 100, 100, 1200, 300), blob('b2', 100, 700, 800, 200)]))] };
    const patch = planPhotoSync(project, 'p', newId)!;
    expect(patch.created.length).toBe(2);
    expect(patch.calibration).toBeTruthy();
    const next = structuredClone(project);
    applySyncPatch(next, patch);
    expect(next.tools.length).toBe(2);
    expect(next.tools.every((t) => t.placement)).toBe(true);
    expect(next.photos[0]!.calibration!.mmPerPx).toBeCloseTo(0.1, 9);
    expect(planPhotoSync(next, 'p', newId)).toBeNull(); // nothing left to do
  });

  it('applied to an older state (the base of a drag) it changes the outline but not the dragged placement', () => {
    const t = { ...made(blob('b1', 100, 100, 1200, 300), c), placement: { x: 80, y: 60, rotationDeg: 0, flipped: false } };
    const withCal = { ...photo(analysis([blob('b1', 100, 100, 1300, 300)])), calibration: null };
    const base: Project = { ...emptyProject(), photos: [withCal], tools: [t] };
    // the live project: the same, but the tool is being dragged to x = 120
    const live: Project = { ...base, tools: [{ ...t, placement: { ...t.placement, x: 120 } }] };
    const patch = planPhotoSync(live, 'p', newId)!;
    expect(patch.tools.get(t.id)!.outline).toBeTruthy();
    expect('placement' in patch.tools.get(t.id)!).toBe(false);
    const liveNext = structuredClone(live);
    const baseNext = structuredClone(base);
    applySyncPatch(liveNext, patch);
    applySyncPatch(baseNext, patch);
    expect(width(liveNext.tools[0]!.outline)).toBeCloseTo(130, 2);
    expect(width(baseNext.tools[0]!.outline)).toBeCloseTo(130, 2);
    expect(liveNext.tools[0]!.placement!.x).toBe(120);
    expect(baseNext.tools[0]!.placement!.x).toBe(80);
    // tolerant of a state where the tool does not exist
    const empty: Project = { ...emptyProject(), photos: [withCal] };
    expect(() => applySyncPatch(structuredClone(empty), patch)).not.toThrow();
  });

  it('pristine tools whose blob vanished are removed by the patch', () => {
    const t = made(blob('b1', 100, 100, 1200, 300), c);
    const project: Project = { ...emptyProject(), photos: [photo(analysis([]))], tools: [t] };
    const patch = planPhotoSync(project, 'p', newId)!;
    expect([...patch.removed]).toEqual([t.id]);
    const next = structuredClone(project);
    applySyncPatch(next, patch);
    expect(next.tools).toEqual([]);
  });

  it('the detection key changes with every input and with nothing else', () => {
    const p = photo(analysis([]));
    const k = detectionKey(p);
    expect(detectionKey({ ...p, coinDiameterMm: 30 } as PhotoRecord)).toBe(k);
    expect(detectionKey({ ...p, seg: { ...p.seg, sensitivity: 0.6 } })).not.toBe(k);
    expect(detectionKey({ ...p, strokes: [{ mode: 'add', radiusPx: 10, points: [{ x: 1, y: 1 }] }] })).not.toBe(k);
    expect(detectionKey({ ...p, coinOverride: null })).not.toBe(k);
    expect(detectionKey({ ...p, seg: { ...p.seg } })).toBe(k); // same values, new object
  });
});

// ------------------------------------------------------------------------------------------
describe('outline editing on the full-resolution ring', () => {
  const pliers = (() => {
    const t = pliersShape(2, true);
    return t.outline;
  })();

  function maxDeviation(orig: Ring, poly: Ring): number {
    let worst = 0;
    for (const p of orig) {
      let best = Infinity;
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i]!;
        const b = poly[(i + 1) % poly.length]!;
        const ex = b.x - a.x;
        const ey = b.y - a.y;
        const t = Math.max(0, Math.min(1, ((p.x - a.x) * ex + (p.y - a.y) * ey) / (ex * ex + ey * ey || 1)));
        best = Math.min(best, Math.hypot(p.x - a.x - ex * t, p.y - a.y - ey * t));
      }
      worst = Math.max(worst, best);
    }
    return worst;
  }

  it('handles are vertices of the ring and their polygon stays within the tolerance', () => {
    const h = handleIndices(pliers);
    expect(h.length).toBeGreaterThan(8);
    expect(h.length).toBeLessThan(pliers.length);
    expect([...h].sort((a, b) => a - b)).toEqual(h);
    expect(maxDeviation(pliers, h.map((i) => pliers[i]!))).toBeLessThanOrEqual(HANDLE_TOL_MM + 1e-9);
    expect(handleIndices(pliers, undefined, [7, 7, 9999])).toContain(7);
    expect(handleIndices(rect(0, 0, 1, 1).slice(0, 3))).toEqual([0, 1, 2]);
  });

  it('dragging a handle moves only the vertices between its neighbours and keeps every vertex', () => {
    const h = handleIndices(pliers);
    const k = Math.floor(h.length / 2);
    const idx = h[k]!;
    const prev = h[k - 1]!;
    const next = h[k + 1]!;
    const target = { x: pliers[idx]!.x + 3, y: pliers[idx]!.y - 2 };
    const out = dragHandle(pliers, h, idx, target);
    expect(out.length).toBe(pliers.length);
    expect(out[idx]).toEqual(target);
    let moved = 0;
    for (let i = 0; i < pliers.length; i++) {
      const d = Math.hypot(out[i]!.x - pliers[i]!.x, out[i]!.y - pliers[i]!.y);
      const between = i > prev && i < next;
      if (!between) expect(d).toBe(0);
      else {
        moved++;
        expect(d).toBeLessThanOrEqual(Math.hypot(3, 2) + 1e-9);
      }
    }
    expect(moved).toBeGreaterThan(0);
    expect(out[prev]).toBe(pliers[prev]); // neighbours are untouched objects
    // the rest of the outline is still the traced one, not a simplified copy
    expect(maxDeviation(pliers.filter((_, i) => i <= prev || i >= next), out)).toBeLessThan(1e-9);
    expect(dragHandle(pliers, h, idx, pliers[idx]!)).toBe(pliers); // no movement, no change
    expect(dragHandle(pliers, h, -5, target)).toBe(pliers);
  });

  it('with a reach, a drag reshapes that much outline on each side, fading to nothing, and no more', () => {
    // densely spaced handles, as on a noisy photo trace: the neighbours are two vertices away
    const idx = Math.floor(pliers.length / 2);
    const h = [idx - 2, idx, idx + 2];
    const out = dragHandle(pliers, h, idx, { x: pliers[idx]!.x, y: pliers[idx]!.y + 2 }, 6);
    expect(out.length).toBe(pliers.length);
    let cum = 0;
    let movedFar = 0;
    for (let i = idx + 1; i < idx + 400 && i < pliers.length; i++) {
      cum += Math.hypot(pliers[i]!.x - pliers[i - 1]!.x, pliers[i]!.y - pliers[i - 1]!.y);
      const d = Math.hypot(out[i]!.x - pliers[i]!.x, out[i]!.y - pliers[i]!.y);
      if (cum < 5) expect(d).toBeGreaterThan(0);
      if (cum > 6.5 && d > 0) movedFar++;
      expect(d).toBeLessThanOrEqual(2 + 1e-9); // never more than the handle itself
    }
    expect(movedFar).toBe(0);
    // a huge reach is capped so the two sides cannot meet on the far side of the ring
    const all = dragHandle(pliers, h, idx, { x: pliers[idx]!.x + 1, y: pliers[idx]!.y }, 1e6);
    expect(all.length).toBe(pliers.length);
    expect(all.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
  });

  it('works across the seam of the ring (first / last handle)', () => {
    const h = handleIndices(pliers);
    const out = dragHandle(pliers, h, h[0]!, { x: pliers[h[0]!]!.x + 1, y: pliers[h[0]!]!.y });
    const last = h[h.length - 1]!;
    for (let i = h[1]!; i <= last; i++) expect(out[i]).toBe(pliers[i]);
    expect(out.length).toBe(pliers.length);
  });

  it('deleting a handle straightens the outline between its neighbours; inserting adds a vertex on the edge', () => {
    const h = handleIndices(pliers);
    const k = 3;
    const out = deleteHandle(pliers, h, h[k]!);
    expect(out.length).toBe(pliers.length - (h[k + 1]! - h[k - 1]! - 1));
    expect(out).toContain(pliers[h[k - 1]!]);
    expect(out).toContain(pliers[h[k + 1]!]);
    expect(deleteHandle(rect(0, 0, 4, 4), [0, 1, 2], 1)).toHaveLength(4); // three handles: refuse
    const sq = rect(0, 0, 10, 10);
    const ins = insertVertex(sq, { x: 5, y: -0.4 })!;
    expect(ins.ring.length).toBe(5);
    expect(ins.ring[ins.index]).toEqual({ x: 5, y: 0 });
    expect(ins.dist).toBeCloseTo(0.4, 9);
    expect(signedArea(ins.ring)).toBeCloseTo(signedArea(sq), 9);
  });
});
