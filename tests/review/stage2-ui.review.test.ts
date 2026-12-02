/**
 * Regression tests for the UI / state glue (features, regions, item ops). The "experiment" tests
 * check related behaviour that was found to be sound.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { centroid } from '@/core/geometry2d';
import { defaultBinSpec, defaultHoleArrayFeature, emptyProject } from '@/core/defaults';
import type { Feature, HoleArrayFeature, Project, ToolItem } from '@/core/types';
import { featureBinGeom, featureLocalGeom } from '@/layout';
import { applySyncPatch, demoTools, fitBinNow, flipTool, patchProject, setPlacement, unplaceTool } from '@/state/actions';
import { deriveProject } from '@/state/derived';
import { attachedPose, detachedPose } from '@/state/featureGeometry';
import { addFeature, addLabelForTool, setFeatureFields } from '@/state/features';
import { normalizeProject } from '@/state/projectSchema';
import { addRegion, binPieceLayout } from '@/state/regions';
import { MAX_FEATURE_CUTS } from '@/state/limits';
import { getProject, useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';

const s = () => useProjectStore.getState();
const feature = (id: string): Feature => getProject().features.find((f) => f.id === id)!;

function load(patch: Partial<Project>): Project {
  s().replace({ ...emptyProject(), ...patch });
  useUi.getState().select(null);
  return getProject();
}

function loadDrawer(extra: Partial<Project> = {}): ToolItem[] {
  const tools = demoTools().map((t, i) => ({ ...t, placement: { x: 60 + i * 80, y: 60, rotationDeg: 0, flipped: false } }));
  load({ kind: 'drawer', tools, bin: { ...defaultBinSpec(), unitsX: 10, unitsY: 7, heightUnits: 3 }, ...extra });
  return getProject().tools;
}

beforeEach(() => {
  load({});
});

describe('regions and the grid', () => {
  it('a drawer region stays inside the (now smaller) grid after a trip through "single holder" + Fit bin', () => {
    loadDrawer();
    const id = addRegion('bin', { i0: 7, j0: 4, nx: 3, ny: 3 })!;
    patchProject({ kind: 'single' });
    fitBinNow(); // or Auto-arrange: both resize a single holder without clipRegionsToGrid
    patchProject({ kind: 'drawer' });
    const p = getProject();
    const r = p.regions.find((x) => x.id === id);
    // patchBin clips regions to the grid; every other path that changes the grid must do so too
    if (r) {
      expect(r.cell.i0 + r.cell.nx, `grid ${p.bin.unitsX} wide`).toBeLessThanOrEqual(p.bin.unitsX);
      expect(r.cell.j0 + r.cell.ny, `grid ${p.bin.unitsY} tall`).toBeLessThanOrEqual(p.bin.unitsY);
    }
  });

  it('for a region the planner had to clip, the canvas / inspector show the compartments that are printed', () => {
    // a region that sticks out of the grid (the round trip above, or a loaded file): 3 x 1 cells
    // with 3 compartments, of which 2 cells are inside a 9-wide grid
    const tools = demoTools().map((t, i) => ({ ...t, placement: { x: 60 + i * 80, y: 60, rotationDeg: 0, flipped: false } }));
    const p = normalizeProject({
      ...emptyProject(),
      kind: 'drawer',
      tools,
      bin: { ...defaultBinSpec(), unitsX: 9, unitsY: 7, heightUnits: 3 },
      regions: [{ id: 'r1', name: 'Screws', kind: 'bin', cell: { i0: 7, j0: 5, nx: 3, ny: 1 }, bin: { compartmentsX: 3, compartmentsY: 1, wallMm: 1.2, dividerMm: 1.2, floorTopMm: 7, labelTab: false, labelTabDepthMm: 10 } }],
    });
    s().replace(p);
    const d = deriveProject(getProject());
    const piece = d.plan!.pieces.find((x) => x.kind === 'bin')!;
    expect(piece.cell.nx).toBe(2); // the planner built the clipped 2 x 1 bin, with r.bin as stored (n = 1: no split)
    const stored = getProject().regions[0]!;
    const shown = binPieceLayout(piece, stored, getProject().bin, d.plan!.heightMm);
    // the planner sanitises {compartmentsX: 3} for a 2-cell bin: 3 fit, nothing to change
    const planned = binPieceLayout(piece, { ...stored, cell: piece.cell }, getProject().bin, d.plan!.heightMm);
    expect(shown.params.compartmentsX, 'canvas / inspector').toBe(planned.params.compartmentsX);
  });
});

describe('features: what is shown vs what is cut', () => {
  it('a hole array with more than 100 rows (allowed by the loader and patchFeature) shows only the holes that are cut', () => {
    load({});
    const id = addFeature({ ...defaultHoleArrayFeature(), sizesMm: [3], rows: 1 });
    setFeatureFields(id, { rows: 150 });
    const f = feature(id) as HoleArrayFeature;
    // FeatureInspector "Result": `${sizes} × ${rows} = ...` reads f.rows
    const shown = f.sizesMm.length * f.rows;
    const cut = featureLocalGeom(f).cuts.length;
    expect(cut, `inspector says ${shown}`).toBe(shown);
  });

  it('an edit with a non-finite rotation is rejected: the feature keeps its rotation', () => {
    load({});
    const id = addFeature({ ...defaultHoleArrayFeature(), rotationDeg: 30 });
    setFeatureFields(id, { rotationDeg: Number.NaN });
    expect(feature(id).rotationDeg).toBe(30);
  });

  it('experiment: a staggered array attached to a FLIPPED tool keeps every hole (fixed: staggerPhase is mirrored)', () => {
    const tools = loadDrawer();
    const parent = { ...tools[1]!, placement: { x: 150, y: 150, rotationDeg: 33, flipped: true } };
    const free: HoleArrayFeature = { ...defaultHoleArrayFeature(), id: 'h', x: 150, y: 200, rotationDeg: 10, sizesMm: [6, 6, 6], rows: 3, stagger: true };
    const att = attachedPose(free, parent)!;
    const cen = (g: ReturnType<typeof featureBinGeom>) => g.swept.map((p) => centroid(p.outer)).map((c) => ({ cx: c.x, cy: c.y }));
    const a = cen(featureBinGeom(free, []));
    const b = cen(featureBinGeom(att, [parent]));
    const key = (v: { cx: number; cy: number }) => `${v.cx.toFixed(2)},${v.cy.toFixed(2)}`;
    const moved = b.filter((v) => !a.some((u) => key(u) === key(v))).length;
    // before the fix 3 of 9 holes (one row) were half a pitch over after attaching
    expect(moved).toBe(0);
    // and detaching again gives the original back
    const back = detachedPose(att, parent, { x: 0, y: 0 });
    expect(back.x).toBeCloseTo(free.x, 2);
  });

  it('experiment: a label on a tool in the tray is neither cut nor reported; it comes back with the tool', () => {
    const tools = loadDrawer();
    const id = addLabelForTool(tools[0]!.id)!;
    unplaceTool(tools[0]!.id);
    const d = deriveProject(getProject());
    expect(d.cutouts.some((c) => c.toolId === id)).toBe(false);
    expect(d.issues.filter((i) => i.toolIds.includes(id))).toEqual([]);
    flipTool(tools[0]!.id); // no placement: nothing
    setPlacement(tools[0]!.id, { x: 100, y: 100, rotationDeg: 90, flipped: true });
    expect(deriveProject(getProject()).cutouts.some((c) => c.toolId === id)).toBe(true);
  });

  it('experiment: a corrected coin rescales the tool frame and the attached label goes along', () => {
    const tools = loadDrawer();
    const t = tools[0]!;
    const id = addLabelForTool(t.id)!;
    const before = feature(id);
    const k = 1.1;
    const px = t.pxToLocal;
    const next = [px[0] * k, px[1] * k, px[2] * k, px[3] * k, px[4] * k, px[5] * k] as typeof px;
    s().update((p) => applySyncPatch(p, { photoId: t.photoId, tools: new Map([[t.id, { pxToLocal: next }]]), removed: new Set(), created: [] }));
    expect(feature(id).x).toBeCloseTo(before.x * k, 2);
    expect(feature(id).y).toBeCloseTo(before.y * k, 2);
  });

  it('experiment: the largest array the inspector accepts (200 per row x 100 rows asked; capped at MAX_FEATURE_CUTS)', () => {
    load({ bin: { ...defaultBinSpec(), unitsX: 20, unitsY: 20 } });
    const id = addFeature({ ...defaultHoleArrayFeature(), sizesMm: [3], rows: 1 });
    const t0 = performance.now();
    setFeatureFields(id, { sizesMm: Array(200).fill(2), rows: 100 });
    const t1 = performance.now();
    const d = deriveProject(getProject());
    const t2 = performance.now();
    // eslint-disable-next-line no-console
    console.log(`200 x 100 holes asked: edit ${(t1 - t0).toFixed(0)} ms, derive ${(t2 - t1).toFixed(0)} ms, cutouts ${d.cutouts.length}`);
    // before the fix all 20000 were built (derive about 770 ms on every pointer move)
    expect(d.cutouts.length).toBe(MAX_FEATURE_CUTS);
  }, 120000);
});
