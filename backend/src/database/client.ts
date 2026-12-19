/**
 * Database access layer.
 *
 * Two interchangeable drivers behind one `query(sql, params)` contract:
 *  - PostgreSQL (`pg`) when DATABASE_URL is configured -- production driver.
 *  - Embedded SQLite-compatible file database (`sql.js`, pure WASM) otherwise,
 *    so the platform runs and can be tested without an external database.
 *
 * Queries are written with `?` placeholders and translated for PostgreSQL.
 * Timestamps are stored as BIGINT epoch milliseconds; booleans as 0/1 integers;
 * JSON payloads as TEXT. This keeps both drivers byte-compatible.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import { env } from '../config/env';
import { runMigrations } from './migrate';

export type SqlParams = ReadonlyArray<string | number | null | Uint8Array>;
export interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number;
}

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: SqlParams): Promise<QueryResult<T>>;
}

export type Dialect = 'postgres' | 'sqlite';

let pool: Pool | null = null;
let sqliteDb: any = null;
let sqliteFile = '';
let saveTimer: NodeJS.Timeout | null = null;
let dialect: Dialect = 'sqlite';

/** Translate `?` placeholders into PostgreSQL `$1..$n`. */
function toPgPlaceholders(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

function scheduleSqliteSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushSqlite();
  }, 150);
  if (typeof saveTimer.unref === 'function') saveTimer.unref();
}

export function flushSqlite(): void {
  if (!sqliteDb || !sqliteFile) return;
  const data: Uint8Array = sqliteDb.export();
  const tmp = `${sqliteFile}.tmp`;
  fs.writeFileSync(tmp, Buffer.from(data));
  fs.renameSync(tmp, sqliteFile);
}

function normalizeValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (value instanceof Date) return value.getTime();
  return value;
}

export async function initDatabase(): Promise<Dialect> {
  if (env.databaseUrl) {
    const pg = await import('pg');
    // int8/bigint -> number (epoch ms values stay far below 2^53)
    pg.types.setTypeParser(20, (v: string) => Number(v));
    pg.types.setTypeParser(1700, (v: string) => Number(v));
    pool = new pg.Pool({
      connectionString: env.databaseUrl,
      max: Number(process.env.DB_POOL_MAX || 10),
      ssl: /sslmode=require|neon|supabase|render|amazonaws/.test(env.databaseUrl) ? { rejectUnauthorized: false } : undefined,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    dialect = 'postgres';
    await runMigrations(dialect);
    return dialect;
  }

  const initSqlJs = require('sql.js');
  const wasmDir = path.dirname(require.resolve('sql.js/dist/sql-wasm.js'));
  const SQL = await initSqlJs({ locateFile: (file: string) => path.join(wasmDir, file) });
  sqliteFile = path.join(env.dataDir, 'platform.sqlite');
  if (fs.existsSync(sqliteFile)) {
    sqliteDb = new SQL.Database(fs.readFileSync(sqliteFile));
  } else {
    sqliteDb = new SQL.Database();
  }
  sqliteDb.run('PRAGMA foreign_keys = ON;');
  dialect = 'sqlite';
  await runMigrations(dialect);
  flushSqlite();
  return dialect;
}

export function getDialect(): Dialect {
  return dialect;
}

export const db: Queryable = {
  async query<T = Record<string, unknown>>(sql: string, params: SqlParams = []): Promise<QueryResult<T>> {
    const clean = params.map((p) => normalizeValue(p) as any);
    if (dialect === 'postgres') {
      if (!pool) throw new Error('Database not initialised');
      const result = await pool.query(toPgPlaceholders(sql), clean as unknown[]);
      return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
    }
    if (!sqliteDb) throw new Error('Database not initialised');
    const trimmed = sql.trimStart().toUpperCase();
    const isRead = trimmed.startsWith('SELECT') || trimmed.startsWith('WITH') || trimmed.startsWith('PRAGMA');
    if (isRead) {
      const stmt = sqliteDb.prepare(sql);
      try {
        stmt.bind(clean);
        const rows: any[] = [];
        while (stmt.step()) rows.push(stmt.getAsObject());
        return { rows: rows as T[], rowCount: rows.length };
      } finally {
        stmt.free();
      }
    }
    sqliteDb.run(sql, clean);
    const changes = sqliteDb.getRowsModified();
    scheduleSqliteSave();
    return { rows: [], rowCount: changes };
  },
};

/** Run a callback inside a transaction (serialized: single writer at a time). */
let txChain: Promise<unknown> = Promise.resolve();

export async function withTransaction<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
  if (dialect === 'postgres') {
    if (!pool) throw new Error('Database not initialised');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const q: Queryable = {
        async query<R = Record<string, unknown>>(sql: string, params: SqlParams = []): Promise<QueryResult<R>> {
          const result = await client.query(toPgPlaceholders(sql), params.map(normalizeValue) as unknown[]);
          return { rows: result.rows as R[], rowCount: result.rowCount ?? result.rows.length };
        },
      };
      const result = await fn(q);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  const run = txChain.then(async () => {
    sqliteDb.run('BEGIN');
    try {
      const result = await fn(db);
      sqliteDb.run('COMMIT');
      scheduleSqliteSave();
      return result;
    } catch (error) {
      sqliteDb.run('ROLLBACK');
      throw error;
    }
  });
  txChain = run.catch(() => undefined);
  return run as Promise<T>;
}

export async function closeDatabase(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (dialect === 'postgres' && pool) {
    await pool.end();
    pool = null;
  }
  if (sqliteDb) {
    flushSqlite();
    sqliteDb.close();
    sqliteDb = null;
  }
}

/* Small helpers ------------------------------------------------------------- */

export function now(): number {
  return Date.now();
}

export function newId(): string {
  return crypto.randomUUID();
}

export function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  if (typeof value === 'bigint') return Number(value);
  return fallback;
}

export function asBoolInt(value: unknown): boolean {
  return asNumber(value, 0) === 1 || value === true;
}

export function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
