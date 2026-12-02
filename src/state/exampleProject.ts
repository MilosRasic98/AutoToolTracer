/**
 * The bundled example project (a real drawer: 20 photos, 23 tools, a 20 x 10 grid). It is an
 * ordinary .gtt project file next to the app; opening it downloads the file and imports it
 * through the normal import path, so afterwards it is a project of the library like any other.
 *
 * It is recognised in the library by its fixed name: when a project of that name exists, it is
 * opened instead of importing a second copy.
 */
import { importProjectFile, openProject, useLibrary, type ProjectMeta } from './library';

export const EXAMPLE_PROJECT_URL = `${import.meta.env?.BASE_URL ?? './'}samples/toolbox-drawer-1.gtt`;

/** The name the example gets in the library (and by which it is found again). */
export const EXAMPLE_PROJECT_NAME = 'Example: Toolbox Drawer 1';

/** Rough download size, for the UI. */
export const EXAMPLE_PROJECT_SIZE_TEXT = '22 MB';

/** The part of `fetch` the loader uses (injectable for tests). */
export type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; blob(): Promise<Blob> }>;

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

/** Download the example project file. Every failure becomes an error with a plain message. */
export async function downloadExampleProject(fetchFn: FetchLike = (url) => fetch(url)): Promise<Blob> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchFn(EXAMPLE_PROJECT_URL);
  } catch {
    throw new Error('The example drawer could not be downloaded. Check the internet connection and try again.');
  }
  if (!res.ok) throw new Error(`The example drawer could not be downloaded (the server answered with error ${res.status}).`);
  let blob: Blob;
  try {
    blob = await res.blob();
  } catch {
    throw new Error('The download of the example drawer stopped before it was complete. Try again.');
  }
  const head = new Uint8Array(await blob.slice(0, ZIP_MAGIC.length).arrayBuffer());
  if (head.length < ZIP_MAGIC.length || ZIP_MAGIC.some((b, i) => head[i] !== b)) {
    throw new Error('The example drawer download is not a project file (the server sent something else).');
  }
  return blob;
}

/** The id of the example in the library, or null when it has not been imported. */
export function findExampleProject(projects: readonly Pick<ProjectMeta, 'id' | 'name'>[]): string | null {
  return projects.find((p) => p.name === EXAMPLE_PROJECT_NAME)?.id ?? null;
}

let inFlight: Promise<string> | null = null;

/**
 * Open the example: the copy already in the library if there is one, else download it, import it
 * as a new project and open it. Resolves with the project id. A second call while one runs gets
 * the same promise, so a double click never imports twice.
 */
export function openExampleProject(fetchFn?: FetchLike): Promise<string> {
  inFlight ??= (async () => {
    const existing = findExampleProject(useLibrary.getState().projects);
    if (existing) {
      await openProject(existing);
      return existing;
    }
    const blob = await downloadExampleProject(fetchFn);
    return importProjectFile(blob, { name: EXAMPLE_PROJECT_NAME });
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}
