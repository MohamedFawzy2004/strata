// End-to-end flow over real HTTP against the running local profile (5 services, 3 Storage nodes,
// 4 private PostgreSQL databases). Uses the offline fixture: 5,242,897 bytes, 6 chunks.
// Run: node scripts/dev-up.mjs   then   node --test --test-concurrency=1 "tests/integration/**/*.test.ts"
import { before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { expectedChunks, FIXTURE_BYTES, FIXTURE_SHA256, fixtureBytes, placementOf } from '../support/fixture.ts';
import { asMetadata, asStorage, download, json, newUser, operator, post, requireProfile, upload, URLS, waitUntil } from '../support/live.ts';

const sample = fixtureBytes();
const expected = expectedChunks(sample);
let alice: Awaited<ReturnType<typeof newUser>>;
let bob: Awaited<ReturnType<typeof newUser>>;
let fileId: number;

before(async () => {
  await requireProfile();
  alice = await newUser('alice');
  bob = await newUser('bob');
});

describe('auth (B01-B04)', () => {
  test('register and login issue tokens; verify accepts them; refresh rotates once', async () => {
    assert.equal(alice.reg.token_type, 'Bearer');
    const verify = await json(`${URLS.auth}/auth/verify`, { headers: alice.auth });
    assert.equal(verify.status, 200);
    assert.equal(verify.body.data.user_id, alice.login.user_id);
    const r1 = await post(`${URLS.auth}/auth/refresh`, { refresh_token: alice.login.refresh_token });
    assert.equal(r1.status, 200);
    const replay = await post(`${URLS.auth}/auth/refresh`, { refresh_token: alice.login.refresh_token });
    assert.equal(replay.status, 401);
    assert.equal(replay.body.error.code, 'REFRESH_REUSED');
    const dup = await post(`${URLS.auth}/auth/register`, { name: 'x', email: alice.email.toUpperCase(), password: 'Fixture123' });
    assert.equal(dup.status, 409);
    const bad = await post(`${URLS.auth}/auth/login`, { email: alice.email, password: 'Wrong12345' });
    assert.equal(bad.status, 401);
  });
});

describe('membership (B18-B20)', () => {
  test('three Storage nodes registered themselves and are UP with fresh heartbeats', async () => {
    const res = await json(`${URLS.registry}/nodes?status=UP`, { headers: operator() });
    assert.equal(res.status, 200);
    const ids = res.body.data.nodes.map((n: { id: string }) => n.id).sort();
    assert.deepEqual(ids, ['storage-0', 'storage-1', 'storage-2']);
    const anon = await json(`${URLS.registry}/nodes?status=UP`);
    assert.equal(anon.status, 403);
  });
});

describe('heartbeat fencing (B19)', () => {
  test('a stale epoch or a repeated sequence cannot advance last_seen', async () => {
    const node = async () => (await json(`${URLS.registry}/nodes?status=ALL`, { headers: operator() })).body.data.nodes.find((n: { id: string }) => n.id === 'storage-0');
    const before = await node();
    const stale = await post(`${URLS.registry}/nodes/storage-0/heartbeat`, { epoch: before.epoch - 1 || 1, seq: 999_999, boot_id: '00000000-0000-4000-8000-000000000000' }, asStorage());
    assert.equal(stale.status, 409);
    assert.ok(['STALE_EPOCH', 'STALE_SEQUENCE'].includes(stale.body.error.code), stale.body.error.code);
    const wrongCaller = await post(`${URLS.registry}/nodes/storage-0/heartbeat`, { epoch: before.epoch, seq: 1, boot_id: '00000000-0000-4000-8000-000000000000' }, asMetadata());
    assert.equal(wrongCaller.status, 403);
    const afterNode = await node();
    assert.ok(Date.parse(afterNode.last_seen) - Date.parse(before.last_seen) < 6000, 'only the real node advanced it (on its 5 s schedule)');
  });
});

describe('fixture upload, manifest and download (B05-B08, B21)', () => {
  test('upload: 201 AVAILABLE, 6 chunks, the fixture SHA-256', async () => {
    const res = await upload(sample, 'strata-fixture.bin', alice.auth);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const d = res.body.data;
    assert.equal(d.status, 'AVAILABLE');
    assert.equal(d.size, FIXTURE_BYTES);
    assert.equal(d.chunks, 6);
    assert.equal(d.replication_factor, 2);
    assert.equal(d.sha256, FIXTURE_SHA256);
    fileId = d.file_id;
  });

  test('manifest: chunk hashes match the oracle; placement (chunk_id, chunk_id+1 mod 3); 12 locations', async () => {
    const res = await json(`${URLS.metadata}/files/${fileId}`, { headers: alice.auth });
    assert.equal(res.status, 200);
    const list = res.body.data.chunk_list as Array<{ chunk_id: number; chunk_no: number; size: number; hash: string; replicas: string[] }>;
    assert.equal(list.length, 6);
    const perNode: Record<string, number> = {};
    const wantPerNode: Record<string, number> = {};
    for (const [i, c] of list.entries()) {
      assert.equal(c.chunk_no, i);
      assert.equal(c.size, expected[i]!.bytes);
      assert.equal(c.hash, expected[i]!.sha256, `chunk ${i} hash`);
      assert.deepEqual([...c.replicas].sort(), placementOf(c.chunk_id), `chunk ${i} (id ${c.chunk_id}) placement`);
      for (const r of c.replicas) perNode[r] = (perNode[r] ?? 0) + 1;
      for (const r of placementOf(c.chunk_id)) wantPerNode[r] = (wantPerNode[r] ?? 0) + 1;
    }
    assert.equal(Object.values(perNode).reduce((a, b) => a + b, 0), 12);
    assert.deepEqual(perNode, wantPerNode);
    assert.equal(Object.keys(perNode).length, 3, 'the file uses all three nodes');
  });

  test('every replica physically holds the verified bytes on its node', async () => {
    const list = (await json(`${URLS.metadata}/files/${fileId}`, { headers: alice.auth })).body.data.chunk_list;
    for (const c of list) {
      for (const node of c.replicas as string[]) {
        const res = await fetch(`${URLS.storage[Number(node.split('-')[1])]}/objects/${c.chunk_id}`, { headers: asMetadata() });
        const bytes = Buffer.from(await res.arrayBuffer());
        assert.equal(res.status, 200);
        assert.equal(createHash('sha256').update(bytes).digest('hex'), c.hash, `${node} chunk ${c.chunk_no}`);
      }
    }
  });

  test('download is byte-identical to the fixture', async () => {
    const dl = await download(fileId, alice.auth);
    assert.equal(dl.status, 200);
    assert.equal(dl.bytes.length, FIXTURE_BYTES);
    assert.ok(dl.bytes.equals(sample), 'downloaded bytes equal the fixture');
    assert.equal(dl.headers.get('x-content-sha256'), FIXTURE_SHA256);
    assert.equal(dl.headers.get('content-length'), String(FIXTURE_BYTES));
  });

  test('list shows the file to its owner only', async () => {
    const mine = await json(`${URLS.metadata}/files`, { headers: alice.auth });
    assert.ok(mine.body.data.files.some((f: { file_id: number }) => f.file_id === fileId));
    const theirs = await json(`${URLS.metadata}/files`, { headers: bob.auth });
    assert.ok(!theirs.body.data.files.some((f: { file_id: number }) => f.file_id === fileId));
  });
});

describe('isolation and replica views (B10)', () => {
  test('another user gets 404 everywhere; no token is 401', async () => {
    for (const path of [`/files/${fileId}`, `/files/${fileId}/download`]) {
      assert.equal((await json(`${URLS.metadata}${path}`, { headers: bob.auth })).status, 404, path);
    }
    assert.equal((await json(`${URLS.metadata}/files/${fileId}`, { method: 'DELETE', headers: bob.auth })).status, 404);
    assert.equal((await json(`${URLS.metadata}/files`)).status, 401);
    const chunkId = (await json(`${URLS.metadata}/files/${fileId}`, { headers: alice.auth })).body.data.chunk_list[0].chunk_id;
    const own = await json(`${URLS.metadata}/chunks/${chunkId}/replicas`, { headers: alice.auth });
    assert.equal(own.status, 200);
    assert.equal(own.body.data.replicas.length, 2);
    assert.ok(!JSON.stringify(own.body).includes('http'), 'users see node IDs only, never private node URLs');
    assert.equal((await json(`${URLS.metadata}/chunks/${chunkId}/replicas`, { headers: bob.auth })).status, 404);
  });
});

describe('storage objects and chaos (B12-B17)', () => {
  const id = 9_000_000_000_000 + Math.floor(Math.random() * 1e9);
  const bytes = Buffer.from('direct storage check');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const obj = `${URLS.storage[1]}/objects/${id}`;

  test('PUT/GET/DELETE an object with the internal identity; anonymous is refused', async () => {
    const put = await json(obj, { method: 'PUT', headers: { ...asMetadata(), 'content-type': 'application/octet-stream', 'x-chunk-sha256': digest }, body: bytes });
    assert.equal(put.status, 201);
    const again = await json(obj, { method: 'PUT', headers: { ...asMetadata(), 'content-type': 'application/octet-stream', 'x-chunk-sha256': digest }, body: bytes });
    assert.equal(again.status, 200, 'idempotent re-PUT');
    const got = await fetch(obj, { headers: asMetadata() });
    assert.equal(got.headers.get('x-chunk-sha256'), digest);
    assert.equal(got.headers.get('x-chunk-size'), String(bytes.length));
    assert.ok(Buffer.from(await got.arrayBuffer()).equals(bytes));
    const conflict = await json(obj, { method: 'PUT', headers: { ...asMetadata(), 'content-type': 'application/octet-stream', 'x-chunk-sha256': createHash('sha256').update('other').digest('hex') }, body: Buffer.from('other') });
    assert.equal(conflict.status, 409, 'same ID with a conflicting digest');
    assert.equal((await fetch(obj)).status, 403);
    assert.equal((await json(obj, { method: 'DELETE', headers: asMetadata() })).status, 200);
    assert.equal((await fetch(obj, { headers: asMetadata() })).status, 404);
  });

  test('operator chaos: latency is felt, error-rate 1 returns 503 CHAOS_INJECTED, reset clears it', async () => {
    const base = URLS.storage[1];
    assert.equal((await post(`${base}/chaos/latency`, { ms: 300, ttl_s: 30 })).status, 403, 'operator credential required');
    assert.equal((await post(`${base}/chaos/latency`, { ms: 300, ttl_s: 30 }, operator())).status, 200);
    const t0 = performance.now();
    await fetch(`${base}/objects/1`, { headers: asMetadata() });
    assert.ok(performance.now() - t0 >= 290, 'latency rule applied to /objects');
    assert.equal((await post(`${base}/chaos/error-rate`, { probability: 1, ttl_s: 30 }, operator())).status, 200);
    const failed = await json(`${base}/objects/1`, { headers: asMetadata() });
    assert.equal(failed.status, 503);
    assert.equal(failed.body.error.code, 'CHAOS_INJECTED');
    const other = await json(`${URLS.storage[0]}/objects/1`, { headers: asMetadata() });
    assert.notEqual(other.status, 503, 'rules apply to the targeted node only');
    assert.equal((await post(`${base}/chaos/error-rate`, { probability: 1.5, ttl_s: 30 }, operator())).status, 400, 'probability outside [0,1]');
    assert.equal((await json(`${base}/health`)).status, 200, 'chaos never touches health');
    assert.equal((await json(`${base}/chaos`, { method: 'DELETE', headers: operator() })).status, 200);
    const healed = await json(`${base}/objects/1`, { headers: asMetadata() });
    assert.notEqual(healed.status, 503);
  });
});

describe('no readable replica (B08 negative)', () => {
  test('both replicas failing gives a controlled 503 before any bytes are sent', async () => {
    const res = await upload(Buffer.from('one chunk, two replicas'), 'one.txt', alice.auth);
    const id = res.body.data.file_id;
    // fail exactly the two nodes that hold this chunk (placement depends on its chunk_id)
    const man = await json(`${URLS.metadata}/files/${id}`, { headers: alice.auth });
    const holders = (man.body.data.chunk_list[0].replicas as string[]).map((n) => Number(n.slice('storage-'.length)));
    assert.equal(holders.length, 2);
    for (const i of holders) assert.equal((await post(`${URLS.storage[i]}/chaos/error-rate`, { probability: 1, ttl_s: 30 }, operator())).status, 200);
    try {
      const dl = await json(`${URLS.metadata}/files/${id}/download`, { headers: alice.auth });
      assert.equal(dl.status, 503);
      assert.equal(dl.body.error.code, 'NO_READABLE_REPLICA');
      assert.equal(dl.headers.get('content-type')?.startsWith('application/json'), true, 'an envelope, not a truncated octet stream');
    } finally {
      for (const i of holders) await json(`${URLS.storage[i]}/chaos`, { method: 'DELETE', headers: operator() });
    }
    const healed = await download(id, alice.auth);
    assert.equal(healed.status, 200);
  });
});

describe('integrity and tasks (B23, B24)', () => {
  test('an operator integrity scan of the fixture file finds 12 healthy replicas', async () => {
    const started = await post(`${URLS.replication}/integrity/check`, { file_id: fileId }, operator());
    assert.equal(started.status, 202);
    const scanId = started.body.data.scan_id;
    const scan = await waitUntil('integrity scan DONE', async () => {
      const res = await json(`${URLS.replication}/replication/tasks?limit=5`, { headers: operator() });
      const s = res.body.data.scans.find((x: { id: string }) => x.id === scanId);
      return s?.status === 'DONE' ? s : undefined;
    }, 30_000);
    assert.equal(scan.checked, 12);
    assert.equal(scan.healthy, 12);
    assert.equal(scan.corrupt, 0);
    assert.equal((await json(`${URLS.replication}/replication/tasks`)).status, 403);
    const filtered = await json(`${URLS.replication}/replication/tasks?status=SUCCEEDED&limit=50`, { headers: operator() });
    assert.equal(filtered.status, 200);
    assert.ok(filtered.body.data.tasks.every((t: { status: string }) => t.status === 'SUCCEEDED'));
    assert.ok(!/token|password|secret/i.test(JSON.stringify(filtered.body)), 'no credentials in task listings');
  });
});

describe('delete (B09)', () => {
  test('owner delete tombstones immediately and physical copies are removed by cleanup', async () => {
    const own = await upload(Buffer.from('short-lived file'), 'tmp.txt', alice.auth);
    const id = own.body.data.file_id;
    const chunk = (await json(`${URLS.metadata}/files/${id}`, { headers: alice.auth })).body.data.chunk_list[0];
    const del = await json(`${URLS.metadata}/files/${id}`, { method: 'DELETE', headers: alice.auth });
    assert.ok([200, 202].includes(del.status));
    assert.equal(del.body.data.status, 'DELETED');
    assert.equal((await json(`${URLS.metadata}/files/${id}`, { headers: alice.auth })).status, 404);
    await waitUntil('copies removed', async () => {
      const codes = await Promise.all(chunk.replicas.map((n: string) =>
        fetch(`${URLS.storage[Number(n.split('-')[1])]}/objects/${chunk.chunk_id}`, { headers: asMetadata() }).then((r) => r.status)));
      return codes.every((c) => c === 404);
    }, 20_000);
    const again = await json(`${URLS.metadata}/files/${id}`, { method: 'DELETE', headers: alice.auth });
    assert.equal(again.status, 200);
  });
});
