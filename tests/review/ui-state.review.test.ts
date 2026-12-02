/**
 * Regression tests for the UI / state layer: relinking tools after a re-detection, store history,
 * inputs the UI accepts and outline editing.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { defaultBinSpec, emptyProject } from '@/core/defaults';
import { applyAffine, centroid, invertAffine } from '@/core/geometry2d';
import type { Calibration, DetectedBlob, PhotoAnalysis, ToolItem, Vec2 } from '@/core/types';
import { fitBinToTools } from '@/layout';
import { pliersShape, wrenchShape, centreOn } from '@/outline/testShapes';
import { normalizeProject } from '@/state/persistence';
import { relinkTools } from '@/state/relink';
import { useProjectStore } from '@/state/store';
import { editNodes } from '@/ui/workbench/LayoutCanvas';

function rect(x: number, y: number, w: number, h: number): Vec2[] {
  return [
    { x, y },
    { x: x + w, y },
    { x: x + w, y: y + h },
    { x, y: y + h },
  ];
}

function blob(id: string, x: number, y: number, w: number, h: number): DetectedBlob {
  return {
    id,
    outerPx: rect(x, y, w, h),
    holesPx: [],
    areaPx: w * h,
    bboxPx: { x, y, w, h },
    centroidPx: { x: x + w / 2, y: y + h / 2 },
    touchesBorder: false,
    kind: 'tool',
  };
}

function analysis(blobs: DetectedBlob[]): PhotoAnalysis {
  return { size: { width: 3000, height: 2000 }, blobs, coin: null, coinCandidates: [], warnings: [], elapsedMs: 1 };
}

function cal(mmPerPx: number): Calibration {
  return {
    coinDiameterMm: 26,
    ellipse: { cx: 0, cy: 0, rx: 13 / mmPerPx, ry: 13 / mmPerPx, angleRad: 0 },
    pxToMm: [mmPerPx, 0, 0, -mmPerPx, 0, 0],
    mmPerPx,
    tiltDeg: 0,
  };
}

const ids = () => {
  let n = 0;
  return () => `id${++n}`;
};

function firstTool(b: DetectedBlob, c: Calibration): ToolItem {
  const r = relinkTools({ photoId: 'p', tools: [], analysis: analysis([b]), calibration: c, excluded: [], newId: ids() });
  return r.tools[0]!;
}

// ------------------------------------------------------------------------------------------
describe('relink keeps the tool-local frame physically stable', () => {
  it('a re-detection that grows the blob on one side must not slide cutouts / placement along the tool', () => {
    const c = cal(0.1);
    // 1200 x 300 px tool; the user puts a finger cutout exactly on its right-hand tip.
    const t0 = firstTool(blob('b1', 100, 100, 1200, 300), c);
    const tipPx = { x: 1300, y: 250 };
    const tipLocal0 = applyAffine(t0.pxToLocal, tipPx);
    const tool: ToolItem = {
      ...t0,
      fingerCutouts: [{ ...t0.fingerCutouts[0]!, x: tipLocal0.x, y: tipLocal0.y }],
      placement: { x: 100, y: 60, rotationDeg: 0, flipped: false },
    };
    // Sensitivity raised: a 200 px shadow strip on the left is now part of the blob.
    const res = relinkTools({ photoId: 'p', tools: [tool], analysis: analysis([blob('b1', -100, 100, 1400, 300)]), calibration: c, excluded: [], newId: ids() });
    const t1 = res.tools[0]!;
    const tipLocal1 = applyAffine(t1.pxToLocal, tipPx);
    // The cutout is stored in tool-local mm; it must still sit on the same physical spot.
    const drift = Math.hypot(t1.fingerCutouts[0]!.x - tipLocal1.x, t1.fingerCutouts[0]!.y - tipLocal1.y);
    expect(drift).toBeLessThan(0.01); // before the fix: 10 mm (the centroid moved by half the strip)
  });

  it('a new coin diameter rescales the tool, so cutout positions must scale with it', () => {
    const t0 = firstTool(blob('b1', 100, 100, 1200, 300), cal(0.1));
    const tipLocal0 = applyAffine(t0.pxToLocal, { x: 1250, y: 250 });
    const tool: ToolItem = { ...t0, fingerCutouts: [{ ...t0.fingerCutouts[0]!, x: tipLocal0.x, y: tipLocal0.y }] };
    // Coin diameter corrected: 10 % larger scale.
    const res = relinkTools({ photoId: 'p', tools: [tool], analysis: analysis([blob('b1', 100, 100, 1200, 300)]), calibration: cal(0.11), excluded: [], newId: ids() });
    const t1 = res.tools[0]!;
    const tipLocal1 = applyAffine(t1.pxToLocal, { x: 1250, y: 250 });
    expect(t1.fingerCutouts[0]!.x).toBeCloseTo(tipLocal1.x, 2); // before the fix: stays at 55 mm, tip is now at 60.5 mm
  });

  it('a hand-edited outline must follow a coin-diameter change like every other tool', () => {
    const t0 = firstTool(blob('b1', 100, 100, 1200, 300), cal(0.1));
    const manual: ToolItem = { ...t0, manualOutline: true, outline: t0.outline.slice() };
    const res = relinkTools({ photoId: 'p', tools: [manual], analysis: analysis([blob('b1', 100, 100, 1200, 300)]), calibration: cal(0.2), excluded: [], newId: ids() });
    const xs = res.tools[0]!.outline.map((p) => p.x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(240, 3); // before the fix: stays 120 mm
  });

  it('raising and lowering sensitivity again does not leave auto-created junk tools behind', () => {
    const c = cal(0.1);
    const tool = blob('b1', 100, 100, 1200, 300);
    const clutter = blob('b2', 2000, 1500, 300, 200); // a shadow / crumb that only shows at high sensitivity
    const r0 = relinkTools({ photoId: 'p', tools: [], analysis: analysis([tool]), calibration: c, excluded: [], newId: ids() });
    const r1 = relinkTools({ photoId: 'p', tools: r0.tools, analysis: analysis([tool, clutter]), calibration: c, excluded: [], newId: ids() });
    expect(r1.tools.length).toBe(2); // the clutter became "Tool 2" (fine: the user can see it)
    const r2 = relinkTools({ photoId: 'p', tools: r1.tools, analysis: analysis([tool]), calibration: c, excluded: [], newId: ids() });
    // The user never touched Tool 2 and its blob is gone again: it should go, not linger as "Not found in the photo".
    expect(r2.tools.length).toBe(1); // before the fix: 2, the second one detached forever
  });

  it('two tools whose blobs merge must not both become a copy of the merged blob', () => {
    const c = cal(0.1);
    const r0 = relinkTools({
      photoId: 'p',
      tools: [],
      analysis: analysis([blob('b1', 100, 100, 600, 300), blob('b2', 760, 100, 600, 300)]),
      calibration: c,
      excluded: [],
      newId: ids(),
    });
    expect(r0.tools.length).toBe(2);
    // Clean-up raised: the 60 px gap closes and both become one blob.
    const merged = relinkTools({ photoId: 'p', tools: r0.tools, analysis: analysis([blob('m', 100, 100, 1260, 300)]), calibration: c, excluded: [], newId: ids() });
    const attached = merged.tools.filter((t) => !t.detached);
    expect(attached.length).toBe(1); // before the fix: 2 identical overlapping 126 mm pockets
  });
});

// ------------------------------------------------------------------------------------------
describe('store history vs. asynchronous derived updates', () => {
  beforeEach(() => useProjectStore.getState().replace(emptyProject()));
  const s = () => useProjectStore.getState();

  it('a detection result that lands during a drag survives cancelGesture', () => {
    s().beginGesture();
    s().update((p) => void (p.bin.wallMm = 3)); // the drag
    s().update((p) => void (p.bin.floorMm = 4.2), { history: 'skip' }); // stands in for applyAnalysis
    s().cancelGesture();
    expect(s().project.bin.floorMm).toBe(4.2); // before the fix: reverted to the pre-drag snapshot
  });
});

// ------------------------------------------------------------------------------------------
describe('inputs the UI accepts', () => {
  it('Fit bin never produces a grid larger than the planner / UI accept (X field has no max)', () => {
    const t = centreOn(wrenchShape(1, false), { x: 0, y: 0 });
    const c = centroid(t.outline);
    const tool = (id: string, x: number): ToolItem => ({
      id,
      name: id,
      photoId: 'demo',
      blobId: '',
      outline: t.outline.map((p) => ({ x: p.x - c.x, y: p.y - c.y })),
      holes: [],
      pxToLocal: [1, 0, 0, -1, 0, 0],
      outlineParams: { clearanceMm: 0.5, smoothingMm: 0, gapFillMm: 0, cornerRadiusMm: 0, guaranteeFit: true, keepHoles: false, shape: 'box' },
      pocketDepthMm: 10,
      fingerCutouts: [],
      placement: { x, y: 60, rotationDeg: 0, flipped: false },
    });
    // The user typed "5000" into the X field of the second tool, then pressed Fit bin.
    const fit = fitBinToTools([tool('a', 60), tool('b', 5000)], defaultBinSpec());
    expect(fit.unitsX).toBeLessThanOrEqual(30); // before the fix: 123 (LayoutCanvas then draws a 123-unit grid while the planner clamps the body to 100 units)
  });

  it('normalizeProject rejects non-numeric geometry instead of passing it to the kernels', () => {
    const raw = {
      version: 1,
      photos: [],
      tools: [
        {
          id: 't',
          outline: [{ x: 0, y: 0 }, { x: 'a', y: 0 }, { x: 1, y: 1 }],
          fingerCutouts: [{ id: 'f', shape: 'circle', x: 'oops', y: 0, diameterMm: 20, lengthMm: 20, rotationDeg: 0, depthMm: null }],
          placement: { x: 1, y: 1, rotationDeg: 0 },
        },
      ],
      bin: {},
    };
    const p = normalizeProject(raw);
    const ok = p.tools.every((t) => t.outline.every((q) => Number.isFinite(q.x) && Number.isFinite(q.y)) && t.fingerCutouts.every((f) => Number.isFinite(f.x)));
    expect(ok).toBe(true); // before the fix: strings pass straight through
  });
});

// ------------------------------------------------------------------------------------------
describe('outline editing', () => {
  /** max distance from any original vertex to the simplified ring (how far the edited pocket can cut into the tool) */
  function maxDeviation(orig: Vec2[], simp: Vec2[]): number {
    let worst = 0;
    for (const p of orig) {
      let best = Infinity;
      for (let i = 0; i < simp.length; i++) {
        const a = simp[i]!;
        const b = simp[(i + 1) % simp.length]!;
        const ex = b.x - a.x;
        const ey = b.y - a.y;
        const t = Math.max(0, Math.min(1, ((p.x - a.x) * ex + (p.y - a.y) * ey) / (ex * ex + ey * ey || 1)));
        best = Math.min(best, Math.hypot(p.x - a.x - ex * t, p.y - a.y - ey * t));
      }
      worst = Math.max(worst, best);
    }
    return worst;
  }

  it('the first node drag must not replace the traced outline by a much coarser one (smooth tool)', () => {
    const t = pliersShape(2, true);
    const c = centroid(t.outline);
    const outline = t.outline.map((p) => ({ x: p.x - c.x, y: p.y - c.y }));
    const tool = { outline, manualOutline: false } as unknown as ToolItem;
    const nodes = editNodes(tool);
    expect(maxDeviation(outline, nodes)).toBeLessThan(0.5);
  });

  it('the first node drag must not replace the traced outline by a much coarser one (toothed tool, e.g. a saw / file)', () => {
    // 200 x 20 mm blade, 50 teeth of 2 mm along the top edge, traced densely (like a vision trace).
    const outline: Vec2[] = [];
    for (let i = 0; i <= 400; i++) outline.push({ x: -100 + i * 0.5, y: -10 });
    for (let i = 0; i <= 400; i++) {
      const x = 100 - i * 0.5;
      const phase = (i % 8) / 8;
      outline.push({ x, y: 10 + 2 * (phase < 0.5 ? phase * 2 : 2 - phase * 2) });
    }
    const tool = { outline, manualOutline: false } as unknown as ToolItem;
    const nodes = editNodes(tool);
    // Dragging ONE node commits `nodes` (with that node moved) as the new raw outline, i.e. the
    // pocket is rebuilt from this coarse ring. It must stay within the default clearance (0.5 mm).
    expect(maxDeviation(outline, nodes)).toBeLessThan(0.5);
  });
});
