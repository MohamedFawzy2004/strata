// Metadata tests: real PostgreSQL for the catalog; one in-process fake plays Auth (/auth/verify),
// Registry (/nodes), Replication (/replication/plan, /integrity/check) and three storage nodes with
// injectable faults. CHUNK_BYTES is 1024 so a 5*1024+17 byte file has the fixture's shape:
// 6 chunks, 12 locations, 4 per node.
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import pg from 'pg';
import { PgState } from '@strata/kit';
import { freshDatabase, metricValue, silentLog } from '../../../tests/support/env.ts';
import { buildApp, loadConfig, MIGRATIONS } from '../src/app.ts';

const SELF = 'metadata-token-0123456789';
const REPL = 'replication-token-0123456789';
const OPERATOR = 'operator-token-0123456789';
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const NODES = ['storage-0', 'storage-1', 'storage-2'];

// ---------------------------------------------------------------- fake world
const world = {
  status: new Map<string, 'UP' | 'DOWN'>(),
  objects: new Map<string, Map<number, Buffer>>(),
  corrupt: new Set<string>(), // "node:chunk" returns tampered bytes
  failPut: new Set<string>(),
  integrityRequests: [] as unknown[],
  // Deterministic interleaving: while set, storage DELETEs announce themselves and wait for the gate.
  deleteGate: null as null | { started: () => void; release: Promise<void> },
  resetDeletes: new Set<string>(), // node resets the connection on DELETE: outcome unknown to the caller
  // While set, storage PUTs announce themselves and wait: holds an upload in flight.
  putGate: null as null | { started: () => void; release: Promise<void> },
};
function resetWorld() {
  for (const id of NODES) {
    world.status.set(id, 'UP');
    world.objects.set(id, new Map());
  }
  world.corrupt.clear();
  world.failPut.clear();
  world.integrityRequests.length = 0;
  world.deleteGate = null;
  world.resetDeletes.clear();
  world.putGate = null;
}
const send = (res: ServerResponse, status: number, data: unknown) =>
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(
    status < 400 ? { success: true, data, meta: {} } : { success: false, error: data, meta: {} },
  ));
const users: Record<string, number> = { 'token-user-1': 1, 'token-user-2': 2 };

const fake = createServer((req: IncomingMessage, res) => {
  const parts: Buffer[] = [];
  req.on('data', (c: Buffer) => parts.push(c));
  req.on('end', () => {
    const body = Buffer.concat(parts);
    const url = new URL(req.url!, 'http://fake');
    let m: RegExpExecArray | null;
    if (url.pathname === '/auth/verify') {
      const user = users[(req.headers.authorization ?? '').replace('Bearer ', '')];
      if (!user) return send(res, 401, { code: 'UNAUTHORIZED', message: 'bad token' });
      return send(res, 200, { user_id: user, role: 'user', exp: Math.floor(Date.now() / 1000) + 900 });
    }
    if (url.pathname === '/nodes') {
      return send(res, 200, { nodes: NODES.map((id) => ({ id, status: world.status.get(id), base_url: `${base}/s/${id}` })) });
    }
    if (url.pathname === '/replication/plan') {
      const { chunk_id } = JSON.parse(body.toString()) as { chunk_id: number };
      const up = NODES.filter((n) => world.status.get(n) === 'UP');
      if (up.length < 2) return send(res, 503, { code: 'INSUFFICIENT_NODES', message: 'too few' });
      return send(res, 200, { target_nodes: [up[chunk_id % up.length], up[(chunk_id + 1) % up.length]] });
    }
    if (url.pathname === '/integrity/check') {
      world.integrityRequests.push(JSON.parse(body.toString()));
      return send(res, 202, { scan_id: 'x' });
    }
    if ((m = /^\/s\/(storage-\d)\/objects\/(\d+)$/.exec(url.pathname))) {
      const [node, id] = [m[1]!, Number(m[2])];
      const store = world.objects.get(node)!;
      if (world.status.get(node) === 'DOWN') return void res.destroy();
      if (req.method === 'PUT' && world.putGate) {
        const gate = world.putGate;
        gate.started();
        return void gate.release.then(() => {
          store.set(id, body);
          send(res, 201, { chunk_id: String(id), node_id: node, size: body.length, hash: sha(body), created: true });
        });
      }
      if (req.method === 'PUT') {
        if (world.failPut.has(node)) return send(res, 500, { code: 'DISK_ERROR', message: 'injected' });
        if (sha(body) !== req.headers['x-chunk-sha256']) return send(res, 400, { code: 'DIGEST_MISMATCH', message: 'bad' });
        store.set(id, body);
        return send(res, 201, { chunk_id: String(id), node_id: node, size: body.length, hash: sha(body), created: true });
      }
      if (req.method === 'DELETE') {
        const finish = () => {
          store.delete(id);
          send(res, 200, { chunk_id: String(id), deleted: true });
        };
        if (world.resetDeletes.has(node)) {
          store.delete(id); // the delete DID happen; only the response is lost
          return void res.destroy();
        }
        const gate = world.deleteGate;
        if (!gate) return finish();
        gate.started();
        return void gate.release.then(finish);
      }
      const b = store.get(id);
      if (!b) return send(res, 404, { code: 'OBJECT_NOT_FOUND', message: 'missing' });
      const out = world.corrupt.has(`${node}:${id}`) ? Buffer.from(b).fill(0x41, 0, 8) : b;
      return res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(out);
    }
    send(res, 404, { code: 'ROUTE_NOT_FOUND', message: req.url });
  });
});
await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;

// ---------------------------------------------------------------- service under test
const db = await freshDatabase('metadata', 'unit');
const cfg = loadConfig({
  DATABASE_URL: db.url,
  AUTH_URL: base,
  REGISTRY_URL: base,
  REPLICATION_URL: base,
  STRATA_SELF_TOKEN: SELF,
  STRATA_CALLER_TOKENS: `replication=${REPL}`,
  OPERATOR_TOKEN: OPERATOR,
  CHUNK_BYTES: '1024',
  MAX_UPLOAD_BYTES: '16384',
  REPLICATION_FACTOR: '2',
});
const pool = new pg.Pool({ connectionString: db.url, max: 5 });
const state = new PgState(pool, MIGRATIONS, 7102);
const svc = await buildApp(cfg, pool, state);
const app = svc.app;
const replCaller = { 'x-strata-caller': 'replication', 'x-strata-token': REPL };

before(async () => state.migrateWithRetry(silentLog));
beforeEach(() => {
  resetWorld();
  svc.membership.invalidate();
});
after(async () => {
  await app.close();
  await pool.end();
  await db.drop();
  fake.close();
});

function multipart(content: Buffer, filename = 'data.bin') {
  const boundary = `----strata${randomBytes(8).toString('hex')}`;
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const upload = (content: Buffer, opts: { token?: string; headers?: Record<string, string>; filename?: string } = {}) => {
  const mp = multipart(content, opts.filename);
  return app.inject({
    method: 'POST', url: '/files', payload: mp.payload,
    headers: { ...mp.headers, authorization: `Bearer ${opts.token ?? 'token-user-1'}`, ...(opts.headers ?? {}) },
  });
};
const as = (token = 'token-user-1') => ({ authorization: `Bearer ${token}` });
const fixture = () => randomBytes(5 * 1024 + 17);

describe('upload, manifest, list, download', () => {
  test('fixture-shaped file: 6 chunks, 12 locations, 4 per node, byte-exact download', async () => {
    const content = fixture();
    const res = await upload(content, { filename: 'report final.pdf' });
    assert.equal(res.statusCode, 201, res.body);
    const data = res.json().data;
    assert.equal(data.status, 'AVAILABLE');
    assert.equal(data.chunks, 6);
    assert.equal(data.size, content.length);
    assert.equal(data.sha256, sha(content));

    const man = (await app.inject({ method: 'GET', url: `/files/${data.file_id}`, headers: as() })).json().data;
    assert.equal(man.chunk_list.length, 6);
    assert.deepEqual(man.chunk_list.map((c: { chunk_no: number }) => c.chunk_no), [0, 1, 2, 3, 4, 5]);
    const perNode: Record<string, number> = {};
    for (const c of man.chunk_list) {
      assert.equal(c.replicas.length, 2);
      for (const r of c.replicas) perNode[r] = (perNode[r] ?? 0) + 1;
    }
    assert.deepEqual(perNode, { 'storage-0': 4, 'storage-1': 4, 'storage-2': 4 });

    const list = (await app.inject({ method: 'GET', url: '/files', headers: as() })).json().data.files;
    assert.ok(list.some((f: { file_id: number }) => f.file_id === data.file_id));

    const dl = await app.inject({ method: 'GET', url: `/files/${data.file_id}/download`, headers: as() });
    assert.equal(dl.statusCode, 200);
    assert.ok(dl.rawPayload.equals(content), 'downloaded bytes equal uploaded bytes');
    assert.equal(dl.headers['content-length'], String(content.length));
    assert.equal(dl.headers['x-content-sha256'], sha(content));
    assert.match(String(dl.headers['content-disposition']), /filename\*=UTF-8''report%20final\.pdf/);
  });

  test('edge sizes: empty, exactly one chunk, one chunk plus one byte', async () => {
    for (const [size, chunks] of [[0, 0], [1024, 1], [1025, 2]] as const) {
      const content = randomBytes(size);
      const res = await upload(content);
      assert.equal(res.statusCode, 201, `size ${size}: ${res.body}`);
      assert.equal(res.json().data.chunks, chunks, `size ${size}`);
      const dl = await app.inject({ method: 'GET', url: `/files/${res.json().data.file_id}/download`, headers: as() });
      assert.equal(dl.statusCode, 200);
      assert.ok(dl.rawPayload.equals(content), `size ${size} round-trips`);
    }
  });

  test('over MAX_UPLOAD_BYTES is 413 and the attempt is marked FAILED', async () => {
    const res = await upload(randomBytes(20_000));
    assert.equal(res.statusCode, 413);
    assert.equal(res.json().error.code, 'PAYLOAD_TOO_LARGE');
    const row = await pool.query("SELECT status FROM files ORDER BY id DESC LIMIT 1");
    assert.equal(row.rows[0].status, 'FAILED');
  });
});

describe('access control', () => {
  test('missing or invalid token is 401; another user cannot see, download or delete', async () => {
    const id = (await upload(randomBytes(100))).json().data.file_id;
    assert.equal((await app.inject({ method: 'GET', url: '/files' })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/files', headers: as('token-forged-9') })).statusCode, 401);
    for (const [method, url] of [['GET', `/files/${id}`], ['GET', `/files/${id}/download`], ['DELETE', `/files/${id}`]] as const) {
      const res = await app.inject({ method, url, headers: as('token-user-2') });
      assert.equal(res.statusCode, 404, `${method} ${url} must not reveal another user's file`);
    }
    const list = (await app.inject({ method: 'GET', url: '/files', headers: as('token-user-2') })).json().data.files;
    assert.ok(!list.some((f: { file_id: number }) => f.file_id === id));
    const internal = await app.inject({ method: 'GET', url: '/internal/chunks', headers: as() });
    assert.equal(internal.statusCode, 403, 'X01 is internal only');
  });
});

describe('read path faults', () => {
  test('corrupt preferred replica: verified fallback returns correct bytes and requests an integrity scan', async () => {
    const content = fixture();
    const id = (await upload(content)).json().data.file_id;
    const man = (await app.inject({ method: 'GET', url: `/files/${id}`, headers: as() })).json().data;
    const c0 = man.chunk_list[0];
    world.corrupt.add(`${c0.replicas[0]}:${c0.chunk_id}`); // the first replica tried
    const dl = await app.inject({ method: 'GET', url: `/files/${id}/download`, headers: as() });
    assert.equal(dl.statusCode, 200);
    assert.ok(dl.rawPayload.equals(content));
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(world.integrityRequests, [{ file_id: id }]);
    const text = (await app.inject({ method: 'GET', url: '/metrics' })).body;
    assert.ok((metricValue(text, 'strata_read_fallbacks_total', { reason: 'BAD_DIGEST' }) ?? 0) >= 1);
  });

  test('one node DOWN: every chunk still downloads from its other replica', async () => {
    const content = fixture();
    const id = (await upload(content)).json().data.file_id;
    world.status.set('storage-2', 'DOWN');
    svc.membership.invalidate();
    const dl = await app.inject({ method: 'GET', url: `/files/${id}/download`, headers: as() });
    assert.equal(dl.statusCode, 200);
    assert.ok(dl.rawPayload.equals(content));
    await svc.refreshGauges();
    const text = (await app.inject({ method: 'GET', url: '/metrics' })).body;
    assert.ok((metricValue(text, 'strata_under_replicated_chunks') ?? 0) >= 4, 'chunks with a copy on storage-2 are under-replicated');
  });

  test('both replicas of the first chunk unreachable: clean 503 NO_READABLE_REPLICA envelope', async () => {
    const id = (await upload(randomBytes(500))).json().data.file_id; // chunk 0 -> storage-0, storage-1
    world.status.set('storage-0', 'DOWN');
    world.status.set('storage-1', 'DOWN');
    svc.membership.invalidate();
    const dl = await app.inject({ method: 'GET', url: `/files/${id}/download`, headers: as() });
    assert.equal(dl.statusCode, 503);
    assert.equal(dl.json().error.code, 'NO_READABLE_REPLICA');
  });
});

describe('write path faults and idempotency', () => {
  test('a node failing writes gives 503 REPLICATION_INCOMPLETE, FAILED file, cleanup queued; same key may retry', async () => {
    world.failPut.add('storage-1');
    const content = randomBytes(300);
    const headers = { 'idempotency-key': 'retry-key-001', 'x-content-sha256': sha(content) };
    const res = await upload(content, { headers });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error.code, 'REPLICATION_INCOMPLETE');
    const failed = (await pool.query("SELECT id, status FROM files ORDER BY id DESC LIMIT 1")).rows[0];
    assert.equal(failed.status, 'FAILED');
    const cleanup = await pool.query("SELECT reason FROM cleanup_queue q JOIN chunks c ON c.id = q.chunk_id WHERE c.file_id = $1", [failed.id]);
    assert.ok(cleanup.rows.length >= 1 && cleanup.rows.every((r) => r.reason === 'UPLOAD_FAILED'));

    world.failPut.clear();
    const retry = await upload(content, { headers });
    assert.equal(retry.statusCode, 201, 'a failed attempt released its key');
  });

  test('replay returns the same file; different content under the key is 422; key needs a hash', async () => {
    const content = randomBytes(2000);
    const headers = { 'idempotency-key': 'idem-key-0002', 'x-content-sha256': sha(content) };
    const first = await upload(content, { headers });
    assert.equal(first.statusCode, 201);
    const replay = await upload(content, { headers });
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json().data.file_id, first.json().data.file_id);
    const other = randomBytes(2000);
    const reused = await upload(other, { headers: { 'idempotency-key': 'idem-key-0002', 'x-content-sha256': sha(other) } });
    assert.equal(reused.statusCode, 422);
    assert.equal(reused.json().error.code, 'IDEMPOTENCY_KEY_REUSED');
    const noHash = await upload(content, { headers: { 'idempotency-key': 'idem-key-0003' } });
    assert.equal(noHash.statusCode, 400);
    const lie = await upload(content, { headers: { 'x-content-sha256': sha(other) } });
    assert.equal(lie.statusCode, 422);
    assert.equal(lie.json().error.code, 'CONTENT_HASH_MISMATCH');
  });
});

describe('delete and cleanup', () => {
  test('delete tombstones at once (202), cleanup removes copies, repeat delete is 200', async () => {
    const id = (await upload(fixture())).json().data.file_id;
    const before = [...world.objects.values()].reduce((n, s) => n + s.size, 0);
    assert.equal(before, 12);
    const del = await app.inject({ method: 'DELETE', url: `/files/${id}`, headers: as() });
    assert.equal(del.statusCode, 202);
    assert.equal(del.json().data.status, 'DELETED');
    assert.equal((await app.inject({ method: 'GET', url: `/files/${id}`, headers: as() })).statusCode, 404);
    // The queue also holds jobs from earlier tests; drain it (20 jobs per pass).
    let passes = 0;
    while ((await svc.cleanupOnce()) > 0 && passes < 10) passes++;
    const left = await pool.query(
      "SELECT count(*)::int AS n FROM cleanup_queue q JOIN chunks c ON c.id = q.chunk_id WHERE c.file_id = $1 AND q.status = 'PENDING'", [id],
    );
    assert.equal(left.rows[0].n, 0, 'every cleanup job of this file is done');
    assert.equal([...world.objects.values()].reduce((n, s) => n + s.size, 0), 0, 'every physical copy removed');
    const again = await app.inject({ method: 'DELETE', url: `/files/${id}`, headers: as() });
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().data.cleanup_pending, 0);
  });
});

describe('replica updates and X01 reverse lookup (Replication only)', () => {
  test('conditional PUT: version check, replay, hash guard, REPLACED cleanup, deleted file', async () => {
    const id = (await upload(randomBytes(500))).json().data.file_id;
    const chunk = (await app.inject({ method: 'GET', url: `/files/${id}`, headers: as() })).json().data.chunk_list[0];
    const url = `/chunks/${chunk.chunk_id}/replicas`;
    const put = (payload: object, headers: Record<string, string> = replCaller) => app.inject({ method: 'PUT', url, headers, payload });

    assert.equal((await put({ expected_version: 1, replicas: ['storage-0', 'storage-2'] }, as())).statusCode, 403);
    const stale = await put({ expected_version: 9, replicas: ['storage-0', 'storage-2'] });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'STALE_VERSION');
    const bad = await put({ expected_version: 1, replicas: ['storage-0', 'storage-2'], hash: 'f'.repeat(64) });
    assert.equal(bad.json().error.code, 'HASH_MISMATCH');
    const okRes = await put({ expected_version: 1, replicas: ['storage-0', 'storage-2'], hash: chunk.hash });
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.json().data.version, 2);
    const replay = await put({ expected_version: 1, replicas: ['storage-2', 'storage-0'] });
    assert.equal(replay.statusCode, 200, 'a retried commit of the same set is a replay, not a conflict');
    const q = await pool.query("SELECT node_id, reason FROM cleanup_queue WHERE chunk_id = $1", [chunk.chunk_id]);
    assert.deepEqual(q.rows, [{ node_id: 'storage-1', reason: 'REPLACED' }]);
    const dup = await put({ expected_version: 2, replicas: ['storage-0', 'storage-0'] });
    assert.equal(dup.statusCode, 400);

    await app.inject({ method: 'DELETE', url: `/files/${id}`, headers: as() });
    const late = await put({ expected_version: 2, replicas: ['storage-0', 'storage-1'] });
    assert.equal(late.statusCode, 409);
    assert.equal(late.json().error.code, 'FILE_NOT_AVAILABLE');
  });

  // Race (M4): a copy removed from the set is queued for physical cleanup. A repair that re-adds the
  // same node writes the bytes again and commits. The cleanup must never delete a copy that the
  // catalog references, whichever side wins, and no transaction may span the REST delete.
  async function replacedCopy() {
    const id = (await upload(randomBytes(700))).json().data.file_id;
    const chunk = (await app.inject({ method: 'GET', url: `/files/${id}`, headers: as() })).json().data.chunk_list[0];
    const url = `/chunks/${chunk.chunk_id}/replicas`;
    const put = (payload: object) => app.inject({ method: 'PUT', url, headers: replCaller, payload });
    const view = async () => (await app.inject({ method: 'GET', url, headers: replCaller })).json().data;
    const v1 = await view();
    const keep = v1.replicas.map((r: { node_id: string }) => r.node_id).sort();
    const dropped = keep[1] as string;
    const other = NODES.find((n) => !keep.includes(n))!;
    assert.equal((await put({ expected_version: 1, replicas: [keep[0], other] })).statusCode, 200);
    // Copy the bytes to the newly added node, as a repair would have done before committing.
    world.objects.get(other)!.set(chunk.chunk_id, world.objects.get(keep[0])!.get(chunk.chunk_id)!);
    // Only this chunk's job is due, so cleanupOnce works on exactly the job under test.
    await pool.query("UPDATE cleanup_queue SET next_run_at = now() + interval '1 hour' WHERE status = 'PENDING' AND chunk_id <> $1", [chunk.chunk_id]);
    return { chunk, put, view, dropped, survivor: keep[0] as string, other };
  }
  const gateDeletes = () => {
    let started!: () => void;
    let release!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    world.deleteGate = { started, release: new Promise<void>((r) => (release = r)) };
    return { startedP, release };
  };

  test('race: a delete in flight fences a commit that re-adds that node (409 CLEANUP_IN_PROGRESS)', async () => {
    const { chunk, put, view, dropped, survivor, other } = await replacedCopy();
    const v2 = (await view()).version;
    const gate = gateDeletes();
    const cleaning = svc.cleanupOnce();
    await gate.startedP; // the cleanup has decided the copy is unreferenced and its DELETE is on the wire
    // The repair rewrote the dropped node and now commits it back into the set.
    world.objects.get(dropped)!.set(chunk.chunk_id, world.objects.get(survivor)!.get(chunk.chunk_id)!);
    const commit = await put({ expected_version: v2, replicas: [survivor, other, dropped].sort() });
    assert.equal(commit.statusCode, 409, 'a commit racing an in-flight delete of the same copy must not succeed');
    assert.equal(commit.json().error.code, 'CLEANUP_IN_PROGRESS');
    gate.release();
    assert.equal(await cleaning, 1);
    assert.equal(world.objects.get(dropped)!.has(chunk.chunk_id), false, 'the queued copy was removed');
    assert.deepEqual((await view()).replicas.map((r: { node_id: string }) => r.node_id).sort(), [survivor, other].sort());
  });

  test('race: a delete that finishes between the repair write and its commit makes the commit stale', async () => {
    const { chunk, put, view, dropped, survivor, other } = await replacedCopy();
    const v2 = (await view()).version; // the repair read the set before writing
    world.objects.get(dropped)!.set(chunk.chunk_id, world.objects.get(survivor)!.get(chunk.chunk_id)!);
    assert.equal(await svc.cleanupOnce(), 1); // ...and the cleanup deleted that fresh copy meanwhile
    const commit = await put({ expected_version: v2, replicas: [survivor, other, dropped].sort() });
    assert.equal(commit.statusCode, 409, 'committing a location whose bytes were just deleted must fail');
    assert.equal(commit.json().error.code, 'STALE_VERSION');
    // Correct retry: re-read, rewrite, commit. The cleanup then leaves the referenced copy alone.
    const v3 = (await view()).version;
    world.objects.get(dropped)!.set(chunk.chunk_id, world.objects.get(survivor)!.get(chunk.chunk_id)!);
    assert.equal((await put({ expected_version: v3, replicas: [survivor, other, dropped].sort() })).statusCode, 200);
    await pool.query("UPDATE cleanup_queue SET status = 'PENDING', next_run_at = now() WHERE chunk_id = $1", [chunk.chunk_id]);
    await svc.cleanupOnce();
    assert.equal(world.objects.get(dropped)!.has(chunk.chunk_id), true, 'a referenced copy is never deleted');
  });

  test('race: a delete with an unknown outcome (connection reset) keeps fencing and makes older reads stale', async () => {
    const { chunk, put, view, dropped, survivor, other } = await replacedCopy();
    const v2 = (await view()).version;
    world.resetDeletes.add(dropped);
    assert.equal(await svc.cleanupOnce(), 0, 'not counted as done');
    const job = (await pool.query("SELECT status FROM cleanup_queue WHERE chunk_id = $1 AND node_id = $2", [chunk.chunk_id, dropped])).rows[0];
    assert.equal(job.status, 'CLAIMED', 'the claim is kept until its lease expires; the delete may still land');
    world.objects.get(dropped)!.set(chunk.chunk_id, world.objects.get(survivor)!.get(chunk.chunk_id)!);
    const stale = await put({ expected_version: v2, replicas: [survivor, other, dropped].sort() });
    assert.equal(stale.json().error.code, 'STALE_VERSION', 'an uncertain delete invalidates earlier reads of the set');
    const fresh = await put({ expected_version: (await view()).version, replicas: [survivor, other, dropped].sort() });
    assert.equal(fresh.statusCode, 409);
    assert.equal(fresh.json().error.code, 'CLEANUP_IN_PROGRESS', 'and the kept claim still fences a fresh re-add');
    // Lease expiry: any worker re-claims and repeats the idempotent delete.
    world.resetDeletes.clear();
    await pool.query("UPDATE cleanup_queue SET claim_until = now() - interval '1 second' WHERE chunk_id = $1 AND status = 'CLAIMED'", [chunk.chunk_id]);
    assert.equal(await svc.cleanupOnce(), 1);
  });

  test('race: a commit that wins first makes the queued cleanup a no-op', async () => {
    const { chunk, put, view, dropped, survivor, other } = await replacedCopy();
    world.objects.get(dropped)!.set(chunk.chunk_id, world.objects.get(survivor)!.get(chunk.chunk_id)!);
    assert.equal((await put({ expected_version: (await view()).version, replicas: [survivor, other, dropped].sort() })).statusCode, 200);
    const gate = gateDeletes();
    let deleted = false;
    void gate.startedP.then(() => (deleted = true));
    await svc.cleanupOnce();
    gate.release();
    assert.equal(deleted, false, 'no DELETE is sent for a copy that is referenced again');
    assert.equal(world.objects.get(dropped)!.has(chunk.chunk_id), true);
  });

  test('reverse lookup by node pages with a high-water mark', async () => {
    const id = (await upload(fixture())).json().data.file_id;
    const get = async (qs: string) => (await app.inject({ method: 'GET', url: `/internal/chunks?${qs}`, headers: replCaller })).json().data;
    const byNode = await get(`node_id=storage-1&file_id=${id}&limit=500`);
    assert.equal(byNode.items.length, 4);
    assert.ok(byNode.items.every((c: { replicas: string[] }) => c.replicas.includes('storage-1')));
    const page1 = await get(`node_id=storage-1&file_id=${id}&limit=3`);
    assert.equal(page1.items.length, 3);
    assert.equal(page1.next_cursor, page1.items[2].chunk_id);
    await upload(fixture()); // new chunks after the scan started
    const page2 = await get(`node_id=storage-1&file_id=${id}&limit=3&after_id=${page1.next_cursor}&through_id=${page1.through_id}`);
    assert.equal(page2.items.length, 1);
    assert.equal(page2.next_cursor, null);
  });
});

describe('transfer capacity (resource limit)', () => {
  test('at MAX_CONCURRENT_TRANSFERS a further upload or download gets 503 BUSY with Retry-After; the slot is freed after', async () => {
    const small = await buildApp({ ...cfg, maxConcurrentTransfers: 1 }, pool, state);
    try {
      const existing = (await upload(randomBytes(100))).json().data.file_id as number;
      let started!: () => void;
      const reached = new Promise<void>((r) => (started = r));
      let release!: () => void;
      world.putGate = { started, release: new Promise<void>((r) => (release = r)) };
      const injectUpload = (content: Buffer) => {
        const mp = multipart(content);
        return small.app.inject({ method: 'POST', url: '/files', payload: mp.payload, headers: { ...mp.headers, ...as() } });
      };
      const first = injectUpload(randomBytes(100));
      await reached; // the first upload holds the only slot
      const second = await injectUpload(randomBytes(100));
      assert.equal(second.statusCode, 503, second.body);
      assert.equal(second.json().error.code, 'BUSY');
      assert.equal(second.headers['retry-after'], '1');
      const dl = await small.app.inject({ method: 'GET', url: `/files/${existing}/download`, headers: as() });
      assert.equal(dl.statusCode, 503);
      assert.equal(dl.json().error.code, 'BUSY');
      world.putGate = null;
      release();
      assert.equal((await first).statusCode, 201);
      assert.equal((await injectUpload(randomBytes(100))).statusCode, 201, 'slot released after a completed upload');
      const ok = await small.app.inject({ method: 'GET', url: `/files/${existing}/download`, headers: as() });
      assert.equal(ok.statusCode, 200);
      assert.equal((await injectUpload(randomBytes(100))).statusCode, 201, 'slot released after a completed download');
    } finally {
      world.putGate = null;
      await small.app.close();
    }
  });
});

describe('transfer fairness and stall protection', () => {
  const hold = () => {
    let started!: () => void;
    const reached = new Promise<void>((r) => (started = r));
    let release!: () => void;
    world.putGate = { started, release: new Promise<void>((r) => (release = r)) };
    return { reached, release: () => { world.putGate = null; release(); } };
  };

  test('one user cannot take more than MAX_TRANSFERS_PER_USER slots; another user still gets in', async () => {
    const small = await buildApp({ ...cfg, maxConcurrentTransfers: 4, maxTransfersPerUser: 1 }, pool, state);
    const up = (token: string) => {
      const mp = multipart(randomBytes(100));
      return small.app.inject({ method: 'POST', url: '/files', payload: mp.payload, headers: { ...mp.headers, ...as(token) } });
    };
    try {
      const gate = hold();
      const first = up('token-user-1');
      await gate.reached;
      const again = await within(up('token-user-1'), 3000, 'a second upload by the same user was admitted');
      assert.equal(again.statusCode, 503, again.body);
      assert.equal(again.json().error.code, 'BUSY');
      assert.equal(again.json().error.details.scope, 'user');
      const other = up('token-user-2'); // admitted: it waits on the same held storage PUT
      gate.release();
      assert.equal((await first).statusCode, 201);
      assert.equal((await other).statusCode, 201, 'another user was not starved');
    } finally {
      world.putGate = null;
      await small.app.close();
    }
  });

  test('a stalled upload is disconnected after the idle timeout and its slot is released', async () => {
    const small = await buildApp({ ...cfg, maxConcurrentTransfers: 1, idleTimeoutMs: 1000 }, pool, state);
    let sock: ReturnType<typeof connect> | undefined;
    try {
      await small.app.listen({ port: 0, host: '127.0.0.1' });
      const port = (small.app.server.address() as { port: number }).port;
      const boundary = '----stall';
      const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="slow.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`;
      sock = connect(port, '127.0.0.1');
      const closed = new Promise<number>((resolve) => {
        const t0 = Date.now();
        sock!.on('close', () => resolve(Date.now() - t0));
      });
      sock.on('error', () => undefined);
      sock.write(
        `POST /files HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer token-user-1\r\n` +
        `Content-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: 100000\r\n\r\n${head}partial`,
      );
      // The stalled upload holds the only slot: a second upload is refused.
      await new Promise((r) => setTimeout(r, 300));
      const mp = multipart(randomBytes(100));
      const during = await small.app.inject({ method: 'POST', url: '/files', payload: mp.payload, headers: { ...mp.headers, ...as() } });
      assert.equal(during.statusCode, 503, 'slot held by the stalled upload');
      const after = await Promise.race([closed, new Promise<number>((_, rej) => setTimeout(() => rej(new Error('stalled socket was never closed')), 8000))]);
      assert.ok(after < 8000);
      await waitFor(async () => {
        const m2 = multipart(randomBytes(100));
        const r = await small.app.inject({ method: 'POST', url: '/files', payload: m2.payload, headers: { ...m2.headers, ...as() } });
        return r.statusCode === 201;
      }, 3000);
    } finally {
      sock?.destroy();
      await small.app.close();
    }
  });
});

describe('transfer deadline', () => {
  test('a slow-trickle upload that never goes idle is cut off at MAX_TRANSFER_MS and its slot is released', async () => {
    const small = await buildApp({ ...cfg, maxConcurrentTransfers: 1, idleTimeoutMs: 30_000, maxTransferMs: 1500 }, pool, state);
    let sock: ReturnType<typeof connect> | undefined;
    let trickle: NodeJS.Timeout | undefined;
    try {
      await small.app.listen({ port: 0, host: '127.0.0.1' });
      const port = (small.app.server.address() as { port: number }).port;
      const boundary = '----trickle';
      const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="slow.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`;
      sock = connect(port, '127.0.0.1');
      sock.on('error', () => undefined);
      const t0 = Date.now();
      const closed = new Promise<number>((resolve) => sock!.on('close', () => resolve(Date.now() - t0)));
      sock.write(
        `POST /files HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer token-user-1\r\n` +
        `Content-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: 100000\r\n\r\n${head}`,
      );
      trickle = setInterval(() => sock!.writable && sock!.write('x'), 200); // never idle for long
      const elapsed = await within(closed, 8000, 'trickling upload was never cut off');
      assert.ok(elapsed >= 1000, `cut off too early (${elapsed} ms)`);
      await waitFor(async () => {
        const m2 = multipart(randomBytes(100));
        const r = await small.app.inject({ method: 'POST', url: '/files', payload: m2.payload, headers: { ...m2.headers, ...as() } });
        return r.statusCode === 201;
      }, 3000);
    } finally {
      clearInterval(trickle);
      sock?.destroy();
      await small.app.close();
    }
  });
});

async function waitFor(fn: () => Promise<boolean>, ms: number) {
  const until = Date.now() + ms;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > until) throw new Error(`condition not met within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} (no answer within ${ms} ms)`)), ms))]);
}
