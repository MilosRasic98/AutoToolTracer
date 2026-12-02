/**
 * Mesh worker: runs `meshPiece` (manifold-3d) off the main thread. Use via `createMeshClient()`
 * in './client'. Results are transferred (not copied).
 *
 * A small per-piece cache (keyed by the piece's ops + tolerance) means that when only one piece of
 * a split bin changes, the other pieces are not recomputed. Cached meshes are copied before they
 * are transferred, so the cache never hands out detached buffers.
 */
import { expose, transfer } from 'comlink';
import { DEFAULT_CURVE_TOL_MM } from '@/core/geometry2d';
import type { BinPiece, BinPlan, MeshData } from '@/core/types';
import { meshPiece, type MeshOptions } from './mesh';

const CACHE_MAX = 24;
const cache = new Map<string, MeshData>();

function key(piece: BinPiece, opts: MeshOptions | undefined): string {
  const o = normalizeOptions(opts);
  return `${o.tolMm}|${o.polygonTolMm}|${JSON.stringify(piece.ops)}`;
}

/** Fill in the defaults so that `{}` and `{ tolMm: 0.02 }` share a cache entry. */
function normalizeOptions(opts: MeshOptions | undefined): Required<MeshOptions> {
  const tol = opts?.tolMm;
  const ptol = opts?.polygonTolMm;
  return {
    tolMm: typeof tol === 'number' && tol > 0 ? tol : DEFAULT_CURVE_TOL_MM,
    polygonTolMm: typeof ptol === 'number' && ptol > 0 ? ptol : 0,
  };
}

function copy(m: MeshData): MeshData {
  return { positions: m.positions.slice(), indices: m.indices.slice() };
}

async function meshCached(piece: BinPiece, opts: MeshOptions | undefined): Promise<MeshData> {
  const k = key(piece, opts);
  let m = cache.get(k);
  if (m) {
    cache.delete(k); // refresh LRU position
  } else {
    m = await meshPiece(piece, normalizeOptions(opts));
  }
  cache.set(k, m);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return copy(m);
}

const api = {
  /** Mesh every piece of the plan, in order. */
  async meshPlan(plan: BinPlan, opts?: MeshOptions): Promise<MeshData[]> {
    const out: MeshData[] = [];
    for (const piece of plan.pieces) out.push(await meshCached(piece, opts));
    return transfer(
      out,
      out.flatMap((m) => [m.positions.buffer, m.indices.buffer] as ArrayBuffer[]),
    );
  },
  clearCache(): void {
    cache.clear();
  },
};

export type MeshWorkerApi = typeof api;

expose(api);
