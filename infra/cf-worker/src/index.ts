import { loadConfig } from '../../../src/server/config';
import { setWorkersEnv } from '../../../src/server/runtime';
import { getDb } from '../../../src/server/db';
import { runWorkerTick } from '../../../src/server/worker';
import {
  markMaintenance,
  runMaintenance,
} from '../../../src/server/queue';
import { constantTimeEqual } from '../../../src/server/compare';

/**
 * simple-alerts worker: scheduled tick + authorized /run endpoint.
 *
 * CF cron triggers are broken account-wide for new triggers, so the live
 * cadence is VPS systemd curl pingers calling GET /run?key=<CRON_KEY>&job=
 * tick|maintenance (dramasub PR #136 pattern). scheduled() runs the same
 * tick for when the CF scheduler recovers.
 *
 * GET /run?key=...&job=tick|maintenance (or x-cron-key header):
 * - tick: full worker tick (lease recovery, due deliveries, heartbeat,
 *   maintenance gated by the heartbeat marker interval).
 * - maintenance: forced retention/cleanup sweep.
 * 403 without the key; 200 {"ok":true,...} on success.
 */

export interface Env {
  DB: {
    prepare(query: string): {
      bind(...values: unknown[]): {
        run(): Promise<{ meta: { changes?: number; last_row_id?: number } }>;
        all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
      };
    };
    batch<T>(statements: unknown[]): Promise<{ results: T[] }[]>;
    exec(query: string): Promise<unknown>;
  };
  ALERTS_CONFIG: { get(key: string): Promise<string | null> };
  CRON_KEY: string;
}

async function checkKey(req: Request, env: Env, url: URL): Promise<boolean> {
  const headerKey = req.headers.get('x-cron-key');
  const queryKey = url.searchParams.get('key');
  const expected = env.CRON_KEY;
  if (typeof expected !== 'string' || expected.length === 0) return false;
  if (headerKey !== null && constantTimeEqual(headerKey, expected)) return true;
  if (queryKey !== null && constantTimeEqual(queryKey, expected)) return true;
  return false;
}

async function doJob(env: Env, job: 'tick' | 'maintenance'): Promise<Response> {
  setWorkersEnv(env as unknown as Record<string, unknown>);
  const config = await loadConfig();
  const db = await getDb();
  const startedAt = Date.now();
  if (job === 'maintenance') {
    await runMaintenance(db, config, Date.now());
    await markMaintenance(db, Date.now());
    return Response.json({ ok: true, job, ms: Date.now() - startedAt });
  }
  const result = await runWorkerTick({ db, config });
  return Response.json({ ok: true, job: 'tick', ...result, ms: Date.now() - startedAt });
}

interface ScheduledEvent {
  cron: string;
}

interface ExecContext {
  waitUntil(promise: Promise<unknown>): void;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname !== '/run') return new Response('not found', { status: 404 });
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return Response.json({ ok: false, error: 'method not allowed' }, { status: 405 });
    }
    if (!(await checkKey(req, env, url))) {
      return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
    }
    const job = url.searchParams.get('job');
    if (job !== 'tick' && job !== 'maintenance') {
      return Response.json({ ok: false, error: 'job must be tick or maintenance' }, { status: 400 });
    }
    try {
      return await doJob(env, job);
    } catch (error) {
      console.error('[worker] job failed:', error instanceof Error ? error.message : error);
      return Response.json(
        { ok: false, error: error instanceof Error ? error.message : 'unknown error' },
        { status: 500 },
      );
    }
  },

  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecContext): Promise<void> {
    await doJob(env, 'tick');
  },
};
