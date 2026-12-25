// Server-side document rendering for the Hono worker. Pages are the SAME
// Next route modules the OpenNext app serves (imported directly); the root
// layout, head tags and the login reveal-button script are composed here so
// the emitted HTML matches the Next app's server output (minus Next's
// framework chunk tags, which are invisible).

import type { Metadata } from 'next';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server.browser';
import RootLayout from '../src/app/layout';
import NotFoundPage from '../src/app/not-found';

const CSS_PATH = '/globals.css';
const TITLE_TEMPLATE = '%s · Simple Alerts';
const DEFAULT_TITLE = 'Simple Alerts';
const DEFAULT_DESCRIPTION =
  'Self-hosted error alerts grouped, deduplicated and delivered to Telegram.';

export interface HeadTags {
  title: string;
  description: string;
}

type MetadataLike = Metadata | undefined;

/** Apply the root layout's title template to a route's metadata export. */
export function resolveHead(metadata: MetadataLike): HeadTags {
  const meta = metadata ?? {};
  const titleValue: Metadata['title'] = 'title' in meta ? meta.title : undefined;
  let title = DEFAULT_TITLE;
  if (typeof titleValue === 'string') {
    title = titleValue === DEFAULT_TITLE ? DEFAULT_TITLE : TITLE_TEMPLATE.replace('%s', titleValue);
  } else if (titleValue !== null && titleValue !== undefined && typeof titleValue === 'object') {
    const absolute = 'absolute' in titleValue ? titleValue.absolute : undefined;
    if (typeof absolute === 'string') title = absolute;
  }
  const description =
    'description' in meta && typeof meta.description === 'string'
      ? meta.description
      : DEFAULT_DESCRIPTION;
  return { title, description };
}

// The login page's PasswordInput is a client component; the worker ships a
// tiny delegated toggle so the reveal button behaves exactly like the
// hydrated React version (type swap, icon swap, aria/title updates).
const ICON_ATTRS =
  'viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
const EYE_SVG = `<svg ${ICON_ATTRS}><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
const EYE_OFF_SVG = `<svg ${ICON_ATTRS}><path d="m3 3 18 18"/><path d="M10.6 5.2A11 11 0 0 1 12 5c6.5 0 10 7 10 7a17.7 17.7 0 0 1-3.1 4.2"/><path d="M6.7 6.7C3.8 8.6 2 12 2 12s3.5 7 10 7a11 11 0 0 0 4.3-.9"/><path d="M9.9 9.9a3 3 0 1 0 4.2 4.2"/></svg>`;

const REVEAL_SCRIPT = `(function(){var EYE=${JSON.stringify(EYE_SVG)};var OFF=${JSON.stringify(
  EYE_OFF_SVG,
)};document.addEventListener('click',function(e){var b=e.target.closest('.reveal-btn');if(!b)return;var g=b.closest('.input-group');var i=g&&g.querySelector('input');if(!i)return;var shown=i.type==='text';i.type=shown?'password':'text';b.innerHTML=shown?EYE:OFF;b.setAttribute('aria-pressed',shown?'false':'true');b.setAttribute('aria-label',shown?'Show password':'Hide password');b.setAttribute('title',shown?'Show password':'Hide password');});})();`;

// React 19 hoists precedence-tagged stylesheets to the end of <head>, which
// would reorder the tags relative to the deployed pages; the head is emitted
// as a raw string in the exact order the Next app rendered it.
function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(value: string): string {
  return escapeText(value).replace(/"/g, '&quot;');
}

function headMarkup(head: HeadTags, noindex = false): string {
  return (
    '<head>' +
    '<meta charSet="utf-8"/>' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"/>' +
    `<link rel="stylesheet" href="${CSS_PATH}" data-precedence="next"/>` +
    // Next stamps not-found documents with noindex.
    (noindex ? '<meta name="robots" content="noindex"/>' : '') +
    `<title>${escapeText(head.title)}</title>` +
    `<meta name="description" content="${escapeAttr(head.description)}"/>` +
    '</head>'
  );
}

// The root layout owns <html>/<body> (byte-identical to the Next app); React
// renders the layout's <html> with an empty <head>, and the resolved head is
// injected there — exactly where the Next app emitted its head tags.
function htmlDocument(
  head: HeadTags,
  layoutMarkup: string,
  scripts: string[] = [],
  noindex = false,
): string {
  let html = `<!DOCTYPE html>${layoutMarkup.replace(
    '<html lang="en"><head></head>',
    `<html lang="en">${headMarkup(head, noindex)}`,
  )}`;
  if (scripts.length > 0) {
    html = html.replace(
      '</body>',
      `${scripts.map((script) => `<script>${script}</script>`).join('')}</body>`,
    );
  }
  return html;
}

export interface RenderedPage {
  html: string;
  status: number;
  location?: string;
  cookies: string[];
}

/**
 * Compose the root layout around a page tree (the Next layout behavior).
 * The layout and page functions are awaited before rendering because
 * renderToStaticMarkup cannot resolve async server components; after the
 * await every node below the layout is a plain (client-compatible) tree.
 */
export async function renderPageDocument(
  head: HeadTags,
  treeFactory: () => ReactNode | Promise<ReactNode>,
  scripts: string[] = [],
): Promise<string> {
  const children = await treeFactory();
  // Await the async layout directly; what it returns is a plain element tree.
  const layoutMarkup = renderToStaticMarkup(await RootLayout({ children }));
  return htmlDocument(head, layoutMarkup, scripts);
}

/** Render the not-found document (default title, like the Next app). */
export async function renderNotFoundDocument(): Promise<string> {
  const layoutMarkup = renderToStaticMarkup(
    await RootLayout({ children: createElement(NotFoundPage) }),
  );
  return htmlDocument(resolveHead(undefined), layoutMarkup, [], true);
}

/** Minimal 500 page mirroring the app's global-error markup. */
export function renderErrorDocument(): string {
  return `<!DOCTYPE html><html lang="en"><body style="font-family:system-ui, sans-serif;padding:3rem;max-width:42rem;margin:auto"><h1>Dashboard unavailable</h1><p>Simple Alerts could not render this page. Check the dashboard process logs and configuration.</p><button type="button">Try again</button></body></html>`;
}

export const LOGIN_REVEAL_SCRIPT = REVEAL_SCRIPT;
