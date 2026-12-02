/**
 * Preview meshes of the current bin plan, shared by the 3D view and the inspector (volume).
 * One mesh worker; requests are debounced and the latest plan wins. Older answers are dropped, so
 * the preview never flashes back to a stale state.
 */
import { create } from 'zustand';
import type { BinPlan, MeshData } from '@/core/types';
import { createMeshClient, isSupersededError, type MeshClient } from '@/cad/client';
import { deriveProject } from './derived';
import { useProjectStore } from './store';

export const PREVIEW_MESH_OPTS = { tolMm: 0.1, polygonTolMm: 0.05 };

export interface PreviewState {
  /** the plan `meshes` and `volumeMm3` belong to (compare with the current plan to spot a stale preview) */
  plan: BinPlan | null;
  meshes: MeshData[];
  /** solid volume of all pieces, mm^3 (from the preview mesh) */
  volumeMm3: number | null;
  busy: boolean;
  error: string | null;
}

export const usePreview = create<PreviewState>()(() => ({
  plan: null,
  meshes: [],
  volumeMm3: null,
  busy: false,
  error: null,
}));

/** Signed volume of a closed triangle mesh (mm^3). */
export function meshVolume(mesh: MeshData): number {
  const p = mesh.positions;
  const idx = mesh.indices;
  let v = 0;
  for (let i = 0; i + 2 < idx.length; i += 3) {
    const a = idx[i]! * 3;
    const b = idx[i + 1]! * 3;
    const c = idx[i + 2]! * 3;
    v +=
      p[a]! * (p[b + 1]! * p[c + 2]! - p[b + 2]! * p[c + 1]!) -
      p[a + 1]! * (p[b]! * p[c + 2]! - p[b + 2]! * p[c]!) +
      p[a + 2]! * (p[b]! * p[c + 1]! - p[b + 1]! * p[c]!);
  }
  return v / 6;
}

let client: MeshClient | null = null;
let seq = 0;
let timer: number | undefined;

function request(plan: BinPlan | null, planError: string | null): void {
  const my = ++seq;
  if (timer !== undefined) window.clearTimeout(timer);
  if (!plan || plan.pieces.length === 0) {
    // Nothing to mesh. Say why, so the 3D view shows a message instead of waiting forever.
    usePreview.setState({
      plan: null,
      meshes: [],
      volumeMm3: null,
      busy: false,
      error: planError ?? (plan ? 'nothing to print: no cell of the grid is part of the holder or a regular bin.' : 'There is no bin to show with these settings.'),
    });
    return;
  }
  usePreview.setState({ busy: true });
  timer = window.setTimeout(() => {
    timer = undefined;
    if (!client) client = createMeshClient();
    client
      .meshPlan(plan, PREVIEW_MESH_OPTS)
      .then((meshes) => {
        if (my !== seq) return;
        let volume = 0;
        for (const m of meshes) volume += meshVolume(m);
        usePreview.setState({ plan, meshes, volumeMm3: volume, busy: false, error: null });
      })
      .catch((e: unknown) => {
        if (isSupersededError(e) || my !== seq) return;
        usePreview.setState({ busy: false, error: e instanceof Error ? e.message : String(e) });
      });
  }, 45);
}

/** Keep the preview meshes in step with the project. Returns the stop function. */
export function startPreviewMeshing(): () => void {
  let lastPlan: BinPlan | null | undefined;
  const sync = () => {
    const d = deriveProject(useProjectStore.getState().project);
    const plan = d.plan;
    if (plan === lastPlan) return;
    lastPlan = plan;
    request(plan, d.error);
  };
  sync();
  const unsub = useProjectStore.subscribe(sync);
  return () => {
    unsub();
    seq++;
    if (timer !== undefined) window.clearTimeout(timer);
    client?.dispose();
    client = null;
  };
}
