/**
 * Main-thread client for the mesh worker.
 *
 *   const mesher = createMeshClient();
 *   try {
 *     const meshes = await mesher.meshPlan(plan, { tolMm: 0.05 });
 *   } catch (e) {
 *     if (isSupersededError(e)) return; // a newer request replaced this one
 *     throw e;
 *   }
 *
 * Latest wins, cheaply: at most ONE request is in the worker at a time. While it runs, further
 * calls are parked in a single "pending" slot; a newer call replaces the parked one, whose promise
 * rejects with a `SupersededError` without ever reaching the worker. The in-flight request is
 * allowed to finish (so the preview keeps updating at kernel speed during a drag), then the parked
 * one is sent. Meshes are transferred, never copied. After any error the worker is recreated, so
 * one failure never breaks later calls.
 */
import type { BinPlan, MeshData } from '@/core/types';
import { createWorkerClient, type WorkerClient } from '@/core/workerClient';
import type { MeshOptions } from './mesh';
import type { MeshWorkerApi } from './mesh.worker';

export class SupersededError extends Error {
  constructor() {
    super('mesh request superseded by a newer one');
    this.name = 'SupersededError';
  }
}

export function isSupersededError(e: unknown): e is SupersededError {
  return e instanceof Error && e.name === 'SupersededError';
}

export interface MeshClient {
  meshPlan(plan: BinPlan, opts?: MeshOptions): Promise<MeshData[]>;
  dispose(): void;
}

interface Pending {
  plan: BinPlan;
  opts: MeshOptions | undefined;
  resolve: (m: MeshData[]) => void;
  reject: (e: unknown) => void;
}

export function createMeshClient(): MeshClient {
  // The worker is (re)created lazily. After ANY failure (worker load error, WASM crash, a thrown
  // kernel error) it is terminated and a fresh one - with a fresh WASM instance - serves the next call.
  let client: WorkerClient<MeshWorkerApi> | null = null;
  const getClient = (): WorkerClient<MeshWorkerApi> => {
    if (!client) {
      client = createWorkerClient<MeshWorkerApi>(
        () => new Worker(new URL('./mesh.worker.ts', import.meta.url), { type: 'module' }),
      );
    }
    return client;
  };
  const resetClient = (c: WorkerClient<MeshWorkerApi>): void => {
    c.dispose();
    if (client === c) client = null;
  };
  let busy = false;
  let pending: Pending | null = null;
  let current: Pending | null = null;
  let disposed = false;

  const run = (job: Pending): void => {
    busy = true;
    current = job;
    let c: WorkerClient<MeshWorkerApi>;
    try {
      c = getClient();
    } catch (e) {
      job.reject(e);
      busy = false;
      current = null;
      return;
    }
    Promise.race([c.api.meshPlan(job.plan, job.opts), c.failed])
      .then(job.resolve, (e: unknown) => {
        resetClient(c);
        job.reject(e);
      })
      .finally(() => {
        busy = false;
        current = null;
        const next = pending;
        pending = null;
        if (next && !disposed) run(next);
      });
  };

  return {
    meshPlan(plan, opts) {
      if (disposed) return Promise.reject(new Error('mesh client disposed'));
      return new Promise<MeshData[]>((resolve, reject) => {
        const job: Pending = { plan, opts, resolve, reject };
        if (!busy) {
          run(job);
          return;
        }
        if (pending) pending.reject(new SupersededError());
        pending = job;
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (pending) pending.reject(new SupersededError());
      pending = null;
      if (current) current.reject(new Error('mesh client disposed'));
      current = null;
      if (client) client.dispose();
      client = null;
    },
  };
}
