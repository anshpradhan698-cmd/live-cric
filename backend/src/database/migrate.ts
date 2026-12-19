import fs from 'node:fs';
import path from 'node:path';
import type { Dialect } from './client';

type Executor = (sql: string, params?: ReadonlyArray<string | number | null>) => Promise<void>;

function migrationDirs(dialect: Dialect): string[] {
  const candidates = [
    path.resolve(__dirname, '../../../backend/migrations', dialect),
    path.resolve(process.cwd(), 'backend/migrations', dialect),
    path.resolve(__dirname, '../../migrations', dialect),
  ];
  return candidates;
}

function loadMigrationFiles(dialect: Dialect): Array<{ version: string; sql: string }> {
  for (const dir of migrationDirs(dialect)) {
    if (!fs.existsSync(dir)) continue;
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    if (files.length === 0) continue;
    return files.map((file) => ({
      version: file.replace(/\.sql$/, ''),
      sql: fs.readFileSync(path.join(dir, file), 'utf8'),
    }));
  }
  throw new Error(`No migration files found for dialect ${dialect}`);
}

/**
 * Applies pending migrations once per process start. The runner talks to the
 * driver primitives directly so it can run before the client module is ready.
 */
export async function runMigrations(dialect: Dialect): Promise<void> {
  const { db } = require('./client');
  const files = loadMigrationFiles(dialect);

  await db.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at BIGINT NOT NULL
    )`,
  );

  const applied = await db.query<{ version: string }>('SELECT version FROM schema_migrations');
  const done = new Set(applied.rows.map((r) => r.version));

  for (const file of files) {
    if (done.has(file.version)) continue;
    // Split on statement boundaries, then execute in order.
    const statements = file.sql
      .split(/;\s*(?:\r?\n|$)/)
      .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
      .filter((s) => s.length > 0);
    for (const statement of statements) {
      await db.query(statement);
    }
    await db.query('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', [
      file.version,
      Date.now(),
    ]);
  }
}
