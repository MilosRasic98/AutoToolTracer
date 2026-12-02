/**
 * The tool vault on a fake store: save / update / add-to-project round trip (geometry and the
 * registration of the cut-out picture preserved), projects carrying vault pictures (autosave and
 * .gtt), and vault export / import. Node-only: the picture maker is a stand-in for the canvas.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultBinSpec, defaultProjectDefaults, DEFAULT_OUTLINE_PARAMS, emptyProject } from '@/core/defaults';
import { applyAffine, bbox, invertAffine } from '@/core/geometry2d';
import type { Calibration, DetectedBlob, PhotoAnalysis, Project, PxBox, ToolItem, Vec2 } from '@/core/types';
import { demoTools, patchOutlineParams, patchProjectDefaults, patchTool, planPhotoSync, renameTool, setSizeCorrection, setUseProjectDefaults } from './actions';
import { getPhotoBlob, hasToolImage, setImageDecoder, toolImageSource } from './imageCache';
import { memoryStore, setEphemeralSession, setStorageBackend, storageIdle } from './kv';
import { createProject, exportProject, imageKey, importProjectFile, initLibrary, openProject, resetLibraryForTests, saveNow, useLibrary } from './library';
import { packProjectFile, unpackProjectFile } from './projectFile';
import { relinkTools } from './relink';
import { getProject, useProjectStore } from './store';
import { outlineSpan } from './toolGeometry';
import { useUi } from './ui';
import {
  allTags,
  cleanTags,
  cutoutImageToLocal,
  deleteVaultEntry,
  entryFromTool,
  exportVault,
  filterVault,
  importVaultFile,
  loadVault,
  normalizeVaultEntry,
  packVaultFile,
  patchVaultEntry,
  resetVaultForTests,
  toolFromEntry,
  unpackVaultFile,
  useVault,
  VAULT_ENTRY_PREFIX,
  VAULT_IMAGE_PREFIX,
  type VaultEntry,
} from './vault';
import { addVaultEntriesToProject, saveToolToVault, setVaultVerified, updateVaultEntryFromTool, vaultLink, type PictureMaker } from './vaultActions';

const s = () => useProjectStore.getState();
const vault = () => useVault.getState();
const tool = (id: string): ToolItem => getProject().tools.find((t) => t.id === id)!;

function rect(x: number, y: number, w: number, h: number): Vec2[] {
  return [
    { x, y },
    { x: x + w, y },
    { x: x + w, y: y + h },
    { x, y: y + h },
  ];
}

const BLOB: DetectedBlob = {
  id: 'b1',
  outerPx: rect(400, 300, 1380, 420),
  holesPx: [rect(600, 400, 100, 100)],
  areaPx: 1380 * 420 - 100 * 100,
  bboxPx: { x: 400, y: 300, w: 1380, h: 420 },
  centroidPx: { x: 1090, y: 510 },
  touchesBorder: false,
  kind: 'tool',
};
const ANALYSIS: PhotoAnalysis = { size: { width: 3000, height: 2000 }, blobs: [BLOB], coin: null, coinCandidates: [], warnings: [], elapsedMs: 1 };
const CAL: Calibration = { coinDiameterMm: 26, ellipse: { cx: 0, cy: 0, rx: 130, ry: 130, angleRad: 0 }, pxToMm: [0.1, 0, 0, -0.1, 0, 0], mmPerPx: 0.1, tiltDeg: 0 };

/** A tool traced from a "photo": 138 x 42 mm with a hole, px -> mm at 0.1 mm/px. */
function photoTool(): ToolItem {
  const t = relinkTools({ photoId: 'photo-1', tools: [], analysis: ANALYSIS, calibration: CAL, excluded: [], newId: () => crypto.randomUUID() }).tools[0]!;
  return { ...t, name: 'Flush cutters', placement: { x: 80, y: 50, rotationDeg: 30, flipped: false } };
}

const webp = (n: number): Blob => new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, n])], { type: 'image/webp' });

/**
 * Stand-in for the canvas: the cut-out covers the outline's photo-px bounding box plus 2 px, and
 * is stored at half that resolution (as the real one is reduced to a maximum side).
 */
const fakePicture: PictureMaker = async (t) => {
  const inv = invertAffine(t.pxToLocal);
  const b = bbox(t.outline.map((p) => applyAffine(inv, p)));
  const pxRect: PxBox = { x: Math.floor(b.minX - 2), y: Math.floor(b.minY - 2), w: Math.ceil(b.w + 4), h: Math.ceil(b.h + 4) };
  const size = { width: Math.round(pxRect.w / 2), height: Math.round(pxRect.h / 2) };
  return { blob: webp(Math.round(t.pocketDepthMm)), info: { size, pxToLocal: cutoutImageToLocal(t.pxToLocal, pxRect, size) }, thumb: 'data:image/webp;base64,AAAA' };
};
const noPicture: PictureMaker = async () => null;

const newInput = (name: string, kind: Project['kind'] = 'single') => ({ name, kind, bin: defaultBinSpec(), defaults: defaultProjectDefaults() });

let st: ReturnType<typeof memoryStore>;

beforeEach(async () => {
  setEphemeralSession(false);
  setImageDecoder(async () => ({ width: 692, height: 212 }));
  resetLibraryForTests();
  resetVaultForTests();
  s().replace(emptyProject());
  useUi.getState().select(null);
  st = memoryStore();
  setStorageBackend(st);
  await initLibrary();
  await loadVault();
});

afterEach(async () => {
  await storageIdle();
  setStorageBackend(null);
  setImageDecoder(null);
});

// ------------------------------------------------------------------------------------------
describe('saving a tool to the vault', () => {
  it('stores the final geometry (size correction baked in), the settings, and links the tool', async () => {
    await createProject(newInput('A'));
    s().update((p) => void p.tools.push(photoTool()));
    const id = getProject().tools[0]!.id;
    setSizeCorrection(id, 0.9); // the calipers said 10 % smaller
    patchTool(id, (t) => void (t.pocketDepthMm = 12.5));
    const before = tool(id);
    const steps = s().history.past.length;

    const entryId = (await saveToolToVault(id, fakePicture))!;
    const e = vault().entries[0]!;
    expect(e.id).toBe(entryId);
    expect(e.name).toBe('Flush cutters');
    expect(e.verified).toBe(false);
    expect(e.tags).toEqual([]);
    expect(e.createdAt).toBeGreaterThan(0);
    // the geometry is the tool's, as corrected: 138 mm x 0.9
    expect(e.outline).toEqual(before.outline);
    expect(e.outline).not.toBe(before.outline);
    expect(e.holes).toEqual(before.holes);
    expect(bbox(e.outline).w).toBeCloseTo(138 * 0.9, 6);
    expect(e.longestMm).toBeCloseTo(outlineSpan(before.outline)!.lengthMm, 9);
    expect(e.pocketDepthMm).toBe(12.5);
    expect(e.outlineParams).toEqual(DEFAULT_OUTLINE_PARAMS);
    expect(e.paramsAreOverride).toBe(false); // it simply followed the project
    expect(e.fingerCutouts.length).toBe(before.fingerCutouts.length);
    expect(e.image!.size.width).toBe(692); // the 1384 px wide cut-out at half resolution
    expect(Math.abs(e.image!.size.height - 212)).toBeLessThanOrEqual(1);
    expect(e.thumb).toMatch(/^data:image\//);
    expect('sizeCorrection' in e).toBe(false);

    // stored: the entry as plain JSON, the picture as a Blob
    expect((st.data.get(VAULT_ENTRY_PREFIX + entryId) as VaultEntry).name).toBe('Flush cutters');
    expect(st.data.get(VAULT_IMAGE_PREFIX + entryId)).toBeInstanceOf(Blob);

    // the tool is linked, and linking is not an undo step
    expect(tool(id).vaultId).toBe(entryId);
    expect(s().history.past.length).toBe(steps);
    expect(vaultLink(tool(id), vault().entries).state).toBe('saved');
    expect(vaultLink(photoTool(), vault().entries)).toEqual({ state: 'none', entry: null });
  });

  it('the picture stays registered with the shape: every image pixel maps to the same spot as its photo pixel', async () => {
    const t = photoTool();
    const pic = (await fakePicture(t))!;
    const inv = invertAffine(t.pxToLocal);
    const b = bbox(t.outline.map((p) => applyAffine(inv, p)));
    const pxRect = { x: Math.floor(b.minX - 2), y: Math.floor(b.minY - 2), w: Math.ceil(b.w + 4), h: Math.ceil(b.h + 4) };
    for (const photoPx of [...BLOB.outerPx, BLOB.centroidPx, { x: 612.5, y: 433.25 }]) {
      const local = applyAffine(t.pxToLocal, photoPx);
      // where that photo pixel is in the (half-resolution) cut-out picture
      const imagePx = { x: ((photoPx.x - pxRect.x) * pic.info.size.width) / pxRect.w, y: ((photoPx.y - pxRect.y) * pic.info.size.height) / pxRect.h };
      const viaImage = applyAffine(pic.info.pxToLocal, imagePx);
      expect(Math.hypot(viaImage.x - local.x, viaImage.y - local.y)).toBeLessThan(1e-9);
    }
    // like every px -> mm transform it flips y (the pocket seen from above looks like the photo)
    const m = pic.info.pxToLocal;
    expect(m[0] * m[3] - m[1] * m[2]).toBeLessThan(0);
    // the outline's corners land on the picture, inside its frame
    const toImage = invertAffine(m);
    for (const p of t.outline) {
      const q = applyAffine(toImage, p);
      expect(q.x).toBeGreaterThanOrEqual(0);
      expect(q.y).toBeGreaterThanOrEqual(0);
      expect(q.x).toBeLessThanOrEqual(pic.info.size.width);
      expect(q.y).toBeLessThanOrEqual(pic.info.size.height);
    }
  });

  it('a tool without a photo (a demo tool) is saved without a picture', async () => {
    await createProject(newInput('A'));
    s().update((p) => void (p.tools = demoTools()));
    const id = getProject().tools[0]!.id;
    const entryId = (await saveToolToVault(id, noPicture))!;
    expect(vault().entries[0]!.image).toBeNull();
    expect(vault().entries[0]!.thumb).toBe('');
    expect(st.data.has(VAULT_IMAGE_PREFIX + entryId)).toBe(false);
  });

  it('a deliberate override is remembered as one', async () => {
    await createProject(newInput('A'));
    s().update((p) => void p.tools.push(photoTool()));
    const id = getProject().tools[0]!.id;
    setUseProjectDefaults(id, false);
    patchOutlineParams(id, { clearanceMm: 0.35, shape: 'hull' });
    await saveToolToVault(id, fakePicture);
    const e = vault().entries[0]!;
    expect(e.paramsAreOverride).toBe(true);
    expect(e.outlineParams).toEqual({ ...DEFAULT_OUTLINE_PARAMS, clearanceMm: 0.35, shape: 'hull' });
  });

  it('"update vault entry": offered when the linked tool changed; keeps tags and notes; clears "verified" only when the fit changed', async () => {
    await createProject(newInput('A'));
    s().update((p) => void p.tools.push(photoTool()));
    const id = getProject().tools[0]!.id;
    const entryId = (await saveToolToVault(id, fakePicture))!;
    await patchVaultEntry(entryId, { tags: ['pliers', 'Knipex'], notes: 'left drawer', verified: true });
    const created = vault().entries[0]!.createdAt;
    expect(vaultLink(tool(id), vault().entries).state).toBe('saved');

    // a new name is a change, but not one that affects the fit
    renameTool(id, 'Knipex flush cutters');
    expect(vaultLink(tool(id), vault().entries).state).toBe('changed');
    expect(await updateVaultEntryFromTool(id, fakePicture)).toEqual({ clearedVerified: false });
    let e = vault().entries[0]!;
    expect(e.name).toBe('Knipex flush cutters');
    expect(e.verified).toBe(true);
    expect(e.tags).toEqual(['pliers', 'Knipex']);
    expect(e.notes).toBe('left drawer');
    expect(e.createdAt).toBe(created);
    expect(e.id).toBe(entryId);
    expect(vault().entries.length).toBe(1);
    expect(vaultLink(tool(id), vault().entries).state).toBe('saved');

    // a deeper pocket is: the print that verified the fit was of something else
    patchTool(id, (t) => void (t.pocketDepthMm = 15));
    expect(vaultLink(tool(id), vault().entries).state).toBe('changed');
    expect(await updateVaultEntryFromTool(id, fakePicture)).toEqual({ clearedVerified: true });
    e = vault().entries[0]!;
    expect(e.pocketDepthMm).toBe(15);
    expect(e.verified).toBe(false);
    expect(e.tags).toEqual(['pliers', 'Knipex']);

    await setVaultVerified(entryId, true);
    expect(vault().entries[0]!.verified).toBe(true);
    // project settings changing under a tool that follows them is not a change of the tool
    patchProjectDefaults({ outline: { clearanceMm: 1.2 } });
    expect(vaultLink(tool(id), vault().entries).state).toBe('saved');
    // ... but taking its own settings is
    setUseProjectDefaults(id, false);
    expect(vaultLink(tool(id), vault().entries).state).toBe('changed');

    // when no new picture can be made (the photo is gone) the stored one is kept
    const image = vault().entries[0]!.image;
    await updateVaultEntryFromTool(id, noPicture);
    expect(vault().entries[0]!.image).toEqual(image);
    expect(st.data.get(VAULT_IMAGE_PREFIX + entryId)).toBeInstanceOf(Blob);

    // the entry is gone: the tool is simply not linked any more
    await deleteVaultEntry(entryId);
    expect(vaultLink(tool(id), vault().entries).state).toBe('none');
    expect(await updateVaultEntryFromTool(id, fakePicture)).toBeNull();
    expect([...st.data.keys()].filter((k) => k.startsWith('gtt2/vault/'))).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------
describe('adding vault tools to a project', () => {
  /** Project A: the photographed tool, saved to the vault (optionally as an override). */
  async function saved(override = false): Promise<{ a: string; entry: VaultEntry; original: ToolItem }> {
    const a = await createProject(newInput('A'));
    s().update((p) => void p.tools.push(photoTool()));
    const id = getProject().tools[0]!.id;
    if (override) {
      setUseProjectDefaults(id, false);
      patchOutlineParams(id, { clearanceMm: 0.35, cornerRadiusMm: 2 });
    }
    setSizeCorrection(id, 0.95);
    await saveToolToVault(id, fakePicture);
    return { a, entry: vault().entries[0]!, original: tool(id) };
  }

  it('the round trip preserves the geometry and the picture registration; the tool depends on no photo', async () => {
    const { entry, original } = await saved();
    const b = await createProject({ ...newInput('B'), defaults: { outline: { ...DEFAULT_OUTLINE_PARAMS, clearanceMm: 0.9 }, pocketDepthMm: 20, autoFingerCutout: false } });
    const [toolId] = await addVaultEntriesToProject([entry.id]);
    const t = tool(toolId!);

    // same shape, to the last digit
    expect(t.outline).toEqual(original.outline);
    expect(t.holes).toEqual(original.holes);
    expect(t.pocketDepthMm).toBe(original.pocketDepthMm); // the tool's thickness travels with it
    expect(t.fingerCutouts.map(({ id: _id, ...c }) => c)).toEqual(original.fingerCutouts.map(({ id: _id, ...c }) => c));
    expect(t.fingerCutouts[0]!.id).not.toBe(original.fingerCutouts[0]!.id);
    expect(t.sizeCorrection).toBeUndefined(); // baked into the outline
    expect(t.name).toBe('Flush cutters');
    expect(t.vaultId).toBe(entry.id);
    expect(vaultLink(t, vault().entries).state).toBe('saved');

    // its picture: registered in the project under its own id, mapped by the entry's affine
    expect(t.photoId).toBe('');
    expect(t.imageId).toMatch(/^img-/);
    expect(toolImageSource(t)).toBe(t.imageId);
    expect(hasToolImage(t)).toBe(true);
    expect(getPhotoBlob(t.imageId!)).toBeInstanceOf(Blob);
    expect(t.pxToLocal).toEqual(entry.image!.pxToLocal);
    // a photo pixel of the original and the matching pixel of the picture land on the same spot of the new tool
    const centre = applyAffine(original.pxToLocal, BLOB.centroidPx);
    const imagePx = applyAffine(invertAffine(entry.image!.pxToLocal), centre);
    const back = applyAffine(t.pxToLocal, imagePx);
    expect(Math.hypot(back.x - centre.x, back.y - centre.y)).toBeLessThan(1e-9);

    // saved with project settings -> it takes THIS project's settings
    expect(t.useProjectDefaults).toBe(true);
    expect(t.outlineParams.clearanceMm).toBe(0.9);
    patchProjectDefaults({ outline: { clearanceMm: 1.3 } });
    expect(tool(toolId!).outlineParams.clearanceMm).toBe(1.3);

    // first tool of the project: laid out, the single holder sized for it, and selected
    expect(t.placement).not.toBeNull();
    expect(getProject().bin.unitsX).toBeGreaterThanOrEqual(3);
    expect(useUi.getState().selectedToolId).toBe(toolId);
    expect(useLibrary.getState().openId).toBe(b);
  });

  it('a deliberate override stays an override in the new project', async () => {
    const { entry } = await saved(true);
    await createProject({ ...newInput('B'), defaults: { ...defaultProjectDefaults(), outline: { ...DEFAULT_OUTLINE_PARAMS, clearanceMm: 0.9 } } });
    const [toolId] = await addVaultEntriesToProject([entry.id]);
    const t = tool(toolId!);
    expect(t.useProjectDefaults).toBe(false);
    expect(t.outlineParams).toEqual({ ...DEFAULT_OUTLINE_PARAMS, clearanceMm: 0.35, cornerRadiusMm: 2 });
    patchProjectDefaults({ outline: { clearanceMm: 2 } });
    expect(tool(toolId!).outlineParams.clearanceMm).toBe(0.35);
  });

  it('several entries arrive in one undo step; with a layout already there they wait in the tray', async () => {
    const { entry } = await saved();
    await createProject(newInput('B'));
    s().update((p) => void (p.tools = demoTools().map((t, i) => ({ ...t, placement: { x: 30 + 40 * i, y: 40, rotationDeg: 0, flipped: false } }))));
    const steps = s().history.past.length;
    const ids = await addVaultEntriesToProject([entry.id, entry.id, 'no-such-entry']);
    expect(ids.length).toBe(1); // an entry is added once per request; unknown ids are ignored
    const again = await addVaultEntriesToProject([entry.id]);
    expect(getProject().tools.length).toBe(6);
    expect(tool(ids[0]!).placement).toBeNull();
    expect(tool(again[0]!).name).toBe('Flush cutters 2');
    expect(tool(again[0]!).imageId).not.toBe(tool(ids[0]!).imageId);
    expect(s().history.past.length).toBe(steps + 2);
    s().undo();
    s().undo();
    expect(getProject().tools.length).toBe(4);
  });

  it('photo re-detection never touches a vault tool', async () => {
    const { entry } = await saved();
    await createProject(newInput('B'));
    const [toolId] = await addVaultEntriesToProject([entry.id]);
    const t = tool(toolId!);
    // a detection of any photo, even one whose id is the empty string a vault tool carries
    for (const photoId of ['some-photo', '']) {
      const res = relinkTools({ photoId, tools: getProject().tools, analysis: ANALYSIS, calibration: CAL, excluded: [], newId: () => crypto.randomUUID() });
      expect(res.tools[0]).toBe(t);
      expect(res.removedIds).toEqual([]);
    }
    const project: Project = {
      ...getProject(),
      photos: [{ id: 'ph', name: 'p', size: { width: 3000, height: 2000 }, url: '', coinDiameterMm: 26, seg: { sensitivity: 0.5, shadowRejection: 0.5, cleanup: 0.5, minAreaFraction: 0.0005, refine: 'none' }, strokes: [], coinOverride: CAL.ellipse, analysis: ANALYSIS, calibration: null }],
    };
    const patch = planPhotoSync(project, 'ph')!;
    expect(patch.tools.has(toolId!)).toBe(false);
    expect(patch.removed.has(toolId!)).toBe(false);
    expect(patch.created.length).toBe(1); // the photo's own blob becomes its own tool
  });

  it('the picture travels inside the project: autosave, reopen, duplicate-free export and import', async () => {
    const { a, entry } = await saved();
    const b = await createProject(newInput('B'));
    const [toolId] = await addVaultEntriesToProject([entry.id]);
    const imageId = tool(toolId!).imageId!;
    const picture = getPhotoBlob(imageId)!;
    await saveNow();
    await storageIdle();
    // stored with the project, under the project's own keys
    expect(st.data.get(imageKey(b, imageId))).toBe(picture);
    expect((st.data.get(`gtt2/project/${b}`) as Project).tools[0]!.imageId).toBe(imageId);
    expect((st.data.get(`gtt2/project/${b}`) as Project).photos).toEqual([]);

    // the vault can lose the entry: the project does not depend on it
    await deleteVaultEntry(entry.id);
    await openProject(a);
    expect(getPhotoBlob(imageId)).toBeNull(); // another project is open
    await openProject(b);
    const reopened = tool(toolId!);
    expect(reopened.imageId).toBe(imageId);
    expect(hasToolImage(reopened)).toBe(true);
    expect(getPhotoBlob(imageId)).toBe(picture);
    expect(reopened.pxToLocal).toEqual(entry.image!.pxToLocal);
    await storageIdle();
    expect(st.data.has(imageKey(b, imageId))).toBe(true); // not pruned: a tool uses it

    // .gtt: the picture is in the file and comes back on import
    const file = await exportProject(b);
    const un = unpackProjectFile(file.bytes);
    expect(un.project.tools[0]!.imageId).toBe(imageId);
    expect(un.imageBytes.get(imageId)!.length).toBe(picture.size);
    expect(un.photoBytes.size).toBe(0);
    const c = await importProjectFile(new Blob([file.bytes as BlobPart]));
    await storageIdle();
    expect(c).not.toBe(b);
    expect(getProject().tools[0]!.imageId).toBe(imageId);
    expect(hasToolImage(getProject().tools[0]!)).toBe(true);
    expect((st.data.get(imageKey(c, imageId)) as Blob).type).toBe('image/webp');
    expect(getProject().tools[0]!.outline).toEqual(reopened.outline);

    // once no tool uses the picture any more it is pruned at the next open
    s().update((p) => void (p.tools = []));
    await saveNow();
    await openProject(b);
    await openProject(c);
    await storageIdle();
    expect(st.data.has(imageKey(c, imageId))).toBe(false);
    expect(st.data.has(imageKey(b, imageId))).toBe(true);
  });

  it('project files: pictures of vault tools are packed and unpacked; older files have none', () => {
    const vaultTool: ToolItem = { ...demoTools()[0]!, photoId: '', imageId: 'img-1', vaultId: 'v1' };
    const project: Project = { ...emptyProject(), tools: [vaultTool, { ...demoTools()[1]!, imageId: 'img-1' }, demoTools()[2]!] };
    const bytes = packProjectFile(project, new Map(), new Map([['img-1', new Uint8Array([9, 8, 7])], ['unused', new Uint8Array([1])]]));
    const back = unpackProjectFile(bytes);
    expect([...back.imageBytes.keys()]).toEqual(['img-1']); // once, and nothing unused
    expect(Array.from(back.imageBytes.get('img-1')!)).toEqual([9, 8, 7]);
    expect(back.project.tools[0]!.imageId).toBe('img-1');
    expect(back.project.tools[0]!.photoId).toBe('');
    expect(back.project.tools[2]!.imageId).toBeUndefined();
    expect(unpackProjectFile(packProjectFile({ ...emptyProject(), tools: demoTools() }, new Map())).imageBytes.size).toBe(0);
  });

  it('entry <-> tool is a pure round trip', () => {
    const t = photoTool();
    const entry = entryFromTool(t, { id: 'e1', now: 1000, image: null, thumb: '' });
    const made = toolFromEntry(entry, { id: 't2', imageId: 'ignored-without-a-picture', defaults: defaultProjectDefaults(), newId: () => 'c' });
    expect(made.outline).toEqual(t.outline);
    expect(made.imageId).toBeUndefined();
    expect(made.pxToLocal).toEqual([1, 0, 0, -1, 0, 0]);
    expect(made.placement).toBeNull();
    expect(made.manualOutline).toBe(true); // nothing can re-trace it
    expect(entryFromTool(made, { id: 'e1', now: 2000, image: null, thumb: '', previous: { ...entry, verified: true } }).verified).toBe(true);
    expect(entryFromTool({ ...made, pocketDepthMm: 3 }, { id: 'e1', now: 2000, image: null, thumb: '', previous: { ...entry, verified: true } }).verified).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------
describe('vault files', () => {
  async function threeEntries(): Promise<VaultEntry[]> {
    await createProject(newInput('A'));
    s().update((p) => void (p.tools = [photoTool(), ...demoTools().slice(0, 2)]));
    const ids = getProject().tools.map((t) => t.id);
    await saveToolToVault(ids[0]!, fakePicture);
    await saveToolToVault(ids[1]!, noPicture);
    await saveToolToVault(ids[2]!, noPicture);
    const cutters = vault().entries.find((e) => e.name === 'Flush cutters')!;
    await patchVaultEntry(cutters.id, { tags: 'pliers, Knipex ,pliers', notes: 'Top drawer', verified: true });
    return vault().entries;
  }

  it('exports the whole vault as one file and imports it into an empty vault (another browser)', async () => {
    const entries = await threeEntries();
    const bytes = await exportVault();
    const un = unpackVaultFile(bytes);
    expect(un.skipped).toBe(0);
    expect(un.entries).toEqual(entries);
    expect(un.images.size).toBe(1);

    // "another browser": empty storage
    resetVaultForTests();
    setStorageBackend(memoryStore());
    await loadVault();
    expect(vault().entries).toEqual([]);
    const res = await importVaultFile(new Blob([bytes as BlobPart]));
    expect(res).toEqual({ added: 3, updated: 0, unchanged: 0, skipped: 0 });
    expect(vault().entries).toEqual(entries);
    const cutters = vault().entries.find((e) => e.name === 'Flush cutters')!;
    expect(cutters.tags).toEqual(['pliers', 'Knipex']);
    expect(cutters.verified).toBe(true);
    expect(cutters.image).not.toBeNull();

    // importing the same file again changes nothing
    expect(await importVaultFile(new Blob([bytes as BlobPart]))).toEqual({ added: 0, updated: 0, unchanged: 3, skipped: 0 });
    expect(vault().entries.length).toBe(3);

    // and it survives a reload from storage, pictures included
    resetVaultForTests();
    await loadVault();
    expect(vault().entries).toEqual(entries);
    await createProject(newInput('Elsewhere'));
    const [toolId] = await addVaultEntriesToProject([cutters.id]);
    expect(hasToolImage(tool(toolId!))).toBe(true);
  });

  it('merging: a newer version replaces, an older one is ignored, nothing is ever removed', async () => {
    const entries = await threeEntries();
    const cutters = entries.find((e) => e.name === 'Flush cutters')!;
    const wrench = entries.find((e) => e.name === 'Combination wrench')!;
    const older = { ...cutters, name: 'Old name', updatedAt: cutters.updatedAt - 1000 };
    const newer = { ...wrench, name: 'Renamed elsewhere', updatedAt: wrench.updatedAt + 1000 };
    const extra = { ...wrench, id: 'brand-new', name: 'Another tool' };
    const file = packVaultFile([older, newer, extra], new Map());
    const res = await importVaultFile(new Blob([file as BlobPart]));
    expect(res).toEqual({ added: 1, updated: 1, unchanged: 1, skipped: 0 });
    expect(vault().entries.length).toBe(4);
    expect(vault().entries.find((e) => e.id === cutters.id)!.name).toBe('Flush cutters');
    expect(vault().entries.find((e) => e.id === newer.id)!.name).toBe('Renamed elsewhere');
    expect(st.data.has(VAULT_IMAGE_PREFIX + cutters.id)).toBe(true);
  });

  it('rejects what is not a vault file, with a readable message; unsound entries are skipped', async () => {
    await threeEntries();
    await expect(importVaultFile(new Blob([new Uint8Array([1, 2, 3])]))).rejects.toThrow(/not a tool vault/);
    const projectFile = packProjectFile({ ...emptyProject(), tools: demoTools() }, new Map());
    await expect(importVaultFile(new Blob([projectFile as BlobPart]))).rejects.toThrow(/project file, not a tool vault/);
    expect(vault().entries.length).toBe(3);

    const good = vault().entries[0]!;
    const file = packVaultFile(
      [{ ...good, id: 'ok' }, { ...good, id: 'bad-outline', outline: [{ x: 0, y: 0 }] }, { ...good, id: '' }, { ...good, id: 'ok' }] as VaultEntry[],
      new Map(),
    );
    const un = unpackVaultFile(file);
    expect(un.entries.map((e) => e.id)).toEqual(['ok']);
    expect(un.skipped).toBe(3);
    expect(un.entries[0]!.image).toBeNull(); // its picture is not in the file
  });

  it('entries read from storage or a file are validated like tools', () => {
    const tri = [{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 0, y: 40 }];
    const e = normalizeVaultEntry({
      id: 'e',
      name: '',
      tags: ['a', 7, 'A', '  b  '],
      notes: 12,
      verified: 'yes',
      outline: tri,
      holes: 'none',
      pocketDepthMm: 1e9,
      outlineParams: { clearanceMm: 'x' },
      fingerCutouts: [{ shape: 'circle', x: 'left', y: 0, diameterMm: 20 }],
      image: { size: { width: 100, height: 50 }, pxToLocal: [0, 0, 0, 0, 0, 0] },
      thumb: 'javascript:alert(1)',
    })!;
    expect(e.name).toBe('Tool');
    expect(e.tags).toEqual(['a', 'b']);
    expect(e.notes).toBe('');
    expect(e.verified).toBe(false);
    expect(e.pocketDepthMm).toBe(150);
    expect(e.outlineParams).toEqual(DEFAULT_OUTLINE_PARAMS);
    expect(e.fingerCutouts).toEqual([]);
    expect(e.image).toBeNull(); // a singular affine cannot register a picture
    expect(e.thumb).toBe('');
    expect(e.longestMm).toBeCloseTo(50, 9);
    expect(e.paramsAreOverride).toBe(false);
    expect(normalizeVaultEntry({ id: 'x', outline: 'nope' })).toBeNull();
    expect(normalizeVaultEntry(null)).toBeNull();
    expect(JSON.stringify(e).includes('NaN')).toBe(false);
  });

  it('edits made in quick succession do not overwrite each other', async () => {
    const entries = await threeEntries();
    const id = entries[0]!.id;
    // leaving the tags field by clicking "verified" while the notes are still being saved: none awaited
    const all = [patchVaultEntry(id, { tags: 'a, b, c' }), patchVaultEntry(id, { notes: 'kept' }), patchVaultEntry(id, { verified: true }), patchVaultEntry(id, { name: 'Renamed' })];
    await Promise.all(all);
    const e = vault().entries.find((x) => x.id === id)!;
    expect([e.tags, e.notes, e.verified, e.name]).toEqual([['a', 'b', 'c'], 'kept', true, 'Renamed']);
    expect((st.data.get(VAULT_ENTRY_PREFIX + id) as VaultEntry).tags).toEqual(['a', 'b', 'c']);
    expect((st.data.get(VAULT_ENTRY_PREFIX + id) as VaultEntry).notes).toBe('kept');
  });

  it('search, tag and verified filters', async () => {
    const entries = await threeEntries();
    expect(cleanTags(' pliers;Pliers,  side   cutters \n x')).toEqual(['pliers', 'side cutters', 'x']);
    expect(allTags(entries)).toEqual(['Knipex', 'pliers']);
    expect(filterVault(entries, {}).length).toBe(3);
    expect(filterVault(entries, { text: 'flush' }).map((e) => e.name)).toEqual(['Flush cutters']);
    expect(filterVault(entries, { text: 'top DRAWER' }).length).toBe(1); // notes are searched
    expect(filterVault(entries, { text: 'knipex cutters' }).length).toBe(1); // every word must match
    expect(filterVault(entries, { text: 'hammer' })).toEqual([]);
    expect(filterVault(entries, { tag: 'PLIERS' }).length).toBe(1);
    expect(filterVault(entries, { verifiedOnly: true }).map((e) => e.name)).toEqual(['Flush cutters']);
    expect(filterVault(entries, { verifiedOnly: true, text: 'wrench' })).toEqual([]);
  });
});
