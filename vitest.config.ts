import path from 'node:path';
import { defineConfig } from 'vitest/config';

// Parity suite: renders the Next route modules and drives the Hono worker
// app in one process, so both sides must use the same shims the worker
// bundles (Link/navigation/headers/NextResponse).
const rootDir = __dirname;

export default defineConfig({
  resolve: {
    alias: [
      { find: /^next\/link$/, replacement: path.join(rootDir, 'worker', 'next-shims', 'link.tsx') },
      { find: /^next\/headers$/, replacement: path.join(rootDir, 'worker', 'next-shims', 'headers.ts') },
      { find: /^next\/navigation$/, replacement: path.join(rootDir, 'worker', 'next-shims', 'navigation.ts') },
      { find: /^next\/server$/, replacement: path.join(rootDir, 'worker', 'next-shims', 'server.ts') },
      { find: /^dotenv\/config$/, replacement: path.join(rootDir, 'worker', 'dotenv-stub.ts') },
      // The app's tsconfig paths alias ("@/server/…" → "src/…").
      { find: /^@\//, replacement: `${path.join(rootDir, 'src')}/` },
    ],
  },
  test: {
    include: ['tests/**/*.test.{ts,tsx}'],
    environment: 'node',
  },
});
