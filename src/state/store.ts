/**
 * Application state: one zustand store holding the immutable `Project` plus its undo history.
 *
 *   const bin = useProjectStore((s) => s.project.bin);
 *   useProjectStore.getState().update((p) => { p.bin.unitsX = 4; });
 *
 * - `update` receives an immer draft: mutate it freely, a new immutable project is produced.
 * - State is FROZEN by immer. Never mutate objects read from the store (rings, params, ...)
 *   outside `update`; the helpers in '@/core/geometry2d' never mutate their inputs.
 * - Keep heavy data (photo pixels, meshes, WASM objects) OUT of the store; `PhotoRecord.url`
 *   is for display only.
 *
 * History
 * - Every `update` is one undo step, unless
 *     { history: 'skip' }        derived data (analysis results, relinked outlines): never an
 *                                undo step, and it survives the cancel / undo of a drag that was
 *                                in progress when it arrived (so write such mutations so that
 *                                they also make sense on a slightly older project: address tools
 *                                and photos by id, never replace whole arrays), or
 *     { history: 'meta' }        a fact about the project that is not an edit: its name, a
 *                                tool's link to its vault entry. Never an undo step, and no undo
 *                                or redo may bring the old value back, so the mutation is applied
 *                                to the present AND to every snapshot of the history (and to the
 *                                base of a drag in progress). Write it like a 'skip' mutation:
 *                                address things by id and tolerate their absence.
 *     { coalesceKey: 'k' }       repeated edits of the same control collapse into one step, or
 *     beginGesture()/endGesture() a drag: all updates in between form ONE step.
 * - After every `update` the drawer regions are clipped to the grid (`clipRegionsToGrid`), so no
 *   action that resizes the grid has to remember it.
 *
 * What 'skip' is for, and why it is enough there: analysis results and what follows from them
 * (calibration, relinked outlines, auto-created tools). A snapshot always holds a photo's inputs
 * together with what had been derived from them at that moment, so an undo to a snapshot from
 * before a result arrived lands on a consistent state whose missing result is simply computed
 * again. Nothing the user typed lives in such data. Anything the user DID decide and that must
 * survive undo is 'meta'.
 */
import { produce } from 'immer';
import { create } from 'zustand';
import { emptyProject } from '@/core/defaults';
import type { Project } from '@/core/types';
import { emptyHistory, record, redo as redoStep, undo as undoStep, type History } from './history';
import { clipRegionsToGrid } from './limits';

export interface UpdateOptions {
  /** 'push' (default) records an undo step; 'skip' and 'meta' do not (see the header). */
  history?: 'push' | 'skip' | 'meta';
  /** Edits with the same key in quick succession share one undo step. */
  coalesceKey?: string;
}

export interface ProjectState {
  project: Project;
  history: History<Project>;
  /** Project snapshot taken at `beginGesture` (null = no gesture in progress). */
  gestureBase: Project | null;
  /** Bumped whenever the project is replaced wholesale (load / new); lets views reset themselves. */
  epoch: number;
  /** Generic mutator: mutate the immer draft of the project. */
  update: (fn: (draft: Project) => void, opts?: UpdateOptions) => void;
  /** Replace the whole project (load / new). Clears the history. */
  replace: (project: Project) => void;
  /** Start a drag: updates until `endGesture` become one undo step. */
  beginGesture: () => void;
  endGesture: () => void;
  /** Abort a drag and restore the project as it was at `beginGesture`. */
  cancelGesture: () => void;
  undo: () => void;
  redo: () => void;
}

export const useProjectStore = create<ProjectState>()((set, get) => ({
  project: produce(emptyProject(), () => {}),
  history: emptyHistory<Project>(),
  gestureBase: null,
  epoch: 0,
  update: (fnIn, opts) => {
    // One invariant every change keeps, wherever it comes from: drawer regions stay inside the
    // grid (whatever resized it). A no-op when they already fit.
    const fn = (draft: Project): void => {
      fnIn(draft);
      clipRegionsToGrid(draft);
    };
    const s = get();
    const before = s.project;
    const next = produce(before, (draft) => {
      fn(draft as Project);
    });
    const mode = opts?.history ?? 'push';
    if (mode === 'meta') {
      // Not an edit: every snapshot gets it too, so undo / redo cannot take it back.
      const apply = (snap: Project): Project => {
        try {
          return produce(snap, (draft) => {
            fn(draft as Project);
          });
        } catch {
          return snap; // does not apply to that older state: leave it as it was
        }
      };
      const past = s.history.past.map(apply);
      const future = s.history.future.map(apply);
      const changed = next !== before || past.some((p, i) => p !== s.history.past[i]) || future.some((p, i) => p !== s.history.future[i]);
      if (!changed) return;
      set({ project: next, gestureBase: s.gestureBase ? apply(s.gestureBase) : null, history: { ...s.history, past, future } });
      return;
    }
    if (next === before) return;
    if (mode === 'skip' && s.gestureBase) {
      // Derived data (a detection result, relinked outlines) arrived in the middle of a drag.
      // It is not part of the gesture: apply it to the gesture's base as well, so that cancelling
      // the drag does not throw it away and undoing the drag later does not undo it either.
      let base = s.gestureBase;
      try {
        base = produce(base, (draft) => {
          fn(draft as Project);
        });
      } catch {
        /* the mutation does not apply to the older state: keep the base as it was */
      }
      set({ project: next, gestureBase: base });
      return;
    }
    let history = s.history;
    if (mode === 'push' && !s.gestureBase) {
      history = record(history, before, { key: opts?.coalesceKey ?? null, now: Date.now() });
    }
    set({ project: next, history });
  },
  replace: (project) => {
    set((s) => ({
      project: produce(project, () => {}),
      history: emptyHistory<Project>(),
      gestureBase: null,
      epoch: s.epoch + 1,
    }));
  },
  beginGesture: () => {
    if (get().gestureBase) return;
    set({ gestureBase: get().project });
  },
  endGesture: () => {
    const s = get();
    const base = s.gestureBase;
    if (!base) return;
    if (s.project === base) {
      set({ gestureBase: null });
      return;
    }
    set({ gestureBase: null, history: record(s.history, base, { key: null, now: Date.now() }) });
  },
  cancelGesture: () => {
    const base = get().gestureBase;
    if (!base) return;
    set({ project: base, gestureBase: null });
  },
  undo: () => {
    const s = get();
    if (s.gestureBase) return;
    const r = undoStep(s.history, s.project);
    if (r) set({ project: r.present, history: r.history });
  },
  redo: () => {
    const s = get();
    if (s.gestureBase) return;
    const r = redoStep(s.history, s.project);
    if (r) set({ project: r.present, history: r.history });
  },
}));

/** Current project (non-reactive). */
export function getProject(): Project {
  return useProjectStore.getState().project;
}

/**
 * For asynchronous work that ends by changing the project: call this BEFORE the first await and
 * ask the returned function afterwards. It answers false once another project has been put into
 * the store (a switch, a new project, a load) - the result then belongs to a project that is no
 * longer open and must be dropped, not applied to whatever is open now. (Duplicated projects
 * share the ids of their tools and photos, so "is there still a tool with this id" is no test.)
 */
export function projectToken(): () => boolean {
  const { epoch, project } = useProjectStore.getState();
  const id = project.id;
  return () => {
    const now = useProjectStore.getState();
    return now.epoch === epoch && now.project.id === id;
  };
}
