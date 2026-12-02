/**
 * The project library on a fake key-value store: the one-time import of the legacy autosave
 * (idempotent, crash-safe, read-only on the legacy keys), create / open / switch / duplicate /
 * delete / import / export, and autosave isolation between projects. Node-only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultBinSpec, defaultProjectDefaults, emptyProject } from '@/core/defaults';
import type { PhotoRecord, Project } from '@/core/types';
import { demoTools, patchBin } from './actions';
import { getPhotoBlob, hasPhoto, setImageDecoder } from './imageCache';
import {
  isLegacyKey,
  isStorageFallback,
  kv,
  LEGACY_PHOTO_PREFIX,
  LEGACY_PROJECT_KEY,
  setEphemeralSession,
  setStorageBackend,
  storageIdle,
  type KeyValueStore,
} from './kv';
import {
  AUTOSAVE_DELAY_MS,
  createProject,
  deleteProject,
  duplicateProject,
  exportProject,
  importLegacyAutosave,
  importProjectFile,
  INDEX_KEY,
  initLibrary,
  LEGACY_IMPORT_ID,
  normalizeIndex,
  openProject,
  photoKey,
  projectKey,
  projectKindLabel,
  renameProject,
  resetLibraryForTests,
  saveNow,
  startAutosave,
  uniqueName,
  useLibrary,
  type LibraryIndex,
} from './library';
import { packProjectFile, unpackProjectFile } from './projectFile';
import { getProject, useProjectStore } from './store';
import { useUi } from './ui';

// ------------------------------------------------------------------------------------------
// Fixtures
// ------------------------------------------------------------------------------------------

type Fake = KeyValueStore & {
  data: Map<string, unknown>;
  /** every write / delete, in order */
  log: { op: 'set' | 'del'; key: string }[];
  reads: number;
  /** make the Nth write (1-based) and every later one fail; 0 = never */
  failFromWrite: number;
};

function fakeStore(initial: Record<string, unknown> = {}): Fake {
  const data = new Map<string, unknown>(Object.entries(initial));
  const st: Fake = {
    data,
    log: [],
    reads: 0,
    failFromWrite: 0,
    get: async (k) => {
      st.reads++;
      return data.get(k);
    },
    set: async (k, v) => {
      if (st.failFromWrite > 0 && st.log.length + 1 >= st.failFromWrite) throw new Error('QuotaExceededError (simulated crash)');
      st.log.push({ op: 'set', key: k });
      data.set(k, v);
    },
    del: async (k) => {
      if (st.failFromWrite > 0 && st.log.length + 1 >= st.failFromWrite) throw new Error('simulated crash');
      st.log.push({ op: 'del', key: k });
      data.delete(k);
    },
    keys: async () => {
      st.reads++;
      return [...data.keys()];
    },
  };
  return st;
}

const jpeg = (n: number): Blob => new Blob([new Uint8Array([0xff, 0xd8, n, n, n])], { type: 'image/jpeg' });

function photo(id: string): PhotoRecord {
  return {
    id,
    name: `${id}.jpg`,
    size: { width: 40, height: 30 },
    url: 'blob:gone-with-the-session',
    coinDiameterMm: 26,
    seg: { sensitivity: 0.5, shadowRejection: 0.5, cleanup: 0.5, minAreaFraction: 0.0005, refine: 'none' },
    strokes: [],
    coinOverride: null,
    analysis: null,
    calibration: null,
    excludedBlobs: [],
  };
}

/** What the app stored before it had a project library: no id, name, kind, defaults ... */
function legacyRecord(): Record<string, unknown> {
  const tools = demoTools().map((t, i) => ({ ...t, photoId: i < 2 ? 'ph1' : 'ph2', placement: { x: 40 + i * 30, y: 40, rotationDeg: 0, flipped: false } }));
  const tuned = { ...tools[1]!, outlineParams: { ...tools[1]!.outlineParams, clearanceMm: 0.85 } };
  const stored = [tools[0]!, tuned, ...tools.slice(2)].map(({ useProjectDefaults: _drop, ...t }) => t);
  return JSON.parse(
    JSON.stringify({
      version: 1,
      photos: [photo('ph1'), photo('ph2')].map((p) => ({ ...p, url: '' })),
      tools: stored,
      bin: { ...defaultBinSpec(), unitsX: 5, unitsY: 3, stackingLip: true, coverage: undefined, seams: undefined },
    }),
  ) as Record<string, unknown>;
}

function legacyStore(): { st: Fake; record: Record<string, unknown>; blob1: Blob; blob2: Blob } {
  const record = legacyRecord();
  const blob1 = jpeg(1);
  const blob2 = jpeg(2);
  const st = fakeStore({ [LEGACY_PROJECT_KEY]: record, [`${LEGACY_PHOTO_PREFIX}ph1`]: blob1, [`${LEGACY_PHOTO_PREFIX}ph2`]: blob2, unrelated: 1 });
  return { st, record, blob1, blob2 };
}

const index = (st: Fake): LibraryIndex => normalizeIndex(st.data.get(INDEX_KEY));
const stored = (st: Fake, id: string): Project => st.data.get(projectKey(id)) as Project;
const lib = () => useLibrary.getState();
const s = () => useProjectStore.getState();
const newInput = (name: string, kind: Project['kind'] = 'single') => ({ name, kind, bin: defaultBinSpec(), defaults: defaultProjectDefaults() });

/** A fresh "browser session" on the same storage: everything in memory is forgotten. */
function newSession(): void {
  resetLibraryForTests();
  s().replace(emptyProject());
  useUi.getState().select(null);
}

beforeEach(() => {
  setEphemeralSession(false);
  setImageDecoder(async () => ({ width: 40, height: 30 }));
  newSession();
});

afterEach(async () => {
  await storageIdle();
  setStorageBackend(null);
  setEphemeralSession(false);
  setImageDecoder(null);
  vi.useRealTimers();
});

// ------------------------------------------------------------------------------------------
describe('legacy autosave import', () => {
  it('imports the old single-slot autosave as a project, with its photos, and opens it', async () => {
    const { st, record, blob1, blob2 } = legacyStore();
    const before = JSON.stringify(record);
    setStorageBackend(st);
    const res = await initLibrary();
    await storageIdle();

    expect(res).toEqual({ openId: LEGACY_IMPORT_ID, importedLegacy: true });
    expect(lib().projects.map((p) => p.id)).toEqual([LEGACY_IMPORT_ID]);
    const meta = lib().projects[0]!;
    expect(meta.name).toBe('My tool holder');
    expect(meta.kind).toBe('single');
    expect(meta.toolCount).toBe(4);
    expect(meta.photoCount).toBe(2);
    expect([meta.unitsX, meta.unitsY]).toEqual([5, 3]);
    expect(meta.thumb.startsWith('M')).toBe(true);

    // the record and the photos live under the NEW keys
    const rec = stored(st, LEGACY_IMPORT_ID);
    expect(rec.id).toBe(LEGACY_IMPORT_ID);
    expect(rec.tools.length).toBe(4);
    expect(rec.bin.stackingLip).toBe(true);
    expect(st.data.get(photoKey(LEGACY_IMPORT_ID, 'ph1'))).toBe(blob1);
    expect(st.data.get(photoKey(LEGACY_IMPORT_ID, 'ph2'))).toBe(blob2);

    // tuned pockets do not change: the tool whose settings differ from the defaults is an override
    expect(rec.tools.map((t) => t.useProjectDefaults)).toEqual([true, false, true, true]);
    expect(rec.tools[1]!.outlineParams.clearanceMm).toBe(0.85);

    // the project is open, with its photos decoded and tools in place
    const open = getProject();
    expect(open.id).toBe(LEGACY_IMPORT_ID);
    expect(open.photos.map((p) => p.id)).toEqual(['ph1', 'ph2']);
    expect(open.photos.every((p) => p.url.startsWith('blob:') && p.url !== 'blob:gone-with-the-session')).toBe(true);
    expect(getPhotoBlob('ph1')).toBe(blob1);
    expect(open.tools.every((t) => t.placement)).toBe(true);

    // the legacy keys are exactly as they were: same objects, same content, never written
    expect(st.data.get(LEGACY_PROJECT_KEY)).toBe(record);
    expect(JSON.stringify(st.data.get(LEGACY_PROJECT_KEY))).toBe(before);
    expect(st.data.get(`${LEGACY_PHOTO_PREFIX}ph1`)).toBe(blob1);
    expect(st.data.get(`${LEGACY_PHOTO_PREFIX}ph2`)).toBe(blob2);
    expect(st.log.filter((w) => isLegacyKey(w.key))).toEqual([]);
    expect(st.data.get('unrelated')).toBe(1);
  });

  it('is idempotent: later sessions do not import again, and edits to the imported project survive', async () => {
    const { st } = legacyStore();
    setStorageBackend(st);
    await initLibrary();
    patchBin({ unitsX: 7 });
    await renameProject(LEGACY_IMPORT_ID, 'Pliers drawer');
    await saveNow();
    await storageIdle();

    for (let i = 0; i < 3; i++) {
      newSession();
      const res = await initLibrary();
      await storageIdle();
      expect(res.importedLegacy).toBe(false);
      expect(lib().projects.map((p) => p.id)).toEqual([LEGACY_IMPORT_ID]);
      expect(getProject().bin.unitsX).toBe(7);
      expect(getProject().name).toBe('Pliers drawer');
    }
    // called directly it is a no-op too
    expect(await importLegacyAutosave()).toBeNull();
    expect(stored(st, LEGACY_IMPORT_ID).bin.unitsX).toBe(7);
    expect(st.log.filter((w) => isLegacyKey(w.key))).toEqual([]);
  });

  it('a deleted import stays deleted; the legacy keys remain as the backup', async () => {
    const { st, record } = legacyStore();
    setStorageBackend(st);
    await initLibrary();
    await deleteProject(LEGACY_IMPORT_ID);
    await storageIdle();
    expect(lib().projects).toEqual([]);
    expect(lib().openId).toBeNull();
    expect([...st.data.keys()].filter((k) => k.startsWith('gtt2/project/') || k.startsWith('gtt2/photo/'))).toEqual([]);

    newSession();
    const res = await initLibrary();
    expect(res).toEqual({ openId: null, importedLegacy: false });
    expect(lib().projects).toEqual([]);
    expect(st.data.get(LEGACY_PROJECT_KEY)).toBe(record);
    expect(st.data.has(`${LEGACY_PHOTO_PREFIX}ph1`)).toBe(true);
    expect(index(st).legacy?.projectId).toBe(LEGACY_IMPORT_ID);
  });

  it('is crash-safe: an import cut off at ANY write is completed by the next start, without loss or duplicates', async () => {
    // How many writes does a complete import make? (2 photos + record + index)
    const probe = legacyStore();
    setStorageBackend(probe.st);
    expect(await importLegacyAutosave()).toBe(LEGACY_IMPORT_ID);
    const total = probe.st.log.length;
    expect(total).toBe(4);
    expect(probe.st.log.map((w) => w.key)).toEqual([
      photoKey(LEGACY_IMPORT_ID, 'ph1'),
      photoKey(LEGACY_IMPORT_ID, 'ph2'),
      projectKey(LEGACY_IMPORT_ID),
      INDEX_KEY,
    ]);

    for (let failAt = 1; failAt <= total; failAt++) {
      newSession();
      const { st, record, blob1, blob2 } = legacyStore();
      setStorageBackend(st);
      st.failFromWrite = failAt;
      await expect(importLegacyAutosave()).rejects.toThrow(/simulated/);
      // A half-finished import shows nothing wrong: at most the one project, never a record without its photos.
      if (st.data.has(projectKey(LEGACY_IMPORT_ID))) {
        expect(st.data.get(photoKey(LEGACY_IMPORT_ID, 'ph1'))).toBe(blob1);
        expect(st.data.get(photoKey(LEGACY_IMPORT_ID, 'ph2'))).toBe(blob2);
      }
      expect(index(st).projects.length).toBe(0);
      expect(st.data.get(LEGACY_PROJECT_KEY)).toBe(record);

      // the storage works again (the next start of the app)
      st.failFromWrite = 0;
      newSession();
      const res = await initLibrary();
      await storageIdle();
      expect(res.openId, `cut at write ${failAt}`).toBe(LEGACY_IMPORT_ID);
      expect(lib().projects.map((p) => p.id), `cut at write ${failAt}`).toEqual([LEGACY_IMPORT_ID]);
      expect([...st.data.keys()].filter((k) => k.startsWith('gtt2/project/'))).toEqual([projectKey(LEGACY_IMPORT_ID)]);
      expect(stored(st, LEGACY_IMPORT_ID).tools.length).toBe(4);
      expect(st.data.get(photoKey(LEGACY_IMPORT_ID, 'ph1'))).toBe(blob1);
      expect(st.data.get(photoKey(LEGACY_IMPORT_ID, 'ph2'))).toBe(blob2);
      expect(getProject().photos.length).toBe(2);
      expect(index(st).legacy?.projectId).toBe(LEGACY_IMPORT_ID);
      // ... and the legacy autosave was never touched
      expect(st.log.filter((w) => isLegacyKey(w.key))).toEqual([]);
      expect(st.data.get(LEGACY_PROJECT_KEY)).toBe(record);
      expect(st.data.get(`${LEGACY_PHOTO_PREFIX}ph1`)).toBe(blob1);
    }
  });

  it('an import that got as far as the record never overwrites it again (the user may have worked on it)', async () => {
    const { st } = legacyStore();
    setStorageBackend(st);
    st.failFromWrite = 4; // photos and record written, index write lost
    await expect(importLegacyAutosave()).rejects.toThrow();
    st.failFromWrite = 0;
    // stands in for work saved before the marker made it to the index
    const rec = stored(st, LEGACY_IMPORT_ID);
    st.data.set(projectKey(LEGACY_IMPORT_ID), { ...rec, name: 'Edited since', bin: { ...rec.bin, unitsX: 9 } });
    await initLibrary();
    expect(getProject().name).toBe('Edited since');
    expect(getProject().bin.unitsX).toBe(9);
    expect(lib().projects.length).toBe(1);
  });

  it('every write to a legacy key is refused, whoever asks', async () => {
    const { st, record } = legacyStore();
    setStorageBackend(st);
    await expect(kv.set(LEGACY_PROJECT_KEY, { oops: true })).rejects.toThrow(/read-only/);
    await expect(kv.del(LEGACY_PROJECT_KEY)).rejects.toThrow(/read-only/);
    await expect(kv.set(`${LEGACY_PHOTO_PREFIX}ph1`, 'x')).rejects.toThrow(/read-only/);
    await expect(kv.del(`${LEGACY_PHOTO_PREFIX}whatever`)).rejects.toThrow(/read-only/);
    expect(st.log).toEqual([]);
    expect(st.data.get(LEGACY_PROJECT_KEY)).toBe(record);
    expect(isLegacyKey('gtt2/project/x')).toBe(false);
    expect(isLegacyKey('gtt/projects')).toBe(false);
  });

  it('an empty legacy autosave is not imported; a damaged one is reported and left alone', async () => {
    const empty = fakeStore({ [LEGACY_PROJECT_KEY]: { version: 1, photos: [], tools: [], bin: {} } });
    setStorageBackend(empty);
    expect((await initLibrary()).importedLegacy).toBe(false);
    expect(lib().projects).toEqual([]);
    expect(empty.log).toEqual([]);
    expect(index(empty).legacy).toBeNull();

    newSession();
    const junk = { version: 7, something: 'else' };
    const damaged = fakeStore({ [LEGACY_PROJECT_KEY]: junk });
    setStorageBackend(damaged);
    const res = await initLibrary();
    expect(res).toEqual({ openId: null, importedLegacy: false });
    expect(lib().error).toMatch(/previous version/);
    expect(lib().ready).toBe(true);
    expect(damaged.data.get(LEGACY_PROJECT_KEY)).toBe(junk);
    expect(damaged.log).toEqual([]);
  });

  it('a legacy photo whose pixels are missing is dropped at open; its tools are kept', async () => {
    const { st } = legacyStore();
    st.data.delete(`${LEGACY_PHOTO_PREFIX}ph2`);
    setStorageBackend(st);
    await initLibrary();
    expect(getProject().photos.map((p) => p.id)).toEqual(['ph1']);
    expect(getProject().tools.length).toBe(4);
  });

  it('a browser that refuses storage does not stop the app: the session carries on in memory and says so', async () => {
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
    const res = await initLibrary();
    expect(res).toEqual({ openId: null, importedLegacy: false });
    expect(lib().ready).toBe(true);
    expect(lib().error).toMatch(/NOT kept/);
    expect(isStorageFallback()).toBe(true);
    const id = await createProject(newInput('Still works'));
    patchBin({ unitsX: 7 });
    await saveNow();
    expect(lib().openId).toBe(id);
    expect(lib().projects.map((p) => p.name)).toEqual(['Still works']);
    setEphemeralSession(false);
    expect(isStorageFallback()).toBe(false);
  });

  it('an ephemeral (demo / sample) session never reads or writes the browser storage', async () => {
    const { st } = legacyStore();
    setStorageBackend(st);
    setEphemeralSession(true);
    const res = await initLibrary();
    expect(res).toEqual({ openId: null, importedLegacy: false });
    const id = await createProject(newInput('Sample'));
    patchBin({ unitsX: 6 });
    await saveNow();
    await duplicateProject(id);
    const { bytes } = await exportProject(id);
    await importProjectFile(new Blob([bytes as BlobPart]));
    await deleteProject(id);
    await storageIdle();
    expect(lib().projects.length).toBe(2); // the library works, in memory
    expect(st.reads).toBe(0);
    expect(st.log).toEqual([]);
    setEphemeralSession(false);
  });
});

// ------------------------------------------------------------------------------------------
describe('project library', () => {
  let st: Fake;
  beforeEach(async () => {
    st = fakeStore({ unrelated: 1 });
    setStorageBackend(st);
    await initLibrary();
  });

  it('starts empty: no project is open', () => {
    expect(lib().ready).toBe(true);
    expect(lib().projects).toEqual([]);
    expect(lib().openId).toBeNull();
    expect(st.log).toEqual([]);
  });

  it('creates a project with the chosen settings, lists it and opens it', async () => {
    const id = await createProject({
      name: '  Tool cart,   drawer 1 ',
      kind: 'drawer',
      bin: { ...defaultBinSpec(), unitsX: 10, unitsY: 7, heightUnits: 3, coverage: 'used-cells', seams: 'avoid-cutouts', bedSizeMm: { x: 256, y: 256 } },
      defaults: { outline: { ...defaultProjectDefaults().outline, clearanceMm: 0.8 }, pocketDepthMm: 14, autoFingerCutout: false },
    });
    await storageIdle();
    expect(lib().openId).toBe(id);
    const p = getProject();
    expect(p.id).toBe(id);
    expect(p.name).toBe('Tool cart, drawer 1');
    expect(p.kind).toBe('drawer');
    expect([p.bin.unitsX, p.bin.unitsY, p.bin.heightUnits]).toEqual([10, 7, 3]);
    expect(p.bin.coverage).toBe('used-cells');
    expect(p.bin.seams).toBe('avoid-cutouts');
    expect(p.defaults).toEqual({ outline: { ...defaultProjectDefaults().outline, clearanceMm: 0.8 }, pocketDepthMm: 14, autoFingerCutout: false });
    expect(s().history.past.length).toBe(0);
    expect(stored(st, id).name).toBe('Tool cart, drawer 1');
    expect(index(st).openId).toBe(id);
    expect(projectKindLabel(lib().projects[0]!)).toBe('Drawer · 10 × 7 · 3U');
    expect(projectKindLabel({ kind: 'single', unitsX: 3, unitsY: 2, heightUnits: 'auto' })).toBe('Single holder');
    // out-of-range input is clamped like any stored project
    const id2 = await createProject({ ...newInput(''), bin: { ...defaultBinSpec(), unitsX: 5000, floorMm: Number.NaN } });
    expect(getProject().name).toBe('Untitled');
    expect(getProject().bin.unitsX).toBe(30);
    expect(getProject().bin.floorMm).toBe(1.2);
    expect(id2).not.toBe(id);
  });

  it('switching saves the open project, loads the other one and starts a fresh undo history', async () => {
    const a = await createProject(newInput('A'));
    s().update((p) => void (p.tools = demoTools()));
    patchBin({ unitsX: 6 });
    expect(s().history.past.length).toBe(2);
    const b = await createProject(newInput('B', 'drawer'));
    expect(getProject().tools).toEqual([]);
    expect(s().history.past.length).toBe(0);
    patchBin({ unitsY: 9 });

    await openProject(a);
    expect(lib().openId).toBe(a);
    expect(getProject().name).toBe('A');
    expect(getProject().tools.length).toBe(4);
    expect(getProject().bin.unitsX).toBe(6);
    expect(s().history.past.length).toBe(0); // undo cannot reach into the other project
    s().undo();
    expect(getProject().bin.unitsX).toBe(6);

    await openProject(b);
    expect(getProject().name).toBe('B');
    expect(getProject().bin.unitsY).toBe(9);
    expect(getProject().tools).toEqual([]);
    await storageIdle();
    expect(index(st).openId).toBe(b);

    // a new session opens the project that was open last
    newSession();
    await initLibrary();
    expect(lib().openId).toBe(b);
    expect(getProject().bin.unitsY).toBe(9);
    expect(lib().projects.map((p) => p.name).sort()).toEqual(['A', 'B']);
    expect(lib().projects.find((p) => p.id === a)!.toolCount).toBe(4);
  });

  it('autosave writes only the open project: a save queued for A cannot land in B, and vice versa', async () => {
    const a = await createProject(newInput('A'));
    const b = await createProject(newInput('B'));
    await openProject(a);
    await storageIdle();

    patchBin({ unitsX: 11 }); // an edit to A ...
    const pendingSave = saveNow(); // ... whose save is queued, not awaited ...
    patchBin({ wallMm: 3 }); // ... and one more edit that only the switch will save
    const switching = openProject(b); // ... while the user is already switching to B
    await Promise.all([pendingSave, switching]);
    patchBin({ unitsX: 2, unitsY: 2 }); // an edit to B
    await saveNow();
    await storageIdle();

    expect(stored(st, a).bin.unitsX).toBe(11);
    expect(stored(st, a).bin.wallMm).toBe(3);
    expect(stored(st, a).id).toBe(a);
    expect(stored(st, a).name).toBe('A');
    expect(stored(st, b).bin.unitsX).toBe(2);
    expect(stored(st, b).bin.wallMm).toBe(1.6);
    expect(stored(st, b).id).toBe(b);
    expect(stored(st, b).name).toBe('B');
    // nothing but B's own keys and the index was written after the switch
    const i = st.log.map((w) => w.key).lastIndexOf(projectKey(a));
    expect(st.log.slice(i + 1).every((w) => w.key === projectKey(b) || w.key === INDEX_KEY)).toBe(true);
    // an unchanged project is not written again
    const writes = st.log.length;
    await saveNow();
    await storageIdle();
    expect(st.log.length).toBe(writes);
  });

  it('the debounced autosave saves the project that is open, after the delay', async () => {
    const a = await createProject(newInput('A'));
    await storageIdle();
    vi.useFakeTimers();
    const stop = startAutosave();
    patchBin({ unitsX: 8 });
    patchBin({ unitsY: 8 });
    expect(stored(st, a).bin.unitsX).toBe(3); // not yet
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS + 50);
    vi.useRealTimers();
    await storageIdle();
    expect(stored(st, a).bin.unitsX).toBe(8);
    expect(stored(st, a).bin.unitsY).toBe(8);
    expect(lib().savedAt).not.toBeNull();
    expect(lib().projects[0]!.unitsX).toBe(8);
    stop();
  });

  it('a failing save is reported, changes nothing else, and the next save tries again', async () => {
    const a = await createProject(newInput('A'));
    await storageIdle();
    patchBin({ unitsX: 9 });
    st.failFromWrite = st.log.length + 1;
    await saveNow();
    expect(lib().error).toMatch(/Saving in the browser failed/);
    expect(stored(st, a).bin.unitsX).toBe(3);
    st.failFromWrite = 0;
    await saveNow(); // the same, still unsaved state
    expect(stored(st, a).bin.unitsX).toBe(9);
    expect(lib().error).toBeNull();
  });

  it('photos are stored once per project and pruned when the project no longer has them', async () => {
    const a = await createProject(newInput('A'));
    const blob = jpeg(7);
    const { registerPhoto } = await import('./imageCache');
    await registerPhoto('px', blob);
    s().update((p) => void p.photos.push({ ...photo('px'), url: 'blob:x' }));
    await saveNow();
    patchBin({ unitsX: 4 });
    await saveNow();
    await storageIdle();
    expect(st.log.filter((w) => w.key === photoKey(a, 'px')).length).toBe(1);
    expect(st.data.get(photoKey(a, 'px'))).toBe(blob);
    expect(stored(st, a).photos[0]!.url).toBe(''); // session-only URLs are never stored

    s().update((p) => void (p.photos = []));
    await saveNow();
    expect(st.data.has(photoKey(a, 'px'))).toBe(true); // kept while undo could bring the photo back
    newSession();
    await initLibrary();
    await storageIdle();
    expect(st.data.has(photoKey(a, 'px'))).toBe(false);
  });

  it('duplicate copies the record and the photos under a new id; the copies are independent', async () => {
    const a = await createProject(newInput('A'));
    const blob = jpeg(3);
    const { registerPhoto } = await import('./imageCache');
    await registerPhoto('p1', blob);
    s().update((p) => {
      p.photos.push({ ...photo('p1'), url: 'blob:x' });
      p.tools = demoTools();
    });
    const copy = await duplicateProject(a); // saves A first
    await storageIdle();
    expect(copy).not.toBe(a);
    expect(lib().openId).toBe(a); // duplicating does not switch
    expect(lib().projects.map((p) => p.name).sort()).toEqual(['A', 'A copy']);
    expect(stored(st, copy).id).toBe(copy);
    expect(stored(st, copy).tools.length).toBe(4);
    expect(st.data.get(photoKey(copy, 'p1'))).toBe(blob);
    expect(await duplicateProject(a).then((id) => lib().projects.find((p) => p.id === id)!.name)).toBe('A copy 2');

    await openProject(copy);
    expect(getProject().photos.length).toBe(1);
    patchBin({ unitsX: 12 });
    s().update((p) => void (p.tools = []));
    await saveNow();
    expect(stored(st, a).bin.unitsX).toBe(3);
    expect(stored(st, a).tools.length).toBe(4);
    expect(stored(st, copy).bin.unitsX).toBe(12);
  });

  it('rename works for the open project and for a closed one', async () => {
    const a = await createProject(newInput('A'));
    const b = await createProject(newInput('B'));
    await renameProject(b, 'Drawer 2');
    expect(getProject().name).toBe('Drawer 2');
    expect(s().history.past.length).toBe(0); // not an undo step
    await renameProject(a, 'Drawer 1');
    await renameProject(a, '   '); // empty names are ignored
    await storageIdle();
    expect(stored(st, a).name).toBe('Drawer 1');
    expect(stored(st, b).name).toBe('Drawer 2');
    expect(lib().projects.map((p) => p.name).sort()).toEqual(['Drawer 1', 'Drawer 2']);
    expect(getProject().id).toBe(b);
  });

  it('delete removes the record, its photos and the listing; an open project is replaced by the most recent other', async () => {
    const a = await createProject(newInput('A'));
    const { registerPhoto } = await import('./imageCache');
    await registerPhoto('p1', jpeg(1));
    s().update((p) => void p.photos.push({ ...photo('p1'), url: 'blob:x' }));
    const b = await createProject(newInput('B'));
    const c = await createProject(newInput('C'));
    await storageIdle();
    expect(st.data.has(photoKey(a, 'p1'))).toBe(true);

    await deleteProject(a); // a closed project
    await storageIdle();
    expect(lib().openId).toBe(c);
    expect([...st.data.keys()].some((k) => k.includes(a))).toBe(false);
    expect(lib().projects.map((p) => p.name).sort()).toEqual(['B', 'C']);

    patchBin({ unitsX: 5 }); // unsaved change in the project about to be deleted
    await deleteProject(c); // the open one
    await storageIdle();
    expect(lib().openId).toBe(b);
    expect(getProject().name).toBe('B');
    expect(st.data.has(projectKey(c))).toBe(false); // the pending change did not bring it back
    expect(index(st).trash).toEqual([]);

    await deleteProject(b); // the last one
    await storageIdle();
    expect(lib().openId).toBeNull();
    expect(lib().projects).toEqual([]);
    expect(getProject().tools).toEqual([]);
    expect([...st.data.keys()].sort()).toEqual([INDEX_KEY, 'unrelated']);
    await saveNow(); // nothing open: nothing is written
    expect(st.data.has(projectKey(getProject().id))).toBe(false);
  });

  it('start-up repairs the index: finishes interrupted deletions, lists unlisted records, drops dead entries', async () => {
    const a = await createProject(newInput('A'));
    const b = await createProject(newInput('B'));
    await storageIdle();
    const idx = index(st);
    // (1) a deletion of A that only got as far as the trash list
    idx.projects = idx.projects.filter((p) => p.id !== a);
    idx.trash = [a];
    // (2) a listed project whose record is gone
    idx.projects.push({ ...idx.projects[0]!, id: 'ghost', name: 'Ghost' });
    idx.openId = 'ghost';
    st.data.set(INDEX_KEY, idx);
    // (3) a project that was written but never listed (crash between record and index)
    st.data.set(projectKey('orphan'), { ...emptyProject(), id: 'orphan', name: 'Orphan' });
    // (4) something under the prefix that is not a project
    st.data.set(projectKey('junk'), 'not a project');

    newSession();
    await initLibrary();
    await storageIdle();
    expect(lib().projects.map((p) => p.name).sort()).toEqual(['B', 'Orphan']);
    expect(st.data.has(projectKey(a))).toBe(false);
    expect(index(st).trash).toEqual([]);
    expect([b, 'orphan']).toContain(lib().openId);
  });

  it('exports a project to a .gtt file and imports it as a new project', async () => {
    const a = await createProject(newInput('My: holder/1'));
    const blob = jpeg(5);
    const { registerPhoto } = await import('./imageCache');
    await registerPhoto('p1', blob);
    s().update((p) => {
      p.photos.push({ ...photo('p1'), url: 'blob:x' });
      p.tools = demoTools().map((t) => ({ ...t, photoId: 'p1' }));
    });
    const file = await exportProject(a); // saves first
    expect(file.fileName).toBe('My-holder-1.gtt');
    const un = unpackProjectFile(file.bytes);
    expect(un.project.id).toBe(a);
    expect(un.project.tools.length).toBe(4);
    expect(Array.from(un.photoBytes.get('p1')!)).toEqual([0xff, 0xd8, 5, 5, 5]);

    const imported = await importProjectFile(new Blob([file.bytes as BlobPart]));
    await storageIdle();
    expect(imported).not.toBe(a); // the id is taken: a new one
    expect(lib().openId).toBe(imported);
    expect(getProject().name).toBe('My: holder/1 2');
    expect(getProject().tools.length).toBe(4);
    expect(getProject().photos.map((p) => p.id)).toEqual(['p1']);
    expect(hasPhoto('p1')).toBe(true);
    expect((st.data.get(photoKey(imported, 'p1')) as Blob).type).toBe('image/jpeg');
    expect(lib().projects.length).toBe(2);
    expect(stored(st, a).tools.length).toBe(4); // the original is untouched

    // a file from another browser keeps its id
    await deleteProject(a);
    await deleteProject(imported);
    const again = await importProjectFile(new Blob([file.bytes as BlobPart]));
    expect(again).toBe(a);
    expect(getProject().name).toBe('My: holder/1');
  });

  it('project files written before named projects still open', async () => {
    const old = packProjectFile({ version: 1, photos: [], tools: demoTools(), bin: defaultBinSpec() } as unknown as Project, new Map());
    const id = await importProjectFile(new Blob([old as BlobPart]));
    expect(lib().openId).toBe(id);
    expect(getProject().name).toBe('Untitled');
    expect(getProject().kind).toBe('single');
    expect(getProject().tools.length).toBe(4);
    expect(getProject().tools.every((t) => t.useProjectDefaults === true)).toBe(true);
  });

  it('a damaged file changes nothing: the open project and the storage survive', async () => {
    const a = await createProject(newInput('A'));
    patchBin({ unitsX: 6 });
    await storageIdle();
    const writes = st.log.length;
    await expect(importProjectFile(new Blob([new Uint8Array([1, 2, 3, 4])]))).rejects.toThrow(/not a Gridfinity Tool Tool project/);
    expect(st.log.length).toBe(writes);
    expect(lib().openId).toBe(a);
    expect(getProject().bin.unitsX).toBe(6);
    expect(lib().busy).toBe(false);
  });

  it('opening a project that vanished from storage fails cleanly and keeps the open one', async () => {
    const a = await createProject(newInput('A'));
    const b = await createProject(newInput('B'));
    await storageIdle();
    st.data.delete(projectKey(a));
    await expect(openProject(a)).rejects.toThrow(/no longer in the browser storage/);
    expect(lib().openId).toBe(b);
    expect(getProject().name).toBe('B');
    expect(lib().busy).toBe(false);
  });

  it('helpers', () => {
    expect(uniqueName('A', ['B'])).toBe('A');
    expect(uniqueName('A', ['A', 'A 2'])).toBe('A 3');
    expect(normalizeIndex('garbage')).toEqual({ version: 1, projects: [], openId: null, trash: [], legacy: null });
    expect(normalizeIndex({ projects: [{ id: 'x' }, { id: 'x' }, { nope: 1 }], openId: 'gone' }).projects.length).toBe(1);
  });
});
