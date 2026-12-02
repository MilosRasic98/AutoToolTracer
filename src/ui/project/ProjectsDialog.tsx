/**
 * Projects: every project stored in this browser. Open, rename, duplicate, delete, export to a
 * file, import from a file, and start a new one. Also the first screen when the library is empty
 * (then it cannot be dismissed: there is nothing behind it to work on).
 */
import { useState } from 'react';
import { deleteProject, duplicateProject, openProject, projectKindLabel, renameProject, useLibrary, type ProjectMeta } from '@/state/library';
import { isEphemeralSession, isStorageFallback } from '@/state/kv';
import { useUi } from '@/state/ui';
import { Button, ConfirmIconButton, Dialog, IconButton, Note, TextField } from '../components/controls';
import { EXAMPLE_PROJECT_SIZE_TEXT } from '@/state/exampleProject';
import { exportProjectToFile, formatWhen, importProjectFromPicker, libraryTry, tryExample, trySample } from './projectUi';

/**
 * The layout as a small drawing: the grid, the placed tools and features, and in a drawer the
 * regular bins (with a lighter body) and the empty areas (left open).
 */
export function LayoutThumb({ meta }: { meta: Pick<ProjectMeta, 'unitsX' | 'unitsY' | 'thumb' | 'regions'> }) {
  const w = meta.unitsX * 42;
  const h = meta.unitsY * 42;
  const lines: string[] = [];
  for (let i = 1; i < meta.unitsX; i++) lines.push(`M${i * 42} 0V${h}`);
  for (let j = 1; j < meta.unitsY; j++) lines.push(`M0 ${j * 42}H${w}`);
  const regions = meta.regions ?? [];
  return (
    <svg className="layout-thumb" viewBox={`-4 -4 ${w + 8} ${h + 8}`} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      <rect x={0} y={0} width={w} height={h} rx={4} fill="var(--foam)" />
      <path d={lines.join('')} stroke="rgba(255,255,255,0.12)" strokeWidth={1} vectorEffect="non-scaling-stroke" fill="none" />
      <g transform={`matrix(1 0 0 -1 0 ${h})`}>
        {regions.map((r, i) =>
          r.kind === 'bin' ? (
            <g key={i}>
              <rect x={r.i0 * 42 + 1} y={r.j0 * 42 + 1} width={r.nx * 42 - 2} height={r.ny * 42 - 2} rx={4} fill="var(--bin-body)" />
              <rect x={r.i0 * 42 + 5} y={r.j0 * 42 + 5} width={Math.max(1, r.nx * 42 - 10)} height={Math.max(1, r.ny * 42 - 10)} rx={3} fill="var(--bin-floor)" />
            </g>
          ) : (
            <rect key={i} x={r.i0 * 42} y={r.j0 * 42} width={r.nx * 42} height={r.ny * 42} fill="var(--s2)" stroke="var(--line-strong)" strokeWidth={1} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />
          ),
        )}
        {meta.thumb && <path d={meta.thumb} fill="var(--underlay)" fillRule="nonzero" />}
      </g>
    </svg>
  );
}

function ProjectRow({ meta, open, onOpened }: { meta: ProjectMeta; open: boolean; onOpened: () => void }) {
  const [renaming, setRenaming] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
  const run = async (label: string, fn: () => Promise<unknown>) => {
    setWorking(label);
    await fn();
    setWorking(null);
  };
  const doOpen = () =>
    run('Opening…', async () => {
      if (!open) {
        const ok = await libraryTry('The project could not be opened', async () => {
          await openProject(meta.id);
          return true;
        });
        if (!ok) return;
      }
      onOpened();
    });
  return (
    <li className={open ? 'project-row current' : 'project-row'}>
      <button type="button" className="project-open" onClick={() => void doOpen()} aria-label={`Open ${meta.name}`} disabled={!!working}>
        <LayoutThumb meta={meta} />
      </button>
      <div className="meta">
        {renaming ? (
          <TextField
            value={meta.name}
            ariaLabel="Project name"
            autoFocus
            onCommit={(v) => {
              setRenaming(false);
              void libraryTry('The project could not be renamed', () => renameProject(meta.id, v));
            }}
          />
        ) : (
          <div className="name" title={meta.name} onDoubleClick={() => setRenaming(true)}>
            {meta.name}
            {open && <span className="chip accent">open</span>}
          </div>
        )}
        <div className="sub">
          <span className="chip">{projectKindLabel(meta)}</span>
          <span className="num">
            {meta.toolCount} {meta.toolCount === 1 ? 'tool' : 'tools'} · changed {formatWhen(meta.updatedAt)}
          </span>
        </div>
      </div>
      <div className="row-actions">
        {working ? (
          <span className="hint-inline">
            <span className="spinner" style={{ display: 'inline-block', verticalAlign: -3, marginRight: 6 }} />
            {working}
          </span>
        ) : (
          <>
            <Button small variant={open ? undefined : 'primary'} onClick={() => void doOpen()}>
              {open ? 'Continue' : 'Open'}
            </Button>
            <IconButton icon="pencil" tip="Rename" tipSide="left" small onClick={() => setRenaming((r) => !r)} />
            <IconButton
              icon="copy"
              tip="Duplicate"
              tipSide="left"
              small
              onClick={() => void run('Duplicating…', () => libraryTry('The project could not be duplicated', () => duplicateProject(meta.id)))}
            />
            <IconButton icon="download" tip="Export to a .gtt file" tipSide="left" small onClick={() => void run('Exporting…', () => exportProjectToFile(meta.id))} />
            <ConfirmIconButton
              icon="trash"
              tip="Delete project"
              confirmTip="Click again to delete it for good"
              small
              onConfirm={() => void run('Deleting…', () => libraryTry('The project could not be deleted', () => deleteProject(meta.id)))}
            />
          </>
        )}
      </div>
    </li>
  );
}

export function ProjectsDialog() {
  const ready = useLibrary((s) => s.ready);
  const projects = useLibrary((s) => s.projects);
  const openId = useLibrary((s) => s.openId);
  const error = useLibrary((s) => s.error);
  const ui = useUi.getState();
  const close = () => ui.set({ projectsOpen: false });
  const sorted = [...projects].sort((a, b) => (a.id === openId ? -1 : b.id === openId ? 1 : b.updatedAt - a.updatedAt));
  const canClose = !!openId;

  return (
    <Dialog
      title="Projects"
      wide
      onClose={canClose ? close : undefined}
      headActions={
        <div className="head-actions">
          <Button small icon="upload" onClick={() => void importProjectFromPicker()} disabled={!ready} tip="Add a .gtt project file to this list">
            Import from file…
          </Button>
          <Button small variant="primary" icon="plus" onClick={() => ui.set({ newProjectOpen: true })} disabled={!ready}>
            New project
          </Button>
        </div>
      }
    >
      <div className="dialog-body">
        {error && <Note kind="warn">{error}</Note>}
        {!ready ? (
          <div className="state-box">
            <span className="spinner" /> Reading the projects stored in this browser…
          </div>
        ) : sorted.length === 0 ? (
          <div className="state-box column">
            <h3>No projects yet</h3>
            <p>
              A project is one holder, or one whole drawer with all its tools. Start one, name it (for example "Tool cart, drawer 1") and
              set its grid size, height and print bed.
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
              <Button variant="primary" icon="plus" onClick={() => ui.set({ newProjectOpen: true })}>
                New project
              </Button>
              <Button icon="wand" onClick={() => void trySample()}>
                Try the sample photo
              </Button>
              <Button icon="drawer" onClick={() => void tryExample()}>
                Open the example drawer
              </Button>
              <Button icon="upload" onClick={() => void importProjectFromPicker()}>
                Import from file…
              </Button>
            </div>
            <p style={{ fontSize: 12 }}>
              The example drawer is a real 20 x 10 drawer with 23 tools, ready to look around in. It is a {EXAMPLE_PROJECT_SIZE_TEXT} download.
            </p>
          </div>
        ) : (
          <ul className="project-list">
            {sorted.map((p) => (
              <ProjectRow key={p.id} meta={p} open={p.id === openId} onOpened={close} />
            ))}
          </ul>
        )}
        <div className="hint">
          {isStorageFallback()
            ? 'This browser is not storing anything for the app: projects exist only until the tab closes. Export them to files.'
            : isEphemeralSession()
              ? 'This is a demo session: nothing here is stored. Open the app without ?sample, ?demo or ?example to work on your own projects.'
              : 'Projects are saved automatically in this browser, for this address only (another browser, or the same app at another address, has its own list). Export a project to a file to move it or to keep a backup.'}
        </div>
      </div>
    </Dialog>
  );
}
