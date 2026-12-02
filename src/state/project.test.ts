/**
 * Project-level behaviour of the store: settings inherited from the project (and their undo),
 * drawer versus single holder (fit and arrange), rotation, and the selection-agnostic item
 * actions. Node-only.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { defaultBinSpec, defaultHoleArrayFeature, defaultProjectDefaults, DEFAULT_OUTLINE_PARAMS, emptyProject } from '@/core/defaults';
import { bbox } from '@/core/geometry2d';
import type { Calibration, DetectedBlob, PhotoAnalysis, PhotoRecord, Project, ToolItem, Vec2 } from '@/core/types';
import { toolFootprint, toolPocketLocal } from '@/layout';
import {
  addReadyTools,
  applySyncPatch,
  arrangeAndFit,
  autoArrangeAll,
  cleanAngleDeg,
  demoTools,
  fitBinNow,
  loadDemo,
  makeToolSettingsProjectDefaults,
  mirrorProjectDefaults,
  patchOutlineParams,
  patchProject,
  patchProjectDefaults,
  planPhotoSync,
  resetToolSettings,
  rotateTool,
  setToolRotation,
  setUseProjectDefaults,
} from './actions';
import { derive, deriveProject } from './derived';
import { duplicateSelected, itemOps, nudgeSelected, removeSelected, rotateItem, rotateSelected, selectedItem } from './items';
import { normalizePrefs, startingSettings, unitsThatFit, userDefaultsFrom } from './prefs';
import { normalizeProject } from './projectSchema';
import { relinkTools } from './relink';
import { useProjectStore } from './store';
import { useUi } from './ui';

const s = () => useProjectStore.getState();
const ui = () => useUi.getState();
const tool = (id: string): ToolItem => s().project.tools.find((t) => t.id === id)!;

function load(patch: Partial<Project>): Project {
  s().replace({ ...emptyProject(), ...patch });
  ui().select(null);
  return s().project;
}

/** Four demo tools on a 6 x 4 bin; the pliers (index 1) have their own settings. */
function loadFour(kind: Project['kind'] = 'single'): ToolItem[] {
  const base = demoTools().map((t, i) => ({ ...t, placement: { x: 40 + i * 45, y: 60, rotationDeg: 0, flipped: false } }));
  base[1] = { ...base[1]!, useProjectDefaults: false, outlineParams: { ...base[1]!.outlineParams, clearanceMm: 1.1, shape: 'hull' } };
  load({ kind, tools: base, bin: { ...defaultBinSpec(), unitsX: 6, unitsY: 4 } });
  return s().project.tools;
}

function rect(x: number, y: number, w: number, h: number): Vec2[] {
  return [
    { x, y },
    { x: x + w, y },
    { x: x + w, y: y + h },
    { x, y: y + h },
  ];
}

function blob(id: string, x: number, y: number, w: number, h: number): DetectedBlob {
  return { id, outerPx: rect(x, y, w, h), holesPx: [], areaPx: w * h, bboxPx: { x, y, w, h }, centroidPx: { x: x + w / 2, y: y + h / 2 }, touchesBorder: false, kind: 'tool' };
}

function analysis(blobs: DetectedBlob[]): PhotoAnalysis {
  return { size: { width: 3000, height: 2000 }, blobs, coin: null, coinCandidates: [], warnings: [], elapsedMs: 1 };
}

const cal: Calibration = { coinDiameterMm: 26, ellipse: { cx: 0, cy: 0, rx: 130, ry: 130, angleRad: 0 }, pxToMm: [0.1, 0, 0, -0.1, 0, 0], mmPerPx: 0.1, tiltDeg: 0 };

// ------------------------------------------------------------------------------------------
describe('settings inherited from the project', () => {
  it('tools that follow the project change with it; an override does not; it is ONE undo step', () => {
    const before = loadFour();
    patchProjectDefaults({ outline: { clearanceMm: 0.9, smoothingMm: 2 } });
    const after = s().project.tools;
    expect(s().project.defaults.outline.clearanceMm).toBe(0.9);
    expect(s().project.defaults.outline.smoothingMm).toBe(2);
    for (const i of [0, 2, 3]) {
      expect(after[i]!.outlineParams).toEqual({ ...DEFAULT_OUTLINE_PARAMS, clearanceMm: 0.9, smoothingMm: 2 });
      expect(after[i]).not.toBe(before[i]);
      // nothing but the settings changed
      expect(after[i]!.outline).toBe(before[i]!.outline);
      expect(after[i]!.placement).toBe(before[i]!.placement);
      expect(after[i]!.fingerCutouts).toBe(before[i]!.fingerCutouts);
    }
    // the override is the very same object: nothing memoised on it is recomputed
    expect(after[1]).toBe(before[1]);
    expect(after[1]!.outlineParams.clearanceMm).toBe(1.1);
    expect(s().history.past.length).toBe(1);

    // the geometry really follows: the pocket of an inheriting tool grew, the override's did not
    expect(bbox(toolPocketLocal(after[0]!)[0]!.outer).w).toBeGreaterThan(bbox(toolPocketLocal(before[0]!)[0]!.outer).w);
    expect(toolPocketLocal(after[1]!)).toBe(toolPocketLocal(before[1]!));

    s().undo();
    expect(s().project.tools).toBe(before); // everything back, in one step
    expect(s().project.defaults.outline).toEqual(DEFAULT_OUTLINE_PARAMS);
    s().redo();
    expect(s().project.tools[2]!.outlineParams.clearanceMm).toBe(0.9);
  });

  it('only tools whose values actually change are written', () => {
    const before = loadFour();
    // the default depth and the finger-cutout choice concern new tools only
    patchProjectDefaults({ pocketDepthMm: 14, autoFingerCutout: false });
    expect(s().project.tools).toBe(before);
    expect(s().project.defaults.pocketDepthMm).toBe(14);
    expect(s().project.defaults.autoFingerCutout).toBe(false);
    expect(before.every((t) => t.pocketDepthMm !== 14)).toBe(true);
    // a patch that changes no value is no undo step at all
    const steps = s().history.past.length;
    patchProjectDefaults({ outline: { clearanceMm: DEFAULT_OUTLINE_PARAMS.clearanceMm } });
    expect(s().history.past.length).toBe(steps);
    expect(s().project.tools).toBe(before);
    // values are clamped like stored ones, never NaN
    patchProjectDefaults({ outline: { clearanceMm: 999, smoothingMm: Number.NaN }, pocketDepthMm: 1e9 });
    expect(s().project.defaults.outline.clearanceMm).toBe(50);
    expect(s().project.defaults.outline.smoothingMm).toBe(DEFAULT_OUTLINE_PARAMS.smoothingMm);
    expect(s().project.defaults.pocketDepthMm).toBe(150);
    expect(mirrorProjectDefaults(structuredClone(s().project))).toBe(0); // already in sync
  });

  it('dragging a project slider coalesces into one undo step', () => {
    loadFour();
    for (const v of [0.7, 0.8, 0.9, 1.0]) patchProjectDefaults({ outline: { clearanceMm: v } });
    expect(s().history.past.length).toBe(1);
    s().undo();
    expect(s().project.tools[0]!.outlineParams.clearanceMm).toBe(DEFAULT_OUTLINE_PARAMS.clearanceMm);
  });

  it('unticking "Use project settings" keeps the values and makes them editable; re-ticking snaps back', () => {
    const [wrench] = loadFour();
    patchProjectDefaults({ outline: { clearanceMm: 0.9 } });
    setUseProjectDefaults(wrench!.id, false);
    expect(tool(wrench!.id).useProjectDefaults).toBe(false);
    expect(tool(wrench!.id).outlineParams.clearanceMm).toBe(0.9); // starts from the current values
    patchOutlineParams(wrench!.id, { clearanceMm: 0.3, keepHoles: true });
    patchProjectDefaults({ outline: { clearanceMm: 1.5 } });
    expect(tool(wrench!.id).outlineParams.clearanceMm).toBe(0.3); // its own now
    expect(s().project.tools[2]!.outlineParams.clearanceMm).toBe(1.5);

    setUseProjectDefaults(wrench!.id, true);
    expect(tool(wrench!.id).useProjectDefaults).toBe(true);
    expect(tool(wrench!.id).outlineParams).toEqual(s().project.defaults.outline);
    s().undo(); // one step: back to the override
    expect(tool(wrench!.id).useProjectDefaults).toBe(false);
    expect(tool(wrench!.id).outlineParams.clearanceMm).toBe(0.3);
    expect(tool(wrench!.id).outlineParams.keepHoles).toBe(true);
  });

  it('editing the settings of an inheriting tool directly turns it into an override', () => {
    const [wrench] = loadFour();
    patchOutlineParams(wrench!.id, { clearanceMm: DEFAULT_OUTLINE_PARAMS.clearanceMm }); // same value: still inheriting
    expect(tool(wrench!.id).useProjectDefaults).toBe(true);
    patchOutlineParams(wrench!.id, { clearanceMm: 0.2 });
    expect(tool(wrench!.id).useProjectDefaults).toBe(false);
    patchProjectDefaults({ outline: { clearanceMm: 2 } });
    expect(tool(wrench!.id).outlineParams.clearanceMm).toBe(0.2);
  });

  it('"make these the project settings" promotes a tool\'s settings; everyone who follows gets them', () => {
    const tools = loadFour();
    const pliers = tools[1]!;
    const changed = makeToolSettingsProjectDefaults(pliers.id);
    expect(changed).toBe(3);
    expect(s().project.defaults.outline).toEqual(pliers.outlineParams);
    expect(tool(pliers.id).useProjectDefaults).toBe(true);
    expect(s().project.tools.every((t) => t.outlineParams.clearanceMm === 1.1 && t.outlineParams.shape === 'hull')).toBe(true);
    expect(s().project.tools.map((t) => t.pocketDepthMm)).toEqual(tools.map((t) => t.pocketDepthMm)); // depths are per tool
    expect(s().history.past.length).toBe(1);
    s().undo();
    expect(s().project.tools).toBe(tools);
    expect(s().project.defaults.outline).toEqual(DEFAULT_OUTLINE_PARAMS);
  });

  it('"reset pocket settings" goes back to what a new tool of this project gets', () => {
    const tools = loadFour();
    patchProjectDefaults({ outline: { cornerRadiusMm: 2 }, pocketDepthMm: 16 });
    resetToolSettings(tools[1]!.id);
    const t = tool(tools[1]!.id);
    expect(t.useProjectDefaults).toBe(true);
    expect(t.outlineParams).toEqual(s().project.defaults.outline);
    expect(t.pocketDepthMm).toBe(16);
  });

  it('new tools start with the project settings: they follow it, take its depth and its finger-cutout choice', () => {
    const defaults = { outline: { ...DEFAULT_OUTLINE_PARAMS, clearanceMm: 0.75, shape: 'box' as const }, pocketDepthMm: 17, autoFingerCutout: false };
    const made = relinkTools({ photoId: 'p', tools: [], analysis: analysis([blob('b1', 100, 100, 1200, 300)]), calibration: cal, excluded: [], newId: () => crypto.randomUUID(), defaults });
    const t = made.tools[0]!;
    expect(t.useProjectDefaults).toBe(true);
    expect(t.outlineParams).toEqual(defaults.outline);
    expect(t.outlineParams).not.toBe(defaults.outline);
    expect(t.pocketDepthMm).toBe(17);
    expect(t.fingerCutouts).toEqual([]);
    // without project settings the app's defaults apply (and a cutout is suggested)
    const plain = relinkTools({ photoId: 'p', tools: [], analysis: analysis([blob('b1', 100, 100, 1200, 300)]), calibration: cal, excluded: [], newId: () => crypto.randomUUID() }).tools[0]!;
    expect(plain.outlineParams).toEqual(DEFAULT_OUTLINE_PARAMS);
    expect(plain.pocketDepthMm).toBe(10);
    expect(plain.fingerCutouts.length).toBe(1);
    // demo tools respect them too
    expect(demoTools(defaults).every((d) => d.outlineParams.shape === 'box' && d.fingerCutouts.length === 0 && d.useProjectDefaults === true)).toBe(true);
  });

  it('a detection in a project uses that project\'s settings for the tools it creates', () => {
    const photo: PhotoRecord = {
      id: 'p',
      name: 'p.jpg',
      size: { width: 3000, height: 2000 },
      url: '',
      coinDiameterMm: 26,
      seg: { sensitivity: 0.5, shadowRejection: 0.5, cleanup: 0.5, minAreaFraction: 0.0005, refine: 'none' },
      strokes: [],
      coinOverride: { cx: 0, cy: 0, rx: 130, ry: 130, angleRad: 0 },
      analysis: analysis([blob('b1', 100, 100, 1200, 300)]),
      calibration: null,
    };
    const project: Project = { ...emptyProject(), photos: [photo], defaults: { ...defaultProjectDefaults(), pocketDepthMm: 6.5, outline: { ...DEFAULT_OUTLINE_PARAMS, gapFillMm: 5 } } };
    const patch = planPhotoSync(project, 'p')!;
    expect(patch.created[0]!.pocketDepthMm).toBe(6.5);
    expect(patch.created[0]!.outlineParams.gapFillMm).toBe(5);
    expect(patch.created[0]!.useProjectDefaults).toBe(true);
  });

  it('loaded projects keep the store invariant: a flagged tool equals the project settings', () => {
    const tri = [{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 0, y: 20 }];
    const p = normalizeProject({
      version: 1,
      defaults: { outline: { ...DEFAULT_OUTLINE_PARAMS, clearanceMm: 1 } },
      photos: [],
      tools: [
        { id: 'a', outline: tri, outlineParams: { ...DEFAULT_OUTLINE_PARAMS, clearanceMm: 1 }, useProjectDefaults: true },
        { id: 'b', outline: tri, outlineParams: { ...DEFAULT_OUTLINE_PARAMS }, useProjectDefaults: true }, // flag says yes, values say no
      ],
      bin: {},
    });
    expect(p.tools.map((t) => t.useProjectDefaults)).toEqual([true, false]);
    expect(mirrorProjectDefaults(structuredClone(p))).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------
describe('drawer versus single holder', () => {
  const inside = (tools: ToolItem[], unitsX: number, unitsY: number): boolean =>
    tools.every((t) => {
      const pts = toolFootprint(t).flatMap((p) => p.outer);
      const b = bbox(pts);
      return b.minX >= 0 && b.minY >= 0 && b.maxX <= unitsX * 42 && b.maxY <= unitsY * 42;
    });
  const centreOf = (tools: ToolItem[]): Vec2 => {
    const b = bbox(tools.flatMap((t) => toolFootprint(t).flatMap((p) => p.outer)));
    return { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
  };

  it('arranging a single holder sizes the grid for the tools; a drawer keeps its grid and packs inside it', () => {
    const drawerBin = { ...defaultBinSpec(), unitsX: 10, unitsY: 7, heightUnits: 3 };
    const single = arrangeAndFit(demoTools(), drawerBin);
    expect(single.bin.unitsX * single.bin.unitsY).toBeLessThan(70); // shrunk to fit
    const drawer = arrangeAndFit(demoTools(), drawerBin, { fixedGrid: true });
    expect(drawer.bin).toBe(drawerBin); // untouched, the very same object
    expect(drawer.tools.every((t) => t.placement)).toBe(true);
    expect(inside(drawer.tools, 10, 7)).toBe(true);
    const c = centreOf(drawer.tools);
    expect(c.x).toBeCloseTo(210, 0);
    expect(c.y).toBeCloseTo(147, 0);
    const d = derive(drawer.tools, drawer.bin);
    expect(d.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(d.plan!.pieces.reduce((n, p) => n + p.cell.nx * p.cell.ny, 0)).toBe(70); // the whole drawer
  });

  it('a drawer too small for its tools is not grown: the tools are centred and the check reports them', () => {
    const tiny = { ...defaultBinSpec(), unitsX: 2, unitsY: 1, heightUnits: 3 };
    const res = arrangeAndFit(demoTools(), tiny, { fixedGrid: true });
    expect(res.bin).toBe(tiny);
    const c = centreOf(res.tools);
    expect(c.x).toBeCloseTo(42, 0);
    expect(c.y).toBeCloseTo(21, 0);
    expect(derive(res.tools, res.bin).issues.some((i) => i.kind === 'outside-bin' || i.kind === 'near-edge')).toBe(true);
  });

  it('store actions: Fit bin and Auto-arrange never resize a drawer; in a single holder they do', () => {
    loadFour('drawer');
    const bin = s().project.bin;
    fitBinNow();
    expect(s().project.bin).toBe(bin);
    expect(s().history.past.length).toBe(0); // not even an undo step
    autoArrangeAll();
    expect([s().project.bin.unitsX, s().project.bin.unitsY]).toEqual([6, 4]);
    expect(inside(s().project.tools, 6, 4)).toBe(true);

    loadFour('single');
    s().update((p) => void (p.bin.unitsX = 20));
    fitBinNow();
    expect(s().project.bin.unitsX).toBeLessThan(20);
    s().update((p) => void ((p.bin.unitsX = 20), (p.bin.unitsY = 20)));
    autoArrangeAll();
    expect(s().project.bin.unitsX * s().project.bin.unitsY).toBeLessThan(100);
  });

  it('the first tools of a drawer are laid out inside it without touching the grid', () => {
    const photo: PhotoRecord = {
      id: 'p',
      name: 'p.jpg',
      size: { width: 3000, height: 2000 },
      url: '',
      coinDiameterMm: 26,
      seg: { sensitivity: 0.5, shadowRejection: 0.5, cleanup: 0.5, minAreaFraction: 0.0005, refine: 'none' },
      strokes: [],
      coinOverride: { cx: 0, cy: 0, rx: 130, ry: 130, angleRad: 0 },
      analysis: analysis([blob('b1', 100, 100, 1200, 300), blob('b2', 100, 700, 800, 200)]),
      calibration: null,
    };
    const project: Project = { ...emptyProject(), kind: 'drawer', photos: [photo], bin: { ...defaultBinSpec(), unitsX: 9, unitsY: 6, heightUnits: 4 } };
    const patch = planPhotoSync(project, 'p')!;
    expect(patch.bin).toEqual({ unitsX: 9, unitsY: 6 });
    const next = structuredClone(project);
    applySyncPatch(next, patch);
    expect(inside(next.tools, 9, 6)).toBe(true);
    // the same photo in a single holder sizes the bin for the tools
    const single = planPhotoSync({ ...project, kind: 'single' }, 'p')!;
    expect(single.bin!.unitsX * single.bin!.unitsY).toBeLessThan(54);
  });

  it('demo tools and ready-made tools arrive like detected ones', () => {
    load({ kind: 'drawer', bin: { ...defaultBinSpec(), unitsX: 8, unitsY: 6, heightUnits: 3 } });
    loadDemo();
    expect([s().project.bin.unitsX, s().project.bin.unitsY]).toEqual([8, 6]);
    expect(s().project.tools.every((t) => t.placement)).toBe(true);
    // one of the tools that just arrived is selected, so its settings panel shows
    expect(ui().selection?.kind).toBe('tool');
    expect(s().project.tools.some((t) => t.id === ui().selectedToolId)).toBe(true);

    // more tools while a layout exists: they wait in the tray, names are made unique, one undo step
    const steps = s().history.past.length;
    const more = demoTools().slice(0, 2).map((t) => ({ ...t, id: crypto.randomUUID() }));
    expect(addReadyTools(more)).toBe(false);
    expect(s().project.tools.length).toBe(6);
    expect(s().project.tools.slice(4).every((t) => t.placement === null)).toBe(true);
    expect(s().project.tools[4]!.name).toBe('Combination wrench 2');
    expect(s().history.past.length).toBe(steps + 1);
    expect(ui().selectedToolId).toBe(more[0]!.id);
    s().undo();
    expect(s().project.tools.length).toBe(4);
  });

  it('turning a single holder into a drawer fixes its height; the measured drawer size is kept with the project', () => {
    load({});
    patchProject({ kind: 'drawer', fixedHeightUnits: 5, drawerInnerMm: { x: 431, y: 302.5 } });
    expect(s().project.kind).toBe('drawer');
    expect(s().project.bin.heightUnits).toBe(5);
    expect(s().project.drawerInnerMm).toEqual({ x: 431, y: 302.5 });
    patchProject({ drawerInnerMm: null });
    expect(s().project.drawerInnerMm).toBeUndefined();
    expect(normalizeProject({ ...structuredClone(s().project), drawerInnerMm: { x: 431, y: 'wide' } }).drawerInnerMm).toBeUndefined();
    expect(normalizeProject({ ...structuredClone(s().project), drawerInnerMm: { x: 431, y: 300 } }).drawerInnerMm).toEqual({ x: 431, y: 300 });
  });

  it('the drawer helper: how many 42 mm units fit, and what is left over', () => {
    expect(unitsThatFit(431)).toEqual({ units: 10, leftoverMm: 11 });
    expect(unitsThatFit(42)).toEqual({ units: 1, leftoverMm: 0 });
    expect(unitsThatFit(41.9)).toEqual({ units: 0, leftoverMm: 41.9 });
    expect(unitsThatFit(Number.NaN)).toEqual({ units: 0, leftoverMm: 0 });
    expect(unitsThatFit(1e6).units).toBe(30);
  });

  it('"my defaults": saved from a project, they start the next one; a single holder still starts small and auto', () => {
    expect(startingSettings('single', null).bin).toEqual(defaultBinSpec());
    expect(startingSettings('drawer', null).bin.heightUnits).toBe(3);
    const drawer: Project = {
      ...emptyProject(),
      kind: 'drawer',
      bin: { ...defaultBinSpec(), unitsX: 10, unitsY: 7, heightUnits: 4, magnetHoles: true, bedSizeMm: { x: 256, y: 256 }, coverage: 'used-cells' },
      defaults: { outline: { ...DEFAULT_OUTLINE_PARAMS, clearanceMm: 0.8 }, pocketDepthMm: 12, autoFingerCutout: false },
      drawerInnerMm: { x: 431, y: 300 },
    };
    const mine = userDefaultsFrom(drawer, null);
    const nextDrawer = startingSettings('drawer', mine);
    expect([nextDrawer.bin.unitsX, nextDrawer.bin.unitsY, nextDrawer.bin.heightUnits]).toEqual([10, 7, 4]);
    expect(nextDrawer.bin.magnetHoles).toBe(true);
    expect(nextDrawer.bin.coverage).toBe('used-cells');
    expect(nextDrawer.defaults).toEqual(drawer.defaults);
    expect(nextDrawer.drawerInnerMm).toEqual({ x: 431, y: 300 });
    const nextSingle = startingSettings('single', mine);
    expect([nextSingle.bin.unitsX, nextSingle.bin.unitsY, nextSingle.bin.heightUnits]).toEqual([3, 2, 'auto']);
    expect(nextSingle.bin.bedSizeMm).toEqual({ x: 256, y: 256 });
    expect(nextSingle.defaults.outline.clearanceMm).toBe(0.8);
    // saving from a single holder keeps the drawer that was remembered
    expect(userDefaultsFrom({ ...emptyProject() }, mine).drawer).toEqual(mine.drawer);
    // stored preferences are validated
    const prefs = normalizePrefs(JSON.parse(JSON.stringify({ rotateSnapDeg: 5, userDefaults: mine })));
    expect(prefs.rotateSnapDeg).toBe(5);
    expect(prefs.userDefaults).toEqual(mine);
    expect(normalizePrefs({ rotateSnapDeg: 7, userDefaults: 'x' })).toEqual({ rotateSnapDeg: 15, userDefaults: null });
    expect(normalizePrefs(null).rotateSnapDeg).toBe(15);
  });
});

// ------------------------------------------------------------------------------------------
describe('rotation', () => {
  it('fine steps add up exactly and wrap around', () => {
    const [t] = loadFour();
    for (let i = 0; i < 10; i++) rotateTool(t!.id, 0.1);
    expect(tool(t!.id).placement!.rotationDeg).toBe(1); // not 0.9999999999999999
    for (let i = 0; i < 3; i++) rotateTool(t!.id, -1);
    expect(tool(t!.id).placement!.rotationDeg).toBe(-2);
    setToolRotation(t!.id, 179.9);
    rotateTool(t!.id, 0.1);
    expect(tool(t!.id).placement!.rotationDeg).toBe(180);
    rotateTool(t!.id, 1);
    expect(tool(t!.id).placement!.rotationDeg).toBe(-179);
    setToolRotation(t!.id, 725.25);
    expect(tool(t!.id).placement!.rotationDeg).toBe(5.25);
    setToolRotation(t!.id, Number.NaN);
    rotateTool(t!.id, Number.NaN);
    expect(tool(t!.id).placement!.rotationDeg).toBe(5.25);
    expect(Object.is(cleanAngleDeg(-0), 0)).toBe(true);
    expect(cleanAngleDeg(-180)).toBe(180);
  });

  it('a run of small turns is one undo step; quarter turns are a step each', () => {
    const [t] = loadFour();
    for (let i = 0; i < 7; i++) rotateTool(t!.id, 1);
    expect(s().history.past.length).toBe(1);
    rotateTool(t!.id, 90);
    rotateTool(t!.id, 90);
    expect(s().history.past.length).toBe(3);
    expect(tool(t!.id).placement!.rotationDeg).toBe(-173);
    s().undo();
    s().undo();
    s().undo();
    expect(tool(t!.id).placement!.rotationDeg).toBe(0);
  });

  it('"rotate the selected item" works on whatever is selected', () => {
    const tools = loadFour();
    expect(rotateSelected(1)).toBe(false); // nothing selected
    ui().selectTool(tools[2]!.id);
    expect(rotateSelected(1)).toBe(true);
    expect(rotateSelected(0.1)).toBe(true);
    expect(tool(tools[2]!.id).placement!.rotationDeg).toBe(1.1);
    expect(rotateSelected(-90)).toBe(true);
    expect(tool(tools[2]!.id).placement!.rotationDeg).toBe(-88.9);
    expect(tool(tools[0]!.id).placement!.rotationDeg).toBe(0);
    // a tool in the tray has no rotation to change
    s().update((p) => void (p.tools[2]!.placement = null));
    expect(rotateSelected(1)).toBe(false);
    // a selection that no longer exists is no selection
    s().update((p) => void (p.tools = p.tools.filter((x) => x.id !== tools[2]!.id)));
    expect(selectedItem()).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------
describe('selection model and item actions beyond tools', () => {
  it('the selection is one item of any kind; selectedToolId mirrors it for tools only', () => {
    const tools = loadFour();
    ui().selectTool(tools[0]!.id);
    expect(ui().selection).toEqual({ kind: 'tool', id: tools[0]!.id });
    expect(ui().selectedToolId).toBe(tools[0]!.id);
    ui().set({ selectedCutoutId: 'c', inspectorPanel: 'project' });
    ui().select({ kind: 'feature', id: 'f1' });
    expect(ui().selectedToolId).toBeNull();
    expect(ui().selectedCutoutId).toBeNull();
    expect(ui().inspectorPanel).toBe('selection'); // selecting something shows its panel
    ui().set({ inspectorPanel: 'project' });
    ui().select({ kind: 'feature', id: 'f1' }); // clicking it again brings the panel back too
    expect(ui().inspectorPanel).toBe('selection');
    ui().selectTool(null);
    expect(ui().selection).toBeNull();
  });

  it('a feature can be rotated, nudged, duplicated and deleted through the same actions as a tool', () => {
    const f = { ...defaultHoleArrayFeature(), id: 'f1', x: 50, y: 40 };
    load({ features: [f], regions: [{ id: 'r1', name: 'Screws', kind: 'bin', cell: { i0: 0, j0: 0, nx: 2, ny: 1 } }], bin: { ...defaultBinSpec(), unitsX: 4, unitsY: 3 } });
    ui().select({ kind: 'feature', id: 'f1' });
    expect(rotateSelected(1)).toBe(true);
    expect(rotateSelected(0.1)).toBe(true);
    expect(s().project.features[0]!.rotationDeg).toBe(1.1);
    expect(nudgeSelected(1, -0.1)).toBe(true);
    expect([s().project.features[0]!.x, s().project.features[0]!.y]).toEqual([51, 39.9]);
    rotateItem({ kind: 'feature', id: 'f1' }, 90);
    expect(s().project.features[0]!.rotationDeg).toBe(91.1);
    const copyId = duplicateSelected()!;
    expect(s().project.features.length).toBe(2);
    expect(ui().selection).toEqual({ kind: 'feature', id: copyId });
    expect(removeSelected()).toBe(true);
    expect(s().project.features.map((x) => x.id)).toEqual(['f1']);
    expect(ui().selection).toBeNull();

    // regions move by whole cells, stay on the grid, and do not rotate
    ui().select({ kind: 'region', id: 'r1' });
    expect(rotateSelected(90)).toBe(false);
    nudgeSelected(1, 0.1);
    expect(s().project.regions[0]!.cell).toEqual({ i0: 1, j0: 1, nx: 2, ny: 1 });
    for (let i = 0; i < 5; i++) nudgeSelected(1, 1);
    expect(s().project.regions[0]!.cell).toEqual({ i0: 2, j0: 2, nx: 2, ny: 1 });
    expect(itemOps('region').name(s().project, 'r1')).toBe('Screws');
    removeSelected();
    expect(s().project.regions).toEqual([]);
  });

  it('derived data takes features and regions into account without changing a plain project\'s result', () => {
    const { tools, bin } = arrangeAndFit(demoTools(), defaultBinSpec());
    const plain = derive(tools, bin);
    expect(derive(tools, bin, [], [])).toBe(plain); // empty lists are the same computation
    expect(deriveProject({ tools, bin, features: [], regions: [], kind: 'single' })).toBe(plain);
  });
});

// keep every test independent of the previous one's store
beforeEach(() => {
  s().replace(emptyProject());
  ui().select(null);
});
