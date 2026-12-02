/**
 * Default parameter values and the empty project. Always clone (these objects are frozen):
 * `{ ...DEFAULT_OUTLINE_PARAMS }`, or use the `default*()` factories / `emptyProject()`.
 */
import { DEFAULT_BED_SIZE_MM } from './constants';
import type {
  BinSpec,
  HoleArrayFeature,
  OutlineParams,
  Project,
  ProjectDefaults,
  RecessFeature,
  SegmentationParams,
  SlotArrayFeature,
  StandardBinParams,
} from './types';

export const DEFAULT_SEG_PARAMS: Readonly<SegmentationParams> = Object.freeze({
  sensitivity: 0.5,
  shadowRejection: 0.5,
  cleanup: 0.5,
  minAreaFraction: 0.0005,
  refine: 'none',
});

export const DEFAULT_OUTLINE_PARAMS: Readonly<OutlineParams> = Object.freeze({
  clearanceMm: 0.6,
  smoothingMm: 1.0,
  gapFillMm: 3,
  cornerRadiusMm: 1,
  guaranteeFit: true,
  keepHoles: false,
  shape: 'outline',
});

/** Default pocket depth for a new tool, mm. */
export const DEFAULT_POCKET_DEPTH_MM = 10;

export const DEFAULT_BIN_SPEC: Readonly<BinSpec> = Object.freeze({
  unitsX: 3,
  unitsY: 2,
  heightUnits: 'auto',
  floorMm: 1.2,
  wallMm: 1.6,
  stackingLip: false,
  magnetHoles: false,
  screwHoles: false,
  bedSizeMm: Object.freeze({ x: DEFAULT_BED_SIZE_MM, y: DEFAULT_BED_SIZE_MM }),
  maxPieceUnitsX: 5,
  maxPieceUnitsY: 5,
  coverage: 'full',
  seams: 'balanced',
});

/** Fresh mutable copy of the default segmentation parameters. */
export function defaultSegParams(): SegmentationParams {
  return { ...DEFAULT_SEG_PARAMS };
}

/** Fresh mutable copy of the default outline parameters. */
export function defaultOutlineParams(): OutlineParams {
  return { ...DEFAULT_OUTLINE_PARAMS };
}

/** Fresh mutable copy of the default bin specification. */
export function defaultBinSpec(): BinSpec {
  return { ...DEFAULT_BIN_SPEC, bedSizeMm: { ...DEFAULT_BIN_SPEC.bedSizeMm } };
}

/** Fresh project-wide defaults: default outline params and pocket depth, auto finger cutout on. */
export function defaultProjectDefaults(): ProjectDefaults {
  return { outline: defaultOutlineParams(), pocketDepthMm: DEFAULT_POCKET_DEPTH_MM, autoFingerCutout: true };
}

/** Fresh parameters for a regular open bin: one compartment, no label tab. */
export function defaultStandardBinParams(): StandardBinParams {
  return { compartmentsX: 1, compartmentsY: 1, wallMm: 1.2, dividerMm: 1.2, floorTopMm: 7, labelTab: false, labelTabDepthMm: 12 };
}

/** A new label spot (40 x 12 x 0.6 mm) or loose-parts tray (60 x 40 x 12 mm), at the bin origin. */
export function defaultRecessFeature(use: 'label' | 'tray'): RecessFeature {
  const base = { id: crypto.randomUUID(), x: 0, y: 0, rotationDeg: 0, kind: 'recess' as const, use };
  return use === 'label'
    ? { ...base, name: 'Label', widthMm: 40, heightMm: 12, cornerRadiusMm: 1.5, depthMm: 0.6 }
    : { ...base, name: 'Tray', widthMm: 60, heightMm: 40, cornerRadiusMm: 4, depthMm: 12 };
}

/** A new row of eight hex holes for 1/4" bits, at the bin origin. */
export function defaultHoleArrayFeature(): HoleArrayFeature {
  return {
    id: crypto.randomUUID(),
    name: 'Bit holes',
    x: 0,
    y: 0,
    rotationDeg: 0,
    kind: 'holes',
    shape: 'hex',
    sizesMm: Array.from({ length: 8 }, () => 6.35),
    rows: 1,
    clearanceMm: 0.3,
    gapMm: 2.5,
    rowGapMm: 3,
    stagger: false,
    depthMm: 9,
    rowDepthStepMm: 0,
    tiltDeg: 0,
  };
}

/** A new set of five 25 x 3 mm slots, at the bin origin. */
export function defaultSlotArrayFeature(): SlotArrayFeature {
  return {
    id: crypto.randomUUID(),
    name: 'Slots',
    x: 0,
    y: 0,
    rotationDeg: 0,
    kind: 'slots',
    count: 5,
    slotLengthMm: 25,
    slotWidthMm: 3,
    endRadiusMm: 0,
    gapMm: 2.5,
    depthMm: 10,
    rowDepthStepMm: 0,
    tiltDeg: 0,
  };
}

/** A new, empty single-holder project (no photos, no tools, default 3 x 2 bin). */
export function emptyProject(): Project {
  return {
    version: 1,
    id: crypto.randomUUID(),
    name: 'Untitled',
    kind: 'single',
    defaults: defaultProjectDefaults(),
    photos: [],
    tools: [],
    features: [],
    regions: [],
    bin: defaultBinSpec(),
  };
}
