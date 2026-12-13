// Login throttle backed by the Auth service's own PostgreSQL.
//
// Why not an in-memory map: a bounded map must evict something when full. Evicting a key that has
// recent failures resets its count (an attacker sprays other emails to reset a victim's counter);
// refusing new keys instead turns a full map into a global login outage. A table has neither
// problem: nothing is evicted, memory stays bounded, and every Auth pod shares one counter.
//
// An attempt is reserved *before* the slow password check with one atomic upsert. The row lock
// serialises concurrent guesses for the same key, so exactly `limit` attempts are granted per
// window no matter how many arrive at once. A successful login deletes the row.
import type pg from 'pg';
import { sha256hex } from './crypto.ts';

export class LoginThrottle {
  private readonly pool: pg.Pool;
  readonly windowSeconds: number;
  readonly limit: number;

  constructor(pool: pg.Pool, windowSeconds: number, limit: number) {
    this.pool = pool;
    this.windowSeconds = windowSeconds;
    this.limit = limit;
  }

  /** True when this attempt may proceed to the password check; false when the key is throttled. */
  async reserve(key: string): Promise<boolean> {
    // failures is capped at limit + 1, so "granted" is simply failures <= limit after the update.
    const res = await this.pool.query<{ failures: number }>(
      `INSERT INTO login_attempts AS a (key_hash, failures, window_start) VALUES ($1, 1, now())
       ON CONFLICT (key_hash) DO UPDATE SET
         failures = CASE WHEN a.window_start <= now() - make_interval(secs => $2) THEN 1
                         ELSE LEAST(a.failures + 1, $3 + 1) END,
         window_start = CASE WHEN a.window_start <= now() - make_interval(secs => $2) THEN now()
                             ELSE a.window_start END
       RETURNING failures`,
      [sha256hex(key), this.windowSeconds, this.limit],
    );
    return res.rows[0]!.failures <= this.limit;
  }

  /** Successful login: forget the failures for this key. */
  async succeed(key: string): Promise<void> {
    await this.pool.query('DELETE FROM login_attempts WHERE key_hash = $1', [sha256hex(key)]);
  }

  /** Retention: drop rows whose window has ended. */
  async purge(): Promise<number> {
    const res = await this.pool.query(
      'DELETE FROM login_attempts WHERE window_start <= now() - make_interval(secs => $1)',
      [this.windowSeconds],
    );
    return res.rowCount ?? 0;
  }
}
