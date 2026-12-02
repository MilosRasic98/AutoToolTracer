/** Workbench view: toolbar, 2D layout canvas, 3D preview, tray of unplaced tools, issue list. */
import { lazy, Suspense, useMemo, useRef, useState } from 'react';
import { bbox } from '@/core/geometry2d';
import type { ToolItem } from '@/core/types';
import { autoAlignTool, autoArrangeAll, fitBinNow, placeTool } from '@/state/actions';
import { useDerived } from '@/state/derived';
import { refForId } from '@/state/items';
import { humanizeSeamNote, humanizeWarnings } from '@/state/messages';
import { ROTATE_SNAP_STEPS, setPrefs, usePrefs } from '@/state/prefs';
import { getProject, useProjectStore } from '@/state/store';
import { useUi, type WorkbenchMode } from '@/state/ui';
import { Button, IconButton, Segmented } from '../components/controls';
import { Icon } from '../components/icons';
import { cachedPath, ringPath } from '../svgPaths';
import { AddMenu } from './AddMenu';
import { LayoutCanvas, PLACE_TOOL_EVENT } from './LayoutCanvas';

// three.js is the largest dependency: load it only when the 3D preview is first shown.
const Preview3D = lazy(() => import('./Preview3D').then((m) => ({ default: m.Preview3D })));

export function ToolThumb({ tool, className }: { tool: ToolItem; className?: string }) {
  const vb = useMemo(() => {
    const b = bbox(tool.outline);
    const pad = Math.max(b.w, b.h) * 0.08 + 1;
    return `${b.minX - pad} ${-(b.maxY + pad)} ${b.w + 2 * pad} ${b.h + 2 * pad}`;
  }, [tool.outline]);
  const d = cachedPath(tool.outline, ringPath) + tool.holes.map((h) => cachedPath(h, ringPath)).join('');
  return (
    <svg className={className} viewBox={vb} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      <g transform="scale(1 -1)">
        <path d={d} fill="var(--underlay)" fillRule="evenodd" />
      </g>
    </svg>
  );
}

/**
 * Unplaced tools. Click a chip to put the tool in the middle of the bin, or drag it onto the 2D
 * canvas (pointer-based, so it also works with touch and pen).
 */
function Tray({ tools }: { tools: ToolItem[] }) {
  const drag = useRef<{ id: string; sx: number; sy: number; moved: boolean } | null>(null);
  const [ghost, setGhost] = useState<{ x: number; y: number; tool: ToolItem } | null>(null);
  return (
    <div className="tray">
      <span className="tray-label">Tray</span>
      {tools.map((t) => (
        <div
          key={t.id}
          className="tray-chip"
          title="Drag onto the bin, or click to place it in the middle"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { id: t.id, sx: e.clientX, sy: e.clientY, moved: false };
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (!d || d.id !== t.id) return;
            if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 5) return;
            d.moved = true;
            setGhost({ x: e.clientX, y: e.clientY, tool: t });
          }}
          onPointerUp={(e) => {
            const d = drag.current;
            drag.current = null;
            setGhost(null);
            if (!d || d.id !== t.id) return;
            if (!d.moved) {
              placeTool(t.id);
              return;
            }
            const svg = document.elementFromPoint(e.clientX, e.clientY)?.closest('svg.wb-svg');
            if (svg) {
              svg.dispatchEvent(new CustomEvent(PLACE_TOOL_EVENT, { detail: { toolId: t.id, clientX: e.clientX, clientY: e.clientY } }));
            }
          }}
          onPointerCancel={() => {
            drag.current = null;
            setGhost(null);
          }}
        >
          <ToolThumb tool={t} />
          {t.name}
        </div>
      ))}
      {ghost && (
        <div
          className="tray-chip"
          style={{ position: 'fixed', left: ghost.x + 10, top: ghost.y + 10, zIndex: 100, pointerEvents: 'none', opacity: 0.9, boxShadow: 'var(--shadow)' }}
        >
          <ToolThumb tool={ghost.tool} />
          {ghost.tool.name}
        </div>
      )}
    </div>
  );
}

/**
 * The step the rotate handle snaps to. A visible control (the snap used to be a fixed 15 degrees
 * that only a modifier key could bypass); the choice is remembered as a preference.
 */
function RotateSnapControl() {
  const step = usePrefs((s) => s.rotateSnapDeg);
  return (
    <label className="rot-snap" data-tip="Step the rotate handle snaps to (hold Alt to turn freely)">
      <Icon name="rotate" />
      <select className="select" aria-label="Rotation snap step" value={String(step)} onChange={(e) => void setPrefs({ rotateSnapDeg: Number(e.target.value) })}>
        {ROTATE_SNAP_STEPS.map((v) => (
          <option key={v} value={String(v)}>
            {v === 0 ? 'off' : `${v}°`}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Select the tool, feature or region an issue is about. */
function selectById(id: string | undefined): void {
  const ref = id ? refForId(getProject(), id) : null;
  if (ref) useUi.getState().select(ref);
}

/** Auto-arrange, and say so when the drawer has no room for everything. */
function arrangeAll(): void {
  const left = autoArrangeAll();
  if (left > 0) {
    useUi
      .getState()
      .toast(`${left} ${left === 1 ? 'tool does' : 'tools do'} not fit in the free space and ${left === 1 ? 'was' : 'were'} left where ${left === 1 ? 'it was' : 'they were'}. Make room (move or shrink a bin or an empty area) or use a larger grid.`, 'error');
  }
}

export function Workbench() {
  const tools = useProjectStore((s) => s.project.tools);
  const features = useProjectStore((s) => s.project.features);
  const drawer = useProjectStore((s) => s.project.kind === 'drawer');
  const mode = useUi((s) => s.workbenchMode);
  const selectedToolId = useUi((s) => s.selectedToolId);
  const snapEnabled = useUi((s) => s.snapEnabled);
  const showTools = useUi((s) => s.showToolsIn3d);
  const foamLook = useUi((s) => s.foamLook);
  const explode = useUi((s) => s.explode);
  const derived = useDerived();
  const set = useUi.getState().set;
  const [ratio, setRatio] = useState(0.56);
  const [resizing, setResizing] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  const unplaced = tools.filter((t) => !t.placement);
  const selected = tools.find((t) => t.id === selectedToolId) ?? null;
  const pieces = derived.plan?.pieces.length ?? 0;
  const warnings = useMemo(
    () => humanizeWarnings(derived.plan?.warnings ?? [], tools, derived.issues, features),
    [derived.plan, derived.issues, tools, features],
  );
  // A cut that comes close to a seam between two printed pieces is a warning (thin wall at the
  // piece face); one that runs across a seam is by design and only worth a quiet line.
  const seams = useMemo(() => {
    const names = new Map<string, string>();
    for (const t of tools) names.set(t.id, t.name);
    for (const f of features) names.set(f.id, f.name);
    const crowds = derived.seamNotes.filter((n) => n.kind === 'crowds').map((n) => ({ id: n.ownerId, text: humanizeSeamNote(n.message, tools, features) }));
    const crossing = [...new Set(derived.seamNotes.filter((n) => n.kind === 'crosses').map((n) => n.ownerId))];
    const list = crossing.slice(0, 4).map((id) => `"${names.get(id) ?? 'an item'}"`);
    const crosses =
      crossing.length === 0
        ? null
        : {
            id: crossing[0]!,
            text: `${list.join(', ')}${crossing.length > list.length ? ` and ${crossing.length - list.length} more` : ''} ${crossing.length === 1 ? 'runs' : 'run'} across a seam between two printed pieces. That is fine: each piece gets its part of the cut.`,
          };
    return { crowds, crosses };
  }, [derived.seamNotes, tools, features]);
  const show2d = mode !== '3d';
  const show3d = mode !== '2d';

  const onDividerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    setResizing(true);
    const move = (ev: PointerEvent) => {
      const rect = bodyRef.current?.getBoundingClientRect();
      if (!rect) return;
      setRatio(Math.max(0.2, Math.min(0.8, (ev.clientX - rect.left) / rect.width)));
    };
    const up = () => {
      setResizing(false);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };

  return (
    <div className="stage">
      <div className="stage-toolbar">
        <Segmented<WorkbenchMode>
          ariaLabel="View"
          value={mode}
          onChange={(v) => set({ workbenchMode: v })}
          options={[
            { value: '2d', label: <><Icon name="square" /> 2D</> },
            { value: 'split', label: <><Icon name="split" /> Split</> },
            { value: '3d', label: <><Icon name="cube" /> 3D</> },
          ]}
        />
        <span className="sep" />
        <AddMenu />
        <span className="sep" />
        <Button small icon="arrange" disabled={tools.length === 0} onClick={arrangeAll} tip={drawer ? 'Pack every tool inside the drawer, around bins, empty areas and the other items (the grid stays as it is)' : 'Pack every tool around the other items and resize the bin'}>
          Auto-arrange
        </Button>
        {!drawer && (
          <Button small icon="fit" disabled={!tools.some((t) => t.placement)} onClick={fitBinNow} tip="Smallest grid that holds the placed tools">
            Fit bin
          </Button>
        )}
        <Button
          small
          icon="align"
          disabled={!selected?.placement}
          onClick={() => selected && autoAlignTool(selected.id)}
          tip="Turn the selected tool parallel to the grid"
        >
          Auto-align
        </Button>
        <span className="sep" />
        <IconButton icon="magnet" tip={snapEnabled ? 'Snapping on (hold Alt to bypass)' : 'Snapping off'} active={snapEnabled} onClick={() => set({ snapEnabled: !snapEnabled })} />
        <RotateSnapControl />
        <IconButton icon="fit" tip="Fit the view" onClick={() => set({ fitNonce: useUi.getState().fitNonce + 1 })} />
        {show3d && (
          <>
            <span className="sep" />
            <IconButton icon="eye" tip="Show the tools in their pockets" active={showTools} onClick={() => set({ showToolsIn3d: !showTools })} />
            <IconButton icon="layers" tip="Two-tone foam look" active={foamLook} onClick={() => set({ foamLook: !foamLook })} />
            <IconButton
              icon="explode"
              tip={pieces > 1 ? 'Pull the pieces apart' : 'Pull the pieces apart (the bin is one piece)'}
              active={explode}
              disabled={pieces < 2}
              onClick={() => set({ explode: !explode })}
            />
            <IconButton icon="cube" tip="3D view from the front-left" onClick={() => set({ camPreset: { name: 'iso', nonce: useUi.getState().camPreset.nonce + 1 } })} />
            <IconButton icon="top" tip="3D view from above" tipSide="left" onClick={() => set({ camPreset: { name: 'top', nonce: useUi.getState().camPreset.nonce + 1 } })} />
          </>
        )}
      </div>

      <div className="stage-body" ref={bodyRef}>
        {show2d && (
          <div style={{ display: 'flex', flex: show3d ? `0 0 ${ratio * 100}%` : '1 1 auto', minWidth: 0 }}>
            <LayoutCanvas />
          </div>
        )}
        {show2d && show3d && <div className={resizing ? 'split-divider dragging' : 'split-divider'} onPointerDown={onDividerDown} />}
        {show3d && (
          <div style={{ display: 'flex', flex: '1 1 0', minWidth: 0 }}>
            <Suspense
              fallback={
                <div className="canvas-host">
                  <div className="stage-chip top">
                    <span className="spinner" /> Loading the 3D view…
                  </div>
                </div>
              }
            >
              <Preview3D />
            </Suspense>
          </div>
        )}
      </div>

      {unplaced.length > 0 && <Tray tools={unplaced} />}

      {(derived.issues.length > 0 || warnings.length > 0 || derived.error || seams.crowds.length > 0 || seams.crosses) && (
        <div className="issues" role="status">
          {derived.error && (
            <div className="issue error">
              <Icon name="alert" />
              <span>The bin could not be built: {derived.error}</span>
            </div>
          )}
          {derived.issues.map((issue, i) => (
            <button
              type="button"
              key={`i${i}`}
              className={`issue ${issue.severity}`}
              onClick={() => selectById(issue.toolIds[0])}
            >
              <Icon name="alert" />
              <span>{issue.message}</span>
            </button>
          ))}
          {seams.crowds.map((n, i) => (
            <button type="button" key={`s${i}`} className="issue warning" onClick={() => selectById(n.id)}>
              <Icon name="alert" />
              <span>{n.text}</span>
            </button>
          ))}
          {warnings.map((w, i) => (
            <div key={`w${i}`} className="issue warning">
              <Icon name="alert" />
              <span>{w}</span>
            </div>
          ))}
          {seams.crosses && (
            <button type="button" className="issue quiet" onClick={() => selectById(seams.crosses?.id)}>
              <Icon name="info" />
              <span>{seams.crosses.text}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
