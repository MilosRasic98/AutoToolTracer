/**
 * App-level preferences: things that belong to the user rather than to a project. Stored under
 * `gtt2/prefs` (see './kv'); loaded once at start-up, written on every change.
 */
import { create } from 'zustand';
import { defaultBinSpec, defaultProjectDefaults } from '@/core/defaults';
import type { BinSpec, Project, ProjectDefaults } from '@/core/types';
import { MAX_GRID_UNITS, MAX_HEIGHT_UNITS } from '@/gridfinity';
import { enqueue, kv, plain } from './kv';
import { bin as normalizeBin, projectDefaults as normalizeDefaults } from './projectSchema';

export const PREFS_KEY = 'gtt2/prefs';

/** The steps the rotate handle can snap to, degrees; 0 = no snapping. */
export const ROTATE_SNAP_STEPS = [90, 45, 15, 5, 1, 0] as const;
export const DEFAULT_ROTATE_SNAP_DEG = 15;

/** The user's own starting values for new projects ("my defaults"). */
export interface UserDefaults {
  /** print bed, stacking lip, magnet / screw holes, floor, wall, fill and seams (grid size and height: see `drawer`) */
  bin: BinSpec;
  /** project-wide pocket defaults */
  defaults: ProjectDefaults;
  /** the drawer these defaults were last saved from: its grid, height and measured inner size */
  drawer: { unitsX: number; unitsY: number; heightUnits: number; innerMm: { x: number; y: number } | null } | null;
}

export interface Prefs {
  /** snap step of the rotate handle on the workbench, degrees; 0 = off */
  rotateSnapDeg: number;
  userDefaults: UserDefaults | null;
}

export const usePrefs = create<Prefs>()(() => ({ rotateSnapDeg: DEFAULT_ROTATE_SNAP_DEG, userDefaults: null }));

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function normalizeUserDefaults(v: unknown): UserDefaults | null {
  if (!isObj(v) || !isObj(v.bin)) return null;
  const d = v.drawer;
  let drawer: UserDefaults['drawer'] = null;
  if (isObj(d) && isNum(d.unitsX) && isNum(d.unitsY)) {
    const inner = d.innerMm;
    drawer = {
      unitsX: Math.min(MAX_GRID_UNITS, Math.max(1, Math.round(d.unitsX))),
      unitsY: Math.min(MAX_GRID_UNITS, Math.max(1, Math.round(d.unitsY))),
      heightUnits: Math.min(MAX_HEIGHT_UNITS, Math.max(1, Math.round(isNum(d.heightUnits) ? d.heightUnits : 3))),
      innerMm: isObj(inner) && isNum(inner.x) && isNum(inner.y) && inner.x > 0 && inner.y > 0 ? { x: inner.x, y: inner.y } : null,
    };
  }
  return { bin: normalizeBin(v.bin), defaults: normalizeDefaults(v.defaults), drawer };
}

/** Make stored preferences safe to use (missing or damaged values fall back to the defaults). */
export function normalizePrefs(raw: unknown): Prefs {
  const v = isObj(raw) ? raw : {};
  const snap = isNum(v.rotateSnapDeg) && (ROTATE_SNAP_STEPS as readonly number[]).includes(v.rotateSnapDeg) ? v.rotateSnapDeg : DEFAULT_ROTATE_SNAP_DEG;
  return { rotateSnapDeg: snap, userDefaults: normalizeUserDefaults(v.userDefaults) };
}

/** Read the stored preferences (start-up). Never rejects. */
export async function loadPrefs(): Promise<void> {
  try {
    usePrefs.setState(normalizePrefs(await enqueue(() => kv.get(PREFS_KEY))));
  } catch {
    /* unreadable storage: keep the defaults */
  }
}

/** Change preferences and store them. Never rejects (a preference that cannot be stored still applies to this session). */
export function setPrefs(patch: Partial<Prefs>): Promise<void> {
  usePrefs.setState(patch);
  const { rotateSnapDeg, userDefaults } = usePrefs.getState();
  return enqueue(() => kv.set(PREFS_KEY, plain({ rotateSnapDeg, userDefaults }))).catch(() => {});
}

/** What "save as my defaults" stores for a project's settings. */
export function userDefaultsFrom(
  project: Pick<Project, 'kind' | 'bin' | 'defaults' | 'drawerInnerMm'>,
  previous: UserDefaults | null,
): UserDefaults {
  const drawer: UserDefaults['drawer'] =
    project.kind === 'drawer'
      ? {
          unitsX: project.bin.unitsX,
          unitsY: project.bin.unitsY,
          heightUnits: typeof project.bin.heightUnits === 'number' ? project.bin.heightUnits : (previous?.drawer?.heightUnits ?? 3),
          innerMm: project.drawerInnerMm ? { ...project.drawerInnerMm } : null,
        }
      : (previous?.drawer ?? null);
  return {
    bin: { ...project.bin, bedSizeMm: { ...project.bin.bedSizeMm } },
    defaults: { ...project.defaults, outline: { ...project.defaults.outline } },
    drawer,
  };
}

export interface StartingSettings {
  bin: BinSpec;
  defaults: ProjectDefaults;
  drawerInnerMm: { x: number; y: number } | null;
}

/** Grid a new drawer starts with when nothing better is known. */
export const DEFAULT_DRAWER_UNITS = { unitsX: 8, unitsY: 6, heightUnits: 3 } as const;

/**
 * The settings a new project of `kind` starts with: the app's defaults, or the user's own.
 * A single holder always starts as a small auto-height bin that is fitted to its tools; a drawer
 * starts with the last saved drawer grid and height (or a placeholder size).
 */
export function startingSettings(kind: Project['kind'], user: UserDefaults | null): StartingSettings {
  const base = defaultBinSpec();
  const bin: BinSpec = user ? { ...user.bin, bedSizeMm: { ...user.bin.bedSizeMm } } : base;
  const defaults: ProjectDefaults = user ? { ...user.defaults, outline: { ...user.defaults.outline } } : defaultProjectDefaults();
  if (kind === 'drawer') {
    const d = user?.drawer ?? DEFAULT_DRAWER_UNITS;
    return { bin: { ...bin, unitsX: d.unitsX, unitsY: d.unitsY, heightUnits: d.heightUnits }, defaults, drawerInnerMm: user?.drawer?.innerMm ?? null };
  }
  return { bin: { ...bin, unitsX: base.unitsX, unitsY: base.unitsY, heightUnits: 'auto' }, defaults, drawerInnerMm: null };
}

/** How many 42 mm units fit a measured length, and what is left over. */
export function unitsThatFit(lengthMm: number): { units: number; leftoverMm: number } {
  if (!Number.isFinite(lengthMm) || lengthMm <= 0) return { units: 0, leftoverMm: 0 };
  const units = Math.min(MAX_GRID_UNITS, Math.floor((lengthMm + 1e-6) / 42));
  return { units, leftoverMm: Math.max(0, lengthMm - units * 42) };
}
