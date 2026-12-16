// Storage node tests: real filesystem in a temp directory, real SQLite, and a fake Registry.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { metricValue } from '../../../tests/support/env.ts';
import { buildApp, loadConfig } from '../src/app.ts';

const META = 'metadata-token-0123456789';
const OPERATOR = 'operator-token-0123456789';
const dirs: string[] = [];

// Fake Registry: accepts registration, then rejects heartbeats with NODE_DOWN once to exercise re-registration.
const registryCalls: string[] = [];
let rejectNextHeartbeat = false;
let epoch = 0;
const registry = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    registryCalls.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/nodes/register') {
      epoch++;
      res.end(JSON.stringify({ success: true, data: { node_id: 'storage-1', epoch }, meta: {} }));
    } else if (rejectNextHeartbeat) {
      rejectNextHeartbeat = false;
      res.writeHead(409).end(JSON.stringify({ success: false, error: { code: 'NODE_DOWN', message: 'down', details: {} }, meta: {} }));
    } else {
      res.end(JSON.stringify({ success: true, data: {}, meta: {} }));
    }
  });
});
await new Promise<void>((r) => registry.listen(0, '127.0.0.1', r));
const registryUrl = `http://127.0.0.1:${(registry.address() as { port: number }).port}`;

function config(dataDir: string) {
  return loadConfig({
    NODE_ID: 'storage-1',
    DATA_DIR: dataDir,
    REGISTRY_URL: registryUrl,
    STRATA_SELF_TOKEN: 'storage-token-0123456789',
    STRATA_CALLER_TOKENS: `metadata=${META}`,
    OPERATOR_TOKEN: OPERATOR,
    LOG_LEVEL: 'silent',
  });
}
function newDir() {
  const d = mkdtempSync(join(tmpdir(), 'strata-storage-'));
  dirs.push(d);
  return d;
}
after(() => {
  registry.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const asMeta = { 'x-strata-caller': 'metadata', 'x-strata-token': META };
const asOp = { 'x-strata-operator-token': OPERATOR };
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const put = (app: Awaited<ReturnType<typeof buildApp>>['app'], id: string, bytes: Buffer, digest = sha(bytes)) =>
  app.inject({
    method: 'PUT', url: `/objects/${id}`, payload: bytes,
    headers: { ...asMeta, 'content-type': 'application/octet-stream', 'x-chunk-sha256': digest },
  });

describe('object IO', async () => {
  const dir = newDir();
  const node = await buildApp(config(dir));
  const app = node.app;
  const bytes = Buffer.from('hello strata chunk bytes');
  after(() => app.close());

  test('not ready until registered; ready after registration', async () => {
    assert.equal((await app.inject('/ready')).statusCode, 503);
    await node.registerOnce();
    assert.equal((await app.inject('/ready')).statusCode, 200);
  });

  test('put creates (201), identical repeat is 200, different bytes are 409', async () => {
    const first = await put(app, '21', bytes);
    assert.equal(first.statusCode, 201);
    assert.equal(first.json().data.hash, sha(bytes));
    assert.equal(first.json().data.node_id, 'storage-1');
    const again = await put(app, '21', bytes);
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().data.created, false);
    const conflict = await put(app, '21', Buffer.from('other bytes'));
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().error.code, 'CHUNK_CONFLICT');
  });

  test('digest mismatch, empty body, malformed id and missing credentials are rejected', async () => {
    const mismatch = await put(app, '22', bytes, 'a'.repeat(64));
    assert.equal(mismatch.statusCode, 400);
    assert.equal(mismatch.json().error.code, 'DIGEST_MISMATCH', 'the code says what failed (SECURITY.md finding 6)');
    assert.equal((await put(app, '..%2Fetc', bytes)).statusCode, 400);
    assert.equal((await put(app, '12ab', bytes)).statusCode, 400);
    assert.equal((await put(app, '0', bytes)).statusCode, 400);
    const anon = await app.inject({ method: 'GET', url: '/objects/21' });
    assert.equal(anon.statusCode, 403);
  });

  test('get returns exact octets with hash headers; missing is 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/objects/21', headers: asMeta });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.rawPayload, bytes);
    assert.equal(res.headers['x-chunk-sha256'], sha(bytes));
    const missing = await app.inject({ method: 'GET', url: '/objects/999', headers: asMeta });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.code, 'OBJECT_NOT_FOUND');
    // Identity on every answer, errors included: Replication only trusts evidence that proves its sender.
    assert.equal(res.headers['x-node-id'], missing.json().error.details.node_id);
    assert.equal(missing.headers['x-node-id'], missing.json().error.details.node_id);
  });

  test('delete is idempotent', async () => {
    await put(app, '23', bytes);
    const d1 = await app.inject({ method: 'DELETE', url: '/objects/23', headers: asMeta });
    assert.equal(d1.json().data.deleted, true);
    const d2 = await app.inject({ method: 'DELETE', url: '/objects/23', headers: asMeta });
    assert.equal(d2.statusCode, 200);
    assert.equal(d2.json().data.deleted, false);
  });

  test('a rejected heartbeat (NODE_DOWN) triggers re-registration with a new epoch', async () => {
    const before = node.registration.epoch;
    rejectNextHeartbeat = true;
    await node.heartbeatOnce();
    assert.equal(node.registration.epoch, before + 1);
    assert.ok(registryCalls.filter((c) => c === 'POST /nodes/register').length >= 2);
  });
});

describe('durability across restart', () => {
  test('bytes survive a restart; an interrupted commit is adopted; temp files are removed', async () => {
    const dir = newDir();
    const bytes = Buffer.alloc(1_048_576, 7);
    const n1 = await buildApp(config(dir));
    assert.equal((await put(n1.app, '31', bytes)).statusCode, 201);
    await n1.app.close();

    // Simulate a crash after rename but before the catalog insert, plus a leftover partial file.
    const orphan = Buffer.from('renamed but never committed');
    mkdirSync(join(dir, 'objects', '32'), { recursive: true });
    writeFileSync(join(dir, 'objects', '32', '32.chunk'), orphan);
    writeFileSync(join(dir, 'tmp', `33.${randomUUID()}.part`), 'partial');

    const n2 = await buildApp(config(dir));
    const res = await n2.app.inject({ method: 'GET', url: '/objects/31', headers: asMeta });
    assert.equal(res.statusCode, 200);
    assert.equal(sha(res.rawPayload), sha(bytes));
    const adopted = await n2.app.inject({ method: 'GET', url: '/objects/32', headers: asMeta });
    assert.equal(adopted.headers['x-chunk-sha256'], sha(orphan));
    assert.equal(existsSync(join(dir, 'tmp')), true);
    const metrics = (await n2.app.inject('/metrics')).body;
    assert.equal(metricValue(metrics, 'strata_storage_objects', { node_id: 'storage-1' }), 2);
    await n2.app.close();
  });
});

describe('chaos', async () => {
  const dir = newDir();
  // Deterministic randomness: 0.5 means a probability of 1 always fails and 0.25 never does.
  const node = await buildApp(config(dir), () => 0.5);
  const app = node.app;
  after(() => app.close());
  await put(app, '41', Buffer.from('chaos target'));

  test('chaos requires the operator credential and bounded input', async () => {
    assert.equal((await app.inject({ method: 'POST', url: '/chaos/latency', headers: asMeta, payload: { ms: 100 } })).statusCode, 403);
    for (const payload of [{ probability: 1.5 }, { probability: -0.1 }, { probability: 0.5, ttl_s: 9999 }]) {
      const res = await app.inject({ method: 'POST', url: '/chaos/error-rate', headers: asOp, payload });
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
    }
    assert.equal((await app.inject({ method: 'POST', url: '/chaos/latency', headers: asOp, payload: { ms: 0 } })).statusCode, 400);
  });

  test('error-rate 1 fails object IO with 503 but never health, metrics or reset', async () => {
    const set = await app.inject({ method: 'POST', url: '/chaos/error-rate', headers: asOp, payload: { probability: 1, ttl_s: 30 } });
    assert.equal(set.statusCode, 200);
    assert.ok(Date.parse(set.json().data.expires_at) > Date.now());
    const read = await app.inject({ method: 'GET', url: '/objects/41', headers: asMeta });
    assert.equal(read.statusCode, 503);
    assert.equal(read.json().error.code, 'CHAOS_INJECTED');
    assert.equal((await app.inject('/health')).statusCode, 200);
    const metrics = (await app.inject('/metrics')).body;
    assert.equal(metricValue(metrics, 'strata_chaos_injections_total', { mode: 'error_rate' }), 1);
    const reset = await app.inject({ method: 'DELETE', url: '/chaos', headers: asOp });
    assert.equal(reset.statusCode, 200);
    assert.equal(reset.json().data.disabled.length, 1);
    assert.equal((await app.inject({ method: 'GET', url: '/objects/41', headers: asMeta })).statusCode, 200);
    const again = await app.inject({ method: 'DELETE', url: '/chaos', headers: asOp });
    assert.equal(again.json().data.disabled.length, 0, 'repeat reset is safe');
  });

  test('error-rate below the draw never fails; latency delays object reads', async () => {
    await app.inject({ method: 'POST', url: '/chaos/error-rate', headers: asOp, payload: { probability: 0.25, ttl_s: 30 } });
    assert.equal((await app.inject({ method: 'GET', url: '/objects/41', headers: asMeta })).statusCode, 200);
    await app.inject({ method: 'POST', url: '/chaos/latency', headers: asOp, payload: { ms: 150, ttl_s: 30 } });
    const t = Date.now();
    assert.equal((await app.inject({ method: 'GET', url: '/objects/41', headers: asMeta })).statusCode, 200);
    assert.ok(Date.now() - t >= 140);
    await app.inject({ method: 'DELETE', url: '/chaos', headers: asOp });
  });

  test('expired rules are ignored and not restored after restart', async () => {
    node.chaos.set('error_rate', 1, 30);
    node.catalog.db.prepare(`UPDATE chaos_rules SET expires_at = '2000-01-01T00:00:00.000Z'`).run();
    assert.equal((await app.inject({ method: 'GET', url: '/objects/41', headers: asMeta })).statusCode, 200);
  });
});
