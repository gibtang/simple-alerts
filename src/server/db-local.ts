import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SCHEMA_SQL, wrapSync, type Db } from './db';

/**
 * Local-only SQLite path (node:sqlite). Split from db.ts so Workers bundles
 * never statically load node:sqlite, which workerd does not provide.
 */

/** Back-compat: open (creating schema) a SQLite database at an explicit path. */
export function openDb(databasePath: string): DatabaseSync {
  mkdirSync(dirname(resolve(databasePath)), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA_SQL);
  return db;
}

export function openLocalDb(databasePath: string): Db {
  return wrapSync(openDb(databasePath));
}
