/**
 * Small pure rules shared by every action module (kept apart so the modules can use them without
 * importing each other).
 */
import { normalizeAngleDeg } from '@/core/geometry2d';
import type { GridRegion, Project } from '@/core/types';
import { MAX_GRID_UNITS } from '@/gridfinity';

const finiteOr = (v: number, fallback: number): number => (Number.isFinite(v) ? v : fallback);

/**
 * Most cuts (holes / slots) one feature may have, whatever its rows and columns allow on their
 * own: beyond this every pointer move would rebuild thousands of cuts and the UI freezes. The
 * loader and every feature edit keep to it (a hole array loses rows, never columns).
 */
export const MAX_FEATURE_CUTS = 2000;

/** Inside the grid, at least one cell, whole numbers. */
export function cellInGrid(c: GridRegion['cell'], unitsX: number, unitsY: number): boolean {
  return [c.i0, c.j0, c.nx, c.ny].every(Number.isInteger) && c.nx >= 1 && c.ny >= 1 && c.i0 >= 0 && c.j0 >= 0 && c.i0 + c.nx <= unitsX && c.j0 + c.ny <= unitsY;
}

/**
 * Keep the regions inside the grid: a region that sticks out is cut back to the grid, one that is
 * entirely outside goes (the planner's `validateRegions` rules). Call inside a store update; the
 * store's `update` runs it after every change, so whatever resizes the grid (Fit bin,
 * Auto-arrange, a first detection, the bin settings) keeps the regions in it. Cheap and a no-op
 * when every region already fits.
 */
export function clipRegionsToGrid(p: Project): void {
  if (!p.regions || p.regions.length === 0) return;
  const ux = clampUnits(p.bin.unitsX);
  const uy = clampUnits(p.bin.unitsY);
  if (p.regions.every((r) => cellInGrid(r.cell, ux, uy))) return;
  const kept: GridRegion[] = [];
  for (const r of p.regions) {
    if (cellInGrid(r.cell, ux, uy)) {
      kept.push(r);
      continue;
    }
    const i0 = Math.max(0, r.cell.i0);
    const j0 = Math.max(0, r.cell.j0);
    const i1 = Math.min(ux, r.cell.i0 + r.cell.nx);
    const j1 = Math.min(uy, r.cell.j0 + r.cell.ny);
    if (i1 > i0 && j1 > j0) {
      r.cell = { i0, j0, nx: i1 - i0, ny: j1 - j0 };
      kept.push(r);
    }
  }
  p.regions = kept;
}

/** Grid units within what the planner accepts (1..MAX_GRID_UNITS). */
export function clampUnits(v: number, fallback = 1): number {
  return Math.min(MAX_GRID_UNITS, Math.max(1, Math.round(finiteOr(v, fallback))));
}

/**
 * An angle as stored: wrapped to (-180, 180] and free of float dust (0.1 deg steps stay exact).
 * Wrapped FIRST, then rounded: wrapping subtracts 360, which brings the dust back
 * (359.3 - 360 = -0.6999999999999886).
 */
export function cleanAngleDeg(deg: number): number {
  const n = Math.round(normalizeAngleDeg(deg) * 1000) / 1000;
  if (n === 0) return 0; // never -0
  return n <= -180 ? 180 : n;
}

/** True when the project's grid is fixed (a drawer): fitting and arranging never resize it. */
export function hasFixedGrid(project: Pick<Project, 'kind'>): boolean {
  return project.kind === 'drawer';
}

/** A coordinate as stored: micrometre precision is plenty and keeps the numbers readable. */
export const round3 = (v: number): number => Math.round(v * 1000) / 1000;
