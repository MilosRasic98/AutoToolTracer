/**
 * The bundled example project: the loader (download with an injected fetch, import, open the
 * copy already in the library) and the bundled file itself (contents, no photo metadata, size,
 * the planned pieces). Node-only.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { defaultBinSpec, defaultProjectDefaults, emptyProject } from '@/core/defaults';
import type { Project } from '@/core/types';
import { demoTools, SAMPLE_PHOTO_URL } from './actions';
import { deriveProject } from './derived';
import { downloadExampleProject, EXAMPLE_PROJECT_NAME, EXAMPLE_PROJECT_URL, findExampleProject, openExampleProject, type FetchLike } from './exampleProject';
import { setImageDecoder } from './imageCache';
import { memoryStore, setEphemeralSession, setStorageBackend, storageIdle } from './kv';
import { createProject, initLibrary, resetLibraryForTests, useLibrary } from './library';
import { packProjectFile, unpackProjectFile } from './projectFile';
import { normalizeProject } from './projectSchema';
import { getProject, useProjectStore } from './store';

const BUNDLED = resolve(__dirname, '../../public/samples/toolbox-drawer-1.gtt');

/** A small valid project file. */
function smallProjectFile(name = 'Toolbox Drawer 1'): Uint8Array {
  const project = { version: 1, id: 'example-file-id', name, kind: 'single', photos: [], tools: demoTools(), bin: defaultBinSpec() } as unknown as Project;
  return packProjectFile(project, new Map());
}

/** A fetch that answers every request with these bytes, and counts the requests. */
function fetchOf(bytes: Uint8Array, status = 200): FetchLike & { calls: string[] } {
  const calls: string[] = [];
  const fn = async (url: string) => {
    calls.push(url);
    return { ok: status >= 200 && status < 300, status, blob: async () => new Blob([bytes as BlobPart]) };
  };
  return Object.assign(fn, { calls });
}

const lib = () => useLibrary.getState();

beforeEach(async () => {
  setEphemeralSession(false);
  setImageDecoder(async () => ({ width: 40, height: 30 }));
  resetLibraryForTests();
  useProjectStore.getState().replace(emptyProject());
  setStorageBackend(memoryStore());
  await initLibrary();
});

afterEach(async () => {
  await storageIdle();
  setStorageBackend(null);
  setImageDecoder(null);
});

describe('example project loader', () => {
  it('the URL is built on the app base like the sample photo (works under a sub-path)', () => {
    expect(EXAMPLE_PROJECT_URL).toBe(SAMPLE_PHOTO_URL.replace('pliers-coin.jpg', 'toolbox-drawer-1.gtt'));
    expect(EXAMPLE_PROJECT_URL).toBe(`${import.meta.env.BASE_URL}samples/toolbox-drawer-1.gtt`);
  });

  it('downloads, imports under the example name and opens it', async () => {
    const f = fetchOf(smallProjectFile());
    const id = await openExampleProject(f);
    await storageIdle();
    expect(f.calls).toEqual([EXAMPLE_PROJECT_URL]);
    expect(lib().openId).toBe(id);
    expect(getProject().name).toBe(EXAMPLE_PROJECT_NAME);
    expect(getProject().tools.length).toBe(4);
    expect(lib().projects.map((p) => p.name)).toEqual([EXAMPLE_PROJECT_NAME]);
  });

  it('an HTTP error says so and changes nothing', async () => {
    await expect(openExampleProject(fetchOf(new Uint8Array(), 404))).rejects.toThrow(/could not be downloaded.*error 404/);
    expect(lib().projects).toEqual([]);
    expect(lib().busy).toBe(false);
  });

  it('a network failure says so in plain words', async () => {
    const offline: FetchLike = async () => {
      throw new TypeError('Failed to fetch');
    };
    await expect(downloadExampleProject(offline)).rejects.toThrow(/could not be downloaded\. Check the internet connection/);
    await expect(openExampleProject(offline)).rejects.toThrow(/Check the internet connection/);
    expect(lib().projects).toEqual([]);
  });

  it('a download that is not a project file is refused', async () => {
    const html = new TextEncoder().encode('<!doctype html><html><body>index</body></html>');
    await expect(openExampleProject(fetchOf(html))).rejects.toThrow(/not a project file/);
    // a zip without a project in it: the import's own message
    const zipNoProject = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6]);
    await expect(openExampleProject(fetchOf(zipNoProject))).rejects.toThrow(/not a Gridfinity Tool Tool project|damaged/);
    expect(lib().projects).toEqual([]);
    expect(lib().busy).toBe(false);
  });

  it('opens the copy already in the library instead of importing a second one', async () => {
    const f = fetchOf(smallProjectFile());
    const first = await openExampleProject(f);
    const other = await createProject({ name: 'Mine', kind: 'single', bin: defaultBinSpec(), defaults: defaultProjectDefaults() });
    expect(lib().openId).toBe(other);
    const again = await openExampleProject(f);
    await storageIdle();
    expect(again).toBe(first);
    expect(lib().openId).toBe(first);
    expect(f.calls.length).toBe(1); // no second download
    expect(lib().projects.filter((p) => p.name.startsWith('Example')).length).toBe(1);
    expect(findExampleProject(lib().projects)).toBe(first);
    expect(findExampleProject([{ id: 'x', name: 'Toolbox Drawer 1' }])).toBeNull();
  });

  it('two clicks at once import once', async () => {
    const f = fetchOf(smallProjectFile());
    const [a, b] = await Promise.all([openExampleProject(f), openExampleProject(f)]);
    await storageIdle();
    expect(a).toBe(b);
    expect(f.calls.length).toBe(1);
    expect(lib().projects.length).toBe(1);
  });
});

// ------------------------------------------------------------------------------------------
// The bundled file
// ------------------------------------------------------------------------------------------

interface JpegLayout {
  /** every marker segment of the file (before, between and after the scans), with its payload */
  segments: { marker: number; data: Uint8Array }[];
  /** bytes after the first end-of-image marker that follows the scan data */
  trailing: number;
}

/** Walk a JPEG from SOI to the first EOI after scan data: its marker segments and what follows EOI. */
function scanJpeg(b: Uint8Array): JpegLayout {
  if (b[0] !== 0xff || b[1] !== 0xd8) throw new Error('not a JPEG');
  const segments: JpegLayout['segments'] = [];
  let i = 2;
  let inScan = false;
  let scanned = false;
  while (i < b.length) {
    if (inScan) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const n = b[i + 1];
      if (n === undefined) break;
      if (n === 0xff) i++; // fill byte
      else if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) i += 2; // stuffed byte, restart marker
      else inScan = false; // a real marker: read it below
      continue;
    }
    if (b[i] !== 0xff || i + 1 >= b.length) throw new Error(`bad JPEG segment at ${i}`);
    const m = b[i + 1]!;
    if (m === 0xff) {
      i++;
      continue;
    }
    if (m === 0xd9) {
      if (!scanned) throw new Error('end of image before any scan');
      return { segments, trailing: b.length - (i + 2) };
    }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    if (i + 4 > b.length) break;
    const len = (b[i + 2]! << 8) | b[i + 3]!;
    segments.push({ marker: m, data: b.subarray(i + 4, i + 2 + len) });
    i += 2 + len;
    if (m === 0xda) inScan = scanned = true;
  }
  throw new Error('no end of image');
}

const ascii = (d: Uint8Array, n: number): string => String.fromCharCode(...d.subarray(0, n));

/** Why this JPEG is not clean of metadata, or null when it is. */
function metadataProblem(b: Uint8Array): string | null {
  const { segments, trailing } = scanJpeg(b);
  for (const { marker, data } of segments) {
    if (marker === 0xe1) return `APP1 (Exif / XMP: ${JSON.stringify(ascii(data, 4))})`;
    if (marker === 0xed) return 'APP13 (IPTC)';
    if (marker === 0xfe) return 'COM (comment)';
    if (marker === 0xe2 && ascii(data, 4) === 'MPF\0') return 'APP2 MPF (multi-picture)';
  }
  if (trailing > 0) return `${trailing} bytes after the end of the image`;
  return null;
}

describe('bundled example drawer', () => {
  let bytes: Uint8Array;
  let unpacked: ReturnType<typeof unpackProjectFile>;
  let project: Project;

  beforeAll(() => {
    if (!existsSync(BUNDLED)) throw new Error(`The bundled example project is missing: ${BUNDLED}`);
    bytes = new Uint8Array(readFileSync(BUNDLED));
    unpacked = unpackProjectFile(bytes);
    project = normalizeProject(JSON.parse(JSON.stringify(unpacked.project)));
  });

  it('is a valid project: 20 photos, 23 tools, a 20 x 10 drawer', () => {
    expect(project.kind).toBe('drawer');
    expect(project.photos.length).toBe(20);
    expect(project.tools.length).toBe(23);
    expect([project.bin.unitsX, project.bin.unitsY]).toEqual([20, 10]);
    expect(unpacked.project.tools.length).toBe(23);
  });

  it('every tool refers to a photo of the file and every photo has its bytes', () => {
    const photoIds = new Set(project.photos.map((p) => p.id));
    for (const t of project.tools) expect(photoIds.has(t.photoId), `tool ${t.id}`).toBe(true);
    for (const p of project.photos) expect(unpacked.photoBytes.get(p.id)?.length ?? 0, `photo ${p.id}`).toBeGreaterThan(1000);
  });

  it('no photo carries metadata: no Exif / XMP, IPTC, comment, MPF, nor anything after the image', () => {
    for (const p of project.photos) expect(metadataProblem(unpacked.photoBytes.get(p.id)!), `photo ${p.id}`).toBeNull();
  });

  it('the metadata guard catches what it looks for', () => {
    const seg = (m: number, payload: number[]) => [0xff, m, 0, payload.length + 2, ...payload];
    const sos = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x12, 0xff, 0x00, 0x34];
    const jpg = (...parts: number[][]) => new Uint8Array([0xff, 0xd8, ...parts.flat()]);
    const eoi = [0xff, 0xd9];
    const icc = [...'ICC_PROFILE'].map((c) => c.charCodeAt(0));
    expect(metadataProblem(jpg(seg(0xe0, [1, 2]), seg(0xe2, icc), sos, eoi))).toBeNull();
    expect(metadataProblem(jpg(seg(0xe1, [0x45, 0x78, 0x69, 0x66]), sos, eoi))).toMatch(/APP1/);
    expect(metadataProblem(jpg(seg(0xed, [1]), sos, eoi))).toMatch(/APP13/);
    expect(metadataProblem(jpg(seg(0xfe, [1]), sos, eoi))).toMatch(/COM/);
    expect(metadataProblem(jpg(seg(0xe2, [0x4d, 0x50, 0x46, 0]), sos, eoi))).toMatch(/MPF/);
    expect(metadataProblem(jpg(sos, eoi, [0xff, 0xd8, 0xff, 0xd9]))).toMatch(/after the end/);
  });

  it('is smaller than 30 MB', () => {
    expect(statSync(BUNDLED).size).toBeLessThan(30 * 1024 * 1024);
  });

  it('plans into 8 printable pieces', () => {
    const d = deriveProject(project);
    expect(d.error).toBeNull();
    expect(d.plan?.pieces.length).toBe(8);
  });

  it('imports through the loader as a normal project', async () => {
    const id = await openExampleProject(fetchOf(bytes));
    await storageIdle();
    expect(lib().openId).toBe(id);
    expect(getProject().name).toBe(EXAMPLE_PROJECT_NAME);
    expect(getProject().kind).toBe('drawer');
    expect(getProject().photos.length).toBe(20);
    expect(getProject().tools.length).toBe(23);
  });
});
