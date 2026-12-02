/** Inspector for the selected tool: pocket shape, position, finger cutouts, outline editing. */
import { useEffect, useState } from 'react';
import { normalizeAngleDeg } from '@/core/geometry2d';
import type { Feature, FingerCutout, ToolItem } from '@/core/types';
import {
  POCKET_DEPTH_MAX_MM,
  PLACEMENT_MARGIN_MM,
  addFingerCutout,
  autoAlignTool,
  deleteFingerCutout,
  deleteTool,
  duplicateTool,
  flipTool,
  makeToolSettingsProjectDefaults,
  patchFingerCutout,
  patchOutlineParams,
  patchTool,
  placeTool,
  renameTool,
  resetOutline,
  resetToolSettings,
  setRealSpan,
  setSizeCorrection,
  setUseProjectDefaults,
  suggestCutoutsFor,
  unplaceTool,
} from '@/state/actions';
import { attachedFeatures } from '@/state/featureGeometry';
import { addLabelForTool, attachFeature, deleteFeature, detachFeature } from '@/state/features';
import { QUARTER_TURN_TIP, rotateItem, rotateQuarter, setItemRotation } from '@/state/items';
import { SIZE_CORRECTION_MAX, SIZE_CORRECTION_MIN, clampSizeCorrection, measuredSpanMm, outlineSpan } from '@/state/toolGeometry';
import { useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';
import { useVault } from '@/state/vault';
import { saveToolToVault, setVaultVerified, updateVaultEntryFromTool, vaultLink, vaultTry } from '@/state/vaultActions';
import { Button, CheckField, IconButton, Note, NumberField, Section, SliderField, Switch } from '../components/controls';
import { Icon } from '../components/icons';
import { OutlineParamsFields } from '../project/SettingsFields';
import { featureIcon, featureKindName } from './FeatureInspector';

function NameField({ tool }: { tool: ToolItem }) {
  const [text, setText] = useState(tool.name);
  useEffect(() => setText(tool.name), [tool.name, tool.id]);
  return (
    <input
      className="input"
      aria-label="Tool name"
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        renameTool(tool.id, e.target.value);
      }}
      onBlur={() => setText(tool.name)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter' || e.key === 'Escape') (e.target as HTMLInputElement).blur();
      }}
    />
  );
}

function cutoutLabel(c: FingerCutout): string {
  return c.shape === 'circle'
    ? `Circle ⌀ ${+c.diameterMm.toFixed(1)} mm`
    : `Slot ${+c.diameterMm.toFixed(1)} × ${+Math.max(c.lengthMm, c.diameterMm).toFixed(1)} mm`;
}

function CutoutEditor({ tool, cutout }: { tool: ToolItem; cutout: FingerCutout }) {
  const custom = cutout.depthMm !== null;
  return (
    <div style={{ padding: '6px 0 4px 24px' }}>
      <SliderField
        label={cutout.shape === 'circle' ? 'Diameter' : 'Width'}
        value={cutout.diameterMm}
        min={4}
        max={50}
        fieldMax={120}
        step={0.5}
        decimals={1}
        unit="mm"
        onChange={(v) => patchFingerCutout(tool.id, cutout.id, { diameterMm: v })}
      />
      {cutout.shape === 'slot' && (
        <>
          <SliderField
            label="Length"
            value={Math.max(cutout.lengthMm, cutout.diameterMm)}
            min={cutout.diameterMm}
            max={200}
            fieldMax={400}
            step={1}
            decimals={1}
            unit="mm"
            onChange={(v) => patchFingerCutout(tool.id, cutout.id, { lengthMm: v })}
          />
          <div className="field" style={{ marginTop: 6 }}>
            <span className="label">Angle on the tool</span>
            <NumberField
              value={cutout.rotationDeg}
              min={-180}
              max={180}
              step={5}
              decimals={1}
              unit="°"
              ariaLabel="Slot angle"
              onChange={(v) => patchFingerCutout(tool.id, cutout.id, { rotationDeg: normalizeAngleDeg(v) })}
            />
          </div>
        </>
      )}
      <div className="field" style={{ marginTop: 6 }}>
        <span className="label">Same depth as the pocket</span>
        <Switch
          label="Same depth as the pocket"
          checked={!custom}
          onChange={(same) => patchFingerCutout(tool.id, cutout.id, { depthMm: same ? null : tool.pocketDepthMm })}
        />
      </div>
      {custom && (
        <div className="field">
          <span className="label">Cutout depth</span>
          <NumberField
            value={cutout.depthMm ?? tool.pocketDepthMm}
            min={0.5}
            max={150}
            step={0.5}
            decimals={1}
            unit="mm"
            ariaLabel="Cutout depth"
            onChange={(v) => patchFingerCutout(tool.id, cutout.id, { depthMm: v })}
          />
        </div>
      )}
    </div>
  );
}

/**
 * "Size check": pin the tool's true size. A close-up photo shows anything that stands above the
 * table slightly too big, and one coin cannot correct that; the user measures the longest
 * dimension with calipers and types it in.
 */
function SizeCheck({ tool }: { tool: ToolItem }) {
  const measured = measuredSpanMm(tool);
  const span = outlineSpan(tool.outline);
  const k = clampSizeCorrection(tool.sizeCorrection);
  const corrected = Math.abs(k - 1) > 1e-6;
  const show = (on: boolean) => {
    const ui = useUi.getState();
    if (on) ui.set({ spanToolId: tool.id });
    else if (ui.spanToolId === tool.id) ui.set({ spanToolId: null });
  };
  // Stop drawing the span when the inspector moves on to another tool.
  useEffect(() => () => show(false), [tool.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (measured === null || !span) return null;
  const lo = measured * SIZE_CORRECTION_MIN;
  const hi = measured * SIZE_CORRECTION_MAX;
  const pct = (k - 1) * 100;
  return (
    <Section
      title="Size check"
      actions={
        <Button small icon="reset" disabled={!corrected} onClick={() => setSizeCorrection(tool.id, 1)} tipSide="left" tip="Back to the size measured in the photo">
          Reset
        </Button>
      }
    >
      <div
        onMouseEnter={() => show(true)}
        onMouseLeave={(e) => {
          if (!e.currentTarget.contains(document.activeElement)) show(false);
        }}
        onFocus={() => show(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) show(false);
        }}
      >
        <dl className="facts">
          <dt>{tool.imageId ? 'Longest dimension as saved in the vault' : 'Longest dimension in the photo'}</dt>
          <dd>{measured.toFixed(1)} mm</dd>
        </dl>
        <div className="field" style={{ marginTop: 6 }}>
          <span className="label">Real longest dimension</span>
          <NumberField
            value={span.lengthMm}
            min={Math.ceil(lo * 10) / 10}
            max={Math.floor(hi * 10) / 10}
            step={0.5}
            decimals={1}
            unit="mm"
            ariaLabel="Real longest dimension"
            onChange={(v) => setRealSpan(tool.id, v)}
          />
        </div>
        <div className="hint num">
          {corrected
            ? `Scaled to ${(k * 100).toFixed(1)}% of the photo size (${pct > 0 ? '+' : '−'}${Math.abs(pct).toFixed(1)}%). The pocket, the cutouts and the photo cut-out all follow.`
            : 'Tools photographed from close up look slightly bigger than they are. Measure the longest dimension with calipers (hover here to see where on the bin) and type it in.'}
        </div>
        {!tool.placement && <div className="hint">Place the tool on the bin to see the measured line.</div>}
      </div>
    </Section>
  );
}

/**
 * The tool vault from the tool's side: save it for other projects, bring its entry up to date,
 * and mark the fit as verified once the print has been checked.
 */
function VaultSection({ tool }: { tool: ToolItem }) {
  const entries = useVault((s) => s.entries);
  const ready = useVault((s) => s.ready);
  const features = useProjectStore((s) => s.project.features);
  const [busy, setBusy] = useState<string | null>(null);
  // what is attached to the tool is part of what the vault keeps
  const link = vaultLink(tool, entries, features);
  const toast = useUi.getState().toast;
  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    await fn();
    setBusy(null);
  };
  const save = () =>
    run('Saving…', async () => {
      const id = await vaultTry('The tool could not be saved to the vault', () => saveToolToVault(tool.id));
      if (id) toast(`"${tool.name}" is in the tool vault.`);
    });
  const update = () =>
    run('Updating…', async () => {
      const res = await vaultTry('The vault entry could not be updated', () => updateVaultEntryFromTool(tool.id));
      if (res) toast(res.clearedVerified ? 'Vault entry updated. "Verified fit" was cleared because the pocket changed.' : 'Vault entry updated.');
    });
  return (
    <Section
      title="Tool vault"
      actions={<IconButton icon="vault" tip="Open the tool vault" tipSide="left" small onClick={() => useUi.getState().set({ vaultOpen: true })} />}
    >
      {!ready ? (
        <div className="empty">
          <span className="spinner" style={{ display: 'inline-block', verticalAlign: -3, marginRight: 6 }} />
          Reading the vault…
        </div>
      ) : link.state === 'none' ? (
        <>
          <Button small icon="vault" onClick={() => void save()} disabled={!!busy}>
            {busy ?? 'Save to vault'}
          </Button>
          <div className="hint">
            {tool.vaultId
              ? 'Its vault entry is not in this browser any more. Saving makes a new one.'
              : 'Keeps this tool (shape, pocket settings, photo cut-out, and its label or whatever else is attached to it) so you can load it into other projects without scanning it again.'}
          </div>
        </>
      ) : (
        <>
          <div className={link.state === 'changed' ? 'vault-status changed' : 'vault-status'}>
            <Icon name={link.state === 'changed' ? 'info' : 'check'} />
            <div>
              {link.state === 'changed' ? 'Changed since it was saved as ' : 'In the vault as '}
              <strong>{link.entry.name}</strong>.
            </div>
          </div>
          {link.state === 'changed' && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
              <Button small variant="primary" icon="upload" onClick={() => void update()} disabled={!!busy}>
                {busy ?? 'Update vault entry'}
              </Button>
              <Button small icon="plus" onClick={() => void save()} disabled={!!busy} tip="Keep the old entry and save this as another one">
                Save as new
              </Button>
            </div>
          )}
          <div style={{ marginTop: 8 }}>
            <CheckField
              label="Verified fit"
              checked={link.entry.verified}
              disabled={!!busy}
              onChange={(v) => void vaultTry('The vault entry could not be changed', () => setVaultVerified(link.entry.id, v))}
              hint={
                link.state === 'changed' && link.entry.verified
                  ? 'The verified print was of the saved version, not of the tool as it is now.'
                  : 'Tick once you have printed this pocket and the tool fits.'
              }
            />
          </div>
        </>
      )}
    </Section>
  );
}

/**
 * What belongs to the tool besides its pocket: its label spot, and any tray, holes or slots the
 * user attached. They move, turn and flip with the tool and go into the vault with it.
 */
function AttachedSection({ tool }: { tool: ToolItem }) {
  const features = useProjectStore((s) => s.project.features);
  const mine = attachedFeatures(features, tool.id);
  const free = features.filter((f) => !f.parentToolId);
  const placed = !!tool.placement;
  const hasLabel = mine.some((f) => f.kind === 'recess' && f.use === 'label');
  const select = (f: Feature) => useUi.getState().select({ kind: 'feature', id: f.id });
  return (
    <Section title="Label and attached items">
      <Button small icon="tag" disabled={!placed} onClick={() => addLabelForTool(tool.id)} tip={placed ? 'A shallow recess for a label sticker, just below the tool' : 'Place the tool on the bin first'}>
        {hasLabel ? 'Add another label for this tool' : 'Add a label for this tool'}
      </Button>
      {mine.length > 0 && (
        <ul className="list attached-list" style={{ marginTop: 8 }}>
          {mine.map((f) => (
            <li key={f.id}>
              <div className="row-item" onClick={() => select(f)} title="Select it to change its size or move it">
                <Icon name={featureIcon(f)} />
                <div className="meta">
                  <div className="name">{f.name}</div>
                  <div className="sub">{featureKindName(f)}</div>
                </div>
                {/* the buttons act on the item; the click must not also select it through the row */}
                <div className="actions open" onClick={(e) => e.stopPropagation()}>
                  <IconButton icon="unlink" tip="Detach: it stays where it is, as a free item" tipSide="left" small onClick={() => detachFeature(f.id)} />
                  <IconButton icon="trash" tip="Delete" tipSide="left" small onClick={() => deleteFeature(f.id)} />
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      {placed && free.length > 0 && (
        <div className="field" style={{ marginTop: 8 }}>
          <span className="label">Attach to this tool</span>
          <select
            className="select"
            style={{ maxWidth: 150 }}
            aria-label="Attach an item to this tool"
            value=""
            onChange={(e) => {
              if (e.target.value) attachFeature(e.target.value, tool.id);
            }}
          >
            <option value="">Choose…</option>
            {free.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="hint">
        {mine.length > 0
          ? 'These move, turn and flip with the tool, are duplicated and deleted with it, and are saved with it in the tool vault.'
          : 'A label, a tray, holes or slots attached to the tool move, turn and flip with it, and are saved with it in the tool vault. Attaching never moves the item.'}
      </div>
    </Section>
  );
}

/** Rotation: quarter turn, flip, the exact angle, fine nudges and a slider across the full turn. */
function RotationControls({ tool }: { tool: ToolItem }) {
  const pl = tool.placement;
  if (!pl) return null;
  const ref = { kind: 'tool' as const, id: tool.id };
  return (
    <>
      <div className="field">
        <span className="label">Rotation</span>
        <IconButton icon="rotate" tip={QUARTER_TURN_TIP} tipSide="left" small onClick={(e) => rotateQuarter(ref, e.shiftKey)} />
        <IconButton icon="flip" tip="Flip over (F)" tipSide="left" small active={pl.flipped} onClick={() => flipTool(tool.id)} />
        <NumberField
          value={pl.rotationDeg}
          min={-360}
          max={360}
          step={1}
          decimals={1}
          unit="°"
          ariaLabel="Rotation"
          onChange={(v) => setItemRotation(ref, normalizeAngleDeg(v))}
        />
      </div>
      <div className="rot-fine">
        <button
          type="button"
          className="btn small"
          aria-label="Turn 1 degree clockwise"
          data-tip="1° clockwise (key ]) · Shift: 0.1°"
          data-tip-side="right"
          onClick={(e) => rotateItem(ref, e.shiftKey ? -0.1 : -1)}
        >
          ↻ 1°
        </button>
        <input
          type="range"
          min={-180}
          max={180}
          step={1}
          value={Math.round(pl.rotationDeg)}
          aria-label="Rotation across the full turn"
          onChange={(e) => {
            const v = Number(e.target.value);
            if (Number.isFinite(v)) setItemRotation(ref, v);
          }}
        />
        <button
          type="button"
          className="btn small"
          aria-label="Turn 1 degree counter-clockwise"
          data-tip="1° counter-clockwise (key [) · Shift: 0.1°"
          data-tip-side="left"
          onClick={(e) => rotateItem(ref, e.shiftKey ? 0.1 : 1)}
        >
          ↺ 1°
        </button>
      </div>
      <div className="hint">Drag the handle above the tool to turn it; the snap step is in the toolbar (hold Alt to turn freely).</div>
    </>
  );
}

export function ToolInspector({ tool }: { tool: ToolItem }) {
  const selectedCutoutId = useUi((s) => s.selectedCutoutId);
  const editOutlineToolId = useUi((s) => s.editOutlineToolId);
  const binW = useProjectStore((s) => s.project.bin.unitsX * 42);
  const binH = useProjectStore((s) => s.project.bin.unitsY * 42);
  const projectName = useProjectStore((s) => s.project.name);
  const op = tool.outlineParams;
  const pl = tool.placement;
  const inherits = tool.useProjectDefaults !== false;
  const fromVault = !!tool.imageId;
  const coalesce = (k: string) => ({ coalesceKey: `tool:${tool.id}:${k}` });

  return (
    <>
      <Section
        title="Tool"
        actions={
          <>
            <IconButton icon="copy" tip="Duplicate (Ctrl/⌘ D)" tipSide="left" small onClick={() => duplicateTool(tool.id)} />
            <IconButton icon="trash" tip="Delete tool" tipSide="left" small onClick={() => deleteTool(tool.id)} />
          </>
        }
      >
        <NameField tool={tool} />
        {tool.detached && (
          <div style={{ marginTop: 8 }}>
            <Note kind="warn">
              The last detection no longer finds this tool in its photo. Its outline is the last known one.
            </Note>
          </div>
        )}
      </Section>

      <SizeCheck tool={tool} />

      <Section title="Pocket">
        <SliderField
          label="Pocket depth"
          value={tool.pocketDepthMm}
          min={1}
          max={40}
          fieldMax={POCKET_DEPTH_MAX_MM}
          step={0.5}
          decimals={1}
          unit="mm"
          hint="How deep the tool sinks into the holder. Usually the tool's thickness; a little less leaves it proud and easier to grab."
          onChange={(v) => patchTool(tool.id, (t) => void (t.pocketDepthMm = v), coalesce('depth'))}
        />
        <div className={inherits ? 'inherit-box on' : 'inherit-box'}>
          <CheckField
            label="Use project settings"
            checked={inherits}
            onChange={(v) => setUseProjectDefaults(tool.id, v)}
            hint={
              inherits ? (
                <>
                  The shape settings below are those of "{projectName}".{' '}
                  <button type="button" className="linklike" onClick={() => useUi.getState().set({ inspectorPanel: 'project' })}>
                    Open project settings
                  </button>{' '}
                  to change them for every tool, or untick to give this tool its own.
                </>
              ) : (
                'This tool has its own shape settings. Tick to snap back to the project\'s.'
              )
            }
          />
        </div>
        <OutlineParamsFields value={op} disabled={inherits} onChange={(patch) => patchOutlineParams(tool.id, patch)} />
      </Section>

      <Section
        title="Finger cutouts"
        actions={
          <>
            <IconButton icon="circle" tip="Add a round cutout" tipSide="left" small onClick={() => addFingerCutout(tool.id, 'circle')} />
            <IconButton icon="slot" tip="Add a slot" tipSide="left" small onClick={() => addFingerCutout(tool.id, 'slot')} />
            <IconButton icon="wand" tip="Replace with the suggested cutout" tipSide="left" small onClick={() => suggestCutoutsFor(tool.id)} />
          </>
        }
      >
        {tool.fingerCutouts.length === 0 && (
          <div className="empty">None. Without one the tool sits flush and is hard to pick up: add a slot across it.</div>
        )}
        <ul className="list">
          {tool.fingerCutouts.map((c) => {
            const active = c.id === selectedCutoutId;
            return (
              <li key={c.id}>
                <div
                  className={active ? 'row-item selected' : 'row-item'}
                  style={{ minHeight: 30 }}
                  onClick={() => useUi.getState().set({ selectedCutoutId: active ? null : c.id })}
                >
                  <Icon name={c.shape === 'circle' ? 'circle' : 'slot'} />
                  <div className="meta">
                    <div className="name num">{cutoutLabel(c)}</div>
                  </div>
                  <div className="actions open">
                    <IconButton icon="trash" tip="Delete cutout" tipSide="left" small onClick={() => deleteFingerCutout(tool.id, c.id)} />
                  </div>
                </div>
                {active && <CutoutEditor tool={tool} cutout={c} />}
              </li>
            );
          })}
        </ul>
        {tool.fingerCutouts.length > 0 && (
          <div className="hint">Select a cutout, then drag its handles on the bin: centre moves, rim resizes, slot ends stretch and turn.</div>
        )}
      </Section>

      <AttachedSection tool={tool} />

      <Section title="Position on the bin">
        {pl ? (
          <>
            <div className="field">
              <span className="label">X / Y</span>
              <NumberField
                value={pl.x}
                min={-PLACEMENT_MARGIN_MM}
                max={binW + PLACEMENT_MARGIN_MM}
                step={1}
                decimals={2}
                unit="mm"
                ariaLabel="X position"
                onChange={(v) => patchTool(tool.id, (t) => void (t.placement && (t.placement.x = v)), coalesce('x'))}
              />
              <NumberField
                value={pl.y}
                min={-PLACEMENT_MARGIN_MM}
                max={binH + PLACEMENT_MARGIN_MM}
                step={1}
                decimals={2}
                unit="mm"
                ariaLabel="Y position"
                onChange={(v) => patchTool(tool.id, (t) => void (t.placement && (t.placement.y = v)), coalesce('y'))}
              />
            </div>
            <RotationControls tool={tool} />
            <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
              <Button small icon="align" onClick={() => autoAlignTool(tool.id)} tip="Turn the tool parallel to the grid">
                Auto-align
              </Button>
              <Button small icon="tray" onClick={() => unplaceTool(tool.id)} tip="Move back to the tray (Delete)">
                Take off the bin
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="empty">This tool is in the tray, not on the bin.</div>
            <Button small icon="plus" onClick={() => placeTool(tool.id)}>
              Place on the bin
            </Button>
          </>
        )}
      </Section>

      <Section title="Outline">
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <Button
            small
            icon="nodes"
            disabled={!pl}
            variant={editOutlineToolId === tool.id ? 'primary' : undefined}
            onClick={() => useUi.getState().set({ editOutlineToolId: editOutlineToolId === tool.id ? null : tool.id, selectedCutoutId: null })}
            tip={pl ? 'Drag the points of the traced outline' : 'Place the tool on the bin first'}
          >
            {editOutlineToolId === tool.id ? 'Done editing' : 'Edit outline'}
          </Button>
          {tool.manualOutline && !fromVault && (
            <Button small icon="reset" onClick={() => resetOutline(tool.id)} tip="Use the detected outline again">
              Reset outline
            </Button>
          )}
        </div>
        <div className="hint">
          {fromVault
            ? `From the tool vault (${tool.outline.length} points). It belongs to no photo, so no detection changes it.`
            : tool.manualOutline
              ? 'Edited by hand: a new detection will not overwrite it.'
              : `Traced from the photo (${tool.outline.length} points). To fix a bad trace, the brush in the Photo view is usually quicker.`}
        </div>
      </Section>

      <VaultSection tool={tool} />

      <Section title="Settings">
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <Button small icon="reset" onClick={() => resetToolSettings(tool.id)} tip="The project's pocket settings and default depth">
            Reset pocket settings
          </Button>
          <Button
            small
            icon="layers"
            disabled={inherits}
            onClick={() => {
              const n = makeToolSettingsProjectDefaults(tool.id);
              useUi.getState().toast(
                n === 0 ? 'These are now the project settings.' : `These are now the project settings. ${n} other ${n === 1 ? 'tool follows' : 'tools follow'} them.`,
              );
            }}
            tip={inherits ? 'This tool already uses the project settings' : 'Every tool that uses project settings gets this tool\'s shape settings'}
          >
            Make these the project settings
          </Button>
        </div>
      </Section>
    </>
  );
}
