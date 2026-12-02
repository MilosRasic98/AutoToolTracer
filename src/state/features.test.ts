/**
 * Features (label spots, trays, hole and slot arrays) and drawer regions (regular bins, empty
 * areas) as items of the project: adding, editing and deleting them through the item actions and
 * the undo history, attaching to / detaching from a tool without moving the cuts (also on a
 * flipped tool), the rules for drawing regions, the vault round trip with attached features, and
 * export assembly with regular bins. Node-only.
 */
import { strFromU8, unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultBinSpec, defaultHoleArrayFeature, defaultProjectDefaults, defaultRecessFeature, defaultSlotArrayFeature, emptyProject } from '@/core/defaults';
import { featurePresetById, FEATURE_PRESETS } from '@/core/featurePresets';
import { bbox, centroid } from '@/core/geometry2d';
import type { BinPiece, Feature, GridRegion, HoleArrayFeature, MeshData, Poly, Project, ToolItem, Vec2 } from '@/core/types';
import { buildBinPlan, compartmentSize } from '@/gridfinity';
import { collectCutouts, featureBinGeom, MAX_FEATURE_ROWS, MAX_TILT_DEG } from '@/layout';
import { arrangeAndFit, autoArrangeAll, deleteTool, demoTools, duplicateTool, flipTool, patchBin, patchProject, rotateTool, setPlacement, setSizeCorrection } from './actions';
import { derive, deriveProject } from './derived';
import { assembleMeshExports, pieceDisplayName, pieceKindLabel } from './exportFiles';
import { activeRegions, attachedFeatures, attachedPose, detachedPose, featureBinPosition, featureFootprintSize, findFreeSpot, obstacleBoxes, placeNewFeature } from './featureGeometry';
import {
  addFeature,
  addFeatureFromPreset,
  addLabelForTool,
  attachFeature,
  blankFeature,
  deleteFeature,
  detachFeature,
  duplicateFeature,
  patchFeature,
  renameFeature,
  rotateFeature,
  setFeatureBinPosition,
  setFeatureFields,
} from './features';
import { setImageDecoder } from './imageCache';
import { duplicateSelected, itemOps, moveItemTo, nudgeSelected, refForId, removeSelected, rotateSelected } from './items';
import { memoryStore, setEphemeralSession, setStorageBackend, storageIdle } from './kv';
import { createProject, initLibrary, layoutThumb, metaOf, resetLibraryForTests } from './library';
import { humanizeSeamNote, humanizeWarnings } from './messages';
import { normalizeProject } from './projectSchema';
import {
  addRegion,
  binPieceLayout,
  cellRectFromPoints,
  clipRegionsToGrid,
  deleteRegion,
  moveRegion,
  nextRegionName,
  patchRegionBin,
  regionCellValid,
  renameRegion,
  resizedCell,
  setRegionCell,
  setRegionKind,
} from './regions';
import { getProject, useProjectStore } from './store';
import { useUi } from './ui';
import { entryFromTool, featuresFromEntry, loadVault, normalizeVaultEntry, packVaultFile, resetVaultForTests, unpackVaultFile, useVault } from './vault';
import { addVaultEntriesToProject, saveToolToVault, updateVaultEntryFromTool, vaultLink } from './vaultActions';

const s = () => useProjectStore.getState();
const ui = () => useUi.getState();
const feature = (id: string): Feature => getProject().features.find((f) => f.id === id)!;
const tool = (id: string): ToolItem => getProject().tools.find((t) => t.id === id)!;
const region = (id: string): GridRegion => getProject().regions.find((r) => r.id === id)!;

function load(patch: Partial<Project>): Project {
  s().replace({ ...emptyProject(), ...patch });
  ui().select(null);
  return getProject();
}

/** A drawer 10 x 7 with the four demo tools placed in its lower half. */
function loadDrawer(extra: Partial<Project> = {}): ToolItem[] {
  const tools = demoTools().map((t, i) => ({ ...t, placement: { x: 60 + i * 80, y: 60, rotationDeg: 0, flipped: false } }));
  load({ kind: 'drawer', tools, bin: { ...defaultBinSpec(), unitsX: 10, unitsY: 7, heightUnits: 3 }, ...extra });
  return getProject().tools;
}

/** The feature's cuts as plan-view polygons, in a canonical order, for "did anything move?". */
function cutShapes(f: Feature, tools: readonly ToolItem[]): { c: Vec2; w: number; h: number; depth: number }[] {
  const g = featureBinGeom(f, tools);
  return g.swept
    .map((p: Poly, i) => {
      const b = bbox(p.outer);
      return { c: centroid(p.outer), w: b.w, h: b.h, depth: g.cuts[i]!.depthMm };
    })
    .sort((a, b) => a.c.x - b.c.x || a.c.y - b.c.y);
}

function expectSameCuts(a: ReturnType<typeof cutShapes>, b: ReturnType<typeof cutShapes>, tol = 2e-3): void {
  expect(b.length).toBe(a.length);
  a.forEach((x, i) => {
    const y = b[i]!;
    expect(Math.hypot(x.c.x - y.c.x, x.c.y - y.c.y), `cut ${i} moved`).toBeLessThan(tol);
    expect(Math.abs(x.w - y.w)).toBeLessThan(tol);
    expect(Math.abs(x.h - y.h)).toBeLessThan(tol);
    expect(x.depth).toBeCloseTo(y.depth, 9);
  });
}

beforeEach(() => {
  load({});
});

// ------------------------------------------------------------------------------------------
describe('adding features', () => {
  it('a new feature lands on a free spot inside the bin, is selected, and is one undo step', () => {
    const tools = loadDrawer();
    const steps = s().history.past.length;
    const id = addFeature(blankFeature('tray'));
    const f = feature(id);
    expect(s().history.past.length).toBe(steps + 1);
    expect(ui().selection).toEqual({ kind: 'feature', id });
    expect(ui().view).toBe('workbench');
    expect(f.parentToolId).toBeUndefined();
    // inside the drawer, clear of every tool
    const d = deriveProject(getProject());
    expect(d.issues.filter((i) => i.toolIds.includes(id))).toEqual([]);
    const fp = bbox(featureBinGeom(f, tools).footprint.flatMap((p) => p.outer));
    expect(fp.minX).toBeGreaterThan(0);
    expect(fp.maxX).toBeLessThan(420);
    // a second one of the same kind does not land on the first, and gets its own name
    const id2 = addFeature(blankFeature('tray'));
    expect(feature(id2).name).toBe('Tray 2');
    expect(deriveProject(getProject()).issues.filter((i) => i.toolIds.includes(id2))).toEqual([]);
    expect(feature(id2).x === f.x && feature(id2).y === f.y).toBe(false);
    s().undo();
    s().undo();
    expect(getProject().features).toEqual([]);
  });

  it('presets make ready features; an unknown preset makes nothing', () => {
    loadDrawer();
    const id = addFeatureFromPreset('bits-hex-1-4-leaning')!;
    const f = feature(id) as HoleArrayFeature;
    expect(f.kind).toBe('holes');
    expect(f.presetId).toBe('bits-hex-1-4-leaning');
    expect(f.tiltDeg).toBe(25);
    expect(f.sizesMm.length).toBe(8);
    expect(addFeatureFromPreset('no-such-preset')).toBeNull();
    // every preset in the catalogue survives being added (limits, loader rules)
    for (const preset of FEATURE_PRESETS) {
      const pid = addFeatureFromPreset(preset.id)!;
      const made = feature(pid);
      expect(made.kind, preset.id).toBe(preset.make().kind);
      expect((made as { presetId?: string }).presetId, preset.id).toBe(preset.id);
      expect(featureBinGeom(made, getProject().tools).cuts.length, preset.id).toBeGreaterThan(0);
      deleteFeature(pid);
    }
    expect(featurePresetById('label-tape-12')!.make().kind).toBe('recess');
  });

  it('a single holder with no room grows by a unit for the new item; a full drawer says so instead', () => {
    // a tight single holder: one tool, bin fitted to it
    const fitted = arrangeAndFit(demoTools().slice(0, 1), defaultBinSpec());
    load({ tools: fitted.tools, bin: fitted.bin });
    const before = { ...getProject().bin };
    const tray = { ...blankFeature('tray'), widthMm: 70, heightMm: 60 } as Feature;
    expect(findFreeSpot(featureFootprintSize(tray), before, obstacleBoxes(getProject()))).toBeNull();
    const id = addFeature(tray);
    const bin = getProject().bin;
    expect(bin.unitsX * bin.unitsY).toBeGreaterThan(before.unitsX * before.unitsY);
    expect(deriveProject(getProject()).issues.filter((i) => i.toolIds.includes(id) && i.severity === 'error')).toEqual([]);
    expect(tool(fitted.tools[0]!.id).placement).toEqual(fitted.tools[0]!.placement); // nothing else moved
    s().undo(); // the item and the growth are one step
    expect(getProject().bin).toEqual(before);
    expect(getProject().features).toEqual([]);

    // a drawer is not resized: the item goes to the middle and the result says "crowded"
    load({ kind: 'drawer', bin: { ...defaultBinSpec(), unitsX: 1, unitsY: 1, heightUnits: 3 } });
    const placed = placeNewFeature(getProject(), tray);
    expect(placed.crowded).toBe(true);
    expect(placed.units).toBeUndefined();
    addFeature(tray);
    expect([getProject().bin.unitsX, getProject().bin.unitsY]).toEqual([1, 1]);
  });
});

// ------------------------------------------------------------------------------------------
describe('editing features through the item actions and the history', () => {
  it('rotate, nudge, duplicate and delete work on a selected feature like on a tool', () => {
    loadDrawer();
    const id = addFeature(blankFeature('holes'));
    const f0 = feature(id);
    expect(rotateSelected(1)).toBe(true);
    expect(rotateSelected(0.1)).toBe(true);
    expect(feature(id).rotationDeg).toBe(1.1);
    expect(rotateSelected(90)).toBe(true);
    expect(feature(id).rotationDeg).toBe(91.1);
    expect(nudgeSelected(1, -0.1)).toBe(true);
    expect([feature(id).x, feature(id).y]).toEqual([Math.round((f0.x + 1) * 1000) / 1000, Math.round((f0.y - 0.1) * 1000) / 1000]);
    moveItemTo({ kind: 'feature', id }, { x: 200, y: 250 });
    expect([feature(id).x, feature(id).y]).toEqual([200, 250]);
    expect(itemOps('feature').position(getProject(), id)).toEqual({ x: 200, y: 250 });
    expect(refForId(getProject(), id)).toEqual({ kind: 'feature', id });
    const copy = duplicateSelected()!;
    expect(ui().selection).toEqual({ kind: 'feature', id: copy });
    expect(feature(copy).name).toBe(`${f0.name} copy`);
    expect(feature(copy).id).not.toBe(id);
    expect(removeSelected()).toBe(true);
    expect(getProject().features.map((f) => f.id)).toEqual([id]);
    expect(ui().selection).toBeNull();
    s().undo(); // the delete
    expect(getProject().features.length).toBe(2);
    s().undo(); // the duplicate
    s().undo(); // the move
    expect([feature(id).x, feature(id).y]).not.toEqual([200, 250]);
  });

  it('edits stay within the limits; a lean stops at 45 degrees; a steeper stored lean is not rewritten by other edits', () => {
    loadDrawer();
    const id = addFeature(blankFeature('holes'));
    setFeatureFields(id, { gapMm: Number.NaN, rows: 3 }); // not a number: the whole edit is refused
    expect(feature(id)).toMatchObject({ gapMm: defaultHoleArrayFeature().gapMm, rows: defaultHoleArrayFeature().rows });
    setFeatureFields(id, { rows: 9999, depthMm: -3, tiltDeg: 80, clearanceMm: 0.25 });
    const f = feature(id) as HoleArrayFeature;
    expect(f.rows).toBe(MAX_FEATURE_ROWS); // what the geometry cuts
    expect(f.depthMm).toBe(0.1);
    expect(f.tiltDeg).toBe(MAX_TILT_DEG); // the input path stops at the limit
    expect(f.clearanceMm).toBe(0.25);
    setFeatureFields(id, { sizesMm: [3, 'x', -1, 4, 5] });
    expect((feature(id) as HoleArrayFeature).sizesMm).toEqual([3, 4, 5]);
    setFeatureFields(id, { sizesMm: [] }); // a list that would leave nothing: refused, the old one stays
    expect((feature(id) as HoleArrayFeature).sizesMm).toEqual([3, 4, 5]);
    renameFeature(id, '  Drill   index ');
    expect(feature(id).name).toBe('Drill index');
    renameFeature(id, '   ');
    expect(feature(id).name).toBe('Drill index');

    // a project file with a 60 degree lean: kept on load (the check warns), and kept while other fields are edited
    const stored = normalizeProject({ ...JSON.parse(JSON.stringify(getProject())), features: [{ ...f, tiltDeg: 60 }] });
    expect((stored.features[0] as HoleArrayFeature).tiltDeg).toBe(60);
    s().replace(stored);
    expect(deriveProject(getProject()).issues.some((i) => i.kind === 'steep-lean')).toBe(true);
    setFeatureFields(id, { depthMm: 12 });
    expect((feature(id) as HoleArrayFeature).tiltDeg).toBe(60);
    setFeatureFields(id, { tiltDeg: 50 }); // touching the lean itself brings it to the limit
    expect((feature(id) as HoleArrayFeature).tiltDeg).toBe(MAX_TILT_DEG);
  });

  it('repeated edits of one field are one undo step; a recess keeps its corner radius possible', () => {
    loadDrawer();
    const id = addFeature(blankFeature('label'));
    const steps = s().history.past.length;
    for (const w of [41, 42, 43, 44]) setFeatureFields(id, { widthMm: w });
    expect(s().history.past.length).toBe(steps + 1);
    setFeatureFields(id, { heightMm: 6, cornerRadiusMm: 10 });
    expect((feature(id) as { cornerRadiusMm: number }).cornerRadiusMm).toBe(3);
    patchFeature(id, (f) => void ((f as { use: string }).use = 'nonsense'));
    expect((feature(id) as { use: string }).use).toBe('label'); // an invalid edit changes nothing
  });
});

// ------------------------------------------------------------------------------------------
describe('attaching a feature to a tool and detaching it', () => {
  const poses = [
    { name: 'plain', placement: { x: 150, y: 120, rotationDeg: 0, flipped: false } },
    { name: 'rotated', placement: { x: 150, y: 120, rotationDeg: 37.5, flipped: false } },
    { name: 'flipped', placement: { x: 150, y: 120, rotationDeg: 0, flipped: true } },
    { name: 'flipped and rotated', placement: { x: 150, y: 120, rotationDeg: -110, flipped: true } },
  ];
  const samples = (): Feature[] => [
    { ...defaultRecessFeature('label'), id: 'label', x: 120, y: 200, rotationDeg: 20 },
    { ...defaultSlotArrayFeature(), id: 'slots', x: 260, y: 210, rotationDeg: -35, tiltDeg: 20, rowDepthStepMm: 1 },
    { ...defaultHoleArrayFeature(), id: 'drills', x: 300, y: 90, rotationDeg: 65, shape: 'round', sizesMm: [2, 3, 4, 6, 8], tiltDeg: 25, rows: 2, rowDepthStepMm: 2 },
    // staggered: on a flipped tool the shifted rows swap (staggerPhase), so no hole moves
    { ...defaultHoleArrayFeature(), id: 'honeycomb', x: 200, y: 260, rotationDeg: 10, shape: 'hex', sizesMm: [6, 6, 6, 6], rows: 3, stagger: true },
    { ...defaultHoleArrayFeature(), id: 'honeycomb-1', x: 90, y: 60, rotationDeg: -80, shape: 'round', sizesMm: [5, 5, 5], rows: 4, stagger: true, staggerPhase: 1 },
  ];

  for (const pose of poses) {
    it(`nothing jumps: the cuts are in the same place after attaching and after detaching again (${pose.name} tool)`, () => {
      const parent: ToolItem = { ...demoTools()[1]!, placement: pose.placement };
      for (const free of samples()) {
        const before = cutShapes(free, [parent]);
        const attached = attachedPose(free, parent)!;
        expect(attached.parentToolId).toBe(parent.id);
        expectSameCuts(before, cutShapes(attached, [parent]));
        // the lean still points the same way on the bin
        const lean = (f: Feature) => featureBinGeom(f, [parent]).cuts.map((c) => c.bottomOffsetMm).filter(Boolean)[0];
        const l0 = lean(free);
        const l1 = lean(attached);
        if (l0 && l1) expect(Math.hypot(l0.x - l1.x, l0.y - l1.y)).toBeLessThan(1e-6);
        else expect(l1).toBeUndefined();
        const back = detachedPose(attached, parent, { x: 0, y: 0 });
        expect(back.parentToolId).toBeUndefined();
        expectSameCuts(before, cutShapes(back, [parent]));
        expect(back.x).toBeCloseTo(free.x, 2);
        expect(back.y).toBeCloseTo(free.y, 2);
        if (free.kind === 'holes') expect((back as HoleArrayFeature).sizesMm).toEqual(free.sizesMm); // mirrored twice: as before
        if (free.kind === 'holes') expect((back as HoleArrayFeature).staggerPhase).toBe(free.staggerPhase);
        if (free.kind === 'holes' && free.stagger) expect((attached as HoleArrayFeature).staggerPhase === 1).toBe(pose.placement.flipped !== (free.staggerPhase === 1));
      }
    });
  }

  it('on a flipped tool the column sizes run the other way in the stored feature, so each hole keeps its size', () => {
    const parent: ToolItem = { ...demoTools()[1]!, placement: { x: 150, y: 120, rotationDeg: 0, flipped: true } };
    const drills = samples()[2] as HoleArrayFeature;
    const attached = attachedPose(drills, parent)!;
    expect(attached.sizesMm).toEqual([8, 6, 4, 3, 2]);
    expect(attachedPose({ ...drills, sizesMm: [5, 5, 5] }, parent)!.sizesMm).toEqual([5, 5, 5]);
    // a tool in the tray has no frame to attach to
    expect(attachedPose(drills, { ...parent, placement: null })).toBeNull();
    // detaching from a tool that is gone / in the tray: the feature lands at the fallback spot
    const lost = detachedPose({ ...attached, parentToolId: 'gone' }, undefined, { x: 100, y: 80 });
    expect([lost.x, lost.y, lost.parentToolId]).toEqual([100, 80, undefined]);
  });

  it('store actions: attach / detach are undoable and keep the cuts; an attached feature follows its tool', () => {
    const tools = loadDrawer();
    const parent = tools[1]!;
    setPlacement(parent.id, { x: 200, y: 120, rotationDeg: 30, flipped: false });
    const id = addFeature(blankFeature('label'));
    setFeatureBinPosition(id, { x: 200, y: 170 });
    const before = cutShapes(feature(id), getProject().tools);
    expect(attachFeature(id, parent.id)).toBe(true);
    expect(feature(id).parentToolId).toBe(parent.id);
    expectSameCuts(before, cutShapes(feature(id), getProject().tools));
    expect(attachedFeatures(getProject().features, parent.id).map((f) => f.id)).toEqual([id]);

    // moving, turning and flipping the tool takes the label along
    const rel = () => {
      const pl = tool(parent.id).placement!;
      const at = featureBinPosition(feature(id), getProject().tools)!;
      return Math.hypot(at.x - pl.x, at.y - pl.y);
    };
    const dist = rel();
    setPlacement(parent.id, { ...tool(parent.id).placement!, x: 260, y: 150 });
    expect(rel()).toBeCloseTo(dist, 6);
    const p1 = featureBinPosition(feature(id), getProject().tools)!;
    rotateTool(parent.id, 90);
    const p2 = featureBinPosition(feature(id), getProject().tools)!;
    expect(rel()).toBeCloseTo(dist, 6);
    expect(Math.hypot(p1.x - p2.x, p1.y - p2.y)).toBeGreaterThan(1);
    flipTool(parent.id);
    expect(rel()).toBeCloseTo(dist, 6);

    // on the flipped tool: a visual quarter turn counter-clockwise is the other way in the stored angle
    const stored = feature(id).rotationDeg;
    const seen = () => {
      const g = featureBinGeom(feature(id), getProject().tools).swept[0]!.outer;
      const b = bbox(g);
      return b.w > b.h ? 'wide' : 'tall';
    };
    const was = seen();
    rotateFeature(id, 90);
    expect(seen()).not.toBe(was);
    expect(feature(id).rotationDeg).toBe(((stored - 90 + 180) % 360) - 180 === -180 ? 180 : stored - 90 <= -180 ? stored - 90 + 360 : stored - 90);

    // dragging the attached feature on the bin moves it relative to its tool
    setFeatureBinPosition(id, { x: 300, y: 200 });
    const at = featureBinPosition(feature(id), getProject().tools)!;
    expect(at.x).toBeCloseTo(300, 2);
    expect(at.y).toBeCloseTo(200, 2);

    // detach: free again, same place
    const attachedCuts = cutShapes(feature(id), getProject().tools);
    detachFeature(id);
    expect(feature(id).parentToolId).toBeUndefined();
    expectSameCuts(attachedCuts, cutShapes(feature(id), getProject().tools));
    s().undo();
    expect(feature(id).parentToolId).toBe(parent.id);
    // attaching to a tool in the tray is refused
    s().update((p) => void (p.tools[0]!.placement = null));
    expect(attachFeature(id, tools[0]!.id)).toBe(false);
  });

  it('"add a label for this tool": attached, just below the pocket, and it turns with the tool', () => {
    const tools = loadDrawer();
    const parent = tools[0]!;
    const id = addLabelForTool(parent.id)!;
    const f = feature(id);
    expect(f.kind).toBe('recess');
    expect(f.parentToolId).toBe(parent.id);
    expect(f.name).toBe(`${parent.name} label`);
    expect(ui().selection).toEqual({ kind: 'feature', id });
    expect(f.y).toBeLessThan(bbox(parent.outline).minY); // below the tool, in the tool's own frame
    const d = deriveProject(getProject());
    expect(d.issues.filter((i) => i.toolIds.includes(id) && i.kind === 'overlap')).toEqual([]);
    expect(d.cutouts.some((c) => c.toolId === id && c.kind === 'label')).toBe(true);
    // a tool in the tray: its label has no geometry until the tool is placed again
    s().update((p) => void (p.tools[0]!.placement = null));
    expect(featureBinGeom(feature(id), getProject().tools).cuts).toEqual([]);
    expect(itemOps('feature').rotation(getProject(), id)).toBeNull();
    expect(addLabelForTool('no-such-tool')).toBeNull();
  });

  it('attached features are deleted and duplicated with their tool, in the same undo step', () => {
    const tools = loadDrawer();
    const parent = tools[2]!;
    const label = addLabelForTool(parent.id)!;
    const free = addFeature(blankFeature('tray'));
    const copyId = duplicateTool(parent.id)!;
    const copies = attachedFeatures(getProject().features, copyId);
    expect(copies.length).toBe(1);
    expect(copies[0]!.id).not.toBe(label);
    expect([copies[0]!.x, copies[0]!.y, copies[0]!.rotationDeg]).toEqual([feature(label).x, feature(label).y, feature(label).rotationDeg]);
    s().undo();
    expect(getProject().features.map((f) => f.id).sort()).toEqual([label, free].sort());

    deleteTool(parent.id);
    expect(getProject().features.map((f) => f.id)).toEqual([free]); // the label went with its tool, the tray stays
    s().undo();
    expect(tool(parent.id)).toBeTruthy();
    expect(feature(label).parentToolId).toBe(parent.id);
  });

  it('a real-size correction moves what is attached with the tool (sizes stay)', () => {
    const tools = loadDrawer();
    const parent = tools[0]!;
    const id = addLabelForTool(parent.id)!;
    const before = feature(id);
    const steps = s().history.past.length;
    setSizeCorrection(parent.id, 0.9);
    const after = feature(id);
    expect(after.x).toBeCloseTo(before.x * 0.9, 2);
    expect(after.y).toBeCloseTo(before.y * 0.9, 2);
    expect((after as { widthMm: number }).widthMm).toBe((before as { widthMm: number }).widthMm);
    expect(s().history.past.length).toBe(steps + 1);
    s().undo();
    expect(feature(id).y).toBe(before.y);
    expect(tool(parent.id).sizeCorrection).toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------
describe('drawer regions', () => {
  it('a drag covers whole cells, clipped to the grid', () => {
    expect(cellRectFromPoints({ x: 50, y: 50 }, { x: 60, y: 60 }, 10, 7)).toEqual({ i0: 1, j0: 1, nx: 1, ny: 1 });
    expect(cellRectFromPoints({ x: 130, y: 100 }, { x: 43, y: 10 }, 10, 7)).toEqual({ i0: 1, j0: 0, nx: 3, ny: 3 }); // any direction
    expect(cellRectFromPoints({ x: -500, y: -500 }, { x: 5000, y: 5000 }, 10, 7)).toEqual({ i0: 0, j0: 0, nx: 10, ny: 7 });
    expect(cellRectFromPoints({ x: -80, y: 10 }, { x: -10, y: 30 }, 10, 7)).toBeNull(); // never touched the grid
    expect(cellRectFromPoints({ x: 84, y: 42 }, { x: 84, y: 42 }, 10, 7)).toEqual({ i0: 2, j0: 1, nx: 1, ny: 1 }); // on a grid line: the cell above / right
  });

  it('regions are created only on free cells of a drawer, get distinct names, and are selected', () => {
    loadDrawer();
    const a = addRegion('bin', { i0: 0, j0: 4, nx: 3, ny: 2 })!;
    expect(region(a)).toMatchObject({ name: 'Bin 1', kind: 'bin', cell: { i0: 0, j0: 4, nx: 3, ny: 2 } });
    expect(region(a).bin).toBeTruthy();
    expect(ui().selection).toEqual({ kind: 'region', id: a });
    const b = addRegion('empty', { i0: 8, j0: 5, nx: 2, ny: 2 })!;
    expect(region(b).name).toBe('Empty 1');
    expect(region(b).bin).toBeUndefined();
    expect(addRegion('bin', { i0: 2, j0: 5, nx: 2, ny: 1 })).toBeNull(); // overlaps Bin 1
    expect(addRegion('bin', { i0: 9, j0: 0, nx: 2, ny: 1 })).toBeNull(); // sticks out of the grid
    expect(addRegion('bin', { i0: 0, j0: 0, nx: 0, ny: 1 })).toBeNull();
    expect(addRegion('bin', { i0: 4, j0: 4, nx: 1.5, ny: 1 })).toBeNull(); // whole cells only
    expect(getProject().regions.length).toBe(2);
    expect(nextRegionName(getProject().regions, 'bin')).toBe('Bin 2');
    expect(regionCellValid({ i0: 3, j0: 4, nx: 5, ny: 3 }, getProject().regions, 10, 7)).toBe(true); // touching is fine
    // not in a single holder
    load({});
    expect(addRegion('bin', { i0: 0, j0: 0, nx: 1, ny: 1 })).toBeNull();
  });

  it('moving and resizing go by whole cells, stop at the grid edge and never go onto another region', () => {
    loadDrawer();
    const a = addRegion('bin', { i0: 0, j0: 4, nx: 3, ny: 2 })!;
    const b = addRegion('empty', { i0: 5, j0: 4, nx: 2, ny: 2 })!;
    expect(moveRegion(a, 1, 1)).toBe(true);
    expect(region(a).cell).toEqual({ i0: 1, j0: 5, nx: 3, ny: 2 });
    expect(moveRegion(a, 0, 5)).toBe(true); // already at the top: stays (no change, no error)
    expect(region(a).cell.j0).toBe(5);
    expect(moveRegion(a, 2, 0)).toBe(false); // would overlap the empty area
    expect(region(a).cell.i0).toBe(1);
    expect(moveRegion(b, 0, -9)).toBe(true); // clamped to the bottom edge
    expect(region(b).cell.j0).toBe(0);
    // resizing by a corner: the opposite corner stays
    expect(resizedCell({ i0: 2, j0: 2, nx: 3, ny: 2 }, 'ne', 6, 5, 10, 7)).toEqual({ i0: 2, j0: 2, nx: 5, ny: 4 });
    expect(resizedCell({ i0: 2, j0: 2, nx: 3, ny: 2 }, 'sw', 0, 0, 10, 7)).toEqual({ i0: 0, j0: 0, nx: 5, ny: 4 });
    expect(resizedCell({ i0: 2, j0: 2, nx: 3, ny: 2 }, 'sw', 9, 9, 10, 7)).toEqual({ i0: 4, j0: 3, nx: 1, ny: 1 }); // never inside out
    expect(resizedCell({ i0: 2, j0: 2, nx: 3, ny: 2 }, 'se', 99, -4, 10, 7)).toEqual({ i0: 2, j0: 0, nx: 8, ny: 4 });
    expect(setRegionCell(a, { i0: 1, j0: 5, nx: 9, ny: 2 })).toBe(true);
    expect(setRegionCell(a, { i0: 1, j0: 0, nx: 9, ny: 7 })).toBe(false); // would swallow the empty area
    expect(region(a).cell).toEqual({ i0: 1, j0: 5, nx: 9, ny: 2 });
    // through the item actions: arrow keys move a cell at a time, Delete removes, nothing rotates
    ui().select({ kind: 'region', id: b });
    expect(rotateSelected(90)).toBe(false);
    expect(nudgeSelected(0.1, 1)).toBe(true);
    expect(region(b).cell).toMatchObject({ i0: 6, j0: 1 });
    const steps = s().history.past.length;
    expect(removeSelected()).toBe(true);
    expect(getProject().regions.map((r) => r.id)).toEqual([a]);
    expect(ui().selection).toBeNull();
    expect(s().history.past.length).toBe(steps + 1);
    s().undo();
    expect(getProject().regions.length).toBe(2);
    deleteRegion(a);
    deleteRegion('no-such-region');
    expect(getProject().regions.map((r) => r.id)).toEqual([b]);
  });

  it('bin parameters are edited within limits; the compartments shown are the ones the planner cuts', () => {
    loadDrawer();
    const a = addRegion('bin', { i0: 0, j0: 4, nx: 3, ny: 2 })!;
    patchRegionBin(a, { compartmentsX: 3, compartmentsY: 2, wallMm: 1.6, dividerMm: 1.2, labelTab: true });
    patchRegionBin(a, { compartmentsX: 999, wallMm: Number.NaN });
    expect(region(a).bin).toMatchObject({ compartmentsX: 20, compartmentsY: 2, wallMm: 1.2, labelTab: true }); // NaN: the default
    patchRegionBin(a, { compartmentsX: 3, wallMm: 1.6 });
    renameRegion(a, ' Screws  M3 ');
    expect(region(a).name).toBe('Screws M3');

    const d = deriveProject(getProject());
    const piece = d.plan!.pieces.find((p) => p.regionId === a)!;
    expect(piece.kind).toBe('bin');
    const layout = binPieceLayout(piece, region(a), getProject().bin, d.plan!.heightMm);
    expect(layout.rects.length).toBe(6);
    const size = compartmentSize(layout.params, 3 * 42 - 0.5, 2 * 42 - 0.5);
    expect(layout.compartment).toEqual(size);
    expect(size.w).toBeCloseTo((125.5 - 3.2 - 2 * 1.2) / 3, 9);
    expect(layout.depthMm).toBeCloseTo(21 - 7, 9);
    // the rectangles tile the inside of the body: first at wall distance from its corner, last at wall distance from the far one
    const first = layout.rects[0]!;
    const last = layout.rects[5]!;
    expect(first.x).toBeCloseTo(0.25 + 1.6, 9);
    expect(first.y).toBeCloseTo(4 * 42 + 0.25 + 1.6, 9);
    expect(last.x + last.w).toBeCloseTo(3 * 42 - 0.25 - 1.6, 9);
    expect(last.y + last.h).toBeCloseTo(6 * 42 - 0.25 - 1.6, 9);
    // the planner cut exactly as many compartments
    expect(piece.ops.filter((op) => op.mode === 'cut' && op.type === 'prism' && op.z1 > d.plan!.heightMm && op.profile.kind === 'roundedRect' && op.profile.w < 60).length).toBe(6);
    // what cannot be built is clamped the planner's way, and said
    const tiny = binPieceLayout(piece, { ...region(a), bin: { ...region(a).bin!, compartmentsX: 20 } }, getProject().bin, d.plan!.heightMm);
    expect(tiny.params.compartmentsX).toBeLessThan(20);
    expect(tiny.notes.join(' ')).toMatch(/compartments along x/);

    setRegionKind(a, 'empty');
    expect(deriveProject(getProject()).plan!.pieces.some((p) => p.regionId === a)).toBe(false); // nothing printed there
    setRegionKind(a, 'bin');
    expect(region(a).bin!.compartmentsX).toBe(3); // the bin it had comes back
  });

  it('a smaller grid cuts regions back; a single holder ignores regions altogether', () => {
    loadDrawer();
    const a = addRegion('bin', { i0: 6, j0: 4, nx: 4, ny: 3 })!;
    const b = addRegion('empty', { i0: 0, j0: 6, nx: 2, ny: 1 })!;
    patchBin({ unitsX: 8 });
    expect(region(a).cell).toEqual({ i0: 6, j0: 4, nx: 2, ny: 3 });
    patchBin({ unitsY: 6 });
    expect(region(a).cell).toEqual({ i0: 6, j0: 4, nx: 2, ny: 2 });
    expect(getProject().regions.map((r) => r.id)).toEqual([a]); // the empty area was entirely outside: gone
    expect(b).toBeTruthy();
    s().undo();
    expect(getProject().regions.length).toBe(2); // with the grid, in one step
    const copy = structuredClone(getProject());
    copy.bin.unitsX = 3;
    clipRegionsToGrid(copy);
    expect(copy.regions).toEqual([{ ...region(b), cell: { i0: 0, j0: 6, nx: 2, ny: 1 } }]);

    // the same project as a single holder: the regions stay in the file but are not built
    expect(deriveProject(getProject()).plan!.pieces.some((p) => p.kind === 'bin')).toBe(true);
    patchProject({ kind: 'single' });
    expect(activeRegions(getProject())).toEqual([]);
    expect(deriveProject(getProject()).plan!.pieces.some((p) => p.kind === 'bin')).toBe(false);
    expect(getProject().regions.length).toBe(2);
  });

  it('tools and features on a region are reported; auto-arrange packs around regions and says what did not fit', () => {
    const tools = loadDrawer();
    addRegion('bin', { i0: 0, j0: 0, nx: 4, ny: 2 }); // right where two tools lie
    const d = deriveProject(getProject());
    const hit = d.issues.filter((i) => i.kind === 'in-region');
    expect(hit.length).toBeGreaterThan(0);
    expect(hit.every((i) => i.severity === 'error' && i.at)).toBe(true);
    expect(hit.some((i) => i.toolIds.includes(tools[0]!.id))).toBe(true);

    expect(autoArrangeAll()).toBe(0);
    const after = deriveProject(getProject());
    expect(after.issues.filter((i) => i.kind === 'in-region' || i.kind === 'outside-bin')).toEqual([]);
    expect([getProject().bin.unitsX, getProject().bin.unitsY]).toEqual([10, 7]);

    // a drawer almost entirely taken by a bin: the tools that do not fit stay where they were
    load({ kind: 'drawer', tools: tools.map((t) => ({ ...t, placement: null })), bin: { ...defaultBinSpec(), unitsX: 5, unitsY: 3, heightUnits: 3 } });
    addRegion('empty', { i0: 0, j0: 0, nx: 5, ny: 2 });
    const res = arrangeAndFit(getProject().tools, getProject().bin, { fixedGrid: true, regions: getProject().regions });
    expect(res.notPlaced.length).toBeGreaterThan(0);
    expect(res.notPlaced.length).toBeLessThan(4);
    for (const t of res.tools) expect(!!t.placement).toBe(!res.notPlaced.includes(t.id));
    expect(autoArrangeAll()).toBe(res.notPlaced.length);
  });

  it('free features are obstacles for auto-arrange; in a single holder the bin grows instead of leaving tools out', () => {
    const tray: Feature = { ...defaultRecessFeature('tray'), id: 'tray', x: 63, y: 42, widthMm: 100, heightMm: 60 };
    load({ tools: demoTools(), features: [tray], bin: { ...defaultBinSpec(), unitsX: 3, unitsY: 2 } });
    expect(autoArrangeAll()).toBe(0);
    const p = getProject();
    expect(p.tools.every((t) => t.placement)).toBe(true);
    const d = deriveProject(p);
    expect(d.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(d.issues.filter((i) => i.kind === 'overlap')).toEqual([]);
    expect(p.bin.unitsX * p.bin.unitsY).toBeGreaterThan(6);
    // an attached label is packed with its tool: no overlap with the neighbours either
    const label = addLabelForTool(p.tools[0]!.id)!;
    autoArrangeAll();
    expect(deriveProject(getProject()).issues.filter((i) => i.toolIds.includes(label) && i.kind !== 'thin-wall')).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------
describe('everything downstream', () => {
  it('the plan, the 3D pieces and the seam notes include bins, features and leaning holes', () => {
    const tools = loadDrawer();
    addRegion('bin', { i0: 0, j0: 5, nx: 2, ny: 2 });
    addRegion('empty', { i0: 8, j0: 5, nx: 2, ny: 2 });
    const bits = addFeatureFromPreset('bits-hex-1-4-leaning')!;
    setFeatureBinPosition(bits, { x: 210, y: 220 });
    const d = deriveProject(getProject());
    expect(d.error).toBeNull();
    const kinds = d.plan!.pieces.map((p) => p.kind);
    expect(kinds.filter((k) => k === 'bin').length).toBe(1);
    expect(kinds.filter((k) => k === 'holder').length).toBeGreaterThan(1); // 10 x 7 on a 220 mm bed
    // no piece covers the empty area
    for (const p of d.plan!.pieces) {
      const overlapsEmpty = p.cell.i0 + p.cell.nx > 8 && p.cell.j0 + p.cell.ny > 5;
      expect(overlapsEmpty, p.name).toBe(false);
    }
    // the leaning holes are in the plan as sheared cuts, leaning the way the feature says
    const holes = d.cutouts.filter((c) => c.toolId === bits);
    expect(holes.length).toBe(16);
    expect(holes.every((c) => c.kind === 'hole' && c.bottomOffsetMm && c.bottomOffsetMm.y < 0 && Math.abs(c.bottomOffsetMm.x) < 1e-9)).toBe(true);
    expect(d.plan!.pieces.some((p) => p.ops.some((op) => op.type === 'prism' && op.mode === 'cut' && op.shearMm))).toBe(true);
    // a tool lying across a seam is noted (quietly), by name
    expect(d.seamNotes.length).toBeGreaterThan(0);
    const note = d.seamNotes.find((n) => n.kind === 'crosses');
    if (note) {
      const text = humanizeSeamNote(note.message, getProject().tools, getProject().features);
      expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
      expect(text).toMatch(/^".+" runs across the seam between holder piece \d+ of \d+ and holder piece \d+ of \d+\.$/);
    }
    expect(derive(tools, getProject().bin).seamNotes.length).toBeGreaterThanOrEqual(0);
    // a one-piece holder has no seams to note
    load({ tools: demoTools().slice(0, 1).map((t) => ({ ...t, placement: { x: 60, y: 40, rotationDeg: 0, flipped: false } })) });
    expect(deriveProject(getProject()).seamNotes).toEqual([]);
  });

  it('fill "only where tools are" and seams "avoid pockets" change the real result', () => {
    loadDrawer();
    addRegion('bin', { i0: 0, j0: 5, nx: 2, ny: 2 });
    const cells = (d: ReturnType<typeof deriveProject>) => d.plan!.pieces.filter((p) => p.kind === 'holder').reduce((n, p) => n + p.cell.nx * p.cell.ny, 0);
    const full = deriveProject(getProject());
    expect(cells(full)).toBe(70 - 4);
    patchBin({ coverage: 'used-cells' });
    const used = deriveProject(getProject());
    expect(cells(used)).toBeLessThan(cells(full));
    expect(cells(used)).toBeGreaterThan(0);
    patchBin({ coverage: 'full', seams: 'avoid-cutouts' });
    const avoid = deriveProject(getProject());
    const crossings = (d: ReturnType<typeof deriveProject>) => d.seamNotes.filter((n) => n.kind === 'crosses').length;
    expect(crossings(avoid)).toBeLessThanOrEqual(crossings(full));
    expect(JSON.stringify(avoid.plan!.pieces.map((p) => p.cell))).not.toBe(JSON.stringify(full.plan!.pieces.map((p) => p.cell)));
  });

  it('plan warnings about features are in plain words, by name', () => {
    const names = [
      { id: 'f-label-1', name: 'Label 12 mm' },
      { id: 'f-bits-22', name: '1/4" bits' },
    ];
    const out = humanizeWarnings(
      [
        'Label recess 3 (feature f-label-1) is 2 mm deep, but the 7 mm bin only allows 1.05 mm with a 1.2 mm floor; depth clamped to 1.05 mm.',
        '16 holes of feature f-bits-22 are deeper than the 21 mm bin allows with a 1.2 mm floor; depths clamped to 15 mm.',
        'Hole 5 (feature f-bits-22) lies entirely outside the bin; cutout skipped.',
        "No cutout touches a holder cell; with coverage 'used-cells' no tool holder is printed.",
        'Feature f-label-1 is within 2 mm of the seam between holder-1of2 and holder-2of2 (x = 210 mm): thin wall at the piece face.',
      ],
      [],
      [{ severity: 'error', kind: 'too-deep', toolIds: ['f-bits-22'], message: 'x' }],
      names,
    );
    expect(out).toEqual([
      'The label spot "Label 12 mm" is 2 mm deep, but the 7 mm bin only allows 1.05 mm with a 1.2 mm floor; depth clamped to 1.05 mm.',
      'A hole of "1/4" bits" lies entirely outside the bin; cutout skipped.',
      'No cutout touches a holder cell; with the "Only where tools are" fill setting no tool holder is printed.',
      '"Label 12 mm" is within 2 mm of the seam between holder piece 1 of 2 and holder piece 2 of 2 (x = 210 mm): thin wall at the piece face.',
    ]);
  });

  it('export assembly: bins and holders are separate named objects in 3MF and separate files in the STL zip', () => {
    loadDrawer();
    const a = addRegion('bin', { i0: 0, j0: 5, nx: 2, ny: 2 })!;
    const b = addRegion('bin', { i0: 3, j0: 5, nx: 1, ny: 1 })!;
    renameRegion(a, 'Screws');
    renameRegion(b, 'Screws'); // two bins with the same name must still be two files
    const d = deriveProject(getProject());
    const pieces = d.plan!.pieces;
    const fakeMesh = (p: BinPiece): MeshData => ({ positions: new Float32Array([0, 0, 0, p.sizeMm.x, 0, 0, 0, p.sizeMm.y, 0]), indices: new Uint32Array([0, 1, 2]) });
    const files = assembleMeshExports({ baseName: getProject().name || 'drawer', pieces, meshes: pieces.map(fakeMesh), threeMf: true, stl: true });
    const model = strFromU8(unzipSync(files[0]!.bytes)['3D/3dmodel.model']!);
    expect((model.match(/<object /g) ?? []).length).toBe(pieces.length);
    for (const p of pieces) expect(model).toContain(`name="${p.name}"`);
    const stl = Object.keys(unzipSync(files[1]!.bytes));
    expect(stl.length).toBe(pieces.length); // none overwrote another
    expect(new Set(stl).size).toBe(pieces.length);
    expect(stl.filter((n) => /bin-screws/.test(n)).length).toBe(2);
    expect(stl.filter((n) => /holder-\d+of\d+/.test(n)).length).toBe(pieces.filter((p) => p.kind === 'holder').length);
    // what the export dialog calls them
    const bin = pieces.find((p) => p.regionId === a)!;
    const holder = pieces.find((p) => p.kind === 'holder')!;
    expect(pieceKindLabel(bin)).toBe('Regular bin');
    expect(pieceKindLabel(holder)).toBe('Tool holder');
    expect(pieceDisplayName(bin, getProject().regions)).toBe('Screws');
    expect(pieceDisplayName(holder, getProject().regions)).toMatch(/^Holder \d+ of \d+$/);
    expect(pieceDisplayName({ name: 'bin-1of1', kind: undefined, regionId: undefined })).toBe('Piece');
    expect(pieceDisplayName({ name: 'bin-2of3', kind: undefined, regionId: undefined })).toBe('Piece 2 of 3');
    // the same data the planner would build from scratch
    expect(buildBinPlan(getProject().bin, collectCutouts(getProject().tools, getProject().features), getProject().regions).pieces.length).toBe(pieces.length);
  });

  it('project thumbnails include features and regions', () => {
    loadDrawer();
    const before = layoutThumb(getProject());
    addFeature(blankFeature('tray'));
    addRegion('bin', { i0: 0, j0: 5, nx: 2, ny: 2 });
    addRegion('empty', { i0: 8, j0: 5, nx: 2, ny: 2 });
    expect(layoutThumb(getProject()).length).toBeGreaterThan(before.length);
    const meta = metaOf(getProject(), undefined, 5);
    expect(meta.regions).toEqual([
      { i0: 0, j0: 5, nx: 2, ny: 2, kind: 'bin' },
      { i0: 8, j0: 5, nx: 2, ny: 2, kind: 'empty' },
    ]);
    expect(metaOf({ ...getProject(), kind: 'single' }, undefined, 5).regions).toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------
describe('the tool vault keeps what is attached to a tool', () => {
  beforeEach(async () => {
    setEphemeralSession(false);
    setImageDecoder(async () => ({ width: 40, height: 30 }));
    resetLibraryForTests();
    resetVaultForTests();
    setStorageBackend(memoryStore());
    await initLibrary();
    await loadVault();
  });
  afterEach(async () => {
    await storageIdle();
    setStorageBackend(null);
    setImageDecoder(null);
  });
  const newInput = (name: string) => ({ name, kind: 'single' as const, bin: defaultBinSpec(), defaults: defaultProjectDefaults() });

  it('a tool is saved with its label and tray, and gets them back, attached and in place, in another project', async () => {
    await createProject(newInput('A'));
    s().update((p) => void (p.tools = demoTools().slice(0, 2).map((t, i) => ({ ...t, placement: { x: 60 + i * 60, y: 50, rotationDeg: 0, flipped: false } }))));
    const parent = getProject().tools[0]!;
    const label = addLabelForTool(parent.id)!;
    const tray = addFeature({ ...blankFeature('tray'), widthMm: 30, heightMm: 20 } as Feature);
    setFeatureBinPosition(tray, { x: 60, y: 95 });
    expect(attachFeature(tray, parent.id)).toBe(true);
    const free = addFeature(blankFeature('slots')); // not attached: not part of the tool
    const entryId = (await saveToolToVault(parent.id, async () => null))!;
    const entry = useVault.getState().entries[0]!;
    expect(entry.features.map((f) => f.kind)).toEqual(['recess', 'recess']);
    expect(entry.features.every((f) => f.parentToolId === undefined)).toBe(true);
    expect(entry.features[0]).toMatchObject({ x: feature(label).x, y: feature(label).y, rotationDeg: feature(label).rotationDeg });
    expect(vaultLink(tool(parent.id), useVault.getState().entries, getProject().features).state).toBe('saved');
    expect(free).toBeTruthy();

    // changing what is attached makes the entry out of date; updating brings it in line
    setFeatureFields(label, { widthMm: 33 });
    expect(vaultLink(tool(parent.id), useVault.getState().entries, getProject().features).state).toBe('changed');
    expect(await updateVaultEntryFromTool(parent.id, async () => null)).toEqual({ clearedVerified: false }); // a label does not affect the fit
    expect((useVault.getState().entries[0]!.features[0] as { widthMm: number }).widthMm).toBe(33);
    deleteFeature(tray);
    expect(vaultLink(tool(parent.id), useVault.getState().entries, getProject().features).state).toBe('changed');
    await updateVaultEntryFromTool(parent.id, async () => null);
    expect(useVault.getState().entries[0]!.features.length).toBe(1);

    // another project: the tool arrives with its label attached, where it was on the tool
    await createProject(newInput('B'));
    const [newTool] = await addVaultEntriesToProject([entryId]);
    const restored = attachedFeatures(getProject().features, newTool!);
    expect(restored.length).toBe(1);
    expect(restored[0]!.id).not.toBe(label);
    expect(restored[0]).toMatchObject({ kind: 'recess', use: 'label', widthMm: 33, parentToolId: newTool });
    expect(tool(newTool!).placement).not.toBeNull(); // first tool of the project: arranged, with its label counted
    expect(deriveProject(getProject()).issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(deriveProject(getProject()).cutouts.some((c) => c.kind === 'label')).toBe(true);
    expect(vaultLink(tool(newTool!), useVault.getState().entries, getProject().features).state).toBe('saved');
    s().undo(); // tool and label arrived in one step
    expect(getProject().tools).toEqual([]);
    expect(getProject().features).toEqual([]);
  });

  it('entries with features survive the vault file; entries from before features existed have none', () => {
    const t = { ...demoTools()[0]!, id: 't1' };
    const label: Feature = { ...defaultRecessFeature('label'), id: 'l1', x: 3, y: -12, parentToolId: 't1' };
    const entry = entryFromTool(t, { id: 'e1', now: 1, image: null, thumb: '', features: [label] });
    expect(entry.features).toEqual([{ ...label, parentToolId: undefined }].map(({ parentToolId: _p, ...f }) => f));
    const back = unpackVaultFile(packVaultFile([entry], new Map()));
    expect(back.entries[0]!.features).toEqual(entry.features);
    const again = featuresFromEntry(back.entries[0]!, 'tool-9', () => 'new-id');
    expect(again).toEqual([{ ...entry.features[0], id: 'new-id', parentToolId: 'tool-9' }]);
    const { features: _f, ...old } = entry;
    expect(normalizeVaultEntry(old)!.features).toEqual([]);
    expect(normalizeVaultEntry({ ...entry, features: [{ nope: 1 }, label, label] })!.features.length).toBe(1); // junk and duplicates dropped
  });
});
