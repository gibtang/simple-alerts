// Builds the Hono dashboard Worker (OpenNext cutover):
//   1. esbuild bundles worker/hono.ts into .hono-dist/worker.mjs with the
//      next/* shims, the request-scoped cookie context, and stubs for the
//      Node-only edges (dotenv/config, node:sqlite via db-local) aliased in.
//      The Next route modules under src/app are bundled as-is.
//   2. Static assets (public/llms.txt, the global stylesheet) are staged
//      into .hono-dist/assets for the ASSETS binding.
// Output is consumed by the root wrangler.jsonc (`wrangler deploy`).
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, '.hono-dist');
const assetsDir = path.join(distDir, 'assets');

const workerAliases = {
  'next/link': path.join(rootDir, 'worker', 'next-shims', 'link.tsx'),
  'next/headers': path.join(rootDir, 'worker', 'next-shims', 'headers.ts'),
  'next/navigation': path.join(rootDir, 'worker', 'next-shims', 'navigation.ts'),
  'next/server': path.join(rootDir, 'worker', 'next-shims', 'server.ts'),
  'dotenv/config': path.join(rootDir, 'worker', 'dotenv-stub.ts'),
  // The `node` export condition serves yaml as CommonJS whose internal
  // require("process")/require("buffer") calls do not survive bundling for
  // workerd; the browser build is pure ESM (binary tags are never used in
  // the alerts.yaml frontmatter).
  yaml: path.join(rootDir, 'node_modules', 'yaml', 'browser', 'index.js'),
};

rmSync(path.join(distDir, 'worker.mjs'), { force: true });
mkdirSync(assetsDir, { recursive: true });

const result = await build({
  entryPoints: [path.join(rootDir, 'worker', 'hono.ts')],
  outfile: path.join(distDir, 'worker.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'es2022',
  jsx: 'automatic',
  jsxImportSource: 'react',
  alias: workerAliases,
  loader: { '.css': 'empty' },
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
  legalComments: 'none',
  plugins: [
    {
      // Relative alias: src/server/db.ts lazily imports './db-local'
      // (node:sqlite, absent from workerd); redirect it to the stub.
      name: 'db-local-stub',
      setup(builder) {
        builder.onResolve({ filter: /(^|\/)db-local$/ }, () => ({
          path: path.join(rootDir, 'worker', 'db-local-stub.ts'),
        }));
      },
    },
    {
      // The app's tsconfig paths alias ("@/server/…" → "src/…").
      name: 'tsconfig-paths',
      setup(builder) {
        builder.onResolve({ filter: /^@\// }, (args) => {
          const base = path.join(rootDir, 'src', args.path.slice(2));
          for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
            if (existsSync(candidate)) return { path: candidate };
          }
          return { path: base };
        });
      },
    },
  ],
});
if (result.errors.length > 0) {
  console.error('worker bundle failed');
  process.exit(1);
}

// Stage the static asset tree: public/ files keep their production URLs and
// the stylesheet serves at /globals.css (the layout imports the same file).
const publicDir = path.join(rootDir, 'public');
cpSync(publicDir, assetsDir, { recursive: true });
cpSync(path.join(rootDir, 'src', 'app', 'globals.css'), path.join(assetsDir, 'globals.css'));
