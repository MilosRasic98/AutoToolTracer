/**
 * "Add" in the workbench toolbar: label spots, parts trays, hole and slot arrays (from a preset
 * or plain), and in a drawer project regular bins and empty areas (drawn over grid cells).
 */
import { useMemo, useRef, useState } from 'react';
import { FEATURE_PRESETS, type FeaturePreset } from '@/core/featurePresets';
import type { Feature } from '@/core/types';
import { addFeature, addFeatureFromPreset, blankFeature } from '@/state/features';
import { useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';
import { Dialog } from '../components/controls';
import { Icon } from '../components/icons';
import { useDismiss } from '../hooks';

export function AddMenu() {
  const drawer = useProjectStore((s) => s.project.kind === 'drawer');
  const regionDraw = useUi((s) => s.regionDraw);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, open, () => setOpen(false));
  const ui = useUi.getState();
  const item = (icon: string, label: string, hint: string, fn: () => void) => (
    <button
      type="button"
      role="menuitem"
      onClick={() => {
        setOpen(false);
        fn();
      }}
    >
      <Icon name={icon} />
      <span>
        {label}
        <small>{hint}</small>
      </span>
    </button>
  );
  /** The region tool draws on the 2D canvas: make sure it is showing. */
  const draw = (kind: 'bin' | 'empty') => ui.set({ regionDraw: kind, workbenchMode: useUi.getState().workbenchMode === '3d' ? 'split' : useUi.getState().workbenchMode });
  return (
    <div style={{ position: 'relative' }} ref={ref}>
      <button type="button" className={regionDraw ? 'btn small primary' : 'btn small'} aria-haspopup="menu" aria-expanded={open} data-tip={open ? undefined : 'Add a label spot, a tray, holes for bits or drills, slots, a regular bin…'} onClick={() => setOpen((o) => !o)}>
        <Icon name="plus" />
        Add
      </button>
      {open && (
        <div className="popover menu add-menu" role="menu" style={{ right: 'auto', left: 0 }}>
          {item('tag', 'Label spot', 'A shallow recess for a label sticker', () => addFeature(blankFeature('label')))}
          {item('trayBox', 'Parts tray', 'A deep recess for loose parts', () => addFeature(blankFeature('tray')))}
          {item('holes', 'Bit / drill holes…', 'Rows of holes: bits, drills, batteries, pens', () => ui.set({ presetPicker: 'holes' }))}
          {item('slots', 'Slots…', 'Parallel slots: cards, blades, files', () => ui.set({ presetPicker: 'slots' }))}
          {drawer && (
            <>
              <div className="menu-sep" />
              {item('binGrid', 'Regular bin', 'Drag over grid cells: an open bin with compartments', () => draw('bin'))}
              {item('emptyArea', 'Empty area', 'Drag over grid cells: nothing is printed there', () => draw('empty'))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------
// Preset picker
// ------------------------------------------------------------------------------------------

interface PresetRow {
  preset: FeaturePreset;
  made: Feature;
  search: string;
  summary: string;
}

const fmt = (v: number): string => String(+v.toFixed(2));

function summaryOf(f: Feature): string {
  if (f.kind === 'holes') {
    const n = f.sizesMm.length * f.rows;
    const lo = Math.min(...f.sizesMm);
    const hi = Math.max(...f.sizesMm);
    const shape = f.shape === 'hex' ? 'hex' : f.shape === 'square' ? 'square' : 'round';
    return `${n} ${shape} ${n === 1 ? 'hole' : 'holes'} · ${lo === hi ? `${fmt(lo)} mm` : `${fmt(lo)} to ${fmt(hi)} mm`} · ${fmt(f.depthMm)} mm deep${f.tiltDeg > 0 ? ` · leaning ${fmt(f.tiltDeg)}°` : ''}`;
  }
  if (f.kind === 'slots') {
    return `${f.count} ${f.count === 1 ? 'slot' : 'slots'} · ${fmt(f.slotLengthMm)} × ${fmt(f.slotWidthMm)} mm · ${fmt(f.depthMm)} mm deep${f.tiltDeg > 0 ? ` · leaning ${fmt(f.tiltDeg)}°` : ''}`;
  }
  return `${fmt(f.widthMm)} × ${fmt(f.heightMm)} mm · ${fmt(f.depthMm)} mm deep`;
}

let rowsCache: PresetRow[] | null = null;
function presetRows(): PresetRow[] {
  rowsCache ??= FEATURE_PRESETS.map((preset) => {
    const made = preset.make();
    return { preset, made, summary: summaryOf(made), search: `${preset.label} ${preset.description} ${preset.group}`.toLowerCase() };
  });
  return rowsCache;
}

/**
 * Choose what to add: the ready-made presets of the kind (grouped, searchable), or a plain one to
 * set up by hand. Presets whose sizes vary by product say so, where it cannot be missed.
 */
export function PresetPicker({ kind }: { kind: 'holes' | 'slots' }) {
  const [text, setText] = useState('');
  const close = () => useUi.getState().set({ presetPicker: null });
  const groups = useMemo(() => {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = presetRows().filter((r) => r.made.kind === kind && words.every((w) => r.search.includes(w)));
    const out: { group: string; rows: PresetRow[] }[] = [];
    for (const r of rows) {
      const g = out.find((x) => x.group === r.preset.group);
      if (g) g.rows.push(r);
      else out.push({ group: r.preset.group, rows: [r] });
    }
    return out;
  }, [text, kind]);
  const total = groups.reduce((n, g) => n + g.rows.length, 0);
  const noun = kind === 'holes' ? 'holes' : 'slots';
  return (
    <Dialog title={kind === 'holes' ? 'Add bit / drill holes' : 'Add slots'} onClose={close}>
      <div className="dialog-body preset-picker">
        <span className="search-field">
          <Icon name="search" />
          <input className="input" type="search" autoFocus aria-label="Search the presets" placeholder={kind === 'holes' ? 'Search: hex bits, drills, AA, pens…' : 'Search: SD cards, blades, coin cells…'} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key !== 'Escape' && e.stopPropagation()} />
        </span>
        <button
          type="button"
          className="preset-row custom"
          onClick={() => {
            addFeature(blankFeature(kind));
            close();
          }}
        >
          <Icon name="pencil" />
          <span className="preset-text">
            <strong>Custom {noun}</strong>
            <span>Start from a plain {kind === 'holes' ? 'row of holes' : 'set of slots'} and set every size yourself.</span>
          </span>
        </button>
        {groups.map((g) => (
          <div key={g.group} className="preset-group">
            <h3 className="section-title">{g.group}</h3>
            {g.rows.map(({ preset, summary }) => (
              <button
                type="button"
                key={preset.id}
                className="preset-row"
                data-preset={preset.id}
                onClick={() => {
                  addFeatureFromPreset(preset.id);
                  close();
                }}
              >
                <Icon name={kind} />
                <span className="preset-text">
                  <strong>
                    {preset.label}
                    {preset.approximate && (
                      <span className="chip approx">
                        <Icon name="ruler" /> approximate: check with calipers
                      </span>
                    )}
                  </strong>
                  <span>{preset.description}</span>
                  <span className="num">{summary}</span>
                </span>
              </button>
            ))}
          </div>
        ))}
        {total === 0 && <div className="empty">No preset matches "{text}". "Custom {noun}" above starts from a plain one.</div>}
        <div className="hint">Every size can be changed afterwards. The new item appears on a free spot of the bin, selected.</div>
      </div>
    </Dialog>
  );
}
