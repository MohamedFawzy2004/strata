// PostgreSQL helpers that operate on a pool owned by the calling service.
// Type-only import: the kit itself has no runtime database dependency.
import type { Pool, PoolClient } from 'pg';
import { migratePostgres } from './migrate.ts';
import type { ReadyCheck } from './service.ts';

export async function withTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Tracks whether this process finished its migrations; readiness depends on it. */
export class PgState {
  migrated = false;
  readonly pool: Pool;
  readonly dir: string;
  readonly lockKey: number;
  constructor(pool: Pool, dir: string, lockKey: number) {
    this.pool = pool;
    this.dir = dir;
    this.lockKey = lockKey;
  }

  /** Retry until the database accepts the migration, so a late DB does not crash-loop the pod. */
  async migrateWithRetry(log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void }, maxWaitMs = 120_000) {
    const start = Date.now();
    for (let attempt = 1; ; attempt++) {
      const client = await this.pool.connect().catch((err: Error) => err);
      if (!(client instanceof Error)) {
        try {
          const applied = await migratePostgres(client, this.dir, this.lockKey);
          this.migrated = true;
          log.info({ applied }, 'migrations complete');
          return;
        } catch (err) {
          log.warn({ attempt, err: (err as Error).message }, 'migration attempt failed');
        } finally {
          client.release();
        }
      } else {
        log.warn({ attempt, err: client.message }, 'database not reachable yet');
      }
      if (Date.now() - start > maxWaitMs) throw new Error('Database unavailable for migrations');
      await new Promise((r) => setTimeout(r, Math.min(5000, 250 * 2 ** attempt)));
    }
  }

  async check(): Promise<ReadyCheck[]> {
    const checks: ReadyCheck[] = [{ name: 'migrations', ok: this.migrated }];
    try {
      await this.pool.query({ text: 'SELECT 1', query_timeout: 1000 } as never);
      checks.push({ name: 'database', ok: true });
    } catch (err) {
      checks.push({ name: 'database', ok: false, detail: (err as Error).message.slice(0, 120) });
    }
    return checks;
  }
}
