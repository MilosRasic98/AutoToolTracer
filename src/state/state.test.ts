/**
 * Store logic: undo history (coalescing, gestures), blob relinking, NaN-safe number input,
 * export file assembly, snapping, project file round trip. Pure / node-only (no DOM).
 */
import { strFromU8, unzipSync } from 'fflate';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_OUTLINE_PARAMS, emptyProject } from '@/core/defaults';
import type { BinPiece, Calibration, DetectedBlob, MeshData, PhotoAnalysis, Project, ToolItem } from '@/core/types';
import { collectCutouts } from '@/layout';
import { buildBinPlan } from '@/gridfinity';
import { arrangeAndFit, demoTools } from './actions';
import { derive } from './derived';
import { assembleMeshExports, pieceFitsBed, plateOffsets, PLATE_GAP_MM, sanitizeBaseName, stepExportFile } from './exportFiles';
import { COALESCE_MS, emptyHistory, HISTORY_LIMIT, record, redo, undo } from './history';
import { humanizeWarnings } from './messages';
import { clampNumber, commitNumberText, formatNumber, parseNumberText } from './numberInput';
import { normalizeProject, packProjectFile, unpackProjectFile } from './persistence';
import { meshVolume } from './previewMeshes';
import { boxIoU, matchBlobByBox, relinkTools } from './relink';
import { snapMove } from './snap';
import { useProjectStore } from './store';

// ------------------------------------------------------------------------------------------
describe('history', () => {
  it('records steps, undoes and redoes them', () => {
    let h = emptyHistory<number>();
    h = record(h, 1, { now: 0 });
    h = record(h, 2, { now: 10 });
    expect(h.past).toEqual([1, 2]);
    const u = undo(h, 3)!;
    expect(u.present).toBe(2);
    expect(u.history.future).toEqual([3]);
    const r = redo(u.history, u.present)!;
    expect(r.present).toBe(3);
    expect(r.history.past).toEqual([1, 2]);
    expect(undo(emptyHistory<number>(), 1)).toBeNull();
    expect(redo(emptyHistory<number>(), 1)).toBeNull();
  });

  it('coalesces edits with the same key inside the time window only', () => {
    let h = emptyHistory<string>();
    h = record(h, 'a', { key: 'slider', now: 1000 });
    h = record(h, 'b', { key: 'slider', now: 1000 + COALESCE_MS - 1 });
    h = record(h, 'c', { key: 'slider', now: 1000 + 2 * COALESCE_MS - 2 }); // the window slides
    expect(h.past).toEqual(['a']);
    h = record(h, 'd', { key: 'slider', now: 1000 + 10 * COALESCE_MS });
    expect(h.past).toEqual(['a', 'd']);
    h = record(h, 'e', { key: 'other', now: 1000 + 10 * COALESCE_MS + 1 });
    expect(h.past).toEqual(['a', 'd', 'e']);
    h = record(h, 'f', { now: 1000 + 10 * COALESCE_MS + 2 }); // no key: never coalesced
    h = record(h, 'g', { now: 1000 + 10 * COALESCE_MS + 3 });
    expect(h.past).toEqual(['a', 'd', 'e', 'f', 'g']);
  });

  it('a new step clears the redo stack and the history is bounded', () => {
    let h = emptyHistory<number>();
    h = record(h, 1, { now: 0 });
    const u = undo(h, 2)!;
    expect(u.history.future.length).toBe(1);
    expect(record(u.history, 9, { now: 1 }).future).toEqual([]);
    let big = emptyHistory<number>();
    for (let i = 0; i < HISTORY_LIMIT + 50; i++) big = record(big, i, { now: i * 10_000 });
    expect(big.past.length).toBe(HISTORY_LIMIT);
    expect(big.past[big.past.length - 1]).toBe(HISTORY_LIMIT + 49);
  });

  it('undo after a coalesced run returns to the state before the run', () => {
    let h = emptyHistory<number>();
    let present = 0;
    for (let i = 1; i <= 5; i++) {
      h = record(h, present, { key: 'k', now: i });
      present = i;
    }
    expect(undo(h, present)!.present).toBe(0);
  });
});

describe('project store history', () => {
  beforeEach(() => {
    useProjectStore.getState().replace(emptyProject());
  });
  const s = () => useProjectStore.getState();

  it('every update is one undo step; skip updates are not', () => {
    s().update((p) => void (p.bin.unitsX = 4));
    s().update((p) => void (p.bin.unitsY = 5));
    s().update((p) => void (p.bin.wallMm = 3), { history: 'skip' });
    expect(s().history.past.length).toBe(2);
    s().undo();
    expect(s().project.bin.unitsY).toBe(2);
    expect(s().project.bin.unitsX).toBe(4);
    s().redo();
    expect(s().project.bin.unitsY).toBe(5);
  });

  it('a no-op update records nothing', () => {
    s().update((p) => void (p.bin.unitsX = p.bin.unitsX));
    expect(s().history.past.length).toBe(0);
  });

  it('coalesced updates share one step', () => {
    for (let i = 1; i <= 6; i++) s().update((p) => void (p.bin.floorMm = i), { coalesceKey: 'floor' });
    expect(s().history.past.length).toBe(1);
    s().undo();
    expect(s().project.bin.floorMm).toBe(1.2);
  });

  it('a gesture (drag) is one step however many updates it contains, and can be cancelled', () => {
    s().beginGesture();
    for (let i = 0; i < 40; i++) s().update((p) => void (p.bin.wallMm = 2 + i / 100));
    s().endGesture();
    expect(s().history.past.length).toBe(1);
    s().undo();
    expect(s().project.bin.wallMm).toBe(1.6);

    s().beginGesture();
    s().update((p) => void (p.bin.wallMm = 9));
    s().cancelGesture();
    expect(s().project.bin.wallMm).toBe(1.6);
    expect(s().gestureBase).toBeNull();

    s().beginGesture();
    s().endGesture(); // nothing changed: no step
    expect(s().history.past.length).toBe(0);
  });

  it('undo is ignored in the middle of a gesture and replace clears the history', () => {
    s().update((p) => void (p.bin.unitsX = 6));
    s().beginGesture();
    s().undo();
    expect(s().project.bin.unitsX).toBe(6);
    s().endGesture();
    s().replace(emptyProject());
    expect(s().history.past.length).toBe(0);
    expect(s().project.bin.unitsX).toBe(3);
  });
});

// ------------------------------------------------------------------------------------------
describe('number input', () => {
  it('parses decimals with comma or dot and optional unit', () => {
    expect(parseNumberText('1.5')).toBe(1.5);
    expect(parseNumberText(' 1,5 mm ')).toBe(1.5);
    expect(parseNumberText('-3')).toBe(-3);
    expect(parseNumberText('.25')).toBe(0.25);
    expect(parseNumberText('45°')).toBe(45);
    expect(parseNumberText('1e2')).toBe(100);
  });

  it('never yields NaN / Infinity: empty and malformed text commit nothing', () => {
    for (const bad of ['', ' ', '-', '.', ',', 'abc', '1..2', '1,2,3', 'NaN', 'Infinity', '--1', '1e', '1e999', '12x']) {
      const v = commitNumberText(bad, { min: 0, max: 10 });
      expect(v, JSON.stringify(bad)).toBeNull();
    }
  });

  it('rejects ambiguous separators instead of guessing', () => {
    // "1,000": a thousand, or one? Never silently 1.
    for (const bad of ['1,000', '10,250', '999,999', '1.000,5', '1,000.5', '1,5e2']) {
      expect(parseNumberText(bad), bad).toBeNull();
    }
    expect(parseNumberText('0,125')).toBe(0.125); // nobody writes a thousands separator after a zero
    expect(parseNumberText('12,5')).toBe(12.5);
    expect(parseNumberText('1,25 mm')).toBe(1.25);
    expect(parseNumberText('1000')).toBe(1000);
    expect(parseNumberText('1,0000')).toBe(1); // four decimals: clearly a decimal comma
    expect(parseNumberText('95 %')).toBe(95);
  });

  it('clamps and rounds what it commits', () => {
    expect(commitNumberText('99', { min: 0, max: 10 })).toBe(10);
    expect(commitNumberText('-4', { min: 0.8, max: 10 })).toBe(0.8);
    expect(commitNumberText('2.6', { integer: true, min: 1 })).toBe(3);
    expect(commitNumberText('0.123456', { decimals: 2 })).toBe(0.12);
    expect(Object.is(clampNumber(-0, {}), 0)).toBe(true);
    expect(Number.isFinite(commitNumberText('1e308', { max: 5 })!)).toBe(true);
  });

  it('formats without trailing zeros', () => {
    expect(formatNumber(1.5, { decimals: 2 })).toBe('1.5');
    expect(formatNumber(2, { decimals: 2 })).toBe('2');
    expect(formatNumber(2.004, { decimals: 2 })).toBe('2');
    expect(formatNumber(7.6, { integer: true })).toBe('8');
    expect(formatNumber(NaN)).toBe('');
  });
});

// ------------------------------------------------------------------------------------------
function square(x: number, y: number, w: number, h: number): { x: number; y: number }[] {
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
    outerPx: square(x, y, w, h),
    holesPx: [],
    areaPx: w * h,
    bboxPx: { x, y, w, h },
    centroidPx: { x: x + w / 2, y: y + h / 2 },
    touchesBorder: false,
    kind,
  };
}

function analysis(blobs: DetectedBlob[]): PhotoAnalysis {
  return { size: { width: 2000, height: 1500 }, blobs, coin: null, coinCandidates: [], warnings: [], elapsedMs: 1 };
}

function calibration(mmPerPx: number): Calibration {
  return {
    coinDiameterMm: 26,
    ellipse: { cx: 0, cy: 0, rx: 13 / mmPerPx, ry: 13 / mmPerPx, angleRad: 0 },
    pxToMm: [mmPerPx, 0, 0, -mmPerPx, 0, 0],
    mmPerPx,
    tiltDeg: 0,
  };
}

function ids(): () => string {
  let n = 0;
  return () => `id${++n}`;
}

describe('relinking tools to blobs', () => {
  const cal = calibration(0.1);

  it('box matching uses overlap, not ids', () => {
    expect(boxIoU({ x: 0, y: 0, w: 10, h: 10 }, { x: 0, y: 0, w: 10, h: 10 })).toBe(1);
    expect(boxIoU({ x: 0, y: 0, w: 10, h: 10 }, { x: 20, y: 0, w: 10, h: 10 })).toBe(0);
    const blobs = [blob('b1', 0, 0, 100, 50), blob('b2', 500, 500, 100, 50)];
    expect(matchBlobByBox(blobs, { x: 495, y: 498, w: 104, h: 55 })?.id).toBe('b2');
    expect(matchBlobByBox(blobs, { x: 1000, y: 1000, w: 10, h: 10 })).toBeNull();
  });

  it('the first analysis turns every tool blob into an unplaced tool with a finger cutout', () => {
    const a = analysis([blob('b1', 100, 100, 1200, 300), blob('b2', 100, 700, 800, 200), blob('n1', 5, 5, 20, 20, 'noise'), blob('coin', 1500, 1000, 230, 230, 'coin')]);
    const res = relinkTools({ photoId: 'p', tools: [], analysis: a, calibration: cal, excluded: [], newId: ids() });
    expect(res.createdIds.length).toBe(2);
    expect(res.tools.map((t) => t.name)).toEqual(['Tool 1', 'Tool 2']);
    const t = res.tools[0]!;
    expect(t.placement).toBeNull();
    expect(t.fingerCutouts.length).toBeGreaterThan(0);
    expect(t.blobBoxPx).toEqual({ x: 100, y: 100, w: 1200, h: 300 });
    // 1200 px x 0.1 mm/px = 120 mm wide, centred on its centroid, y up
    const xs = t.outline.map((p) => p.x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(120, 6);
    expect(Math.max(...xs) + Math.min(...xs)).toBeCloseTo(0, 6);
  });

  it('without a calibration no tool is created', () => {
    const a = analysis([blob('b1', 100, 100, 1200, 300)]);
    const res = relinkTools({ photoId: 'p', tools: [], analysis: a, calibration: null, excluded: [], newId: ids() });
    expect(res.tools).toEqual([]);
  });

  it('a re-detection refreshes the outline and keeps name, settings, cutouts and placement', () => {
    const first = relinkTools({ photoId: 'p', tools: [], analysis: analysis([blob('b1', 100, 100, 1200, 300)]), calibration: cal, excluded: [], newId: ids() });
    const mine: ToolItem = {
      ...first.tools[0]!,
      name: 'My wrench',
      pocketDepthMm: 7,
      outlineParams: { ...first.tools[0]!.outlineParams, clearanceMm: 1.1 },
      placement: { x: 50, y: 40, rotationDeg: 30, flipped: true },
    };
    // The blob moved a little, changed size, and its id changed (rank by area changed).
    const second = analysis([blob('b1', 600, 900, 1300, 400), blob('b2', 110, 95, 1180, 310)]);
    const res = relinkTools({ photoId: 'p', tools: [mine], analysis: second, calibration: cal, excluded: [], newId: ids() });
    const t = res.tools[0]!;
    expect(t.id).toBe(mine.id);
    expect(t.name).toBe('My wrench');
    expect(t.pocketDepthMm).toBe(7);
    expect(t.outlineParams.clearanceMm).toBe(1.1);
    expect(t.placement).toEqual(mine.placement);
    expect(t.fingerCutouts).toBe(mine.fingerCutouts);
    expect(t.blobId).toBe('b2');
    expect(t.blobBoxPx).toEqual({ x: 110, y: 95, w: 1180, h: 310 });
    const xs = t.outline.map((p) => p.x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(118, 6);
    // the other, new blob became a new tool
    expect(res.createdIds.length).toBe(1);
    expect(res.tools.length).toBe(2);
  });

  it('an unchanged detection returns the very same tool objects (no needless recomputation)', () => {
    const a = analysis([blob('b1', 100, 100, 1200, 300)]);
    const first = relinkTools({ photoId: 'p', tools: [], analysis: a, calibration: cal, excluded: [], newId: ids() });
    const again = relinkTools({ photoId: 'p', tools: first.tools, analysis: a, calibration: cal, excluded: [], newId: ids() });
    expect(again.tools[0]).toBe(first.tools[0]);
    expect(again.createdIds).toEqual([]);
  });

  it('a new coin size rescales the outline and moves the cutouts with it (widths stay finger-sized)', () => {
    const a = analysis([blob('b1', 100, 100, 1200, 300)]);
    const first = relinkTools({ photoId: 'p', tools: [], analysis: a, calibration: cal, excluded: [], newId: ids() });
    const c0 = { ...first.tools[0]!.fingerCutouts[0]!, x: 40, y: -5, shape: 'slot' as const, diameterMm: 20, lengthMm: 50 };
    const tool = { ...first.tools[0]!, fingerCutouts: [c0] };
    const res = relinkTools({ photoId: 'p', tools: [tool], analysis: a, calibration: calibration(0.2), excluded: [], newId: ids() });
    const xs = res.tools[0]!.outline.map((p) => p.x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(240, 6);
    const c1 = res.tools[0]!.fingerCutouts[0]!;
    expect(c1.x).toBeCloseTo(80, 6);
    expect(c1.y).toBeCloseTo(-10, 6);
    expect(c1.diameterMm).toBe(20);
    expect(c1.lengthMm).toBeCloseTo(100, 6); // a slot spans the tool, so its length follows
    expect(c1.id).toBe(c0.id);
  });

  it('excluded blobs do not come back, wherever their id lands', () => {
    const a = analysis([blob('b1', 100, 100, 1200, 300), blob('b2', 100, 700, 800, 200)]);
    const res = relinkTools({
      photoId: 'p',
      tools: [],
      analysis: a,
      calibration: cal,
      excluded: [{ x: 104, y: 690, w: 790, h: 215 }],
      newId: ids(),
    });
    expect(res.tools.length).toBe(1);
    expect(res.tools[0]!.blobId).toBe('b1');
  });

  it('an auto-created tool nobody touched goes away with its blob', () => {
    const a = analysis([blob('b1', 100, 100, 1200, 300)]);
    const first = relinkTools({ photoId: 'p', tools: [], analysis: a, calibration: cal, excluded: [], newId: ids() });
    expect(first.tools[0]!.pristine).toBe(true);
    const gone = relinkTools({ photoId: 'p', tools: first.tools, analysis: analysis([]), calibration: cal, excluded: [], newId: ids() });
    expect(gone.tools).toEqual([]);
    expect(gone.removedIds).toEqual([first.tools[0]!.id]);
  });

  it('a tool the user worked on is kept and flagged when its blob vanishes; it re-attaches when the blob returns', () => {
    const a = analysis([blob('b1', 100, 100, 1200, 300)]);
    const made = relinkTools({ photoId: 'p', tools: [], analysis: a, calibration: cal, excluded: [], newId: ids() });
    const first = { tools: made.tools.map((t) => ({ ...t, pristine: undefined })) };
    const gone = relinkTools({ photoId: 'p', tools: first.tools, analysis: analysis([]), calibration: cal, excluded: [], newId: ids() });
    expect(gone.tools.length).toBe(1);
    expect(gone.tools[0]!.detached).toBe(true);
    expect(gone.tools[0]!.outline).toBe(first.tools[0]!.outline);
    const back = relinkTools({ photoId: 'p', tools: gone.tools, analysis: a, calibration: cal, excluded: [], newId: ids() });
    expect(back.tools.length).toBe(1);
    expect(back.tools[0]!.detached).toBe(false);
    expect(back.createdIds).toEqual([]);
  });

  it('hand-edited outlines are not overwritten, tools of other photos are untouched, duplicates share a blob', () => {
    const a = analysis([blob('b1', 100, 100, 1200, 300)]);
    const first = relinkTools({ photoId: 'p', tools: [], analysis: a, calibration: cal, excluded: [], newId: ids() });
    const manual: ToolItem = { ...first.tools[0]!, manualOutline: true, outline: square(-5, -5, 10, 10) };
    const dup: ToolItem = { ...first.tools[0]!, id: 'dup', duplicateOf: first.tools[0]!.id };
    const other: ToolItem = { ...first.tools[0]!, id: 'other', photoId: 'q' };
    const res = relinkTools({
      photoId: 'p',
      tools: [manual, dup, other],
      analysis: analysis([blob('b9', 105, 102, 1190, 305)]),
      calibration: cal,
      excluded: [],
      newId: ids(),
    });
    expect(res.tools[0]!.outline).toBe(manual.outline);
    expect(res.tools[0]!.blobId).toBe('b9');
    expect(res.tools[1]!.blobId).toBe('b9');
    expect(res.tools[1]!.detached).toBeFalsy();
    expect(res.tools[2]).toBe(other);
    expect(res.createdIds).toEqual([]);
  });

  it('noise and coin blobs never become tools on their own', () => {
    const a = analysis([blob('n', 0, 0, 30, 30, 'noise'), blob('coin', 500, 500, 200, 200, 'coin')]);
    const res = relinkTools({ photoId: 'p', tools: [], analysis: a, calibration: cal, excluded: [], newId: ids() });
    expect(res.tools).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------
function cubeMesh(sx: number, sy: number, sz: number, ox = 0.25, oy = 0.25): MeshData {
  const p = [
    [0, 0, 0], [sx, 0, 0], [sx, sy, 0], [0, sy, 0],
    [0, 0, sz], [sx, 0, sz], [sx, sy, sz], [0, sy, sz],
  ].flatMap(([x, y, z]) => [x! + ox, y! + oy, z!]);
  const idx = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7];
  return { positions: new Float32Array(p), indices: new Uint32Array(idx) };
}

function piece(name: string, nx: number, ny: number, i0 = 0): BinPiece {
  return {
    id: `piece-${i0}-0`,
    name,
    cell: { i0, j0: 0, nx, ny },
    originMm: { x: i0 * 42, y: 0 },
    sizeMm: { x: nx * 42 - 0.5, y: ny * 42 - 0.5, z: 21 },
    ops: [],
  };
}

describe('export file assembly', () => {
  it('sanitises file names', () => {
    expect(sanitizeBaseName('  My bin: v2 / final ')).toBe('My-bin-v2-final');
    expect(sanitizeBaseName('../../etc')).toBe('etc');
    expect(sanitizeBaseName('***')).toBe('gridfinity-tool-holder');
    expect(sanitizeBaseName('Flush cutters holder')).toBe('Flush-cutters-holder');
  });

  it('lays pieces side by side with a gap and never overlapping', () => {
    const pieces = [piece('bin-1of2', 4, 3), piece('bin-2of2', 3, 3, 4)];
    const off = plateOffsets(pieces);
    // piece meshes span [0.25, 0.25 + size]: after the offset the first starts at 0
    expect(off[0]).toEqual({ x: -0.25, y: -0.25, z: 0 });
    const end0 = 0.25 + pieces[0]!.sizeMm.x + off[0]!.x;
    const start1 = 0.25 + off[1]!.x;
    expect(start1 - end0).toBeCloseTo(PLATE_GAP_MM, 9);
  });

  it('checks the bed either way round', () => {
    expect(pieceFitsBed(piece('a', 5, 5), { x: 220, y: 220 })).toBe(true);
    expect(pieceFitsBed(piece('a', 6, 2), { x: 220, y: 220 })).toBe(false);
    expect(pieceFitsBed(piece('a', 6, 2), { x: 180, y: 300 })).toBe(true);
  });

  it('3MF: one file, one object per piece, offsets applied; STL: zip when there are several pieces', () => {
    const pieces = [piece('bin-1of2', 2, 1), piece('bin-2of2', 1, 1, 2)];
    const meshes = pieces.map((p) => cubeMesh(p.sizeMm.x, p.sizeMm.y, p.sizeMm.z));
    const files = assembleMeshExports({ baseName: 'my holder', pieces, meshes, threeMf: true, stl: true });
    expect(files.map((f) => f.name)).toEqual(['my-holder.3mf', 'my-holder-stl.zip']);
    const model = strFromU8(unzipSync(files[0]!.bytes)['3D/3dmodel.model']!);
    expect((model.match(/<object /g) ?? []).length).toBe(2);
    expect(model).toContain('name="bin-1of2"');
    expect(model).toContain('name="bin-2of2"');
    expect((model.match(/<item /g) ?? []).length).toBe(2);
    const stlZip = unzipSync(files[1]!.bytes);
    expect(Object.keys(stlZip).sort()).toEqual(['my-holder-bin-1of2.stl', 'my-holder-bin-2of2.stl']);
    for (const bytes of Object.values(stlZip)) expect(bytes.length).toBe(84 + 12 * 50);
  });

  it('single piece: plain .stl; nothing selected: no files; mismatched input throws', () => {
    const pieces = [piece('bin-1of1', 1, 1)];
    const meshes = [cubeMesh(41.5, 41.5, 21)];
    expect(assembleMeshExports({ baseName: 'x', pieces, meshes, threeMf: false, stl: true }).map((f) => f.name)).toEqual(['x.stl']);
    expect(assembleMeshExports({ baseName: 'x', pieces, meshes, threeMf: false, stl: false })).toEqual([]);
    expect(() => assembleMeshExports({ baseName: 'x', pieces, meshes: [], threeMf: true, stl: false })).toThrow();
    expect(stepExportFile('a b', new Uint8Array(3)).name).toBe('a-b.step');
  });

  it('meshVolume measures a closed mesh', () => {
    expect(meshVolume(cubeMesh(10, 20, 3))).toBeCloseTo(600, 3);
  });
});

// ------------------------------------------------------------------------------------------
describe('snapping', () => {
  const area = { minX: 2, minY: 2, maxX: 124, maxY: 82 };
  it('snaps to the usable edge, to a neighbour with a wall gap, and not when far away', () => {
    const box = { minX: 3.1, minY: 40, maxX: 33.1, maxY: 50 };
    const s1 = snapMove(box, [], area, 1.6, 2);
    expect(box.minX + s1.dx).toBeCloseTo(2, 9);
    expect(s1.dy).toBe(0);
    const other = { minX: 60, minY: 38, maxX: 90, maxY: 52 };
    const near = { minX: 28.9, minY: 40, maxX: 58.9, maxY: 50 };
    const s2 = snapMove(near, [other], area, 1.6, 2);
    expect(near.maxX + s2.dx).toBeCloseTo(60 - 1.6, 9);
    expect(s2.guidesX.length).toBe(1);
    const far = { minX: 20, minY: 20, maxX: 40, maxY: 30.3 };
    const s3 = snapMove(far, [other], area, 1.6, 0.2);
    expect(s3.dx).toBe(0);
    expect(s3.dy).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------
describe('demo tools, layout and plan', () => {
  it('demo tools arrange into an issue-free bin that the planner accepts', () => {
    const { tools, bin } = arrangeAndFit(demoTools(), emptyProject().bin);
    expect(tools.every((t) => t.placement)).toBe(true);
    const d = derive(tools, bin);
    expect(d.error).toBeNull();
    expect(d.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(d.plan!.pieces.length).toBeGreaterThan(0);
    expect(derive(tools, bin)).toBe(d); // cached on identity
    expect(buildBinPlan(bin, collectCutouts(tools)).heightUnits).toBe(d.plan!.heightUnits);
  });
});

// ------------------------------------------------------------------------------------------
describe('project files', () => {
  it('round-trips a project with its photo bytes and blanks session-only URLs', () => {
    const { tools, bin } = arrangeAndFit(demoTools(), emptyProject().bin);
    const project: Project = {
      ...emptyProject(),
      version: 1,
      bin,
      tools,
      photos: [
        {
          id: 'ph1',
          name: 'a.jpg',
          size: { width: 10, height: 5 },
          url: 'blob:session-only',
          coinDiameterMm: 26,
          seg: { sensitivity: 0.4, shadowRejection: 0.5, cleanup: 0.5, minAreaFraction: 0.0005, refine: 'none' },
          strokes: [{ mode: 'add', radiusPx: 12, points: [{ x: 1, y: 2 }] }],
          coinOverride: null,
          analysis: null,
          calibration: null,
          excludedBlobs: [{ x: 1, y: 2, w: 3, h: 4 }],
        },
      ],
    };
    const bytes = packProjectFile(project, new Map([['ph1', new Uint8Array([0xff, 0xd8, 1, 2, 3])]]));
    const back = unpackProjectFile(bytes);
    expect(back.project.photos[0]!.url).toBe('');
    expect(back.project.photos[0]!.seg.sensitivity).toBe(0.4);
    expect(back.project.photos[0]!.strokes.length).toBe(1);
    expect(back.project.photos[0]!.excludedBlobs).toEqual([{ x: 1, y: 2, w: 3, h: 4 }]);
    expect(Array.from(back.photoBytes.get('ph1')!)).toEqual([0xff, 0xd8, 1, 2, 3]);
    expect(back.project.tools.length).toBe(tools.length);
    expect(back.project.tools[0]!.outline.length).toBe(tools[0]!.outline.length);
    expect(back.project.tools[0]!.placement).toEqual(tools[0]!.placement);
    expect(back.project.bin).toEqual(bin);
  });

  it('rejects files that are not projects, with a readable message', () => {
    expect(() => unpackProjectFile(new Uint8Array([1, 2, 3, 4]))).toThrow(/not a Gridfinity Tool Tool project/);
    expect(() => normalizeProject({ version: 2, photos: [], tools: [] })).toThrow(/not a Gridfinity Tool Tool project/);
    expect(() => normalizeProject(null)).toThrow();
  });

  it('repairs damaged values instead of letting NaN into the store', () => {
    const p = normalizeProject({
      version: 1,
      photos: [{ id: 'a', size: { width: 4, height: 3 }, coinDiameterMm: null }, { nope: true }],
      tools: [
        { id: 't', outline: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }], pocketDepthMm: 'deep', placement: { x: 'NaN', y: 3 } },
        { id: 'broken', outline: [] },
      ],
      bin: { unitsX: null, unitsY: 2.4, heightUnits: 'tall', floorMm: Number.NaN, bedSizeMm: {} },
    });
    expect(p.photos.length).toBe(1);
    expect(p.photos[0]!.coinDiameterMm).toBe(26);
    expect(p.tools.length).toBe(1);
    expect(p.tools[0]!.pocketDepthMm).toBe(10);
    expect(p.tools[0]!.placement).toBeNull(); // a position that is not a number: back to the tray
    expect(p.bin.unitsX).toBe(3);
    expect(p.bin.unitsY).toBe(2);
    expect(p.bin.heightUnits).toBe('auto');
    expect(p.bin.floorMm).toBe(1.2);
    expect(p.bin.bedSizeMm).toEqual({ x: 220, y: 220 });
    const flat = JSON.stringify(p);
    expect(flat.includes('NaN')).toBe(false);
  });

  it('fills the project fields that projects saved before named projects lack', () => {
    const tri = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }];
    const p = normalizeProject({
      version: 1,
      photos: [],
      tools: [
        { id: 'plain', outline: tri, outlineParams: { ...DEFAULT_OUTLINE_PARAMS } },
        { id: 'tuned', outline: tri, outlineParams: { ...DEFAULT_OUTLINE_PARAMS, clearanceMm: 0.9 } },
        { id: 'none', outline: tri },
      ],
      bin: { unitsX: 2, unitsY: 2 },
    });
    expect(typeof p.id).toBe('string');
    expect(p.id.length).toBeGreaterThan(0);
    expect(p.name).toBe('Untitled');
    expect(p.kind).toBe('single');
    expect(p.defaults).toEqual({ outline: DEFAULT_OUTLINE_PARAMS, pocketDepthMm: 10, autoFingerCutout: true });
    expect(p.features).toEqual([]);
    expect(p.regions).toEqual([]);
    expect(p.bin.coverage).toBe('full');
    expect(p.bin.seams).toBe('balanced');
    const byId = Object.fromEntries(p.tools.map((t) => [t.id, t]));
    expect(byId.plain!.useProjectDefaults).toBe(true);
    expect(byId.none!.useProjectDefaults).toBe(true);
    expect(byId.tuned!.useProjectDefaults).toBe(false); // a tuned pocket must not change
    expect(byId.tuned!.outlineParams.clearanceMm).toBe(0.9);
  });

  it('keeps sound new project fields and drops or repairs malformed ones', () => {
    const tri = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }];
    const p = normalizeProject({
      version: 1,
      id: 'proj-1',
      name: 'Drawer 3',
      kind: 'drawer',
      defaults: { outline: { ...DEFAULT_OUTLINE_PARAMS, clearanceMm: 1 }, pocketDepthMm: 999, autoFingerCutout: false },
      photos: [],
      tools: [
        { id: 'a', outline: tri, outlineParams: { ...DEFAULT_OUTLINE_PARAMS, clearanceMm: 1 }, useProjectDefaults: true, vaultId: 'v1' },
        { id: 'b', outline: tri, outlineParams: { ...DEFAULT_OUTLINE_PARAMS }, useProjectDefaults: true },
        { id: 'c', outline: tri, outlineParams: { ...DEFAULT_OUTLINE_PARAMS, clearanceMm: 1 }, useProjectDefaults: false },
      ],
      features: [
        { id: 'f1', name: 'Label', kind: 'recess', use: 'label', x: 10, y: 5, rotationDeg: 0, widthMm: 40, heightMm: 12, cornerRadiusMm: 99, depthMm: 0.6 },
        { id: 'f2', kind: 'holes', shape: 'hex', x: 0, y: 0, rotationDeg: 0, sizesMm: [6.35, 'x', 8], rows: 2.6, tiltDeg: 80, parentToolId: 'a' },
        { id: 'f3', kind: 'slots', x: 1, y: 2, rotationDeg: 0, count: 3, depthMm: Number.NaN },
        { id: 'f1', kind: 'recess', use: 'tray', x: 0, y: 0 }, // duplicate id
        { id: 'bad-kind', kind: 'blob', x: 0, y: 0 },
        { id: 'bad-pos', kind: 'recess', use: 'label', x: 'left', y: 0 },
        { id: 'no-sizes', kind: 'holes', shape: 'round', x: 0, y: 0, sizesMm: [] },
      ],
      regions: [
        { id: 'r1', name: 'Screws', kind: 'bin', cell: { i0: 0, j0: 0, nx: 2, ny: 1 }, bin: { compartmentsX: 3, wallMm: -1 } },
        { id: 'r2', kind: 'empty', cell: { i0: 2, j0: 0, nx: 1, ny: 1 } },
        { id: 'r3', kind: 'bin', cell: { i0: -1, j0: 0, nx: 1, ny: 1 } },
        { id: 'r4', kind: 'wall', cell: { i0: 0, j0: 0, nx: 1, ny: 1 } },
      ],
      bin: { coverage: 'used-cells', seams: 'nope' },
    });
    expect(p.id).toBe('proj-1');
    expect(p.name).toBe('Drawer 3');
    expect(p.kind).toBe('drawer');
    expect(p.defaults.outline.clearanceMm).toBe(1);
    expect(p.defaults.pocketDepthMm).toBe(150);
    expect(p.defaults.autoFingerCutout).toBe(false);
    expect(p.tools.map((t) => t.useProjectDefaults)).toEqual([true, false, false]);
    expect(p.tools[0]!.vaultId).toBe('v1');
    expect(p.bin.coverage).toBe('used-cells');
    expect(p.bin.seams).toBe('balanced');

    expect(p.features.map((f) => f.id)).toEqual(['f1', 'f2', 'f3']);
    const [label, holes, slots] = p.features;
    expect(label!.kind === 'recess' && label!.cornerRadiusMm).toBe(6);
    if (holes!.kind !== 'holes') throw new Error('expected holes');
    expect(holes!.sizesMm).toEqual([6.35, 8]);
    expect(holes!.rows).toBe(3);
    expect(holes!.tiltDeg).toBe(80); // a stored lean steeper than the 45 degree limit is kept: the layout check warns about it
    expect(holes!.parentToolId).toBe('a');
    if (slots!.kind !== 'slots') throw new Error('expected slots');
    expect(slots!.count).toBe(3);
    expect(slots!.depthMm).toBe(10);

    expect(p.regions.map((r) => r.id)).toEqual(['r1', 'r2']);
    expect(p.regions[0]!.bin!.compartmentsX).toBe(3);
    expect(p.regions[0]!.bin!.wallMm).toBe(0.4);
    expect(p.regions[1]!.bin).toBeUndefined();
    expect(JSON.stringify(p).includes('NaN')).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------
describe('plain-language plan warnings', () => {
  const tools = [
    { id: 'aaaa-1', name: 'Wrench' },
    { id: 'bbbb-2', name: 'Pliers' },
  ];
  it('names tools instead of ids and drops what the layout check already says', () => {
    const warnings = [
      'Pocket 1 (tool aaaa-1) is 8 mm deep, but the 7 mm bin only allows 1.05 mm with a 1.2 mm floor; depth clamped to 1.05 mm.',
      'Finger cutout 2 (tool aaaa-1) is 8 mm deep, but the 7 mm bin only allows 1.05 mm with a 1.2 mm floor; depth clamped to 1.05 mm.',
      'Pocket 3 (tool bbbb-2) lies entirely outside the bin; cutout skipped.',
      'Floor thickness 0.2 mm is too thin to print without holes; using the minimum 0.8 mm.',
      'Floor thickness 0.2 mm is too thin to print without holes; using the minimum 0.8 mm.',
    ];
    const issues = [{ severity: 'error' as const, kind: 'too-deep' as const, toolIds: ['aaaa-1'], message: 'x' }];
    const out = humanizeWarnings(warnings, tools, issues);
    expect(out).toEqual([
      'The pocket of "Pliers" lies entirely outside the bin; cutout skipped.',
      'Floor thickness 0.2 mm is too thin to print without holes; using the minimum 0.8 mm.',
    ]);
    // without the layout issue the clamp warnings stay, by name and without the uuid
    const all = humanizeWarnings(warnings, tools, []);
    expect(all[0]).toMatch(/^The pocket of "Wrench" is 8 mm deep/);
    expect(all[1]).toMatch(/^A finger cutout of "Wrench"/);
    expect(all.join(' ')).not.toMatch(/aaaa-1|bbbb-2/);
  });

  it('names tools wherever a message mentions their id, and settings as the UI labels them', () => {
    const out = humanizeWarnings(
      [
        "Tool aaaa-1 crosses the seam between bin-1of2 and bin-2of2: it is split there. Move it away from the seam or use seams 'avoid-cutouts'.",
        'The pocket of tool bbbb-2 and tool unknown-id-9 overlap.',
        'Tool storage is fine.', // "storage" is no id of a tool: untouched
      ],
      tools,
    );
    expect(out[0]).toBe('"Wrench" crosses the seam between bin piece 1 of 2 and bin piece 2 of 2: it is split there. Move it away from the seam or use the "Avoid pockets" seam setting.');
    expect(out[1]).toBe('The pocket of "Pliers" and tool unknown-id-9 overlap.');
    expect(out[2]).toBe('Tool storage is fine.');
  });

  it('real planner output for a too-shallow bin mentions no ids', () => {
    const { tools: placed, bin } = arrangeAndFit(demoTools(), emptyProject().bin);
    const shallow = { ...bin, heightUnits: 1 };
    const d = derive(placed, shallow);
    expect(d.plan!.warnings.length).toBeGreaterThan(0);
    const out = humanizeWarnings(d.plan!.warnings, placed, d.issues);
    for (const w of out) expect(w).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(d.issues.some((i) => i.kind === 'too-deep')).toBe(true);
    expect(out.filter((w) => /depth clamped/.test(w))).toEqual([]);
  });
});
