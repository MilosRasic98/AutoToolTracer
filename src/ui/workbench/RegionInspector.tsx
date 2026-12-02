/**
 * Inspector for the selected drawer region: a regular open Gridfinity bin with equal
 * compartments, or an empty area (cells for which nothing is printed).
 */
import type { GridRegion } from '@/core/types';
import { MIN_BIN_WALL_MM } from '@/gridfinity';
import { useDerived } from '@/state/derived';
import { binPieceLayout, deleteRegion, patchRegionBin, renameRegion, setRegionCell, setRegionKind } from '@/state/regions';
import { useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';
import { CheckField, IconButton, Note, NumberField, Section, Segmented, TextField } from '../components/controls';

const fmt = (v: number, d = 1): string => String(+v.toFixed(d));

function CellFields({ region }: { region: GridRegion }) {
  const unitsX = useProjectStore((s) => s.project.bin.unitsX);
  const unitsY = useProjectStore((s) => s.project.bin.unitsY);
  const c = region.cell;
  const set = (patch: Partial<GridRegion['cell']>) => {
    if (!setRegionCell(region.id, { ...c, ...patch }, { coalesceKey: `region:${region.id}:cell` })) {
      useUi.getState().toast('Those cells are outside the grid or belong to another bin or empty area.', 'error');
    }
  };
  return (
    <Section title="Cells">
      <div className="field">
        <span className="label">Size (units)</span>
        <NumberField value={c.nx} min={1} max={Math.max(1, unitsX - c.i0)} integer ariaLabel="Columns" onChange={(v) => set({ nx: v })} />
        <span className="hint" style={{ margin: 0 }}>
          ×
        </span>
        <NumberField value={c.ny} min={1} max={Math.max(1, unitsY - c.j0)} integer ariaLabel="Rows" onChange={(v) => set({ ny: v })} />
      </div>
      <div className="field">
        <span className="label">From column / row</span>
        <NumberField value={c.i0 + 1} min={1} max={Math.max(1, unitsX - c.nx + 1)} integer ariaLabel="First column" onChange={(v) => set({ i0: v - 1 })} />
        <NumberField value={c.j0 + 1} min={1} max={Math.max(1, unitsY - c.ny + 1)} integer ariaLabel="First row" onChange={(v) => set({ j0: v - 1 })} />
      </div>
      <div className="hint">
        {fmt(c.nx * 42 - 0.5)} × {fmt(c.ny * 42 - 0.5)} mm, counted from the lower-left corner of the drawer. Drag it on the bin to move it and its corner handles to resize it, always by whole cells.
      </div>
    </Section>
  );
}

function BinFields({ region }: { region: GridRegion }) {
  const bin = useProjectStore((s) => s.project.bin);
  const derived = useDerived();
  const params = region.bin;
  if (!params) return null;
  const pieces = (derived.plan?.pieces ?? []).filter((p) => p.kind === 'bin' && p.regionId === region.id);
  const first = pieces[0];
  const layout = first && derived.plan ? binPieceLayout(first, region, bin, derived.plan.heightMm, pieces) : null;
  const set = (patch: Parameters<typeof patchRegionBin>[1]) => patchRegionBin(region.id, patch);
  return (
    <Section title="Regular bin">
      <div className="field">
        <span className="label">Compartments</span>
        <NumberField value={params.compartmentsX} min={1} max={20} integer ariaLabel="Compartments along X" onChange={(v) => set({ compartmentsX: v })} />
        <span className="hint" style={{ margin: 0 }}>
          ×
        </span>
        <NumberField value={params.compartmentsY} min={1} max={20} integer ariaLabel="Compartments along Y" onChange={(v) => set({ compartmentsY: v })} />
      </div>
      <div className="field">
        <span className="label">Outer wall</span>
        <NumberField value={params.wallMm} min={MIN_BIN_WALL_MM} max={10} step={0.1} decimals={2} unit="mm" ariaLabel="Outer wall" onChange={(v) => set({ wallMm: v })} />
      </div>
      <div className="field">
        <span className="label">Divider</span>
        <NumberField value={params.dividerMm} min={MIN_BIN_WALL_MM} max={10} step={0.1} decimals={2} unit="mm" ariaLabel="Divider" onChange={(v) => set({ dividerMm: v })} />
      </div>
      <div className="field">
        <span className="label">Floor</span>
        <NumberField value={params.floorTopMm} min={0} max={100} step={0.5} decimals={2} unit="mm" ariaLabel="Top of the floor" onChange={(v) => set({ floorTopMm: v })} />
      </div>
      <div className="hint">Height of the inside floor above the bottom of the feet. 7 mm is the usual Gridfinity bin; lower gives a deeper bin.</div>
      <CheckField
        label="Label ledge"
        checked={params.labelTab}
        onChange={(v) => set({ labelTab: v })}
        hint="A ledge along the far wall of every compartment, level with the top, to stick a label on."
      />
      {params.labelTab && (
        <div className="field">
          <span className="label">Ledge depth</span>
          <NumberField value={params.labelTabDepthMm} min={1} max={100} step={0.5} decimals={1} unit="mm" ariaLabel="Label ledge depth" onChange={(v) => set({ labelTabDepthMm: v })} />
        </div>
      )}

      <div style={{ marginTop: 10 }}>
        {layout ? (
          <>
            <dl className="facts">
              <dt>Each compartment, inside</dt>
              <dd>
                {fmt(layout.compartment.w)} × {fmt(layout.compartment.h)} mm
              </dd>
              <dt>Depth</dt>
              <dd>{layout.depthMm > 0 ? `${fmt(layout.depthMm)} mm` : 'none'}</dd>
              <dt>Compartments</dt>
              <dd>
                {layout.params.compartmentsX} × {layout.params.compartmentsY}
                {pieces.length > 1 ? ' per piece' : ''}
              </dd>
            </dl>
            {pieces.length > 1 && <div className="hint">Larger than the print bed: printed as {pieces.length} bins side by side, the compartments shared out between them.</div>}
            {layout.depthMm === 0 && <Note kind="warn">The drawer is too shallow for a compartment above this floor: this bin would be printed solid. Lower the floor or make the project taller.</Note>}
            {layout.notes.map((n, i) => (
              <Note key={i} kind="warn">
                {n}
              </Note>
            ))}
          </>
        ) : (
          <div className="hint">The size of the compartments shows here once the layout can be built.</div>
        )}
      </div>
    </Section>
  );
}

export function RegionInspector({ region }: { region: GridRegion }) {
  return (
    <>
      <Section title={region.kind === 'bin' ? 'Regular bin' : 'Empty area'} actions={<IconButton icon="trash" tip="Delete (Del)" tipSide="left" small onClick={() => deleteRegion(region.id)} />}>
        <TextField ariaLabel="Name" value={region.name} maxLength={60} onCommit={(v) => renameRegion(region.id, v)} />
        <div style={{ marginTop: 8 }}>
          <Segmented<GridRegion['kind']>
            wide
            ariaLabel="Kind of region"
            value={region.kind}
            onChange={(kind) => setRegionKind(region.id, kind)}
            options={[
              { value: 'bin', label: 'Regular bin', tip: 'An open Gridfinity bin with compartments, printed for these cells' },
              { value: 'empty', label: 'Empty area', tip: 'Nothing is printed for these cells' },
            ]}
          />
        </div>
        {region.kind === 'empty' && (
          <div className="hint">
            Nothing is printed for these cells: the tool holder leaves them out. Use it for cells that hold something you already have, or that the drawer does not really have.
          </div>
        )}
      </Section>
      {region.kind === 'bin' && <BinFields region={region} />}
      <CellFields region={region} />
    </>
  );
}
