/**
 * Shared data contracts for Gridfinity Tool Tool.
 *
 * Every module (vision, outline, layout, gridfinity, cad, state, ui) codes against these types.
 * Do not change a field without updating every module.
 *
 * ============================== COORDINATE CONVENTIONS ==============================
 * A mistake here mirrors every pocket, so read this once and stick to it.
 *
 * 1. PHOTO PIXEL FRAME ("px"): x to the right, y DOWN, origin at the top-left corner of the
 *    full-resolution photo. Everything whose name ends in `Px` lives here.
 *
 * 2. EVERY MILLIMETRE FRAME (rectified table plane, tool-local, bin, piece): x to the right,
 *    y UP when viewed from above, z up (right-handed). A pocket viewed from above must look
 *    exactly like the photo, so every px -> mm transform contains a y flip (negative
 *    determinant). `Calibration.pxToMm` and `ToolItem.pxToLocal` are such transforms.
 *
 * 3. RINGS: a `Ring` is a closed polygon whose closing point is NOT repeated (the last vertex
 *    connects back to the first). In mm frames outer rings are CCW (positive signed area) and
 *    holes are CW (negative signed area). In the px frame (y down) no winding is guaranteed;
 *    `transformRing` (geometry2d) restores the correct winding when mapping px -> mm.
 *
 * 4. ANGLES: all angles stored in the data model are DEGREES, counter-clockwise positive in mm
 *    frames (viewed from above). The only exception is `EllipsePx.angleRad` (radians, px frame).
 *
 * 5. BIN FRAME: origin at the lower-left corner of the grid footprint, i.e. of the full
 *    `unitsX*42 x unitsY*42` mm rectangle (NOT of the slightly smaller physical bin body);
 *    z = 0 is the very bottom of the feet, z increases upwards to the top face of the bin.
 *
 * 6. TOOL-LOCAL FRAME: origin at the area centroid of the raw detected outline WHEN THE TOOL IS
 *    CREATED, axes parallel to the rectified photo axes (x right, y up). The origin then stays on
 *    the same photo pixel for the life of the tool (a later detection may change the outline, so
 *    the origin is not guaranteed to remain the centroid): never assume the outline is centred.
 *
 * 7. PLACEMENT maps tool-local -> bin:
 *        p_bin = T(x, y) * R(rotationDeg) * (flipped ? mirrorX : I) * p_local
 *    where mirrorX negates the x coordinate (x -> -x, a mirror about the local y axis) and is
 *    applied FIRST, then the CCW rotation about the local origin, then the translation. So
 *    `placement.x/y` is where the tool's centroid lands in the bin frame.
 *    Use `placementToAffine` from geometry2d; never re-derive it.
 *
 * 8. PIECE FRAME: like the bin frame but with the origin at the piece's own lower-left grid
 *    corner: p_piece = p_bin - piece.originMm. z is unchanged.
 *
 * 9. UNITS: millimetres everywhere except the px frame.
 * ====================================================================================
 */

/** A 2D point or vector. Frame (px or mm) depends on context; see the conventions above. */
export interface Vec2 {
  x: number;
  y: number;
}

/**
 * Closed polygon; the closing point is NOT repeated.
 * In mm frames: outer rings CCW (positive signed area), holes CW (negative signed area).
 */
export type Ring = Vec2[];

/** One polygon with holes. `outer` is CCW, every ring in `holes` is CW (mm frames). */
export interface Poly {
  outer: Ring;
  holes: Ring[];
}

/** A set of non-overlapping polygons with holes. */
export type MultiPoly = Poly[];

/** [a,b,c,d,e,f]: x' = a*x + c*y + e, y' = b*x + d*y + f (same layout as DOMMatrix / canvas setTransform) */
export type Affine = [number, number, number, number, number, number];

export interface ImageSize {
  width: number;
  height: number;
}

/** Axis-aligned box in photo px (x right, y down). */
export interface PxBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Raw RGBA pixels, row-major, 4 bytes per pixel, origin top-left, y down (same as ImageData). */
export interface RgbaImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

// ---- vision ----

/** Photo px coords. rx >= ry are semi-axes; major axis direction is (cos angleRad, sin angleRad) in px coords. */
export interface EllipsePx {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  angleRad: number;
}

export interface CoinCandidate {
  ellipse: EllipsePx;
  /** Confidence 0..1 (1 = certainly the coin). */
  score: number;
}

export interface SegmentationParams {
  /** 0..1, 0.5 = automatic threshold; higher = more pixels treated as object */
  sensitivity: number;
  /** 0..1, 0 = off */
  shadowRejection: number;
  /** 0..1 morphological cleanup strength */
  cleanup: number;
  /** blobs smaller than this fraction of the image area are dropped */
  minAreaFraction: number;
  refine: 'none' | 'grabcut';
}

/** A manual brush stroke on the segmentation mask. Coordinates are full-res photo px. */
export interface MaskStroke {
  mode: 'add' | 'erase';
  radiusPx: number;
  /** full-res photo px */
  points: Vec2[];
}

export interface DetectedBlob {
  id: string;
  /** Outer boundary, full-res photo px (y down; winding not guaranteed). */
  outerPx: Ring;
  /** Enclosed holes, full-res photo px. */
  holesPx: Ring[];
  /** Area in px^2 (outer minus holes). */
  areaPx: number;
  bboxPx: { x: number; y: number; w: number; h: number };
  centroidPx: Vec2;
  /** True if the blob touches the image border (probably cropped / not a whole tool). */
  touchesBorder: boolean;
  /** best guess */
  kind: 'coin' | 'tool' | 'noise';
}

export interface PhotoAnalysis {
  size: ImageSize;
  blobs: DetectedBlob[];
  /** The chosen coin (best candidate), or null if none was found. */
  coin: CoinCandidate | null;
  /** All coin candidates, best first. */
  coinCandidates: CoinCandidate[];
  warnings: string[];
  elapsedMs: number;
}

export interface Calibration {
  coinDiameterMm: number;
  ellipse: EllipsePx;
  /** photo px (y down) -> rectified table plane in mm (x right, y UP), origin at coin centre, tilt-rectified */
  pxToMm: Affine;
  /** true scale along the ellipse major axis */
  mmPerPx: number;
  /** acos(ry/rx), in degrees */
  tiltDeg: number;
}

// ---- tools ----

export interface OutlineParams {
  /** outward offset of the pocket */
  clearanceMm: number;
  /** low-pass strength along the curve (0 = none) */
  smoothingMm: number;
  /** gaps/notches narrower than this are closed */
  gapFillMm: number;
  /** minimum radius for inside corners of the pocket */
  cornerRadiusMm: number;
  /** final pocket always contains the raw outline */
  guaranteeFit: boolean;
  /** keep islands for enclosed holes of the tool */
  keepHoles: boolean;
  shape: 'outline' | 'hull' | 'box';
}

export interface FingerCutout {
  id: string;
  shape: 'circle' | 'slot';
  /** centre x, tool-local mm */
  x: number;
  /** centre y, tool-local mm */
  y: number;
  /** circle diameter, or slot width */
  diameterMm: number;
  /** slot overall length (>= diameterMm); ignored for circle */
  lengthMm: number;
  /** slot long-axis direction, tool-local, degrees CCW from +x */
  rotationDeg: number;
  /** null = same as the tool's pocket depth */
  depthMm: number | null;
}

/**
 * Maps tool-local -> bin: `p_bin = T(x,y) * R(rotationDeg) * (flipped ? mirrorX : I) * p_local`.
 * `x`,`y` in bin-frame mm (where the tool-local origin lands); `rotationDeg` CCW positive;
 * `flipped` mirrors the tool (x -> -x in tool-local) before rotating.
 */
export interface Placement {
  x: number;
  y: number;
  rotationDeg: number;
  flipped: boolean;
}

export interface ToolItem {
  id: string;
  name: string;
  photoId: string;
  blobId: string;
  /** raw detected shape, tool-local mm (CCW) */
  outline: Ring;
  /** raw detected holes, tool-local mm (CW) */
  holes: Ring[];
  /** photo px -> tool-local mm (for drawing the photo cut-out under the outline) */
  pxToLocal: Affine;
  outlineParams: OutlineParams;
  pocketDepthMm: number;
  fingerCutouts: FingerCutout[];
  /** null = not placed on the bin */
  placement: Placement | null;
  /**
   * (UI) Bounding box (full-res photo px) of the blob this tool was last linked to. Blob ids are
   * not stable across re-detections, so tools are re-attached by box overlap, not by `blobId`.
   */
  blobBoxPx?: PxBox;
  /** (UI) The outline was edited by hand: re-detection must not overwrite `outline` / `holes`. */
  manualOutline?: boolean;
  /** (UI) The last detection found no blob for this tool; its outline is the last known one. */
  detached?: boolean;
  /**
   * (UI) Created automatically by a detection and not touched by the user since. Such a tool is
   * removed again when its blob disappears; any user edit clears the flag.
   */
  pristine?: boolean;
  /**
   * (UI) Id of the tool this one was duplicated from. Duplicates deliberately share their source's
   * blob; every other tool owns its blob exclusively.
   */
  duplicateOf?: string;
  /**
   * (UI) Real-size correction, default 1 (range 0.7..1.3). Already applied to `outline`, `holes`,
   * `pxToLocal` and the finger-cutout positions: they are the photo-derived geometry scaled by
   * this factor about the tool-local origin. Rebuilding from a blob must re-apply it.
   */
  sizeCorrection?: number;
  /**
   * (UI) When not false, `outlineParams` mirrors `project.defaults.outline`. The store keeps the
   * two in sync, so geometry code keeps reading `outlineParams` and never this flag.
   */
  useProjectDefaults?: boolean;
  /** (UI) Id of the tool-vault entry this tool came from or was saved to. */
  vaultId?: string;
  /**
   * (UI) The name this tool had when it was last linked to its vault entry (saved, updated, or
   * added from it - including the "X 2" a second copy is given automatically). Only a name that
   * differs from it is a rename by the user, i.e. a change worth offering "Update vault entry" for.
   */
  vaultName?: string;
  /**
   * (UI) The tool's picture is a stand-alone image stored with the project (a tool-vault cut-out),
   * not a photo: `pxToLocal` then maps THAT image's pixels to tool-local mm, `photoId` is '' and
   * no detection ever touches the tool.
   */
  imageId?: string;
}

// ---- features: free-standing cuts placed on the bin (not traced from a photo) ----

/**
 * Common fields of every feature.
 *
 * Placement: (x, y, rotationDeg) position the feature's local frame (origin = feature centre,
 * y UP, degrees CCW). Without `parentToolId` the placement is in the BIN frame. With
 * `parentToolId` it is in that tool's TOOL-LOCAL frame, so the feature moves, rotates and flips
 * with the tool (like a FingerCutout); a feature whose parent tool is missing or unplaced
 * produces no geometry.
 */
export interface FeatureBase {
  id: string;
  name: string;
  /** feature centre, mm (bin frame, or tool-local frame with `parentToolId`) */
  x: number;
  /** feature centre, mm (bin frame, or tool-local frame with `parentToolId`) */
  y: number;
  /** rotation of the feature's local frame, degrees CCW */
  rotationDeg: number;
  /** attach to this tool: the placement is then tool-local */
  parentToolId?: string;
}

/** Flat-bottomed rounded-rectangle recess: shallow = a spot for a label sticker, deep = a loose-parts tray. */
export interface RecessFeature extends FeatureBase {
  kind: 'recess';
  use: 'label' | 'tray';
  /** along local x */
  widthMm: number;
  /** along local y */
  heightMm: number;
  cornerRadiusMm: number;
  /** measured down from the top face of the bin body */
  depthMm: number;
  /** id of the preset this recess was created from, if any */
  presetId?: string;
}

/** Rows of holes (bits, drills, batteries, pens ...). Columns run along local +x, rows along local +y. */
export interface HoleArrayFeature extends FeatureBase {
  kind: 'holes';
  shape: 'round' | 'hex' | 'square';
  /** nominal size per column, left to right: diameter (round) / across flats (hex) / side (square) */
  sizesMm: number[];
  /** number of rows; every row repeats the columns */
  rows: number;
  /** added to every nominal size */
  clearanceMm: number;
  /** material between neighbouring holes in a row, at the surface */
  gapMm: number;
  /** material between rows, at the surface */
  rowGapMm: number;
  /** shift every second row by half a column pitch; only meaningful when all sizes are equal */
  stagger: boolean;
  /**
   * Which rows the stagger shifts: 0 or absent = the odd rows (1, 3, ...) sit half a pitch further
   * along local +x than the even ones; 1 = the even rows (0, 2, ...) do. The mirror image of a
   * staggered array is the same array with the other phase, which is how an array keeps every
   * hole where it is when it is attached to / detached from a flipped tool.
   */
  staggerPhase?: 0 | 1;
  /** vertical depth of row 0 (lowest local y) */
  depthMm: number;
  /** each further row is this much deeper (negative = shallower), for tiered racks */
  rowDepthStepMm: number;
  /** 0 = vertical; otherwise items lean towards local +y as they rise, this many degrees from vertical (0..60) */
  tiltDeg: number;
  /** id of the preset this array was created from, if any */
  presetId?: string;
}

/** Parallel slots for flat things (cards, blades, files, coin cells). Each slot is long along local x; slots repeat along local +y. */
export interface SlotArrayFeature extends FeatureBase {
  kind: 'slots';
  count: number;
  /** along local x, clearance included */
  slotLengthMm: number;
  /** along local y, clearance included */
  slotWidthMm: number;
  /** 0 = square ends ... slotWidthMm / 2 = fully rounded */
  endRadiusMm: number;
  /** material between slots, at the surface */
  gapMm: number;
  /** vertical depth of slot 0 (lowest local y) */
  depthMm: number;
  /** each further slot is this much deeper (negative = shallower) */
  rowDepthStepMm: number;
  /** as HoleArrayFeature.tiltDeg */
  tiltDeg: number;
  /** id of the preset this array was created from, if any */
  presetId?: string;
}

export type Feature = RecessFeature | HoleArrayFeature | SlotArrayFeature;

// ---- drawer regions ----

/** A regular open Gridfinity bin with equal compartments. */
export interface StandardBinParams {
  /** equal compartments along x */
  compartmentsX: number;
  /** equal compartments along y */
  compartmentsY: number;
  /** outer wall */
  wallMm: number;
  /** walls between compartments */
  dividerMm: number;
  /** top of the bin floor above z = 0 (Gridfinity convention: 7) */
  floorTopMm: number;
  /** a ledge for a label along the +y wall of every compartment */
  labelTab: boolean;
  labelTabDepthMm: number;
}

/** A block of whole cells of the project grid that is NOT part of the tool holder. */
export interface GridRegion {
  id: string;
  name: string;
  /** 'bin' = a regular open Gridfinity bin; 'empty' = nothing is printed for these cells */
  kind: 'bin' | 'empty';
  /** whole cells of the project grid: columns i0 .. i0+nx-1, rows j0 .. j0+ny-1 */
  cell: { i0: number; j0: number; nx: number; ny: number };
  /** for kind 'bin' */
  bin?: StandardBinParams;
}

// ---- project-wide defaults ----

/** Settings new tools (and tools with `useProjectDefaults`) inherit. */
export interface ProjectDefaults {
  outline: OutlineParams;
  pocketDepthMm: number;
  autoFingerCutout: boolean;
}

// ---- bin ----

export interface BinSpec {
  /** 42 mm grid units */
  unitsX: number;
  /** 42 mm grid units */
  unitsY: number;
  /** 7 mm units */
  heightUnits: number | 'auto';
  /** min solid material under the deepest pocket, above the base */
  floorMm: number;
  /** min wall between pockets and to the bin edge (warnings + auto-fit) */
  wallMm: number;
  stackingLip: boolean;
  magnetHoles: boolean;
  screwHoles: boolean;
  bedSizeMm: { x: number; y: number };
  maxPieceUnitsX: number;
  maxPieceUnitsY: number;
  /**
   * 'full' = the holder covers every cell not taken by a region; 'used-cells' = only compact
   * blocks around the cutouts: the cells a cutout (grown by wall, clearance and lip depth)
   * touches, grouped into clusters, each grown to its bounding rectangle and merged while
   * rectangles overlap or share an edge, minus region cells.
   */
  coverage: 'full' | 'used-cells';
  /** How seams between printable pieces are chosen. */
  seams: 'balanced' | 'avoid-cutouts';
}

/** Rounded rectangle centred on (cx, cy), size w x h BEFORE rotation, corner radius r, rotated CCW by rotationDeg about its centre. */
export interface RoundedRectProfile {
  kind: 'roundedRect';
  cx: number;
  cy: number;
  w: number;
  h: number;
  r: number;
  rotationDeg: number;
}

export interface CircleProfile {
  kind: 'circle';
  cx: number;
  cy: number;
  r: number;
}

/** smooth = true means the boundary is a smooth curve sampled densely; a B-rep backend should fit splines through it */
export interface PolygonProfile {
  kind: 'polygon';
  poly: Poly;
  smooth: boolean;
}

export type Profile2D = RoundedRectProfile | CircleProfile | PolygonProfile;

/** A cutout placed in the bin frame. `depthMm` is measured downwards from the top face of the bin body. */
export interface PlacedCutout {
  /** id of the tool (pocket, finger) or of the feature (label, tray, hole, slot) */
  toolId: string;
  kind: 'pocket' | 'finger' | 'label' | 'tray' | 'hole' | 'slot';
  /** bin frame: the horizontal cross-section where the cut meets the top face of the bin body */
  profile: Profile2D;
  depthMm: number;
  /**
   * Leaning cuts only: horizontal displacement (bin frame) of the cross-section at the BOTTOM of
   * the cut relative to `profile` at the top face; the cut is the oblique prism between the two.
   * Absent or zero = vertical.
   */
  bottomOffsetMm?: Vec2;
}

export type PlanOp =
  /**
   * Prism of `profile` between z0 and z1 (z0 < z1). `profile` is the cross-section at z0. With
   * `shearMm` the cross-section at z1 is `profile` translated by shearMm, and every horizontal
   * section in between is that profile translated linearly (oblique prism); absent = straight prism.
   */
  | { type: 'prism'; mode: 'add' | 'cut'; profile: Profile2D; z0: number; z1: number; shearMm?: Vec2 }
  /** ruled loft = convex hull of `bottom` at z0 and `top` at z1; both must have r > 0 */
  | { type: 'loft'; mode: 'add' | 'cut'; bottom: RoundedRectProfile; top: RoundedRectProfile; z0: number; z1: number };

/** One printable piece. ops are in piece-local coords (origin = piece's lower-left grid corner), executed in order. */
export interface BinPiece {
  id: string;
  name: string;
  /** Grid cells covered by this piece: columns i0 .. i0+nx-1, rows j0 .. j0+ny-1 (0-based, from the bin's lower-left). */
  cell: { i0: number; j0: number; nx: number; ny: number };
  /** piece origin in the whole-bin frame */
  originMm: Vec2;
  sizeMm: { x: number; y: number; z: number };
  ops: PlanOp[];
  /** 'holder' = (part of) the tool holder; 'bin' = a regular bin built from a GridRegion. Absent = holder. */
  kind?: 'holder' | 'bin';
  /** for kind 'bin': the GridRegion this piece was built from */
  regionId?: string;
}

export interface BinPlan {
  pieces: BinPiece[];
  /** Resolved height in 7 mm units. */
  heightUnits: number;
  /** Total height in mm from z = 0 (bottom of the feet) to the top face of the bin body (excluding any stacking lip). */
  heightMm: number;
  warnings: string[];
}

/** mm, triangle list. `positions` = xyz triples, `indices` = vertex index triples, CCW when seen from outside. */
export interface MeshData {
  positions: Float32Array;
  indices: Uint32Array;
}

// ---- project ----

export interface PhotoRecord {
  id: string;
  name: string;
  size: ImageSize;
  /** object/data URL for display; pixels are kept outside the store */
  url: string;
  coinDiameterMm: number;
  seg: SegmentationParams;
  strokes: MaskStroke[];
  /** Manually placed/adjusted coin ellipse; overrides the detected coin when not null. */
  coinOverride: EllipsePx | null;
  analysis: PhotoAnalysis | null;
  calibration: Calibration | null;
  /**
   * (UI) Blobs the user does not want as tools (removed tool / toggled off), by bounding box in
   * photo px. A re-detection must not turn an overlapping blob into a tool again.
   */
  excludedBlobs?: PxBox[];
  /** (UI) Fingerprint of the inputs (seg, strokes, coinOverride) that produced `analysis`. */
  analysisKey?: string;
}

export interface Project {
  version: 1;
  id: string;
  name: string;
  /**
   * 'single' = one holder whose grid is fitted to its tools; 'drawer' = a fixed grid for a whole
   * drawer with holder area, regular bins and empty cells.
   */
  kind: 'single' | 'drawer';
  /** project-wide settings that tools inherit */
  defaults: ProjectDefaults;
  photos: PhotoRecord[];
  tools: ToolItem[];
  /** free-standing cuts (labels, trays, hole and slot arrays) */
  features: Feature[];
  /** drawer regions (regular bins, empty cells); cells not in a region belong to the holder */
  regions: GridRegion[];
  bin: BinSpec;
  /**
   * (UI) Inner width (x) and depth (y) of the physical drawer as the user measured them, mm. Only
   * the project-settings helper reads it (to show how many units fit and what is left over); the
   * grid itself is `bin.unitsX` / `bin.unitsY`.
   */
  drawerInnerMm?: { x: number; y: number };
}
