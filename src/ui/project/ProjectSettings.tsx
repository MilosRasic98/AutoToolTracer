/**
 * Project settings, shown in the inspector column: name and kind, the bin, and the pocket
 * settings every tool inherits. Everything is live (and undoable), with the workbench in view.
 */
import { useState } from 'react';
import type { BinSpec } from '@/core/types';
import { fitBinNow, patchBin, patchProject, patchProjectDefaults } from '@/state/actions';
import { useDerived } from '@/state/derived';
import { renameProject, useLibrary } from '@/state/library';
import { setPrefs, usePrefs, userDefaultsFrom } from '@/state/prefs';
import { getProject, useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';
import { Button, IconButton, Note, Section, Segmented, TextField } from '../components/controls';
import { BinFields, PocketDefaultsFields } from './SettingsFields';
import { libraryTry } from './projectUi';

/** The bin fields bound to the open project (used here and in the bin inspector). */
export function LiveBinFields() {
  const bin = useProjectStore((s) => s.project.bin);
  const kind = useProjectStore((s) => s.project.kind);
  const drawerInnerMm = useProjectStore((s) => s.project.drawerInnerMm ?? null);
  const hasPlaced = useProjectStore((s) => s.project.tools.some((t) => t.placement));
  const { plan } = useDerived();
  const onDrawerInner = (v: { x: number; y: number }, units: Partial<BinSpec>) => {
    // the measured size and the grid it implies are one change for the user: one undo step
    const store = useProjectStore.getState();
    const own = !store.gestureBase;
    if (own) store.beginGesture();
    patchProject({ drawerInnerMm: v });
    if (Object.keys(units).length > 0) patchBin(units);
    if (own) useProjectStore.getState().endGesture();
  };
  return (
    <BinFields
      kind={kind}
      bin={bin}
      onChange={(patch, key) => patchBin(patch, key)}
      drawerInnerMm={drawerInnerMm}
      onDrawerInner={onDrawerInner}
      resolvedHeightUnits={plan?.heightUnits}
      sizeActions={
        kind === 'single' ? (
          <Button small icon="fit" disabled={!hasPlaced} onClick={fitBinNow} tip="Smallest grid that holds every placed tool" tipSide="left">
            Fit to tools
          </Button>
        ) : undefined
      }
    />
  );
}

export function ProjectSettings() {
  const openId = useLibrary((s) => s.openId);
  const name = useProjectStore((s) => s.project.name);
  const kind = useProjectStore((s) => s.project.kind);
  const defaults = useProjectStore((s) => s.project.defaults);
  const toolCount = useProjectStore((s) => s.project.tools.length);
  const following = useProjectStore((s) => s.project.tools.filter((t) => t.useProjectDefaults !== false).length);
  const userDefaults = usePrefs((s) => s.userDefaults);
  const { plan } = useDerived();
  const [saved, setSaved] = useState(false);
  const close = () => useUi.getState().set({ inspectorPanel: 'selection' });

  return (
    <>
      <Section title="Project settings" actions={<IconButton icon="x" tip="Close project settings" tipSide="left" small onClick={close} />}>
        <div className="field">
          <label className="label" htmlFor="project-settings-name">
            Name
          </label>
        </div>
        <TextField
          id="project-settings-name"
          value={name}
          ariaLabel="Project name"
          onCommit={(v) => {
            if (openId) void libraryTry('The project could not be renamed', () => renameProject(openId, v));
          }}
        />
        <div className="field" style={{ marginTop: 10 }}>
          <span className="label">Kind</span>
          <Segmented
            ariaLabel="Kind of project"
            value={kind}
            onChange={(v) => patchProject({ kind: v, fixedHeightUnits: plan?.heightUnits })}
            options={[
              { value: 'single', label: 'Single holder', tip: 'The grid is fitted to its tools' },
              { value: 'drawer', label: 'Drawer', tip: 'A fixed grid for a whole drawer' },
            ]}
          />
        </div>
        <div className="hint">
          {kind === 'drawer'
            ? 'A drawer has a fixed grid and one height: "Auto-arrange" packs the tools inside it and nothing resizes it.'
            : 'A single holder is sized for its tools: "Fit bin" and "Auto-arrange" choose the smallest grid.'}
        </div>
      </Section>

      <LiveBinFields />

      <Section title="Pocket settings for every tool">
        <div className="hint" style={{ marginTop: -4 }}>
          {toolCount === 0
            ? 'Every tool you load uses these unless you untick "Use project settings" on it.'
            : following === toolCount
              ? `All ${toolCount} ${toolCount === 1 ? 'tool follows' : 'tools follow'} these. Untick "Use project settings" on a tool to give it its own.`
              : `${following} of ${toolCount} tools follow these; the ${toolCount - following === 1 ? 'other has its' : 'others have their'} own settings.`}
        </div>
        <PocketDefaultsFields defaults={defaults} onChange={(patch) => patchProjectDefaults(patch)} />
      </Section>

      <Section title="My defaults">
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <Button
            small
            icon="save"
            onClick={() => {
              void setPrefs({ userDefaults: userDefaultsFrom(getProject(), userDefaults) }).then(() => setSaved(true));
            }}
          >
            Save these as my defaults
          </Button>
        </div>
        {saved ? (
          <div style={{ marginTop: 8 }}>
            <Note kind="ok">Saved. New projects can start from these bin and pocket settings.</Note>
          </div>
        ) : (
          <div className="hint">
            {userDefaults
              ? 'Replaces the defaults you saved before. New projects can start from them.'
              : 'Keeps this bin and these pocket settings as the starting point for your future projects (in this browser).'}
          </div>
        )}
      </Section>
    </>
  );
}
