/**
 * Undo / redo history over immutable snapshots (pure, no store dependency).
 *
 * The project is an immer-produced immutable tree, so a snapshot is just a reference: unchanged
 * branches are shared between snapshots and the history costs almost nothing.
 *
 * Coalescing: consecutive edits with the same `key` (e.g. dragging one slider, typing in one
 * field) within COALESCE_MS collapse into a single undo step.
 */
export interface History<T> {
  past: T[];
  future: T[];
  /** coalesce key of the most recent recorded step (null = never coalesce with it) */
  lastKey: string | null;
  lastTime: number;
}

export const HISTORY_LIMIT = 120;
export const COALESCE_MS = 900;

export function emptyHistory<T>(): History<T> {
  return { past: [], future: [], lastKey: null, lastTime: 0 };
}

/**
 * Record that the state is about to change from `before`. Returns the new history.
 * With a `key` equal to the previous step's key and within COALESCE_MS, nothing is pushed (the
 * earlier snapshot already is the undo target), only the timestamp moves forward.
 */
export function record<T>(h: History<T>, before: T, opts: { key?: string | null; now: number }): History<T> {
  const key = opts.key ?? null;
  if (key !== null && key === h.lastKey && opts.now - h.lastTime <= COALESCE_MS && h.past.length > 0) {
    return { past: h.past, future: [], lastKey: key, lastTime: opts.now };
  }
  const past = h.past.length >= HISTORY_LIMIT ? h.past.slice(h.past.length - HISTORY_LIMIT + 1) : h.past.slice();
  past.push(before);
  return { past, future: [], lastKey: key, lastTime: opts.now };
}

export function canUndo<T>(h: History<T>): boolean {
  return h.past.length > 0;
}

export function canRedo<T>(h: History<T>): boolean {
  return h.future.length > 0;
}

/** Step back. Returns null when there is nothing to undo. */
export function undo<T>(h: History<T>, present: T): { history: History<T>; present: T } | null {
  if (h.past.length === 0) return null;
  const past = h.past.slice();
  const prev = past.pop() as T;
  return { history: { past, future: [present, ...h.future], lastKey: null, lastTime: 0 }, present: prev };
}

/** Step forward. Returns null when there is nothing to redo. */
export function redo<T>(h: History<T>, present: T): { history: History<T>; present: T } | null {
  if (h.future.length === 0) return null;
  const [next, ...future] = h.future as [T, ...T[]];
  return { history: { past: [...h.past, present], future, lastKey: null, lastTime: 0 }, present: next };
}
