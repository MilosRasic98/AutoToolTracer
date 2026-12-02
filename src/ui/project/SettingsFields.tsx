/**
 * The bin and pocket settings as controlled field groups. The same components edit a draft (New
 * project dialog) and the live project (project settings panel, bin inspector, tool inspector).
 */
import type { ReactNode } from 'react';
import { HEIGHT_UNIT_MM } from '@/core/constants';
import type { BinSpec, OutlineParams, Project, ProjectDefaults } from '@/core/types';
import { LIP_TOP_MM, MAX_GRID_UNITS, MAX_HEIGHT_UNITS, MIN_FLOOR_MM } from '@/gridfinity';
import { POCKET_DEPTH_MAX_MM, type ProjectDefaultsPatch } from '@/state/actions';
import { unitsThatFit } from '@/state/prefs';
import { NumberField, Section, Segmented, SliderField, SwitchField } from '../components/controls';

/** Largest piece (grid units) that fits a bed dimension: the bed, not a fixed cap, drives the split. */
export function bedUnits(bedMm: number): number {
  return Math.max(1, Math.floor((bedMm + 0.5) / 42));
}

const mm = (v: number): string => `${+v.toFixed(1)} mm`;

/**
 * "The drawer is 431 x 302 mm inside": how many 42 mm units fit and what is left over. Typing a
 * size sets the grid to what fits; the grid fields stay editable for anyone who wants fewer.
 */
function DrawerHelper(props: {
  bin: BinSpec;
  inner: { x: number; y: number } | null;
  onInner: (v: { x: number; y: number }, units: Partial<BinSpec>) => void;
}) {
  const { bin, inner } = props;
  const set = (axis: 'x' | 'y', v: number) => {
    const next = { x: inner?.x ?? bin.unitsX * 42, y: inner?.y ?? bin.unitsY * 42, [axis]: v };
    const fit = unitsThatFit(v).units;
    props.onInner(next, fit >= 1 ? (axis === 'x' ? { unitsX: fit } : { unitsY: fit }) : {});
  };
  const line = (label: string, lengthMm: number, units: number): ReactNode => {
    const fit = unitsThatFit(lengthMm);
    const left = lengthMm - units * 42;
    if (fit.units < 1) return <div className="hint num warn-text">{label}: narrower than one 42 mm unit.</div>;
    if (left < -1e-6) {
      return (
        <div className="hint num warn-text">
          {label}: {units} units need {units * 42} mm, {mm(-left)} more than the drawer has. {fit.units} fit.
        </div>
      );
    }
    return (
      <div className="hint num">
        {label}: {fit.units} {fit.units === 1 ? 'unit fits' : 'units fit'}
        {units < fit.units ? ` (${units} used)` : ''}, {mm(left)} left over{left > 0.05 ? ` (${mm(left / 2)} each side if centred)` : ''}.
      </div>
    );
  };
  return (
    <div className="drawer-helper">
      <div className="field">
        <span className="label">Drawer inside, width × depth</span>
        <NumberField
          value={inner?.x ?? bin.unitsX * 42}
          min={10}
          max={MAX_GRID_UNITS * 42 + 41}
          step={1}
          decimals={1}
          unit="mm"
          ariaLabel="Drawer inner width"
          onChange={(v) => set('x', v)}
        />
        <NumberField
          value={inner?.y ?? bin.unitsY * 42}
          min={10}
          max={MAX_GRID_UNITS * 42 + 41}
          step={1}
          decimals={1}
          unit="mm"
          ariaLabel="Drawer inner depth"
          onChange={(v) => set('y', v)}
        />
      </div>
      {inner ? (
        <>
          {line('Width', inner.x, bin.unitsX)}
          {line('Depth', inner.y, bin.unitsY)}
        </>
      ) : (
        <div className="hint">Measure the inside of the drawer and type it here: the grid is set to the 42 mm units that fit.</div>
      )}
    </div>
  );
}

export interface BinFieldsProps {
  kind: Project['kind'];
  bin: BinSpec;
  onChange: (patch: Partial<BinSpec>, coalesceKey?: string) => void;
  /** measured drawer size (drawer projects) */
  drawerInnerMm?: { x: number; y: number } | null;
  /** the user typed the drawer's measured size: store it and apply the grid units that fit (one step) */
  onDrawerInner?: (v: { x: number; y: number }, units: Partial<BinSpec>) => void;
  /** the height the planner resolves 'auto' to, for the read-out */
  resolvedHeightUnits?: number;
  /** extra control in the head of the size section (the "Fit to tools" button) */
  sizeActions?: ReactNode;
}

/** Grid size, height, walls, Gridfinity options, print bed and (drawers) fill and seams. */
export function BinFields(props: BinFieldsProps) {
  const { bin, kind, onChange } = props;
  const drawer = kind === 'drawer';
  const auto = bin.heightUnits === 'auto';
  const resolved = props.resolvedHeightUnits ?? (typeof bin.heightUnits === 'number' ? bin.heightUnits : 3);
  const fixedUnits = typeof bin.heightUnits === 'number' ? bin.heightUnits : resolved;
  return (
    <>
      <Section title={drawer ? 'Drawer grid' : 'Bin size'} actions={props.sizeActions}>
        {drawer && props.onDrawerInner && (
          <DrawerHelper bin={bin} inner={props.drawerInnerMm ?? null} onInner={props.onDrawerInner} />
        )}
        <div className="field" style={drawer ? { marginTop: 8 } : undefined}>
          <span className="label">Grid units (42 mm)</span>
          <NumberField value={bin.unitsX} min={1} max={MAX_GRID_UNITS} integer ariaLabel="Units in X" width={54} onChange={(v) => onChange({ unitsX: v })} />
          <span className="hint-inline">×</span>
          <NumberField value={bin.unitsY} min={1} max={MAX_GRID_UNITS} integer ariaLabel="Units in Y" width={54} onChange={(v) => onChange({ unitsY: v })} />
        </div>
        <div className="hint num">
          {drawer
            ? `${bin.unitsX * 42} × ${bin.unitsY * 42} mm. The grid of a drawer is fixed: tools are arranged inside it.`
            : 'Fitted to the tools when they first arrive, and by "Fit bin".'}
        </div>
        {drawer ? (
          <>
            <div className="field" style={{ marginTop: 8 }}>
              <span className="label">Height of everything (7 mm units)</span>
              <NumberField value={fixedUnits} min={1} max={MAX_HEIGHT_UNITS} integer unit="u" ariaLabel="Height units" onChange={(v) => onChange({ heightUnits: v })} />
            </div>
            <div className="hint num">
              {fixedUnits} units = {fixedUnits * HEIGHT_UNIT_MM} mm{bin.stackingLip ? ` + ${LIP_TOP_MM.toFixed(1)} mm lip` : ''}. One height for every piece in the drawer.
            </div>
          </>
        ) : (
          <>
            <div className="field" style={{ marginTop: 8 }}>
              <span className="label">Height</span>
              <Segmented
                ariaLabel="Height mode"
                value={auto ? 'auto' : 'fixed'}
                onChange={(v) => onChange({ heightUnits: v === 'auto' ? 'auto' : resolved })}
                options={[
                  { value: 'auto', label: 'Auto', tip: 'Just tall enough for the deepest pocket' },
                  { value: 'fixed', label: 'Fixed' },
                ]}
              />
            </div>
            {auto ? (
              <div className="hint num">
                {props.resolvedHeightUnits !== undefined
                  ? `${resolved} units = ${resolved * HEIGHT_UNIT_MM} mm, set by the deepest pocket plus the floor.`
                  : 'Just tall enough for the deepest pocket plus the floor.'}
              </div>
            ) : (
              <div className="field">
                <span className="label">Height units (7 mm)</span>
                <NumberField value={fixedUnits} min={1} max={MAX_HEIGHT_UNITS} integer unit="u" ariaLabel="Height units" onChange={(v) => onChange({ heightUnits: v })} />
              </div>
            )}
          </>
        )}
      </Section>

      {/* A drawer chooses how it is covered; anything that is split into pieces chooses its seams. */}
      <Section title={drawer ? 'Fill and seams' : 'Seams'}>
        {drawer && (
          <div className="field">
            <span className="label">Fill</span>
            <Segmented
              ariaLabel="Fill"
              value={bin.coverage}
              onChange={(v) => onChange({ coverage: v })}
              options={[
                { value: 'full', label: 'Whole drawer', tip: 'The tool holder covers every cell that is not a regular bin or an empty area' },
                { value: 'used-cells', label: 'Only where tools are', tip: 'Cells that no pocket, hole, tray or label touches are left out: nothing is printed for them' },
              ]}
            />
          </div>
        )}
        <div className="field">
          <span className="label">Seams between pieces</span>
          <Segmented
            ariaLabel="Seam placement"
            value={bin.seams}
            onChange={(v) => onChange({ seams: v })}
            options={[
              { value: 'balanced', label: 'Balanced', tip: 'Split into pieces of similar size' },
              { value: 'avoid-cutouts', label: 'Avoid pockets', tip: 'Put the seams where they cut through as few pockets and holes as possible (the pieces may differ in size)' },
            ]}
          />
        </div>
        <div className="hint">
          {drawer
            ? bin.coverage === 'used-cells'
              ? 'The holder is printed only for the cells something is cut into; the other cells stay free (the same as an empty area). The workbench shows which cells that is.'
              : 'The holder covers the whole drawer except regular bins and empty areas. Where it is larger than the print bed it is split into pieces; the workbench shows the seams.'
            : 'Where a holder larger than the print bed is split into printable pieces. The workbench shows the seams.'}
        </div>
      </Section>

      <Section title="Walls and floor">
        <div className="field">
          <span className="label">Floor under pockets</span>
          <NumberField value={bin.floorMm} min={MIN_FLOOR_MM} max={20} step={0.2} decimals={2} unit="mm" ariaLabel="Floor thickness" onChange={(v) => onChange({ floorMm: v })} />
        </div>
        <div className="field">
          <span className="label">Minimum wall</span>
          <NumberField value={bin.wallMm} min={0.4} max={20} step={0.2} decimals={2} unit="mm" ariaLabel="Minimum wall" onChange={(v) => onChange({ wallMm: v })} />
        </div>
        <div className="hint">Pockets closer than the minimum wall to each other or to the bin edge are flagged.</div>
      </Section>

      <Section title="Gridfinity options">
        <SwitchField
          label="Stacking lip"
          checked={bin.stackingLip}
          onChange={(v) => onChange({ stackingLip: v })}
          hint={`Adds a ${LIP_TOP_MM.toFixed(1)} mm rim so another bin can sit on top. It takes 2.6 mm from every edge.`}
        />
        <SwitchField label="Magnet holes" checked={bin.magnetHoles} onChange={(v) => onChange({ magnetHoles: v })} hint="6.5 × 2.4 mm, four per cell." />
        <SwitchField
          label="Screw holes"
          checked={bin.screwHoles}
          onChange={(v) => onChange({ screwHoles: v })}
          hint="M3, 6 mm deep. Raises the lowest possible pocket floor by 1.25 mm."
        />
      </Section>

      <Section title="Print bed">
        <div className="field">
          <span className="label">Bed size</span>
          <NumberField
            value={bin.bedSizeMm.x}
            min={42}
            max={2000}
            step={10}
            decimals={0}
            unit="mm"
            ariaLabel="Bed size X"
            onChange={(v) => onChange({ bedSizeMm: { x: v, y: bin.bedSizeMm.y }, maxPieceUnitsX: bedUnits(v) }, 'bin:bedx')}
          />
          <NumberField
            value={bin.bedSizeMm.y}
            min={42}
            max={2000}
            step={10}
            decimals={0}
            unit="mm"
            ariaLabel="Bed size Y"
            onChange={(v) => onChange({ bedSizeMm: { x: bin.bedSizeMm.x, y: v }, maxPieceUnitsY: bedUnits(v) }, 'bin:bedy')}
          />
        </div>
        <div className="hint num">
          Pieces of up to {bedUnits(bin.bedSizeMm.x)} × {bedUnits(bin.bedSizeMm.y)} units fit. Anything larger is split along grid lines into separately printable pieces.
        </div>
      </Section>
    </>
  );
}

/** The pocket-shape controls: clearance, smoothing, gap fill, corner radius, shape, guarantee fit, keep holes. */
export function OutlineParamsFields(props: { value: OutlineParams; onChange: (patch: Partial<OutlineParams>) => void; disabled?: boolean }) {
  const { value: op, onChange, disabled } = props;
  return (
    <>
      <SliderField
        label="Clearance"
        value={op.clearanceMm}
        min={0}
        max={3}
        fieldMax={10}
        step={0.05}
        unit="mm"
        disabled={disabled}
        hint="Extra space all around the tool. 0.4–0.8 mm suits most printers."
        onChange={(v) => onChange({ clearanceMm: v })}
      />
      <SliderField
        label="Smoothing (how squiggly)"
        value={op.smoothingMm}
        min={0}
        max={8}
        fieldMax={30}
        step={0.1}
        decimals={1}
        unit="mm"
        disabled={disabled}
        hint="0 follows every wobble of the traced outline; higher values iron it out."
        onChange={(v) => onChange({ smoothingMm: v })}
      />
      <SliderField
        label="Fill gaps narrower than"
        value={op.gapFillMm}
        min={0}
        max={15}
        fieldMax={60}
        step={0.5}
        decimals={1}
        unit="mm"
        disabled={disabled}
        hint="Closes slivers the printer would turn into fragile fins (measured as plastic width). Inside corners are rounded to at least half of this."
        onChange={(v) => onChange({ gapFillMm: v })}
      />
      <SliderField
        label="Inside corner radius"
        value={op.cornerRadiusMm}
        min={0}
        max={8}
        fieldMax={30}
        step={0.25}
        unit="mm"
        disabled={disabled}
        onChange={(v) => onChange({ cornerRadiusMm: v })}
      />
      <div className="field" style={{ marginTop: 10 }}>
        <span className="label">Shape</span>
        <Segmented
          ariaLabel="Pocket shape"
          value={op.shape}
          disabled={disabled}
          onChange={(v) => onChange({ shape: v })}
          options={[
            { value: 'outline', label: 'Outline', tip: 'Follow the tool' },
            { value: 'hull', label: 'Hull', tip: 'Convex wrap, no concave parts' },
            { value: 'box', label: 'Box', tip: 'Smallest rectangle' },
          ]}
        />
      </div>
      <div style={{ marginTop: 6 }}>
        <SwitchField
          label="Guarantee fit"
          checked={op.guaranteeFit}
          disabled={disabled}
          onChange={(v) => onChange({ guaranteeFit: v })}
          hint="Smoothing may never cut into the photographed outline."
        />
        <SwitchField
          label="Keep holes as islands"
          checked={op.keepHoles}
          disabled={disabled}
          onChange={(v) => onChange({ keepHoles: v })}
          hint="Enclosed holes of the tool (a ring spanner's eye) stay solid."
        />
      </div>
    </>
  );
}

/** Project-wide pocket defaults: the shape controls plus what new tools start with. */
export function PocketDefaultsFields(props: { defaults: ProjectDefaults; onChange: (patch: ProjectDefaultsPatch) => void }) {
  const { defaults, onChange } = props;
  return (
    <>
      <OutlineParamsFields value={defaults.outline} onChange={(patch) => onChange({ outline: patch })} />
      <SliderField
        label="Pocket depth of new tools"
        value={defaults.pocketDepthMm}
        min={1}
        max={40}
        fieldMax={POCKET_DEPTH_MAX_MM}
        step={0.5}
        decimals={1}
        unit="mm"
        hint="A starting value: every tool has its own depth (usually its thickness)."
        onChange={(v) => onChange({ pocketDepthMm: v })}
      />
      <div style={{ marginTop: 6 }}>
        <SwitchField
          label="Finger cutout for new tools"
          checked={defaults.autoFingerCutout}
          onChange={(v) => onChange({ autoFingerCutout: v })}
          hint="Every new tool gets a suggested slot across it, so it can be picked up."
        />
      </div>
    </>
  );
}
