/**
 * Transient UI state (never persisted, never part of undo): which view, what is selected, which
 * canvas tool is active, busy flags.
 *
 * SELECTION. `selection` is the one selected item of the workbench, whatever its kind
 * (`ItemRef`): a tool, a feature (label spot, tray, hole or slot array) or a drawer region
 * (regular bin, empty area). The selection-agnostic actions in './items' dispatch on the kind.
 * `selectedToolId` mirrors
 * the selection for the many places that only care about tools: it is the id when a tool is
 * selected, null otherwise. Always change the selection through `select` / `selectTool`.
 */
import { create } from 'zustand';

export type AppView = 'photo' | 'workbench';
export type WorkbenchMode = '2d' | 'split' | '3d';
export type PhotoTool = 'pan' | 'pickCoin' | 'brushAdd' | 'brushErase' | 'measure';

/** Kinds of things that can be selected, moved and rotated on the workbench. */
export type ItemKind = 'tool' | 'feature' | 'region';

/** A reference to one selectable item of the project. */
export interface ItemRef {
  kind: ItemKind;
  id: string;
}

/** What the right-hand panel shows: the selection (or the bin when nothing is selected), or the project settings. */
export type InspectorPanel = 'selection' | 'project';

export interface Toast {
  id: number;
  kind: 'info' | 'error';
  text: string;
}

export interface UiState {
  view: AppView;
  selectedPhotoId: string | null;
  /** the selected workbench item (see the header) */
  selection: ItemRef | null;
  /** mirror of `selection` for tools: the selected tool's id, else null */
  selectedToolId: string | null;
  selectedCutoutId: string | null;
  inspectorPanel: InspectorPanel;
  /** the Projects dialog (list / switch / import) */
  projectsOpen: boolean;
  /** the New project dialog */
  newProjectOpen: boolean;
  /** the tool vault dialog */
  vaultOpen: boolean;
  /** the preset picker for a new hole array / slot array (null = closed) */
  presetPicker: 'holes' | 'slots' | null;
  /**
   * The region tool: the next drag over grid cells on the workbench creates a regular bin / an
   * empty area (null = off). One region per activation.
   */
  regionDraw: 'bin' | 'empty' | null;
  /**
   * Show the workbench although the project has no photo and no tool yet (the user wants to lay
   * out bins, holes or trays only); otherwise an empty project shows the welcome screen.
   */
  benchWithoutTools: boolean;
  workbenchMode: WorkbenchMode;
  photoTool: PhotoTool;
  brushRadiusPx: number;
  snapEnabled: boolean;
  showToolsIn3d: boolean;
  foamLook: boolean;
  explode: boolean;
  /** tool whose raw outline is being node-edited (null = none) */
  editOutlineToolId: string | null;
  /** tool whose longest dimension is drawn on the 2D canvas (the "Size check" block is in use) */
  spanToolId: string | null;
  exportOpen: boolean;
  shortcutsOpen: boolean;
  /** photos with a detection in flight */
  busyPhotos: Record<string, boolean>;
  photoErrors: Record<string, string>;
  toasts: Toast[];
  /** true while the stored project is being restored at start-up */
  restoring: boolean;
  /** a long download is running: the busy veil shows this text (null = none) */
  busyNote: string | null;
  /** bumped to ask the 2D canvas / 3D preview to re-fit their view */
  fitNonce: number;
  /** 3D camera preset request */
  camPreset: { name: 'iso' | 'top'; nonce: number };
  set: (patch: Partial<Omit<UiState, 'selection' | 'selectedToolId'>>) => void;
  /** Select an item of any kind (null = nothing). */
  select: (ref: ItemRef | null) => void;
  /** Select a tool (null = nothing): shorthand for `select({ kind: 'tool', id })`. */
  selectTool: (id: string | null) => void;
  selectPhoto: (id: string | null) => void;
  setPhotoBusy: (id: string, busy: boolean) => void;
  setPhotoError: (id: string, message: string | null) => void;
  toast: (text: string, kind?: Toast['kind']) => void;
  dismissToast: (id: number) => void;
}

let toastSeq = 1;

export const useUi = create<UiState>()((set, get) => ({
  view: 'workbench',
  selectedPhotoId: null,
  selection: null,
  selectedToolId: null,
  selectedCutoutId: null,
  inspectorPanel: 'selection',
  projectsOpen: false,
  newProjectOpen: false,
  vaultOpen: false,
  presetPicker: null,
  regionDraw: null,
  benchWithoutTools: false,
  workbenchMode: 'split',
  photoTool: 'pan',
  brushRadiusPx: 24,
  snapEnabled: true,
  showToolsIn3d: true,
  foamLook: true,
  explode: false,
  editOutlineToolId: null,
  spanToolId: null,
  exportOpen: false,
  shortcutsOpen: false,
  busyPhotos: {},
  photoErrors: {},
  toasts: [],
  restoring: false,
  busyNote: null,
  fitNonce: 0,
  camPreset: { name: 'iso', nonce: 0 },
  set: (patch) => set(patch),
  select: (ref) => {
    const s = get();
    const same = ref === null ? s.selection === null : s.selection?.kind === ref.kind && s.selection.id === ref.id;
    if (same) {
      // Selecting something (again) always brings its own panel back.
      if (ref && s.inspectorPanel !== 'selection') set({ inspectorPanel: 'selection' });
      return;
    }
    set({
      selection: ref ? { kind: ref.kind, id: ref.id } : null,
      selectedToolId: ref?.kind === 'tool' ? ref.id : null,
      selectedCutoutId: null,
      editOutlineToolId: null,
      ...(ref ? { inspectorPanel: 'selection' as const } : {}),
    });
  },
  selectTool: (id) => get().select(id ? { kind: 'tool', id } : null),
  selectPhoto: (id) => set({ selectedPhotoId: id }),
  setPhotoBusy: (id, busy) =>
    set((s) => {
      if (!!s.busyPhotos[id] === busy) return s;
      const busyPhotos = { ...s.busyPhotos };
      if (busy) busyPhotos[id] = true;
      else delete busyPhotos[id];
      return { busyPhotos };
    }),
  setPhotoError: (id, message) =>
    set((s) => {
      if ((s.photoErrors[id] ?? null) === message) return s;
      const photoErrors = { ...s.photoErrors };
      if (message) photoErrors[id] = message;
      else delete photoErrors[id];
      return { photoErrors };
    }),
  toast: (text, kind = 'info') => {
    const id = toastSeq++;
    set((s) => ({ toasts: [...s.toasts.slice(-3), { id, kind, text }] }));
    if (typeof window !== 'undefined') {
      window.setTimeout(() => get().dismissToast(id), kind === 'error' ? 9000 : 4500);
    }
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));
