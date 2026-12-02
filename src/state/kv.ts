/**
 * The key-value storage everything persistent goes through (IndexedDB via idb-keyval in the app,
 * an in-memory map in tests and in ephemeral sessions).
 *
 * KEY SPACES
 *   gtt/project, gtt/photo/<photoId>     LEGACY single-slot autosave of the app before it had a
 *                                        project library. READ-ONLY: it is the user's backup. Every
 *                                        write or delete of such a key is refused here, whatever
 *                                        the caller.
 *   gtt2/...                             everything current: see './library', './vault', './prefs'.
 *
 * KEY PARTS. Ids become parts of keys ("gtt2/photo/<projectId>/<photoId>"), with "/" as the
 * separator. Only ids that match SAFE_ID (letters, digits, "_" and "-", at most 64) are ever used
 * as a key part, and prefix scans (`childKeys`) only return keys that are DIRECT children of the
 * prefix, so one id can never reach into another's keys ("p" versus "p/q").
 *
 * EPHEMERAL SESSIONS (`?demo=1`, `?sample=1`, `?example=1`) run on a private in-memory store, so they can use
 * every feature without ever reading, writing or clearing what the browser has stored.
 */
import { del, get, keys, set } from 'idb-keyval';

export interface KeyValueStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  keys(): Promise<unknown[]>;
}

export const LEGACY_PROJECT_KEY = 'gtt/project';
export const LEGACY_PHOTO_PREFIX = 'gtt/photo/';

/** True for the keys of the pre-library autosave, which must never be written or deleted. */
export function isLegacyKey(key: unknown): boolean {
  return typeof key === 'string' && (key === LEGACY_PROJECT_KEY || key.startsWith(LEGACY_PHOTO_PREFIX));
}

const idbStore: KeyValueStore = {
  get: (key) => get(key),
  set: (key, value) => set(key, value),
  del: (key) => del(key),
  keys: () => keys(),
};

/** A store that lives in memory only (tests, ephemeral sessions). */
export function memoryStore(initial: Record<string, unknown> = {}): KeyValueStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>(Object.entries(initial));
  return {
    data,
    get: async (k) => data.get(k),
    set: async (k, v) => void data.set(k, v),
    del: async (k) => void data.delete(k),
    keys: async () => [...data.keys()],
  };
}

let persistent: KeyValueStore = idbStore;
let ephemeralStore: KeyValueStore | null = null;
const backendListeners = new Set<() => void>();

function backend(): KeyValueStore {
  return ephemeralStore ?? persistent;
}

/** Tests only: swap the persistent backend (pass null for IndexedDB again). */
export function setStorageBackend(next: KeyValueStore | null): void {
  persistent = next ?? idbStore;
  for (const fn of backendListeners) fn();
}

/**
 * Mark this session as ephemeral: from now on all storage is a private in-memory store and the
 * browser's stored projects, vault and preferences are neither read, written nor cleared.
 */
export function setEphemeralSession(on: boolean): void {
  if (!on) fallback = false;
  if (on === !!ephemeralStore) return;
  ephemeralStore = on ? memoryStore() : null;
  for (const fn of backendListeners) fn();
}

export function isEphemeralSession(): boolean {
  return !!ephemeralStore;
}

let fallback = false;

/**
 * The browser refuses to store anything (a private window, storage blocked or broken): carry on
 * in memory so the app stays usable. Nothing is kept beyond the tab; the UI says so.
 */
export function fallBackToMemory(): void {
  fallback = true;
  setEphemeralSession(true);
}

/** True when the session runs in memory because the browser storage could not be used. */
export function isStorageFallback(): boolean {
  return fallback && !!ephemeralStore;
}

/** Called whenever the backend is swapped (modules drop what they remember about stored keys). */
export function onStorageBackendChange(fn: () => void): () => void {
  backendListeners.add(fn);
  return () => backendListeners.delete(fn);
}

function refuseLegacy(key: string): void {
  if (isLegacyKey(key)) throw new Error(`Refusing to modify the legacy autosave key "${key}": it is read-only.`);
}

/** The storage, with the legacy keys write-protected. */
export const kv: KeyValueStore = {
  get: (key) => backend().get(key),
  set: async (key, value) => {
    refuseLegacy(key);
    await backend().set(key, value);
  },
  del: async (key) => {
    refuseLegacy(key);
    await backend().del(key);
  },
  keys: () => backend().keys(),
};

/** What an id must look like to be used as part of a storage key. */
export const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isSafeId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_ID.test(id);
}

/**
 * The keys DIRECTLY under `prefix` (which must end with "/"): `prefix + <one safe id>`. A key
 * with anything else after the prefix (a further "/", odd characters) belongs to something else
 * and is not returned, so deleting "everything of project p" can never touch project "p/q".
 * Pass `allKeys` to scan a list read earlier instead of asking the storage again.
 */
export async function childKeys(prefix: string, allKeys?: readonly unknown[]): Promise<string[]> {
  const out: string[] = [];
  for (const k of allKeys ?? (await kv.keys())) {
    if (typeof k === 'string' && k.startsWith(prefix) && SAFE_ID.test(k.slice(prefix.length))) out.push(k);
  }
  return out;
}

let chain: Promise<unknown> = Promise.resolve();

/**
 * Run a storage job after every job queued before it, so saves, switches and deletes never
 * interleave. The returned promise settles with the job's result (or rejects with its error); a
 * failing job never blocks the ones behind it.
 */
export function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = chain.then(job, job);
  chain = run.catch(() => {
    /* reported to the caller through `run` */
  });
  return run;
}

/** Resolves when every job queued so far has finished. */
export function storageIdle(): Promise<void> {
  return chain.then(
    () => undefined,
    () => undefined,
  );
}

/** A value as IndexedDB would store it: plain data, no proxies or frozen store objects. */
export function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
