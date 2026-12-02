/**
 * Application shell: top bar, sidebar (the open project, photos, tools), the two working views
 * (Photo, Workbench), the inspector, the dialogs (projects, new project, tool vault, export),
 * global shortcuts, drag-and-drop, and start-up (project library, `?sample=1`, `?demo=1`,
 * `?example=1`).
 * `?diag=1` shows the WASM diagnostics view instead.
 */
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { addPhotoFiles, autoAlignTool, deleteFingerCutout, loadDemo, loadSamplePhoto } from '@/state/actions';
import { startDetection } from '@/state/detection';
import { EXAMPLE_PROJECT_SIZE_TEXT } from '@/state/exampleProject';
import { canRedo, canUndo } from '@/state/history';
import { duplicateSelected, flipSelected, nudgeSelected, removeSelected, rotateSelected, rotateSelectedQuarter } from '@/state/items';
import { setEphemeralSession } from '@/state/kv';
import { createProject, importProjectFile, initLibrary, saveNow, startAutosave, useLibrary } from '@/state/library';
import { loadPrefs, startingSettings } from '@/state/prefs';
import { startPreviewMeshing } from '@/state/previewMeshes';
import { getProject, useProjectStore } from '@/state/store';
import { useUi } from '@/state/ui';
import { importVaultFile, loadVault } from '@/state/vault';
import { anyDialogOpen, Button, IconButton } from './components/controls';
import { Icon } from './components/icons';
import { useDismiss } from './hooks';
import { PhotoInspector } from './photo/PhotoInspector';
import { PhotoView } from './photo/PhotoView';
import { NewProjectDialog } from './project/NewProjectDialog';
import { ProjectSettings } from './project/ProjectSettings';
import { ProjectsDialog } from './project/ProjectsDialog';
import { ensureProjectOpen, exportProjectToFile, importProjectFromPicker, libraryTry, tryExample, trySample } from './project/projectUi';
import { pickPhotoFiles, Sidebar } from './Sidebar';
import { VaultDialog } from './vault/VaultDialog';
import { PresetPicker } from './workbench/AddMenu';
import { BinInspector } from './workbench/BinInspector';
import { FeatureInspector } from './workbench/FeatureInspector';
import { RegionInspector } from './workbench/RegionInspector';
import { ToolInspector } from './workbench/ToolInspector';
import { Workbench } from './workbench/Workbench';
import './app.css';

const DiagView = lazy(() => import('./diag/DiagView'));
const ExportDialog = lazy(() => import('./export/ExportDialog').then((m) => ({ default: m.ExportDialog })));

const params = (): URLSearchParams => new URLSearchParams(window.location.search);

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

/** A project switch or a long download is running behind the busy veil: keys and drops are ignored. */
function inputBlocked(): boolean {
  return useLibrary.getState().busy || useUi.getState().busyNote !== null;
}

let bootPromise: Promise<void> | null = null;

/**
 * One-time start-up work (safe under React StrictMode's double mount).
 *
 * Normal session: read the preferences and the vault, then the project library (which imports
 * the pre-library autosave the first time) and open the project that was open last.
 * `?demo=1` / `?sample=1`: an ephemeral session on in-memory storage, with a project of its own;
 * nothing the browser has stored is read, written or cleared. `?example=1`: the same kind of
 * session, with the bundled example drawer downloaded and opened on the workbench.
 */
function boot(): Promise<void> {
  bootPromise ??= (async () => {
    const q = params();
    const demo = q.get('demo') === '1';
    const sample = q.get('sample') === '1';
    const example = !demo && !sample && q.get('example') === '1';
    if (demo || sample || example) setEphemeralSession(true);
    useUi.getState().set({ restoring: true });
    try {
      // The library decides first where this session's data lives (the browser, or memory when the
      // storage cannot be read); preferences and the vault are then read from that same place.
      const res = await initLibrary();
      await Promise.all([loadPrefs(), loadVault()]);
      if (demo || sample) {
        const start = startingSettings('single', null);
        await libraryTry('The demo project could not be created', () =>
          createProject({ name: demo ? 'Demo tools' : 'Sample: pliers', kind: 'single', bin: start.bin, defaults: start.defaults }),
        );
        if (demo) loadDemo();
        if (sample) await loadSamplePhoto();
      } else if (example) {
        await tryExample();
      } else if (res.importedLegacy) {
        useUi.getState().toast(`Your project from before is now "${getProject().name}" in the project library. Click its name to rename it.`);
      }
    } catch (e) {
      // Start-up must never leave the app behind its "opening" veil.
      useUi.getState().toast(`Start-up did not finish cleanly: ${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      useUi.getState().set({ restoring: false });
    }
  })();
  return bootPromise;
}

function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 20 20" aria-hidden="true">
      <rect x="1" y="1" width="18" height="18" rx="4" fill="var(--foam)" />
      <path d="M5 8.2h6.2a2.3 2.3 0 0 1 0 4.6H5z" fill="var(--underlay)" />
      <circle cx="14.6" cy="5.6" r="1.5" fill="var(--underlay)" />
    </svg>
  );
}

function Shortcuts({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, true, onClose);
  const rows: [string[], string][] = [
    [['Drag'], 'Move a tool, a label, a tray, holes or slots; drag empty space to pan'],
    [['Wheel'], 'Zoom'],
    [['Alt'], 'Hold while dragging: no snapping, free rotation'],
    [['Click'], 'Select a tool or any other item: its settings open on the right'],
    [['←', '→', '↑', '↓'], 'Nudge 1 mm (Shift: 0.1 mm); a bin or empty area moves one cell'],
    [['R'], 'Rotate 90° clockwise (Shift: counter-clockwise)'],
    [['[', ']'], 'Rotate 1° counter-clockwise / clockwise (Shift: 0.1°)'],
    [['F'], 'Flip the tool over'],
    [['A'], 'Auto-align to the grid'],
    [['Del'], 'Take the tool off the bin / delete the selected cutout, label, holes, bin…'],
    [['Ctrl/⌘', 'D'], 'Duplicate'],
    [['Ctrl/⌘', 'Z'], 'Undo (add Shift to redo)'],
    [['Esc'], 'Deselect / close / stop drawing a bin'],
    [['1', '2'], 'Photo view / Workbench'],
  ];
  return (
    <div className="popover" ref={ref} role="dialog" aria-label="Keyboard shortcuts">
      <div className="section-title" style={{ marginBottom: 8 }}>
        Shortcuts
      </div>
      <div className="keys">
        {rows.map(([keys, text]) => (
          <FragmentRow key={text} keys={keys} text={text} />
        ))}
      </div>
    </div>
  );
}

function FragmentRow({ keys, text }: { keys: string[]; text: string }) {
  return (
    <>
      <span style={{ whiteSpace: 'nowrap' }}>
        {keys.map((k, i) => (
          <span key={i}>
            {i > 0 && ' '}
            <kbd>{k}</kbd>
          </span>
        ))}
      </span>
      <span style={{ color: 'var(--text-2)' }}>{text}</span>
    </>
  );
}

function ProjectMenu({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, true, onClose);
  const openId = useLibrary((s) => s.openId);
  const ui = useUi.getState();
  const item = (icon: string, label: string, fn: () => void, disabled = false) => (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={() => {
        onClose();
        fn();
      }}
    >
      <Icon name={icon} /> {label}
    </button>
  );
  return (
    <div className="popover menu" ref={ref} role="menu" style={{ right: 'auto', left: 0, width: 'max-content', minWidth: 200 }}>
      {item('swap', 'Projects…', () => ui.set({ projectsOpen: true }))}
      {item('file', 'New project…', () => ui.set({ newProjectOpen: true }))}
      {item('gear', 'Project settings', () => ui.set({ inspectorPanel: 'project', view: 'workbench' }), !openId)}
      <div className="menu-sep" />
      {item('folder', 'Import from file…', () => void importProjectFromPicker())}
      {item('save', 'Export to file', () => void (openId && exportProjectToFile(openId)), !openId)}
      {item('drawer', 'Open the example drawer', () => void tryExample())}
      <div className="menu-sep" />
      {item('vault', 'Tool vault…', () => ui.set({ vaultOpen: true }))}
    </div>
  );
}

function TopBar() {
  const view = useUi((s) => s.view);
  const photoCount = useProjectStore((s) => s.project.photos.length);
  const toolCount = useProjectStore((s) => s.project.tools.length);
  // a drawer of regular bins, or a holder of bit holes only, can be exported too
  const itemCount = useProjectStore((s) => s.project.tools.length + s.project.features.length + (s.project.kind === 'drawer' ? s.project.regions.length : 0));
  const undoable = useProjectStore((s) => canUndo(s.history));
  const redoable = useProjectStore((s) => canRedo(s.history));
  const shortcutsOpen = useUi((s) => s.shortcutsOpen);
  const [menuOpen, setMenuOpen] = useState(false);
  const set = useUi.getState().set;
  return (
    <header className="topbar">
      <div className="brand">
        <BrandMark />
        Gridfinity Tool Tool
      </div>
      <div style={{ position: 'relative' }}>
        <Button small variant="ghost" onClick={() => setMenuOpen((o) => !o)}>
          Project
        </Button>
        {menuOpen && <ProjectMenu onClose={() => setMenuOpen(false)} />}
      </div>
      <nav className="tabs" role="tablist" aria-label="Views">
        <button
          type="button"
          role="tab"
          className="tab"
          aria-selected={view === 'photo'}
          disabled={photoCount === 0}
          style={photoCount === 0 ? { opacity: 0.45, cursor: 'default' } : undefined}
          onClick={() => {
            const ui = useUi.getState();
            const photos = getProject().photos;
            if (!photos.some((p) => p.id === ui.selectedPhotoId)) ui.set({ selectedPhotoId: photos[0]?.id ?? null });
            set({ view: 'photo' });
          }}
        >
          <Icon name="photo" /> Photo
          {photoCount > 1 && <span className="count">{photoCount}</span>}
        </button>
        <button type="button" role="tab" className="tab" aria-selected={view === 'workbench'} onClick={() => set({ view: 'workbench' })}>
          <Icon name="bench" /> Workbench
          {toolCount > 0 && <span className="count">{toolCount}</span>}
        </button>
      </nav>
      <div className="topbar-spacer" />
      <div className="topbar-group">
        <IconButton icon="undo" tip="Undo (Ctrl/⌘ Z)" disabled={!undoable} onClick={() => useProjectStore.getState().undo()} />
        <IconButton icon="redo" tip="Redo (Ctrl/⌘ Shift Z)" disabled={!redoable} onClick={() => useProjectStore.getState().redo()} />
      </div>
      <div style={{ position: 'relative' }}>
        <IconButton icon="help" tip="Keyboard shortcuts" tipSide="left" active={shortcutsOpen} onClick={() => set({ shortcutsOpen: !shortcutsOpen })} />
        {shortcutsOpen && <Shortcuts onClose={() => set({ shortcutsOpen: false })} />}
      </div>
      <Button variant="primary" icon="download" onClick={() => set({ exportOpen: true })} disabled={itemCount === 0} tipSide="left" tip="3MF, STL or STEP">
        Export
      </Button>
    </header>
  );
}

/**
 * A storage problem, where it cannot be missed: across the whole window, for as long as it
 * lasts. Either nothing is kept at all (the browser gives the app no storage), or saving fails
 * right now (storage full) while everything stored is still there.
 */
function StorageBanner() {
  const memoryOnly = useLibrary((s) => s.memoryOnly);
  const error = useLibrary((s) => s.error);
  const openId = useLibrary((s) => s.openId);
  if (!memoryOnly && !error) return <div className="banner-slot" />;
  return (
    <div className="banner-slot">
      <div className={memoryOnly ? 'storage-banner severe' : 'storage-banner'} role="alert">
        <Icon name="alert" />
        <div>
          {memoryOnly && <strong>Nothing is being saved in this session. </strong>}
          {error ?? 'This browser gives the app no storage: projects and the tool vault are gone when this tab closes. Export them to files.'}
        </div>
        {openId && (
          <Button small icon="save" onClick={() => void exportProjectToFile(openId)} tip="Download the open project as a .gtt file" tipSide="left">
            Export this project
          </Button>
        )}
      </div>
    </div>
  );
}

const EXAMPLE_HINT = `A real drawer to look around in: 20 x 10 grid units, 23 tools from 20 photos. A ${EXAMPLE_PROJECT_SIZE_TEXT} download.`;

function Welcome() {
  const drawer = useProjectStore((s) => s.project.kind === 'drawer');
  return (
    <div className="stage-empty">
      <div className="welcome">
        <h2>Make a holder that fits your tools</h2>
        <p>
          Photograph your tools from straight above with a coin next to them. The coin gives the scale; each tool becomes a
          pocket in a Gridfinity bin you can print.
        </p>
        <div className="actions">
          <Button variant="primary" icon="photo" onClick={pickPhotoFiles}>
            Choose photos…
          </Button>
          <Button icon="wand" onClick={() => void trySample()}>
            Try the sample photo
          </Button>
          <Button icon="drawer" onClick={() => void tryExample()} tip={EXAMPLE_HINT}>
            Open the example drawer
          </Button>
          <Button icon="vault" onClick={() => useUi.getState().set({ vaultOpen: true })}>
            Add tools from the vault
          </Button>
        </div>
        <p style={{ fontSize: 12 }}>
          No tools to photograph?{' '}
          <button type="button" className="linklike" onClick={() => useUi.getState().set({ benchWithoutTools: true, view: 'workbench' })}>
            Open the empty workbench
          </button>{' '}
          to lay out bit and drill holes, slots, label spots, trays{drawer ? ', regular bins and empty areas' : ''} without one.
        </p>
        <p style={{ fontSize: 12 }}>…or drop image files anywhere in this window.</p>
        <ul style={{ fontSize: 12 }}>
          <li>Plain, evenly lit background; tools not touching each other or the coin.</li>
          <li>Hold the camera level, as high as is practical, and zoom in: that keeps thick tools from looking bigger than they are.</li>
          <li>Everything stays in this browser. Nothing is uploaded.</li>
        </ul>
      </div>
    </div>
  );
}

function Shell() {
  const view = useUi((s) => s.view);
  const selectedPhotoId = useUi((s) => s.selectedPhotoId);
  const selectedToolId = useUi((s) => s.selectedToolId);
  const selection = useUi((s) => s.selection);
  const presetPicker = useUi((s) => s.presetPicker);
  const benchWithoutTools = useUi((s) => s.benchWithoutTools);
  const inspectorPanel = useUi((s) => s.inspectorPanel);
  const exportOpen = useUi((s) => s.exportOpen);
  const projectsOpen = useUi((s) => s.projectsOpen);
  const newProjectOpen = useUi((s) => s.newProjectOpen);
  const vaultOpen = useUi((s) => s.vaultOpen);
  const toasts = useUi((s) => s.toasts);
  const restoring = useUi((s) => s.restoring);
  const photos = useProjectStore((s) => s.project.photos);
  const tools = useProjectStore((s) => s.project.tools);
  const features = useProjectStore((s) => s.project.features);
  const regions = useProjectStore((s) => s.project.regions);
  const drawer = useProjectStore((s) => s.project.kind === 'drawer');
  const projectName = useProjectStore((s) => s.project.name);
  const libraryReady = useLibrary((s) => s.ready);
  const openId = useLibrary((s) => s.openId);
  const libraryBusy = useLibrary((s) => s.busy);
  const busyNote = useUi((s) => s.busyNote);
  const [dropping, setDropping] = useState(false);
  const inspectorRef = useRef<HTMLElement>(null);

  // ---- start-up ----
  useEffect(() => {
    const stopDetection = startDetection();
    const stopPreview = startPreviewMeshing();
    // Saves only happen while a project of the library is open, so this can start right away.
    const stopAutosave = startAutosave();
    void boot();
    // A last save when the tab goes away (the debounce may still be pending).
    const flush = () => void saveNow();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopDetection();
      stopPreview();
      stopAutosave();
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // ---- the window title names the project ----
  useEffect(() => {
    document.title = openId ? `${projectName} · Gridfinity Tool Tool` : 'Gridfinity Tool Tool';
  }, [openId, projectName]);

  // ---- keep the selection valid ----
  useEffect(() => {
    const ui = useUi.getState();
    const sel = ui.selection;
    if (sel?.kind === 'tool' && !tools.some((t) => t.id === sel.id)) ui.select(null);
    if (sel?.kind === 'feature' && !features.some((f) => f.id === sel.id)) ui.select(null);
    if (sel?.kind === 'region' && !(drawer && regions.some((r) => r.id === sel.id))) ui.select(null);
    if (ui.regionDraw && !drawer) ui.set({ regionDraw: null });
    if (ui.selectedPhotoId && !photos.some((p) => p.id === ui.selectedPhotoId)) ui.set({ selectedPhotoId: photos[0]?.id ?? null });
    if (ui.view === 'photo' && photos.length === 0) ui.set({ view: 'workbench' });
  }, [tools, photos, features, regions, drawer]);

  // ---- another project starts without the previous one's transient tools ----
  useEffect(() => {
    useUi.getState().set({ regionDraw: null, presetPicker: null, benchWithoutTools: false });
  }, [openId]);

  // ---- global shortcuts ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const ui = useUi.getState();
      const store = useProjectStore.getState();
      const lib = useLibrary.getState();
      const mod = e.ctrlKey || e.metaKey;
      // Dialogs own the keyboard; so does a project switch or download in progress.
      if (ui.exportOpen || anyDialogOpen() || inputBlocked() || !lib.openId) return;
      if (mod && (e.key === 'z' || e.key === 'Z')) {
        if (isTyping(e.target)) return;
        e.preventDefault();
        if (e.shiftKey) store.redo();
        else store.undo();
        return;
      }
      if (mod && (e.key === 'y' || e.key === 'Y')) {
        if (isTyping(e.target)) return;
        e.preventDefault();
        store.redo();
        return;
      }
      if (isTyping(e.target)) return;
      if (e.key === 'Escape') {
        if (ui.shortcutsOpen) ui.set({ shortcutsOpen: false });
        else if (ui.regionDraw) ui.set({ regionDraw: null });
        else if (ui.editOutlineToolId) ui.set({ editOutlineToolId: null });
        else if (ui.selectedCutoutId) ui.set({ selectedCutoutId: null });
        else if (ui.view === 'photo' && ui.photoTool !== 'pan') ui.set({ photoTool: 'pan' });
        else if (ui.inspectorPanel === 'project') ui.set({ inspectorPanel: 'selection' });
        else ui.select(null);
        return;
      }
      if (!mod && e.key === '1' && getProject().photos.length > 0) return void ui.set({ view: 'photo', selectedPhotoId: ui.selectedPhotoId ?? getProject().photos[0]!.id });
      if (!mod && e.key === '2') return void ui.set({ view: 'workbench' });
      if (e.key === '?') return void ui.set({ shortcutsOpen: !ui.shortcutsOpen });
      if (ui.view !== 'workbench' || !ui.selection) return;
      // From here on everything acts on "the selected item", whatever its kind (see state/items).
      if (mod && (e.key === 'd' || e.key === 'D')) {
        e.preventDefault();
        duplicateSelected();
        return;
      }
      if (mod || e.altKey) return;
      const step = e.shiftKey ? 0.1 : 1;
      // Brackets by physical key too: with Shift they produce { } on many layouts.
      if (e.key === '[' || e.key === '{' || e.code === 'BracketLeft') {
        if (rotateSelected(step)) e.preventDefault();
        return;
      }
      if (e.key === ']' || e.key === '}' || e.code === 'BracketRight') {
        if (rotateSelected(-step)) e.preventDefault();
        return;
      }
      switch (e.key) {
        case 'ArrowLeft':
          e.preventDefault();
          return void nudgeSelected(-step, 0);
        case 'ArrowRight':
          e.preventDefault();
          return void nudgeSelected(step, 0);
        case 'ArrowUp':
          e.preventDefault();
          return void nudgeSelected(0, step);
        case 'ArrowDown':
          e.preventDefault();
          return void nudgeSelected(0, -step);
        case 'r':
        case 'R':
          return void rotateSelectedQuarter(e.shiftKey);
        case 'f':
        case 'F':
          return void flipSelected();
        case 'a':
        case 'A':
          if (ui.selectedToolId) autoAlignTool(ui.selectedToolId);
          return;
        case 'Delete':
        case 'Backspace':
          e.preventDefault();
          if (ui.selectedToolId && ui.selectedCutoutId) deleteFingerCutout(ui.selectedToolId, ui.selectedCutoutId);
          else removeSelected();
          return;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ---- drop photos anywhere ----
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDropping(true);
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDropping(false);
    };
    const over = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDropping(false);
      if (inputBlocked()) return;
      const files = Array.from(e.dataTransfer?.files ?? []);
      const say = (err: unknown) => useUi.getState().toast(err instanceof Error ? err.message : String(err), 'error');
      const vaultFile = files.find((f) => /\.gttvault$/i.test(f.name));
      if (vaultFile) {
        void importVaultFile(vaultFile)
          .then((r) => {
            useUi.getState().toast(`Vault file imported: ${r.added} added, ${r.updated} updated, ${r.unchanged} already here.`);
            useUi.getState().set({ vaultOpen: true });
          })
          .catch(say);
        return;
      }
      const project = files.find((f) => /\.gtt$/i.test(f.name));
      if (project) {
        void importProjectFile(project)
          .then(() => {
            useUi.getState().set({ projectsOpen: false, newProjectOpen: false });
            useUi.getState().toast(`Imported ${project.name} as a new project.`);
          })
          .catch(say);
        return;
      }
      // Photos go into the open project; with an empty library one is started for them.
      void ensureProjectOpen().then((ok) => {
        if (ok) void addPhotoFiles(files);
      });
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
    };
  }, []);

  const photo = photos.find((p) => p.id === selectedPhotoId) ?? photos[0] ?? null;
  const tool = tools.find((t) => t.id === selectedToolId) ?? null;
  const feature = selection?.kind === 'feature' ? features.find((f) => f.id === selection.id) ?? null : null;
  const region = selection?.kind === 'region' && drawer ? regions.find((r) => r.id === selection.id) ?? null : null;
  const isEmpty = photos.length === 0 && tools.length === 0 && features.length === 0 && !(drawer && regions.length > 0) && !benchWithoutTools;
  const showPhoto = view === 'photo' && !!photo;
  // With an empty library the Projects dialog is the first screen (and cannot be dismissed).
  const showProjects = libraryReady && !restoring && (projectsOpen || !openId);
  // A different KIND of panel starts at its top (going from tool to tool keeps the place, so the
  // same setting can be tuned on one tool after another).
  const panelKind = inspectorPanel === 'project' && openId && !showPhoto ? 'project' : showPhoto ? 'photo' : tool ? 'tool' : feature ? 'feature' : region ? 'region' : 'bin';
  useEffect(() => {
    inspectorRef.current?.scrollTo({ top: 0 });
  }, [panelKind, openId]);

  return (
    <div className="app">
      <TopBar />
      <StorageBanner />
      <div className="body">
        <Sidebar />
        {showPhoto && photo ? (
          <PhotoView key={photo.id} photo={photo} />
        ) : isEmpty ? (
          <div className="stage">{restoring || !openId ? null : <Welcome />}</div>
        ) : (
          <Workbench />
        )}
        <aside className="inspector" aria-label="Inspector" ref={inspectorRef}>
          {panelKind === 'project' ? (
            <ProjectSettings />
          ) : showPhoto && photo ? (
            <PhotoInspector photo={photo} />
          ) : tool ? (
            <ToolInspector key={tool.id} tool={tool} />
          ) : feature ? (
            <FeatureInspector key={feature.id} feature={feature} />
          ) : region ? (
            <RegionInspector key={region.id} region={region} />
          ) : (
            <BinInspector />
          )}
        </aside>
      </div>
      {exportOpen && (
        <Suspense fallback={null}>
          <ExportDialog />
        </Suspense>
      )}
      {showProjects && <ProjectsDialog />}
      {vaultOpen && <VaultDialog />}
      {newProjectOpen && <NewProjectDialog />}
      {presetPicker && openId && <PresetPicker kind={presetPicker} />}
      {restoring && (
        <div className="busy-veil solid" role="status">
          <span className="spinner" /> {busyNote ?? 'Opening your projects…'}
        </div>
      )}
      {(libraryBusy || busyNote) && !restoring && (
        <div className="busy-veil" role="status">
          <span className="spinner" /> {busyNote ?? 'Working…'}
        </div>
      )}
      {dropping && <div className="drop-overlay">Drop photos to add them, or a .gtt project file to import it</div>}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <button type="button" key={t.id} className={t.kind === 'error' ? 'toast error' : 'toast'} onClick={() => useUi.getState().dismissToast(t.id)}>
            {t.text}
          </button>
        ))}
      </div>
    </div>
  );
}

export default function App() {
  if (params().get('diag') === '1') {
    return (
      <Suspense fallback={<p className="diag-wait">loading diagnostics…</p>}>
        <DiagView />
      </Suspense>
    );
  }
  return <Shell />;
}
