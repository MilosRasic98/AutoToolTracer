/**
 * Regression tests for the UI / state glue (see also tests/review/stage2-ui.review.test.ts):
 * regions always inside the grid, what the canvas shows of a regular bin, the
 * array limits shared by loader and editor, orphan features and ids on load, the hole size list,
 * attaching a staggered array to a flipped tool, and the small item actions. Node-only.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { centroid } from '@/core/geometry2d';
import { defaultBinSpec, defaultHoleArrayFeature, defaultRecessFeature, defaultSlotArrayFeature, emptyProject } from '@/core/defaults';
import type { Feature, GridRegion, HoleArrayFeature, Project, SlotArrayFeature, ToolItem } from '@/core/types';
import { validateRegions } from '@/gridfinity';
import { featureBinGeom, featureLocalGeom, MAX_FEATURE_COLUMNS, MAX_FEATURE_ROWS, MAX_SLOTS } from '@/layout';
import { applySyncPatch, autoArrangeAll, demoTools, patchBin, patchProject, setPlacement, unplaceTool } from './actions';
import { deriveProject } from './derived';
import { featureBinPosition } from './featureGeometry';
import { addFeature, attachFeature, detachFeature, duplicateFeature, setFeatureFields } from './features';
import { flipSelected } from './items';
import { MAX_FEATURE_CUTS } from './limits';
import { parseSizeList, rangeSizes } from './numberInput';
import { normalizeProject } from './projectSchema';
import { addRegion, binPieceLayout } from './regions';
import { getProject, useProjectStore } from './store';
import { useUi } from './ui';

const s = () => useProjectStore.getState();
const feature = (id: string): Feature => getProject().features.find((f) => f.id === id)!;
const binParams = { compartmentsX: 3, compartmentsY: 1, wallMm: 1.2, dividerMm: 1.2, floorTopMm: 7, labelTab: false, labelTabDepthMm: 10 };

function load(patch: Partial<Project>): Project {
  s().replace({ ...emptyProject(), ...patch });
  useUi.getState().select(null);
  return getProject();
}

function placedTools(): ToolItem[] {
  return demoTools().map((t, i) => ({ ...t, placement: { x: 60 + i * 80, y: 60, rotationDeg: 0, flipped: false } }));
}

function loadDrawer(extra: Partial<Project> = {}): ToolItem[] {
  load({ kind: 'drawer', tools: placedTools(), bin: { ...defaultBinSpec(), unitsX: 10, unitsY: 7, heightUnits: 3 }, ...extra });
  return getProject().tools;
}

const inGrid = (p: Project) => p.regions.every((r) => r.cell.i0 >= 0 && r.cell.j0 >= 0 && r.cell.i0 + r.cell.nx <= p.bin.unitsX && r.cell.j0 + r.cell.ny <= p.bin.unitsY);

beforeEach(() => {
  load({});
});

describe('regions stay inside the grid, whatever changes it', () => {
  it('auto-arrange of a single holder, a sync patch and switching to a drawer all clip the regions', () => {
    loadDrawer();
    const a = addRegion('bin', { i0: 7, j0: 4, nx: 3, ny: 3 })!;
    addRegion('empty', { i0: 0, j0: 6, nx: 2, ny: 1 });
    patchProject({ kind: 'single' });
    autoArrangeAll(); // a single holder is resized to its tools
    expect(getProject().bin.unitsX).toBeLessThan(10);
    expect(inGrid(getProject())).toBe(true);
    patchProject({ kind: 'drawer' });
    expect(inGrid(getProject())).toBe(true);

    // a detection result that resizes the grid (as a first detection does)
    patchBin({ unitsX: 10, unitsY: 7 });
    s().update((p) => applySyncPatch(p, { photoId: 'x', tools: new Map(), removed: new Set(), created: [], bin: { unitsX: 8, unitsY: 5 } }));
    expect(inGrid(getProject())).toBe(true);
    expect(getProject().regions.find((r) => r.id === a)?.cell.i0 ?? 0).toBeLessThan(8);

    // a project that comes in with a region past the grid (an older file put straight into the store)
    load({ kind: 'single', bin: { ...defaultBinSpec(), unitsX: 3, unitsY: 3 }, regions: [{ id: 'r', name: 'R', kind: 'empty', cell: { i0: 2, j0: 0, nx: 3, ny: 1 } }] });
    patchProject({ kind: 'drawer' });
    expect(getProject().regions[0]!.cell).toEqual({ i0: 2, j0: 0, nx: 1, ny: 1 });
  });

  it('a loaded file gets the planner\'s regions: clipped to the grid, overlapping and outside ones dropped', () => {
    const regions: GridRegion[] = [
      { id: 'a', name: 'A', kind: 'bin', cell: { i0: 3, j0: 0, nx: 4, ny: 2 }, bin: binParams }, // sticks out: clipped to 2 x 2
      { id: 'b', name: 'B', kind: 'empty', cell: { i0: 4, j0: 1, nx: 1, ny: 1 } }, // overlaps A: dropped
      { id: 'c', name: 'C', kind: 'empty', cell: { i0: 9, j0: 0, nx: 1, ny: 1 } }, // entirely outside: dropped
      { id: 'd', name: 'D', kind: 'empty', cell: { i0: 0, j0: 3, nx: 2, ny: 1 } },
    ];
    const p = normalizeProject({ ...emptyProject(), kind: 'drawer', bin: { ...defaultBinSpec(), unitsX: 5, unitsY: 4 }, regions });
    expect(p.regions.map((r) => [r.id, r.cell])).toEqual([
      ['a', { i0: 3, j0: 0, nx: 2, ny: 2 }],
      ['d', { i0: 0, j0: 3, nx: 2, ny: 1 }],
    ]);
    expect(p.regions).toEqual(validateRegions(p.regions, 5, 4)); // nothing left for the planner to change
  });
});

describe('a regular bin shows the compartments the planner builds', () => {
  it('split pieces of a clipped region share the compartments out of the region the planner built', () => {
    // a 3-cell region with 3 compartments, clipped to 2 cells and split into two 1-cell pieces
    const project: Project = {
      ...emptyProject(),
      kind: 'drawer',
      tools: placedTools().slice(0, 1),
      bin: { ...defaultBinSpec(), unitsX: 9, unitsY: 7, heightUnits: 3, maxPieceUnitsX: 1 },
      regions: [{ id: 'r1', name: 'Screws', kind: 'bin', cell: { i0: 7, j0: 5, nx: 3, ny: 1 }, bin: binParams }],
    };
    const d = deriveProject(project);
    const mine = d.plan!.pieces.filter((p) => p.regionId === 'r1');
    expect(mine.map((p) => p.cell.nx)).toEqual([1, 1]);
    for (const piece of mine) {
      const layout = binPieceLayout(piece, project.regions[0]!, project.bin, d.plan!.heightMm, mine);
      const cut = piece.ops.filter((op) => op.mode === 'cut' && op.type === 'prism' && op.z1 > d.plan!.heightMm && op.profile.kind === 'roundedRect' && op.profile.w < 40).length;
      expect(layout.rects.length, 'compartments shown = compartments cut').toBe(cut);
      expect(layout.params.compartmentsX).toBe(2); // round(3 * 1 / 2), not round(3 * 1 / 3)
    }
  });
});

describe('array limits: the loader and the editor keep to what the geometry cuts', () => {
  it('rows, holes per row and slots are clamped to the geometry limits on load', () => {
    const raw = {
      ...emptyProject(),
      features: [
        { ...defaultHoleArrayFeature(), id: 'h', sizesMm: [3], rows: 150 },
        { ...defaultHoleArrayFeature(), id: 'w', sizesMm: Array(300).fill(2), rows: 1 },
        { ...defaultSlotArrayFeature(), id: 's', count: 500 },
      ],
    };
    const [h, w, sl] = normalizeProject(raw).features as [HoleArrayFeature, HoleArrayFeature, SlotArrayFeature];
    expect(h.rows).toBe(MAX_FEATURE_ROWS);
    expect(w.sizesMm.length).toBe(MAX_FEATURE_COLUMNS);
    expect(sl.count).toBe(MAX_SLOTS);
    for (const f of [h, w, sl]) {
      const shown = f.kind === 'holes' ? f.sizesMm.length * f.rows : f.count;
      expect(featureLocalGeom(f).cuts.length).toBe(shown);
    }
  });

  it(`at most ${MAX_FEATURE_CUTS} cuts per feature, in an edit and in a file; the array keeps its columns`, () => {
    load({ bin: { ...defaultBinSpec(), unitsX: 20, unitsY: 20 } });
    const id = addFeature({ ...defaultHoleArrayFeature(), sizesMm: [3], rows: 1 });
    setFeatureFields(id, { sizesMm: Array(200).fill(2), rows: 100 });
    const f = feature(id) as HoleArrayFeature;
    expect(f.sizesMm.length).toBe(200);
    expect(f.rows).toBe(10);
    expect(featureLocalGeom(f).cuts.length).toBe(MAX_FEATURE_CUTS);
    const loaded = normalizeProject({ ...emptyProject(), features: [{ ...f, sizesMm: Array(150).fill(2), rows: 100 }] }).features[0] as HoleArrayFeature;
    expect(loaded.sizesMm.length * loaded.rows).toBeLessThanOrEqual(MAX_FEATURE_CUTS);
    expect(loaded.rows).toBe(13);
  });

  it('an edit with any non-finite number changes nothing (also inside the size list)', () => {
    const id = addFeature({ ...defaultHoleArrayFeature(), sizesMm: [3, 4], rows: 2 });
    const before = feature(id);
    setFeatureFields(id, { sizesMm: [3, Number.POSITIVE_INFINITY], rows: 3 });
    setFeatureFields(id, { x: Number.NaN });
    setFeatureFields(id, { depthMm: Number.NEGATIVE_INFINITY });
    expect(feature(id)).toEqual(before);
  });
});

describe('loading features: orphans and ids', () => {
  it('a feature whose tool is not in the file is kept as a free one at its stored numbers', () => {
    const tool = placedTools()[0]!;
    const label = { ...defaultRecessFeature('label'), id: 'l', x: 12, y: -30, rotationDeg: 15 };
    const p = normalizeProject({ ...emptyProject(), tools: [tool], features: [{ ...label, parentToolId: 'gone' }, { ...label, id: 'k', parentToolId: tool.id }] });
    expect(p.features[0]).toMatchObject({ id: 'l', x: 12, y: -30, rotationDeg: 15 });
    expect(p.features[0]!.parentToolId).toBeUndefined();
    expect(p.features[1]!.parentToolId).toBe(tool.id); // a real parent stays
  });

  it('an id used by another kind of item is replaced; tools keep theirs', () => {
    const tool = placedTools()[0]!;
    const p = normalizeProject({
      ...emptyProject(),
      kind: 'drawer',
      tools: [tool],
      features: [{ ...defaultRecessFeature('label'), id: tool.id, x: 0, y: 0 }],
      regions: [
        { id: tool.id, name: 'A', kind: 'empty', cell: { i0: 0, j0: 0, nx: 1, ny: 1 } },
        { id: 'r', name: 'B', kind: 'empty', cell: { i0: 1, j0: 0, nx: 1, ny: 1 } },
      ],
    });
    const ids = [...p.tools, ...p.features, ...p.regions].map((x) => x.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(p.tools[0]!.id).toBe(tool.id);
    expect(p.regions[1]!.id).toBe('r');
  });
});

describe('hole size list', () => {
  it('commas separate values, unless semicolons, spaces or new lines do: then a comma is a decimal comma', () => {
    expect(parseSizeList('1, 1.5, 2')).toEqual([1, 1.5, 2]);
    expect(parseSizeList('1,1.5,2')).toEqual([1, 1.5, 2]);
    expect(parseSizeList('2,5; 3,5')).toEqual([2.5, 3.5]);
    expect(parseSizeList('2,5 3,5')).toEqual([2.5, 3.5]);
    expect(parseSizeList('2,5\n3,5\n4')).toEqual([2.5, 3.5, 4]);
    expect(parseSizeList('2; 3.5; 4')).toEqual([2, 3.5, 4]);
    expect(parseSizeList('2 3 4')).toEqual([2, 3, 4]);
    expect(parseSizeList('x, -1, 0, 3')).toEqual([3]);
  });

  it('the generator says when it stops short', () => {
    expect(rangeSizes(1, 10, 0.5)).toEqual({ sizes: Array.from({ length: 19 }, (_, i) => 1 + i * 0.5), truncated: false });
    const long = rangeSizes(1, 100, 0.1);
    expect(long.sizes.length).toBe(200);
    expect(long.truncated).toBe(true);
    expect(rangeSizes(1, 1 + 199 * 0.5, 0.5).truncated).toBe(false); // exactly 200
    expect(rangeSizes(5, 1, 1)).toEqual({ sizes: [], truncated: false });
  });
});

describe('a staggered array on a flipped tool (store actions)', () => {
  it('attaching and detaching leave every hole exactly where it was', () => {
    const tools = loadDrawer();
    setPlacement(tools[1]!.id, { x: 150, y: 150, rotationDeg: 33, flipped: true });
    const id = addFeature({ ...defaultHoleArrayFeature(), sizesMm: [6, 6, 6], rows: 3, stagger: true, rotationDeg: 10 });
    const holes = () => featureBinGeom(feature(id), getProject().tools).swept.map((p) => centroid(p.outer));
    const before = holes();
    expect(attachFeature(id, tools[1]!.id)).toBe(true);
    const attached = holes();
    detachFeature(id);
    const after = holes();
    for (const now of [attached, after]) {
      expect(now.length).toBe(before.length);
      before.forEach((c) => expect(Math.min(...now.map((v) => Math.hypot(v.x - c.x, v.y - c.y))), 'hole moved').toBeLessThan(1e-3));
    }
    expect((feature(id) as HoleArrayFeature).staggerPhase).toBeUndefined(); // as it started
  });
});

describe('small item actions', () => {
  it('a duplicate of an attached feature is offset on the bin (right and down), not in the tool frame', () => {
    const tools = loadDrawer();
    setPlacement(tools[1]!.id, { x: 200, y: 150, rotationDeg: 90, flipped: true });
    const id = addFeature(defaultRecessFeature('label'), { attachTo: tools[1]!.id, localAt: { x: 5, y: -20 } });
    const copy = duplicateFeature(id)!;
    const a = featureBinPosition(feature(id), getProject().tools)!;
    const b = featureBinPosition(feature(copy), getProject().tools)!;
    expect(feature(copy).parentToolId).toBe(tools[1]!.id);
    expect(b.x - a.x).toBeCloseTo(8, 2);
    expect(b.y - a.y).toBeCloseTo(-8, 2);
  });

  it('detaching from a tool in the tray says where the feature went', () => {
    const tools = loadDrawer();
    const id = addFeature(defaultRecessFeature('label'), { attachTo: tools[0]!.id });
    unplaceTool(tools[0]!.id);
    detachFeature(id);
    expect(feature(id).parentToolId).toBeUndefined();
    const toasts = useUi.getState().toasts;
    expect(toasts[toasts.length - 1]!.text).toMatch(/middle.*tray/);
  });

  it('flip reports success only for a tool', () => {
    const tools = loadDrawer();
    const id = addFeature(defaultRecessFeature('label'));
    useUi.getState().select({ kind: 'feature', id });
    expect(flipSelected()).toBe(false);
    useUi.getState().select({ kind: 'tool', id: tools[0]!.id });
    expect(flipSelected()).toBe(true);
    expect(getProject().tools[0]!.placement!.flipped).toBe(true);
  });
});
