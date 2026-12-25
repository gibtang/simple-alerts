import { Hono, type Context } from 'hono';

import { runWithRequestContext } from './next-shims/headers';
import {
  isNotFoundSignal,
  isRedirectSignal,
  type RedirectSignal,
} from './next-shims/navigation';
import { responseCookieValues } from './next-shims/server';
import {
  LOGIN_REVEAL_SCRIPT,
  renderErrorDocument,
  renderNotFoundDocument,
  renderPageDocument,
  resolveHead,
} from './document';
import type { Metadata } from 'next';

import { setWorkersEnv } from '../src/server/runtime';
import DashboardRoute, { metadata as dashboardMetadata } from '../src/app/page';
import LoginRoute, { metadata as loginMetadata } from '../src/app/login/page';
import PrivacyRoute, { metadata as privacyMetadata } from '../src/app/privacy/page';
import TermsRoute, { metadata as termsMetadata } from '../src/app/terms/page';
import GroupDetailRoute, {
  generateMetadata as groupGenerateMetadata,
} from '../src/app/groups/[id]/page';
import robotsRoute from '../src/app/robots';
import { GET as healthRouteGET } from '../src/app/api/health/route';
import { POST as ingestRoutePOST } from '../src/app/api/ingest/route';
import { POST as loginApiRoutePOST } from '../src/app/api/auth/login/route';
import { POST as logoutApiRoutePOST } from '../src/app/api/auth/logout/route';
import { POST as retryApiRoutePOST } from '../src/app/api/deliveries/[id]/retry/route';
import { POST as testApiRoutePOST } from '../src/app/api/projects/[id]/test/route';
import type { ReactNode } from 'react';

// Hono routes for the Simple Alerts dashboard, in the same precedence as the
// Next app: static pages, dynamic routes, API routes, then the asset
// fallback and the not-found document. Route modules are the SAME Next route
// modules the OpenNext app served; redirect()/notFound() signals and
// cookies()/NextResponse calls resolve through the worker shims.

export interface WorkerEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DB: unknown;
  ALERTS_CONFIG: { get(key: string): Promise<string | null> };
}

type AppContext = Context<{ Bindings: WorkerEnv }>;

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'content-security-policy':
    "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};

const DYNAMIC_CACHE_CONTROL = 'private, no-cache, no-store, max-age=0, must-revalidate';

function htmlResponse(html: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': DYNAMIC_CACHE_CONTROL,
      ...extraHeaders,
    },
  });
}

/** Turn redirect()/notFound()/thrown errors into the Next app's responses. */
async function dispatchPageError(error: unknown): Promise<Response> {
  if (isRedirectSignal(error)) {
    return new Response(null, { status: error.status, headers: { location: error.location } });
  }
  if (isNotFoundSignal(error)) {
    return htmlResponse(await renderNotFoundDocument(), 404);
  }
  console.error('[simple-alerts] page render failed', error);
  return htmlResponse(renderErrorDocument(), 500);
}

type MetadataSource = Metadata | undefined;

interface PageRoute {
  metadata: MetadataSource | (() => Promise<MetadataSource>);
  /** Resolves the page component's element tree (pages are async fns). */
  tree: () => ReactNode | Promise<ReactNode>;
  scripts?: string[];
}

async function renderPageRoute(c: AppContext, route: PageRoute): Promise<Response> {
  return runWithRequestContext(c.req.raw.headers, async () => {
    try {
      const headPromise = Promise.resolve(
        typeof route.metadata === 'function' ? route.metadata() : route.metadata,
      );
      // Metadata and the page tree run concurrently, like Next does.
      const [meta] = await Promise.all([headPromise, route.tree()]);
      return htmlResponse(await renderPageDocument(resolveHead(meta), route.tree, route.scripts));
    } catch (error) {
      return dispatchPageError(error);
    }
  });
}

/** The Next searchParams object: every query key is string | string[] | undefined. */
function searchParamsOf(request: Request): Record<string, string | string[] | undefined> {
  const query = new URL(request.url).searchParams;
  const out: Record<string, string | string[] | undefined> = {};
  for (const key of new Set(query.keys())) {
    const values = query.getAll(key);
    out[key] = values.length > 1 ? values : values[0];
  }
  return out;
}

/** Next 16 metadata-route body for the app's robots.ts export. */
function renderRobotsTxt(): string {
  const robots = robotsRoute();
  const rules = Array.isArray(robots.rules) ? robots.rules : [robots.rules];
  const lines: string[] = [];
  for (const rule of rules) {
    if (rule === null || rule === undefined) continue;
    const agents = rule.userAgent
      ? Array.isArray(rule.userAgent)
        ? rule.userAgent
        : [rule.userAgent]
      : ['*'];
    for (const agent of agents) lines.push(`User-Agent: ${agent}`);
    const disallow = rule.disallow
      ? Array.isArray(rule.disallow)
        ? rule.disallow
        : [rule.disallow]
      : [];
    for (const path of disallow) lines.push(`Disallow: ${path}`);
  }
  return lines.map((line) => `${line}\n`).join('') + '\n';
}

/** Wrap an API route handler with the request context the shims read. */
function apiHandler(
  handler: (request: Request, params: Record<string, string>) => Promise<Response> | Response,
): (c: AppContext) => Promise<Response> {
  return async (c) => {
    return runWithRequestContext(c.req.raw.headers, async () => {
      const response = await handler(c.req.raw, c.req.param());
      const cookies = responseCookieValues(response);
      if (cookies.length > 0) {
        const headers = new Headers(response.headers);
        for (const cookie of cookies) headers.append('set-cookie', cookie);
        return new Response(response.body, { status: response.status, headers });
      }
      return response;
    });
  };
}

export function createHonoApp(): Hono<{ Bindings: WorkerEnv }> {
  const app = new Hono<{ Bindings: WorkerEnv }>();

  app.use('*', async (c, next) => {
    await next();
    // Asset-binding responses carry immutable headers; rebuild in that case.
    let response = c.res;
    try {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        response.headers.set(name, value);
      }
    } catch {
      const headers = new Headers(response.headers);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        headers.set(name, value);
      }
      response = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
      c.res = response;
    }
  });

  app.get('/robots.txt', (c) => {
    const body = renderRobotsTxt();
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/plain', 'cache-control': 'public, max-age=0, must-revalidate' },
    });
  });

  app.get('/', (c) =>
    renderPageRoute(c, {
      metadata: dashboardMetadata,
      tree: () => DashboardRoute({ searchParams: Promise.resolve(searchParamsOf(c.req.raw)) }),
    }),
  );

  app.get('/login', (c) =>
    renderPageRoute(c, {
      metadata: loginMetadata,
      tree: () => LoginRoute({ searchParams: Promise.resolve(searchParamsOf(c.req.raw)) }),
      scripts: [LOGIN_REVEAL_SCRIPT],
    }),
  );

  app.get('/privacy', (c) =>
    renderPageRoute(c, { metadata: privacyMetadata, tree: () => PrivacyRoute() }),
  );
  app.get('/terms', (c) =>
    renderPageRoute(c, { metadata: termsMetadata, tree: () => TermsRoute() }),
  );

  app.get('/groups/:id', (c) =>
    renderPageRoute(c, {
      metadata: () => groupGenerateMetadata({ params: Promise.resolve(c.req.param()) }),
      tree: () => GroupDetailRoute({ params: Promise.resolve(c.req.param()) }),
    }),
  );

  // Wrong-method requests on a registered API route return 405 with an empty
  // body, exactly like the Next route handlers did.
  const methodNotAllowed = () => new Response(null, { status: 405 });
  const WRONG_METHODS = ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;

  app.get('/api/health', apiHandler(() => healthRouteGET()));
  app.on([...WRONG_METHODS], '/api/health', methodNotAllowed);
  app.post('/api/ingest', apiHandler((request) => ingestRoutePOST(request)));
  app.on([...WRONG_METHODS], '/api/ingest', methodNotAllowed);
  app.post('/api/auth/login', apiHandler((request) => loginApiRoutePOST(request)));
  app.on([...WRONG_METHODS], '/api/auth/login', methodNotAllowed);
  app.post('/api/auth/logout', apiHandler((request) => logoutApiRoutePOST(request)));
  app.on([...WRONG_METHODS], '/api/auth/logout', methodNotAllowed);
  app.on('POST', '/api/deliveries/:id/retry', apiHandler((request, params) =>
    retryApiRoutePOST(request, { params: Promise.resolve({ id: params.id }) }),
  ));
  app.on([...WRONG_METHODS], '/api/deliveries/:id/retry', methodNotAllowed);
  app.on('POST', '/api/projects/:id/test', apiHandler((request, params) =>
    testApiRoutePOST(request, { params: Promise.resolve({ id: params.id }) }),
  ));
  app.on([...WRONG_METHODS], '/api/projects/:id/test', methodNotAllowed);

  // Asset fallback: static files live in the ASSETS bundle; anything else is
  // the not-found document (404), matching the Next app.
  app.get('*', async (c) => {
    const url = new URL(c.req.url);
    try {
      const asset = await c.env.ASSETS.fetch(new Request(url.origin + url.pathname));
      if (asset.status !== 404) return asset;
    } catch (error) {
      console.error('[simple-alerts] asset lookup failed', error);
    }
    return runWithRequestContext(c.req.raw.headers, async () =>
      htmlResponse(await renderNotFoundDocument(), 404),
    );
  });
  app.all('*', (c) =>
    runWithRequestContext(c.req.raw.headers, async () =>
      htmlResponse(await renderNotFoundDocument(), 404),
    ),
  );

  return app;
}

