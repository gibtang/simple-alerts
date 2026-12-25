/**
 * Runtime detection. The Hono worker entry (worker/hono.ts) registers the
 * isolate bindings via setWorkersEnv() before dispatching a request; worker
 * code paths then resolve env bindings directly. Everywhere else (next
 * dev/start, node scripts, tests) setWorkersEnv() has not run and we use the
 * local node:sqlite path.
 */

let overrideEnv: Record<string, unknown> | null = null;

/**
 * Standalone worker entry points register their bindings here; the Hono
 * entry calls this once per request with the Worker env object.
 */
export function setWorkersEnv(env: Record<string, unknown>): void {
  overrideEnv = env;
}

export function isWorkersRuntime(): boolean {
  return overrideEnv !== null;
}

export function getWorkersEnv(): Record<string, unknown> {
  if (overrideEnv === null) {
    throw new Error('Workers bindings are not initialized; setWorkersEnv() was not called');
  }
  return overrideEnv;
}
