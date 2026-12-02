/**
 * New project: name, kind (single holder / drawer), the bin and the project-wide pocket settings.
 * Everything is a draft until "Create project".
 */
import { useMemo, useState } from 'react';
import type { BinSpec, Project, ProjectDefaults } from '@/core/types';
import { createProject, uniqueName, useLibrary } from '@/state/library';
import { setPrefs, startingSettings, usePrefs, userDefaultsFrom } from '@/state/prefs';
import { useUi } from '@/state/ui';
import { Button, CheckField, Dialog, Note, Segmented } from '../components/controls';
import { Icon } from '../components/icons';
import { BinFields, PocketDefaultsFields } from './SettingsFields';

interface Draft {
  kind: Project['kind'];
  bin: BinSpec;
  defaults: ProjectDefaults;
  drawerInnerMm: { x: number; y: number } | null;
}

type Source = 'app' | 'mine';

export function NewProjectDialog() {
  const userDefaults = usePrefs((s) => s.userDefaults);
  const projects = useLibrary((s) => s.projects);
  const names = useMemo(() => projects.map((p) => p.name), [projects]);
  const [name, setName] = useState('');
  const [source, setSource] = useState<Source>(userDefaults ? 'mine' : 'app');
  const [draft, setDraft] = useState<Draft>(() => ({ kind: 'single', ...startingSettings('single', userDefaults) }));
  const [saveAsMine, setSaveAsMine] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);

  const close = () => useUi.getState().set({ newProjectOpen: false });
  const clean = name.replace(/\s+/g, ' ').trim();
  const taken = clean !== '' && names.includes(clean);

  const pickKind = (kind: Project['kind']) => {
    if (kind === draft.kind) return;
    // Keep what the user has already set; only the size and the height belong to the kind.
    const start = startingSettings(kind, source === 'mine' ? userDefaults : null);
    setDraft((d) => ({
      ...d,
      kind,
      bin: { ...d.bin, unitsX: start.bin.unitsX, unitsY: start.bin.unitsY, heightUnits: start.bin.heightUnits },
      drawerInnerMm: start.drawerInnerMm,
    }));
  };
  const pickSource = (next: Source) => {
    setSource(next);
    setDraft((d) => ({ kind: d.kind, ...startingSettings(d.kind, next === 'mine' ? userDefaults : null) }));
  };

  const create = async () => {
    setTouched(true);
    if (!clean || busy) return;
    setBusy(true);
    setError(null);
    try {
      await createProject({ name: uniqueName(clean, names), kind: draft.kind, bin: draft.bin, defaults: draft.defaults, drawerInnerMm: draft.drawerInnerMm });
      if (saveAsMine) await setPrefs({ userDefaults: userDefaultsFrom({ kind: draft.kind, bin: draft.bin, defaults: draft.defaults, drawerInnerMm: draft.drawerInnerMm ?? undefined }, userDefaults) });
      useUi.getState().set({ newProjectOpen: false, projectsOpen: false });
    } catch (e) {
      setError(`The project could not be created: ${e instanceof Error ? e.message : String(e)}`);
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="New project"
      onClose={close}
      busy={busy}
      footer={
        <>
          <Button onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" icon="plus" onClick={() => void create()} disabled={busy || !clean}>
            {busy ? 'Creating…' : 'Create project'}
          </Button>
        </>
      }
    >
      <div className="dialog-body">
        <div>
          <label className="form-label" htmlFor="new-project-name">
            Name
          </label>
          <input
            id="new-project-name"
            className={touched && !clean ? 'input invalid' : 'input'}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            maxLength={80}
            placeholder="for example: Tool cart, drawer 1"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => setTouched(true)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') void create();
            }}
          />
          {touched && !clean && <div className="hint warn-text">Give the project a name first.</div>}
          {taken && <div className="hint">There is already a project with this name: this one will be called "{uniqueName(clean, names)}".</div>}
        </div>

        <div>
          <div className="form-label">Kind of project</div>
          <div className="kind-cards" role="radiogroup" aria-label="Kind of project">
            <button type="button" role="radio" aria-checked={draft.kind === 'single'} className="kind-card" onClick={() => pickKind('single')}>
              <Icon name="holder" />
              <span className="t">Single holder</span>
              <span className="d">One holder for a few tools. The grid is fitted to the tools.</span>
            </button>
            <button type="button" role="radio" aria-checked={draft.kind === 'drawer'} className="kind-card" onClick={() => pickKind('drawer')}>
              <Icon name="drawer" />
              <span className="t">Drawer</span>
              <span className="d">A fixed grid for a whole drawer, with settings that apply to every tool in it.</span>
            </button>
          </div>
        </div>

        <div className="field">
          <span className="label">Start from</span>
          <Segmented<Source>
            ariaLabel="Start from"
            value={source}
            onChange={pickSource}
            options={[
              { value: 'app', label: 'Standard settings' },
              { value: 'mine', label: 'My defaults', tip: userDefaults ? 'The settings you saved as your defaults' : 'Nothing saved yet: tick the box below to save these' },
            ]}
          />
        </div>
        {source === 'mine' && !userDefaults && <div className="hint" style={{ marginTop: -8 }}>You have not saved defaults yet, so these are the standard settings.</div>}
      </div>

      <div className="dialog-sections">
        <BinFields
          kind={draft.kind}
          bin={draft.bin}
          onChange={(patch) => setDraft((d) => ({ ...d, bin: { ...d.bin, ...patch } }))}
          drawerInnerMm={draft.drawerInnerMm}
          onDrawerInner={(v, units) => setDraft((d) => ({ ...d, drawerInnerMm: v, bin: { ...d.bin, ...units } }))}
        />
        <section className="section">
          <div className="section-head">
            <h3 className="section-title">Pocket settings for every tool</h3>
          </div>
          <div className="hint" style={{ marginTop: -4, marginBottom: 4 }}>
            Every tool you load uses these unless you untick "Use project settings" on it.
          </div>
          <PocketDefaultsFields
            defaults={draft.defaults}
            onChange={(patch) =>
              setDraft((d) => ({
                ...d,
                defaults: {
                  outline: { ...d.defaults.outline, ...patch.outline },
                  pocketDepthMm: patch.pocketDepthMm ?? d.defaults.pocketDepthMm,
                  autoFingerCutout: patch.autoFingerCutout ?? d.defaults.autoFingerCutout,
                },
              }))
            }
          />
        </section>
        <section className="section" style={{ borderBottom: 0 }}>
          <CheckField
            label="Save these bin and pocket settings as my defaults"
            checked={saveAsMine}
            onChange={setSaveAsMine}
            hint="New projects can then start from them (in this browser)."
          />
          {error && (
            <div style={{ marginTop: 8 }}>
              <Note kind="error">{error}</Note>
            </div>
          )}
        </section>
      </div>
    </Dialog>
  );
}
