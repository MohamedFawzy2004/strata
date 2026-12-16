// Registry tests: real PostgreSQL, a fake Replication receiver, and DB-time manipulation as the fake clock.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PgState } from '@strata/kit';
import { freshDatabase, metricValue, silentLog } from '../../../tests/support/env.ts';
import { buildApp, loadConfig, MIGRATIONS } from '../src/app.ts';

const STORAGE = 'storage-token-0123456789';
const META = 'metadata-token-0123456789';
const SELF = 'registry-token-0123456789';
const OPERATOR = 'operator-token-0123456789';

// Fake Replication receiver: fails the first N deliveries, then accepts.
const received: Array<Record<string, unknown>> = [];
let failNext = 0;
let receiverDelayMs = 0; // keeps a delivery in flight so a second dispatcher runs meanwhile
const receiver = createServer((req: IncomingMessage, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    assert.equal(req.headers['x-strata-caller'], 'registry');
    if (failNext > 0) {
      failNext--;
      res.writeHead(503).end('{}');
      return;
    }
    received.push(JSON.parse(body));
    if (receiverDelayMs > 0) {
      setTimeout(() => res.writeHead(202, { 'content-type': 'application/json' }).end('{"success":true,"data":{},"meta":{}}'), receiverDelayMs);
      return;
    }
    res.writeHead(202, { 'content-type': 'application/json' }).end('{"success":true,"data":{},"meta":{}}');
  });
});
await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
const receiverPort = (receiver.address() as { port: number }).port;

const db = await freshDatabase('registry', 'unit');
// Each node's derived host resolves to the address its requests come from (inject uses 127.0.0.1);
// s3 does not resolve, like a pod not yet published in the headless Service.
const addresses: Record<string, string[]> = { s0: ['127.0.0.1'], s1: ['127.0.0.1'], s2: ['127.0.0.1'] };
const resolveNode = async (host: string) => addresses[host] ?? Promise.reject(new Error(`getaddrinfo ENOTFOUND ${host}`));
const cfg = loadConfig({
  DATABASE_URL: db.url,
  NODE_URLS: 'storage-0=http://s0:7103,storage-1=http://s1:7103,storage-2=http://s2:7103,storage-3=http://s3:7103',
  REPLICATION_URL: `http://127.0.0.1:${receiverPort}`,
  STRATA_SELF_TOKEN: SELF,
  STRATA_CALLER_TOKENS: `storage=${STORAGE},metadata=${META}`,
  OPERATOR_TOKEN: OPERATOR,
  LOG_LEVEL: 'silent',
});
cfg.resolveNode = resolveNode;
const pool = new pg.Pool({ connectionString: db.url, max: 5 });
const state = new PgState(pool, MIGRATIONS, 7104);
const reg = await buildApp(cfg, pool, state);
const app = reg.app;
const asStorage = { 'x-strata-caller': 'storage', 'x-strata-token': STORAGE };
const asMeta = { 'x-strata-caller': 'metadata', 'x-strata-token': META };

before(async () => state.migrateWithRetry(silentLog));
after(async () => {
  await app.close();
  await pool.end();
  await db.drop();
  receiver.close();
});

async function register(nodeId: string, bootId = randomUUID()) {
  const res = await app.inject({ method: 'POST', url: '/nodes/register', headers: asStorage, payload: { node_id: nodeId, boot_id: bootId } });
  return { res, bootId, epoch: res.json().data?.epoch as number };
}
const beat = (id: string, body: object) => app.inject({ method: 'POST', url: `/nodes/${id}/heartbeat`, headers: asStorage, payload: body });
const ageNode = (id: string, seconds: number) =>
  pool.query(`UPDATE nodes SET last_seen = now() - make_interval(secs => $2) WHERE id = $1`, [id, seconds]);

describe('registration', () => {
  test('three nodes register with derived URLs and epoch 1', async () => {
    for (const id of ['storage-0', 'storage-1', 'storage-2']) {
      const { res } = await register(id);
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().data.epoch, 1);
    }
    const list = await app.inject({ url: '/nodes?status=UP', headers: asMeta });
    assert.equal(list.statusCode, 200);
    const nodes = list.json().data.nodes;
    assert.deepEqual(nodes.map((n: { id: string }) => n.id), ['storage-0', 'storage-1', 'storage-2']);
    assert.equal(nodes[1].base_url, 'http://s1:7103');
  });

  test('unknown ordinal, mismatched URL and wrong caller are rejected', async () => {
    assert.equal((await register('storage-7')).res.statusCode, 403);
    const mismatch = await app.inject({
      method: 'POST', url: '/nodes/register', headers: asStorage,
      payload: { node_id: 'storage-0', boot_id: randomUUID(), base_url: 'http://evil:80' },
    });
    assert.equal(mismatch.json().error.code, 'IDENTITY_MISMATCH');
    const wrongCaller = await app.inject({ method: 'POST', url: '/nodes/register', headers: asMeta, payload: { node_id: 'storage-0', boot_id: randomUUID() } });
    assert.equal(wrongCaller.statusCode, 403);
    const noCreds = await app.inject({ url: '/nodes' });
    assert.equal(noCreds.statusCode, 403);
  });

  // SECURITY.md finding 3: all Storage pods share one caller token, so the token alone cannot tell
  // storage-0 from storage-1. The source address can: each node's derived host resolves to its own pod IP.
  test('a node registers and heartbeats only from the address its own host resolves to', async () => {
    const foreign = '10.244.0.99';
    const spoof = await app.inject({
      method: 'POST', url: '/nodes/register', headers: asStorage, remoteAddress: foreign,
      payload: { node_id: 'storage-1', boot_id: randomUUID() },
    });
    assert.equal(spoof.statusCode, 403);
    assert.equal(spoof.json().error.code, 'IDENTITY_MISMATCH');

    const { res, epoch, bootId } = await register('storage-1');
    assert.equal(res.statusCode, 200);
    const spoofBeat = await app.inject({
      method: 'POST', url: '/nodes/storage-1/heartbeat', headers: asStorage, remoteAddress: foreign,
      payload: { epoch, seq: 1, boot_id: bootId },
    });
    assert.equal(spoofBeat.statusCode, 403);
    assert.equal(spoofBeat.json().error.code, 'IDENTITY_MISMATCH');
    // the real node is unaffected: same epoch, and its own heartbeat (IPv4-mapped form) is accepted
    const own = await app.inject({
      method: 'POST', url: '/nodes/storage-1/heartbeat', headers: asStorage, remoteAddress: '::ffff:127.0.0.1',
      payload: { epoch, seq: 1, boot_id: bootId },
    });
    assert.equal(own.statusCode, 200);

    const unresolved = await register('storage-3');
    assert.equal(unresolved.res.statusCode, 503);
    assert.equal(unresolved.res.json().error.code, 'IDENTITY_UNRESOLVED');
  });
});

describe('heartbeat fencing', () => {
  test('fresh sequence is accepted, repeated sequence cannot advance last_seen', async () => {
    const { bootId, epoch } = await register('storage-0');
    assert.equal((await beat('storage-0', { epoch, seq: 1, boot_id: bootId, used_bytes: 10 })).statusCode, 200);
    await ageNode('storage-0', 10);
    const repeat = await beat('storage-0', { epoch, seq: 1, boot_id: bootId });
    assert.equal(repeat.json().error.code, 'STALE_SEQUENCE');
    const age = await pool.query(`SELECT EXTRACT(EPOCH FROM now() - last_seen) AS a FROM nodes WHERE id = 'storage-0'`);
    assert.ok(Number(age.rows[0].a) >= 9.5, 'last_seen must not move on a repeated sequence');
  });

  test('an old boot (stale epoch) is rejected after re-registration', async () => {
    const old = await register('storage-1');
    const fresh = await register('storage-1');
    assert.equal(fresh.epoch, old.epoch + 1);
    const stale = await beat('storage-1', { epoch: old.epoch, seq: 5, boot_id: old.bootId });
    assert.equal(stale.json().error.code, 'STALE_EPOCH');
    assert.equal((await beat('storage-1', { epoch: fresh.epoch, seq: 1, boot_id: fresh.bootId })).statusCode, 200);
  });

  test('unknown node heartbeat is 404', async () => {
    const res = await beat('storage-9', { epoch: 1, seq: 1, boot_id: randomUUID() });
    assert.equal(res.statusCode, 404);
  });
});

describe('failure detection and NodeDown delivery', () => {
  // Found in demo rehearsal 2: a labelled counter only appears on its first inc(), so the first DOWN after a
  // Registry pod starts showed up as a new series at 1 and Prometheus increase()/rate() saw no change.
  test('every configured node exports its DOWN-transition counter at 0 before any transition', async () => {
    const metrics = (await app.inject('/metrics')).body;
    for (const node_id of cfg.nodeUrls.keys()) {
      assert.equal(metricValue(metrics, 'strata_node_down_transitions_total', { node_id }), 0, node_id);
    }
  });

  test('threshold: 14.9 s stays UP, 15.1 s goes DOWN exactly once with one outbox event', async () => {
    const { bootId, epoch } = await register('storage-2');
    await ageNode('storage-2', 14.9);
    assert.deepEqual(await reg.sweepOnce(), []);
    await ageNode('storage-2', 15.1);
    const first = await reg.sweepOnce();
    assert.deepEqual(first.map((d) => d.id), ['storage-2']);
    assert.deepEqual(await reg.sweepOnce(), [], 'second sweep must not transition again');
    const events = await pool.query(`SELECT failure_epoch FROM node_events_outbox WHERE node_id = 'storage-2'`);
    assert.equal(events.rowCount, 1);
    const m = (await app.inject('/metrics')).body;
    assert.equal(metricValue(m, 'strata_node_down_transitions_total', { node_id: 'storage-2' }), 1, 'the series moves 0 -> 1');
    // status_changed_at and last_seen come from the same (database) clock, so the threshold is checkable
    // without trusting the observer's clock.
    const node = (await app.inject({ url: '/nodes?status=ALL', headers: asMeta })).json().data.nodes.find((n: { id: string }) => n.id === 'storage-2');
    const gap = (Date.parse(node.status_changed_at) - Date.parse(node.last_seen)) / 1000;
    assert.ok(gap >= 15, `DOWN recorded ${gap}s after the last heartbeat`);
    const late = await beat('storage-2', { epoch, seq: 99, boot_id: bootId });
    assert.equal(late.json().error.code, 'NODE_DOWN', 'a DOWN node must re-register');
    const up = await app.inject({ url: '/nodes?status=UP', headers: asMeta });
    assert.ok(!up.json().data.nodes.some((n: { id: string }) => n.id === 'storage-2'));
  });

  test('concurrent sweeps (two replicas) produce a single transition', async () => {
    await register('storage-2');
    await ageNode('storage-2', 20);
    const results = await Promise.all([reg.sweepOnce(), reg.sweepOnce(), reg.sweepOnce()]);
    assert.equal(results.flat().filter((d) => d.id === 'storage-2').length, 1);
    const events = await pool.query(`SELECT count(*)::int AS n FROM node_events_outbox WHERE node_id = 'storage-2'`);
    assert.equal(events.rows[0].n, 2, 'one event per failure epoch (two epochs so far)');
  });

  test('delivery retries after a receiver failure and is acknowledged once', async () => {
    failNext = 1; // the first of the two pending events fails, the second is delivered
    assert.equal(await reg.dispatchOnce(), 1);
    let row = await pool.query(`SELECT status, attempts, last_error FROM node_events_outbox WHERE status = 'PENDING'`);
    assert.equal(row.rowCount, 1);
    assert.match(row.rows[0].last_error, /503/);
    assert.equal(await reg.dispatchOnce(), 0, 'a failed event waits for its backoff');
    await pool.query(`UPDATE node_events_outbox SET next_attempt_at = now()`);
    assert.equal(await reg.dispatchOnce(), 1);
    row = await pool.query(`SELECT count(*) FILTER (WHERE status = 'DELIVERED')::int AS d FROM node_events_outbox`);
    assert.equal(row.rows[0].d, 2);
    assert.equal(received.length, 2);
    assert.ok(received.every((e) => e.node_id === 'storage-2' && typeof e.event_id === 'string'));
    assert.equal(await reg.dispatchOnce(), 0, 'delivered events are not resent');
    const metrics = (await app.inject('/metrics')).body;
    assert.equal(metricValue(metrics, 'strata_node_up', { node_id: 'storage-2' }), 0);
  });
});

describe('startup gate (found in the M1 five-process run)', () => {
  test('before migrations finish, business routes answer 503 NOT_READY; liveness stays 200', async () => {
    const cold = await buildApp(cfg, pool, new PgState(pool, MIGRATIONS, 7104)); // never migrated
    const list = await cold.app.inject({ method: 'GET', url: '/nodes', headers: { 'x-strata-operator-token': OPERATOR } });
    assert.equal(list.statusCode, 503);
    assert.equal(list.json().error.code, 'NOT_READY');
    assert.equal(list.headers['retry-after'], '1');
    assert.equal((await cold.app.inject({ method: 'GET', url: '/health' })).statusCode, 200);
    assert.equal((await cold.app.inject({ method: 'GET', url: '/ready' })).statusCode, 503);
    await cold.app.close();
  });
});

// Two Registry pods on one database (the K8s Deployment runs 2 replicas).
describe('two Registry instances on one database', () => {
  const poolB = new pg.Pool({ connectionString: db.url, max: 5 });
  let regB: Awaited<ReturnType<typeof buildApp>>;
  before(async () => {
    const stateB = new PgState(poolB, MIGRATIONS, 7104);
    regB = await buildApp(cfg, poolB, stateB);
    await stateB.migrateWithRetry(silentLog);
  });
  after(async () => {
    await regB.app.close();
    await poolB.end();
  });

  test('heartbeats are fenced the same on either pod; both detect one DOWN and deliver it exactly once', async () => {
    const { epoch, bootId } = await register('storage-0'); // registered through pod A
    const viaB = await regB.app.inject({ method: 'POST', url: '/nodes/storage-0/heartbeat', headers: asStorage, payload: { epoch, seq: 1, boot_id: bootId } });
    assert.equal(viaB.statusCode, 200, 'pod B accepts the current boot');
    const replayViaA = await beat('storage-0', { epoch, seq: 1, boot_id: bootId });
    assert.equal(replayViaA.statusCode, 409, 'a sequence replayed on the other pod cannot advance last_seen');

    await pool.query(`UPDATE node_events_outbox SET status = 'DELIVERED'`); // isolate this test's event
    const before = received.length;
    await ageNode('storage-0', 30);
    const swept = await Promise.all([reg.sweepOnce(), regB.sweepOnce(), regB.sweepOnce(), reg.sweepOnce()]);
    assert.equal(swept.flat().filter((d) => d.id === 'storage-0').length, 1, 'one transition across both pods');
    receiverDelayMs = 300;
    try {
      const sent = await Promise.all([reg.dispatchOnce(), regB.dispatchOnce(), regB.dispatchOnce(), reg.dispatchOnce()]);
      assert.equal(sent.reduce((a, b) => a + b, 0), 1, 'the outbox lease gives the event to one dispatcher');
    } finally {
      receiverDelayMs = 0;
    }
    assert.equal(received.length - before, 1, 'Replication received the NodeDown once');
    assert.deepEqual(await Promise.all([reg.dispatchOnce(), regB.dispatchOnce()]), [0, 0], 'nothing left to resend');
  });
});
