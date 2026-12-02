/**
 * Assembling export files from meshes (pure: no DOM, no workers).
 */
import { zipSync } from 'fflate';
import { BIN_CLEARANCE_MM } from '@/core/constants';
import type { BinPiece, MeshData } from '@/core/types';
import { build3mf } from '@/cad/export3mf';
import { buildBinaryStl } from '@/cad/exportStl';

export interface ExportFile {
  name: string;
  bytes: Uint8Array;
  mime: string;
}

/** Gap between pieces laid out on the plate, mm. */
export const PLATE_GAP_MM = 10;

/** A file-system-safe base name ("My bin: v2" -> "My-bin-v2"); never empty. */
export function sanitizeBaseName(raw: string): string {
  const s = raw
    .normalize('NFKD')
    .replace(/[^\w\s.-]+/g, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 80);
  return s || 'gridfinity-tool-holder';
}

/** What a printable piece is, in the user's words: part of the tool holder, or a regular bin. */
export function pieceKindLabel(piece: Pick<BinPiece, 'kind'>): string {
  return piece.kind === 'bin' ? 'Regular bin' : 'Tool holder';
}

/**
 * A piece's name for people: "holder 2 of 4", "bin Screws" (the planner's names are made for
 * files: "holder-2of4", "bin-screws").
 */
export function pieceDisplayName(piece: Pick<BinPiece, 'name' | 'kind' | 'regionId'>, regions: readonly { id: string; name: string }[] = []): string {
  const part = /-(\d+)of(\d+)$/.exec(piece.name);
  const suffix = part && part[2] !== '1' ? ` ${part[1]} of ${part[2]}` : '';
  if (piece.kind === 'bin') {
    const region = regions.find((r) => r.id === piece.regionId);
    return `${region ? region.name : piece.name.replace(/^bin-/, '').replace(/-\d+of\d+$/, '')}${suffix}`;
  }
  if (piece.kind === 'holder') return `Holder${suffix}`;
  return `Piece${suffix || ''}`.trim();
}

/** Does a piece fit the print bed (either way round)? */
export function pieceFitsBed(piece: Pick<BinPiece, 'sizeMm'>, bed: { x: number; y: number }): boolean {
  const { x, y } = piece.sizeMm;
  const eps = 1e-6;
  return (x <= bed.x + eps && y <= bed.y + eps) || (y <= bed.x + eps && x <= bed.y + eps);
}

/**
 * Offsets (to add to piece-local mesh coordinates) that lay the pieces side by side along x with
 * PLATE_GAP_MM between their bodies, all starting at x = 0, y = 0. A piece's mesh spans
 * [0.25, 0.25 + sizeMm] in its own frame (the grid footprint is 0.25 mm larger per side).
 */
export function plateOffsets(
  pieces: readonly Pick<BinPiece, 'sizeMm'>[],
  gapMm: number = PLATE_GAP_MM,
): { x: number; y: number; z: number }[] {
  const out: { x: number; y: number; z: number }[] = [];
  let cursor = 0;
  for (const piece of pieces) {
    out.push({ x: cursor - BIN_CLEARANCE_MM, y: -BIN_CLEARANCE_MM, z: 0 });
    cursor += piece.sizeMm.x + gapMm;
  }
  return out;
}

export interface MeshExportRequest {
  baseName: string;
  pieces: readonly BinPiece[];
  /** one mesh per piece, same order */
  meshes: readonly MeshData[];
  threeMf: boolean;
  stl: boolean;
}

/**
 * 3MF: one file, every piece a separate named object, spread out on the plate.
 * STL: one file per piece; zipped when there is more than one piece.
 */
export function assembleMeshExports(req: MeshExportRequest): ExportFile[] {
  if (req.pieces.length !== req.meshes.length) {
    throw new Error(`Expected ${req.pieces.length} meshes, got ${req.meshes.length}.`);
  }
  const base = sanitizeBaseName(req.baseName);
  const files: ExportFile[] = [];
  if (req.threeMf) {
    const offsets = plateOffsets(req.pieces);
    const items = req.pieces.map((piece, i) => ({ name: piece.name, mesh: req.meshes[i]!, offsetMm: offsets[i]! }));
    files.push({ name: `${base}.3mf`, bytes: build3mf(items), mime: 'model/3mf' });
  }
  if (req.stl) {
    if (req.pieces.length === 1) {
      files.push({ name: `${base}.stl`, bytes: buildBinaryStl(req.meshes[0]!), mime: 'model/stl' });
    } else {
      const entries: Record<string, Uint8Array> = {};
      req.pieces.forEach((piece, i) => {
        // two pieces must never share a file name (a regular bin is named after its region)
        const stem = `${base}-${sanitizeBaseName(piece.name)}`;
        let name = `${stem}.stl`;
        for (let n = 2; name in entries; n++) name = `${stem}-${n}.stl`;
        entries[name] = buildBinaryStl(req.meshes[i]!);
      });
      files.push({ name: `${base}-stl.zip`, bytes: zipSync(entries, { level: 6 }), mime: 'application/zip' });
    }
  }
  return files;
}

export function stepExportFile(baseName: string, bytes: Uint8Array): ExportFile {
  return { name: `${sanitizeBaseName(baseName)}.step`, bytes, mime: 'model/step' };
}
