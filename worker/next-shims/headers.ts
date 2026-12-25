// Request-scoped Next server API surface for the Hono worker. The ported
// route modules and pages call next/headers' cookies() and next/navigation's
// redirect()/notFound(); the worker entry puts the request cookies into an
// AsyncLocalStorage before any page code runs, and these shims resolve them.

import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContext {
  /** The raw request headers (cookies are read from `cookie`). */
  headers: Headers;
}

const storage = new AsyncLocalStorage<RequestContext>();

/** Run `fn` with `headers` as the ambient request context. */
export function runWithRequestContext<T>(headers: Headers, fn: () => T): T {
  return storage.run({ headers }, fn);
}

/** Request cookie header values, in order. */
function requestCookies(headers: Headers): Array<{ name: string; value: string }> {
  const raw = headers.get('cookie');
  if (raw === null || raw === '') return [];
  const out: Array<{ name: string; value: string }> = [];
  for (const pair of raw.split(';')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    out.push({ name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim() });
  }
  return out;
}

/** The next/headers surface the app uses (read-only request cookies). */
export interface ReadonlyRequestCookies {
  get(name: string): { name: string; value: string } | undefined;
  getAll(): Array<{ name: string; value: string }>;
  has(name: string): boolean;
}

export function cookies(): ReadonlyRequestCookies {
  const ctx = storage.getStore();
  if (ctx === undefined) {
    throw new Error('cookies() called outside the request-scoped context');
  }
  const all = requestCookies(ctx.headers);
  return {
    get(name: string) {
      return all.find((c) => c.name === name);
    },
    getAll() {
      return [...all];
    },
    has(name: string) {
      return all.some((c) => c.name === name);
    },
  };
}
