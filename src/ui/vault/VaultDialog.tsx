/**
 * The tool vault: every tool the user has saved, to be loaded into any project. Search, filter
 * by tag and by "verified fit", pick several and add them to the open project; rename, tag,
 * annotate and delete entries; export / import the whole vault as one file.
 */
import { useMemo, useState } from 'react';
import { bbox } from '@/core/geometry2d';
import { isEphemeralSession, isStorageFallback } from '@/state/kv';
import { useLibrary } from '@/state/library';
import { downloadBytes, pickFile } from '@/state/projectFile';
import { useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';
import { allTags, deleteVaultEntry, exportVault, filterVault, importVaultFile, patchVaultEntry, useVault, type VaultEntry } from '@/state/vault';
import { addVaultEntriesToProject, vaultTry } from '@/state/vaultActions';
import { Button, CheckField, ConfirmIconButton, Dialog, IconButton, Note, TextField } from '../components/controls';
import { Icon } from '../components/icons';
import { formatWhen } from '../project/projectUi';
import { cachedPath, ringPath } from '../svgPaths';

/** The entry's picture, or its outline when it has none. */
function EntryThumb({ entry }: { entry: VaultEntry }) {
  const vb = useMemo(() => {
    const b = bbox(entry.outline);
    const pad = Math.max(b.w, b.h) * 0.06 + 1;
    return `${b.minX - pad} ${-(b.maxY + pad)} ${b.w + 2 * pad} ${b.h + 2 * pad}`;
  }, [entry.outline]);
  if (entry.thumb) return <img className="vault-thumb" src={entry.thumb} alt="" draggable={false} />;
  const d = cachedPath(entry.outline, ringPath) + entry.holes.map((h) => cachedPath(h, ringPath)).join('');
  return (
    <svg className="vault-thumb" viewBox={vb} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      <g transform="scale(1 -1)">
        <path d={d} fill="var(--underlay)" fillRule="evenodd" />
      </g>
    </svg>
  );
}

function sizeText(e: VaultEntry): string {
  const b = bbox(e.outline);
  const long = Math.max(b.w, b.h);
  const short = Math.min(b.w, b.h);
  return `${e.longestMm.toFixed(0)} mm long · ${long.toFixed(0)} × ${short.toFixed(0)} mm · ${+e.pocketDepthMm.toFixed(1)} mm deep`;
}

function EntryCard(props: { entry: VaultEntry; selected: boolean; editing: boolean; onToggle: () => void; onEdit: () => void }) {
  const { entry: e } = props;
  return (
    <li className={['vault-card', props.selected ? 'selected' : '', props.editing ? 'editing' : ''].filter(Boolean).join(' ')}>
      <button type="button" className="vault-pick" role="checkbox" aria-checked={props.selected} aria-label={`Select ${e.name}`} onClick={props.onToggle}>
        <span className="vault-image">
          <EntryThumb entry={e} />
          <span className="vault-check" aria-hidden="true">
            <Icon name="check" />
          </span>
          {e.verified && (
            <span className="vault-badge" title="Verified fit: printed and checked">
              <Icon name="verified" /> verified
            </span>
          )}
        </span>
        <span className="vault-name" title={e.name}>
          {e.name}
        </span>
        <span className="vault-sub num">
          {e.longestMm.toFixed(0)} mm · {+e.pocketDepthMm.toFixed(1)} mm deep
        </span>
        {e.tags.length > 0 && (
          <span className="vault-tags">
            {e.tags.slice(0, 4).map((t) => (
              <span key={t} className="chip">
                {t}
              </span>
            ))}
            {e.tags.length > 4 && <span className="chip">+{e.tags.length - 4}</span>}
          </span>
        )}
      </button>
      <span className="vault-edit">
        <IconButton icon="pencil" tip="Name, tags, notes…" tipSide="left" small active={props.editing} onClick={props.onEdit} />
      </span>
    </li>
  );
}

function EntryEditor({ entry, onClose }: { entry: VaultEntry; onClose: () => void }) {
  const patch = (p: Parameters<typeof patchVaultEntry>[1]) => void vaultTry('The vault entry could not be changed', () => patchVaultEntry(entry.id, p));
  const [notes, setNotes] = useState(entry.notes);
  return (
    <aside className="vault-editor" aria-label={`Edit ${entry.name}`}>
      <div className="section-head">
        <h3 className="section-title">Vault entry</h3>
        <ConfirmIconButton
          icon="trash"
          tip="Delete from the vault"
          confirmTip="Click again to delete it for good"
          small
          onConfirm={() => {
            onClose();
            void vaultTry('The vault entry could not be deleted', () => deleteVaultEntry(entry.id));
          }}
        />
        <IconButton icon="x" tip="Close" tipSide="left" small onClick={onClose} />
      </div>
      <div className="vault-editor-image">
        <EntryThumb entry={entry} />
      </div>
      <label className="form-label" htmlFor="vault-name">
        Name
      </label>
      <TextField id="vault-name" value={entry.name} ariaLabel="Entry name" onCommit={(v) => patch({ name: v })} />
      <label className="form-label" htmlFor="vault-tags">
        Tags
      </label>
      <TextField id="vault-tags" value={entry.tags.join(', ')} ariaLabel="Tags" placeholder="pliers, drawer 1" allowEmpty maxLength={400} onCommit={(v) => patch({ tags: v.split(',') })} />
      <div className="hint">Separate tags with commas.</div>
      <label className="form-label" htmlFor="vault-notes">
        Notes
      </label>
      <textarea
        id="vault-notes"
        className="input textarea"
        rows={4}
        value={notes}
        placeholder="Where it lives, what to watch for when printing…"
        onChange={(e) => setNotes(e.target.value)}
        onBlur={() => {
          if (notes !== entry.notes) patch({ notes });
        }}
        onKeyDown={(e) => e.stopPropagation()}
      />
      <div style={{ marginTop: 8 }}>
        <CheckField label="Verified fit" checked={entry.verified} onChange={(v) => patch({ verified: v })} hint="Printed, and the tool fits its pocket." />
      </div>
      <dl className="facts" style={{ marginTop: 10 }}>
        <dt>Size</dt>
        <dd>{sizeText(entry).split(' · ').slice(0, 2).join(' · ')}</dd>
        <dt>Pocket depth</dt>
        <dd>{+entry.pocketDepthMm.toFixed(1)} mm</dd>
        <dt>Pocket settings</dt>
        <dd>{entry.paramsAreOverride ? `its own (clearance ${+entry.outlineParams.clearanceMm.toFixed(2)} mm)` : 'the project\'s'}</dd>
        <dt>Finger cutouts</dt>
        <dd>{entry.fingerCutouts.length}</dd>
        <dt>Picture</dt>
        <dd>{entry.image ? `${entry.image.size.width} × ${entry.image.size.height} px` : 'none'}</dd>
        <dt>Saved</dt>
        <dd>{formatWhen(entry.createdAt)}</dd>
        <dt>Changed</dt>
        <dd>{formatWhen(entry.updatedAt)}</dd>
      </dl>
    </aside>
  );
}

export function VaultDialog() {
  const ready = useVault((s) => s.ready);
  const entries = useVault((s) => s.entries);
  const vaultError = useVault((s) => s.error);
  const projectOpen = useLibrary((s) => !!s.openId);
  const projectName = useProjectStore((s) => s.project.name);
  const [text, setText] = useState('');
  const [tag, setTag] = useState<string | null>(null);
  const [verifiedOnly, setVerifiedOnly] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [editId, setEditId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const close = () => useUi.getState().set({ vaultOpen: false });
  const tags = useMemo(() => allTags(entries), [entries]);
  const shown = useMemo(() => filterVault(entries, { text, tag, verifiedOnly }), [entries, text, tag, verifiedOnly]);
  const pickedHere = picked.filter((id) => entries.some((e) => e.id === id));
  const editing = entries.find((e) => e.id === editId) ?? null;
  const filtered = text.trim() !== '' || tag !== null || verifiedOnly;

  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  const add = async () => {
    if (pickedHere.length === 0 || busy) return;
    setBusy('Adding…');
    const ids = await vaultTry('The tools could not be added', () => addVaultEntriesToProject(pickedHere));
    setBusy(null);
    if (ids && ids.length > 0) close();
  };

  const doExport = async () => {
    setBusy('Exporting…');
    setMessage(null);
    const bytes = await vaultTry('The vault could not be exported', () => exportVault());
    setBusy(null);
    if (!bytes) return;
    const stamp = new Date().toISOString().slice(0, 10);
    downloadBytes(`tool-vault-${stamp}.gttvault`, bytes, 'application/zip');
    setMessage({ kind: 'ok', text: `Exported ${entries.length} ${entries.length === 1 ? 'tool' : 'tools'} to your downloads.` });
  };

  const doImport = async () => {
    const file = await pickFile('.gttvault,.zip,application/zip');
    if (!file) return;
    setBusy('Importing…');
    setMessage(null);
    try {
      const r = await importVaultFile(file);
      const parts = [`${r.added} added`, `${r.updated} updated`, `${r.unchanged} already here`];
      if (r.skipped > 0) parts.push(`${r.skipped} unreadable`);
      setMessage({ kind: 'ok', text: `Imported ${file.name}: ${parts.join(', ')}.` });
    } catch (e) {
      setMessage({ kind: 'error', text: e instanceof Error ? e.message : String(e) });
    }
    setBusy(null);
  };

  return (
    <Dialog
      title="Tool vault"
      wide
      onClose={close}
      busy={!!busy}
      headActions={
        <div className="head-actions">
          <Button small icon="upload" onClick={() => void doImport()} disabled={!ready || !!busy} tip="Merge a vault file into this vault">
            Import…
          </Button>
          <Button small icon="download" onClick={() => void doExport()} disabled={!ready || !!busy || entries.length === 0} tip="The whole vault as one file">
            Export…
          </Button>
        </div>
      }
      footer={
        <>
          <span className="foot-note num">
            {busy ?? (pickedHere.length > 0 ? `${pickedHere.length} selected` : entries.length > 0 ? 'Click tools to select them' : '')}
          </span>
          {pickedHere.length > 0 && (
            <Button onClick={() => setPicked([])} disabled={!!busy}>
              Clear selection
            </Button>
          )}
          <Button
            variant="primary"
            icon="plus"
            onClick={() => void add()}
            disabled={pickedHere.length === 0 || !projectOpen || !!busy}
            tip={projectOpen ? `Add to "${projectName}"` : 'Open a project first'}
            tipSide="left"
          >
            Add to this project
          </Button>
        </>
      }
    >
      <div className="vault-body">
        <div className="vault-main">
          <div className="vault-toolbar">
            <span className="search-field">
              <Icon name="search" />
              <input
                className="input"
                type="search"
                aria-label="Search the vault"
                placeholder="Search name, tags, notes"
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => e.stopPropagation()}
              />
            </span>
            <label className="check-inline">
              <input type="checkbox" checked={verifiedOnly} onChange={(e) => setVerifiedOnly(e.target.checked)} />
              <Icon name="verified" /> Verified only
            </label>
          </div>
          {tags.length > 0 && (
            <div className="tag-filter" role="group" aria-label="Filter by tag">
              <button type="button" className={tag === null ? 'chip button on' : 'chip button'} aria-pressed={tag === null} onClick={() => setTag(null)}>
                All tags
              </button>
              {tags.map((t) => (
                <button key={t} type="button" className={tag === t ? 'chip button on' : 'chip button'} aria-pressed={tag === t} onClick={() => setTag(tag === t ? null : t)}>
                  {t}
                </button>
              ))}
            </div>
          )}

          {message && <Note kind={message.kind}>{message.text}</Note>}
          {vaultError && <Note kind="error">{vaultError}</Note>}

          {!ready ? (
            <div className="state-box">
              <span className="spinner" /> Reading the vault…
            </div>
          ) : entries.length === 0 ? (
            <div className="state-box column">
              <h3>The vault is empty</h3>
              <p>
                Once a tool's pocket is right, select the tool on the workbench and press <strong>Save to vault</strong> in its panel. It can then be
                added to any project from here, without photographing it again.
              </p>
            </div>
          ) : shown.length === 0 ? (
            <div className="state-box column">
              <h3>Nothing matches</h3>
              <p>No tool in the vault matches this search{filtered ? ' and these filters' : ''}.</p>
              <Button
                small
                onClick={() => {
                  setText('');
                  setTag(null);
                  setVerifiedOnly(false);
                }}
              >
                Show all {entries.length}
              </Button>
            </div>
          ) : (
            <ul className="vault-grid">
              {shown.map((e) => (
                <EntryCard
                  key={e.id}
                  entry={e}
                  selected={picked.includes(e.id)}
                  editing={editId === e.id}
                  onToggle={() => toggle(e.id)}
                  onEdit={() => setEditId(editId === e.id ? null : e.id)}
                />
              ))}
            </ul>
          )}

          <div className="hint">
            {isStorageFallback()
              ? 'This browser is not storing anything for the app: the vault exists only until the tab closes. Use Export to keep it.'
              : isEphemeralSession()
                ? 'This is a demo session: the vault is not stored. Open the app without ?sample / ?demo to keep tools.'
                : 'The vault is stored in this browser, for this address only: the app on localhost and the same app on a website do not share it. Use Export and Import to move it, or to keep a backup.'}
          </div>
        </div>
        {editing && <EntryEditor key={editing.id} entry={editing} onClose={() => setEditId(null)} />}
      </div>
    </Dialog>
  );
}
