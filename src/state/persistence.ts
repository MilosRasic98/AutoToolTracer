/**
 * Persistence, as the rest of the app imports it. The work is done in:
 *
 *   './kv'           the key-value storage (IndexedDB), the write-protected legacy keys, ephemeral
 *                    sessions
 *   './library'      the project library: many stored projects, autosave of the open one, the
 *                    one-time import of the legacy single-slot autosave
 *   './projectFile'  .gtt project files (a zip of project.json, photos and tool pictures)
 *   './vault'        the tool vault
 *   './prefs'        app-level preferences
 *
 * EPHEMERAL SESSIONS (`?demo=1`, `?sample=1`, `?example=1`) never read, write or clear anything the browser
 * has stored: they run on an in-memory store.
 *
 * Known limit: two tabs of the app with the SAME project open overwrite each other's saves of
 * that project (the tab that changed something last wins). Different projects in different tabs
 * are fine.
 */
export { isEphemeralSession, setEphemeralSession, setStorageBackend, type KeyValueStore } from './kv';
export { importProjectFile, saveNow, startAutosave } from './library';
export { downloadBytes, packProjectFile, serializableProject, sniffImageType, unpackProjectFile } from './projectFile';
export { normalizeProject } from './projectSchema';
