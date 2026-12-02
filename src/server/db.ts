import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { loadConfig } from './config';
import { createD1Adapter, type D1Binding } from './db-d1';
import { isWorkersRuntime, getWorkersEnv } from './runtime';

/**
 * Storage seam shared by the Next.js server process and the worker.
 *
 * Local dev/test keeps node:sqlite (DatabaseSync, WAL) behind a thin async
 * wrapper whose results are also readable synchronously, so existing
 * synchronous call sites and tests keep working. On Cloudflare Workers the
 * same interface is implemented by the D1 adapter (see db-d1.ts); D1 is
 * async-only, so all production database access is await-based.
 *
 * Schema is created idempotently on open (local path only; D1 schema is
 * applied by wrangler, recorded in infra/cf/d1-schema.sql).
 */

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  name TEXT NOT NULL,
  message TEXT NOT NULL,
  message_key TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('server','browser')),
  stack_key TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS groups_identity
  ON groups(project_id, source, name, message_key, stack_key);
CREATE INDEX IF NOT EXISTS groups_last_seen ON groups(last_seen DESC, id DESC);
CREATE INDEX IF NOT EXISTS groups_project ON groups(project_id);

CREATE TABLE IF NOT EXISTS occurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  received_at INTEGER NOT NULL,
  stack TEXT,
  url TEXT,
  metadata TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS occurrences_group
  ON occurrences(group_id, received_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS occurrences_received ON occurrences(received_at);

CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL,
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sending','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  retry_started_at INTEGER,
  next_attempt_at INTEGER,
  last_attempt_at INTEGER,
  lease_expires_at INTEGER,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries(status, next_attempt_at, id);
CREATE INDEX IF NOT EXISTS deliveries_group ON deliveries(group_id, id);
CREATE INDEX IF NOT EXISTS deliveries_project ON deliveries(project_id, id);
CREATE INDEX IF NOT EXISTS deliveries_created ON deliveries(created_at);

CREATE TABLE IF NOT EXISTS delivery_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id INTEGER NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  status TEXT NOT NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS delivery_attempts_delivery
  ON delivery_attempts(delivery_id, at);

CREATE TABLE IF NOT EXISTS heartbeat (
  id INTEGER PRIMARY KEY CHECK (id IN (1, 2)),
  at INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO heartbeat (id, at) VALUES (1, 0);
INSERT OR IGNORE INTO heartbeat (id, at) VALUES (2, 0);

CREATE TABLE IF NOT EXISTS sessions (
  token_id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS login_throttle (
  username TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  window_start INTEGER NOT NULL,
  last_failure INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ingest_throttle (
  project_id TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);
`;

export interface DbRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface DbStatement {
  /** Awaitable result that also exposes changes/lastInsertRowid synchronously (local wrapper). */
  run(...params: unknown[]): Promise<DbRunResult>;
  get(...params: unknown[]): Promise<Record<string, unknown> | undefined>;
  all(...params: unknown[]): Promise<Array<Record<string, unknown>>>;
}

export interface Db {
  prepare(sql: string): DbStatement;
  exec(sql: string): Promise<void>;
  /**
   * Run fn inside a transaction; rolls back on throw.
   * Local: BEGIN IMMEDIATE. D1: statements run sequentially (D1 has no
   * interactive transactions); write conflicts are impossible today because
   * a single pinger drives the worker and D1 serializes writes per database.
   */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  close?(): void;
}

/** Attach promise adoption to a synchronous result without breaking property access. */
function thenable<T extends object>(value: T): T {
  Object.defineProperty(value, 'then', {
    value: (
      resolve: (v: unknown) => unknown,
      reject?: (e: unknown) => unknown,
    ) => {
      const copy = (
        Array.isArray(value) ? [...value] : Object.assign({}, value)
      ) as Record<string, unknown>;
      delete copy.then;
      return Promise.resolve(copy).then(resolve, reject);
    },
    writable: true,
    configurable: true,
  });
  return value;
}

/** Async-shaped wrapper around a synchronous node:sqlite connection. */
export function wrapSync(db: DatabaseSync): Db {
  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      return {
        async run(...params: unknown[]) {
          return thenable(stmt.run(...(params as never[])) as DbRunResult);
        },
        async get(...params: unknown[]) {
          const row = stmt.get(...(params as never[])) as Record<string, unknown> | undefined;
          return row === undefined ? undefined : thenable(row);
        },
        async all(...params: unknown[]) {
          return thenable(
            stmt.all(...(params as never[])) as Array<Record<string, unknown>>,
          );
        },
      };
    },
    async exec(sql: string) {
      db.exec(sql);
    },
    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // connection already unwound the transaction
        }
        throw error;
      }
    },
    close() {
      db.close();
    },
  };
}

/** Back-compat: open (creating schema) a SQLite database at an explicit path. */
export { openDb, openLocalDb } from './db-local';

interface CachedDb {
  key: string;
  db: Db;
}

const globalStore = globalThis as unknown as { __saDb?: CachedDb; __saD1Db?: Db };

/** Per-isolate singleton connection to the configured database. */
export async function getDb(): Promise<Db> {
  if (isWorkersRuntime()) {
    if (globalStore.__saD1Db !== undefined) return globalStore.__saD1Db;
    const binding = getWorkersEnv().DB as D1Binding | undefined;
    if (binding === undefined) {
      throw new Error('D1 binding DB is not configured for this environment');
    }
    const db = createD1Adapter(binding);
    globalStore.__saD1Db = db;
    return db;
  }
  // Platform-specific module: db-local loads node:sqlite, which workerd
  // does not provide, so it must stay out of Workers bundles.
  const { openLocalDb } = await import('./db-local');
  const path = resolve((await loadConfig()).server.databasePath);
  const cached = globalStore.__saDb;
  if (cached !== undefined && cached.key === path) return cached.db;
  const db = openLocalDb(path);
  globalStore.__saDb = { key: path, db };
  return db;
}

/** Coerce a possible bigint SQLite integer to number. */
export function num(value: unknown): number {
  return typeof value === 'bigint' ? Number(value) : (value as number);
}
