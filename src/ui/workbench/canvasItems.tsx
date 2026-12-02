/**
 * What the 2D layout canvas draws besides tools: features (label spots, trays, hole and slot
 * arrays), drawn from the very cuts the planner makes, and drawer regions (regular bins with
 * their compartments, empty areas where nothing is printed).
 *
 * Everything here is in the bin frame (mm, y up); the canvas applies the view transform.
 */
import { memo, useMemo } from 'react';
import { BIN_CLEARANCE_MM, BIN_CORNER_RADIUS_MM, GRID_PITCH_MM } from '@/core/constants';
import { bbox, profileToPoly } from '@/core/geometry2d';
import type { BinPiece, BinSpec, Feature, GridRegion, ToolItem, Vec2 } from '@/core/types';
import { featureBinGeom, featureToBinAffine, type FeatureBinGeom } from '@/layout';
import { featureFootprintSize } from '@/state/featureGeometry';
import { binPieceLayout } from '@/state/regions';
import type { Box } from '@/state/snap';
import { polyPath, ringPath, svgMatrix } from '../svgPaths';

export type IssueLevel = 'error' | 'warning' | null;

const NO_TOOLS: ToolItem[] = [];

/** The tool a feature is attached to, as the one-element list the geometry functions take. */
export function parentList(feature: Feature, tools: readonly ToolItem[]): ToolItem[] {
  if (!feature.parentToolId) return NO_TOOLS;
  const parent = tools.find((t) => t.id === feature.parentToolId);
  return parent ? [parent] : NO_TOOLS;
}

/** Bounding box of everything a feature cuts, bin frame; null when it is not on the bin. */
export function featureBox(feature: Feature, tools: readonly ToolItem[]): Box | null {
  const pts: Vec2[] = [];
  for (const p of featureBinGeom(feature, tools).footprint) for (const v of p.outer) pts.push(v);
  if (pts.length === 0) return null;
  const b = bbox(pts);
  return { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY };
}

interface FeaturePaths {
  mouths: string;
  /** leaning cuts: the plan-view shadow from the mouth to the bottom */
  swept: string;
  /** leaning cuts: where the bottom of each cut is */
  bottoms: string;
  /** an arrow showing which way the items lean as they rise (null for vertical cuts) */
  arrow: { from: Vec2; to: Vec2; head: string } | null;
}

function buildPaths(geom: FeatureBinGeom): FeaturePaths {
  let mouths = '';
  let swept = '';
  let bottoms = '';
  let offset: Vec2 | null = null;
  const mouthPts: Vec2[] = [];
  geom.cuts.forEach((cut, i) => {
    const mouth = profileToPoly(cut.profile, 0.05);
    mouths += polyPath(mouth);
    for (const v of mouth.outer) mouthPts.push(v);
    const o = cut.bottomOffsetMm;
    if (o && (Math.abs(o.x) > 1e-6 || Math.abs(o.y) > 1e-6)) {
      // the deepest cut shows the lean best
      if (!offset || Math.hypot(o.x, o.y) > Math.hypot(offset.x, offset.y)) offset = o;
      const shadow = geom.swept[i];
      if (shadow) swept += polyPath(shadow);
      bottoms += ringPath(mouth.outer.map((p) => ({ x: p.x + o.x, y: p.y + o.y })));
    }
  });
  let arrow: FeaturePaths['arrow'] = null;
  if (offset && mouthPts.length) {
    // The bottom goes towards `offset`; the items lean the other way as they rise.
    const o: Vec2 = offset;
    const len = Math.hypot(o.x, o.y);
    const u = { x: -o.x / len, y: -o.y / len };
    const n = { x: -u.y, y: u.x };
    const b = bbox(mouthPts);
    const c = { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
    let reach = 0;
    for (const p of mouthPts) reach = Math.max(reach, (p.x - c.x) * u.x + (p.y - c.y) * u.y);
    const from = { x: c.x + u.x * (reach + 2), y: c.y + u.y * (reach + 2) };
    const to = { x: from.x + u.x * 7, y: from.y + u.y * 7 };
    const h = 2.4;
    const head = `M${to.x - u.x * h + n.x * h * 0.6} ${to.y - u.y * h + n.y * h * 0.6}L${to.x} ${to.y}L${to.x - u.x * h - n.x * h * 0.6} ${to.y - u.y * h - n.y * h * 0.6}`;
    arrow = { from, to, head };
  }
  return { mouths, swept, bottoms, arrow };
}

/**
 * One feature on the bin. Mouths (where the cut meets the top face) are solid outlines; for a
 * leaning array the lighter shadow and the dashed outline show where the bottom of each cut
 * lies, and the arrow points the way the items lean.
 */
export const FeatureGlyph = memo(function FeatureGlyph(props: { feature: Feature; parents: ToolItem[]; selected: boolean; level: IssueLevel; dragging: boolean }) {
  const { feature, parents, selected, level } = props;
  const geom = featureBinGeom(feature, parents);
  const paths = useMemo(() => buildPaths(geom), [geom]);
  const m = featureToBinAffine(feature, parents);
  const local = useMemo(() => featureFootprintSize(feature).box, [feature]);
  if (!m || geom.cuts.length === 0) return null;
  const stroke = level === 'error' ? 'var(--danger)' : level === 'warning' ? '#f0b429' : selected ? '#ffffff' : 'rgba(255,255,255,0.5)';
  const label = feature.kind === 'recess' && feature.use === 'label';
  const pad = 1;
  return (
    <g data-role="feature" data-id={feature.id} className={props.dragging ? 'wb-tool dragging' : 'wb-tool'}>
      {/* the whole footprint is the grab area, so an array moves as one thing */}
      <rect
        transform={svgMatrix(m)}
        x={local.minX - pad}
        y={local.minY - pad}
        width={local.maxX - local.minX + 2 * pad}
        height={local.maxY - local.minY + 2 * pad}
        rx={1.5}
        fill="rgba(255,255,255,0.001)"
        stroke={level || selected ? stroke : 'rgba(255,255,255,0.16)'}
        strokeWidth={1}
        strokeDasharray={feature.kind === 'recess' ? undefined : '3 3'}
        strokeOpacity={feature.kind === 'recess' ? 0 : 1}
        vectorEffect="non-scaling-stroke"
      />
      {paths.swept && <path d={paths.swept} fill="var(--underlay-deep)" fillOpacity={0.45} style={{ pointerEvents: 'none' }} />}
      <path d={paths.mouths} fill={label ? 'var(--label-spot)' : 'var(--underlay)'} fillRule="evenodd" stroke={stroke} strokeWidth={selected || level ? 1.6 : 1} vectorEffect="non-scaling-stroke" />
      {paths.bottoms && (
        <path d={paths.bottoms} fill="none" stroke="rgba(0,0,0,0.75)" strokeWidth={1} strokeDasharray="2 2" vectorEffect="non-scaling-stroke" style={{ pointerEvents: 'none' }} />
      )}
      {paths.arrow && (
        <g style={{ pointerEvents: 'none' }}>
          <path d={`M${paths.arrow.from.x} ${paths.arrow.from.y}L${paths.arrow.to.x} ${paths.arrow.to.y}${paths.arrow.head}`} fill="none" stroke="#7fd4ff" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </g>
      )}
    </g>
  );
});

/** Cell rectangle of a region in bin mm. */
export function regionRect(cell: GridRegion['cell']): { x: number; y: number; w: number; h: number } {
  return { x: cell.i0 * GRID_PITCH_MM, y: cell.j0 * GRID_PITCH_MM, w: cell.nx * GRID_PITCH_MM, h: cell.ny * GRID_PITCH_MM };
}

/**
 * Drawer regions. A regular bin is drawn piece by piece as it will be printed: the body, and its
 * open compartments (with the label ledge along the far wall when it has one). An empty area is
 * hatched: nothing is printed for those cells.
 */
export const RegionGlyphs = memo(function RegionGlyphs(props: {
  regions: GridRegion[];
  pieces: BinPiece[];
  bin: BinSpec;
  heightMm: number;
  selectedId: string | null;
  levels: Map<string, IssueLevel>;
}) {
  const { regions, pieces, bin, heightMm } = props;
  return (
    <g>
      <defs>
        <pattern id="wb-empty-hatch" width={6} height={6} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width={6} height={6} fill="var(--stage)" />
          <line x1={0} y1={0} x2={0} y2={6} stroke="var(--stage-ink)" strokeOpacity={0.35} strokeWidth={1.4} />
        </pattern>
      </defs>
      {regions.map((region) => {
        const r = regionRect(region.cell);
        const selected = region.id === props.selectedId;
        const level = props.levels.get(region.id) ?? null;
        const outline = level === 'error' ? 'var(--danger)' : level === 'warning' ? '#f0b429' : selected ? '#ffffff' : null;
        if (region.kind === 'empty') {
          return (
            <g key={region.id} data-role="region" data-id={region.id} className="wb-tool">
              <rect x={r.x + 0.25} y={r.y + 0.25} width={r.w - 0.5} height={r.h - 0.5} rx={BIN_CORNER_RADIUS_MM} fill="url(#wb-empty-hatch)" stroke={outline ?? 'var(--stage-ink)'} strokeOpacity={outline ? 1 : 0.6} strokeWidth={outline ? 1.8 : 1} strokeDasharray="5 4" vectorEffect="non-scaling-stroke" />
            </g>
          );
        }
        const mine = pieces.filter((p) => p.kind === 'bin' && p.regionId === region.id);
        return (
          <g key={region.id} data-role="region" data-id={region.id} className="wb-tool">
            {mine.length === 0 && <rect x={r.x + 0.25} y={r.y + 0.25} width={r.w - 0.5} height={r.h - 0.5} rx={BIN_CORNER_RADIUS_MM} fill="var(--bin-body)" />}
            {mine.map((piece) => {
              const layout = binPieceLayout(piece, region, bin, heightMm, mine);
              const tab = layout.params.labelTab ? Math.min(layout.params.labelTabDepthMm, layout.compartment.h * 0.6) : 0;
              return (
                <g key={piece.id}>
                  <rect
                    x={piece.originMm.x + BIN_CLEARANCE_MM}
                    y={piece.originMm.y + BIN_CLEARANCE_MM}
                    width={piece.cell.nx * GRID_PITCH_MM - 2 * BIN_CLEARANCE_MM}
                    height={piece.cell.ny * GRID_PITCH_MM - 2 * BIN_CLEARANCE_MM}
                    rx={BIN_CORNER_RADIUS_MM}
                    fill="var(--bin-body)"
                    stroke="var(--foam-edge)"
                    strokeWidth={1}
                    vectorEffect="non-scaling-stroke"
                  />
                  {layout.rects.map((c, i) => (
                    <g key={i}>
                      <rect x={c.x} y={c.y} width={c.w} height={c.h} rx={layout.radius} fill="var(--bin-floor)" />
                      {tab > 0 && <rect x={c.x} y={c.y + c.h - tab} width={c.w} height={tab} rx={Math.min(layout.radius, tab / 2)} fill="var(--bin-ledge)" />}
                    </g>
                  ))}
                </g>
              );
            })}
            {outline && <rect x={r.x + 0.25} y={r.y + 0.25} width={r.w - 0.5} height={r.h - 0.5} rx={BIN_CORNER_RADIUS_MM} fill="none" stroke={outline} strokeWidth={1.8} vectorEffect="non-scaling-stroke" style={{ pointerEvents: 'none' }} />}
          </g>
        );
      })}
    </g>
  );
});
