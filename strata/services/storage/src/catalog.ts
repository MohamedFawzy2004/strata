// Local object catalog (SQLite) and on-disk layout for one storage node.
// Writes go to tmp/, are fsynced, verified and atomically renamed into objects/ before the catalog row commits.
// Startup reconciliation repairs the gap between a rename and a catalog commit (they are not atomic together).
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CHUNK_ID = /^[1-9][0-9]{0,15}$/;
export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

export interface ObjectRow {
  chunk_id: string;
  path: string;
  size: number;
  hash: string;
}

export type PutResult = { status: 'created' | 'exists'; row: ObjectRow } | { status: 'conflict'; existingHash: string };

export class Catalog {
  readonly db: DatabaseSync;
  readonly dir: string;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(dataDir: string, migrationSql: string) {
    this.dir = dataDir;
    for (const d of ['objects', 'tmp']) mkdirSync(join(dataDir, d), { recursive: true });
    this.db = new DatabaseSync(join(dataDir, 'catalog.sqlite'));
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    const version = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (version < 1) {
      this.db.exec('BEGIN');
      this.db.exec(migrationSql);
      this.db.exec('PRAGMA user_version = 1');
      this.db.exec('COMMIT');
    }
  }

  relPath(chunkId: string): string {
    return `objects/${chunkId.padStart(2, '0').slice(-2)}/${chunkId}.chunk`;
  }

  get(chunkId: string): ObjectRow | undefined {
    return this.db.prepare('SELECT chunk_id, path, size, hash FROM objects WHERE chunk_id = ?').get(chunkId) as ObjectRow | undefined;
  }

  stats(): { objects: number; bytes: number } {
    const r = this.db.prepare('SELECT count(*) AS n, coalesce(sum(size), 0) AS b FROM objects').get() as { n: number; b: number };
    return { objects: Number(r.n), bytes: Number(r.b) };
  }

  /** Serializes operations on one chunk id within this process. */
  private async locked<T>(chunkId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(chunkId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(chunkId, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(chunkId) === next) this.locks.delete(chunkId);
    }
  }

  /** Idempotent put: same id + same digest returns the existing receipt; a different digest is a conflict. */
  put(chunkId: string, bytes: Buffer, expectedHash: string): Promise<PutResult> {
    return this.locked(chunkId, async () => {
      const existing = this.get(chunkId);
      if (existing) return existing.hash === expectedHash ? { status: 'exists', row: existing } : { status: 'conflict', existingHash: existing.hash };
      const rel = this.relPath(chunkId);
      const final = join(this.dir, rel);
      const tmp = join(this.dir, 'tmp', `${chunkId}.${randomUUID()}.part`);
      mkdirSync(join(final, '..'), { recursive: true });
      const fd = openSync(tmp, 'wx');
      try {
        writeSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, final);
      const row = { chunk_id: chunkId, path: rel, size: bytes.length, hash: expectedHash };
      this.db
        .prepare('INSERT INTO objects (chunk_id, path, size, hash, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(chunkId, rel, bytes.length, expectedHash, new Date().toISOString());
      return { status: 'created', row };
    });
  }

  async read(row: ObjectRow): Promise<Buffer> {
    return readFile(join(this.dir, row.path));
  }

  delete(chunkId: string): Promise<boolean> {
    return this.locked(chunkId, async () => {
      const row = this.get(chunkId);
      if (!row) return false;
      this.db.prepare('DELETE FROM objects WHERE chunk_id = ?').run(chunkId);
      await rm(join(this.dir, row.path), { force: true });
      return true;
    });
  }

  /**
   * Startup recovery: drop temp files, forget rows whose file vanished, and adopt complete files
   * that were renamed but whose catalog insert never committed (hash recomputed from the bytes).
   */
  reconcile(): { removedTmp: number; droppedRows: number; adopted: number } {
    let removedTmp = 0;
    let droppedRows = 0;
    let adopted = 0;
    for (const f of readdirSync(join(this.dir, 'tmp'))) {
      rmSync(join(this.dir, 'tmp', f), { force: true });
      removedTmp++;
    }
    for (const row of this.db.prepare('SELECT chunk_id, path, size, hash FROM objects').all() as unknown as ObjectRow[]) {
      if (!existsSync(join(this.dir, row.path))) {
        this.db.prepare('DELETE FROM objects WHERE chunk_id = ?').run(row.chunk_id);
        droppedRows++;
      }
    }
    for (const bucket of readdirSync(join(this.dir, 'objects'))) {
      for (const f of readdirSync(join(this.dir, 'objects', bucket))) {
        const m = /^([1-9][0-9]{0,15})\.chunk$/.exec(f);
        if (!m || this.get(m[1]!)) continue;
        const bytes = readFileSync(join(this.dir, 'objects', bucket, f));
        this.db
          .prepare('INSERT INTO objects (chunk_id, path, size, hash, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(m[1]!, this.relPath(m[1]!), bytes.length, sha256(bytes), new Date().toISOString());
        adopted++;
      }
    }
    return { removedTmp, droppedRows, adopted };
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }
}

export interface ChaosRule {
  type: 'latency' | 'error_rate';
  value: number;
  enabled: boolean;
  expires_at: string | null;
}

/** Bounded chaos rules persisted in the local catalog; expired rules are ignored and never restored. */
export class Chaos {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  set(type: ChaosRule['type'], value: number, ttlSeconds: number): ChaosRule {
    const expires = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    this.db
      .prepare(
        `INSERT INTO chaos_rules (type, value, enabled, expires_at) VALUES (?, ?, 1, ?)
         ON CONFLICT (type) DO UPDATE SET value = excluded.value, enabled = 1, expires_at = excluded.expires_at`,
      )
      .run(type, value, expires);
    return { type, value, enabled: true, expires_at: expires };
  }
  active(now = Date.now()): ChaosRule[] {
    const rows = this.db.prepare('SELECT type, value, enabled, expires_at FROM chaos_rules WHERE enabled = 1').all() as unknown as Array<
      Omit<ChaosRule, 'enabled'> & { enabled: number }
    >;
    return rows
      .filter((r) => r.expires_at && Date.parse(r.expires_at) > now)
      .map((r) => ({ type: r.type, value: Number(r.value), enabled: true, expires_at: r.expires_at }));
  }
  reset(): ChaosRule[] {
    const before = this.active();
    this.db.prepare('UPDATE chaos_rules SET enabled = 0').run();
    return before.map((r) => ({ ...r, enabled: false }));
  }
}
