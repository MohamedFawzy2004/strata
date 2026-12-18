// Shared PostgreSQL limits from the kit (SECURITY.md finding 4), exercised against a real database.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { migratePostgres, pgPoolOptions } from '@strata/kit';
import { freshDatabase } from '../../../tests/support/env.ts';
import { MIGRATIONS } from '../src/app.ts';

const db = await freshDatabase('replication', 'limits');
const pool = new pg.Pool(pgPoolOptions(db.url, { DB_STATEMENT_TIMEOUT_MS: '300' }, 4));
after(async () => {
  await pool.end();
  await db.drop();
});

test('a statement that runs past DB_STATEMENT_TIMEOUT_MS is cancelled by the server', async () => {
  const started = Date.now();
  await assert.rejects(pool.query('SELECT pg_sleep(3)'), (err: { code?: string }) => err.code === '57014');
  assert.ok(Date.now() - started < 2000, 'cancelled near the limit, not after the full sleep');
});

test('migrations are exempt: waiting on the advisory lock longer than the limit still succeeds', async () => {
  const holder = await pool.connect();
  const migrator = await pool.connect();
  try {
    await holder.query('SELECT pg_advisory_lock(4242)');
    setTimeout(() => void holder.query('SELECT pg_advisory_unlock(4242)'), 800);
    const applied = await migratePostgres(migrator, MIGRATIONS, 4242);
    assert.ok(applied.length > 0, 'migrations applied after the lock was released');
    const { rows } = await migrator.query('SHOW statement_timeout');
    assert.equal(rows[0].statement_timeout, '300ms', 'the session limit is restored afterwards');
  } finally {
    holder.release();
    migrator.release();
  }
});
