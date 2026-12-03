import { getCloudflareContext } from '@opennextjs/cloudflare';

/**
 * Runtime detection. On Workers (OpenNext), getCloudflareContext returns the
 * isolate bindings; everywhere else (next dev/start, node scripts, tests)
 * it throws and we run on the local node:sqlite path.
 */

let overrideEnv: Record<string, unknown> | null = null;

/**
 * Standalone worker entry points (outside OpenNext) register their bindings
 * here; getCloudflareContext is unavailable there.
 */
export function setWorkersEnv(env: Record<string, unknown>): void {
  overrideEnv = env;
}

export function isWorkersRuntime(): boolean {
  if (overrideEnv !== null) return true;
  try {
    void getCloudflareContext().env;
    return true;
  } catch {
    return false;
  }
}

export function getWorkersEnv(): Record<string, unknown> {
  if (overrideEnv !== null) return overrideEnv;
  return getCloudflareContext().env as unknown as Record<string, unknown>;
}
