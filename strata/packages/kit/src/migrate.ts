// Versioned SQL migrations. The kit holds only the runner; each service owns its SQL files.
// PostgreSQL services pass a client whose session holds an advisory lock, so two replicas
// starting together apply each migration exactly once.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface SqlExecutor {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export function listMigrations(dir: string): Array<{ version: string; sql: string }> {
  return readdirSync(dir)
    .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((f) => ({ version: f.replace(/\.sql$/, ''), sql: readFileSync(join(dir, f), 'utf8') }));
}

export async function migratePostgres(db: SqlExecutor, dir: string, lockKey: number): Promise<string[]> {
  const applied: string[] = [];
  // Waiting for another replica's migration lock, or running a long DDL, may legitimately exceed the pool's
  // statement_timeout (pgPoolOptions). Lift it for this session; RESET restores the connection default.
  await db.query('SET statement_timeout = 0');
  try {
    await db.query('SELECT pg_advisory_lock($1)', [lockKey]);
  } catch (err) {
    await db.query('RESET statement_timeout').catch(() => undefined);
    throw err;
  }
  try {
    await db.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set((await db.query('SELECT version FROM schema_migrations')).rows.map((r) => String(r.version)));
    for (const m of listMigrations(dir)) {
      if (done.has(m.version)) continue;
      await db.query('BEGIN');
      try {
        await db.query(m.sql);
        await db.query('INSERT INTO schema_migrations(version) VALUES ($1)', [m.version]);
        await db.query('COMMIT');
        applied.push(m.version);
      } catch (err) {
        await db.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    await db.query('SELECT pg_advisory_unlock($1)', [lockKey]);
    await db.query('RESET statement_timeout');
  }
  return applied;
}
