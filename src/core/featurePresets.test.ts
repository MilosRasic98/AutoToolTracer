import { describe, expect, it } from 'vitest';
import { checkLayout, featureCutouts, featureFootprint } from '@/layout';
import { bbox } from './geometry2d';
import { defaultBinSpec } from './defaults';
import { FEATURE_PRESETS, featurePresetById } from './featurePresets';
import type { Feature } from './types';

const positive = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v > 0;

function dims(f: Feature): number[] {
  switch (f.kind) {
    case 'recess':
      return [f.widthMm, f.heightMm, f.depthMm];
    case 'holes':
      return [...f.sizesMm, f.rows, f.depthMm, f.sizesMm.length];
    case 'slots':
      return [f.count, f.slotLengthMm, f.slotWidthMm, f.depthMm];
  }
}

describe('FEATURE_PRESETS', () => {
  it('has unique ids and the required fields', () => {
    const ids = FEATURE_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThan(30);
    for (const p of FEATURE_PRESETS) {
      expect(p.group.length).toBeGreaterThan(0);
      expect(p.label.length).toBeGreaterThan(0);
      expect(p.description.length).toBeGreaterThan(0);
      expect(p.description).not.toContain('\n');
      if (p.approximate) expect(p.description).toMatch(/check with calipers/i);
      expect(featurePresetById(p.id)).toBe(p);
    }
  });

  for (const p of FEATURE_PRESETS) {
    it(`${p.id}: builds a fresh, valid feature that cuts and fits a bin`, () => {
      const a = p.make();
      const b = p.make();
      expect(a).not.toBe(b);
      expect(a.id).not.toBe(b.id);
      expect((a as Feature & { presetId?: string }).presetId).toBe(p.id);
      expect(dims(a).every(positive)).toBe(true);
      if (a.kind !== 'recess') {
        expect(a.gapMm).toBeGreaterThan(0);
        expect(a.tiltDeg).toBeGreaterThanOrEqual(0);
        expect(a.tiltDeg).toBeLessThanOrEqual(30);
      }
      if (a.kind === 'holes') {
        expect(a.clearanceMm).toBeGreaterThan(0);
        expect(a.rowGapMm).toBeGreaterThan(0);
      }
      const cuts = featureCutouts(a, []);
      expect(cuts.length).toBeGreaterThan(0);
      // drops into a big enough bin without any issue (centred, auto height)
      const fp = featureFootprint(a, []);
      const box = bbox(fp.flatMap((q) => q.outer));
      const unitsX = Math.ceil((box.w + 8) / 42);
      const unitsY = Math.ceil((box.h + 8) / 42);
      expect(unitsX).toBeLessThanOrEqual(5);
      const bin = { ...defaultBinSpec(), unitsX, unitsY };
      const placed = { ...a, x: (unitsX * 42) / 2 - (box.minX + box.maxX) / 2, y: (unitsY * 42) / 2 - (box.minY + box.maxY) / 2 };
      expect(checkLayout([], bin, { features: [placed] })).toEqual([]);
    });
  }
});
