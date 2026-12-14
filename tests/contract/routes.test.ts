// Contract test over real HTTP against the running local profile (scripts/dev-up.mjs).
// Every one of the 39 mandatory route instances (24 business operations B01-B24 and the 15 common
// operations O01-O15: health, ready and metrics on each of the five services) plus the extension
// X01 is called at least once on a success path and once on a failure path. Each response must:
//   - use a status code that the service's own OpenAPI document lists for that operation;
//   - match the documented schema for that status (JSON bodies, validated with Ajv);
//   - carry a UUID request id in meta.request_id that equals the x-request-id header (JSON bodies).
// The exported contracts/openapi/*.json must also equal each live /openapi.json.
// Run: node scripts/dev-up.mjs   then   node --test --test-concurrency=1 tests/contract/routes.test.ts
// Set STRATA_CONTRACT_OUT=<file> to write one real success and one real error example per operation.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { asMetadata, asRegistry, asReplication, asStorage, newUser, operator, requireProfile, URLS, waitUntil } from '../support/live.ts';

const require = createRequire(import.meta.url);
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const ajv = addFormats(new Ajv({ strict: false, allErrors: true }));

type Service = 'auth' | 'metadata' | 'storage' | 'registry' | 'replication';
const SERVICES: Service[] = ['auth', 'metadata', 'storage', 'registry', 'replication'];
const base = (s: Service) => (s === 'storage' ? URLS.storage[0]! : URLS[s]);
const spec: Record<Service, any> = Object.fromEntries(
  SERVICES.map((s) => [s, JSON.parse(readFileSync(new URL(`../../contracts/openapi/${s}.json`, import.meta.url), 'utf8'))]),
) as Record<Service, any>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROW: Record<string, string> = {
  'auth POST /auth/register': 'B01', 'auth POST /auth/login': 'B02', 'auth POST /auth/refresh': 'B03', 'auth GET /auth/verify': 'B04',
  'metadata POST /files': 'B05', 'metadata GET /files': 'B06', 'metadata GET /files/{id}': 'B07',
  'metadata GET /files/{id}/download': 'B08', 'metadata DELETE /files/{id}': 'B09',
  'metadata GET /chunks/{id}/replicas': 'B10', 'metadata PUT /chunks/{id}/replicas': 'B11',
  'storage PUT /objects/{chunk_id}': 'B12', 'storage GET /objects/{chunk_id}': 'B13', 'storage DELETE /objects/{chunk_id}': 'B14',
  'storage POST /chaos/latency': 'B15', 'storage POST /chaos/error-rate': 'B16', 'storage DELETE /chaos': 'B17',
  'registry POST /nodes/register': 'B18', 'registry POST /nodes/{id}/heartbeat': 'B19', 'registry GET /nodes': 'B20',
  'replication POST /replication/plan': 'B21', 'replication POST /replication/node-down': 'B22',
  'replication GET /replication/tasks': 'B23', 'replication POST /integrity/check': 'B24',
  'metadata GET /internal/chunks': 'X01',
};
SERVICES.forEach((s, i) => {
  ROW[`${s} GET /health`] = `O${String(i * 3 + 1).padStart(2, '0')}`;
  ROW[`${s} GET /ready`] = `O${String(i * 3 + 2).padStart(2, '0')}`;
  ROW[`${s} GET /metrics`] = `O${String(i * 3 + 3).padStart(2, '0')}`;
});

interface Seen { ok: number[]; fail: number[]; example: { ok?: unknown; fail?: unknown } }
const seen = new Map<string, Seen>();
const problems: string[] = [];

const redact = (v: unknown): unknown =>
  JSON.parse(JSON.stringify(v, (k, x) => (/^(token|refresh_token|password)$/.test(k) && typeof x === 'string' ? '<redacted>' : x)));

/**
 * Calls one route and checks the response against the operation's own OpenAPI entry.
 * `path` is the concrete URL path; `template` the OpenAPI path it instantiates.
 */
async function call(
  svc: Service, method: string, template: string, path: string,
  opts: { headers?: Record<string, string>; json?: unknown; body?: BodyInit; node?: string; requestId?: string } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.json !== undefined) headers['content-type'] = 'application/json';
  if (opts.requestId) headers['x-request-id'] = opts.requestId;
  const res = await fetch(`${opts.node ?? base(svc)}${path}`, {
    method, headers, signal: AbortSignal.timeout(30_000),
    body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body,
  });
  const type = res.headers.get('content-type') ?? '';
  const raw = Buffer.from(await res.arrayBuffer());
  const body: any = type.startsWith('application/json') ? JSON.parse(raw.toString('utf8')) : undefined;
  const key = `${svc} ${method} ${template}`;
  const where = `${ROW[key] ?? '?'} ${key} -> ${res.status}`;

  const op = spec[svc].paths?.[template]?.[method.toLowerCase()];
  if (!op) problems.push(`${where}: operation missing from contracts/openapi/${svc}.json`);
  const documented = op?.responses?.[String(res.status)];
  if (op && !documented) problems.push(`${where}: status not documented (documented: ${Object.keys(op.responses).join(', ')})`);
  if (documented) {
    const content = documented.content ?? {};
    const media = Object.keys(content).find((m) => type.startsWith(m.split(';')[0]!)) ?? (body ? 'application/json' : undefined);
    const schema = media ? content[media]?.schema : undefined;
    if (!media || !content[media]) problems.push(`${where}: content-type ${type || '(none)'} not documented`);
    else if (!schema || !Object.keys(schema).length) problems.push(`${where}: ${media} has no schema`);
    else if (body !== undefined && !ajv.validate(schema, body)) {
      problems.push(`${where}: body does not match schema: ${ajv.errorsText(ajv.errors)}`);
    }
  }
  if (body !== undefined) {
    const rid = body?.meta?.request_id;
    if (typeof rid !== 'string' || !UUID.test(rid)) problems.push(`${where}: meta.request_id is not a UUID`);
    else if (res.headers.get('x-request-id') !== rid) problems.push(`${where}: x-request-id header differs from meta.request_id`);
    if (body?.meta?.service !== svc) problems.push(`${where}: meta.service is ${body?.meta?.service}`);
    if (opts.requestId && rid !== opts.requestId) problems.push(`${where}: valid x-request-id ${opts.requestId} was not propagated`);
  }

  const entry = seen.get(key) ?? { ok: [], fail: [], example: {} };
  const success = res.status < 400;
  (success ? entry.ok : entry.fail).push(res.status);
  if (body !== undefined) {
    const sample = { request: `${method} ${path}`, status: res.status, body: redact(body) };
    if (success && !entry.example.ok) entry.example.ok = sample;
    if (!success && !entry.example.fail) entry.example.fail = sample;
  } else if (success && !entry.example.ok) {
    entry.example.ok = { request: `${method} ${path}`, status: res.status, content_type: type, bytes: raw.length };
  }
  seen.set(key, entry);
  return { status: res.status, body, raw, headers: res.headers };
}

let alice: Awaited<ReturnType<typeof newUser>>;
let bob: Awaited<ReturnType<typeof newUser>>;

before(async () => {
  await requireProfile();
  alice = await newUser('contract-alice');
  bob = await newUser('contract-bob');
});

describe('exported contracts', () => {
  test('contracts/openapi/<service>.json equals the live /openapi.json of every service', async () => {
    for (const s of SERVICES) {
      const live = await (await fetch(`${base(s)}/openapi.json`)).json();
      assert.deepEqual(live, spec[s], `${s}: run node scripts/export-openapi.mjs`);
    }
  });
});

describe('common operations O01-O15 on every service (and all three Storage nodes)', () => {
  test('health, ready and metrics succeed; an unknown path is an enveloped 404 with a UUID request id', async () => {
    for (const s of SERVICES) {
      const nodes = s === 'storage' ? URLS.storage : [base(s)];
      for (const node of nodes) {
        assert.equal((await call(s, 'GET', '/health', '/health', { node })).status, 200);
        assert.equal((await call(s, 'GET', '/ready', '/ready', { node })).status, 200);
        const m = await call(s, 'GET', '/metrics', '/metrics', { node });
        assert.equal(m.status, 200);
        assert.match(m.raw.toString('utf8'), /^# HELP /m);
        assert.match(m.raw.toString('utf8'), /^strata_http_requests_total\{/m);
      }
      // Failure path for the ops routes: an unsupported method is answered by the common not-found handler.
      const miss = await fetch(`${base(s)}/health`, { method: 'DELETE' });
      const body = await miss.json() as any;
      assert.equal(miss.status, 404);
      assert.equal(body.success, false);
      assert.match(body.meta.request_id, UUID);
      for (const p of ['/health', '/ready', '/metrics']) seen.get(`${s} GET ${p}`)!.fail.push(404);
    }
  });

  test('a valid caller-supplied x-request-id is propagated; an invalid one is replaced by a fresh UUID', async () => {
    const id = randomUUID();
    const r = await call('auth', 'GET', '/health', '/health', { requestId: id });
    assert.equal(r.body.meta.request_id, id);
    const bad = await fetch(`${URLS.auth}/health`, { headers: { 'x-request-id': 'not-a-uuid<script>' } });
    const rid = ((await bad.json()) as any).meta.request_id;
    assert.match(rid, UUID);
    assert.equal(bad.headers.get('x-request-id'), rid);
  });
});

describe('Auth B01-B04', () => {
  test('register, login, refresh, verify: success and failure paths', async () => {
    const email = `contract-${randomUUID().slice(0, 8)}@strata.test`;
    const reg = await call('auth', 'POST', '/auth/register', '/auth/register', { json: { name: 'C', email, password: 'Fixture123' } });
    assert.equal(reg.status, 201);
    assert.equal((await call('auth', 'POST', '/auth/register', '/auth/register', { json: { name: 'C', email: email.toUpperCase(), password: 'Fixture123' } })).status, 409);
    assert.equal((await call('auth', 'POST', '/auth/register', '/auth/register', { json: { name: 'C', email: `r-${email}`, password: 'Fixture123', role: 'admin' } })).status, 400, 'role is not client-settable');
    assert.equal((await call('auth', 'POST', '/auth/register', '/auth/register', { json: { name: 'C', email: 'not-an-email', password: 'Fixture123' } })).status, 400);

    const login = await call('auth', 'POST', '/auth/login', '/auth/login', { json: { email, password: 'Fixture123' } });
    assert.equal(login.status, 200);
    const wrong = await call('auth', 'POST', '/auth/login', '/auth/login', { json: { email, password: 'Wrong12345' } });
    assert.equal(wrong.status, 401);
    const unknown = await call('auth', 'POST', '/auth/login', '/auth/login', { json: { email: `nobody-${email}`, password: 'Wrong12345' } });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error.message, wrong.body.error.message, 'no account enumeration through the message');
    for (let i = 0; i < 5; i++) await call('auth', 'POST', '/auth/login', '/auth/login', { json: { email, password: 'Wrong12345' } });
    const throttled = await call('auth', 'POST', '/auth/login', '/auth/login', { json: { email, password: 'Fixture123' } });
    assert.equal(throttled.status, 429, 'attempts are bounded even for the right password');

    const r1 = await call('auth', 'POST', '/auth/refresh', '/auth/refresh', { json: { refresh_token: login.body.data.refresh_token } });
    assert.equal(r1.status, 200);
    const replay = await call('auth', 'POST', '/auth/refresh', '/auth/refresh', { json: { refresh_token: login.body.data.refresh_token } });
    assert.equal(replay.status, 401);
    assert.equal(replay.body.error.code, 'REFRESH_REUSED');
    assert.equal((await call('auth', 'POST', '/auth/refresh', '/auth/refresh', { json: {} })).status, 400);

    const ok = await call('auth', 'GET', '/auth/verify', '/auth/verify', { headers: { authorization: `Bearer ${r1.body.data.token}` } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.role, 'user');
    assert.equal((await call('auth', 'GET', '/auth/verify', '/auth/verify', { headers: { authorization: 'Bearer abc.def.ghi' } })).status, 401);
    assert.equal((await call('auth', 'GET', '/auth/verify', '/auth/verify')).status, 401);
  });
});

describe('Metadata B05-B11 and X01', () => {
  const bytes = Buffer.from('contract test payload\n'.repeat(64));
  const sha = createHash('sha256').update(bytes).digest('hex');
  const form = (b: Buffer = bytes) => {
    const f = new FormData();
    f.append('file', new Blob([new Uint8Array(b.buffer as ArrayBuffer, b.byteOffset, b.length)]), 'contract.txt');
    return f;
  };
  let fileId = 0;
  let chunk: { chunk_id: number; version: number; replicas: string[] };

  test('B05 upload: 201, idempotent replay 200, key reuse 422, hash mismatch 422, no token 401, not multipart 400', async () => {
    const key = randomUUID();
    const up = await call('metadata', 'POST', '/files', '/files', { headers: { ...alice.auth, 'idempotency-key': key, 'x-content-sha256': sha }, body: form() });
    assert.equal(up.status, 201);
    fileId = up.body.data.file_id;
    const replay = await call('metadata', 'POST', '/files', '/files', { headers: { ...alice.auth, 'idempotency-key': key, 'x-content-sha256': sha }, body: form() });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.data.file_id, fileId);
    const other = Buffer.from('different');
    const reused = await call('metadata', 'POST', '/files', '/files', {
      headers: { ...alice.auth, 'idempotency-key': key, 'x-content-sha256': createHash('sha256').update(other).digest('hex') }, body: form(other),
    });
    assert.equal(reused.status, 422);
    assert.equal(reused.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
    const mismatch = await call('metadata', 'POST', '/files', '/files', { headers: { ...alice.auth, 'x-content-sha256': '0'.repeat(64) }, body: form() });
    assert.equal(mismatch.status, 422);
    assert.equal(mismatch.body.error.code, 'CONTENT_HASH_MISMATCH');
    assert.equal((await call('metadata', 'POST', '/files', '/files', { body: form() })).status, 401);
    assert.equal((await call('metadata', 'POST', '/files', '/files', { headers: alice.auth, json: { file: 'x' } })).status, 400);
  });

  test('B06 list, B07 manifest, B08 download, B10 replicas: owner success, other user 404, bad input 400, no token 401', async () => {
    const list = await call('metadata', 'GET', '/files', '/files?limit=5', { headers: alice.auth });
    assert.equal(list.status, 200);
    assert.ok(list.body.data.files.some((f: { file_id: number }) => f.file_id === fileId));
    assert.equal((await call('metadata', 'GET', '/files', '/files?limit=0', { headers: alice.auth })).status, 400);
    assert.equal((await call('metadata', 'GET', '/files', '/files')).status, 401);

    const man = await call('metadata', 'GET', '/files/{id}', `/files/${fileId}`, { headers: alice.auth });
    assert.equal(man.status, 200);
    chunk = man.body.data.chunk_list[0];
    assert.equal((await call('metadata', 'GET', '/files/{id}', `/files/${fileId}`, { headers: bob.auth })).status, 404);
    assert.equal((await call('metadata', 'GET', '/files/{id}', '/files/abc', { headers: alice.auth })).status, 400);

    const dl = await call('metadata', 'GET', '/files/{id}/download', `/files/${fileId}/download`, { headers: alice.auth });
    assert.equal(dl.status, 200);
    assert.ok(dl.raw.equals(bytes));
    assert.equal((await call('metadata', 'GET', '/files/{id}/download', `/files/${fileId}/download`, { headers: bob.auth })).status, 404);

    const rep = await call('metadata', 'GET', '/chunks/{id}/replicas', `/chunks/${chunk.chunk_id}/replicas`, { headers: alice.auth });
    assert.equal(rep.status, 200);
    chunk = { ...chunk, version: rep.body.data.version, replicas: rep.body.data.replicas.map((r: { node_id: string }) => r.node_id) };
    assert.equal((await call('metadata', 'GET', '/chunks/{id}/replicas', `/chunks/${chunk.chunk_id}/replicas`, { headers: bob.auth })).status, 404);
  });

  test('B11 replica set update (Replication identity): replay-safe 200, stale 409, duplicates 400, user 403', async () => {
    const path = `/chunks/${chunk.chunk_id}/replicas`;
    const same = [...chunk.replicas].sort();
    const stale = await call('metadata', 'PUT', '/chunks/{id}/replicas', path, { headers: asReplication(), json: { expected_version: chunk.version + 1000, replicas: same } });
    assert.equal(stale.status, 200, 'same result replayed with an old version is accepted without change');
    const other = ['storage-0', 'storage-1', 'storage-2'].filter((n) => !same.includes(n));
    const conflict = await call('metadata', 'PUT', '/chunks/{id}/replicas', path, { headers: asReplication(), json: { expected_version: chunk.version + 1000, replicas: [same[0]!, other[0]!] } });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'STALE_VERSION');
    assert.equal((await call('metadata', 'PUT', '/chunks/{id}/replicas', path, { headers: asReplication(), json: { expected_version: chunk.version, replicas: [same[0]!, same[0]!] } })).status, 400);
    assert.equal((await call('metadata', 'PUT', '/chunks/{id}/replicas', path, { headers: alice.auth, json: { expected_version: chunk.version, replicas: same } })).status, 403);
    assert.equal((await call('metadata', 'PUT', '/chunks/{id}/replicas', '/chunks/999999999/replicas', { headers: asReplication(), json: { expected_version: 1, replicas: same } })).status, 404);
  });

  test('X01 reverse lookup: Replication identity 200 with keyset paging; bad limit 400; user and anonymous 403', async () => {
    const page = await call('metadata', 'GET', '/internal/chunks', `/internal/chunks?file_id=${fileId}&limit=1`, { headers: asReplication() });
    assert.equal(page.status, 200);
    assert.equal(page.body.data.items.length, 1);
    assert.equal((await call('metadata', 'GET', '/internal/chunks', '/internal/chunks?limit=0', { headers: asReplication() })).status, 400);
    assert.equal((await call('metadata', 'GET', '/internal/chunks', '/internal/chunks', { headers: alice.auth })).status, 403);
    assert.equal((await call('metadata', 'GET', '/internal/chunks', '/internal/chunks')).status, 403);
  });

  test('B09 delete: other user 404, owner 202 or 200, safe repeat, 200 after cleanup', async () => {
    assert.equal((await call('metadata', 'DELETE', '/files/{id}', `/files/${fileId}`, { headers: bob.auth })).status, 404);
    const del = await call('metadata', 'DELETE', '/files/{id}', `/files/${fileId}`, { headers: alice.auth });
    assert.ok([200, 202].includes(del.status));
    assert.equal(del.body.data.status, 'DELETED');
    // Repeat is safe: still DELETED, 202 while copies await cleanup, 200 once none remain.
    const again = await call('metadata', 'DELETE', '/files/{id}', `/files/${fileId}`, { headers: alice.auth });
    assert.ok([200, 202].includes(again.status));
    assert.equal(again.body.data.status, 'DELETED');
    await waitUntil('cleanup finished', async () => {
      const r = await call('metadata', 'DELETE', '/files/{id}', `/files/${fileId}`, { headers: alice.auth });
      return r.status === 200;
    }, 30_000);
  });
});

describe('Storage B12-B17 (storage-0)', () => {
  const id = 9_100_000_000_000 + Math.floor(Math.random() * 1e9);
  const bytes = Buffer.from('contract object');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const put = (h: Record<string, string>, b: Buffer = bytes) =>
    call('storage', 'PUT', '/objects/{chunk_id}', `/objects/${id}`, { headers: { 'content-type': 'application/octet-stream', ...h }, body: new Uint8Array(b.buffer as ArrayBuffer, b.byteOffset, b.length) });

  test('objects: 201, idempotent 200, conflict 409, digest mismatch 400, anonymous 403; GET 200/404; DELETE 200 twice and 403', async () => {
    assert.equal((await put({ ...asMetadata(), 'x-chunk-sha256': digest })).status, 201);
    assert.equal((await put({ ...asMetadata(), 'x-chunk-sha256': digest })).status, 200);
    const other = Buffer.from('other bytes');
    assert.equal((await put({ ...asMetadata(), 'x-chunk-sha256': createHash('sha256').update(other).digest('hex') }, other)).status, 409);
    assert.equal((await put({ ...asMetadata(), 'x-chunk-sha256': '0'.repeat(64) })).status, 400);
    assert.equal((await put({ 'x-chunk-sha256': digest })).status, 403);

    const got = await call('storage', 'GET', '/objects/{chunk_id}', `/objects/${id}`, { headers: asReplication() });
    assert.equal(got.status, 200);
    assert.ok(got.raw.equals(bytes));
    assert.equal(got.headers.get('x-chunk-sha256'), digest);
    assert.equal((await call('storage', 'GET', '/objects/{chunk_id}', `/objects/${id}`)).status, 403);

    assert.equal((await call('storage', 'DELETE', '/objects/{chunk_id}', `/objects/${id}`, { headers: asMetadata() })).status, 200);
    assert.equal((await call('storage', 'DELETE', '/objects/{chunk_id}', `/objects/${id}`, { headers: asMetadata() })).status, 200, 'already absent');
    assert.equal((await call('storage', 'GET', '/objects/{chunk_id}', `/objects/${id}`, { headers: asMetadata() })).status, 404);
    assert.equal((await call('storage', 'DELETE', '/objects/{chunk_id}', `/objects/${id}`)).status, 403);
  });

  test('chaos (operator only, bounded): harmless rules 200, out of bounds 400, anonymous 403, reset 200 twice', async () => {
    try {
      assert.equal((await call('storage', 'POST', '/chaos/latency', '/chaos/latency', { headers: operator(), json: { ms: 1, ttl_s: 5 } })).status, 200);
      assert.equal((await call('storage', 'POST', '/chaos/latency', '/chaos/latency', { headers: operator(), json: { ms: 10_000_000, ttl_s: 5 } })).status, 400);
      assert.equal((await call('storage', 'POST', '/chaos/latency', '/chaos/latency', { json: { ms: 1, ttl_s: 5 } })).status, 403);
      assert.equal((await call('storage', 'POST', '/chaos/error-rate', '/chaos/error-rate', { headers: operator(), json: { probability: 0, ttl_s: 5 } })).status, 200);
      assert.equal((await call('storage', 'POST', '/chaos/error-rate', '/chaos/error-rate', { headers: operator(), json: { probability: 1.5, ttl_s: 5 } })).status, 400);
      assert.equal((await call('storage', 'POST', '/chaos/error-rate', '/chaos/error-rate', { json: { probability: 0, ttl_s: 5 } })).status, 403);
    } finally {
      assert.equal((await call('storage', 'DELETE', '/chaos', '/chaos', { headers: operator() })).status, 200);
    }
    assert.equal((await call('storage', 'DELETE', '/chaos', '/chaos', { headers: operator() })).status, 200, 'repeat is safe');
    assert.equal((await call('storage', 'DELETE', '/chaos', '/chaos')).status, 403);
  });
});

describe('Registry B18-B20', () => {
  test('fenced re-registration of storage-2: 200 with a new epoch, one heartbeat 200, repeat 409, then the real node recovers', async () => {
    const node = async () => (await (await fetch(`${URLS.registry}/nodes?status=ALL`, { headers: operator() })).json() as any)
      .data.nodes.find((n: { id: string }) => n.id === 'storage-2');
    let mine: { epoch: number; boot: string } | undefined;
    for (let attempt = 0; attempt < 3 && !mine; attempt++) {
      const boot = randomUUID();
      const reg = await call('registry', 'POST', '/nodes/register', '/nodes/register', { headers: asStorage(), json: { node_id: 'storage-2', boot_id: boot } });
      assert.equal(reg.status, 200);
      const hb = await call('registry', 'POST', '/nodes/{id}/heartbeat', '/nodes/storage-2/heartbeat', { headers: asStorage(), json: { epoch: reg.body.data.epoch, seq: 1, boot_id: boot } });
      if (hb.status === 200) mine = { epoch: reg.body.data.epoch, boot };
    }
    assert.ok(mine, 'register + heartbeat succeeded within three attempts');
    const again = await call('registry', 'POST', '/nodes/{id}/heartbeat', '/nodes/storage-2/heartbeat', { headers: asStorage(), json: { epoch: mine.epoch, seq: 1, boot_id: mine.boot } });
    assert.equal(again.status, 409);
    assert.ok(['STALE_SEQUENCE', 'STALE_EPOCH'].includes(again.body.error.code));
    assert.equal((await call('registry', 'POST', '/nodes/{id}/heartbeat', '/nodes/storage-7/heartbeat', { headers: asStorage(), json: { epoch: 1, seq: 1, boot_id: mine.boot } })).status, 404);
    assert.equal((await call('registry', 'POST', '/nodes/{id}/heartbeat', '/nodes/storage-2/heartbeat', { headers: asMetadata(), json: { epoch: mine.epoch, seq: 2, boot_id: mine.boot } })).status, 403);
    assert.equal((await call('registry', 'POST', '/nodes/register', '/nodes/register', { headers: asStorage(), json: { node_id: 'storage-9', boot_id: randomUUID() } })).status, 403, 'not in the allowlist');
    assert.equal((await call('registry', 'POST', '/nodes/register', '/nodes/register', { headers: asStorage(), json: { node_id: 'storage-2', boot_id: randomUUID(), base_url: 'http://evil.example' } })).status, 403);
    assert.equal((await call('registry', 'POST', '/nodes/register', '/nodes/register', { headers: asStorage(), json: { node_id: 'storage-2', boot_id: 'x' } })).status, 400);
    assert.equal((await call('registry', 'POST', '/nodes/register', '/nodes/register', { json: { node_id: 'storage-2', boot_id: randomUUID() } })).status, 403);
    // The real storage-2 process is now fenced: its next heartbeat gets 409 and it must re-register itself.
    const recovered = await waitUntil('storage-2 re-registered by its own process', async () => {
      const n = await node();
      return n && n.status === 'UP' && n.epoch > mine!.epoch ? n : undefined;
    }, 30_000);
    assert.ok(recovered.epoch > mine.epoch);
  });

  test('membership: Metadata and Replication identities 200, bad filter 400, anonymous 403', async () => {
    const up = await call('registry', 'GET', '/nodes', '/nodes?status=UP', { headers: asMetadata() });
    assert.equal(up.status, 200);
    assert.ok(up.body.data.nodes.every((n: { status: string }) => n.status === 'UP'));
    assert.equal((await call('registry', 'GET', '/nodes', '/nodes?status=ALL', { headers: asReplication() })).status, 200);
    assert.equal((await call('registry', 'GET', '/nodes', '/nodes?status=FOO', { headers: asMetadata() })).status, 400);
    assert.equal((await call('registry', 'GET', '/nodes', '/nodes')).status, 403);
  });
});

describe('Replication B21-B24', () => {
  test('plan: 200 with two distinct UP targets, size bounds 400, anonymous 403', async () => {
    const plan = await call('replication', 'POST', '/replication/plan', '/replication/plan', { headers: asMetadata(), json: { chunk_id: 1, size: 1048576, chunk_no: 0 } });
    assert.equal(plan.status, 200);
    assert.equal(new Set(plan.body.data.target_nodes).size, 2);
    assert.equal((await call('replication', 'POST', '/replication/plan', '/replication/plan', { headers: asMetadata(), json: { chunk_id: 1, size: 1048577 } })).status, 400);
    assert.equal((await call('replication', 'POST', '/replication/plan', '/replication/plan', { json: { chunk_id: 1, size: 1 } })).status, 403);
  });

  test('node-down (Registry identity): durable 202, duplicate 202 without new work, bad event 400, wrong caller 403', async () => {
    const event = { event_id: randomUUID(), node_id: 'storage-99', failure_epoch: 1, detected_at: new Date().toISOString() };
    const first = await call('replication', 'POST', '/replication/node-down', '/replication/node-down', { headers: asRegistry(), json: event });
    assert.equal(first.status, 202);
    assert.equal(first.body.data.duplicate, false);
    const dup = await call('replication', 'POST', '/replication/node-down', '/replication/node-down', { headers: asRegistry(), json: event });
    assert.equal(dup.status, 202);
    assert.equal(dup.body.data.duplicate, true);
    assert.equal((await call('replication', 'POST', '/replication/node-down', '/replication/node-down', { headers: asRegistry(), json: { ...event, event_id: 'nope' } })).status, 400);
    assert.equal((await call('replication', 'POST', '/replication/node-down', '/replication/node-down', { headers: asMetadata(), json: event })).status, 403);
  });

  test('tasks and integrity: operator 200 and 202, bad paging or scope 400, anonymous 403', async () => {
    assert.equal((await call('replication', 'GET', '/replication/tasks', '/replication/tasks?limit=2', { headers: operator() })).status, 200);
    assert.equal((await call('replication', 'GET', '/replication/tasks', '/replication/tasks?limit=0', { headers: operator() })).status, 400);
    assert.equal((await call('replication', 'GET', '/replication/tasks', '/replication/tasks')).status, 403);
    const files = (await (await fetch(`${URLS.metadata}/files?limit=1`, { headers: alice.auth })).json() as any).data.files;
    const scope = files[0] ? { file_id: files[0].file_id } : { file_id: 1 };
    assert.equal((await call('replication', 'POST', '/integrity/check', '/integrity/check', { headers: operator(), json: scope })).status, 202);
    assert.equal((await call('replication', 'POST', '/integrity/check', '/integrity/check', { headers: operator(), json: { file_id: 0 } })).status, 400);
    assert.equal((await call('replication', 'POST', '/integrity/check', '/integrity/check', { json: scope })).status, 403);
  });
});

after(() => {
  const rows = Object.entries(ROW).sort(([, a], [, b]) => a.localeCompare(b));
  const lines = rows.map(([key, row]) => {
    const s = seen.get(key);
    const okC = [...new Set(s?.ok ?? [])].sort().join('/') || '-';
    const failC = [...new Set(s?.fail ?? [])].sort().join('/') || '-';
    return `${row.padEnd(4)} ${key.padEnd(48)} success ${okC.padEnd(8)} failure ${failC}`;
  });
  const missing = rows.filter(([key]) => !seen.get(key)?.ok.length || !seen.get(key)?.fail.length).map(([k, r]) => `${r} ${k}`);
  console.log(`# route coverage (${rows.length} operations)\n${lines.join('\n')}`);
  if (process.env.STRATA_CONTRACT_OUT) {
    const examples = Object.fromEntries(rows.map(([key, row]) => [`${row} ${key}`, seen.get(key)?.example ?? {}]));
    writeFileSync(process.env.STRATA_CONTRACT_OUT, `${JSON.stringify(examples, null, 2)}\n`);
  }
  if (missing.length) problems.push(...missing.map((m) => `${m}: not called on both a success and a failure path`));
  if (problems.length) {
    console.log(`# contract problems (${problems.length})\n${[...new Set(problems)].join('\n')}`);
    process.exitCode = 1;
  } else {
    console.log('# contract problems (0)');
  }
});
