import type { Db, DbRunResult, DbStatement } from './db';

/**
 * Cloudflare D1 adapter implementing the Db seam. D1 is async-only and has
 * no interactive transactions: transaction() runs statements sequentially
 * (D1 serializes writes per database, and a single pinger drives the worker).
 * Schema is applied out of band via wrangler; see infra/cf/d1-schema.sql.
 */

interface D1Meta {
  changes?: number;
  last_row_id?: number;
  duration?: number;
}

interface D1Response<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: D1Meta;
}

interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  run(): Promise<D1Response<never>>;
  all<T = Record<string, unknown>>(): Promise<D1Response<T>>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  raw(): Promise<unknown[]>;
}

export interface D1Binding {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Response<T>[]>;
  exec(query: string): Promise<unknown>;
}

/** D1 binds null/undefined alike; pass nulls explicitly. */
function bindValue(value: unknown): unknown {
  return value === undefined ? null : value;
}

function runResult(response: D1Response<never>): DbRunResult {
  return {
    changes: response.meta.changes ?? 0,
    lastInsertRowid: response.meta.last_row_id ?? 0,
  };
}

function prepareStatement(binding: D1Binding, sql: string): DbStatement {
  return {
    async run(...params: unknown[]) {
      const response = await binding.prepare(sql).bind(...params.map(bindValue)).run();
      return runResult(response);
    },
    async get(...params: unknown[]) {
      const response = await binding.prepare(sql).bind(...params.map(bindValue)).all();
      return response.results.length > 0 ? response.results[0] : undefined;
    },
    async all(...params: unknown[]) {
      const response = await binding.prepare(sql).bind(...params.map(bindValue)).all();
      return response.results;
    },
  };
}

/** Wrap a D1 binding in the shared async Db seam. */
export function createD1Adapter(binding: D1Binding): Db {
  return {
    prepare(sql: string) {
      return prepareStatement(binding, sql);
    },
    async exec(sql: string) {
      await binding.exec(sql);
    },
    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      return fn();
    },
  };
}
