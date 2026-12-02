import { describe, expect, it } from 'vitest';
import { COIN_PRESETS, DEFAULT_COIN_DIAMETER_MM, DEFAULT_COIN_ID, findCoinPreset } from './coins';
import * as G from './constants';
import {
  DEFAULT_BIN_SPEC,
  DEFAULT_OUTLINE_PARAMS,
  DEFAULT_POCKET_DEPTH_MM,
  DEFAULT_SEG_PARAMS,
  defaultBinSpec,
  defaultHoleArrayFeature,
  defaultProjectDefaults,
  defaultRecessFeature,
  defaultSlotArrayFeature,
  defaultStandardBinParams,
  emptyProject,
} from './defaults';

describe('gridfinity constants', () => {
  it('are self-consistent', () => {
    expect(G.GRID_PITCH_MM).toBe(42);
    expect(G.HEIGHT_UNIT_MM).toBe(7);
    expect(G.BIN_UNIT_OUTER_MM).toBe(41.5);
    expect(G.binOuterSizeMm(1)).toBe(41.5);
    expect(G.binOuterSizeMm(5)).toBe(209.5);
    expect(G.BASE_PROFILE_HEIGHT_MM).toBeCloseTo(4.75, 12);
    expect(G.LIP_HEIGHT_MM).toBeCloseTo(4.4, 12);
    expect(G.LIP_DEPTH_MM).toBeCloseTo(2.6, 12);
    // 45 degree chamfers: size grows by twice the chamfer height, radius by the chamfer height
    expect(G.FOOT_BOTTOM_SIZE_MM + 2 * G.BASE_LOWER_CHAMFER_MM).toBeCloseTo(G.FOOT_MID_SIZE_MM, 12);
    expect(G.FOOT_MID_SIZE_MM + 2 * G.BASE_UPPER_CHAMFER_MM).toBeCloseTo(G.FOOT_TOP_SIZE_MM, 12);
    expect(G.FOOT_BOTTOM_RADIUS_MM + G.BASE_LOWER_CHAMFER_MM).toBeCloseTo(G.FOOT_MID_RADIUS_MM, 12);
    expect(G.FOOT_MID_RADIUS_MM + G.BASE_UPPER_CHAMFER_MM).toBeCloseTo(G.FOOT_TOP_RADIUS_MM, 12);
    expect(G.FOOT_TOP_SIZE_MM).toBe(G.BIN_UNIT_OUTER_MM);
    expect(G.FOOT_TOP_RADIUS_MM).toBe(G.BIN_CORNER_RADIUS_MM);
    expect(G.BASE_PROFILE_SECTIONS.map((s) => s.z)).toEqual([0, 0.8, 2.6, 4.75]);
    expect(G.BASE_LOWER_CHAMFER_MM + G.BASE_VERTICAL_MM + G.BASE_UPPER_CHAMFER_MM).toBeCloseTo(G.BASE_PROFILE_HEIGHT_MM, 12);
    expect(G.BASE_PROFILE_SECTIONS[3]).toEqual({ z: G.BASE_PROFILE_HEIGHT_MM, size: 41.5, radius: 3.75 });
    expect(G.GRID_PITCH_MM - 2 * G.BIN_CLEARANCE_MM).toBe(G.BIN_UNIT_OUTER_MM);
    expect(G.LIP_LOWER_CHAMFER_MM + G.LIP_VERTICAL_MM + G.LIP_UPPER_CHAMFER_MM).toBeCloseTo(G.LIP_HEIGHT_MM, 12);
    expect(G.LIP_LOWER_CHAMFER_MM + G.LIP_UPPER_CHAMFER_MM).toBeCloseTo(G.LIP_DEPTH_MM, 12);
    expect(G.LIP_PROFILE).toEqual([
      { z: 0, inset: 2.6 },
      { z: 0.7, inset: 1.9 },
      { z: 2.5, inset: 1.9 },
      { z: 4.4, inset: 0 },
    ]);
    // holes sit inside the flat bottom of the foot
    const flatHalf = G.FOOT_BOTTOM_SIZE_MM / 2;
    expect(G.HOLE_OFFSET_FROM_CELL_CENTRE_MM + G.MAGNET_HOLE_DIAMETER_MM / 2).toBeLessThan(flatHalf);
    expect(G.HOLE_OFFSETS_MM).toHaveLength(4);
    // a 5 x 5 piece fits the default bed
    expect(G.binOuterSizeMm(5)).toBeLessThan(G.DEFAULT_BED_SIZE_MM);
    expect(G.binOuterSizeMm(6)).toBeGreaterThan(G.DEFAULT_BED_SIZE_MM);
  });
});

describe('coin presets', () => {
  it('have unique ids and plausible diameters', () => {
    const ids = new Set(COIN_PRESETS.map((c) => c.id));
    expect(ids.size).toBe(COIN_PRESETS.length);
    for (const c of COIN_PRESETS) {
      expect(c.diameterMm).toBeGreaterThan(15);
      expect(c.diameterMm).toBeLessThan(35);
      expect(c.label.length).toBeGreaterThan(0);
    }
    expect(COIN_PRESETS.filter((c) => c.id.startsWith('rsd-'))).toHaveLength(5);
    expect(COIN_PRESETS.filter((c) => c.id.startsWith('eur-'))).toHaveLength(8);
    expect(COIN_PRESETS.filter((c) => c.id.startsWith('usd-'))).toHaveLength(4);
  });
  it('defaults to the 10 RSD coin', () => {
    expect(DEFAULT_COIN_ID).toBe('rsd-10');
    expect(findCoinPreset(DEFAULT_COIN_ID)?.diameterMm).toBe(DEFAULT_COIN_DIAMETER_MM);
    expect(DEFAULT_COIN_DIAMETER_MM).toBe(26);
    expect(findCoinPreset('nope')).toBeUndefined();
  });
});

describe('defaults', () => {
  it('match the spec', () => {
    expect(DEFAULT_SEG_PARAMS).toEqual({
      sensitivity: 0.5,
      shadowRejection: 0.5,
      cleanup: 0.5,
      minAreaFraction: 0.0005,
      refine: 'none',
    });
    expect(DEFAULT_OUTLINE_PARAMS).toEqual({
      clearanceMm: 0.6,
      smoothingMm: 1.0,
      gapFillMm: 3,
      cornerRadiusMm: 1,
      guaranteeFit: true,
      keepHoles: false,
      shape: 'outline',
    });
    expect(DEFAULT_POCKET_DEPTH_MM).toBe(10);
    expect(DEFAULT_BIN_SPEC).toEqual({
      unitsX: 3,
      unitsY: 2,
      heightUnits: 'auto',
      floorMm: 1.2,
      wallMm: 1.6,
      stackingLip: false,
      magnetHoles: false,
      screwHoles: false,
      bedSizeMm: { x: 220, y: 220 },
      maxPieceUnitsX: 5,
      maxPieceUnitsY: 5,
      coverage: 'full',
      seams: 'balanced',
    });
  });
  it('emptyProject returns fresh, mutable, independent objects', () => {
    const a = emptyProject();
    const b = emptyProject();
    expect(a).toEqual({
      version: 1,
      id: expect.any(String),
      name: 'Untitled',
      kind: 'single',
      defaults: { outline: DEFAULT_OUTLINE_PARAMS, pocketDepthMm: DEFAULT_POCKET_DEPTH_MM, autoFingerCutout: true },
      photos: [],
      tools: [],
      features: [],
      regions: [],
      bin: DEFAULT_BIN_SPEC,
    });
    expect(a.id).not.toBe(b.id);
    expect(a.defaults.outline).not.toBe(b.defaults.outline);
    expect(a).not.toBe(b);
    expect(a.bin).not.toBe(b.bin);
    a.bin.unitsX = 7;
    a.bin.bedSizeMm.x = 300;
    a.photos.push({} as never);
    expect(b.bin.unitsX).toBe(3);
    expect(b.photos).toHaveLength(0);
    expect(DEFAULT_BIN_SPEC.unitsX).toBe(3);
    expect(DEFAULT_BIN_SPEC.bedSizeMm.x).toBe(220);
    expect(defaultBinSpec().bedSizeMm).not.toBe(DEFAULT_BIN_SPEC.bedSizeMm);
  });
  it('feature, region and project-default factories match the spec', () => {
    const pd = defaultProjectDefaults();
    expect(pd).toEqual({ outline: DEFAULT_OUTLINE_PARAMS, pocketDepthMm: DEFAULT_POCKET_DEPTH_MM, autoFingerCutout: true });
    expect(pd.outline).not.toBe(DEFAULT_OUTLINE_PARAMS);
    expect(defaultStandardBinParams()).toEqual({ compartmentsX: 1, compartmentsY: 1, wallMm: 1.2, dividerMm: 1.2, floorTopMm: 7, labelTab: false, labelTabDepthMm: 12 });
    const place = { id: expect.any(String), x: 0, y: 0, rotationDeg: 0 };
    expect(defaultRecessFeature('label')).toEqual({ ...place, name: 'Label', kind: 'recess', use: 'label', widthMm: 40, heightMm: 12, cornerRadiusMm: 1.5, depthMm: 0.6 });
    expect(defaultRecessFeature('tray')).toEqual({ ...place, name: 'Tray', kind: 'recess', use: 'tray', widthMm: 60, heightMm: 40, cornerRadiusMm: 4, depthMm: 12 });
    expect(defaultHoleArrayFeature()).toEqual({
      ...place, name: 'Bit holes', kind: 'holes', shape: 'hex', sizesMm: [6.35, 6.35, 6.35, 6.35, 6.35, 6.35, 6.35, 6.35], rows: 1,
      clearanceMm: 0.3, gapMm: 2.5, rowGapMm: 3, stagger: false, depthMm: 9, rowDepthStepMm: 0, tiltDeg: 0,
    });
    expect(defaultSlotArrayFeature()).toEqual({
      ...place, name: 'Slots', kind: 'slots', count: 5, slotLengthMm: 25, slotWidthMm: 3, endRadiusMm: 0, gapMm: 2.5, depthMm: 10, rowDepthStepMm: 0, tiltDeg: 0,
    });
    expect(defaultSlotArrayFeature().id).not.toBe(defaultSlotArrayFeature().id);
  });
});
