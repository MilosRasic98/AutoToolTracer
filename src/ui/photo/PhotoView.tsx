/**
 * Photo view: the photo with the detected coin and blobs on top, plus the tools to correct them
 * (pick / drag the coin, brush the mask, measure a distance).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { applyAffine } from '@/core/geometry2d';
import type { DetectedBlob, EllipsePx, MaskStroke, PhotoRecord, Vec2 } from '@/core/types';
import { addStroke, setCoinOverride, toggleBlobUse } from '@/state/actions';
import { retryDetection } from '@/state/detection';
import { isPhotoUnreadable } from '@/state/imageCache';
import { boxIoU, MATCH_MIN_IOU } from '@/state/relink';
import { projectToken, useProjectStore } from '@/state/store';
import { useUi, type PhotoTool } from '@/state/ui';
import { vision } from '@/state/visionService';
import { Button, IconButton } from '../components/controls';
import { useElementSize, useLatest } from '../hooks';

interface View {
  s: number; // screen px per photo px
  tx: number;
  ty: number;
}

const COIN_COLOR = '#35c2ff';

function blobPath(b: DetectedBlob): string {
  const ring = (r: Vec2[]) => (r.length ? `M${r.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join('L')}Z` : '');
  return ring(b.outerPx) + b.holesPx.map(ring).join('');
}

const blobPaths = new WeakMap<DetectedBlob, string>();
function cachedBlobPath(b: DetectedBlob): string {
  let d = blobPaths.get(b);
  if (d === undefined) {
    d = blobPath(b);
    blobPaths.set(b, d);
  }
  return d;
}

function strokePath(s: MaskStroke): string {
  if (s.points.length === 0) return '';
  const p0 = s.points[0]!;
  if (s.points.length === 1) return `M${p0.x} ${p0.y}l0.01 0`;
  return `M${s.points.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join('L')}`;
}

type Gesture =
  | { kind: 'pan'; sx: number; sy: number; view0: View; moved: boolean; blobId: string | null }
  | { kind: 'coin-move'; start: Vec2; e0: EllipsePx }
  | { kind: 'coin-rim'; e0: EllipsePx; d0: number }
  | { kind: 'brush'; mode: 'add' | 'erase' };

export function PhotoView({ photo }: { photo: PhotoRecord }) {
  const tools = useProjectStore((s) => s.project.tools);
  const tool = useUi((s) => s.photoTool);
  const brushRadiusPx = useUi((s) => s.brushRadiusPx);
  const busy = useUi((s) => !!s.busyPhotos[photo.id]);
  const error = useUi((s) => s.photoErrors[photo.id]);
  const fitNonce = useUi((s) => s.fitNonce);
  const set = useUi.getState().set;

  const hostRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const size = useElementSize(hostRef);
  const [view, setView] = useState<View>({ s: 0.3, tx: 0, ty: 0 });
  const viewRef = useLatest(view);
  const userView = useRef(false);
  const gesture = useRef<Gesture | null>(null);
  const [panning, setPanning] = useState(false);
  const [draft, setDraft] = useState<Vec2[] | null>(null);
  const draftRef = useRef<Vec2[]>([]);
  const [cursor, setCursor] = useState<Vec2 | null>(null);
  const [measure, setMeasure] = useState<{ a: Vec2; b: Vec2 | null } | null>(null);
  const [picking, setPicking] = useState(false);

  const { width: PW, height: PH } = photo.size;

  const fit = useCallback(() => {
    if (size.w < 10 || size.h < 10 || PW < 1 || PH < 1) return;
    const s = Math.min((size.w - 32) / PW, (size.h - 32) / PH);
    setView({ s, tx: (size.w - PW * s) / 2, ty: (size.h - PH * s) / 2 });
  }, [size.w, size.h, PW, PH]);

  useEffect(() => {
    if (!userView.current) fit();
  }, [fit]);
  useEffect(() => {
    userView.current = false;
    fit();
    setMeasure(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitNonce, photo.id]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const v = viewRef.current;
      const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016));
      const s = Math.max(0.02, Math.min(40, v.s * factor));
      const px = (sx - v.tx) / v.s;
      const py = (sy - v.ty) / v.s;
      userView.current = true;
      setView({ s, tx: sx - px * s, ty: sy - py * s });
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, [viewRef]);

  const toPx = (e: { clientX: number; clientY: number }): Vec2 => {
    const rect = (svgRef.current as SVGSVGElement).getBoundingClientRect();
    const v = viewRef.current;
    return { x: (e.clientX - rect.left - v.tx) / v.s, y: (e.clientY - rect.top - v.ty) / v.s };
  };
  const toScreen = (p: Vec2): Vec2 => ({ x: p.x * view.s + view.tx, y: p.y * view.s + view.ty });

  const blobs = photo.analysis?.blobs ?? [];
  const usedBlobIds = useMemo(() => {
    const used = new Set<string>();
    for (const b of blobs) {
      if (b.kind === 'coin') continue;
      if (tools.some((t) => t.photoId === photo.id && !t.detached && t.blobBoxPx && boxIoU(t.blobBoxPx, b.bboxPx) >= MATCH_MIN_IOU)) {
        used.add(b.id);
      }
    }
    return used;
  }, [blobs, tools, photo.id]);

  const ellipse = photo.coinOverride ?? photo.analysis?.coin?.ellipse ?? null;

  const pickCoin = async (p: Vec2) => {
    const guess = ellipse ? ellipse.rx : Math.min(PW, PH) / 14;
    setPicking(true);
    // the answer belongs to the project that is open now (a copy of it has a photo with this id too)
    const stillOpen = projectToken();
    try {
      const hit = await vision.refineCoinAt(photo.id, { cx: p.x, cy: p.y, r: guess });
      if (hit === undefined || !stillOpen()) return; // superseded by a newer click / another project was opened
      if (hit) {
        setCoinOverride(photo.id, hit.ellipse);
        useUi.getState().toast('Coin set. Check that the ring sits on its outer edge.');
        set({ photoTool: 'pan' });
      } else {
        setCoinOverride(photo.id, { cx: p.x, cy: p.y, rx: guess, ry: guess, angleRad: 0 });
        useUi.getState().toast('No clear coin edge there. A circle was placed instead: drag its centre and rim to match the coin.', 'error');
        set({ photoTool: 'pan' });
      }
    } catch (e) {
      if (stillOpen()) useUi.getState().toast(`Could not look for the coin: ${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setPicking(false);
    }
  };

  const onPointerDown = (e: RPointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    const svg = svgRef.current as SVGSVGElement;
    const target = (e.target as Element).closest('[data-role]');
    const role = target?.getAttribute('data-role') ?? null;
    const p = toPx(e);
    const active: PhotoTool = e.button === 1 ? 'pan' : tool;
    svg.setPointerCapture(e.pointerId);

    // The coin handles are only live with the hand tool: in pick mode a click on the middle of
    // the coin (right where the centre handle would be) must pick, not drag.
    if (e.button === 0 && ellipse && (role === 'coin-move' || role === 'coin-rim') && active === 'pan') {
      useProjectStore.getState().beginGesture();
      gesture.current =
        role === 'coin-move'
          ? { kind: 'coin-move', start: p, e0: ellipse }
          : { kind: 'coin-rim', e0: ellipse, d0: Math.max(1, Math.hypot(p.x - ellipse.cx, p.y - ellipse.cy)) };
      return;
    }
    if (active === 'pickCoin') {
      void pickCoin(p);
      return;
    }
    if (active === 'brushAdd' || active === 'brushErase') {
      draftRef.current = [p];
      setDraft([p]);
      gesture.current = { kind: 'brush', mode: active === 'brushAdd' ? 'add' : 'erase' };
      return;
    }
    if (active === 'measure') {
      setMeasure((m) => (!m || m.b ? { a: p, b: null } : { a: m.a, b: p }));
      return;
    }
    gesture.current = {
      kind: 'pan',
      sx: e.clientX,
      sy: e.clientY,
      view0: viewRef.current,
      moved: false,
      blobId: e.button === 0 && role === 'blob' ? target?.getAttribute('data-id') ?? null : null,
    };
    setPanning(true);
  };

  const onPointerMove = (e: RPointerEvent<SVGSVGElement>) => {
    const p = toPx(e);
    if (tool === 'brushAdd' || tool === 'brushErase' || (tool === 'measure' && measure && !measure.b)) setCursor(p);
    const g = gesture.current;
    if (!g) return;
    switch (g.kind) {
      case 'pan': {
        const dx = e.clientX - g.sx;
        const dy = e.clientY - g.sy;
        if (!g.moved && Math.hypot(dx, dy) < 3) return;
        g.moved = true;
        userView.current = true;
        setView({ s: g.view0.s, tx: g.view0.tx + dx, ty: g.view0.ty + dy });
        return;
      }
      case 'coin-move':
        setCoinOverride(photo.id, { ...g.e0, cx: g.e0.cx + p.x - g.start.x, cy: g.e0.cy + p.y - g.start.y });
        return;
      case 'coin-rim': {
        const k = Math.max(0.05, Math.hypot(p.x - g.e0.cx, p.y - g.e0.cy) / g.d0);
        setCoinOverride(photo.id, { ...g.e0, rx: g.e0.rx * k, ry: g.e0.ry * k });
        return;
      }
      case 'brush': {
        const pts = draftRef.current;
        const last = pts[pts.length - 1]!;
        if (Math.hypot(p.x - last.x, p.y - last.y) * viewRef.current.s < 2) return;
        pts.push(p);
        setDraft(pts.slice());
        return;
      }
    }
  };

  const onPointerUp = (e: RPointerEvent<SVGSVGElement>) => {
    const g = gesture.current;
    gesture.current = null;
    setPanning(false);
    try {
      (svgRef.current as SVGSVGElement).releasePointerCapture(e.pointerId);
    } catch {
      /* not captured */
    }
    if (!g) return;
    if (g.kind === 'pan') {
      if (!g.moved && g.blobId) toggleBlobUse(photo.id, g.blobId);
      return;
    }
    if (g.kind === 'brush') {
      const points = draftRef.current.map((q) => ({ x: Math.round(q.x * 10) / 10, y: Math.round(q.y * 10) / 10 }));
      draftRef.current = [];
      setDraft(null);
      if (points.length > 0) addStroke(photo.id, { mode: g.mode, radiusPx: brushRadiusPx, points });
      return;
    }
    useProjectStore.getState().endGesture();
  };

  // ---- measurement ----
  const measureEnd = measure ? measure.b ?? cursor : null;
  let measureLabel: string | null = null;
  if (measure && measureEnd) {
    if (photo.calibration) {
      const a = applyAffine(photo.calibration.pxToMm, measure.a);
      const b = applyAffine(photo.calibration.pxToMm, measureEnd);
      measureLabel = `${Math.hypot(a.x - b.x, a.y - b.y).toFixed(1)} mm`;
    } else {
      measureLabel = `${Math.hypot(measure.a.x - measureEnd.x, measure.a.y - measureEnd.y).toFixed(0)} px (no coin yet)`;
    }
  }

  const sw = (px: number) => px / view.s; // constant screen-size stroke in photo units
  const ec = ellipse ? toScreen({ x: ellipse.cx, y: ellipse.cy }) : null;
  const rim = ellipse
    ? toScreen({ x: ellipse.cx + Math.cos(ellipse.angleRad) * ellipse.rx, y: ellipse.cy + Math.sin(ellipse.angleRad) * ellipse.rx })
    : null;
  const brushing = tool === 'brushAdd' || tool === 'brushErase';
  const toolCount = usedBlobIds.size;

  return (
    <div className="stage">
      <div className="stage-toolbar">
        <IconButton icon="hand" tip="Move the view / click an outline to use it or not" active={tool === 'pan'} onClick={() => set({ photoTool: 'pan' })} tipSide="right" />
        <IconButton icon="target" tip="Pick the coin: click on it" active={tool === 'pickCoin'} onClick={() => set({ photoTool: 'pickCoin' })} />
        <span className="sep" />
        <IconButton icon="brushAdd" tip="Brush: this IS part of a tool" active={tool === 'brushAdd'} onClick={() => set({ photoTool: 'brushAdd' })} />
        <IconButton icon="brushErase" tip="Brush: this is NOT part of a tool (shadow, clutter)" active={tool === 'brushErase'} onClick={() => set({ photoTool: 'brushErase' })} />
        {brushing && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, width: 170 }}>
            <span className="hint-inline" style={{ color: 'var(--text-2)', fontSize: 12 }}>
              Size
            </span>
            <input
              type="range"
              min={3}
              max={Math.max(60, Math.round(Math.max(PW, PH) / 12))}
              step={1}
              value={brushRadiusPx}
              aria-label="Brush size"
              onChange={(e) => set({ brushRadiusPx: Number(e.target.value) || 24 })}
            />
          </label>
        )}
        <span className="sep" />
        <IconButton icon="ruler" tip="Measure: click two points" active={tool === 'measure'} onClick={() => (set({ photoTool: 'measure' }), setMeasure(null))} />
        <IconButton icon="fit" tip="Fit the photo" onClick={() => set({ fitNonce: useUi.getState().fitNonce + 1 })} />
        <span style={{ flex: 1 }} />
        <Button small variant={toolCount > 0 ? 'primary' : undefined} icon="bench" disabled={tools.length === 0} onClick={() => set({ view: 'workbench' })} tipSide="left" tip="Lay the tools out on the bin">
          Lay out {toolCount > 0 ? `${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}` : 'tools'}
        </Button>
      </div>

      <div className="stage-body">
        <div className="canvas-host" ref={hostRef}>
          <svg
            ref={svgRef}
            className={`photo-svg tool-${tool}${panning ? ' panning' : ''}`}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onPointerLeave={() => setCursor(null)}
          >
            <g transform={`matrix(${view.s} 0 0 ${view.s} ${view.tx} ${view.ty})`}>
              {photo.url && <image href={photo.url} x={0} y={0} width={PW} height={PH} preserveAspectRatio="none" style={{ pointerEvents: 'none' }} />}
              <rect x={0} y={0} width={PW} height={PH} fill="none" stroke="var(--line-strong)" strokeWidth={sw(1)} pointerEvents="none" />

              {photo.strokes.map((s, i) => (
                <path
                  key={i}
                  d={strokePath(s)}
                  fill="none"
                  stroke={s.mode === 'add' ? '#3ddc84' : '#ff5b4d'}
                  strokeOpacity={0.3}
                  strokeWidth={s.radiusPx * 2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  pointerEvents="none"
                />
              ))}

              {blobs.map((b) => {
                if (b.kind === 'coin') return null;
                const used = usedBlobIds.has(b.id);
                return (
                  <path
                    key={b.id}
                    data-role="blob"
                    data-id={b.id}
                    d={cachedBlobPath(b)}
                    fillRule="evenodd"
                    fill={used ? 'rgba(242,106,27,0.16)' : 'rgba(255,255,255,0.04)'}
                    stroke={used ? 'var(--underlay)' : b.kind === 'noise' ? 'rgba(255,255,255,0.55)' : '#ffffff'}
                    strokeWidth={sw(used ? 2 : 1.3)}
                    strokeDasharray={used ? undefined : `${sw(5)} ${sw(4)}`}
                    style={{ cursor: tool === 'pan' ? 'pointer' : undefined, paintOrder: 'stroke' }}
                  >
                    <title>{used ? 'Used as a tool: click to stop using it' : 'Not used: click to make it a tool'}</title>
                  </path>
                );
              })}

              {draft && (
                <path
                  d={strokePath({ mode: 'add', radiusPx: brushRadiusPx, points: draft })}
                  fill="none"
                  stroke={tool === 'brushErase' ? '#ff5b4d' : '#3ddc84'}
                  strokeOpacity={0.45}
                  strokeWidth={brushRadiusPx * 2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  pointerEvents="none"
                />
              )}

              {ellipse && (
                <ellipse
                  cx={ellipse.cx}
                  cy={ellipse.cy}
                  rx={ellipse.rx}
                  ry={ellipse.ry}
                  transform={`rotate(${(ellipse.angleRad * 180) / Math.PI} ${ellipse.cx} ${ellipse.cy})`}
                  fill="rgba(53,194,255,0.10)"
                  stroke={COIN_COLOR}
                  strokeWidth={sw(2)}
                  pointerEvents="none"
                />
              )}

              {brushing && cursor && (
                <circle cx={cursor.x} cy={cursor.y} r={brushRadiusPx} fill="none" stroke={tool === 'brushErase' ? '#ff5b4d' : '#3ddc84'} strokeWidth={sw(1.5)} pointerEvents="none" />
              )}
            </g>

            {/* screen-space overlay */}
            {ellipse && ec && rim && (
              <g>
                <text x={ec.x} y={ec.y - ellipse.rx * view.s - 11} textAnchor="middle" className="wb-label" style={{ fill: COIN_COLOR, paintOrder: 'stroke', stroke: 'rgba(0,0,0,0.75)', strokeWidth: 3 }}>
                  coin ⌀ {photo.coinDiameterMm} mm{photo.coinOverride ? ' · set by hand' : ''}
                </text>
                {tool === 'pan' && (
                  <>
                    <circle data-role="coin-move" cx={ec.x} cy={ec.y} r={6} fill={COIN_COLOR} stroke="#fff" strokeWidth={1.5} style={{ cursor: 'move' }}>
                      <title>Drag to move the coin marker</title>
                    </circle>
                    <circle data-role="coin-rim" cx={rim.x} cy={rim.y} r={5} fill="#fff" stroke={COIN_COLOR} strokeWidth={2} style={{ cursor: 'ew-resize' }}>
                      <title>Drag to resize the coin marker</title>
                    </circle>
                  </>
                )}
              </g>
            )}
            {measure && measureEnd && (
              <g pointerEvents="none">
                {(() => {
                  const a = toScreen(measure.a);
                  const b = toScreen(measureEnd);
                  return (
                    <>
                      <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#000" strokeOpacity={0.6} strokeWidth={4} />
                      <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#ffe066" strokeWidth={1.6} />
                      <circle cx={a.x} cy={a.y} r={3.5} fill="#ffe066" stroke="#000" />
                      <circle cx={b.x} cy={b.y} r={3.5} fill="#ffe066" stroke="#000" />
                      <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 9} textAnchor="middle" className="wb-label" style={{ fill: '#ffe066', fontSize: 13, fontWeight: 600, paintOrder: 'stroke', stroke: 'rgba(0,0,0,0.8)', strokeWidth: 3.5 }}>
                        {measureLabel}
                      </text>
                    </>
                  );
                })()}
              </g>
            )}
          </svg>

          {(busy || picking) && (
            <div className="stage-chip top">
              <span className="spinner" /> {picking ? 'Looking for the coin…' : photo.analysis ? 'Updating detection…' : 'Detecting coin and tools…'}
            </div>
          )}
          {error && !busy && (
            <div className="stage-chip top interactive" style={{ color: 'var(--danger)' }}>
              Detection failed: {error}
              <button type="button" className="btn small" onClick={() => retryDetection(photo.id)}>
                Try again
              </button>
            </div>
          )}
          {isPhotoUnreadable(photo.id) && (
            <div className="stage-empty">
              <div className="welcome">
                <h2>This photo could not be opened this time</h2>
                <p>
                  The browser failed to decode it (usually it ran short of memory). Nothing is lost: the photo is still stored with the
                  project and is saved and exported as before, and its tools keep their outlines. Reload the page to try again.
                </p>
              </div>
            </div>
          )}
          {!busy && !error && tool === 'pickCoin' && <div className="stage-chip top">Click the middle of the coin.</div>}
          {!busy && !error && tool === 'measure' && (
            <div className="stage-chip top">{!measure ? 'Click the first point.' : !measure.b ? 'Click the second point.' : 'Click again to start a new measurement.'}</div>
          )}
          {!busy && !error && brushing && (
            <div className="stage-chip top">
              {tool === 'brushAdd' ? 'Paint over parts of a tool that were missed.' : 'Paint over shadows or clutter that were picked up.'} Undo with Ctrl/⌘ Z.
            </div>
          )}
          <div className="stage-chip right">
            {PW} × {PH} px · {(view.s * 100).toFixed(0)}%
          </div>
        </div>
      </div>
    </div>
  );
}
