/**
 * Gridfinity dimensions (mm), as named constants. Cross-checked against
 * gridfinity-rebuilt-openscad `src/core/standard.scad` (BASE_PROFILE, STACKING_LIP_LINE,
 * BASE_TOP_DIMENSIONS, MAGNET_HOLE_*, SCREW_HOLE_RADIUS, HOLE_DISTANCE_FROM_BOTTOM_EDGE).
 *
 * Derived values are written as literals (not sums) to avoid floating-point noise such as
 * 0.7 + 1.9 = 2.5999999999999996; core.test.ts checks that they are consistent.
 *
 * Frame reminder (see ./types.ts): bin frame origin = lower-left corner of the full grid
 * footprint (`unitsX*42 x unitsY*42`), z = 0 at the very bottom of the feet, z up.
 *
 *   z
 *   ^            bin body: 41.5 x 41.5 per cell (r 3.75), merged across cells
 *   |  _________________________________   z = heightUnits * 7   (top face, pockets cut down from here)
 *   | |                                 |
 *   | |_________________________________|  z = 4.75  top of the foot profile (BASE_PROFILE_HEIGHT_MM)
 *   |  \                               /   2.15  45 deg chamfer   37.2 (r 1.6) -> 41.5 (r 3.75)
 *   |   |                             |    1.8   vertical         37.2 (r 1.6)
 *   |    \___________________________/     0.8   45 deg chamfer   35.6 (r 0.8) -> 37.2 (r 1.6)
 *   +-------------------------------------> x                      z = 0
 */

// ---- grid ----

/** Grid pitch: one grid unit is 42 x 42 mm. */
export const GRID_PITCH_MM = 42;
/** Height unit: a bin of N height units is N * 7 mm tall (from z = 0, excluding the stacking lip). */
export const HEIGHT_UNIT_MM = 7;
/** Clearance between the bin body and the grid cell boundary, PER SIDE (41.5 mm body in a 42 mm cell). */
export const BIN_CLEARANCE_MM = 0.25;
/** Outer size of a 1x1 bin body: 42 - 2 * 0.25 = 41.5 mm. An n-unit side is n * 42 - 0.5 mm. */
export const BIN_UNIT_OUTER_MM = 41.5;
/** Outer corner radius of the bin body (plan view). */
export const BIN_CORNER_RADIUS_MM = 3.75;

/** Outer size (mm) of a bin body spanning `units` grid units along one axis. */
export function binOuterSizeMm(units: number): number {
  return units * GRID_PITCH_MM - 2 * BIN_CLEARANCE_MM;
}

// ---- base (foot) profile, bottom -> top; one foot per grid cell, centred on the cell ----

/** Lower 45 degree chamfer height (and horizontal run). */
export const BASE_LOWER_CHAMFER_MM = 0.8;
/** Vertical section height. */
export const BASE_VERTICAL_MM = 1.8;
/** Upper 45 degree chamfer height (and horizontal run). */
export const BASE_UPPER_CHAMFER_MM = 2.15;
/** Total foot profile height: 0.8 + 1.8 + 2.15 = 4.75 mm. Above this the bin is one solid body. */
export const BASE_PROFILE_HEIGHT_MM = 4.75;

/** Foot cross-section at the very bottom (z = 0): 35.6 mm square, corner radius 0.8. */
export const FOOT_BOTTOM_SIZE_MM = 35.6;
export const FOOT_BOTTOM_RADIUS_MM = 0.8;
/** Foot cross-section along the vertical part (z = 0.8 .. 2.6): 37.2 mm square, corner radius 1.6. */
export const FOOT_MID_SIZE_MM = 37.2;
export const FOOT_MID_RADIUS_MM = 1.6;
/** Foot cross-section at the top of the profile (z = 4.75): 41.5 mm square, corner radius 3.75. */
export const FOOT_TOP_SIZE_MM = 41.5;
export const FOOT_TOP_RADIUS_MM = 3.75;

/**
 * The foot as a stack of rounded-square sections (size = side length, centred on the cell centre).
 * Consecutive sections are joined by ruled lofts (`PlanOp` type 'loft') or, where size and radius
 * are equal, by a prism:  [0] -> [1] chamfer, [1] -> [2] vertical, [2] -> [3] chamfer.
 */
export const BASE_PROFILE_SECTIONS: readonly { z: number; size: number; radius: number }[] = [
  { z: 0, size: FOOT_BOTTOM_SIZE_MM, radius: FOOT_BOTTOM_RADIUS_MM },
  { z: 0.8, size: FOOT_MID_SIZE_MM, radius: FOOT_MID_RADIUS_MM },
  { z: 2.6, size: FOOT_MID_SIZE_MM, radius: FOOT_MID_RADIUS_MM },
  { z: 4.75, size: FOOT_TOP_SIZE_MM, radius: FOOT_TOP_RADIUS_MM },
];

// ---- stacking lip (optional rim on top of the bin body, added ABOVE heightUnits * 7) ----

/** Lower 45 degree chamfer of the lip's inner face. */
export const LIP_LOWER_CHAMFER_MM = 0.7;
/** Vertical section of the lip's inner face. */
export const LIP_VERTICAL_MM = 1.8;
/** Upper 45 degree chamfer of the lip's inner face. */
export const LIP_UPPER_CHAMFER_MM = 1.9;
/** Total lip height: 0.7 + 1.8 + 1.9 = 4.4 mm. */
export const LIP_HEIGHT_MM = 4.4;
/** Horizontal depth of the lip at its base: 0.7 + 1.9 = 2.6 mm inwards from the outer wall. */
export const LIP_DEPTH_MM = 2.6;

/**
 * Inner face of the stacking lip, bottom -> top. `z` is the height above the top face of the bin
 * body, `inset` is the horizontal distance of the inner face from the bin's OUTER wall
 * (so the lip material at height z spans from the outer wall to `inset` inwards).
 * Mirrors the foot profile so another bin's feet nest inside. The lip tapers to a knife edge at
 * the top (gridfinity-rebuilt rounds it with a 0.6 mm fillet).
 */
export const LIP_PROFILE: readonly { z: number; inset: number }[] = [
  { z: 0, inset: 2.6 },
  { z: 0.7, inset: 1.9 },
  { z: 2.5, inset: 1.9 },
  { z: 4.4, inset: 0 },
];

// ---- magnet / screw holes (in the underside of each foot, cut upwards from z = 0) ----

/** Magnet hole diameter (for 6 x 2 mm magnets). */
export const MAGNET_HOLE_DIAMETER_MM = 6.5;
/** Magnet hole depth, from z = 0 upwards. */
export const MAGNET_HOLE_DEPTH_MM = 2.4;
/** Screw hole diameter (M3). Concentric with the magnet hole. */
export const SCREW_HOLE_DIAMETER_MM = 3;
/**
 * Screw hole depth, from z = 0 upwards. NOTE: 6 mm is deeper than the 4.75 mm foot profile, so a
 * pocket floor directly above a screw hole must stay above z = 6 mm (+ floor thickness).
 */
export const SCREW_HOLE_DEPTH_MM = 6;
/**
 * Hole centres are at (+-13, +-13) mm from each grid cell centre (26 mm spacing, 4 holes per cell;
 * equals 4.8 mm in from the edge of the 35.6 mm foot bottom).
 */
export const HOLE_OFFSET_FROM_CELL_CENTRE_MM = 13;

/** The four hole centres of one cell, relative to the cell centre. */
export const HOLE_OFFSETS_MM: readonly { x: number; y: number }[] = [
  { x: -HOLE_OFFSET_FROM_CELL_CENTRE_MM, y: -HOLE_OFFSET_FROM_CELL_CENTRE_MM },
  { x: HOLE_OFFSET_FROM_CELL_CENTRE_MM, y: -HOLE_OFFSET_FROM_CELL_CENTRE_MM },
  { x: HOLE_OFFSET_FROM_CELL_CENTRE_MM, y: HOLE_OFFSET_FROM_CELL_CENTRE_MM },
  { x: -HOLE_OFFSET_FROM_CELL_CENTRE_MM, y: HOLE_OFFSET_FROM_CELL_CENTRE_MM },
];

// ---- printing ----

/** Default print bed (mm). Bins larger than 5 x 5 units (210 mm) are split along grid lines. */
export const DEFAULT_BED_SIZE_MM = 220;
