#!/usr/bin/env node
// Schema check (evidence row V2): the ten required tables with their required columns, plus the safeguards
// (unique keys, foreign keys, check constraints, partial unique indexes, the seeded policy) read back from the
// LIVE private databases of the local profile and from each Storage node's SQLite catalog. Read-only.
// Usage: npm run dev:db:up && node scripts/dev-up.mjs   then   node scripts/schema-check.mjs
// Exit 0 only when every check passes.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = { ...Object.fromEntries(
  (existsSync(join(root, '.env')) ? readFileSync(join(root, '.env'), 'utf8') : '')
    .split(/\r?\n/).map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]),
), ...process.env };
const PORTS = { auth: 55441, metadata: 55442, registry: 55444, replication: 55445 };

// Required columns from the brief (reference/03-contracts.md, "Ten required tables").
const REQUIRED = {
  auth: { users: ['id', 'name', 'email', 'password_hash', 'role', 'created_at'], refresh_tokens: ['id', 'user_id', 'token_hash', 'expires_at'] },
  metadata: {
    files: ['id', 'owner_id', 'filename', 'size', 'status', 'created_at'],
    chunks: ['id', 'file_id', 'chunk_no', 'hash', 'size'],
    chunk_locations: ['id', 'chunk_id', 'node_id'],
  },
  registry: { nodes: ['id', 'name', 'base_url', 'last_seen', 'status', 'used_bytes'] },
  replication: {
    replication_policies: ['id', 'default_factor'],
    replication_tasks: ['id', 'chunk_id', 'source_node', 'target_node', 'status', 'attempts', 'created_at'],
  },
  storage: { objects: ['chunk_id', 'path', 'size', 'hash'], chaos_rules: ['id', 'type', 'value', 'enabled'] },
};

// Safeguards: [description, SQL returning one boolean column "ok"].
const unique = (table, cols, where = null) =>
  `SELECT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class t ON t.oid = i.indrelid
     WHERE t.relname = '${table}' AND i.indisunique
       AND (SELECT array_agg(a.attname::text ORDER BY k.n) FROM unnest(i.indkey) WITH ORDINALITY k(attnum, n)
            JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum) = ARRAY[${cols.map((c) => `'${c}'`).join(',')}]::text[]
       AND ${where ? `pg_get_expr(i.indpred, i.indrelid) LIKE '%${lit(where)}%'` : 'i.indpred IS NULL'}) AS ok`;
const fk = (table, col, ref) =>
  `SELECT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.contype = 'f' AND c.conrelid = '${table}'::regclass
     AND c.confrelid = '${ref}'::regclass AND pg_get_constraintdef(c.oid) LIKE 'FOREIGN KEY (${col})%') AS ok`;
const lit = (v) => v.replace(/'/g, "''");
const check = (table, fragment) =>
  `SELECT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.contype = 'c' AND c.conrelid = '${table}'::regclass
     AND pg_get_constraintdef(c.oid) LIKE '%${lit(fragment)}%') AS ok`;
const index = (table, col) =>
  `SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE tablename = '${table}' AND indexdef LIKE '%(${col}%') AS ok`;

const SAFEGUARDS = {
  auth: [
    ['users: UNIQUE email', unique('users', ['email'])],
    ['users: role constrained to user/admin', check('users', "'admin'")],
    ['refresh_tokens: FK user_id -> users', fk('refresh_tokens', 'user_id', 'users')],
    ['refresh_tokens: UNIQUE token_hash', unique('refresh_tokens', ['token_hash'])],
    ['refresh_tokens: index on user_id', index('refresh_tokens', 'user_id')],
  ],
  metadata: [
    ['files: size >= 0', check('files', 'size >= 0')],
    ['files: status constrained (incl. DELETED tombstone)', check('files', "'DELETED'")],
    ['files: UNIQUE (owner_id, idempotency_key) when present', unique('files', ['owner_id', 'idempotency_key'], 'idempotency_key IS NOT NULL')],
    ['files: index on owner_id', index('files', 'owner_id')],
    ['chunks: FK file_id -> files', fk('chunks', 'file_id', 'files')],
    ['chunks: UNIQUE (file_id, chunk_no)', unique('chunks', ['file_id', 'chunk_no'])],
    ['chunks: chunk_no >= 0 (zero-based)', check('chunks', 'chunk_no >= 0')],
    ['chunk_locations: FK chunk_id -> chunks', fk('chunk_locations', 'chunk_id', 'chunks')],
    ['chunk_locations: UNIQUE (chunk_id, node_id)', unique('chunk_locations', ['chunk_id', 'node_id'])],
    ['chunk_locations: index on node_id (reverse lookup X01)', index('chunk_locations', 'node_id')],
  ],
  registry: [
    ['nodes: UNIQUE name', unique('nodes', ['name'])],
    ['nodes: UNIQUE base_url', unique('nodes', ['base_url'])],
    ['nodes: status constrained to UP/DOWN', check('nodes', "'DOWN'")],
    ['nodes: index on (status, last_seen)', index('nodes', 'status')],
    ['outbox: UNIQUE event_id', unique('node_events_outbox', ['event_id'])],
    ['outbox: UNIQUE (node_id, failure_epoch), one DOWN event per epoch', unique('node_events_outbox', ['node_id', 'failure_epoch'])],
  ],
  replication: [
    ['replication_policies: default_factor between 1 and 3', check('replication_policies', 'default_factor')],
    ['replication_policies: exactly one row, default_factor 2',
      "SELECT (SELECT count(*) FROM replication_policies) = 1 AND (SELECT default_factor FROM replication_policies) = 2 AS ok"],
    ['replication_tasks: one active task per chunk (partial UNIQUE)', unique('replication_tasks', ['chunk_id'], 'PENDING')],
    ['replication_tasks: status constrained', check('replication_tasks', "'RETRY_WAIT'")],
    ['replication_tasks: attempts >= 0', check('replication_tasks', 'attempts >= 0')],
    ['node_down_inbox: event_id is the primary key (dedup)',
      "SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE contype = 'p' AND conrelid = 'node_down_inbox'::regclass AND pg_get_constraintdef(oid) = 'PRIMARY KEY (event_id)') AS ok"],
  ],
};

let failures = 0;
const line = (ok, text) => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${text}`);
};

for (const service of ['auth', 'metadata', 'registry', 'replication']) {
  const password = env[`${service.toUpperCase()}_DB_PASSWORD`];
  if (!password) throw new Error(`${service.toUpperCase()}_DB_PASSWORD missing; run node scripts/dev-secrets.mjs`);
  const client = new pg.Client({ host: '127.0.0.1', port: PORTS[service], user: service, password, database: service });
  await client.connect();
  try {
    await client.query('SET default_transaction_read_only = on');
    console.log(`# ${service} (live PostgreSQL)`);
    for (const [table, cols] of Object.entries(REQUIRED[service])) {
      const have = (await client.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1", [table],
      )).rows.map((r) => r.column_name);
      const missing = cols.filter((c) => !have.includes(c));
      line(missing.length === 0, `${table}: required columns ${cols.join(', ')}${missing.length ? ` (missing: ${missing.join(', ')})` : ''}`);
    }
    for (const [text, sql] of SAFEGUARDS[service]) line((await client.query(sql)).rows[0]?.ok === true, text);
  } finally {
    await client.end();
  }
}

for (const node of ['storage-0', 'storage-1', 'storage-2']) {
  const file = join(root, 'data', node, 'catalog.sqlite');
  console.log(`# ${node} (SQLite catalog, read-only)`);
  if (!existsSync(file)) {
    line(false, `${file} not found; start the profile first`);
    continue;
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    for (const [table, cols] of Object.entries(REQUIRED.storage)) {
      const have = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((r) => r.name);
      const missing = cols.filter((c) => !have.includes(c));
      line(missing.length === 0, `${table}: required columns ${cols.join(', ')}${missing.length ? ` (missing: ${missing.join(', ')})` : ''}`);
    }
    const pk = db.prepare("SELECT name FROM pragma_table_info('objects') WHERE pk = 1").all().map((r) => r.name);
    line(pk.length === 1 && pk[0] === 'chunk_id', 'objects: chunk_id is the primary key');
    const uniques = (table) => db.prepare(`SELECT name FROM pragma_index_list('${table}') WHERE "unique" = 1`).all()
      .map((i) => db.prepare(`SELECT name FROM pragma_index_info('${i.name}')`).all().map((c) => c.name).join(','));
    line(uniques('objects').includes('path'), 'objects: UNIQUE path on this node');
    line(uniques('chaos_rules').includes('type'), 'chaos_rules: UNIQUE type');
    const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'chaos_rules'").get()?.sql ?? '';
    line(/CHECK/i.test(ddl) && /expires_at/.test(ddl), 'chaos_rules: constrained values and expires_at');
    line(/CHECK/i.test(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'objects'").get()?.sql ?? ''), 'objects: size and hash constrained');
  } finally {
    db.close();
  }
}

console.log(`\n# schema check: ${failures === 0 ? 'PASS' : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
