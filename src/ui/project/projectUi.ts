/** Things several project views do: run a library operation with error reporting, file pickers, quick start. */
import { loadSamplePhoto } from '@/state/actions';
import { EXAMPLE_PROJECT_SIZE_TEXT, findExampleProject, openExampleProject } from '@/state/exampleProject';
import { createProject, exportProject, importProjectFile, uniqueName, useLibrary } from '@/state/library';
import { startingSettings, usePrefs } from '@/state/prefs';
import { downloadBytes, pickFile } from '@/state/projectFile';
import { useUi } from '@/state/ui';

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Run a library operation; a failure becomes an error toast. Resolves with null on failure. */
export async function libraryTry<T>(what: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    useUi.getState().toast(`${what}: ${errorText(e)}`, 'error');
    return null;
  }
}

/** "Import from file…": pick a .gtt file, add it to the library and open it. */
export async function importProjectFromPicker(): Promise<void> {
  const file = await pickFile('.gtt,.zip,application/zip');
  if (!file) return;
  const id = await libraryTry('The file could not be imported', () => importProjectFile(file));
  if (id) {
    useUi.getState().set({ projectsOpen: false });
    useUi.getState().toast(`Imported ${file.name} as a new project.`);
  }
}

/** "Export to file": download a project of the library as a .gtt file. */
export async function exportProjectToFile(id: string): Promise<void> {
  const file = await libraryTry('The project could not be exported', () => exportProject(id));
  if (file) downloadBytes(file.fileName, file.bytes, 'application/zip');
}

/**
 * Make sure a project is open before something is added to it (a dropped photo, the sample):
 * with an empty library a single holder with the starting settings is created on the spot.
 */
export async function ensureProjectOpen(name = 'Untitled holder'): Promise<boolean> {
  const lib = useLibrary.getState();
  if (lib.openId) return true;
  const start = startingSettings('single', usePrefs.getState().userDefaults);
  const id = await libraryTry('A project could not be created', () =>
    createProject({ name: uniqueName(name, lib.projects.map((p) => p.name)), kind: 'single', bin: start.bin, defaults: start.defaults }),
  );
  if (id) useUi.getState().set({ projectsOpen: false, newProjectOpen: false });
  return !!id;
}

/** The sample photo in a project of its own (or in the open one). */
export async function trySample(): Promise<void> {
  if (await ensureProjectOpen('Sample: pliers')) await loadSamplePhoto();
}

/**
 * "Open the example drawer": open the example project, downloading and importing it first when
 * the library does not have it yet. The busy veil names the download while it runs.
 */
export async function tryExample(): Promise<boolean> {
  const ui = useUi.getState();
  const downloading = !findExampleProject(useLibrary.getState().projects);
  if (downloading) ui.set({ busyNote: `Downloading the example drawer (${EXAMPLE_PROJECT_SIZE_TEXT})…` });
  try {
    const id = await libraryTry('The example drawer could not be opened', () => openExampleProject());
    if (!id) return false;
    useUi.getState().set({ projectsOpen: false, newProjectOpen: false, view: 'workbench' });
    return true;
  } finally {
    if (downloading) useUi.getState().set({ busyNote: null });
  }
}

const DATE = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export function formatWhen(ms: number): string {
  if (!(ms > 0)) return 'unknown';
  try {
    return DATE.format(new Date(ms));
  } catch {
    return 'unknown';
  }
}
