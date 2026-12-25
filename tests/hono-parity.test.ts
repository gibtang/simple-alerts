import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { stringify as yamlStringify } from 'yaml';
import { beforeAll, describe, expect, it } from 'vitest';

import { createHonoApp, type WorkerEnv } from '../worker/app';
import { setWorkersEnv } from '../src/server/runtime';
import { SCHEMA_SQL } from '../src/server/db';
import { hashPassword, SESSION_COOKIE_NAME } from '../src/server/auth';
import type { D1Binding } from '../src/server/db-d1';

/**
 * Route-by-route parity between the Hono worker and the deployed Next app it
 * replaces. Live prod captures (simple-alerts.gibtang.workers.dev, taken
 * before the cutover) live in tests/fixtures/*.html and are compared against
 * the worker output after documented normalizations (only opaque
 * framework-generated values and Next's own chunk tags may differ).
 */

const ORIGIN = 'https://simple-alerts.gibtang.workers.dev';
const OPERATOR_USERNAME = 'ops';
const OPERATOR_PASSWORD = 'correct horse battery staple';
const PROJECT_KEY = 'k'.repeat(40);
const SESSION_SECRET = 's'.repeat(48);

function fakeD1(db: DatabaseSync): D1Binding {
  return {
    prepare(query: string) {
      const bindValues: unknown[] = [];
      return {
        bind(...values: unknown[]) {
          bindValues.push(...values);
          return this;
        },
        async run() {
          const info = db.prepare(query).run(...(bindValues as never[]));
          return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
        },
        async all<T = Record<string, unknown>>() {
          const results = db.prepare(query).all(...(bindValues as never[])) as T[];
          return { results };
        },
      } as never;
    },
    async batch(statements: { run(): Promise<unknown> }[]) {
      for (const statement of statements) await statement.run();
      return [];
    },
    async exec(query: string) {
      db.exec(query);
    },
  } as unknown as D1Binding;
}

const CONFIG_YAML = yamlStringify({
  server: {
    baseUrl: ORIGIN,
    databasePath: './data/alerts.db',
    sessionSecret: SESSION_SECRET,
  },
  auth: {
    username: OPERATOR_USERNAME,
    passwordHash: hashPassword(OPERATOR_PASSWORD),
  },
  telegram: { botToken: '123456789:AAE_TestToken_ABCDEFGHIJKLMNOPQRSTUVWX' },
  projects: [{ id: 'demo', name: 'Demo', key: PROJECT_KEY, chatId: '-100999' }],
  alerts: { repeatIntervalSeconds: 300, retryWindowHours: 24 },
  retentionDays: 30,
});

const ASSET_BODIES: Record<string, string> = { '/llms.txt': 'Simple Alerts llms.txt body' };

const backing = new DatabaseSync(':memory:');
backing.exec(SCHEMA_SQL);

const ENV: WorkerEnv = {
  ASSETS: {
    fetch: async (request: Request) => {
      const path = new URL(request.url).pathname;
      const body = ASSET_BODIES[path];
      if (body === undefined) return new Response('Not Found', { status: 404 });
      return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    },
  },
  DB: fakeD1(backing),
  ALERTS_CONFIG: {
    get: async (key: string) => (key === 'alerts.yaml' ? CONFIG_YAML : null),
  },
};

const app = createHonoApp();

async function serve(
  path: string,
  init?: RequestInit & { headers?: Record<string, string> },
): Promise<Response> {
  return app.fetch(new Request(ORIGIN + path, init), ENV);
}

function cookieHeader(response: Response): string | undefined {
  const cookies = response.headers.getSetCookie();
  return cookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`) && !c.includes('Expires=Thu, 01 Jan 1970'));
}

function sessionCookieValue(response: Response): string {
  const header = cookieHeader(response);
  expect(header, 'expected a session Set-Cookie').toBeTruthy();
  return header!.split(';')[0]!.split('=').slice(1).join('=');
}

function authedHeaders(cookie: string): Record<string, string> {
  return { cookie: `${SESSION_COOKIE_NAME}=${cookie}`, origin: ORIGIN };
}

async function loginAsOperator(): Promise<string> {
  const response = await serve('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN },
    body: `username=${OPERATOR_USERNAME}&password=${encodeURIComponent(OPERATOR_PASSWORD)}`,
  });
  expect(response.status).toBe(303);
  return sessionCookieValue(response);
}

/** Strip the live capture's framework-only markup (chunks, RSC payloads). */
function normalizeLive(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '')
    .replace(/<link rel="preload"[^>]*>/g, '')
    .replace(/\/_next\/static\/css\/[^"]*/g, '/globals.css')
    .replace(/<!--[\s\S]*?-->/g, '')
    // Next's RSC bootstrap placeholder ahead of the layout body.
    .replace('<div hidden=""></div>', '');
}

/** Strip the worker's injected reveal-button script. */
function normalizeWorker(html: string): string {
  return html.replace(/<script>[\s\S]*?<\/script>/g, '');
}

function fixture(name: string): string {
  return readFileSync(join(__dirname, 'fixtures', name), 'utf8');
}

function expectSecurityHeaders(response: Response): void {
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('x-frame-options')).toBe('DENY');
  expect(response.headers.get('referrer-policy')).toBe('same-origin');
  expect(response.headers.get('content-security-policy')).toBe(
    "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
  );
  expect(response.headers.get('permissions-policy')).toBe('camera=(), microphone=(), geolocation=()');
}

let operatorCookie: string;

beforeAll(async () => {
  setWorkersEnv(ENV as unknown as Record<string, unknown>);
  operatorCookie = await loginAsOperator();
  backing.prepare('UPDATE heartbeat SET at = ? WHERE id = 1').run(Date.now());
});

describe('unauthenticated page routes (live-capture parity)', () => {
  it('GET / redirects 307 to /login', async () => {
    const response = await serve('/');
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/login');
    expect(await response.text()).toBe('');
    expectSecurityHeaders(response);
  });

  it('GET /login matches the live capture after documented normalization', async () => {
    const response = await serve('/login');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe(
      'private, no-cache, no-store, max-age=0, must-revalidate',
    );
    expect(normalizeWorker(await response.text())).toBe(normalizeLive(fixture('login.html')));
  });

  it('GET /privacy matches the live capture', async () => {
    const response = await serve('/privacy');
    expect(response.status).toBe(200);
    expect(normalizeWorker(await response.text())).toBe(normalizeLive(fixture('privacy.html')));
  });

  it('GET /terms matches the live capture', async () => {
    const response = await serve('/terms');
    expect(response.status).toBe(200);
    expect(normalizeWorker(await response.text())).toBe(normalizeLive(fixture('terms.html')));
  });

  it('GET /nonexistent serves the not-found document with 404 (live parity)', async () => {
    const response = await serve('/nonexistent');
    expect(response.status).toBe(404);
    const html = await response.text();
    expect(html).toContain('<title>Simple Alerts</title>');
    expect(normalizeWorker(html)).toBe(normalizeLive(fixture('404.html')));
    expectSecurityHeaders(response);
  });

  it('GET /login carries the reveal-button script for PasswordInput', async () => {
    const response = await serve('/login');
    const html = await response.text();
    expect(html).toContain('class="reveal-btn"');
    expect(html).toMatch(/<script>\(function\(\)\{var EYE=/);
    expect(html).toContain("closest('.reveal-btn')");
  });

  it('GET /groups/1 redirects 307 to /login like requireSession', async () => {
    const response = await serve('/groups/1');
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/login');
  });
});

describe('metadata and asset routes', () => {
  it('GET /robots.txt byte-matches the live prod body', async () => {
    const response = await serve('/robots.txt');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('User-Agent: *\nDisallow: /\n\n');
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
  });

  it('GET /llms.txt is served from the assets bundle with security headers', async () => {
    const response = await serve('/llms.txt');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('Simple Alerts llms.txt body');
    expectSecurityHeaders(response);
  });
});

describe('HEAD requests', () => {
  it('HEAD / behaves like GET / redirect with no body', async () => {
    const response = await serve('/', { method: 'HEAD' });
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/login');
    expect(await response.text()).toBe('');
  });

  it('HEAD /login returns page headers with an empty body', async () => {
    const response = await serve('/login', { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await response.text()).toBe('');
  });
});

describe('GET /api/health', () => {
  it('reports ok with a fresh heartbeat', async () => {
    const response = await serve('/api/health');
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.status).toBe('ok');
    expect(body.database).toBe('ok');
    expect(body.worker).toBe('ok');
    expect(typeof body.lastHeartbeat).toBe('number');
  });

  it('reports unhealthy 503 when the heartbeat is stale', async () => {
    backing.prepare('UPDATE heartbeat SET at = ? WHERE id = 1').run(Date.now() - 10 * 60 * 1000);
    const response = await serve('/api/health');
    expect(response.status).toBe(503);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.status).toBe('unhealthy');
    expect(body.worker).toBe('stale');
    backing.prepare('UPDATE heartbeat SET at = ? WHERE id = 1').run(Date.now());
  });
});

describe('POST /api/ingest (SDK contract)', () => {
  it('rejects missing/unknown bearer keys with 401', async () => {
    const response = await serve('/api/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Err', message: 'boom' }),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid project key' });
  });

  it('accepts a valid report 202 {id, groupId}', async () => {
    const response = await serve('/api/ingest', {
      method: 'POST',
      headers: { authorization: `Bearer ${PROJECT_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'TypeError',
        message: 'x is not a function',
        source: 'server',
        stack: 'at fn (a.ts:1:1)',
      }),
    });
    expect(response.status).toBe(202);
    const body = (await response.json()) as { id: number; groupId: number };
    expect(Number.isInteger(body.id)).toBe(true);
    expect(Number.isInteger(body.groupId)).toBe(true);
  });

  it('rejects invalid JSON with 400 and oversized bodies with 413', async () => {
    const badJson = await serve('/api/ingest', {
      method: 'POST',
      headers: { authorization: `Bearer ${PROJECT_KEY}` },
      body: '{not json',
    });
    expect(badJson.status).toBe(400);

    const oversized = await serve('/api/ingest', {
      method: 'POST',
      headers: { authorization: `Bearer ${PROJECT_KEY}` },
      body: JSON.stringify({ name: 'E', message: 'y'.repeat(65 * 1024) }),
    });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ error: 'report exceeds 64 KiB limit' });
  });

  it('rejects invalid payloads with 400', async () => {
    const response = await serve('/api/ingest', {
      method: 'POST',
      headers: { authorization: `Bearer ${PROJECT_KEY}` },
      body: JSON.stringify({ message: 'missing name' }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe('report payload does not match the required shape');
  });
});

describe('POST /api/auth/login', () => {
  it('rejects foreign origins with 403', async () => {
    const response = await serve('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' },
      body: 'username=ops&password=x',
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'cross-origin form submission rejected' });
  });

  it('rejects non-form content types with 415', async () => {
    const response = await serve('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: '{"username":"ops"}',
    });
    expect(response.status).toBe(415);
  });

  it('redirects bad credentials 303 to /login?error=invalid without a cookie', async () => {
    const response = await serve('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN },
      body: `username=${OPERATOR_USERNAME}&password=wrong`,
    });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${ORIGIN}/login?error=invalid`);
    expect(cookieHeader(response)).toBeUndefined();
  });
});

describe('authenticated dashboard surface', () => {
  let cookie: string;

  beforeAll(async () => {
    // Reset the operator throttle after the failed-attempt test above.
    backing.exec('DELETE FROM login_throttle');
    cookie = await loginAsOperator();
  });

  it('GET / renders the Overview dashboard for a session', async () => {
    const response = await serve('/', { headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie}` } });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('<title>Dashboard · Simple Alerts</title>');
    expect(html).toContain('<h1>Overview</h1>');
    expect(html).toContain('Signed in as ops');
    expect(html).toContain('Demo');
    expectSecurityHeaders(response);
  });

  it('GET / honors the project filter and notice params', async () => {
    const response = await serve('/?project=demo&notice=retry', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie}` },
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('for “Demo”');
    expect(html).toContain('chip active');
    expect(html).toMatch(/retry/i);
  });

  it('rejects a stale session cookie with the /login redirect', async () => {
    const response = await serve('/', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${'a'.repeat(64)}.deadbeef` },
    });
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/login');
  });

  it('GET /groups/[id] serves the group detail page; unknown ids 404', async () => {
    const groupIdRow = backing
      .prepare('SELECT id FROM groups WHERE name = ?')
      .get('TypeError') as { id: number | bigint } | undefined;
    expect(groupIdRow).toBeDefined();

    const detail = await serve(`/groups/${groupIdRow!.id}`, {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie}` },
    });
    expect(detail.status).toBe(200);
    const html = await detail.text();
    expect(html).toContain('<title>TypeError · Simple Alerts</title>');
    expect(html).toContain('x is not a function');

    const missing = await serve('/groups/999999', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie}` },
    });
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain('Page not found');

    const malformed = await serve('/groups/abc', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie}` },
    });
    expect(malformed.status).toBe(404);
  });

  it('POST /api/projects/[id]/test enqueues a test delivery', async () => {
    // Same-origin check runs before the session check (baseline order).
    const noOrigin = await serve('/api/projects/demo/test', { method: 'POST' });
    expect(noOrigin.status).toBe(403);

    const unauthed = await serve('/api/projects/demo/test', {
      method: 'POST',
      headers: { origin: ORIGIN },
    });
    expect(unauthed.status).toBe(401);

    const unknown = await serve('/api/projects/nope/test', {
      method: 'POST',
      headers: authedHeaders(cookie),
    });
    expect(unknown.status).toBe(404);

    const response = await serve('/api/projects/demo/test', {
      method: 'POST',
      headers: authedHeaders(cookie),
    });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${ORIGIN}/?project=demo&notice=test`);
    const row = backing
      .prepare("SELECT kind, status FROM deliveries WHERE project_id = 'demo' AND kind = 'test'")
      .get() as { kind: string; status: string } | undefined;
    expect(row?.status).toBe('pending');
  });

  it('POST /api/deliveries/[id]/retry retries failed deliveries only', async () => {
    const noOrigin = await serve('/api/deliveries/999999/retry', { method: 'POST' });
    expect(noOrigin.status).toBe(403);

    const failed = await serve('/api/deliveries/999999/retry', {
      method: 'POST',
      headers: authedHeaders(cookie),
    });
    expect(failed.status).toBe(404);
    expect(await failed.json()).toEqual({ error: 'unknown delivery' });

    const deliveryRow = backing
      .prepare("SELECT id FROM deliveries WHERE kind = 'test'")
      .get() as { id: number | bigint } | undefined;
    expect(deliveryRow).toBeDefined();
    backing
      .prepare("UPDATE deliveries SET status = 'failed' WHERE id = ?")
      .run(deliveryRow!.id);

    const notFailedProbe = backing
      .prepare("SELECT id FROM deliveries WHERE status = 'pending'")
      .get() as { id: number | bigint } | undefined;
    if (notFailedProbe !== undefined) {
      const notFailed = await serve(`/api/deliveries/${notFailedProbe.id}/retry`, {
        method: 'POST',
        headers: authedHeaders(cookie),
      });
      expect(notFailed.status).toBe(303);
      expect(notFailed.headers.get('location')).toBe(`${ORIGIN}/?notice=retry-not-failed`);
    }

    const response = await serve(`/api/deliveries/${deliveryRow!.id}/retry`, {
      method: 'POST',
      headers: authedHeaders(cookie),
    });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${ORIGIN}/?notice=retry`);
    const status = backing
      .prepare('SELECT status FROM deliveries WHERE id = ?')
      .get(deliveryRow!.id) as { status: string };
    expect(status.status).toBe('pending');
  });

  it('POST /api/auth/logout destroys the session', async () => {
    const response = await serve('/api/auth/logout', {
      method: 'POST',
      headers: authedHeaders(cookie),
    });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${ORIGIN}/login`);
    const cleared = response.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    expect(cleared).toContain('Expires=Thu, 01 Jan 1970');

    const stale = await serve('/', { headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie}` } });
    expect(stale.status).toBe(307);
  });

  it('rate-limits the sixth failed login attempt for the operator', async () => {
    for (let i = 0; i < 5; i += 1) {
      const attempt = await serve('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN },
        body: `username=${OPERATOR_USERNAME}&password=wrong`,
      });
      expect(attempt.status).toBe(303);
    }
    const denied = await serve('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN },
      body: `username=${OPERATOR_USERNAME}&password=wrong`,
    });
    expect(denied.status).toBe(303);
    expect(denied.headers.get('location')).toBe(`${ORIGIN}/login?error=rate`);
    backing.exec('DELETE FROM login_throttle');
  });
});

describe('response header parity', () => {
  it('API error responses carry the Next security headers', async () => {
    const response = await serve('/api/ingest', { method: 'POST', body: 'x' });
    expectSecurityHeaders(response);
  });
});
