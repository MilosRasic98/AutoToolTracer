/**
 * Inspector for the selected feature: a label spot or parts tray (a flat recess), an array of
 * holes (bits, drills, batteries ...) or an array of slots (cards, blades ...). Sizes, the lean,
 * what it is attached to, and where it sits on the bin.
 */
import { useMemo, useState } from 'react';
import { featurePresetById } from '@/core/featurePresets';
import { normalizeAngleDeg } from '@/core/geometry2d';
import type { Feature, HoleArrayFeature, RecessFeature, SlotArrayFeature } from '@/core/types';
import { MAX_FEATURE_ROWS, MAX_TILT_DEG, MIN_FEATURE_DEPTH_MM, MIN_RECESS_DEPTH_MM, featureBinGeom } from '@/layout';
import { PLACEMENT_MARGIN_MM } from '@/state/actions';
import { featureBinPosition, featureFootprintSize, parentIsFlipped } from '@/state/featureGeometry';
import { attachFeature, deleteFeature, detachFeature, duplicateFeature, renameFeature, setFeatureBinPosition, setFeatureFields } from '@/state/features';
import { QUARTER_TURN_TIP, rotateItem, rotateQuarter, setItemRotation } from '@/state/items';
import { MAX_FEATURE_CUTS } from '@/state/limits';
import { MAX_SIZE_LIST, parseSizeList, rangeSizes } from '@/state/numberInput';
import { useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';
import { Button, CheckField, IconButton, Note, NumberField, Section, Segmented, SliderField, TextField } from '../components/controls';
import { Icon } from '../components/icons';

const LABEL_TAPES_MM = [6, 9, 12, 18, 24];
/** room around the tape so the label goes in without a fight */
const TAPE_PLAY_MM = 1;

export function featureKindName(f: Feature): string {
  if (f.kind === 'holes') return 'Holes';
  if (f.kind === 'slots') return 'Slots';
  return f.use === 'label' ? 'Label spot' : 'Parts tray';
}

export function featureIcon(f: Feature): string {
  if (f.kind === 'holes') return 'holes';
  if (f.kind === 'slots') return 'slots';
  return f.use === 'label' ? 'tag' : 'trayBox';
}

const fmt = (v: number, d = 1): string => String(+v.toFixed(d));

// ------------------------------------------------------------------------------------------
// Side view of one leaning / upright cut
// ------------------------------------------------------------------------------------------

/**
 * A small cross-section through one cut, seen from the side: the body, the cut (as deep and as
 * leaning as the numbers say) and the item standing in it. Right is the way the arrow on the bin
 * points.
 */
function SideSketch(props: { depthMm: number; mouthMm: number; itemMm: number; tiltDeg: number }) {
  const W = 248;
  const H = 118;
  const tilt = Math.min(MAX_TILT_DEG, Math.max(0, props.tiltDeg));
  const t = (tilt * Math.PI) / 180;
  const d = Math.max(0.1, props.depthMm);
  const mouth = Math.max(0.2, props.mouthMm) / Math.cos(t); // the mouth is longer in plan when the cut leans
  const item = Math.min(Math.max(0.2, props.itemMm), props.mouthMm);
  const xb = -d * Math.tan(t); // bottom centre: displaced away from the lean
  const floor = Math.max(1.5, d * 0.22);
  // the item: a bar along the lean, resting on the floor of the cut
  const ax = { x: Math.sin(t), z: Math.cos(t) };
  const nx = { x: Math.cos(t), z: -Math.sin(t) };
  const lift = (item / 2) * Math.tan(t);
  const len = d / Math.cos(t) + Math.min(30, Math.max(6, d * 0.9));
  const b = { x: xb + ax.x * lift, z: -d + ax.z * lift };
  const top = { x: b.x + ax.x * len, z: b.z + ax.z * len };
  const itemPts = [
    { x: b.x - (nx.x * item) / 2, z: b.z - (nx.z * item) / 2 },
    { x: b.x + (nx.x * item) / 2, z: b.z + (nx.z * item) / 2 },
    { x: top.x + (nx.x * item) / 2, z: top.z + (nx.z * item) / 2 },
    { x: top.x - (nx.x * item) / 2, z: top.z - (nx.z * item) / 2 },
  ];
  const cut = [
    { x: -mouth / 2, z: 0 },
    { x: mouth / 2, z: 0 },
    { x: xb + mouth / 2, z: -d },
    { x: xb - mouth / 2, z: -d },
  ];
  const minX = Math.min(xb - mouth / 2, -mouth / 2) - Math.max(3, mouth * 0.5);
  const maxX = Math.max(mouth / 2, ...itemPts.map((p) => p.x)) + Math.max(3, mouth * 0.5);
  const minZ = -d - floor;
  const maxZ = Math.max(...itemPts.map((p) => p.z)) + 1;
  const textRoom = 62;
  const s = Math.min((W - 16 - textRoom) / (maxX - minX), (H - 14) / (maxZ - minZ));
  const ox = 8 + ((W - 16 - textRoom) - (maxX - minX) * s) / 2;
  const X = (x: number) => ox + (x - minX) * s;
  const Y = (z: number) => 7 + (maxZ - z) * s;
  const pts = (list: { x: number; z: number }[]) => list.map((p) => `${X(p.x).toFixed(1)},${Y(p.z).toFixed(1)}`).join(' ');
  const dimX = X(maxX) + 8;
  const r = Math.min(26, Math.max(14, (maxZ * s) / 2));
  return (
    <svg className="side-sketch" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Side view of one cut: ${fmt(d)} mm deep${tilt > 0 ? `, leaning ${fmt(tilt)} degrees` : ', upright'}`}>
      <rect x={X(minX)} y={Y(0)} width={(maxX - minX) * s} height={(0 - minZ) * s} fill="var(--foam)" />
      <polygon points={pts(cut)} fill="var(--underlay)" />
      <polygon points={pts(itemPts)} fill="#aeb4bb" stroke="#5f656d" strokeWidth={1} />
      <line x1={X(minX)} x2={X(maxX)} y1={Y(0)} y2={Y(0)} stroke="var(--foam-edge)" strokeWidth={1} />
      {/* depth */}
      <line x1={dimX} x2={dimX} y1={Y(0)} y2={Y(-d)} stroke="var(--text-2)" strokeWidth={1} />
      <line x1={dimX - 3} x2={dimX + 3} y1={Y(0)} y2={Y(0)} stroke="var(--text-2)" strokeWidth={1} />
      <line x1={dimX - 3} x2={dimX + 3} y1={Y(-d)} y2={Y(-d)} stroke="var(--text-2)" strokeWidth={1} />
      <text x={dimX + 6} y={(Y(0) + Y(-d)) / 2 + 4} className="sketch-text">
        {fmt(d)} mm
      </text>
      {/* lean */}
      {tilt > 0 && (
        <>
          <line x1={X(0)} x2={X(0)} y1={Y(0)} y2={Y(0) - r - 6} stroke="var(--text-2)" strokeWidth={1} strokeDasharray="3 2" />
          <path d={`M${X(0)} ${Y(0) - r}A${r} ${r} 0 0 1 ${X(0) + r * Math.sin(t)} ${Y(0) - r * Math.cos(t)}`} fill="none" stroke="var(--accent)" strokeWidth={1.4} />
        </>
      )}
      <text x={dimX + 6} y={16} className="sketch-text accent">
        {tilt > 0 ? `${fmt(tilt)}° lean` : 'upright'}
      </text>
    </svg>
  );
}

// ------------------------------------------------------------------------------------------
// Shared rows
// ------------------------------------------------------------------------------------------

function Num(props: { label: string; value: number; onChange: (v: number) => void; min: number; max: number; step?: number; decimals?: number; unit?: string; integer?: boolean; hint?: string }) {
  return (
    <>
      <div className="field">
        <span className="label">{props.label}</span>
        <NumberField value={props.value} min={props.min} max={props.max} step={props.step ?? (props.integer ? 1 : 0.5)} decimals={props.decimals ?? 2} integer={props.integer} unit={props.unit} ariaLabel={props.label} onChange={props.onChange} />
      </div>
      {props.hint && <div className="hint">{props.hint}</div>}
    </>
  );
}

function LeanField({ feature }: { feature: HoleArrayFeature | SlotArrayFeature }) {
  const stored = feature.tiltDeg;
  return (
    <>
      <SliderField
        label="Lean"
        value={Math.min(MAX_TILT_DEG, stored)}
        min={0}
        max={MAX_TILT_DEG}
        step={1}
        decimals={1}
        unit="°"
        hint={`0 = upright. A lean (up to ${MAX_TILT_DEG}°) tips the items back so they are easier to read and to grab; the arrow on the bin shows which way.`}
        onChange={(v) => setFeatureFields(feature.id, { tiltDeg: v })}
      />
      {stored > MAX_TILT_DEG + 1e-9 && (
        <Note kind="warn">
          This item is stored with a lean of {fmt(stored)}°, steeper than the {MAX_TILT_DEG}° that prints cleanly. Moving the slider brings it back to {MAX_TILT_DEG}°.
        </Note>
      )}
    </>
  );
}

function DepthFields({ feature, rowsName, rows }: { feature: HoleArrayFeature | SlotArrayFeature; rowsName: string; rows: number }) {
  return (
    <>
      <SliderField label="Depth" value={feature.depthMm} min={MIN_FEATURE_DEPTH_MM} max={40} fieldMax={150} step={0.5} decimals={1} unit="mm" onChange={(v) => setFeatureFields(feature.id, { depthMm: v })} />
      <Num
        label={`Deeper per ${rowsName}`}
        value={feature.rowDepthStepMm}
        min={-50}
        max={50}
        step={0.5}
        unit="mm"
        hint={rows > 1 ? `Each further ${rowsName} is this much deeper than the one before (negative: shallower), for a stepped rack.` : `Only matters with more than one ${rowsName}.`}
        onChange={(v) => setFeatureFields(feature.id, { rowDepthStepMm: v })}
      />
    </>
  );
}

// ------------------------------------------------------------------------------------------
// The three kinds
// ------------------------------------------------------------------------------------------

function RecessFields({ feature }: { feature: RecessFeature }) {
  const set = (patch: Record<string, unknown>) => setFeatureFields(feature.id, patch);
  const label = feature.use === 'label';
  return (
    <Section title={label ? 'Label spot' : 'Parts tray'}>
      <Segmented<'label' | 'tray'>
        wide
        ariaLabel="What the recess is for"
        value={feature.use}
        onChange={(use) => {
          if (use === feature.use) return;
          // a label spot is shallow, a tray is deep: start from the usual depth of the new use
          set({ use, depthMm: use === 'label' ? 0.6 : Math.max(feature.depthMm, 12) });
        }}
        options={[
          { value: 'label', label: 'Label spot', tip: 'A shallow recess a label sticker sits in' },
          { value: 'tray', label: 'Parts tray', tip: 'A deep recess for loose parts' },
        ]}
      />
      {label && (
        <div className="quick-picks" role="group" aria-label="Label tape width">
          <span className="hint" style={{ margin: 0 }}>
            Label tape
          </span>
          {LABEL_TAPES_MM.map((mm) => {
            const on = Math.abs(feature.heightMm - (mm + TAPE_PLAY_MM)) < 1e-6;
            return (
              <button
                key={mm}
                type="button"
                className={on ? 'chip button on' : 'chip button'}
                aria-pressed={on}
                onClick={() => setFeatureFields(feature.id, { heightMm: mm + TAPE_PLAY_MM, cornerRadiusMm: 1, depthMm: 0.6 }, { coalesceKey: `feature:${feature.id}:tape` })}
              >
                {mm} mm
              </button>
            );
          })}
        </div>
      )}
      <div style={{ marginTop: 6 }}>
        <Num label="Width" value={feature.widthMm} min={2} max={1000} unit="mm" onChange={(v) => set({ widthMm: v })} />
        <Num label="Height" value={feature.heightMm} min={2} max={1000} unit="mm" onChange={(v) => set({ heightMm: v })} />
        <Num label="Corner radius" value={feature.cornerRadiusMm} min={0} max={Math.min(feature.widthMm, feature.heightMm) / 2} unit="mm" onChange={(v) => set({ cornerRadiusMm: v })} />
        <Num
          label="Depth"
          value={feature.depthMm}
          min={MIN_RECESS_DEPTH_MM}
          max={150}
          step={label ? 0.1 : 0.5}
          unit="mm"
          hint={label ? 'Just deep enough for the sticker to sit below the surface (0.4 to 0.8 mm).' : 'Measured down from the top face of the holder.'}
          onChange={(v) => set({ depthMm: v })}
        />
      </div>
    </Section>
  );
}


const DRILL_INDEXES: { label: string; tip: string; from: number; to: number; step: number }[] = [
  { label: '1–10 mm × 0.5', tip: 'A metric drill index: 19 round holes from 1 to 10 mm in 0.5 mm steps', from: 1, to: 10, step: 0.5 },
  { label: '1–13 mm × 0.5', tip: 'A metric drill index: 25 round holes from 1 to 13 mm in 0.5 mm steps', from: 1, to: 13, step: 0.5 },
  { label: '1–6 mm × 0.1', tip: '51 round holes from 1 to 6 mm in 0.1 mm steps', from: 1, to: 6, step: 0.1 },
];

function HoleFields({ feature }: { feature: HoleArrayFeature }) {
  const set = (patch: Record<string, unknown>) => setFeatureFields(feature.id, patch);
  const sizes = feature.sizesMm;
  const allEqual = sizes.every((v) => v === sizes[0]);
  const [mode, setMode] = useState<'one' | 'list'>(allEqual ? 'one' : 'list');
  const [gen, setGen] = useState({ from: 1, to: 10, step: 0.5 });
  const { sizes: generated, truncated } = rangeSizes(gen.from, gen.to, gen.step);
  // at most MAX_FEATURE_CUTS holes in all: the more per row, the fewer rows
  const maxRows = Math.max(1, Math.min(MAX_FEATURE_ROWS, Math.floor(MAX_FEATURE_CUTS / Math.max(1, sizes.length))));
  const sizeName = feature.shape === 'round' ? 'Diameter' : feature.shape === 'hex' ? 'Across flats' : 'Side';
  return (
    <Section title="Holes">
      <div className="field">
        <span className="label">Shape</span>
        <Segmented<HoleArrayFeature['shape']>
          ariaLabel="Hole shape"
          value={feature.shape}
          onChange={(shape) => set({ shape })}
          options={[
            { value: 'round', label: 'Round' },
            { value: 'hex', label: 'Hex' },
            { value: 'square', label: 'Square' },
          ]}
        />
      </div>

      <div style={{ marginTop: 8 }}>
        <Segmented<'one' | 'list'>
          wide
          ariaLabel="How the hole sizes are given"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'one', label: 'One size × count', tip: 'Every hole in a row is the same size' },
            { value: 'list', label: 'List of sizes', tip: 'A different size per hole, left to right (a drill index)' },
          ]}
        />
      </div>
      {mode === 'one' ? (
        <div style={{ marginTop: 6 }}>
          <Num label={sizeName} value={sizes[0] ?? 6} min={0.5} max={200} step={0.5} unit="mm" onChange={(v) => set({ sizesMm: Array(sizes.length).fill(v) })} />
          <Num label="Holes per row" value={sizes.length} min={1} max={MAX_SIZE_LIST} integer onChange={(n) => set({ sizesMm: Array(n).fill(sizes[0] ?? 6) })} />
          {!allEqual && <div className="hint">The holes have different sizes now ({sizes.length} of them). Changing a number here makes them all the same.</div>}
        </div>
      ) : (
        <div style={{ marginTop: 6 }}>
          <label className="hint" style={{ display: 'block', marginBottom: 3 }} htmlFor={`sizes-${feature.id}`}>
            Sizes in mm, left to right ({sizes.length} {sizes.length === 1 ? 'hole' : 'holes'} per row)
          </label>
          <TextField
            id={`sizes-${feature.id}`}
            ariaLabel="Hole sizes"
            maxLength={2000}
            value={sizes.map((v) => fmt(v, 3)).join(', ')}
            onCommit={(text) => {
              const list = parseSizeList(text);
              if (list.length > 0) set({ sizesMm: list });
              else useUi.getState().toast('Type the sizes as numbers with commas between them, for example 2, 2.5, 3.', 'error');
            }}
          />
          <div className="size-gen">
            <span className="hint" style={{ margin: 0 }}>
              From
            </span>
            <NumberField value={gen.from} min={0.5} max={200} step={0.5} decimals={2} ariaLabel="First size" width={54} onChange={(v) => setGen({ ...gen, from: v })} />
            <span className="hint" style={{ margin: 0 }}>
              to
            </span>
            <NumberField value={gen.to} min={0.5} max={200} step={0.5} decimals={2} ariaLabel="Last size" width={54} onChange={(v) => setGen({ ...gen, to: v })} />
            <span className="hint" style={{ margin: 0 }}>
              step
            </span>
            <NumberField value={gen.step} min={0.05} max={50} step={0.1} decimals={2} ariaLabel="Size step" width={54} onChange={(v) => setGen({ ...gen, step: v })} />
            <Button small disabled={generated.length === 0} onClick={() => set({ sizesMm: generated })} tip={generated.length ? `Replace the list with ${generated.length} sizes` : 'Nothing between those two sizes'} tipSide="left">
              Fill
            </Button>
          </div>
          {truncated && (
            <div className="hint">
              That range has more than {MAX_SIZE_LIST} sizes: Fill stops at {fmt(generated[generated.length - 1] ?? gen.from, 3)} mm (at most {MAX_SIZE_LIST} holes per row).
            </div>
          )}
          <div className="quick-picks" role="group" aria-label="Drill index">
            <span className="hint" style={{ margin: 0 }}>
              Drill index
            </span>
            {DRILL_INDEXES.map((d) => (
              <button
                key={d.label}
                type="button"
                className="chip button"
                data-tip={d.tip}
                onClick={() => {
                  setGen({ from: d.from, to: d.to, step: d.step });
                  setFeatureFields(feature.id, { sizesMm: rangeSizes(d.from, d.to, d.step).sizes, shape: 'round', stagger: false }, { coalesceKey: `feature:${feature.id}:index` });
                }}
              >
                {d.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div style={{ marginTop: 8 }}>
        <Num label="Rows" value={feature.rows} min={1} max={maxRows} integer onChange={(v) => set({ rows: v })} />
        {maxRows < MAX_FEATURE_ROWS && feature.rows >= maxRows && (
          <div className="hint">
            At most {MAX_FEATURE_CUTS.toLocaleString('en')} holes in one array: with {sizes.length} per row that is {maxRows} {maxRows === 1 ? 'row' : 'rows'}.
          </div>
        )}
        <Num label="Clearance" value={feature.clearanceMm} min={0} max={10} step={0.05} unit="mm" hint="Added to every size so the items go in and out easily." onChange={(v) => set({ clearanceMm: v })} />
        <Num label="Gap between holes" value={feature.gapMm} min={0} max={100} unit="mm" onChange={(v) => set({ gapMm: v })} />
        <Num label="Gap between rows" value={feature.rowGapMm} min={0} max={100} unit="mm" onChange={(v) => set({ rowGapMm: v })} />
        <CheckField
          label="Stagger every second row"
          checked={feature.stagger}
          disabled={!allEqual || feature.rows < 2}
          onChange={(v) => set({ stagger: v })}
          hint={!allEqual ? 'Only for holes of one size.' : feature.rows < 2 ? 'Needs at least two rows.' : 'Shifts every second row by half a hole (honeycomb): more holes in the same space.'}
        />
      </div>
      <DepthFields feature={feature} rowsName="row" rows={feature.rows} />
      <LeanField feature={feature} />
    </Section>
  );
}

function SlotFields({ feature }: { feature: SlotArrayFeature }) {
  const set = (patch: Record<string, unknown>) => setFeatureFields(feature.id, patch);
  return (
    <Section title="Slots">
      <Num label="Number of slots" value={feature.count} min={1} max={200} integer onChange={(v) => set({ count: v })} />
      <Num label="Slot length" value={feature.slotLengthMm} min={1} max={1000} unit="mm" hint="Length and width include the play: make them a little bigger than what goes in." onChange={(v) => set({ slotLengthMm: v })} />
      <Num label="Slot width" value={feature.slotWidthMm} min={0.4} max={200} step={0.1} unit="mm" onChange={(v) => set({ slotWidthMm: v })} />
      <Num label="End radius" value={feature.endRadiusMm} min={0} max={Math.min(feature.slotWidthMm, feature.slotLengthMm) / 2} step={0.1} unit="mm" hint="0 = square ends; half the width = fully rounded." onChange={(v) => set({ endRadiusMm: v })} />
      <Num label="Gap between slots" value={feature.gapMm} min={0} max={100} unit="mm" onChange={(v) => set({ gapMm: v })} />
      <DepthFields feature={feature} rowsName="slot" rows={feature.count} />
      <LeanField feature={feature} />
    </Section>
  );
}

// ------------------------------------------------------------------------------------------
// Attaching, position
// ------------------------------------------------------------------------------------------

function AttachSection({ feature }: { feature: Feature }) {
  const tools = useProjectStore((s) => s.project.tools);
  const parent = feature.parentToolId ? tools.find((t) => t.id === feature.parentToolId) ?? null : null;
  const placed = tools.filter((t) => t.placement || t.id === feature.parentToolId);
  return (
    <Section title="Attached to">
      <div className="field">
        <Icon name={parent ? 'link' : 'unlink'} />
        <select
          className="select"
          style={{ flex: 1, minWidth: 0 }}
          aria-label="Attached to"
          value={feature.parentToolId ?? ''}
          onChange={(e) => {
            const id = e.target.value;
            if (!id) detachFeature(feature.id);
            else if (!attachFeature(feature.id, id)) useUi.getState().toast('Place that tool on the bin first: a tool in the tray has nothing to attach to.', 'error');
          }}
        >
          <option value="">Nothing: free on the bin</option>
          {placed.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
              {t.placement ? '' : ' (in the tray)'}
            </option>
          ))}
        </select>
      </div>
      <div className="hint">
        {parent
          ? `It moves, turns and flips with "${parent.name}", is deleted or duplicated with it, and is saved with it in the tool vault. Attaching or detaching never moves it.`
          : placed.length > 0
            ? 'Attach it to a tool and it moves, turns and flips with that tool, and is saved with it in the tool vault. It stays where it is.'
            : 'There is no tool on the bin to attach it to.'}
      </div>
      {parent && (
        <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
          <Button small icon="unlink" onClick={() => detachFeature(feature.id)}>
            Detach
          </Button>
          <Button small onClick={() => useUi.getState().selectTool(parent.id)}>
            Select the tool
          </Button>
        </div>
      )}
    </Section>
  );
}

function PositionSection({ feature }: { feature: Feature }) {
  const tools = useProjectStore((s) => s.project.tools);
  const binW = useProjectStore((s) => s.project.bin.unitsX * 42);
  const binH = useProjectStore((s) => s.project.bin.unitsY * 42);
  const at = featureBinPosition(feature, tools);
  const item = { kind: 'feature' as const, id: feature.id };
  const attached = !!feature.parentToolId;
  const flipped = parentIsFlipped(feature, tools);
  return (
    <Section title="Position on the bin">
      {at ? (
        <>
          <div className="field">
            <span className="label">X / Y</span>
            <NumberField value={at.x} min={-PLACEMENT_MARGIN_MM} max={binW + PLACEMENT_MARGIN_MM} step={1} decimals={2} unit="mm" ariaLabel="X position" onChange={(v) => setFeatureBinPosition(feature.id, { x: v, y: at.y }, { coalesceKey: `feature:${feature.id}:x` })} />
            <NumberField value={at.y} min={-PLACEMENT_MARGIN_MM} max={binH + PLACEMENT_MARGIN_MM} step={1} decimals={2} unit="mm" ariaLabel="Y position" onChange={(v) => setFeatureBinPosition(feature.id, { x: at.x, y: v }, { coalesceKey: `feature:${feature.id}:y` })} />
          </div>
          <div className="field">
            <span className="label">{attached ? 'Rotation on its tool' : 'Rotation'}</span>
            <IconButton icon="rotate" tip={QUARTER_TURN_TIP} tipSide="left" small onClick={(e) => rotateQuarter(item, e.shiftKey)} />
            <NumberField value={feature.rotationDeg} min={-360} max={360} step={1} decimals={1} unit="°" ariaLabel="Rotation" onChange={(v) => setItemRotation(item, normalizeAngleDeg(v))} />
          </div>
          <div className="rot-fine">
            <button type="button" className="btn small" aria-label="Turn 1 degree clockwise" data-tip="1° clockwise (key ]) · Shift: 0.1°" data-tip-side="right" onClick={(e) => rotateItem(item, e.shiftKey ? -0.1 : -1)}>
              ↻ 1°
            </button>
            <input
              type="range"
              min={-180}
              max={180}
              step={1}
              value={Math.round(feature.rotationDeg)}
              aria-label="Rotation across the full turn"
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) setItemRotation(item, v);
              }}
            />
            <button type="button" className="btn small" aria-label="Turn 1 degree counter-clockwise" data-tip="1° counter-clockwise (key [) · Shift: 0.1°" data-tip-side="left" onClick={(e) => rotateItem(item, e.shiftKey ? 0.1 : 1)}>
              ↺ 1°
            </button>
          </div>
          <div className="hint">
            Drag it on the bin to move it, and the handle above it to turn it. Arrow keys nudge by 1 mm (Shift: 0.1 mm).
            {attached && flipped ? ' Its tool is flipped over, so the angle here counts the other way round.' : ''}
          </div>
        </>
      ) : (
        <div className="empty">Its tool is in the tray, so it is not on the bin either. It comes back with the tool.</div>
      )}
    </Section>
  );
}

// ------------------------------------------------------------------------------------------

export function FeatureInspector({ feature }: { feature: Feature }) {
  const tools = useProjectStore((s) => s.project.tools);
  const preset = 'presetId' in feature && feature.presetId ? featurePresetById(feature.presetId) : undefined;
  const size = useMemo(() => featureFootprintSize(feature), [feature]);
  const cuts = featureBinGeom(feature, tools).cuts.length;
  const firstHole = feature.kind === 'holes' ? (feature.sizesMm[0] ?? 6) : 0;
  return (
    <>
      <Section
        title={featureKindName(feature)}
        actions={
          <>
            <IconButton icon="copy" tip="Duplicate (Ctrl/⌘ D)" tipSide="left" small onClick={() => duplicateFeature(feature.id)} />
            <IconButton icon="trash" tip="Delete (Del)" tipSide="left" small onClick={() => deleteFeature(feature.id)} />
          </>
        }
      >
        <TextField ariaLabel="Name" value={feature.name} onCommit={(v) => renameFeature(feature.id, v)} />
        {preset && (
          <div className="hint">
            Started from the preset "{preset.label}".
            {preset.approximate && (
              <>
                {' '}
                <span className="chip approx">
                  <Icon name="ruler" /> approximate: check with calipers
                </span>
              </>
            )}
          </div>
        )}
      </Section>

      {feature.kind === 'recess' ? <RecessFields feature={feature} /> : feature.kind === 'holes' ? <HoleFields key={feature.id} feature={feature} /> : <SlotFields feature={feature} />}

      <Section title="Result">
        <dl className="facts">
          <dt>Overall footprint</dt>
          <dd>
            {fmt(size.w)} × {fmt(size.h)} mm
          </dd>
          {feature.kind !== 'recess' && (
            <>
              <dt>{feature.kind === 'holes' ? 'Holes' : 'Slots'}</dt>
              <dd>{feature.kind === 'holes' ? `${feature.sizesMm.length} × ${feature.rows} = ${feature.sizesMm.length * feature.rows}` : feature.count}</dd>
            </>
          )}
        </dl>
        {feature.kind !== 'recess' && (
          <>
            <SideSketch
              depthMm={feature.depthMm}
              tiltDeg={feature.tiltDeg}
              mouthMm={feature.kind === 'holes' ? firstHole + feature.clearanceMm : feature.slotWidthMm}
              itemMm={feature.kind === 'holes' ? firstHole : Math.max(0.2, feature.slotWidthMm - 0.3)}
            />
            <div className="hint">
              Side view of one {feature.kind === 'holes' ? 'hole' : 'slot'} with what stands in it.
              {feature.tiltDeg > 0 ? ' Right here is the way the blue arrow points on the bin.' : ''}
            </div>
          </>
        )}
        {cuts === 0 && feature.parentToolId && <div className="hint">Not on the bin right now: its tool is in the tray.</div>}
      </Section>

      <AttachSection feature={feature} />
      <PositionSection feature={feature} />
    </>
  );
}
