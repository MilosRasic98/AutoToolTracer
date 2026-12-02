/**
 * Regression tests for the export piece selection (file base names of exported pieces).
 */
import { describe, expect, it } from 'vitest';
import { defaultBinSpec, defaultStandardBinParams } from '@/core/defaults';
import type { BinSpec, GridRegion } from '@/core/types';
import { buildBinPlan } from '@/gridfinity';
import { sanitizeBaseName } from '@/state/exportFiles';
import { exportBaseName } from '@/state/exportSelection';

const drawer = (over: Partial<BinSpec> = {}): BinSpec => ({ ...defaultBinSpec(), unitsX: 6, unitsY: 4, heightUnits: 4, ...over });

const binRegion = (id: string, name: string, i0: number, j0: number, nx: number, ny: number): GridRegion => ({
  id,
  name,
  kind: 'bin',
  cell: { i0, j0, nx, ny },
  bin: defaultStandardBinParams(),
});

describe('export base name for one piece of several (review)', () => {
  it('two pieces of a split regular bin with a long region name get different file names', () => {
    // a 2 x 1 region with a 1-unit piece cap is split into "bin-<slug>-1of2" and "bin-<slug>-2of2"
    const longName = 'Screwdriver bits and sockets drawer A'; // slug is 37 characters
    const plan = buildBinPlan(drawer({ maxPieceUnitsX: 1, maxPieceUnitsY: 1 }), [], [binRegion('r1', longName, 0, 0, 2, 1)]);
    const bins = plan.pieces.filter((p) => p.kind === 'bin');
    expect(bins).toHaveLength(2);
    expect(bins[0]!.name).not.toBe(bins[1]!.name); // the planner keeps them distinct

    const a = sanitizeBaseName(exportBaseName('drawer', plan.pieces, [bins[0]!]));
    const b = sanitizeBaseName(exportBaseName('drawer', plan.pieces, [bins[1]!]));
    // exporting bin 1 alone and bin 2 alone must not produce the same .3mf / .stl / .step name
    expect(a).not.toBe(b);
  });

  it('two regions with the same long name ("bin-<slug>" and "bin-<slug>-2") get different file names', () => {
    const longName = 'Screwdriver bits and sockets drawer A';
    const plan = buildBinPlan(drawer(), [], [binRegion('r1', longName, 0, 0, 1, 1), binRegion('r2', longName, 2, 0, 1, 1)]);
    const bins = plan.pieces.filter((p) => p.kind === 'bin');
    expect(bins.map((p) => p.name)).toHaveLength(2);
    expect(bins[0]!.name).not.toBe(bins[1]!.name);

    const a = sanitizeBaseName(exportBaseName('drawer', plan.pieces, [bins[0]!]));
    const b = sanitizeBaseName(exportBaseName('drawer', plan.pieces, [bins[1]!]));
    expect(a).not.toBe(b);
  });

  it('the appended piece name keeps its "NofM" part (the spec: base name plus the piece file name)', () => {
    const longName = 'Screwdriver bits and sockets drawer A';
    const plan = buildBinPlan(drawer({ maxPieceUnitsX: 1, maxPieceUnitsY: 1 }), [], [binRegion('r1', longName, 0, 0, 2, 1)]);
    const second = plan.pieces.filter((p) => p.kind === 'bin')[1]!;
    expect(second.name.endsWith('-2of2')).toBe(true);
    expect(sanitizeBaseName(exportBaseName('drawer', plan.pieces, [second])).endsWith('-2of2')).toBe(true);
  });
});
