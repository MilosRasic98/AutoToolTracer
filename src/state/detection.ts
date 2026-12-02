/**
 * Automatic detection: whenever a photo's detection inputs (segmentation parameters, brush
 * strokes, manual coin) differ from the ones its stored analysis was computed from, run the
 * vision worker (debounced) and apply the result. The UI never calls the worker for analysis
 * itself; it only edits the inputs.
 */
import type { MaskStroke, PhotoRecord } from '@/core/types';
import { applyAnalysis } from './actions';
import { hasPhoto } from './imageCache';
import { getProject, projectToken, useProjectStore } from './store';
import { useUi } from './ui';
import { vision } from './visionService';

const strokeKeys = new WeakMap<object, string>();

function strokesKey(strokes: MaskStroke[]): string {
  let k = strokeKeys.get(strokes);
  if (k === undefined) {
    // Cheap fingerprint: count, and for each stroke mode / radius / length / end points.
    k = strokes
      .map((s) => {
        const a = s.points[0];
        const b = s.points[s.points.length - 1];
        return `${s.mode[0]}${s.radiusPx.toFixed(1)}:${s.points.length}:${a ? `${a.x.toFixed(1)},${a.y.toFixed(1)}` : ''}:${b ? `${b.x.toFixed(1)},${b.y.toFixed(1)}` : ''}`;
      })
      .join(';');
    strokeKeys.set(strokes, k);
  }
  return k;
}

/** Fingerprint of everything the analysis of a photo depends on. */
export function detectionKey(photo: Pick<PhotoRecord, 'seg' | 'strokes' | 'coinOverride'>): string {
  const s = photo.seg;
  const c = photo.coinOverride;
  return [
    s.sensitivity,
    s.shadowRejection,
    s.cleanup,
    s.minAreaFraction,
    s.refine,
    strokesKey(photo.strokes),
    c ? [c.cx, c.cy, c.rx, c.ry, c.angleRad].map((v) => v.toFixed(2)).join(',') : '-',
  ].join('|');
}

const DEBOUNCE_MS = 260;
const timers = new Map<string, number>();
const running = new Set<string>();
/** key that failed last, per photo: do not retry the same inputs in a loop */
const failed = new Map<string, string>();
/** consecutive analyses that came back superseded (normally 0: runs are serialised per photo) */
let supersededRuns = 0;

function findPhoto(id: string): PhotoRecord | undefined {
  return getProject().photos.find((p) => p.id === id);
}

function needsRun(photo: PhotoRecord): boolean {
  if (!hasPhoto(photo.id)) return false;
  const key = detectionKey(photo);
  if (failed.get(photo.id) === key) return false;
  return !photo.analysis || photo.analysisKey !== key;
}

function schedule(id: string, delay: number): void {
  const old = timers.get(id);
  if (old !== undefined) window.clearTimeout(old);
  timers.set(
    id,
    window.setTimeout(() => {
      timers.delete(id);
      void run(id);
    }, delay),
  );
}

async function run(id: string): Promise<void> {
  if (running.has(id)) return; // the finally block of the running one re-checks
  const photo = findPhoto(id);
  if (!photo || !needsRun(photo)) {
    useUi.getState().setPhotoBusy(id, false);
    return;
  }
  const key = detectionKey(photo);
  // A copy of a project has photos with the same ids: "is there still a photo with this id" does
  // not tell whether the project the analysis was started for is still the open one.
  const stillOpen = projectToken();
  running.add(id);
  useUi.getState().setPhotoBusy(id, true);
  try {
    const analysis = await vision.analyze(id, photo.seg, photo.strokes, { coinOverride: photo.coinOverride });
    // null = superseded inside the worker by a newer request: nothing to apply, the re-check below
    // schedules whatever is still needed.
    const now = stillOpen() ? findPhoto(id) : undefined;
    if (!analysis) {
      supersededRuns++;
    } else if (now && detectionKey(now) === key) {
      // Still the answer to the question being asked: apply it.
      applyAnalysis(id, analysis, key);
      useUi.getState().setPhotoError(id, null);
    }
    // Otherwise the inputs changed while the worker was busy (a slider moved on, or the change
    // was undone): the result is stale and is dropped; the re-check below runs what is needed.
    // Applying it would put an analysis for other settings onto the current state.
  } catch (e) {
    failed.set(id, key);
    useUi.getState().setPhotoError(id, e instanceof Error ? e.message : String(e));
  } finally {
    running.delete(id);
    const cur = findPhoto(id);
    // Back off a little after a superseded run so two racing requests can never spin.
    if (cur && needsRun(cur)) schedule(id, supersededRuns > 0 ? Math.min(2000, 150 * supersededRuns) : 0);
    else {
      supersededRuns = 0;
      useUi.getState().setPhotoBusy(id, false);
    }
  }
}

function check(): void {
  const photos = getProject().photos;
  for (const photo of photos) {
    if (running.has(photo.id) || !needsRun(photo)) continue;
    // A new photo starts at once; parameter changes are debounced.
    schedule(photo.id, photo.analysis ? DEBOUNCE_MS : 0);
    useUi.getState().setPhotoBusy(photo.id, true);
  }
}

/** Ask for a fresh attempt after an error (the "Try again" button). */
export function retryDetection(photoId: string): void {
  failed.delete(photoId);
  useUi.getState().setPhotoError(photoId, null);
  check();
}

/** Start watching the store. Returns the stop function. */
export function startDetection(): () => void {
  let lastPhotos = getProject().photos;
  check();
  const unsub = useProjectStore.subscribe((s) => {
    if (s.project.photos === lastPhotos) return;
    const gone = lastPhotos.filter((p) => !s.project.photos.some((q) => q.id === p.id));
    lastPhotos = s.project.photos;
    for (const p of gone) {
      failed.delete(p.id);
      useUi.getState().setPhotoBusy(p.id, false);
      vision.release(p.id); // sent again on demand if an undo brings the photo back
    }
    check();
  });
  return () => {
    unsub();
    for (const t of timers.values()) window.clearTimeout(t);
    timers.clear();
  };
}
