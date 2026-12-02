/** Left sidebar: the open project, its photos and its tools. */
import { useEffect, useRef, useState } from 'react';
import type { Feature, GridRegion, PhotoRecord, ToolItem } from '@/core/types';
import { addPhotoFiles, deleteTool, duplicateTool, loadDemo, loadSamplePhoto, removePhoto, renameTool } from '@/state/actions';
import { deleteFeature } from '@/state/features';
import { deleteRegion } from '@/state/regions';
import { isPhotoUnreadable } from '@/state/imageCache';
import { useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';
import { useVault } from '@/state/vault';
import { Button, ConfirmIconButton, IconButton, Section } from './components/controls';
import { Icon } from './components/icons';
import { usePhotoThumb } from './hooks';
import { ProjectHeader } from './project/ProjectHeader';
import { featureIcon, featureKindName } from './workbench/FeatureInspector';
import { ToolThumb } from './workbench/Workbench';

export function pickPhotoFiles(): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.multiple = true;
  input.onchange = () => {
    if (input.files?.length) void addPhotoFiles(Array.from(input.files));
  };
  input.click();
}

function PhotoRow({ photo }: { photo: PhotoRecord }) {
  const selected = useUi((s) => s.selectedPhotoId === photo.id && s.view === 'photo');
  const busy = useUi((s) => !!s.busyPhotos[photo.id]);
  const error = useUi((s) => s.photoErrors[photo.id]);
  const toolCount = useProjectStore((s) => s.project.tools.filter((t) => t.photoId === photo.id).length);
  // decoded in this session? (a photo that was not is still part of the project: see imageCache)
  const unreadable = !photo.url && isPhotoUnreadable(photo.id);
  const thumb = usePhotoThumb(photo.id, photo.url);
  let sub: string;
  if (unreadable) sub = 'Could not be opened this time';
  else if (error) sub = 'Detection failed';
  else if (busy && !photo.analysis) sub = 'Detecting…';
  else if (!photo.analysis) sub = 'Waiting…';
  else if (!photo.calibration) sub = 'No coin found';
  else sub = `${toolCount} ${toolCount === 1 ? 'tool' : 'tools'} · ${photo.calibration.mmPerPx.toFixed(3)} mm/px`;
  return (
    <li>
      <div
        className={selected ? 'row-item selected' : 'row-item'}
        onClick={() => useUi.getState().set({ selectedPhotoId: photo.id, view: 'photo' })}
      >
        {/* the small thumbnail, never the full-size photo (20 originals here froze the UI) */}
        {thumb ? <img className="thumb photo" src={thumb} alt="" draggable={false} /> : <span className="thumb photo" />}
        <div className="meta">
          <div className="name" title={photo.name}>
            {photo.name}
          </div>
          <div
            className="sub"
            style={unreadable || error || (photo.analysis && !photo.calibration) ? { color: 'var(--warn)' } : undefined}
            title={unreadable ? 'The browser could not decode this photo in this session. It is still stored with the project; reload the page to try again.' : undefined}
          >
            {sub}
          </div>
        </div>
        {busy && <span className="spinner" />}
        <div className="actions">
          <ConfirmIconButton icon="trash" tip="Remove photo and its tools" confirmTip="Click again to remove" small onConfirm={() => removePhoto(photo.id)} />
        </div>
      </div>
    </li>
  );
}

function ToolRow({ tool }: { tool: ToolItem }) {
  const selected = useUi((s) => s.selectedToolId === tool.id);
  const [renaming, setRenaming] = useState(false);
  const [text, setText] = useState(tool.name);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (renaming) {
      setText(tool.name);
      inputRef.current?.select();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renaming]);
  const commit = () => {
    if (text.trim() && text.trim() !== tool.name) renameTool(tool.id, text);
    setRenaming(false);
  };
  const state = tool.detached ? 'Not found in the photo' : tool.placement ? 'On the bin' : 'In the tray';
  const own = tool.useProjectDefaults === false;
  return (
    <li>
      <div
        className={selected ? 'row-item selected' : 'row-item'}
        onClick={() => {
          const ui = useUi.getState();
          ui.selectTool(tool.id);
          ui.set({ view: 'workbench' });
        }}
        onDoubleClick={() => setRenaming(true)}
      >
        <ToolThumb tool={tool} className="thumb" />
        <div className="meta">
          {renaming ? (
            <input
              ref={inputRef}
              className="rename"
              value={text}
              aria-label="Rename tool"
              onChange={(e) => setText(e.target.value)}
              onBlur={commit}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') commit();
                if (e.key === 'Escape') setRenaming(false);
              }}
            />
          ) : (
            <div className="name" title={`${tool.name} (double-click to rename)`}>
              {tool.name}
            </div>
          )}
          <div className="sub">
            <span className={tool.detached ? 'dot warn' : tool.placement ? 'dot placed' : 'dot'} style={{ display: 'inline-block', marginRight: 5 }} />
            {state}
            {tool.imageId && (
              <span className="row-tag" title="Added from the tool vault">
                <Icon name="vault" />
              </span>
            )}
            {own && (
              <span className="row-tag" title="Has its own pocket settings (does not use the project settings)">
                own settings
              </span>
            )}
          </div>
        </div>
        <div className="actions">
          <IconButton icon="copy" tip="Duplicate" tipSide="left" small onClick={() => duplicateTool(tool.id)} />
          <ConfirmIconButton icon="trash" tip="Delete tool" confirmTip="Click again to delete" small onConfirm={() => deleteTool(tool.id)} />
        </div>
      </div>
    </li>
  );
}

/** A feature (label spot, tray, holes, slots) or a drawer region (regular bin, empty area) in the list. */
function ItemRow(props: { kind: 'feature' | 'region'; id: string; icon: string; name: string; sub: string; onDelete: () => void }) {
  const selected = useUi((s) => s.selection?.kind === props.kind && s.selection.id === props.id && s.view === 'workbench');
  return (
    <li>
      <div
        className={selected ? 'row-item selected' : 'row-item'}
        style={{ minHeight: 32 }}
        onClick={() => {
          const ui = useUi.getState();
          ui.set({ view: 'workbench' });
          ui.select({ kind: props.kind, id: props.id });
        }}
      >
        <span className="thumb item-thumb">
          <Icon name={props.icon} />
        </span>
        <div className="meta">
          <div className="name" title={props.name}>
            {props.name}
          </div>
          <div className="sub">{props.sub}</div>
        </div>
        <div className="actions">
          <ConfirmIconButton icon="trash" tip="Delete" confirmTip="Click again to delete" small onConfirm={props.onDelete} />
        </div>
      </div>
    </li>
  );
}

function featureSub(f: Feature, tools: readonly ToolItem[]): string {
  const parent = f.parentToolId ? tools.find((t) => t.id === f.parentToolId) : undefined;
  return parent ? `${featureKindName(f)} · on ${parent.name}` : featureKindName(f);
}

function regionSub(r: GridRegion): string {
  return `${r.kind === 'bin' ? 'Regular bin' : 'Empty area'} · ${r.cell.nx} × ${r.cell.ny}`;
}

export function Sidebar() {
  const photos = useProjectStore((s) => s.project.photos);
  const tools = useProjectStore((s) => s.project.tools);
  const features = useProjectStore((s) => s.project.features);
  const drawer = useProjectStore((s) => s.project.kind === 'drawer');
  const allRegions = useProjectStore((s) => s.project.regions);
  const regions = drawer ? allRegions : [];
  const vaultCount = useVault((s) => s.entries.length);
  const openVault = () => useUi.getState().set({ vaultOpen: true });
  return (
    <aside className="sidebar">
      <ProjectHeader />
      <Section title="Photos" actions={<IconButton icon="plus" tip="Add photos" tipSide="left" small onClick={pickPhotoFiles} />}>
        {photos.length === 0 ? (
          <div className="empty">
            No photos yet. Drop one anywhere, or{' '}
            <a href="#sample" onClick={(e) => (e.preventDefault(), void loadSamplePhoto())}>
              try the sample photo
            </a>
            .
          </div>
        ) : (
          <ul className="list">
            {photos.map((p) => (
              <PhotoRow key={p.id} photo={p} />
            ))}
          </ul>
        )}
      </Section>
      <Section
        title={`Tools${tools.length ? ` (${tools.length})` : ''}`}
        actions={
          <Button small icon="vault" onClick={openVault} tip={vaultCount > 0 ? `Add tools you saved before (${vaultCount} in the vault)` : 'Tools you save are kept here for other projects'} tipSide="left">
            From vault…
          </Button>
        }
      >
        {tools.length === 0 ? (
          <div className="empty">
            Tools appear here once a photo has been analysed
            {vaultCount > 0 ? (
              <>
                , or{' '}
                <a href="#vault" onClick={(e) => (e.preventDefault(), openVault())}>
                  add some from the vault
                </a>
                .
              </>
            ) : (
              '.'
            )}
          </div>
        ) : (
          <ul className="list">
            {tools.map((t) => (
              <ToolRow key={t.id} tool={t} />
            ))}
          </ul>
        )}
      </Section>
      {(features.length > 0 || regions.length > 0) && (
        <Section title={`Bins, holes and labels (${features.length + regions.length})`}>
          <ul className="list">
            {regions.map((r) => (
              <ItemRow key={r.id} kind="region" id={r.id} icon={r.kind === 'bin' ? 'binGrid' : 'emptyArea'} name={r.name} sub={regionSub(r)} onDelete={() => deleteRegion(r.id)} />
            ))}
            {features.map((f) => (
              <ItemRow key={f.id} kind="feature" id={f.id} icon={featureIcon(f)} name={f.name} sub={featureSub(f, tools)} onDelete={() => deleteFeature(f.id)} />
            ))}
          </ul>
        </Section>
      )}
      <div style={{ flex: 1 }} />
      {import.meta.env.DEV && (
        <div className="section" style={{ borderBottom: 0, borderTop: '1px solid var(--line)' }}>
          <button type="button" className="btn small ghost" onClick={loadDemo} title="Development only">
            Load demo tools
          </button>{' '}
          <a href="?diag=1" style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
            diagnostics
          </a>
        </div>
      )}
    </aside>
  );
}
