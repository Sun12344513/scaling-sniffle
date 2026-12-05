import { AsyncLocalStorage } from 'node:async_hooks';
import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from '../../env.d.ts';
import { createD1StorageBucket, type ObjectStorageBucket } from '../services/d1Storage.ts';

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface WorkerContextStore {
  env: Env;
  executionCtx?: ExecutionContextLike;
}

const workerContextStorage = new AsyncLocalStorage<WorkerContextStore>();
let fallbackTestEnv: Env | null = null;

export function runWithWorkerContext<T>(store: WorkerContextStore, fn: () => T): T {
  return workerContextStorage.run(store, fn);
}

export function setFallbackWorkerEnv(env: Env | null): void {
  fallbackTestEnv = env;
}

export function tryGetWorkerContext(): WorkerContextStore | undefined {
  const active = workerContextStorage.getStore();
  if (active) return active;
  if (fallbackTestEnv) {
    return { env: fallbackTestEnv };
  }
  return undefined;
}

export function getEnv(): Env {
  const ctx = tryGetWorkerContext();
  if (!ctx?.env) {
    throw new Error('WORKER_ENV_UNAVAILABLE: Request is not running inside a Cloudflare Worker context.');
  }
  return ctx.env;
}

export function tryGetEnv(): Env | undefined {
  return tryGetWorkerContext()?.env;
}

export function getDbBinding(explicitDb?: D1Database): D1Database {
  if (explicitDb) return explicitDb;
  const env = tryGetEnv();
  if (!env?.DB) {
    throw new Error('D1_BINDING_UNAVAILABLE: Cloudflare D1 DB binding is not configured.');
  }
  return env.DB;
}

export function getStorageBucket(explicitDb?: D1Database): ObjectStorageBucket {
  return createD1StorageBucket(getDbBinding(explicitDb));
}

export function getExecutionCtx(): ExecutionContextLike | undefined {
  return tryGetWorkerContext()?.executionCtx;
}

export function waitUntilSafe(promise: Promise<unknown>): void {
  const ctx = getExecutionCtx();
  if (ctx) {
    ctx.waitUntil(
      promise.catch((err) => {
        console.error('[MoonPro waitUntil]', err instanceof Error ? err.message : String(err));
      })
    );
  }
}
