/**
 * Drawer regions as items of the project: blocks of whole grid cells that are NOT tool holder,
 * either a regular open Gridfinity bin or an empty area where nothing is printed.
 *
 * RULES (the same ones the planner's `validateRegions` enforces, applied here already while the
 * user draws, so nothing is silently dropped later):
 *   - a region is a rectangle of whole cells inside the grid, at least 1 x 1;
 *   - regions never overlap each other.
 * A region that would break a rule is not created / not moved / not resized.
 *
 * Regions only exist in drawer projects (`activeRegions` in './featureGeometry' is what the
 * planner is given).
 */
import { defaultStandardBinParams } from '@/core/defaults';
import type { BinPiece, BinSpec, GridRegion, Project, StandardBinParams, Vec2 } from '@/core/types';
import { MIN_FLOOR_MM, baseTopMm, compartmentSize, sanitizeBinParams } from '@/gridfinity';
import { cellInGrid, clampUnits, clipRegionsToGrid } from './limits';
import { standardBin as normalizeBinParams } from './projectSchema';
import { getProject, useProjectStore, type UpdateOptions } from './store';
import { useUi } from './ui';

export type Cell = GridRegion['cell'];

const update = (fn: (p: Project) => void, opts?: UpdateOptions) => useProjectStore.getState().update(fn, opts);

// ------------------------------------------------------------------------------------------
// Rules (pure)
// ------------------------------------------------------------------------------------------

export function cellsOverlap(a: Cell, b: Cell): boolean {
  return a.i0 < b.i0 + b.nx && b.i0 < a.i0 + a.nx && a.j0 < b.j0 + b.ny && b.j0 < a.j0 + a.ny;
}

/** May a region occupy `cell`? `others` are the regions it must not overlap (itself left out). */
export function regionCellValid(cell: Cell, others: readonly Pick<GridRegion, 'cell'>[], unitsX: number, unitsY: number): boolean {
  return cellInGrid(cell, unitsX, unitsY) && !others.some((o) => cellsOverlap(cell, o.cell));
}

/**
 * The block of whole cells a drag from `a` to `b` (bin mm) covers, clipped to the grid. A drag
 * that starts and ends in the same cell is that one cell. Null when the drag never touches the grid.
 */
export function cellRectFromPoints(a: Vec2, b: Vec2, unitsX: number, unitsY: number): Cell | null {
  const cell = (v: number) => Math.floor(v / 42 + 1e-9);
  const i0 = Math.min(cell(a.x), cell(b.x));
  const i1 = Math.max(cell(a.x), cell(b.x));
  const j0 = Math.min(cell(a.y), cell(b.y));
  const j1 = Math.max(cell(a.y), cell(b.y));
  const ci0 = Math.max(0, i0);
  const cj0 = Math.max(0, j0);
  const ci1 = Math.min(unitsX - 1, i1);
  const cj1 = Math.min(unitsY - 1, j1);
  if (ci1 < ci0 || cj1 < cj0) return null;
  return { i0: ci0, j0: cj0, nx: ci1 - ci0 + 1, ny: cj1 - cj0 + 1 };
}

/** `cell` moved by whole cells, kept inside the grid (its size never changes). */
export function movedCell(cell: Cell, di: number, dj: number, unitsX: number, unitsY: number): Cell {
  return {
    ...cell,
    i0: Math.min(Math.max(0, unitsX - cell.nx), Math.max(0, cell.i0 + Math.round(di))),
    j0: Math.min(Math.max(0, unitsY - cell.ny), Math.max(0, cell.j0 + Math.round(dj))),
  };
}

export type Corner = 'sw' | 'se' | 'nw' | 'ne';

/**
 * `cell` with one corner dragged to the grid cell (ci, cj) that corner should now occupy; the
 * opposite corner stays where it is. Clipped to the grid, never smaller than 1 x 1.
 */
export function resizedCell(cell: Cell, corner: Corner, ci: number, cj: number, unitsX: number, unitsY: number): Cell {
  let i0 = cell.i0;
  let i1 = cell.i0 + cell.nx - 1;
  let j0 = cell.j0;
  let j1 = cell.j0 + cell.ny - 1;
  const ii = Math.min(unitsX - 1, Math.max(0, Math.round(ci)));
  const jj = Math.min(unitsY - 1, Math.max(0, Math.round(cj)));
  if (corner === 'sw' || corner === 'nw') i0 = Math.min(ii, i1);
  else i1 = Math.max(ii, i0);
  if (corner === 'sw' || corner === 'se') j0 = Math.min(jj, j1);
  else j1 = Math.max(jj, j0);
  return { i0, j0, nx: i1 - i0 + 1, ny: j1 - j0 + 1 };
}

/** "Bin 1", "Bin 2" ... / "Empty 1" ...: the first name not in use (names become file names). */
export function nextRegionName(regions: readonly Pick<GridRegion, 'name'>[], kind: GridRegion['kind']): string {
  const used = new Set(regions.map((r) => r.name));
  const base = kind === 'bin' ? 'Bin' : 'Empty';
  for (let n = 1; ; n++) if (!used.has(`${base} ${n}`)) return `${base} ${n}`;
}

// `cellInGrid` and `clipRegionsToGrid` live in './limits' (the store runs the latter after every update)
export { cellInGrid, clipRegionsToGrid };

// ------------------------------------------------------------------------------------------
// What a regular bin will look like (for drawing and for the inspector)
// ------------------------------------------------------------------------------------------

export interface BinPieceLayout {
  /** the parameters as the planner will use them (clamped to what can be built) */
  params: StandardBinParams;
  /** what the planner had to change, in plain sentences */
  notes: string[];
  /** inner opening of one compartment, mm */
  compartment: { w: number; h: number };
  /** depth of the cavity below the top face, mm (0 = too short for a cavity: printed solid) */
  depthMm: number;
  /** every compartment as a rectangle in the BIN frame */
  rects: { x: number; y: number; w: number; h: number }[];
  /** corner radius of the compartments */
  radius: number;
}

/**
 * The compartments of one printable bin piece, exactly as the planner cuts them (it clamps the
 * parameters with the same `sanitizeBinParams`). A bin region larger than the print bed is split
 * into several pieces; each piece is a bin of its own and gets its share of the compartments.
 *
 * `regionPieces` are ALL the planner's pieces built from this region (`pieces.filter(p =>
 * p.regionId === region.id)`): whether the region was split, and what it was split from, is read
 * off them, exactly as the planner decided it. Without them the region is taken as the planner
 * sees it, clipped to the grid.
 */
export function binPieceLayout(
  piece: Pick<BinPiece, 'cell' | 'originMm'>,
  region: Pick<GridRegion, 'cell' | 'bin'>,
  bin: BinSpec,
  heightMm: number,
  regionPieces?: readonly Pick<BinPiece, 'cell'>[],
): BinPieceLayout {
  const W = piece.cell.nx * 42 - 0.5;
  const D = piece.cell.ny * 42 - 0.5;
  const notes: string[] = [];
  const base = region.bin ?? defaultStandardBinParams();
  // the region as the planner built it: the block its pieces cover (or the stored one, clipped to the grid)
  let whole: Cell;
  let split: boolean;
  if (regionPieces && regionPieces.length > 0) {
    const i0 = Math.min(...regionPieces.map((p) => p.cell.i0));
    const j0 = Math.min(...regionPieces.map((p) => p.cell.j0));
    const i1 = Math.max(...regionPieces.map((p) => p.cell.i0 + p.cell.nx));
    const j1 = Math.max(...regionPieces.map((p) => p.cell.j0 + p.cell.ny));
    whole = { i0, j0, nx: i1 - i0, ny: j1 - j0 };
    split = regionPieces.length > 1;
  } else {
    const ux = clampUnits(bin.unitsX);
    const uy = clampUnits(bin.unitsY);
    const i0 = Math.max(0, region.cell.i0);
    const j0 = Math.max(0, region.cell.j0);
    whole = { i0, j0, nx: Math.max(1, Math.min(ux, region.cell.i0 + region.cell.nx) - i0), ny: Math.max(1, Math.min(uy, region.cell.j0 + region.cell.ny) - j0) };
    split = piece.cell.nx !== whole.nx || piece.cell.ny !== whole.ny;
  }
  // the planner shares the compartments out in proportion to the split
  const params = split
    ? {
        ...base,
        compartmentsX: Math.max(1, Math.round((base.compartmentsX * piece.cell.nx) / whole.nx)),
        compartmentsY: Math.max(1, Math.round((base.compartmentsY * piece.cell.ny) / whole.ny)),
      }
    : base;
  const g = { W, D, cx: (piece.cell.nx * 42) / 2, cy: (piece.cell.ny * 42) / 2, H: heightMm, cutTopZ: heightMm + 1, lip: !!bin.stackingLip, minFloorTopMm: baseTopMm(bin) + MIN_FLOOR_MM };
  const { p, cavity } = sanitizeBinParams(params, g, 'This bin', notes);
  const size = compartmentSize(p, W, D);
  const rects: BinPieceLayout['rects'] = [];
  if (cavity) {
    const x0 = piece.originMm.x + 0.25 + p.wallMm;
    const y0 = piece.originMm.y + 0.25 + p.wallMm;
    for (let j = 0; j < p.compartmentsY; j++) {
      for (let i = 0; i < p.compartmentsX; i++) rects.push({ x: x0 + i * (size.w + p.dividerMm), y: y0 + j * (size.h + p.dividerMm), w: size.w, h: size.h });
    }
  }
  return {
    params: p,
    notes,
    compartment: size,
    depthMm: cavity ? Math.max(0, heightMm - p.floorTopMm) : 0,
    rects,
    radius: Math.min(Math.max(0.5, 3.75 - p.wallMm), size.w / 2, size.h / 2),
  };
}

// ------------------------------------------------------------------------------------------
// Store actions
// ------------------------------------------------------------------------------------------

const gridOf = (p: Pick<Project, 'bin'>) => ({ ux: clampUnits(p.bin.unitsX), uy: clampUnits(p.bin.unitsY) });

/**
 * Add a region over `cell` and select it. Returns its id, or null when the cells are not free
 * (outside the grid, or overlapping another region) or the project is not a drawer.
 */
export function addRegion(kind: GridRegion['kind'], cell: Cell): string | null {
  const project = getProject();
  const { ux, uy } = gridOf(project);
  if (project.kind !== 'drawer' || !regionCellValid(cell, project.regions, ux, uy)) return null;
  const region: GridRegion = { id: crypto.randomUUID(), name: nextRegionName(project.regions, kind), kind, cell: { ...cell } };
  if (kind === 'bin') region.bin = defaultStandardBinParams();
  update((p) => void p.regions.push(region));
  useUi.getState().select({ kind: 'region', id: region.id });
  return region.id;
}

/** Move / resize a region to `cell`. Returns false (and changes nothing) when the cells are not free. */
export function setRegionCell(id: string, cell: Cell, opts?: UpdateOptions): boolean {
  const project = getProject();
  const region = project.regions.find((r) => r.id === id);
  if (!region) return false;
  const { ux, uy } = gridOf(project);
  if (!regionCellValid(cell, project.regions.filter((r) => r.id !== id), ux, uy)) return false;
  const c = region.cell;
  if (c.i0 === cell.i0 && c.j0 === cell.j0 && c.nx === cell.nx && c.ny === cell.ny) return true;
  update((p) => {
    const r = p.regions.find((x) => x.id === id);
    if (r) r.cell = { i0: cell.i0, j0: cell.j0, nx: cell.nx, ny: cell.ny };
  }, opts);
  return true;
}

/** Move a region by whole cells; it stops at the grid edge and does not move onto another region. */
export function moveRegion(id: string, di: number, dj: number, opts?: UpdateOptions): boolean {
  const project = getProject();
  const region = project.regions.find((r) => r.id === id);
  if (!region) return false;
  const { ux, uy } = gridOf(project);
  return setRegionCell(id, movedCell(region.cell, di, dj, ux, uy), opts);
}

export function renameRegion(id: string, name: string): void {
  const clean = name.replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!clean) return;
  update(
    (p) => {
      const r = p.regions.find((x) => x.id === id);
      if (r) r.name = clean;
    },
    { coalesceKey: `region:${id}:name` },
  );
}

/** Regular bin <-> empty area. A region that becomes a bin gets the default bin (or the one it had). */
export function setRegionKind(id: string, kind: GridRegion['kind']): void {
  update((p) => {
    const r = p.regions.find((x) => x.id === id);
    if (!r || r.kind === kind) return;
    r.kind = kind;
    if (kind === 'bin' && !r.bin) r.bin = defaultStandardBinParams();
  });
}

/** Change parameters of a regular bin (kept within the limits every stored bin obeys). */
export function patchRegionBin(id: string, patch: Partial<StandardBinParams>): void {
  update(
    (p) => {
      const r = p.regions.find((x) => x.id === id);
      if (!r || r.kind !== 'bin') return;
      const clean = normalizeBinParams({ ...(r.bin ?? defaultStandardBinParams()), ...patch });
      if (!r.bin) {
        r.bin = clean;
        return;
      }
      for (const key of Object.keys(clean) as (keyof StandardBinParams)[]) {
        if (r.bin[key] !== clean[key]) (r.bin as unknown as Record<string, unknown>)[key] = clean[key];
      }
    },
    { coalesceKey: `region:${id}:${Object.keys(patch).sort().join(',')}` },
  );
}

export function deleteRegion(id: string): void {
  if (!getProject().regions.some((r) => r.id === id)) return;
  update((p) => {
    p.regions = p.regions.filter((r) => r.id !== id);
  });
  const ui = useUi.getState();
  if (ui.selection?.kind === 'region' && ui.selection.id === id) ui.select(null);
}
