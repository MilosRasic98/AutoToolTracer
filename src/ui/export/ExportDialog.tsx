/** Export dialog: 3MF / STL from the mesh kernel at full quality, STEP from OpenCascade (lazy). */
import { useEffect, useRef, useState } from 'react';
import { createMeshClient, type MeshClient } from '@/cad/client';
import { createStepClient, type StepClient } from '@/cad/step/client';
import { useDerived } from '@/state/derived';
import { assembleMeshExports, pieceDisplayName, pieceFitsBed, pieceKindLabel, sanitizeBaseName, stepExportFile, type ExportFile } from '@/state/exportFiles';
import { exportBaseName, selectedPieces, selectionState, withAllTicked, withPieceTicked } from '@/state/exportSelection';
import { humanizeWarnings } from '@/state/messages';
import { downloadBytes } from '@/state/persistence';
import { getProject, useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';
import { Button, IconButton, Note } from '../components/controls';
import { Icon } from '../components/icons';

/** Export meshes are finer than the preview and never simplify the traced polygons. */
const EXPORT_MESH_OPTS = { tolMm: 0.01, polygonTolMm: 0 };

let stepClient: StepClient | null = null;
let exportMesher: MeshClient | null = null;

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

interface Progress {
  text: string;
  fraction: number;
}

export function ExportDialog() {
  const tools = useProjectStore((s) => s.project.tools);
  const bin = useProjectStore((s) => s.project.bin);
  const features = useProjectStore((s) => s.project.features);
  const regions = useProjectStore((s) => s.project.regions);
  // the same plan the workbench and the 3D view show (regions only count in a drawer project)
  const derived = useDerived();
  const [threeMf, setThreeMf] = useState(true);
  const [stl, setStl] = useState(false);
  const [step, setStep] = useState(false);
  const [name, setName] = useState(() => {
    // The project's name, unless it was never given one.
    const project = getProject();
    if (project.name && !/^untitled/i.test(project.name)) return project.name;
    const placed = project.tools.filter((t) => t.placement);
    return placed.length === 1 ? `${placed[0]!.name} holder` : 'tool holder';
  });
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [files, setFiles] = useState<ExportFile[]>([]);
  // ids of the pieces NOT to export: new pieces start ticked, stale ids are ignored
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(() => new Set());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true; // (re)mount: StrictMode mounts twice in development
    return () => {
      alive.current = false;
    };
  }, []);

  const close = () => {
    if (!progress) useUi.getState().set({ exportOpen: false });
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress]);

  const plan = derived.plan;
  const pieces = plan?.pieces ?? [];
  const bins = pieces.filter((p) => p.kind === 'bin').length;
  const holders = pieces.length - bins;
  const plainBlock = holders > 0 && derived.cutouts.length === 0;
  const errors = derived.issues.filter((i) => i.severity === 'error');
  const nothing = !threeMf && !stl && !step;
  const pickable = pieces.length > 1;
  const selected = pickable ? selectedPieces(pieces, unticked) : pieces;
  const pickState = selectionState(pieces, pickable ? unticked : new Set());
  const subset = selected.length < pieces.length;
  const one = selected.length === 1;
  const baseName = exportBaseName(name, pieces, selected);

  const run = async () => {
    if (!plan || selected.length === 0) return;
    setError(null);
    setFiles([]);
    const out: ExportFile[] = [];
    try {
      if (threeMf || stl) {
        setProgress({ text: 'Building the print meshes…', fraction: 0.1 });
        if (!exportMesher) exportMesher = createMeshClient();
        const meshes = await exportMesher.meshPlan({ ...plan, pieces: selected }, EXPORT_MESH_OPTS);
        if (!alive.current) return;
        setProgress({ text: 'Writing files…', fraction: step ? 0.3 : 0.9 });
        out.push(...assembleMeshExports({ baseName, pieces: selected, meshes, threeMf, stl }));
      }
      if (step) {
        setProgress({ text: 'Loading the CAD kernel (23 MB, first time only)…', fraction: threeMf || stl ? 0.3 : 0.05 });
        if (!stepClient) stepClient = createStepClient();
        const base = threeMf || stl ? 0.3 : 0.05;
        const bytes = await stepClient.buildStep(selected, {
          onProgress: (stage, fraction) => {
            if (alive.current) setProgress({ text: `STEP: ${stage}`, fraction: base + (1 - base) * fraction });
          },
        });
        if (!alive.current) return;
        out.push(stepExportFile(baseName, bytes));
      }
      setFiles(out);
      for (const f of out) downloadBytes(f.name, f.bytes, f.mime);
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (alive.current) setProgress(null);
    }
  };

  return (
    <div className="scrim" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label="Export">
        <div className="dialog-head">
          <h2>{bins > 0 ? 'Export the holder and bins' : 'Export the holder'}</h2>
          <IconButton icon="x" tip="Close" tipSide="left" onClick={close} disabled={!!progress} />
        </div>
        <div className="dialog-body">
          {plainBlock && <Note kind="warn">Nothing is cut into the holder yet (no tool on the bin, no holes, no tray): it would be exported as a plain solid block.</Note>}
          {errors.length > 0 && (
            <Note kind="error">
              {errors.length === 1 ? 'There is 1 layout error' : `There are ${errors.length} layout errors`} (for example: {errors[0]!.message}) You can still export, but check the result.
            </Note>
          )}
          {humanizeWarnings(plan?.warnings ?? [], tools, derived.issues, features).map((w, i) => (
            <Note key={i} kind="warn">
              {w}
            </Note>
          ))}

          <div className="field">
            <label htmlFor="export-name">File name</label>
            <input
              id="export-name"
              className="input"
              style={{ width: 260 }}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.stopPropagation()}
            />
          </div>
          <div className="hint" style={{ marginTop: -6 }}>
            Saved as <span className="mono">{sanitizeBaseName(baseName)}</span>.3mf / .stl / .step
          </div>

          <label className="check-row">
            <input type="checkbox" aria-label="3MF" checked={threeMf} onChange={(e) => setThreeMf(e.target.checked)} />
            <span>
              <span className="t">3MF</span>
              <div className="d">
                {!subset
                  ? `For the slicer. One file; every piece is a separate object${pieces.length > 1 ? ', spread out side by side on the plate ready to print' : ''}.`
                  : one
                    ? 'For the slicer. One file with the selected piece.'
                    : 'For the slicer. One file; each selected piece is a separate object, spread out side by side on the plate ready to print.'}
              </div>
            </span>
          </label>
          <label className="check-row">
            <input type="checkbox" aria-label="STL" checked={stl} onChange={(e) => setStl(e.target.checked)} />
            <span>
              <span className="t">STL</span>
              <div className="d">
                {!subset
                  ? `One file per piece${pieces.length > 1 ? ', zipped together. Each piece sits at its own origin' : ''}.`
                  : one
                    ? 'One file with the selected piece.'
                    : 'One file per selected piece, zipped together. Each piece sits at its own origin.'}
              </div>
            </span>
          </label>
          <label className="check-row">
            <input type="checkbox" aria-label="STEP" checked={step} onChange={(e) => setStep(e.target.checked)} />
            <span>
              <span className="t">STEP</span>
              <div className="d">
                Editable CAD solid with smooth pocket walls
                {pieces.length <= 1
                  ? ''
                  : one
                    ? '. The piece stays in its assembled position (where it sits in the drawer)'
                    : `. The ${subset ? 'selected ' : ''}pieces stay in their assembled position (as they sit in the drawer), not spread out for printing`}
                . Loads a 23 MB CAD kernel the first time and takes a few seconds.
              </div>
            </span>
          </label>

          <div>
            <table className="piece-table">
              <thead>
                <tr>
                  {pickable && (
                    <th className="piece-pick">
                      <input
                        type="checkbox"
                        aria-label="Export all pieces"
                        checked={pickState === 'all'}
                        ref={(el) => {
                          if (el) el.indeterminate = pickState === 'some';
                        }}
                        disabled={!!progress}
                        onChange={(e) => setUnticked(withAllTicked(pieces, e.target.checked))}
                      />
                    </th>
                  )}
                  <th>Piece</th>
                  <th>Kind</th>
                  <th>Grid</th>
                  <th>Size (mm)</th>
                  <th>Bed {bin.bedSizeMm.x}×{bin.bedSizeMm.y}</th>
                </tr>
              </thead>
              <tbody>
                {pieces.map((p) => {
                  const fits = pieceFitsBed(p, bin.bedSizeMm);
                  const label = pieceDisplayName(p, regions);
                  const ticked = !unticked.has(p.id);
                  return (
                    <tr key={p.id} className={pickable && !ticked ? 'off' : undefined}>
                      {pickable && (
                        <td className="piece-pick">
                          <input
                            type="checkbox"
                            aria-label={`Export ${label}`}
                            checked={ticked}
                            disabled={!!progress}
                            onChange={(e) => setUnticked((u) => withPieceTicked(u, p.id, e.target.checked))}
                          />
                        </td>
                      )}
                      <td>
                        {label}
                        <div className="mono piece-file">{p.name}</div>
                      </td>
                      <td>{pieceKindLabel(p)}</td>
                      <td>
                        {p.cell.nx}×{p.cell.ny}
                      </td>
                      <td>
                        {p.sizeMm.x.toFixed(1)} × {p.sizeMm.y.toFixed(1)} × {p.sizeMm.z.toFixed(1)}
                      </td>
                      <td style={{ color: fits ? 'var(--ok)' : 'var(--danger)' }}>{fits ? 'fits' : 'too big'}</td>
                    </tr>
                  );
                })}
                {pieces.length === 0 && (
                  <tr>
                    <td colSpan={5}>{plan ? 'Nothing to print: no cell of the grid is part of the holder or a regular bin' : 'Nothing to export: the bin could not be built.'}</td>
                  </tr>
                )}
              </tbody>
            </table>
            {pieces.length > 1 && (
              <div className="hint">
                {pieces.length} pieces{bins > 0 ? `: ${holders} of the tool holder, ${bins} regular ${bins === 1 ? 'bin' : 'bins'}` : ''}.{' '}
                {one
                  ? 'The name in small print is the object name in the 3MF and is added to the file name.'
                  : 'The name in small print is the object name in the 3MF and the file name in the STL zip.'}{' '}
                Untick the pieces you do not want to export.
              </div>
            )}
            {pickable && subset && (
              <div className="hint">
                {selected.length === 0 ? 'No piece selected: tick at least one to export.' : `${selected.length} of ${pieces.length} pieces selected.`}
              </div>
            )}
          </div>

          {progress && (
            <div>
              <div className="progress" role="progressbar" aria-valuenow={Math.round(progress.fraction * 100)} aria-valuemin={0} aria-valuemax={100}>
                <div style={{ width: `${Math.round(Math.max(0.03, Math.min(1, progress.fraction)) * 100)}%` }} />
              </div>
              <div className="hint">{progress.text}</div>
            </div>
          )}
          {error && <Note kind="error">The export failed: {error}</Note>}
          {files.length > 0 && !progress && (
            <div>
              <Note kind="ok">
                Done. {files.length === 1 ? 'The file was' : 'The files were'} sent to your downloads. If the browser blocked one, save it here:
              </Note>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 }}>
                {files.map((f) => (
                  <button key={f.name} type="button" className="btn" style={{ justifyContent: 'flex-start' }} onClick={() => downloadBytes(f.name, f.bytes, f.mime)}>
                    <Icon name="download" />
                    <span className="mono">{f.name}</span>
                    <span className="hint-inline num" style={{ marginLeft: 'auto', color: 'var(--text-3)' }}>
                      {fmtBytes(f.bytes.length)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="dialog-foot">
          <Button onClick={close} disabled={!!progress}>
            Close
          </Button>
          <Button variant="primary" icon="download" onClick={() => void run()} disabled={!!progress || nothing || selected.length === 0}>
            {progress ? 'Working…' : 'Export'}
          </Button>
        </div>
      </div>
    </div>
  );
}
