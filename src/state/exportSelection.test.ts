/**
 * Export selection: which pieces are ticked, and the base name that follows. Pure / node-only.
 */
import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { BinPiece, MeshData } from '@/core/types';
import { assembleMeshExports, sanitizeBaseName, stepExportFile } from './exportFiles';
import { exportBaseName, selectedPieces, selectionState, withAllTicked, withPieceTicked } from './exportSelection';

function piece(name: string, i0: number): BinPiece {
  return {
    id: `piece-${i0}-0`,
    name,
    cell: { i0, j0: 0, nx: 1, ny: 1 },
    originMm: { x: i0 * 42, y: 0 },
    sizeMm: { x: 41.5, y: 41.5, z: 21 },
    ops: [],
  };
}

function fakeMesh(p: BinPiece): MeshData {
  return { positions: new Float32Array([0, 0, 0, p.sizeMm.x, 0, 0, 0, p.sizeMm.y, 0]), indices: new Uint32Array([0, 1, 2]) };
}

const pieces = [piece('holder-1of4', 0), piece('holder-2of4', 1), piece('holder-3of4', 2), piece('holder-4of4', 3)];
const ids = (ps: readonly BinPiece[]) => ps.map((p) => p.id);

describe('export selection', () => {
  it('selects every piece by default', () => {
    const none = new Set<string>();
    expect(ids(selectedPieces(pieces, none))).toEqual(ids(pieces));
    expect(selectionState(pieces, none)).toBe('all');
  });

  it('keeps plan order whatever order the boxes were unticked in', () => {
    let u = withPieceTicked(new Set(), pieces[2]!.id, false);
    u = withPieceTicked(u, pieces[0]!.id, false);
    expect(ids(selectedPieces(pieces, u))).toEqual([pieces[1]!.id, pieces[3]!.id]);
    expect(selectionState(pieces, u)).toBe('some');
    u = withPieceTicked(u, pieces[0]!.id, true);
    expect(ids(selectedPieces(pieces, u))).toEqual([pieces[0]!.id, pieces[1]!.id, pieces[3]!.id]);
  });

  it('ignores ids that are not in the plan (and new pieces start ticked)', () => {
    const u = new Set(['gone-1', 'gone-2', pieces[1]!.id]);
    expect(ids(selectedPieces(pieces, u))).toEqual([pieces[0]!.id, pieces[2]!.id, pieces[3]!.id]);
    expect(selectionState(pieces, new Set(['gone-1']))).toBe('all');
  });

  it('none selected; tick / untick all', () => {
    const off = withAllTicked(pieces, false);
    expect(selectedPieces(pieces, off)).toEqual([]);
    expect(selectionState(pieces, off)).toBe('none');
    expect(selectionState(pieces, withAllTicked(pieces, true))).toBe('all');
    expect(exportBaseName('drawer', pieces, [])).toBe('drawer');
  });
});

describe('export base name', () => {
  const raw = 'Tool cart drawer 1';

  it('all ticked: the name as typed', () => {
    expect(exportBaseName(raw, pieces, pieces)).toBe(raw);
  });

  it('one of several: the piece name is appended', () => {
    const base = exportBaseName(raw, pieces, [pieces[1]!]);
    expect(base).toBe('Tool-cart-drawer-1-holder-2of4');
    expect(stepExportFile(base, new Uint8Array(1)).name).toBe('Tool-cart-drawer-1-holder-2of4.step');
  });

  it('some ticked: "-N-pieces"', () => {
    expect(exportBaseName(raw, pieces, pieces.slice(0, 3))).toBe('Tool-cart-drawer-1-3-pieces');
  });

  it('a long name is shortened in the user part, never the suffix, and is stable when sanitized again', () => {
    const long = 'a'.repeat(70) + ' b-' + 'c'.repeat(30);
    for (const sel of [[pieces[1]!], pieces.slice(0, 2)]) {
      const base = exportBaseName(long, pieces, sel);
      expect(base.length).toBeLessThanOrEqual(80);
      expect(base.endsWith(sel.length === 1 ? '-holder-2of4' : '-2-pieces')).toBe(true);
      expect(sanitizeBaseName(base)).toBe(base);
    }
    // a cut that lands on a separator does not leave "--"
    const cutOnDash = exportBaseName('x'.repeat(70) + '-yyyyyyyyyyyy', pieces, pieces.slice(0, 2));
    expect(cutOnDash).not.toContain('--');
    expect(cutOnDash.endsWith('-2-pieces')).toBe(true);
    // a name that sanitizes to nothing still gets a base
    expect(exportBaseName('***', pieces, pieces.slice(0, 2))).toBe('gridfinity-tool-holder-2-pieces');
  });

  it('a long piece name (49 characters) is appended whole, so pieces stay apart', () => {
    const slug = 's'.repeat(40);
    const a = piece(`bin-${slug}-1of2`, 4);
    const b = piece(`bin-${slug}-2of2`, 5);
    expect(a.name).toHaveLength(49);
    const all = [...pieces, a, b];
    for (const user of ['drawer', 'u'.repeat(100)]) {
      const na = exportBaseName(user, all, [a]);
      const nb = exportBaseName(user, all, [b]);
      expect(na.endsWith(`-${a.name}`)).toBe(true);
      expect(nb.endsWith(`-${b.name}`)).toBe(true);
      expect(na).not.toBe(nb);
      expect(na.length).toBeLessThanOrEqual(80);
      expect(sanitizeBaseName(na)).toBe(na);
    }
  });

  it('an absurdly long piece name keeps its tail and leaves the user part room', () => {
    const p = piece(`bin-${'z'.repeat(150)}-2of2`, 4);
    const base = exportBaseName('my drawer', [...pieces, p], [p]);
    expect(base.length).toBeLessThanOrEqual(80);
    expect(base.startsWith('my-drawer-')).toBe(true);
    expect(base.endsWith('-2of2')).toBe(true);
    expect(sanitizeBaseName(base)).toBe(base);
  });

  it('end to end: a subset through assembleMeshExports', () => {
    const two = selectedPieces(pieces, new Set([pieces[0]!.id, pieces[2]!.id]));
    const files = assembleMeshExports({ baseName: exportBaseName(raw, pieces, two), pieces: two, meshes: two.map(fakeMesh), threeMf: true, stl: true });
    expect(files.map((f) => f.name)).toEqual(['Tool-cart-drawer-1-2-pieces.3mf', 'Tool-cart-drawer-1-2-pieces-stl.zip']);
    expect(Object.keys(unzipSync(files[1]!.bytes)).sort()).toEqual(['Tool-cart-drawer-1-2-pieces-holder-2of4.stl', 'Tool-cart-drawer-1-2-pieces-holder-4of4.stl']);

    const one = [pieces[1]!];
    const single = assembleMeshExports({ baseName: exportBaseName(raw, pieces, one), pieces: one, meshes: one.map(fakeMesh), threeMf: true, stl: true });
    expect(single.map((f) => f.name)).toEqual(['Tool-cart-drawer-1-holder-2of4.3mf', 'Tool-cart-drawer-1-holder-2of4.stl']);
  });
});
