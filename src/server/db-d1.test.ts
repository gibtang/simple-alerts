import assert from 'node:assert/strict';
import { test } from 'node:test';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createD1Adapter, type D1Binding } from './db-d1';
import { openDb } from './db-local';
import { SCHEMA_SQL } from './db';

/**
 * Adapter contract tests for the D1 seam, exercised against a minimal
 * in-memory D1 binding backed by node:sqlite. Deterministic; no network or
 * real D1 required.
 */

/** Minimal D1 binding implementation over a local sqlite file. */
function fakeD1(db: DatabaseSync): D1Binding {
  const binding = {
    prepare(query: string) {
      const bindValues: unknown[] = [];
      return {
        bind(...values: unknown[]) {
          bindValues.push(...values);
          return this;
        },
        async run() {
          const cursor = db.prepare(query);
          const info = cursor.run(...(bindValues as never[]));
          return {
            meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
          };
        },
        async all<T = Record<string, unknown>>() {
          const cursor = db.prepare(query);
          return { results: cursor.all(...(bindValues as never[])) as T[] };
        },
      };
    },
    async batch<T>(statements: { run(): Promise<unknown> }[]) {
      const out: { results: T[] }[] = [];
      for (const statement of statements) {
        await statement.run();
        out.push({ results: [] as unknown as T[] });
      }
      return out;
    },
    async exec(query: string) {
      db.exec(query);
    },
  };
  return binding as unknown as D1Binding;
}

test('D1 adapter runs statements and maps meta changes/last_row_id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sa-d1-adapter-'));
  try {
    const backing = new DatabaseSync(join(dir, 'd1.db'));
    backing.exec(SCHEMA_SQL);
    const binding = fakeD1(backing);
    const db = createD1Adapter(binding);

    const inserted = await db
      .prepare(
        "INSERT INTO groups (project_id, project_name, name, message, message_key, source, stack_key, count, first_seen, last_seen) VALUES ('demo', 'Demo', 'boom', 'm', 'k', 'server', 's', 1, 1, 1)",
      )
      .run();
    const id = Number(inserted.lastInsertRowid);
    assert.ok(id > 0);

    const updated = await db.prepare('UPDATE groups SET count = 5 WHERE id = ?').run(id);
    assert.equal(Number(updated.changes), 1);

    const row = (await db.prepare('SELECT count FROM groups WHERE id = ?').get(id)) as {
      count: number;
    };
    assert.equal(row.count, 5);

    const rows = (await db.prepare('SELECT id FROM groups').all()) as Array<{ id: number }>;
    assert.deepEqual(rows.map((r) => Number(r.id)), [id]);

    await db.prepare('DELETE FROM groups WHERE id = ?').run(id);
    const after = await db.prepare('SELECT id FROM groups WHERE id = ?').get(id);
    assert.equal(after, undefined);
    backing.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D1 adapter transaction runs statements sequentially without rollback semantics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sa-d1-tx-'));
  try {
    const backing = new DatabaseSync(join(dir, 'd1.db'));
    backing.exec(SCHEMA_SQL);
    const db = createD1Adapter(fakeD1(backing));

    const result = await db.transaction(async () => {
      await db
        .prepare(
          "INSERT INTO heartbeat (id, at) VALUES (1, 100) ON CONFLICT(id) DO UPDATE SET at = 100",
        )
        .run();
      const row = (await db.prepare('SELECT at FROM heartbeat WHERE id = 1').get()) as {
        at: number;
      };
      return row.at;
    });
    assert.equal(result, 100);
    backing.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
