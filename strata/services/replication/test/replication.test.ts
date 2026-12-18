// Replication tests: real PostgreSQL for the service's own state, and one in-process fake that plays
// Registry (GET /nodes), Metadata (replica views, conditional PUT, X01 reverse lookup) and three
// storage nodes. Background loops are not started; each step is driven explicitly.
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import pg from 'pg';
import { PgState } from '@strata/kit';
import { freshDatabase, metricValue, silentLog } from '../../../tests/support/env.ts';
import { buildApp, loadConfig, MIGRATIONS } from '../src/app.ts';

const META = 'metadata-token-0123456789';
const REG = 'registry-token-0123456789';
const SELF = 'replication-token-0123456789';
const OPERATOR = 'operator-token-0123456789';
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

// ---------------------------------------------------------------- fake world
interface FakeChunk { file_id: number; chunk_no: number; size: number; hash: string; version: number; expected_rf: number; replicas: string[]; file_status: string }
const world = {
  status: new Map<string, 'UP' | 'DOWN'>(),
  objects: new Map<string, Map<number, Buffer>>(),
  chunks: new Map<number, FakeChunk>(),
  staleOnce: new Set<number>(),
  cleanupBusyOnce: new Set<number>(),
  failPuts: new Set<string>(),
  // Read faults on a node that the Registry still reports UP.
  dropGet: new Set<string>(), // connection reset (timeout / unreachable)
  errorGet: new Set<string>(), // 503 from the node (e.g. chaos error-rate)
  foreign404: new Set<string>(), // 404 that is not the storage node's own OBJECT_NOT_FOUND
  wrongIdentity: new Set<string>(), // another node answers on this address (misrouted DNS/ordinal)
  anonymous: new Set<string>(), // answers without proving which node it is (no x-node-id / no details.node_id)
  badReads: new Map<string, number>(), // "node:id" -> number of tampered reads before good ones
  puts: [] as string[],
  commits: 0,
  putGate: null as null | { started: () => void; release: Promise<void> }, // holds storage PUTs (interrupted repair)
};
function resetWorld() {
  for (const id of ['storage-0', 'storage-1', 'storage-2']) {
    world.status.set(id, 'UP');
    world.objects.set(id, new Map());
  }
  world.chunks.clear();
  world.staleOnce.clear();
  world.cleanupBusyOnce.clear();
  world.failPuts.clear();
  world.dropGet.clear();
  world.errorGet.clear();
  world.foreign404.clear();
  world.wrongIdentity.clear();
  world.anonymous.clear();
  world.badReads.clear();
  world.puts.length = 0;
  world.commits = 0;
  world.putGate = null;
}

const send = (res: ServerResponse, status: number, data: unknown) =>
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(
    status < 400 ? { success: true, data, meta: {} } : { success: false, error: data, meta: {} },
  ));
const view = (id: number, c: FakeChunk) => ({
  chunk_id: id, file_id: c.file_id, chunk_no: c.chunk_no, hash: c.hash, size: c.size, version: c.version,
  file_status: c.file_status, expected_rf: c.expected_rf, replicas: c.replicas.map((node_id) => ({ node_id, state: 'VERIFIED' })),
});

const fake = createServer((req: IncomingMessage, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const url = new URL(req.url!, 'http://fake');
    let m: RegExpExecArray | null;
    if (url.pathname === '/nodes') {
      return send(res, 200, { nodes: [...world.status].map(([id, status]) => ({ id, status, base_url: `${base}/s/${id}` })) });
    }
    if (url.pathname === '/internal/chunks') {
      const after = Number(url.searchParams.get('after_id') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 100);
      const node = url.searchParams.get('node_id');
      const file = url.searchParams.get('file_id');
      const through = Number(url.searchParams.get('through_id') ?? Math.max(0, ...world.chunks.keys()));
      const items = [...world.chunks]
        .filter(([id, c]) => id > after && id <= through && c.file_status === 'AVAILABLE')
        .filter(([, c]) => !node || c.replicas.includes(node))
        .filter(([, c]) => !file || c.file_id === Number(file))
        .sort((a, b) => a[0] - b[0]).slice(0, limit)
        .map(([id, c]) => ({ ...view(id, c), replicas: [...c.replicas] }));
      return send(res, 200, { items, through_id: through, next_cursor: items.length === limit ? items.at(-1)!.chunk_id : null });
    }
    if ((m = /^\/chunks\/(\d+)\/replicas$/.exec(url.pathname))) {
      const id = Number(m[1]);
      const c = world.chunks.get(id);
      if (!c) return send(res, 404, { code: 'NOT_FOUND', message: 'no chunk' });
      if (req.method === 'GET') return send(res, 200, view(id, c));
      const b = JSON.parse(body.toString()) as { expected_version: number; replicas: string[]; hash?: string };
      if (c.file_status !== 'AVAILABLE') return send(res, 409, { code: 'FILE_NOT_AVAILABLE', message: 'deleted' });
      if (world.cleanupBusyOnce.delete(id)) return send(res, 409, { code: 'CLEANUP_IN_PROGRESS', message: 'copy being deleted' });
      if (world.staleOnce.delete(id)) {
        c.version++; // a concurrent writer won the race
        return send(res, 409, { code: 'STALE_VERSION', message: 'stale' });
      }
      if (b.expected_version !== c.version) return send(res, 409, { code: 'STALE_VERSION', message: 'stale' });
      c.replicas = [...b.replicas].sort();
      c.version++;
      world.commits++;
      return send(res, 200, view(id, c));
    }
    if ((m = /^\/s\/(storage-\d)\/objects\/(\d+)$/.exec(url.pathname))) {
      const [node, id] = [m[1]!, Number(m[2])];
      const store = world.objects.get(node)!;
      if (world.status.get(node) === 'DOWN') return void res.destroy();
      if (req.method === 'GET') {
        if (world.dropGet.has(node)) return void res.destroy();
        if (world.errorGet.has(node)) return send(res, 503, { code: 'CHAOS_INJECTED', message: 'injected' });
        if (world.foreign404.has(node)) return send(res, 404, { code: 'ROUTE_NOT_FOUND', message: 'not a storage node' });
        if (world.wrongIdentity.has(node)) return send(res, 404, { code: 'OBJECT_NOT_FOUND', message: 'missing', details: { node_id: 'storage-9' } });
        // Like the real storage node: identity on every answer (x-node-id header, details.node_id on 404).
        const who = world.anonymous.has(node) ? {} : { 'x-node-id': node };
        const left = world.badReads.get(`${node}:${id}`) ?? 0;
        if (left > 0 && store.has(id)) {
          world.badReads.set(`${node}:${id}`, left - 1);
          return res.writeHead(200, { 'content-type': 'application/octet-stream', ...who }).end(Buffer.from(store.get(id)!).fill(0x41, 0, 4));
        }
        const b = store.get(id);
        if (!b) return send(res, 404, { code: 'OBJECT_NOT_FOUND', message: 'missing', ...(world.anonymous.has(node) ? {} : { details: { node_id: node } }) });
        return res.writeHead(200, { 'content-type': 'application/octet-stream', ...who }).end(b);
      }
      world.puts.push(`${node}:${id}`);
      if (world.putGate) {
        const g = world.putGate;
        world.putGate = null;
        g.started();
        return void g.release.then(() => {
          store.set(id, body);
          send(res, 201, { chunk_id: id });
        });
      }
      if (world.failPuts.has(node)) return send(res, 500, { code: 'DISK_ERROR', message: 'injected' });
      if (sha(body) !== req.headers['x-chunk-sha256']) return send(res, 400, { code: 'DIGEST_MISMATCH', message: 'bad' });
      store.set(id, body);
      return send(res, 201, { chunk_id: id });
    }
    send(res, 404, { code: 'ROUTE_NOT_FOUND', message: req.url });
  });
});
await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;

/** Seeds one file of `n` chunks placed by rotation over storage-0..2 (chunk n -> n mod 3, n+1 mod 3). */
function seedFile(fileId: number, firstChunkId: number, n: number, rf = 2) {
  const ids: number[] = [];
  for (let no = 0; no < n; no++) {
    const id = firstChunkId + no;
    const bytes = Buffer.from(`file ${fileId} chunk ${no} `.repeat(50));
    const replicas = Array.from({ length: rf }, (_, i) => `storage-${(no + i) % 3}`).sort();
    for (const r of replicas) world.objects.get(r)!.set(id, bytes);
    world.chunks.set(id, { file_id: fileId, chunk_no: no, size: bytes.length, hash: sha(bytes), version: 1, expected_rf: rf, replicas, file_status: 'AVAILABLE' });
    ids.push(id);
  }
  return ids;
}

// ---------------------------------------------------------------- service under test
const db = await freshDatabase('replication', 'unit');
const cfg = loadConfig({
  DATABASE_URL: db.url,
  REGISTRY_URL: base,
  METADATA_URL: base,
  STRATA_SELF_TOKEN: SELF,
  STRATA_CALLER_TOKENS: `metadata=${META},registry=${REG}`,
  OPERATOR_TOKEN: OPERATOR,
  REPLICATION_FACTOR: '2',
  MAX_ATTEMPTS: '3',
});
const pool = new pg.Pool({ connectionString: db.url, max: 5 });
const state = new PgState(pool, MIGRATIONS, 7105);
const svc = await buildApp(cfg, pool, state);
const app = svc.app;
const metadataCaller = { 'x-strata-caller': 'metadata', 'x-strata-token': META };
const registryCaller = { 'x-strata-caller': 'registry', 'x-strata-token': REG };
const operator = { 'x-strata-operator-token': OPERATOR };

before(async () => state.migrateWithRetry(silentLog));
beforeEach(async () => {
  resetWorld();
  await pool.query('TRUNCATE replication_tasks, node_down_inbox, integrity_scans');
});
after(async () => {
  await app.close();
  await pool.end();
  await db.drop();
  fake.close();
});

const tasks = async () =>
  (await pool.query<{ chunk_id: string; status: string; cause: string; source_node: string | null; target_node: string | null; last_error: string | null; attempts: number }>(
    'SELECT chunk_id, status, cause, source_node, target_node, last_error, attempts FROM replication_tasks ORDER BY chunk_id',
  )).rows;
const nodeDown = (node_id: string, event_id = randomUUID(), failure_epoch = 1) =>
  app.inject({ method: 'POST', url: '/replication/node-down', headers: registryCaller, payload: { event_id, node_id, failure_epoch } });

describe('placement', () => {
  test('rotates by chunk_id over sorted UP nodes and returns RF distinct nodes', async () => {
    const plan = async (chunk_id: number) =>
      (await app.inject({ method: 'POST', url: '/replication/plan', headers: metadataCaller, payload: { chunk_id, size: 10 } })).json().data.target_nodes;
    assert.deepEqual(await plan(99), ['storage-0', 'storage-1']);
    assert.deepEqual(await plan(100), ['storage-1', 'storage-2']);
    assert.deepEqual(await plan(101), ['storage-2', 'storage-0']);
    world.status.set('storage-2', 'DOWN');
    assert.deepEqual(await plan(101), ['storage-1', 'storage-0'], 'DOWN nodes are never chosen');
    world.status.set('storage-2', 'UP');
  });

  // Found on the lab: rotating by chunk_no put every file's first chunk on storage-0 and storage-1, so a
  // workload of single-chunk files left storage-2 nearly empty (27 of ~2930 replicas in one drill).
  test('single-chunk files spread evenly: consecutive chunk ids start on different nodes', async () => {
    const counts: Record<string, number> = { 'storage-0': 0, 'storage-1': 0, 'storage-2': 0 };
    for (let id = 300; id < 330; id++) {
      const res = await app.inject({ method: 'POST', url: '/replication/plan', headers: metadataCaller, payload: { chunk_id: id, size: 10 } });
      for (const n of res.json().data.target_nodes as string[]) counts[n]!++;
    }
    assert.deepEqual(counts, { 'storage-0': 20, 'storage-1': 20, 'storage-2': 20 });
    const old = await app.inject({ method: 'POST', url: '/replication/plan', headers: metadataCaller, payload: { chunk_id: 1, size: 10, chunk_no: 0 } });
    assert.equal(old.statusCode, 400, 'chunk_no is no longer part of the plan request');
  });

  test('fewer UP nodes than RF is 503 INSUFFICIENT_NODES; only Metadata may plan', async () => {
    world.status.set('storage-1', 'DOWN');
    world.status.set('storage-2', 'DOWN');
    const res = await app.inject({ method: 'POST', url: '/replication/plan', headers: metadataCaller, payload: { chunk_id: 1, size: 10 } });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error.code, 'INSUFFICIENT_NODES');
    const wrong = await app.inject({ method: 'POST', url: '/replication/plan', headers: registryCaller, payload: { chunk_id: 1, size: 10 } });
    assert.equal(wrong.statusCode, 403);
  });
});

describe('NodeDown event handling', () => {
  test('event is accepted with 202, duplicates are acknowledged without new work', async () => {
    const id = randomUUID();
    const first = await nodeDown('storage-2', id);
    assert.equal(first.statusCode, 202);
    assert.equal(first.json().data.duplicate, false);
    const again = await nodeDown('storage-2', id);
    assert.equal(again.statusCode, 202);
    assert.equal(again.json().data.duplicate, true);
    const n = await pool.query('SELECT count(*)::int AS n FROM node_down_inbox');
    assert.equal(n.rows[0].n, 1);
    const forged = await app.inject({ method: 'POST', url: '/replication/node-down', headers: metadataCaller, payload: { event_id: randomUUID(), node_id: 'storage-2', failure_epoch: 1 } });
    assert.equal(forged.statusCode, 403, 'only the Registry may emit NodeDown');
  });

  test('fixture scenario: storage-2 lost -> exactly 4 repairs -> every chunk back on (storage-0, storage-1)', async () => {
    const ids = seedFile(1, 1, 6);
    world.status.set('storage-2', 'DOWN');
    await nodeDown('storage-2');
    assert.equal(await svc.scanInboxOnce(), 4, 'chunks 1, 2, 4, 5 had a replica on storage-2');
    assert.equal(await svc.scanInboxOnce(), 0, 'scan is complete and idempotent');
    await nodeDown('storage-2'); // a second event for the same failure adds no work
    await svc.scanInboxOnce();
    assert.equal((await tasks()).length, 4);

    assert.equal(await svc.runTasksOnce(), 4);
    const done = await tasks();
    assert.ok(done.every((t) => t.status === 'SUCCEEDED' && t.cause === 'NODE_DOWN'), JSON.stringify(done));
    for (const id of ids) {
      const c = world.chunks.get(id)!;
      assert.deepEqual(c.replicas, ['storage-0', 'storage-1'], `chunk ${id}`);
      for (const r of c.replicas) assert.equal(sha(world.objects.get(r)!.get(id)!), c.hash, 'target holds verified bytes');
    }
    const text = (await app.inject({ method: 'GET', url: '/metrics' })).body;
    assert.equal(metricValue(text, 'strata_repairs_total', { result: 'success' }), 4);
  });
});

describe('repair priority', () => {
  test('a backlog of safety-sweep tasks does not delay a NodeDown repair queued after it', async () => {
    // Found by the k8s gate (e9ac490): after a whole-cluster restart the sweep queued ~4,000 tasks, and the
    // storage-2 repairs queued minutes later waited behind them in id order.
    for (let id = 2000; id < 2012; id++) {
      await pool.query(`INSERT INTO replication_tasks (chunk_id, status, cause) VALUES ($1, 'PENDING', 'SWEEP')`, [id]);
    }
    seedFile(6, 90, 6);
    world.status.set('storage-2', 'DOWN');
    await nodeDown('storage-2');
    assert.equal(await svc.scanInboxOnce(), 4);
    assert.equal(await svc.runTasksOnce(), 4, 'one claim batch');
    const rows = await tasks();
    const byCause = (cause: string) => rows.filter((t) => t.cause === cause);
    assert.deepEqual(byCause('NODE_DOWN').map((t) => t.status), ['SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED'], 'event-driven repairs go first');
    assert.ok(byCause('SWEEP').every((t) => t.status === 'PENDING'), 'the sweep backlog waits');
  });

  test('repairs for a node that is DOWN now go before a backlog left by a node that has returned', async () => {
    // Found by the k8s gate (7f3da3a): after a cluster restart storage-1 was briefly DOWN, ~4,800 NODE_DOWN tasks were
    // queued for it, and the storage-2 repairs queued later waited behind them although storage-1 was back UP.
    for (let id = 3000; id < 3012; id++) {
      await pool.query(`INSERT INTO replication_tasks (chunk_id, failed_node, status, cause) VALUES ($1, 'storage-1', 'PENDING', 'NODE_DOWN')`, [id]);
    }
    seedFile(7, 100, 6);
    world.status.set('storage-2', 'DOWN'); // storage-1 stays UP: it has returned
    await nodeDown('storage-2');
    assert.equal(await svc.scanInboxOnce(), 4);
    assert.equal(await svc.runTasksOnce(), 4, 'one claim batch');
    const rows = await tasks();
    const forNode = (n: number) => rows.filter((t) => Number(t.chunk_id) >= n && Number(t.chunk_id) < n + 20);
    assert.deepEqual(forNode(100).map((t) => t.status), ['SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED'], 'the node that is down now goes first');
    assert.ok(forNode(3000).every((t) => t.status === 'PENDING'), 'the returned node backlog waits');
  });

  test('a newer NodeDown re-targets a waiting task for the same chunk instead of being dropped', async () => {
    // Found by the k8s gate (3eec4bf): chunks 3761 and 3764 already had a task from storage-1's earlier DOWN, so the
    // storage-2 event was deduplicated away and the task kept failed_node=storage-1 (back UP), at the back of the queue.
    for (let id = 3100; id < 3112; id++) {
      await pool.query(`INSERT INTO replication_tasks (chunk_id, failed_node, status, cause) VALUES ($1, 'storage-1', 'PENDING', 'NODE_DOWN')`, [id]);
    }
    seedFile(8, 110, 6); // chunk 111 lives on storage-1 and storage-2
    await pool.query(`INSERT INTO replication_tasks (chunk_id, failed_node, status, cause) VALUES (111, 'storage-1', 'PENDING', 'NODE_DOWN')`);
    world.status.set('storage-2', 'DOWN');
    await nodeDown('storage-2');
    assert.equal(await svc.scanInboxOnce(), 4, 'three new tasks and one re-targeted');
    await svc.runTasksOnce();
    const t111 = (await tasks()).find((t) => Number(t.chunk_id) === 111)!;
    assert.equal(t111.status, 'SUCCEEDED', JSON.stringify(t111));
    await nodeDown('storage-2');
    assert.equal(await svc.scanInboxOnce(), 0, 'a repeated event still adds no work');
  });

  test('a chunk with a waiting sweep task is promoted to the NodeDown repair, ahead of the sweep backlog', async () => {
    for (let id = 3200; id < 3212; id++) {
      await pool.query(`INSERT INTO replication_tasks (chunk_id, status, cause) VALUES ($1, 'PENDING', 'SWEEP')`, [id]);
    }
    seedFile(10, 130, 6); // chunk 131 lives on storage-1 and storage-2
    await pool.query(`INSERT INTO replication_tasks (chunk_id, status, cause) VALUES (131, 'PENDING', 'SWEEP')`);
    world.status.set('storage-2', 'DOWN');
    await nodeDown('storage-2');
    assert.equal(await svc.scanInboxOnce(), 4);
    assert.equal(await svc.runTasksOnce(), 4, 'one claim batch');
    const rows = await tasks();
    const t131 = rows.find((t) => Number(t.chunk_id) === 131)!;
    assert.deepEqual([t131.cause, t131.status], ['NODE_DOWN', 'SUCCEEDED'], JSON.stringify(t131));
    assert.ok(rows.filter((t) => Number(t.chunk_id) >= 3200).every((t) => t.status === 'PENDING'), 'the sweep backlog waits');
  });

  test('a NodeDown does not re-target an INTEGRITY task, which names the node with the bad copy', async () => {
    seedFile(9, 120, 6); // chunk 121 lives on storage-1 and storage-2
    await pool.query(`INSERT INTO replication_tasks (chunk_id, failed_node, status, cause) VALUES (121, 'storage-1', 'RETRY_WAIT', 'INTEGRITY')`);
    await pool.query(`UPDATE replication_tasks SET next_run_at = now() + interval '1 hour' WHERE chunk_id = 121`);
    world.status.set('storage-2', 'DOWN');
    await nodeDown('storage-2');
    assert.equal(await svc.scanInboxOnce(), 3, 'the INTEGRITY task is kept, not counted as new work');
    const t121 = (await tasks()).find((t) => Number(t.chunk_id) === 121)!;
    assert.deepEqual([t121.cause, t121.source_node ?? null, t121.status], ['INTEGRITY', null, 'RETRY_WAIT']);
    const failed = (await pool.query('SELECT failed_node FROM replication_tasks WHERE chunk_id = 121')).rows[0].failed_node;
    assert.equal(failed, 'storage-1');
  });
});

describe('repair safety', () => {
  test('a corrupt only-source is never copied: NO_VALID_SOURCE, nothing written', async () => {
    const [id] = seedFile(2, 50, 1); // replicas storage-0, storage-1
    world.objects.get('storage-0')!.set(id!, Buffer.from('bit rot'));
    world.status.set('storage-1', 'DOWN');
    await nodeDown('storage-1');
    await svc.scanInboxOnce();
    await svc.runTasksOnce();
    const [t] = await tasks();
    assert.equal(t!.status, 'RETRY_WAIT');
    assert.equal(t!.last_error, 'NO_VALID_SOURCE');
    assert.deepEqual(world.puts, [], 'no PUT to any target');
  });

  test('STALE_VERSION on commit re-reads and re-plans once, then succeeds', async () => {
    const [id] = seedFile(3, 60, 2).slice(1); // chunk_no 1 -> storage-1, storage-2
    world.status.set('storage-2', 'DOWN');
    world.staleOnce.add(id!);
    await nodeDown('storage-2');
    await svc.scanInboxOnce();
    await svc.runTasksOnce();
    const t = (await tasks()).find((x) => Number(x.chunk_id) === id)!;
    assert.equal(t.status, 'SUCCEEDED');
    assert.deepEqual(world.chunks.get(id!)!.replicas, ['storage-0', 'storage-1']);
  });

  test('CLEANUP_IN_PROGRESS on commit is a clean retry (RETRY_WAIT), then the next run commits', async () => {
    const [id] = seedFile(9, 120, 2).slice(1);
    world.status.set('storage-2', 'DOWN');
    world.cleanupBusyOnce.add(id!);
    await nodeDown('storage-2');
    await svc.scanInboxOnce();
    await svc.runTasksOnce();
    const row = (await pool.query('SELECT status, last_error FROM replication_tasks WHERE chunk_id = $1', [id])).rows[0];
    assert.equal(row.status, 'RETRY_WAIT');
    assert.equal(row.last_error, 'CLEANUP_IN_PROGRESS');
    await pool.query('UPDATE replication_tasks SET next_run_at = now()');
    await svc.runTasksOnce();
    assert.equal((await pool.query('SELECT status FROM replication_tasks WHERE chunk_id = $1', [id])).rows[0].status, 'SUCCEEDED');
    assert.deepEqual(world.chunks.get(id!)!.replicas, ['storage-0', 'storage-1']);
  });

  test('a file deleted meanwhile cancels the task instead of resurrecting it', async () => {
    const [id] = seedFile(4, 70, 2).slice(1);
    world.status.set('storage-2', 'DOWN');
    await nodeDown('storage-2');
    await svc.scanInboxOnce();
    world.chunks.get(id!)!.file_status = 'DELETED';
    await svc.runTasksOnce();
    const t = (await tasks()).find((x) => Number(x.chunk_id) === id)!;
    assert.equal(t.status, 'CANCELLED');
  });

  test('failing targets retry with backoff and stop at MAX_ATTEMPTS as FAILED', async () => {
    seedFile(5, 80, 2);
    world.status.set('storage-2', 'DOWN');
    world.failPuts.add('storage-0');
    await nodeDown('storage-2');
    await svc.scanInboxOnce();
    for (let i = 0; i < 3; i++) {
      await svc.runTasksOnce();
      const row = (await pool.query("SELECT status, next_run_at > now() AS later FROM replication_tasks WHERE chunk_id = 81")).rows[0];
      if (i < 2) assert.equal(row.status, 'RETRY_WAIT');
      if (i < 2) assert.equal(row.later, true, 'backoff pushes next_run_at into the future');
      await pool.query('UPDATE replication_tasks SET next_run_at = now()');
    }
    const t = (await tasks()).find((x) => Number(x.chunk_id) === 81)!;
    assert.equal(t.status, 'FAILED');
    assert.equal(t.attempts, 3);
  });

  test('an expired lease is reclaimed by another worker', async () => {
    seedFile(6, 90, 2);
    world.status.set('storage-2', 'DOWN');
    await pool.query(
      `INSERT INTO replication_tasks (chunk_id, failed_node, status, cause, attempts, claim_token, lease_until)
       VALUES (91, 'storage-2', 'RUNNING', 'NODE_DOWN', 1, gen_random_uuid(), now() - interval '1 second')`,
    );
    assert.equal(await svc.runTasksOnce(), 1);
    assert.equal((await tasks())[0]!.status, 'SUCCEEDED');
  });
});

describe('sweep and integrity', () => {
  test('safety sweep finds under-replicated chunks without an event, once', async () => {
    const [id] = seedFile(7, 100, 1);
    world.chunks.get(id!)!.replicas = ['storage-0']; // a missed event left it at RF 1
    assert.equal(await svc.sweepOnce(), 1);
    assert.equal(await svc.sweepOnce(), 0, 'an active task already exists');
    await svc.runTasksOnce();
    assert.equal(world.chunks.get(id!)!.replicas.length, 2);
    assert.equal((await tasks())[0]!.cause, 'SWEEP');
  });

  test('integrity scan drops a corrupt replica and re-replicates from the good copy', async () => {
    const [id] = seedFile(8, 110, 1); // storage-0, storage-1
    world.objects.get('storage-1')!.set(id!, Buffer.from('tampered'));
    const started = await app.inject({ method: 'POST', url: '/integrity/check', headers: operator, payload: { file_id: 8 } });
    assert.equal(started.statusCode, 202);
    await svc.integrityOnce();
    assert.deepEqual(world.chunks.get(id!)!.replicas, ['storage-0'], 'bad copy removed from the replica set');
    await svc.runTasksOnce();
    assert.deepEqual(world.chunks.get(id!)!.replicas, ['storage-0', 'storage-2'], 'repaired onto a node other than the corrupt one');
    const listing = await app.inject({ method: 'GET', url: '/replication/tasks', headers: operator });
    assert.equal(listing.statusCode, 200);
    const scan = listing.json().data.scans[0];
    assert.equal(scan.status, 'DONE');
    assert.equal(scan.corrupt, 1);
    assert.equal(scan.repairs_queued, 1);
    assert.equal(listing.json().data.tasks[0].cause, 'INTEGRITY');
    const anon = await app.inject({ method: 'GET', url: '/replication/tasks' });
    assert.equal(anon.statusCode, 403);
  });

  const scanFile = async (fileId: number) => {
    const started = await app.inject({ method: 'POST', url: '/integrity/check', headers: operator, payload: { file_id: fileId } });
    const scanId = started.json().data.scan_id;
    while ((await pool.query('SELECT status FROM integrity_scans WHERE id = $1', [scanId])).rows[0].status === 'RUNNING') await svc.integrityOnce();
    return (await pool.query('SELECT * FROM integrity_scans WHERE id = $1', [scanId])).rows[0];
  };
  const activeTasks = async (chunkId: number) =>
    (await pool.query("SELECT count(*)::int AS n FROM replication_tasks WHERE chunk_id = $1", [chunkId])).rows[0].n;

  test('integrity: an unreachable replica is UNREACHABLE, never "missing", and is not removed', async () => {
    const [id] = seedFile(10, 130, 1); // storage-0, storage-1
    world.dropGet.add('storage-1'); // Registry still says UP; the connection fails
    const scan = await scanFile(10);
    assert.deepEqual(world.chunks.get(id!)!.replicas, ['storage-0', 'storage-1'], 'no removal on a failed connection');
    assert.equal(scan.missing, 0);
    assert.equal(scan.unreachable, 1);
    assert.equal(scan.healthy, 1);
    assert.equal(await activeTasks(id!), 0);
  });

  test('integrity: a transient 5xx is UNKNOWN, not healthy, and never vouches for removing another copy', async () => {
    const [id] = seedFile(11, 140, 1); // storage-0, storage-1
    world.errorGet.add('storage-0');
    world.objects.get('storage-1')!.set(id!, Buffer.from('tampered'));
    const scan = await scanFile(11);
    assert.equal(scan.healthy, 0, 'a 503 is not evidence of health');
    assert.equal(scan.unknown, 1);
    assert.equal(scan.corrupt, 1);
    assert.equal(scan.lost_chunks, 0, 'not lost: one copy is merely unverified');
    assert.equal(scan.inconclusive, 1);
    assert.deepEqual(world.chunks.get(id!)!.replicas, ['storage-0', 'storage-1'], 'nothing removed without a verified copy');
  });

  test('integrity: a 404 that is not the node\'s OBJECT_NOT_FOUND is UNKNOWN, not missing', async () => {
    const [id] = seedFile(12, 150, 1);
    world.foreign404.add('storage-1');
    const scan = await scanFile(12);
    assert.equal(scan.missing, 0);
    assert.equal(scan.unknown, 1);
    assert.deepEqual(world.chunks.get(id!)!.replicas, ['storage-0', 'storage-1']);
  });

  test('integrity: OBJECT_NOT_FOUND from a different node identity is UNKNOWN (storage identity isolation)', async () => {
    const [id] = seedFile(16, 190, 1);
    world.wrongIdentity.add('storage-1');
    const scan = await scanFile(16);
    assert.equal(scan.missing, 0);
    assert.equal(scan.unknown, 1);
    assert.deepEqual(world.chunks.get(id!)!.replicas, ['storage-0', 'storage-1']);
  });

  test('integrity: answers that do not prove the node identity are UNKNOWN (healthy needs x-node-id, missing needs node_id)', async () => {
    const [id] = seedFile(17, 200, 1); // storage-0, storage-1
    world.anonymous.add('storage-1');
    let scan = await scanFile(17);
    assert.equal(scan.healthy, 1, 'only storage-0 proved itself');
    assert.equal(scan.unknown, 1);
    world.objects.get('storage-1')!.delete(id!);
    scan = await scanFile(17);
    assert.equal(scan.missing, 0, 'an anonymous OBJECT_NOT_FOUND is not evidence for removal');
    assert.equal(scan.unknown, 1);
    assert.deepEqual(world.chunks.get(id!)!.replicas, ['storage-0', 'storage-1']);
  });

  test('integrity: corruption is confirmed only by a second mismatching read', async () => {
    const [id] = seedFile(13, 160, 1);
    world.badReads.set(`storage-1:${id}`, 1); // one bad transfer, then good bytes
    const scan = await scanFile(13);
    assert.equal(scan.corrupt, 0);
    assert.equal(scan.healthy, 2);
    assert.deepEqual(world.chunks.get(id!)!.replicas, ['storage-0', 'storage-1']);
  });

  test('integrity: confirmed MISSING (storage OBJECT_NOT_FOUND) with a verified copy is removed and repaired', async () => {
    const [id] = seedFile(14, 170, 1);
    world.objects.get('storage-1')!.delete(id!);
    const scan = await scanFile(14);
    assert.equal(scan.missing, 1);
    assert.equal(scan.repairs_queued, 1);
    assert.deepEqual(world.chunks.get(id!)!.replicas, ['storage-0']);
  });

  test('integrity: two workers never process the same scan page twice', async () => {
    seedFile(15, 180, 3); // 3 chunks, 6 replicas
    const started = await app.inject({ method: 'POST', url: '/integrity/check', headers: operator, payload: { file_id: 15 } });
    const scanId = started.json().data.scan_id;
    await Promise.all([svc.integrityOnce(), svc.integrityOnce()]);
    while ((await pool.query('SELECT status FROM integrity_scans WHERE id = $1', [scanId])).rows[0].status === 'RUNNING') await svc.integrityOnce();
    const scan = (await pool.query('SELECT checked, healthy FROM integrity_scans WHERE id = $1', [scanId])).rows[0];
    assert.equal(scan.checked, 6, 'each replica counted exactly once');
    assert.equal(scan.healthy, 6);
  });
});

// Two Replication pods share one database (the K8s Deployment runs 2 replicas). Instance B is a second
// buildApp with its own pool, so the coordination under test is the database's, not in-process sharing.
describe('two Replication instances on one database', () => {
  const poolB = new pg.Pool({ connectionString: db.url, max: 5 });
  let b: Awaited<ReturnType<typeof buildApp>>;
  before(async () => {
    const stateB = new PgState(poolB, MIGRATIONS, 7105);
    b = await buildApp(cfg, poolB, stateB);
    await stateB.migrateWithRetry(silentLog); // already applied by pod A: this pod only verifies and opens its gate
  });
  after(async () => {
    await b.app.close();
    await poolB.end();
  });
  const nodeDownOn = (inst: typeof b, event_id: string) =>
    inst.app.inject({ method: 'POST', url: '/replication/node-down', headers: registryCaller, payload: { event_id, node_id: 'storage-2', failure_epoch: 1 } });

  test('the same NodeDown delivered to both pods, scanned and run concurrently: exactly 4 repairs, one each', async () => {
    seedFile(20, 300, 6); // fixture shape: chunk_no 1,2,4,5 hold a copy on storage-2
    world.status.set('storage-2', 'DOWN');
    const event = randomUUID();
    const acks = await Promise.all([nodeDown('storage-2', event), nodeDownOn(b, event), nodeDownOn(b, event)]);
    assert.ok(acks.every((r) => r.statusCode === 202), JSON.stringify(acks.map((r) => [r.statusCode, r.body.slice(0, 160)])));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM node_down_inbox')).rows[0].n, 1, 'one durable receipt');
    await Promise.all([svc.scanInboxOnce(), b.scanInboxOnce(), svc.scanInboxOnce()]);
    assert.equal((await tasks()).length, 4, 'one task per affected chunk, whichever pod scanned');
    await Promise.all([svc.runTasksOnce(), b.runTasksOnce()]);
    const all = await tasks();
    assert.ok(all.every((t) => t.status === 'SUCCEEDED'), JSON.stringify(all.map((t) => t.status)));
    assert.equal(world.puts.length, 4, 'each repair wrote its target exactly once');
    assert.equal(world.commits, 4, 'each chunk committed exactly once');
    for (const id of [301, 302, 304, 305]) assert.deepEqual(world.chunks.get(id)!.replicas, ['storage-0', 'storage-1']);
  });

  test('a pod that loses its lease mid-repair cannot double-commit (claim-token fence + version CAS); the other pod finishes once', async () => {
    const [id] = seedFile(21, 320, 2).slice(1); // chunk_no 1 -> storage-1, storage-2
    world.status.set('storage-2', 'DOWN');
    await nodeDown('storage-2');
    await svc.scanInboxOnce();
    let started!: () => void;
    let release!: () => void;
    const inFlight = new Promise<void>((r) => (started = r));
    world.putGate = { started, release: new Promise<void>((r) => (release = r)) };
    const slow = svc.runTasksOnce(); // pod A writes the target, then stalls (GC pause, partition...)
    await inFlight;
    await pool.query("UPDATE replication_tasks SET lease_until = now() - interval '1 second' WHERE chunk_id = $1", [id]);
    assert.equal(await b.runTasksOnce(), 1, 'pod B reclaims the expired lease');
    assert.equal(world.commits, 1);
    release();
    await slow;
    assert.equal(world.commits, 1, 'the stale pod is fenced by its claim token and never commits');
    const t = (await tasks()).find((x) => Number(x.chunk_id) === id)!;
    assert.equal(t.status, 'SUCCEEDED');
    assert.deepEqual(world.chunks.get(id!)!.replicas, ['storage-0', 'storage-1']);
  });

  test('a returning node (new failure epoch) is a new event; a replayed old event is still a duplicate', async () => {
    seedFile(22, 340, 2);
    world.status.set('storage-2', 'DOWN');
    const first = randomUUID();
    await nodeDown('storage-2', first, 1);
    await Promise.all([svc.scanInboxOnce(), b.scanInboxOnce()]);
    await Promise.all([svc.runTasksOnce(), b.runTasksOnce()]);
    // storage-2 returns and fails again: Registry emits a new event for failure epoch 2.
    const replay = await nodeDownOn(b, first);
    assert.equal(replay.json().data.duplicate, true);
    const second = await nodeDown('storage-2', randomUUID(), 2);
    assert.equal(second.json().data.duplicate, false);
    await Promise.all([svc.scanInboxOnce(), b.scanInboxOnce()]);
    await Promise.all([svc.runTasksOnce(), b.runTasksOnce()]);
    const done = (await tasks()).filter((t) => t.status === 'SUCCEEDED');
    assert.equal(world.puts.length, 1, 'the second event finds the chunk already repaired and writes nothing');
    assert.ok(done.length >= 1);
  });
});
