/**
 * Worker-bundle stand-in for src/server/db-local.ts (node:sqlite is not
 * available in workerd, and the D1 adapter covers the Workers path). Aliased
 * over './db-local' by scripts/build-hono.mjs so the dynamic import inside
 * src/server/db.ts never drags node:sqlite into the Workers bundle.
 */

import type { Db } from '../src/server/db';

export function openLocalDb(_path: string): Db {
  throw new Error('node:sqlite is not available on Cloudflare Workers; use the D1 binding');
}

export const openDb = openLocalDb;
