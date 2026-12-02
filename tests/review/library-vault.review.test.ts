/**
 * Regression tests for the project library, the tool vault and inherited settings. The
 * "before the fix" notes record what older versions did. Node-only, on a fake key-value store.
 */
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultBinSpec, defaultProjectDefaults, emptyProject } from '@/core/defaults';
import type { DetectedBlob, PhotoAnalysis, PhotoRecord, Project, ToolItem } from '@/core/types';
import { addPhotoBlob, applySyncPatch, cleanAngleDeg, demoTools, patchBin, planPhotoSync, renameTool, rotateTool } from '@/state/actions';
import { getPhotoBlob, hasPhoto, isPhotoUnreadable, MAX_PHOTO_SIDE_PX, registerPhoto, setImageDecoder } from '@/state/imageCache';
import { isLegacyKey, isSafeId, isStorageFallback, LEGACY_PHOTO_PREFIX, LEGACY_PROJECT_KEY, setEphemeralSession, setStorageBackend, storageIdle, type KeyValueStore } from '@/state/kv';
import { normalizeProject } from '@/state/projectSchema';
import {
  createProject,
  exportProject,
  importProjectFile,
  INDEX_KEY,
  initLibrary,
  LEGACY_IMPORT_ID,
  normalizeIndex,
  openProject,
  photoKey,
  projectKey,
  renameProject,
  resetLibraryForTests,
  saveNow,
  useLibrary,
} from '@/state/library';
import { packProjectFile, unpackProjectFile, unzipOnly } from '@/state/projectFile';
import { getProject, useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';
import { cutoutImageToLocal, entryFromTool, importVaultFile, loadVault, packVaultFile, resetVaultForTests, toolDiffersFromEntry, unpackVaultFile, useVault, type VaultEntry } from '@/state/vault';
import { addVaultEntriesToProject, saveToolToVault, updateVaultEntryFromTool, vaultLink, type PictureMaker } from '@/state/vaultActions';

type Fake = KeyValueStore & { data: Map<string, unknown>; writes: number; failWrites: boolean };

function fakeStore(initial: Record<string, unknown> = {}): Fake {
  const data = new Map<string, unknown>(Object.entries(initial));
  const st: Fake = {
    data,
    writes: 0,
    failWrites: false,
    get: async (k) => data.get(k),
    set: async (k, v) => {
      if (st.failWrites) throw new Error('QuotaExceededError (simulated)');
      st.writes++;
      data.set(k, v);
    },
    del: async (k) => {
      if (st.failWrites) throw new Error('QuotaExceededError (simulated)');
      st.writes++;
      data.delete(k);
    },
    keys: async () => [...data.keys()],
  };
  return st;
}

const jpeg = (n: number): Blob => new Blob([new Uint8Array([0xff, 0xd8, n, n, n])], { type: 'image/jpeg' });

function photo(id: string): PhotoRecord {
  return {
    id,
    name: `${id}.jpg`,
    size: { width: 40, height: 30 },
    url: '',
    coinDiameterMm: 26,
    seg: { sensitivity: 0.5, shadowRejection: 0.5, cleanup: 0.5, minAreaFraction: 0.0005, refine: 'none' },
    strokes: [],
    coinOverride: null,
    analysis: null,
    calibration: null,
    excludedBlobs: [],
  };
}

const s = () => useProjectStore.getState();
const lib = () => useLibrary.getState();
const newInput = (name: string, kind: Project['kind'] = 'single') => ({ name, kind, bin: defaultBinSpec(), defaults: defaultProjectDefaults() });

function newSession(): void {
  resetLibraryForTests();
  s().replace(emptyProject());
  useUi.getState().select(null);
}

/** A .gtt file (as bytes in a Blob) of a project with the given id and one photo. */
function gttFile(id: string, name: string, photoId: string, bytes: Uint8Array): Blob {
  const p: Project = { ...emptyProject(), id, name, photos: [photo(photoId)] };
  return new Blob([packProjectFile(p, new Map([[photoId, bytes]])) as BlobPart]);
}

let st: Fake;

beforeEach(async () => {
  setEphemeralSession(false);
  setImageDecoder(async () => ({ width: 40, height: 30 }));
  newSession();
  resetVaultForTests();
  st = fakeStore();
  setStorageBackend(st);
});

afterEach(async () => {
  await storageIdle();
  setStorageBackend(null);
  setEphemeralSession(false);
  setImageDecoder(null);
});

describe('review: library', () => {
  it('export after a failed autosave: the file contains what the user sees, not the stale stored copy', async () => {
    await initLibrary();
    const id = await createProject(newInput('A'));
    await storageIdle();
    patchBin({ unitsX: 9 });
    st.failWrites = true;
    await saveNow();
    expect(lib().error).toMatch(/Export the project to a file to be safe/); // what the app tells the user to do
    const file = await exportProject(id);
    expect(unpackProjectFile(file.bytes).project.bin.unitsX).toBe(9); // before the fix: 3 (the stored copy)
  });

  it('renaming the open project, then undoing an earlier edit, keeps the new name', async () => {
    await initLibrary();
    const id = await createProject(newInput('Drawer'));
    patchBin({ unitsX: 5 }); // an ordinary edit (one undo step)
    await renameProject(id, 'Tool cart, drawer 1');
    s().undo(); // undo the bin change
    await saveNow();
    await storageIdle();
    expect(getProject().name).toBe('Tool cart, drawer 1'); // before the fix: 'Drawer'
    expect((st.data.get(projectKey(id)) as Project).name).toBe('Tool cart, drawer 1');
  });

  it('a photo still being decoded when the user switches project is not added to the OTHER project', async () => {
    await initLibrary();
    const a = await createProject(newInput('A'));
    const b = await createProject(newInput('B'));
    await openProject(a);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = jpeg(9);
    setImageDecoder(async (blob) => {
      if (blob === slow) await gate; // a big phone photo takes a while to decode
      return { width: 40, height: 30 };
    });
    const adding = addPhotoBlob(slow, 'big.jpg'); // dropped into A
    await openProject(b); // user switches while it decodes
    release();
    await adding;
    await saveNow();
    await storageIdle();
    expect((st.data.get(projectKey(b)) as Project).photos.length).toBe(0); // before the fix: B got A's photo
  });

  it('a photo that fails to decode once (memory pressure, a browser hiccup) is kept in storage', async () => {
    await initLibrary();
    const a = await createProject(newInput('A'));
    const blob = jpeg(7);
    await registerPhoto('ph', blob);
    s().update((p) => void p.photos.push({ ...photo('ph'), url: 'blob:x' }));
    await saveNow();
    await storageIdle();
    expect(st.data.get(photoKey(a, 'ph'))).toBe(blob);

    // next session: decoding fails this one time
    newSession();
    setImageDecoder(async () => {
      throw new Error('out of memory');
    });
    await initLibrary();
    patchBin({ unitsX: 4 }); // any edit
    await saveNow();
    await storageIdle();

    // the session after that: decoding works again, but ...
    newSession();
    setImageDecoder(async () => ({ width: 40, height: 30 }));
    await initLibrary();
    await storageIdle();
    expect(st.data.get(photoKey(a, 'ph'))).toBe(blob); // before the fix: the blob was pruned
  });

  // An id with a "/" is never used as a storage-key part, so the import of "p/q" gets a fresh
  // id. The test checks that rule and that the first project's photo survives the second import.
  it('an imported project whose id is a prefix path of another ("p" vs "p/q") does not delete the other one\'s photos when opened', async () => {
    await initLibrary();
    const q = await importProjectFile(gttFile('p/q', 'PQ', 'ph', new Uint8Array([0xff, 0xd8, 1])));
    await storageIdle();
    expect(q).toMatch(/^[A-Za-z0-9_-]{1,64}$/); // the file's id "p/q" was NOT used as a storage-key part
    expect([...st.data.keys()].some((k) => k.includes('p/q'))).toBe(false);
    expect(st.data.get(photoKey(q, 'ph'))).toBeInstanceOf(Blob);
    const p = await importProjectFile(gttFile('p', 'P', 'other', new Uint8Array([0xff, 0xd8, 2])));
    await storageIdle(); // opening "p" prunes what is directly under gtt2/photo/p/ and nothing else
    expect(p).toBe('p'); // a plain id from a file is kept
    expect(st.data.get(photoKey(q, 'ph'))).toBeInstanceOf(Blob); // (failed before the fix: deleted)
    expect(st.data.get(photoKey('p', 'other'))).toBeInstanceOf(Blob);
    expect(lib().projects.map((m) => m.name).sort()).toEqual(['P', 'PQ']);
  });

  it('same, for data already stored: keys of a project whose id contains "/" are never touched through another project', async () => {
    // what older versions could leave behind: a record and a photo stored under the id "p/q"
    const rec: Project = { ...emptyProject(), id: 'p/q', name: 'PQ', photos: [photo('ph')] };
    const blob = jpeg(1);
    st.data.set(`gtt2/project/p/q`, JSON.parse(JSON.stringify(rec)));
    st.data.set(`gtt2/photo/p/q/ph`, blob);
    await initLibrary();
    const p = await importProjectFile(gttFile('p', 'P', 'other', new Uint8Array([0xff, 0xd8, 2])));
    await storageIdle();
    patchBin({ unitsX: 5 });
    await saveNow();
    const { deleteProject, duplicateProject } = await import('@/state/library');
    await duplicateProject(p);
    await deleteProject(p);
    newSession();
    await initLibrary(); // start-up tidying (orphan sweep) must leave it alone too
    await storageIdle();
    expect(st.data.get('gtt2/photo/p/q/ph')).toBe(blob);
    expect(st.data.has('gtt2/project/p/q')).toBe(true);
    // and nothing can be opened, deleted or copied under such an id
    await expect(openProject('p/q')).rejects.toThrow(/not a valid project id/);
    await expect(deleteProject('p/q')).rejects.toThrow(/not a valid project id/);
    await expect(duplicateProject('p/q')).rejects.toThrow(/not a valid project id/);
  });

  it('a full disk at start-up (index cannot be rewritten) keeps every stored project visible for the session', async () => {
    // a record that is not in the index yet (a save whose index write was cut off)
    const rec: Project = { ...emptyProject(), id: 'p1', name: 'Tuned drawer', tools: demoTools() };
    st.data.set(projectKey('p1'), JSON.parse(JSON.stringify(rec)));
    st.data.set(INDEX_KEY, { version: 1, projects: [], openId: null, trash: [], legacy: { at: 1, projectId: null } });
    st.failWrites = true; // QuotaExceeded: reads work, writes do not
    await initLibrary();
    expect(isStorageFallback()).toBe(false); // before the fix: the session moved to memory
    expect(lib().projects.map((m) => m.id)).toEqual(['p1']); // before the fix: []
  });

  it('a .gtt whose id is "legacy-autosave" (every migrated project has it) does not hijack a legacy import that has not completed yet', async () => {
    const legacy = {
      version: 1,
      photos: [{ ...photo('old'), url: '' }],
      tools: demoTools().map((t) => ({ ...t, photoId: 'old' })),
      bin: defaultBinSpec(),
    };
    st.data.set(LEGACY_PROJECT_KEY, JSON.parse(JSON.stringify(legacy)));
    st.data.set(`${LEGACY_PHOTO_PREFIX}old`, jpeg(3));
    st.failWrites = true; // first start: the import fails (quota)
    await initLibrary();
    await storageIdle();
    st.failWrites = false;
    // the user imports a project exported from another browser, where it was the migrated one
    await importProjectFile(gttFile(LEGACY_IMPORT_ID, 'From the laptop', 'x', new Uint8Array([0xff, 0xd8, 5])));
    await storageIdle();
    newSession();
    await initLibrary(); // the legacy import is retried ... and finds "its" record already there
    await storageIdle();
    const idx = normalizeIndex(st.data.get(INDEX_KEY));
    const names = idx.projects.map((m) => m.name);
    expect(names).toContain('From the laptop');
    expect(idx.projects.length).toBe(2); // before the fix: 1 (the old autosave is never imported, and is marked done)
  });
});

describe('review: vault', () => {
  it('undo after "Save to vault" keeps the tool linked to its entry', async () => {
    await initLibrary();
    await loadVault();
    await createProject(newInput('A'));
    s().update((p) => void (p.tools = demoTools()));
    const id = getProject().tools[0]!.id;
    patchBin({ wallMm: 2 }); // some edit before saving
    const entryId = await saveToolToVault(id, async () => null);
    expect(getProject().tools[0]!.vaultId).toBe(entryId);
    s().undo(); // undo the wall change
    expect(getProject().tools[0]!.vaultId).toBe(entryId); // before the fix: undefined
    expect(vaultLink(getProject().tools[0]!, useVault.getState().entries).state).not.toBe('none');
  });

  it('"Update vault entry" keeps "verified" when only the PROJECT\'s settings differ and the link says nothing changed', () => {
    const base: ToolItem = { ...demoTools()[0]!, useProjectDefaults: true };
    const saved: VaultEntry = { ...entryFromTool(base, { id: 'e1', now: 1, image: null, thumb: '' }), verified: true };
    // the same tool added to a project whose defaults have another clearance, then renamed
    const inOtherProject: ToolItem = { ...base, name: 'Wrench 13', outlineParams: { ...base.outlineParams, clearanceMm: base.outlineParams.clearanceMm + 0.4 } };
    expect(toolDiffersFromEntry({ ...inOtherProject, name: base.name }, saved)).toBe(false); // the fit did not change
    const updated = entryFromTool(inOtherProject, { id: 'e1', now: 2, image: null, thumb: '', previous: saved });
    expect(updated.verified).toBe(true); // before the fix: cleared because the project's clearance differs
  });
});

// ------------------------------------------------------------------------------------------
// Further regression tests for the items above and for related risks.
// ------------------------------------------------------------------------------------------

const webp = (n: number): Blob => new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, n])], { type: 'image/webp' });
/** A picture maker that needs no canvas: a 100 x 50 px picture registered with the tool. */
const picture: PictureMaker = async (t) => ({
  blob: webp(1),
  info: { size: { width: 100, height: 50 }, pxToLocal: cutoutImageToLocal(t.pxToLocal, { x: -50, y: -25, w: 100, h: 50 }, { width: 100, height: 50 }) },
  thumb: 'data:image/webp;base64,AAAA',
});

describe('review follow-up: what is on screen is what is kept (items 1, 2)', () => {
  it('a photo that could not be decoded stays in the project, is marked, and is exported and saved with its pixels', async () => {
    await initLibrary();
    const a = await createProject(newInput('A'));
    const blob = jpeg(7);
    await registerPhoto('ph', blob);
    s().update((p) => void p.photos.push({ ...photo('ph'), url: 'blob:x' }));
    await saveNow();
    await storageIdle();

    newSession();
    setImageDecoder(async () => {
      throw new Error('out of memory');
    });
    await initLibrary();
    expect(getProject().photos.map((p) => p.id)).toEqual(['ph']); // the record is still there
    expect(getProject().photos[0]!.url).toBe(''); // ... but there is nothing to show
    expect(isPhotoUnreadable('ph')).toBe(true); // what the sidebar and the photo view mark
    expect(hasPhoto('ph')).toBe(false); // so no detection is attempted on it
    expect(getPhotoBlob('ph')).toBe(blob);
    const file = await exportProject(a);
    expect(Array.from(unpackProjectFile(file.bytes).photoBytes.get('ph')!)).toEqual([0xff, 0xd8, 7, 7, 7]);
    patchBin({ unitsX: 4 });
    await saveNow();
    await storageIdle();
    expect((st.data.get(projectKey(a)) as Project).photos.length).toBe(1);
    expect(st.data.get(photoKey(a, 'ph'))).toBe(blob);
  });

  it('exporting the open project works when nothing of it could be stored at all, photos included', async () => {
    await initLibrary();
    const a = await createProject(newInput('A'));
    await storageIdle();
    st.failWrites = true;
    await registerPhoto('ph', jpeg(4));
    s().update((p) => {
      p.photos.push({ ...photo('ph'), url: 'blob:x' });
      p.tools = demoTools();
    });
    await saveNow();
    expect(st.data.has(photoKey(a, 'ph'))).toBe(false); // the photo never reached storage
    const un = unpackProjectFile((await exportProject(a)).bytes);
    expect(un.project.tools.length).toBe(4);
    expect(Array.from(un.photoBytes.get('ph')!)).toEqual([0xff, 0xd8, 4, 4, 4]);
  });

  it('leaving a project the browser could not save is refused instead of silently dropping the changes', async () => {
    await initLibrary();
    const a = await createProject(newInput('A'));
    const b = await createProject(newInput('B'));
    await storageIdle();
    patchBin({ unitsX: 9 });
    st.failWrites = true;
    await expect(openProject(a)).rejects.toThrow(/could not save/);
    await expect(createProject(newInput('C'))).rejects.toThrow(/could not save/);
    expect(lib().openId).toBe(b);
    expect(getProject().bin.unitsX).toBe(9); // still here, still exportable
    expect(lib().busy).toBe(false);
    st.failWrites = false;
    await openProject(a); // room again: the change is saved on the way out
    expect((st.data.get(projectKey(b)) as Project).bin.unitsX).toBe(9);
  });
});

describe('review follow-up: work that finishes after a project switch (item 3)', () => {
  it('tools being added from the vault when the user switches project are added to neither project', async () => {
    await initLibrary();
    await loadVault();
    const a = await createProject(newInput('A'));
    s().update((p) => void (p.tools = demoTools()));
    const entryId = (await saveToolToVault(getProject().tools[0]!.id, picture))!;
    const b = await createProject(newInput('B'));
    await openProject(a);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setImageDecoder(async () => {
      await gate; // the vault picture takes a while to decode
      return { width: 100, height: 50 };
    });
    const adding = addVaultEntriesToProject([entryId]);
    await new Promise((r) => setTimeout(r, 0));
    setImageDecoder(async () => ({ width: 40, height: 30 }));
    await openProject(b); // the user switches while the picture is still being decoded
    release();
    expect(await adding).toEqual([]);
    await saveNow();
    await storageIdle();
    expect(getProject().id).toBe(b);
    expect(getProject().tools).toEqual([]);
    expect((st.data.get(projectKey(b)) as Project).tools).toEqual([]);
    expect((st.data.get(projectKey(a)) as Project).tools.length).toBe(4); // A is as it was
    expect([...st.data.keys()].filter((k) => k.startsWith('gtt2/image/'))).toEqual([]); // no stray picture
  });

  it('"Save to vault" that finishes after a switch to a COPY of the project (same tool ids) links nothing there', async () => {
    await initLibrary();
    await loadVault();
    const a = await createProject(newInput('A'));
    s().update((p) => void (p.tools = demoTools()));
    const toolId = getProject().tools[0]!.id;
    const { duplicateProject } = await import('@/state/library');
    const copy = await duplicateProject(a);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slowPicture: PictureMaker = async (t) => {
      await gate;
      return picture(t);
    };
    const saving = saveToolToVault(toolId, slowPicture);
    await openProject(copy);
    expect(getProject().tools[0]!.id).toBe(toolId); // the copy has a tool with the very same id
    release();
    expect(await saving).toBeNull();
    expect(getProject().tools[0]!.vaultId).toBeUndefined();
    expect(useVault.getState().entries).toEqual([]); // and no entry with a picture of pixels that are gone
    // the same for "Update vault entry"
    await openProject(a);
    const entryId = (await saveToolToVault(toolId, picture))!;
    renameTool(toolId, 'Renamed');
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => (release2 = r));
    const updating = updateVaultEntryFromTool(toolId, async (t) => {
      await gate2;
      return picture(t);
    });
    await openProject(copy);
    release2();
    expect(await updating).toBeNull();
    expect(useVault.getState().entries.find((e) => e.id === entryId)!.name).not.toBe('Renamed');
  });
});

describe('review follow-up: what undo must not take back (item 4)', () => {
  it('a rename and a vault link survive undo AND redo, and are not undo steps themselves', async () => {
    await initLibrary();
    await loadVault();
    const id = await createProject(newInput('Drawer'));
    s().update((p) => void (p.tools = demoTools()));
    patchBin({ unitsX: 5 });
    patchBin({ unitsY: 4 }, 'another-step');
    s().undo(); // unitsY back: one step in the redo stack
    const steps = s().history.past.length;
    await renameProject(id, 'Tool cart, drawer 1');
    const entryId = await saveToolToVault(getProject().tools[0]!.id, async () => null);
    expect(s().history.past.length).toBe(steps); // neither is an undo step
    expect(s().history.future.length).toBe(1); // ... nor do they clear the redo stack
    s().redo();
    expect(getProject().bin.unitsY).toBe(4);
    expect(getProject().name).toBe('Tool cart, drawer 1');
    expect(getProject().tools[0]!.vaultId).toBe(entryId);
    s().undo();
    s().undo();
    s().undo(); // before the tools existed
    expect(getProject().tools).toEqual([]);
    expect(getProject().name).toBe('Tool cart, drawer 1');
    s().redo();
    expect(getProject().tools[0]!.vaultId).toBe(entryId); // the link is on every snapshot that has the tool
  });
});

describe('review follow-up: a storage that cannot be written, or not read (items 5, 10)', () => {
  it('after a start-up whose repairs could not be written, the repaired index is what later saves build on', async () => {
    const rec: Project = { ...emptyProject(), id: 'p1', name: 'Tuned drawer', tools: demoTools() };
    st.data.set(projectKey('p1'), JSON.parse(JSON.stringify(rec)));
    st.data.set(projectKey('p2'), JSON.parse(JSON.stringify({ ...rec, id: 'p2', name: 'Second' })));
    st.data.set(INDEX_KEY, { version: 1, projects: [], openId: null, trash: [], legacy: { at: 1, projectId: null } });
    st.failWrites = true;
    await initLibrary();
    expect(lib().error).toMatch(/storage is full/);
    expect(lib().memoryOnly).toBe(false);
    expect(lib().projects.map((m) => m.id).sort()).toEqual(['p1', 'p2']);
    expect(lib().openId).not.toBeNull(); // and one of them is open, as usual
    st.failWrites = false; // the user freed some space
    patchBin({ unitsX: 7 });
    await saveNow();
    await storageIdle();
    expect(lib().error).toBeNull();
    expect(normalizeIndex(st.data.get(INDEX_KEY)).projects.map((m) => m.id).sort()).toEqual(['p1', 'p2']); // nobody was dropped
  });

  it('a storage that cannot be READ: memory only, flagged, and the vault is in the same place as the projects', async () => {
    const broken: KeyValueStore = {
      get: async () => {
        throw new Error('The operation is insecure');
      },
      set: async () => {
        throw new Error('The operation is insecure');
      },
      del: async () => {
        throw new Error('The operation is insecure');
      },
      keys: async () => {
        throw new Error('The operation is insecure');
      },
    };
    setStorageBackend(broken);
    await initLibrary(); // the app decides where the session lives BEFORE the vault is read
    await loadVault();
    expect(isStorageFallback()).toBe(true);
    expect(lib().memoryOnly).toBe(true);
    expect(useVault.getState().error).toBeNull(); // the vault reads the same (memory) store: empty, working
    await createProject(newInput('Works'));
    s().update((p) => void (p.tools = demoTools()));
    const entryId = await saveToolToVault(getProject().tools[0]!.id, async () => null);
    expect(useVault.getState().entries.map((e) => e.id)).toEqual([entryId]);
  });
});

describe('review follow-up: ids and files from outside (items 6, 7, 12)', () => {
  it('photo and picture ids that are not safe key parts are replaced on import, and everything still finds everything', async () => {
    const tools = demoTools();
    const p: Project = {
      ...emptyProject(),
      id: 'ok-id',
      name: 'Odd ids',
      photos: [photo('../../evil'), photo('fine')],
      tools: [
        { ...tools[0]!, photoId: '../../evil' },
        { ...tools[1]!, photoId: '', imageId: 'a/b' },
        { ...tools[2]!, photoId: '', imageId: 'a/b' },
        { ...tools[3]!, photoId: 'fine' },
      ],
    };
    const bytes = packProjectFile(
      p,
      new Map([
        ['../../evil', new Uint8Array([0xff, 0xd8, 1])],
        ['fine', new Uint8Array([0xff, 0xd8, 2])],
      ]),
      new Map([['a/b', new Uint8Array([0xff, 0xd8, 3])]]),
    );
    const un = unpackProjectFile(bytes);
    const [evil, fine] = un.project.photos;
    expect(isSafeId(evil!.id)).toBe(true);
    expect(evil!.id).not.toBe('../../evil');
    expect(fine!.id).toBe('fine');
    expect(un.project.tools[0]!.photoId).toBe(evil!.id); // the tool followed its photo
    expect(Array.from(un.photoBytes.get(evil!.id)!)).toEqual([0xff, 0xd8, 1]); // and so did the pixels
    const img = un.project.tools[1]!.imageId!;
    expect(isSafeId(img)).toBe(true);
    expect(un.project.tools[2]!.imageId).toBe(img); // two tools shared the picture: still one
    expect(Array.from(un.imageBytes.get(img)!)).toEqual([0xff, 0xd8, 3]);

    await initLibrary();
    const id = await importProjectFile(new Blob([bytes as BlobPart]));
    await storageIdle();
    expect(id).toBe('ok-id');
    for (const k of st.data.keys()) {
      const m = /^gtt2\/(photo|image)\/(.*)$/.exec(k);
      if (m) expect(m[2]!.split('/').every(isSafeId), k).toBe(true); // every key part is a plain id
    }
    // stored data is held to the same rule (nothing else writes it, but nothing unsafe gets through either)
    const stored = normalizeProject({ version: 1, id: 'a/b', photos: [{ ...photo('x/y') }], tools: [{ ...tools[0], imageId: '../z' }], bin: {} });
    expect(isSafeId(stored.id)).toBe(true);
    expect(stored.photos).toEqual([]);
    expect(stored.tools[0]!.imageId).toBeUndefined();
  });

  it('a vault file with an unsafe entry id is imported under a fresh id, picture included', async () => {
    await loadVault();
    const good = entryFromTool(demoTools()[0]!, { id: 'e1', now: 5, image: { size: { width: 10, height: 5 }, pxToLocal: [1, 0, 0, -1, 0, 0] }, thumb: '' });
    const file = packVaultFile([{ ...good, id: 'x/../y' }, good], new Map([['x/../y', new Uint8Array([9])], ['e1', new Uint8Array([8])]]));
    const un = unpackVaultFile(file);
    expect(un.entries.length).toBe(2);
    expect(un.entries.every((e) => isSafeId(e.id))).toBe(true);
    const renamed = un.entries.find((e) => e.id !== 'e1')!;
    expect(Array.from(un.images.get(renamed.id)!)).toEqual([9]);
    expect(renamed.image).not.toBeNull();
    await importVaultFile(new Blob([file as BlobPart]));
    await storageIdle();
    expect([...st.data.keys()].filter((k) => k.startsWith('gtt2/vault/')).every((k) => isSafeId(k.split('/')[3]))).toBe(true);
  });

  it('only the entries a file names are inflated, within size and count limits', () => {
    const project: Project = { ...emptyProject(), id: 'p', photos: [photo('ph')], tools: demoTools() };
    const zip = zipSync({
      'project.json': strToU8(JSON.stringify(project)),
      'photos/ph': new Uint8Array([0xff, 0xd8, 1]),
      'photos/not-in-the-project': new Uint8Array(200_000), // would inflate to 200 kB for nothing
      'something/else.bin': new Uint8Array(500_000),
    });
    const un = unpackProjectFile(zip);
    expect([...un.photoBytes.keys()]).toEqual(['ph']);
    expect(un.imageBytes.size).toBe(0);
    // the building block: by name, with a cap per entry and in total
    const picked = unzipOnly(zip, new Set(['photos/ph', 'something/else.bin', 'photos/not-in-the-project']), 250_000, 260_000);
    expect(Object.keys(picked).sort()).toEqual(['photos/not-in-the-project', 'photos/ph']); // 500 kB: over the per-entry cap
    const tight = unzipOnly(zip, new Set(['photos/ph', 'photos/not-in-the-project']), 250_000, 1000);
    expect(Object.keys(tight)).toEqual(['photos/ph']); // the total cap stops the second one
    expect(() => unzipOnly(new Uint8Array([1, 2, 3]), new Set(['x']), 10)).toThrow();
  });
});

describe('review follow-up: the legacy project after import (risk 9)', () => {
  const blob = (id: string, x: number, y: number, w: number, h: number): DetectedBlob => ({
    id,
    outerPx: [
      { x, y },
      { x: x + w, y },
      { x: x + w, y: y + h },
      { x, y: y + h },
    ],
    holesPx: [],
    areaPx: w * h,
    bboxPx: { x, y, w, h },
    centroidPx: { x: x + w / 2, y: y + h / 2 },
    touchesBorder: false,
    kind: 'tool',
  });

  it('tuned tools stay linked to their photo: same pixel frame, same outlines, nothing detached or re-created', async () => {
    const size = { width: 3000, height: 2000 };
    const analysis: PhotoAnalysis = { size, blobs: [blob('b1', 400, 300, 1380, 420), blob('b2', 300, 1100, 900, 260)], coin: null, coinCandidates: [], warnings: [], elapsedMs: 1 };
    const old: PhotoRecord = {
      ...photo('old'),
      size,
      coinOverride: { cx: 2500, cy: 1500, rx: 114, ry: 114, angleRad: 0 },
      strokes: [{ mode: 'erase', radiusPx: 20, points: [{ x: 500, y: 400 }, { x: 520, y: 410 }] }],
      analysis,
      analysisKey: 'as-computed',
    };
    // the project as the old version built and saved it
    const before: Project = { ...emptyProject(), photos: [old] };
    applySyncPatch(before, planPhotoSync(before, 'old')!);
    before.tools[0]!.name = 'Flush cutters';
    before.tools[0]!.pocketDepthMm = 12;
    delete before.tools[0]!.pristine;
    const legacy = JSON.parse(JSON.stringify({ version: 1, photos: before.photos.map((p) => ({ ...p, url: '' })), tools: before.tools.map(({ useProjectDefaults: _u, ...t }) => t), bin: before.bin }));
    st.data.set(LEGACY_PROJECT_KEY, legacy);
    st.data.set(`${LEGACY_PHOTO_PREFIX}old`, jpeg(3));
    setImageDecoder(async () => size); // decoded exactly as before: same size, same frame
    expect(MAX_PHOTO_SIDE_PX).toBe(4096); // the cap that defines that frame has not moved

    await initLibrary();
    const p = getProject();
    expect(p.id).toBe(LEGACY_IMPORT_ID);
    expect(p.photos[0]!.size).toEqual(size);
    expect(p.photos[0]!.analysis).not.toBeNull(); // not thrown away as "another pixel frame"
    expect(p.photos[0]!.analysisKey).toBe('as-computed');
    expect(p.photos[0]!.strokes).toEqual(old.strokes);
    expect(p.photos[0]!.calibration!.mmPerPx).toBeCloseTo(before.photos[0]!.calibration!.mmPerPx, 12);
    expect(p.tools.map((t) => t.id)).toEqual(before.tools.map((t) => t.id));
    for (const [i, t] of p.tools.entries()) {
      const b0 = before.tools[i]!;
      expect(t.detached).toBeFalsy();
      expect(t.photoId).toBe('old');
      expect(t.blobBoxPx).toEqual(b0.blobBoxPx);
      expect(t.pxToLocal).toEqual(b0.pxToLocal);
      expect(t.outline).toEqual(b0.outline);
      expect(t.placement).toEqual(b0.placement);
    }
    expect(p.tools[0]!.name).toBe('Flush cutters');
    expect(p.tools[0]!.pocketDepthMm).toBe(12);
    // and a sync against the stored analysis finds nothing to change
    expect(planPhotoSync(p, 'old')).toBeNull();
  });
});

describe('review follow-up: start-up tidying (risk 11)', () => {
  it('pictures that belong to no stored project are swept; everything else is left alone', async () => {
    await initLibrary();
    const a = await createProject(newInput('A'));
    const kept = jpeg(1);
    await registerPhoto('ph', kept);
    s().update((p) => void p.photos.push({ ...photo('ph'), url: 'blob:x' }));
    await saveNow();
    await storageIdle();
    // an import / a copy that was cut off before its record was written
    st.data.set('gtt2/photo/never-finished/ph1', jpeg(2));
    st.data.set('gtt2/image/never-finished/img-1', webp(2));
    // things that are not this module's to judge
    st.data.set('gtt2/photo/odd/key/shape', jpeg(3));
    st.data.set(`${LEGACY_PHOTO_PREFIX}old`, jpeg(4));
    st.data.set('gtt2/vault/image/e1', webp(5));
    st.data.set('unrelated', 1);
    const writesBefore = st.writes;
    newSession();
    await initLibrary();
    await storageIdle();
    expect(st.data.has('gtt2/photo/never-finished/ph1')).toBe(false);
    expect(st.data.has('gtt2/image/never-finished/img-1')).toBe(false);
    expect(st.data.get(photoKey(a, 'ph'))).toBe(kept); // its project exists
    expect(st.data.has('gtt2/photo/odd/key/shape')).toBe(true);
    expect(st.data.has(`${LEGACY_PHOTO_PREFIX}old`)).toBe(true);
    expect(isLegacyKey(`${LEGACY_PHOTO_PREFIX}old`)).toBe(true);
    expect(st.data.has('gtt2/vault/image/e1')).toBe(true);
    expect(st.data.get('unrelated')).toBe(1);
    expect(st.writes).toBeGreaterThan(writesBefore);
  });
});

describe('review follow-up: the small things (risk 13)', () => {
  it('an angle is wrapped first and rounded after: no float dust comes back', () => {
    expect(cleanAngleDeg(359.3)).toBe(-0.7);
    expect(cleanAngleDeg(-359.3)).toBe(0.7);
    expect(cleanAngleDeg(180.0004)).toBe(180);
    expect(cleanAngleDeg(-180)).toBe(180);
    expect(cleanAngleDeg(539.9999)).toBe(180);
    expect(Object.is(cleanAngleDeg(-0.0001), 0)).toBe(true);
    s().replace({ ...emptyProject(), tools: demoTools().map((t) => ({ ...t, placement: { x: 50, y: 50, rotationDeg: 179.7, flipped: false } })) });
    const id = getProject().tools[0]!.id;
    for (let i = 0; i < 6; i++) rotateTool(id, 0.1);
    expect(getProject().tools[0]!.placement!.rotationDeg).toBe(-179.7);
  });

  it('the "X 2" a second copy of a vault tool is given is not a change, and "Update" does not rename the entry', async () => {
    await initLibrary();
    await loadVault();
    await createProject(newInput('A'));
    s().update((p) => void (p.tools = demoTools().slice(0, 1)));
    const entryId = (await saveToolToVault(getProject().tools[0]!.id, async () => null))!;
    const entryName = useVault.getState().entries[0]!.name;
    const [first] = await addVaultEntriesToProject([entryId]);
    const [second] = await addVaultEntriesToProject([entryId]);
    const tool = (id: string) => getProject().tools.find((t) => t.id === id)!;
    expect(tool(first!).name).toBe(`${entryName} 2`);
    expect(tool(second!).name).toBe(`${entryName} 3`);
    for (const id of [first!, second!]) expect(vaultLink(tool(id), useVault.getState().entries).state).toBe('saved');
    // updating for a real reason keeps the entry's name
    s().update((p) => void (p.tools.find((t) => t.id === second)!.pocketDepthMm = 3));
    expect(vaultLink(tool(second!), useVault.getState().entries).state).toBe('changed');
    await updateVaultEntryFromTool(second!, async () => null);
    expect(useVault.getState().entries[0]!.name).toBe(entryName);
    expect(useVault.getState().entries[0]!.pocketDepthMm).toBe(3);
    // a rename by the user IS a change, and is carried over
    renameTool(second!, 'Stubby wrench');
    expect(vaultLink(tool(second!), useVault.getState().entries).state).toBe('changed');
    await updateVaultEntryFromTool(second!, async () => null);
    expect(useVault.getState().entries[0]!.name).toBe('Stubby wrench');
    expect(vaultLink(tool(second!), useVault.getState().entries).state).toBe('saved');
  });

  it('two finger cutouts with the same id in one tool get distinct ids on load', () => {
    const tri = [{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 0, y: 20 }];
    const cut = { id: 'c', shape: 'circle', x: 1, y: 1, diameterMm: 10, lengthMm: 10, rotationDeg: 0, depthMm: null };
    const p = normalizeProject({ version: 1, photos: [], tools: [{ id: 't', outline: tri, fingerCutouts: [cut, { ...cut, x: 5 }, { ...cut, x: 9 }, { ...cut, id: 'c-2' }] }], bin: {} });
    const ids = p.tools[0]!.fingerCutouts.map((c) => c.id);
    expect(new Set(ids).size).toBe(4);
    expect(ids[0]).toBe('c'); // the first keeps its id
    expect(p.tools[0]!.fingerCutouts.map((c) => c.x)).toEqual([1, 5, 9, 1]);
  });
});
