/**
 * Regression tests for src/gridfinity + src/cad/mesh. The "Before the fix" notes record what
 * older versions did.
 */
import { describe, expect, it } from 'vitest';
import { defaultBinSpec } from '@/core/defaults';
import type { BinSpec, PlacedCutout, Profile2D } from '@/core/types';
import { baseTopMm, buildBinPlan } from '@/gridfinity';
import { measurePiece } from '@/cad/mesh';

const spec = (o: Partial<BinSpec> = {}): BinSpec => ({ ...defaultBinSpec(), heightUnits: 3, ...o });
const pocket = (profile: Profile2D, depthMm: number): PlacedCutout => ({ toolId: 't', kind: 'pocket', profile, depthMm });
const rect = (cx: number, cy: number, w: number, h: number, r = 0): Profile2D => ({ kind: 'roundedRect', cx, cy, w, h, r, rotationDeg: 0 });

describe('review: gridfinity plan', () => {
  it('floorMm = NaN (e.g. a cleared number input) must not disable depth clamping', () => {
    const b = spec({ unitsX: 1, unitsY: 1, floorMm: NaN });
    const plan = buildBinPlan(b, [pocket({ kind: 'circle', cx: 21, cy: 21, r: 5 }, 100)]);
    const last = plan.pieces[0]!.ops.at(-1)!;
    // Before the fix: z0 = -79, the pocket cuts straight through the bottom of the bin, no warning.
    expect(last.z0).toBeGreaterThanOrEqual(baseTopMm(b));
  });

  it("floorMm = NaN with heightUnits 'auto' must still resolve a finite height", () => {
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1, heightUnits: 'auto', floorMm: NaN }), [
      pocket({ kind: 'circle', cx: 21, cy: 21, r: 5 }, 10),
    ]);
    // Before the fix: heightUnits = NaN, heightMm = NaN, piece sizeMm.z = NaN.
    expect(Number.isFinite(plan.heightMm)).toBe(true);
  });

  it('NaN unitsX / maxPieceUnitsX must not silently produce a plan with zero pieces', () => {
    for (const o of [{ unitsX: NaN }, { maxPieceUnitsX: NaN }] as Partial<BinSpec>[]) {
      const plan = buildBinPlan(spec(o), []);
      // Before the fix: pieces = [] and warnings = [] (Math.max(1, NaN) is NaN).
      expect(plan.pieces.length > 0 || plan.warnings.length > 0).toBe(true);
    }
  });

  it('pieces must fit bedSizeMm (or the plan must warn)', () => {
    const plan = buildBinPlan(spec({ unitsX: 5, unitsY: 5, bedSizeMm: { x: 150, y: 150 } }), []);
    const fits = plan.pieces.every((p) => p.sizeMm.x <= 150 && p.sizeMm.y <= 150);
    // Before the fix: one 209.5 x 209.5 piece on a 150 mm bed, no warning (bedSizeMm is never read).
    expect(fits || plan.warnings.length > 0).toBe(true);
  });
});

describe('review: mesh', () => {
  it('floorMm = 0: a full-depth pocket across a cell seam must not open a slot through the bin', async () => {
    const plan = buildBinPlan(spec({ unitsX: 2, unitsY: 1, floorMm: 0 }), [pocket(rect(42, 21, 30, 20), 100)]);
    // Before the fix: genus 1 - the pocket floor (z = 4.75) coincides with the underside of the body
    // between the feet, leaving a 0.5 mm wide slit open to the bottom.
    expect((await measurePiece(plan.pieces[0]!)).genus).toBe(0);
  });

  it('floorMm = 0 with screw holes: a full-depth pocket must not break into the screw holes', async () => {
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1, screwHoles: true, floorMm: 0 }), [pocket(rect(21, 21, 36, 36, 1), 100)]);
    // Before the fix: genus 4 - pocket floor at z = 6 = screw hole top, four through-holes.
    expect((await measurePiece(plan.pieces[0]!)).genus).toBe(0);
  });

  it('one zero-area polygon cutout must not make the whole piece fail', async () => {
    const degenerate: Profile2D = {
      kind: 'polygon',
      smooth: false,
      poly: { outer: [{ x: 5, y: 5 }, { x: 10, y: 10 }, { x: 20, y: 20 }], holes: [] },
    };
    const plan = buildBinPlan(spec({ unitsX: 1, unitsY: 1 }), [pocket(degenerate, 5), pocket(rect(21, 21, 10, 10), 5)]);
    // Before the fix: throws "manifold error: InvalidConstruction" (empty CrossSection.extrude() poisons the
    // n-ary union and the final subtract), so the preview / export of the whole bin fails.
    await expect(measurePiece(plan.pieces[0]!)).resolves.toBeDefined();
  });
});
