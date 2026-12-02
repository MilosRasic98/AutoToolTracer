/**
 * WASM diagnostics, shown when the URL has `?diag=1`.
 *
 * Loads each WASM library inside its own module Web Worker (via comlink), runs a trivial
 * operation and reports OK / FAIL plus timings. Results are also logged to the console as
 * `[diag] ...` lines and stored on `window.__diag` for automated checks.
 */
import ClipperLib from 'clipper-lib';
import { useEffect, useState } from 'react';
import { createWorkerClient } from '@/core/workerClient';
import type { DiagResult, DiagWorkerApi } from './diagApi';

interface Row {
  id: string;
  label: string;
  where: string;
  status: 'pending' | 'running' | 'done';
  result: DiagResult | null;
}

interface Check {
  id: string;
  label: string;
  where: string;
  run: () => Promise<DiagResult>;
}

const WORKER_TIMEOUT_MS = 120_000;

function workerCheck(id: string, label: string, makeWorker: () => Worker): Check {
  return {
    id,
    label,
    where: 'module worker',
    run: async () => {
      const t0 = performance.now();
      const client = createWorkerClient<DiagWorkerApi>(makeWorker);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out after ${WORKER_TIMEOUT_MS / 1000} s`)), WORKER_TIMEOUT_MS);
        });
        return await Promise.race([client.api.run(), client.failed, timeout]);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, loadMs: performance.now() - t0, opMs: 0, detail: `worker error: ${message}` };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        client.dispose();
      }
    },
  };
}

function clipperCheck(): Check {
  return {
    id: 'clipper',
    label: 'clipper-lib (pure JS)',
    where: 'main thread',
    run: async () => {
      const t0 = performance.now();
      try {
        const scale = 1000;
        const square = [
          { X: 0, Y: 0 },
          { X: 10 * scale, Y: 0 },
          { X: 10 * scale, Y: 10 * scale },
          { X: 0, Y: 10 * scale },
        ];
        const co = new ClipperLib.ClipperOffset(2, 0.005 * scale);
        co.AddPath(square, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
        const out: ClipperLib.Paths = [];
        co.Execute(out, 2 * scale);
        const area = Math.abs(ClipperLib.Clipper.Area(out[0]!)) / (scale * scale);
        const expected = 100 + 80 + Math.PI * 4;
        if (Math.abs(area - expected) > 0.1) throw new Error(`offset area ${area}, expected ${expected}`);
        return {
          ok: true,
          loadMs: 0,
          opMs: performance.now() - t0,
          detail: `round offset of a 10 mm square by 2 mm: area ${area.toFixed(2)} mm2, ${out[0]!.length} vertices`,
        };
      } catch (err) {
        return { ok: false, loadMs: 0, opMs: 0, detail: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

// NOTE: each `new Worker(new URL(...), { type: 'module' })` must be written out literally so Vite
// can detect and bundle the worker.
const CHECKS: Check[] = [
  workerCheck(
    'manifold',
    'manifold-3d',
    () => new Worker(new URL('./manifold.worker.ts', import.meta.url), { type: 'module' }),
  ),
  workerCheck(
    'opencv',
    '@techstark/opencv-js',
    () => new Worker(new URL('./opencv.worker.ts', import.meta.url), { type: 'module' }),
  ),
  workerCheck(
    'opencascade',
    'replicad + replicad-opencascadejs',
    () => new Worker(new URL('./opencascade.worker.ts', import.meta.url), { type: 'module' }),
  ),
  clipperCheck(),
];

declare global {
  interface Window {
    __diag?: { done: boolean; allOk: boolean; results: Record<string, DiagResult> };
  }
}

export default function DiagView() {
  const [rows, setRows] = useState<Row[]>(() =>
    CHECKS.map((c) => ({ id: c.id, label: c.label, where: c.where, status: 'pending', result: null })),
  );
  const [runId, setRunId] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const results: Record<string, DiagResult> = {};
    window.__diag = { done: false, allOk: false, results };
    setRows(CHECKS.map((c) => ({ id: c.id, label: c.label, where: c.where, status: 'pending', result: null })));

    (async () => {
      // Sequential, so the timings are not skewed by the libraries competing for the CPU.
      for (const check of CHECKS) {
        if (cancelled) return;
        setRows((prev) => prev.map((r) => (r.id === check.id ? { ...r, status: 'running' } : r)));
        const result = await check.run();
        if (cancelled) return;
        results[check.id] = result;
        console.info(
          `[diag] ${check.label}: ${result.ok ? 'OK' : 'FAIL'} load ${result.loadMs.toFixed(0)} ms, op ${result.opMs.toFixed(0)} ms - ${result.detail}`,
        );
        setRows((prev) => prev.map((r) => (r.id === check.id ? { ...r, status: 'done', result } : r)));
      }
      const allOk = CHECKS.every((c) => results[c.id]?.ok);
      window.__diag = { done: true, allOk, results };
      console.info(`[diag] finished: ${allOk ? 'ALL OK' : 'SOME FAILED'}`);
    })();

    return () => {
      cancelled = true;
    };
  }, [runId]);

  const done = rows.every((r) => r.status === 'done');
  const allOk = done && rows.every((r) => r.result?.ok);

  return (
    <main className="diag">
      <h1>WASM diagnostics</h1>
      <p className="diag-meta">
        mode: {import.meta.env.MODE} · base: <code>{import.meta.env.BASE_URL}</code> · cores:{' '}
        {navigator.hardwareConcurrency} · crossOriginIsolated: {String(globalThis.crossOriginIsolated)}
      </p>
      <table className="diag-table">
        <thead>
          <tr>
            <th>library</th>
            <th>runs in</th>
            <th>status</th>
            <th>load</th>
            <th>op</th>
            <th>detail</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} data-diag-id={row.id} data-diag-status={row.result ? (row.result.ok ? 'ok' : 'fail') : row.status}>
              <td>{row.label}</td>
              <td>{row.where}</td>
              <td className={row.result ? (row.result.ok ? 'diag-ok' : 'diag-fail') : 'diag-wait'}>
                {row.result ? (row.result.ok ? 'OK' : 'FAIL') : row.status === 'running' ? 'running…' : 'pending'}
              </td>
              <td>{row.result ? `${row.result.loadMs.toFixed(0)} ms` : ''}</td>
              <td>{row.result ? `${row.result.opMs.toFixed(0)} ms` : ''}</td>
              <td className="diag-detail">{row.result?.detail ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p id="diag-summary" className={done ? (allOk ? 'diag-ok' : 'diag-fail') : 'diag-wait'}>
        {done ? (allOk ? 'ALL OK' : 'SOME CHECKS FAILED') : 'running…'}
      </p>
      <p>
        <button type="button" onClick={() => setRunId((n) => n + 1)} disabled={!done}>
          Run again
        </button>{' '}
        <a href="./">Back to the app</a>
      </p>
    </main>
  );
}
