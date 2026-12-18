#!/usr/bin/env node
// Kubernetes gate for the Minikube lab (context "strata", namespace "strata"). Every HTTP check runs
// INSIDE the cluster from a disposable probe pod, through the real ClusterIP Services and ordinal DNS
// (a port-forward pins one pod and dies with it). The probe pod is a test harness created and deleted
// here; it is not part of the deployment.
//
//   node scripts/k8s-gate.mjs [--steps inventory,flow,restart,container-exit,persistence,readiness,scaling,storage-loss]
//   node scripts/k8s-gate.mjs --steps monitoring   (opt-in; needs deploy/monitoring applied)
//   node scripts/k8s-gate.mjs --steps inventory,flow,cleanup             (release smoke, CI stage 7)
//   node scripts/k8s-gate.mjs --steps flow --state FILE                  (seed a file before a deployment)
//   node scripts/k8s-gate.mjs --steps inventory,verify-seed --state FILE (that file is still byte-exact)
//   node scripts/k8s-gate.mjs --steps restore,inventory                  (put the lab back after an interrupted run)
// --state FILE keeps the seeded test account and file id between runs (a disposable test account; keep
// the file outside Git). Steps that use the test file (storage-loss, scaling, persistence, container-exit,
// cleanup, verify-seed) need "flow" earlier in the same run or --state FILE from an earlier flow run.
// STRATA_PROBE_IMAGE overrides the probe pod's image (CI deploys by digest).
//
// Faults are limited to this lab namespace: pod deletions, scaling, one database scaled to zero and chaos
// rules. When the run ends, passed or failed, restoreLab() scales every workload back to its normal replica
// count and clears chaos rules. A run killed with Ctrl+C skips that: run "--steps restore,inventory" then.
// Exit code 1 if any check fails.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const NS = ['--context', 'strata', '-n', 'strata'];
const DEPLOYMENTS = { auth: 7101, metadata: 7102, registry: 7104, replication: 7105 };
const stepsArg = process.argv.indexOf('--steps');
const STEPS = stepsArg > 0 ? process.argv[stepsArg + 1].split(',') : ['inventory', 'flow', 'restart', 'container-exit', 'persistence', 'readiness', 'scaling', 'storage-loss'];
const stateArg = process.argv.indexOf('--state');
const STATE = stateArg > 0 ? process.argv[stateArg + 1] : null;
const t0 = Date.now();
const stamp = () => `${new Date().toISOString()} (+${((Date.now() - t0) / 1000).toFixed(1)} s)`;
const results = [];
const check = (ok, what) => {
  results.push({ ok, what });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
};
const k = (...args) => execFileSync('kubectl', [...NS, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 }).trim();
const kjson = (...args) => JSON.parse(k(...args, '-o', 'json'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, timeoutMs, everyMs = 1000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms: ${what}`);
    await sleep(everyMs);
  }
}

// ---- in-cluster client (runs in the probe pod) ----
const PRELUDE = `
import { createHash } from 'node:crypto';
const U = { auth: 'http://auth:7101', metadata: 'http://metadata:7102', registry: 'http://registry:7104', replication: 'http://replication:7105',
  storage: (i) => 'http://storage-' + i + '.storage.strata.svc.cluster.local:7103' };
const OP = { 'x-strata-operator-token': process.env.OPERATOR_TOKEN };
const ASMETA = { 'x-strata-caller': 'metadata', 'x-strata-token': process.env.METADATA_TOKEN };
const sha = (b) => createHash('sha256').update(b).digest('hex');
async function j(url, init = {}) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t; }
  return { status: r.status, body: b, headers: r.headers };
}
const post = (url, p, h = {}) => j(url, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify(p) });
function fixture() {
  const UNIT = 1048576, b = Buffer.alloc(5 * UNIT + 17);
  for (let i = 0; i < b.length; i++) b[i] = (31 * i + (i >>> 16) + 17 * Math.floor(i / UNIT) + 7) & 255;
  return b;
}
async function login(email, password) {
  const l = await post(U.auth + '/auth/login', { email, password });
  return { authorization: 'Bearer ' + l.body.data.token };
}
const out = (v) => process.stdout.write(JSON.stringify(v));
`;
function inPod(code, input = {}) {
  const script = `${PRELUDE}\nconst INPUT = ${JSON.stringify(input)};\n${code}`;
  const raw = execFileSync('kubectl', [...NS, 'exec', '-i', 'strata-probe', '--', 'node', '--input-type=module'], {
    input: script, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 300_000, maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(raw);
}
/** Starts an in-cluster request loop; resolves with {ok, fail, samples} after durationMs. */
function loadLoop(urls, durationMs, headers = {}) {
  const code = `
    const end = Date.now() + INPUT.durationMs; let ok = 0, fail = 0; const samples = [];
    while (Date.now() < end) {
      await Promise.all(INPUT.urls.map(async (u) => {
        try { const r = await fetch(u, { headers: INPUT.headers, signal: AbortSignal.timeout(3000) }); await r.arrayBuffer();
          if (r.status === 200) ok++; else { fail++; if (samples.length < 5) samples.push(u + ' ' + r.status); } }
        catch (e) { fail++; if (samples.length < 5) samples.push(u + ' ' + (e.cause?.code || e.name)); }
      }));
      await new Promise((r) => setTimeout(r, 100));
    }
    out({ ok, fail, samples });`;
  const script = `${PRELUDE}\nconst INPUT = ${JSON.stringify({ urls, durationMs, headers })};\n${code}`;
  return new Promise((resolve, reject) => {
    const child = spawn('kubectl', [...NS, 'exec', '-i', 'strata-probe', '--', 'node', '--input-type=module'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let o = '';
    let e = '';
    child.stdout.on('data', (d) => (o += d));
    child.stderr.on('data', (d) => (e += d));
    child.on('exit', (c) => (c === 0 ? resolve(JSON.parse(o)) : reject(new Error(`load loop exit ${c}: ${e}`))));
    child.stdin.end(script);
  });
}

/** Like inPod, but asynchronous: for long in-cluster loops that run while the gate changes the cluster. */
function inPodAsync(code, input = {}) {
  const script = `${PRELUDE}\nconst INPUT = ${JSON.stringify(input)};\n${code}`;
  return new Promise((resolve, reject) => {
    const child = spawn('kubectl', [...NS, 'exec', '-i', 'strata-probe', '--', 'node', '--input-type=module'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let o = '';
    let e = '';
    child.stdout.on('data', (d) => (o += d));
    child.stderr.on('data', (d) => (e += d));
    child.on('exit', (c) => (c === 0 ? resolve(JSON.parse(o)) : reject(new Error(`in-pod job exit ${c}: ${e.trim()}`))));
    child.stdin.end(script);
  });
}
/** Instant PromQL query against the in-cluster Prometheus (namespace strata-monitoring), from the probe pod. */
const PROM = 'http://prometheus.strata-monitoring.svc.cluster.local:9090';
const promq = (query) => inPod(`
  const r = await j(INPUT.prom + '/api/v1/query?' + new URLSearchParams({ query: INPUT.query }));
  out(r.body.data.result.map((x) => ({ m: x.metric, v: Number(x.value[1]) })));`, { prom: PROM, query });
const one = (query) => promq(query)[0]?.v ?? NaN;

// Real traffic for the monitoring drill: users upload and download files of 0.2-1.1 MB, and make a few
// requests that are expected to fail (bad login, unknown file) so 4xx is visible too.
const TRAFFIC = `
  const end = Date.now() + INPUT.durationMs; const c = { up: 0, upFail: 0, down: 0, downFail: 0, bad: 0 };
  const email = 'mon-' + Math.random().toString(36).slice(2, 10) + '@strata.test', password = 'Fixture123';
  await post(U.auth + '/auth/register', { name: 'monitoring drill', email, password });
  const h = await login(email, password); const ids = [];
  const worker = async (w) => {
    const payload = Buffer.alloc(1100000); // one buffer per worker; each upload sends a prefix of it
    for (let i = 0; i < payload.length; i += 4096) payload[i] = (i * 7 + w) & 255;
    while (Date.now() < end) {
      try {
        const n = 200000 + Math.floor(Math.random() * 900000); payload[0] = (payload[0] + 1) & 255;
        // A Buffer multipart body, not FormData+Blob: in Node 24.19 each Blob sent with fetch stayed alive
        // (measured ~0.57 MB retained per upload until the probe was OOMKilled); a Buffer body stays flat.
        const B = '----strata-drill-' + w;
        const body = Buffer.concat([Buffer.from('--' + B + '\\r\\nContent-Disposition: form-data; name="file"; filename="drill-' + w + '.bin"\\r\\nContent-Type: application/octet-stream\\r\\n\\r\\n'),
          payload.subarray(0, n), Buffer.from('\\r\\n--' + B + '--\\r\\n')]);
        const up = await j(U.metadata + '/files', { method: 'POST', headers: { ...h, 'content-type': 'multipart/form-data; boundary=' + B }, body });
        if (up.status === 201) { c.up++; ids.push(up.body.data.file_id ?? up.body.data.id); } else c.upFail++;
        for (const id of ids.slice(-2)) {
          const r = await fetch(U.metadata + '/files/' + id + '/download', { headers: h, signal: AbortSignal.timeout(30000) });
          await r.arrayBuffer(); if (r.status === 200) c.down++; else c.downFail++;
        }
        if (Math.random() < 0.3) { await post(U.auth + '/auth/login', { email, password: 'wrong-password' }); c.bad++; }
        if (Math.random() < 0.3) { await j(U.metadata + '/files/00000000-0000-4000-8000-000000000000', { headers: h }); c.bad++; }
      } catch { c.upFail++; }
      await new Promise((r) => setTimeout(r, 250));
    }
  };
  await Promise.all([0, 1].map(worker));
  out(c);`;

// ---- cluster state helpers ----
const pods = () => kjson('get', 'pods').items;
const isReady = (p) => p.status.phase === 'Running' && !p.metadata.deletionTimestamp && (p.status.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True');
const readyOf = (app) => pods().filter((p) => p.metadata.labels['app.kubernetes.io/name'] === app && isReady(p));
const restarts = (app) => Object.fromEntries(pods().filter((p) => p.metadata.labels['app.kubernetes.io/name'] === app)
  .map((p) => [p.metadata.name, (p.status.containerStatuses ?? []).reduce((a, c) => a + c.restartCount, 0)]));
const readyEndpoints = (svc) => kjson('get', 'endpointslices', '-l', `kubernetes.io/service-name=${svc}`).items
  .flatMap((s) => s.endpoints ?? []).filter((e) => e.conditions?.ready).length;
const waitReady = (app, n, ms = 180_000) => until(`${app} ${n} Ready`, () => readyOf(app).length === n, ms, 1500);

// The lab's normal shape. restoreLab() returns it there after any step, whether the step passed or aborted:
// replica counts first (and waits for the scaled workloads, plus the Deployment that uses a scaled
// database), then chaos rules cleared on every Storage node. Returns what it had to change.
const NORMAL = {
  Deployment: { auth: 2, metadata: 2, registry: 2, replication: 2 },
  StatefulSet: { storage: 3, 'auth-db': 1, 'metadata-db': 1, 'registry-db': 1, 'replication-db': 1 },
};
function restoreLab() {
  const changed = [];
  for (const o of kjson('get', 'deployment,statefulset').items) {
    const want = NORMAL[o.kind]?.[o.metadata.name];
    if (want === undefined || o.spec.replicas === want) continue;
    console.log(`  restore: ${o.kind.toLowerCase()}/${o.metadata.name} ${o.spec.replicas} -> ${want} replicas  ${stamp()}`);
    k('scale', o.kind.toLowerCase(), o.metadata.name, `--replicas=${want}`);
    changed.push(`${o.kind.toLowerCase()}/${o.metadata.name}`);
  }
  const wait = new Set(changed);
  for (const c of changed) if (c.endsWith('-db')) wait.add(`deployment/${c.slice('statefulset/'.length, -'-db'.length)}`);
  for (const c of wait) k('rollout', 'status', c, '--timeout=180s');
  const chaos = inPod(`out(await Promise.all([0, 1, 2].map((i) => j(U.storage(i) + '/chaos', { method: 'DELETE', headers: OP })
    .then((r) => (r.status === 200 ? r.body.data.disabled.length : 'HTTP ' + r.status), () => 'unreachable'))));`);
  if (!chaos.every(Number.isInteger)) throw new Error(`chaos reset on storage-0..2 answered ${chaos.join('/')}`);
  const rules = chaos.reduce((a, b) => a + b, 0);
  if (rules) {
    console.log(`  restore: ${rules} active chaos rule(s) disabled (${chaos.join('/')} on storage-0/1/2)  ${stamp()}`);
    changed.push(`${rules} chaos rule(s)`);
  }
  return changed;
}
const NEEDS_FIXTURE = new Set(['storage-loss', 'scaling', 'persistence', 'container-exit', 'cleanup', 'verify-seed']);

function ensureProbe() {
  const existing = pods().find((p) => p.metadata.name === 'strata-probe');
  if (existing && !existing.metadata.deletionTimestamp) return;
  // a probe from a previous run may still be terminating: wait until it is gone
  if (existing) k('wait', '--for=delete', 'pod/strata-probe', '--timeout=90s');
  const pod = {
    apiVersion: 'v1', kind: 'Pod',
    metadata: { name: 'strata-probe', labels: { 'app.kubernetes.io/name': 'strata-probe', 'app.kubernetes.io/component': 'test-harness' } },
    spec: {
      automountServiceAccountToken: false,
      securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: 'RuntimeDefault' } },
      containers: [{
        name: 'probe', image: process.env.STRATA_PROBE_IMAGE || 'strata/storage:dev', imagePullPolicy: 'IfNotPresent',
        command: ['node', '-e', 'setInterval(() => {}, 1 << 30)'],
        env: [
          { name: 'OPERATOR_TOKEN', valueFrom: { secretKeyRef: { name: 'registry-secrets', key: 'OPERATOR_TOKEN' } } },
          { name: 'METADATA_TOKEN', valueFrom: { secretKeyRef: { name: 'metadata-secrets', key: 'STRATA_SELF_TOKEN' } } },
        ],
        resources: { requests: { cpu: '10m', memory: '48Mi' }, limits: { cpu: '500m', memory: '160Mi' } },
        securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
      }],
    },
  };
  execFileSync('kubectl', [...NS, 'apply', '-f', '-'], { input: JSON.stringify(pod), encoding: 'utf8' });
  k('wait', '--for=condition=Ready', 'pod/strata-probe', '--timeout=120s');
}

// ---- shared state between steps (and between runs with --state) ----
const S = STATE && existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {};
const FIXTURE_SHA = 'a0fc293c62940505f2fe3d8729d8bcda7d5e2465a54bca071f60fb48d4ed994e';
const downloadSha = () => inPod(`
  const h = await login(INPUT.email, INPUT.password);
  const r = await fetch(U.metadata + '/files/' + INPUT.fileId + '/download', { headers: h, signal: AbortSignal.timeout(60000) });
  const b = Buffer.from(await r.arrayBuffer());
  out({ status: r.status, bytes: b.length, sha: sha(b), header: r.headers.get('x-content-sha256') });`, S);
const manifest = () => inPod(`
  const h = await login(INPUT.email, INPUT.password);
  out((await j(U.metadata + '/files/' + INPUT.fileId, { headers: h })).body.data.chunk_list.map((c) => ({ id: c.chunk_id, no: c.chunk_no, replicas: [...c.replicas].sort() })));`, S);
const nodes = () => inPod(`out((await j(U.registry + '/nodes?status=ALL', { headers: OP })).body.data.nodes);`);

const STEP = {
  // Opt-in (not in the default list): needs deploy/monitoring applied. Drives real traffic, two chaos rules
  // and one storage-node loss, and checks that Prometheus recorded each of them.
  async monitoring() {
    const targets = one('count(up{job="strata"} == 1)');
    check(targets === 11, `Prometheus scrapes all 11 application pods (up == 1: ${targets})`);
    const tStart = Date.now();
    try {
      // the rejection is captured now and reported as a FAIL below, never left unhandled
      const traffic = inPodAsync(TRAFFIC, { durationMs: 250_000 }).catch((e) => ({ error: e.message.split('\n')[0] }));
      console.log(`  traffic started (2 workers, uploads 0.2-1.1 MB + downloads)  ${stamp()}`);
      await sleep(60_000);

      console.log(`  chaos: storage-1 latency 400 ms, storage-0 error-rate 0.3, both ttl 45 s  ${stamp()}`);
      const ch = inPod(`
        const a = await post(U.storage(1) + '/chaos/latency', { ms: 400, ttl_s: 45 }, OP);
        const b = await post(U.storage(0) + '/chaos/error-rate', { probability: 0.3, ttl_s: 45 }, OP);
        out([a.status, b.status]);`);
      check(ch.every((x) => x === 200 || x === 201), `chaos rules accepted with the operator token (${ch.join('/')})`);
      await sleep(15_000);
      const active = promq('max by (node_id, mode) (strata_chaos_active) == 1').map((r) => `${r.m.node_id}:${r.m.mode}`).sort();
      check(active.join(',') === 'storage-0:error_rate,storage-1:latency', `Prometheus sees the active rules: ${active.join(', ') || 'none'}`);
      await sleep(40_000);
      const reset = inPod(`out(await Promise.all([0, 1, 2].map(async (i) => (await j(U.storage(i) + '/chaos', { method: 'DELETE', headers: OP })).status)));`);
      console.log(`  chaos reset on all nodes (${reset.join('/')})  ${stamp()}`);

      console.log(`  node loss: storage scaled 3 -> 2 (storage-2 absent)  ${stamp()}`);
      k('scale', 'statefulset', 'storage', '--replicas=2');
      await until('storage-2 DOWN in Prometheus', () => one('max(strata_node_up{node_id="storage-2"})') === 0, 60_000, 2000);
      check(true, `Prometheus shows storage-2 DOWN ${((Date.now() - tStart) / 1000).toFixed(0)} s into the drill`);
      await sleep(45_000);
      k('scale', 'statefulset', 'storage', '--replicas=3');
      await waitReady('storage', 3);
      await until('storage-2 UP in Prometheus', () => one('max(strata_node_up{node_id="storage-2"})') === 1, 90_000, 2000);
      const c = await traffic;
      if (c.error) throw new Error(`traffic job failed: ${c.error}`);
      check(c.up > 0 && c.down > 0, `traffic finished: ${c.up} uploads, ${c.down} downloads, ${c.bad} intentional bad requests; ${c.upFail} upload and ${c.downFail} download failures`);
      await until('no under-replicated chunks', () => one('max(strata_under_replicated_chunks)') === 0, 120_000, 3000);
      check(true, 'under-replicated chunks back to 0 after the node returned');

      await sleep(10_000); // one more scrape of every counter
      const w = `${Math.ceil((Date.now() - tStart) / 1000) + 30}s`;
      const v = {
        uploads: one(`sum(increase(strata_uploads_total{result="available"}[${w}]))`),
        downloads: one(`sum(increase(strata_downloads_total{result="ok"}[${w}]))`),
        latencyFaults: one(`sum(increase(strata_chaos_injections_total{mode="latency"}[${w}]))`),
        errorFaults: one(`sum(increase(strata_chaos_injections_total{mode="error_rate"}[${w}]))`),
        fallbacks: one(`sum(increase(strata_read_fallbacks_total[${w}]))`),
        downMin: one(`min_over_time(max(strata_node_up{node_id="storage-2"})[${w}:5s])`),
        transitions: one(`sum(increase(strata_node_down_transitions_total{node_id="storage-2"}[${w}]))`),
        repairs: one(`sum(increase(strata_repairs_total{result="success"}[${w}]))`),
        underMax: one(`max_over_time(max(strata_under_replicated_chunks)[${w}:5s])`),
        p95: one(`max_over_time(histogram_quantile(0.95, sum by (le) (rate(strata_http_duration_seconds_bucket{route!~"/health|/ready|/openapi.json|/metrics"}[1m])))[${w}:15s])`),
        err4xx: one(`sum(increase(strata_http_requests_total{code_class="4xx"}[${w}]))`),
      };
      const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : x);
      check(v.uploads > 0 && v.downloads > 0, `Prometheus counted the traffic: ~${r1(v.uploads)} uploads available, ~${r1(v.downloads)} downloads ok, ~${r1(v.err4xx)} 4xx responses`);
      check(v.latencyFaults > 0 && v.errorFaults > 0, `chaos injections recorded: ~${r1(v.latencyFaults)} latency, ~${r1(v.errorFaults)} error-rate faults; ~${r1(v.fallbacks)} reads used another replica`);
      check(v.downMin === 0 && v.transitions >= 1, `node loss recorded: storage-2 strata_node_up reached 0; ~${r1(v.transitions)} DOWN transition(s)`);
      check(v.repairs > 0, `repairs recorded: ~${r1(v.repairs)} successful repairs; under-replicated peaked at ${v.underMax} and returned to 0`);
      console.log(`  peak p95 business latency in the window: ${r1(v.p95 * 1000)} ms (increase() values are extrapolated by Prometheus)`);
      console.log(`  drill window ${new Date(tStart).toISOString()} .. ${new Date().toISOString()}`);
    } finally {
      restoreLab(); // no chaos rules, three storage nodes, whatever happened above
    }
  },

  // Recovery after an interrupted run: back to the normal replica counts with no chaos rules.
  async restore() {
    const r = restoreLab();
    check(true, r.length ? `lab restored: ${r.join(', ')}` : 'lab already in its normal shape: normal replica counts, no chaos rules');
  },

  async inventory() {
    const want = { auth: 2, metadata: 2, registry: 2, replication: 2, storage: 3 };
    for (const [app, n] of Object.entries(want)) check(readyOf(app).length === n, `${app}: ${readyOf(app).length}/${n} pods Ready`);
    const appPods = Object.keys(want).reduce((a, app) => a + readyOf(app).length, 0);
    check(appPods === 11, `11 application pods Ready (got ${appPods})`);
    for (const db of ['auth-db', 'metadata-db', 'registry-db', 'replication-db']) check(readyOf(db).length === 1, `${db}: private database pod Ready`);
    const pvcs = kjson('get', 'pvc').items;
    const bound = pvcs.filter((p) => p.status.phase === 'Bound').map((p) => p.metadata.name).sort();
    check(bound.length === 7, `7 PVCs Bound: ${bound.join(', ')}`);
    const svcs = kjson('get', 'svc').items.map((s) => `${s.metadata.name}:${s.spec.clusterIP === 'None' ? 'headless' : s.spec.type}`);
    console.log(`  services: ${svcs.join(' ')}`);
    for (const s of Object.keys(DEPLOYMENTS)) check(svcs.includes(`${s}:ClusterIP`) && readyEndpoints(s) === 2, `Service ${s} is ClusterIP with 2 ready endpoints`);
    const n = await nodes();
    check(n.length === 3 && n.every((x) => x.status === 'UP' && x.base_url === `http://${x.id}.storage.strata.svc.cluster.local:7103`),
      `Registry: storage-0..2 UP under their ordinal DNS names (${n.map((x) => `${x.id}@${x.base_url.replace('http://', '').split('.')[0]}`).join(', ')})`);
    const regCm = kjson('get', 'configmap', 'registry-config').data;
    const stCm = kjson('get', 'configmap', 'storage-config').data;
    check(regCm.HEARTBEAT_SECONDS === '5' && regCm.NODE_DOWN_SECONDS === '15' && stCm.HEARTBEAT_SECONDS === '5',
      `failure detector configured by ConfigMap: heartbeat ${stCm.HEARTBEAT_SECONDS} s (storage), expiry ${regCm.NODE_DOWN_SECONDS} s, sweep ${regCm.SWEEP_MS} ms (registry)`);
    const dns = inPod(`
      const { lookup } = await import('node:dns/promises');
      out(await Promise.all([0, 1, 2].map(async (i) => (await lookup('storage-' + i + '.storage.strata.svc.cluster.local')).address)));`);
    check(new Set(dns).size === 3, `ordinal DNS resolves to 3 distinct pod IPs (${dns.join(', ')})`);
  },

  async flow() {
    const r = inPod(`
      const email = 'k8s-' + Math.random().toString(36).slice(2, 10) + '@strata.test', password = 'Fixture123';
      const reg = await post(U.auth + '/auth/register', { name: 'k8s gate', email, password });
      const h = await login(email, password);
      const form = new FormData(); form.append('file', new Blob([fixture()]), 'fixture.bin');
      const up = await j(U.metadata + '/files', { method: 'POST', headers: h, body: form });
      out({ email, password, reg: reg.status, up: up.status, fileId: up.body.data?.file_id ?? up.body.data?.id, body: up.status >= 300 ? up.body : undefined });`);
    check(r.reg === 201 && r.up === 201, `register 201 and upload 201 through the Services (got ${r.reg}/${r.up}${r.body ? ' ' + JSON.stringify(r.body) : ''})`);
    Object.assign(S, { email: r.email, password: r.password, fileId: r.fileId });
    const m = manifest();
    S.chunks = m;
    check(m.length === 6 && m.every((c) => c.replicas.length === 2), `6 chunks, 2 replicas each: ${m.map((c) => c.replicas.map((x) => x.slice(-1)).join('')).join(' ')}`);
    const d = downloadSha();
    check(d.status === 200 && d.sha === FIXTURE_SHA && d.header === FIXTURE_SHA, `download byte-exact: ${d.bytes} bytes, sha256 ${d.sha.slice(0, 16)}...`);
  },

  // Deletes the file from the flow step and checks that every replica is removed from the storage nodes.
  async cleanup() {
    const ids = S.chunks.map((c) => c.id);
    const del = inPod(`
      const h = await login(INPUT.email, INPUT.password);
      const d = await j(U.metadata + '/files/' + INPUT.fileId, { method: 'DELETE', headers: h });
      const g = await j(U.metadata + '/files/' + INPUT.fileId, { headers: h });
      out({ del: d.status, get: g.status });`, S);
    check([200, 202].includes(del.del) && del.get === 404, `DELETE /files/:id ${del.del}; the file then reads 404 (${del.get})`);
    const t = Date.now();
    await until('replicas removed from storage', () => inPod(`
      out((await Promise.all([0, 1, 2].flatMap((i) => INPUT.ids.map((id) => fetch(U.storage(i) + '/objects/' + id, { headers: ASMETA }).then((r) => r.status))))).every((s) => s === 404));`, { ids }), 120_000, 3000);
    check(true, `all ${ids.length * 2} replicas of the ${ids.length} chunks removed from the storage nodes (${((Date.now() - t) / 1000).toFixed(1)} s after the delete)`);
  },

  // A file seeded before a deployment (flow --state FILE) is still downloadable byte-exact.
  async ['verify-seed']() {
    const d = downloadSha();
    const m = manifest();
    check(d.status === 200 && d.sha === FIXTURE_SHA && m.length === 6 && m.every((c) => c.replicas.length === 2),
      `seeded file #${S.fileId} still byte-exact (sha256 ${d.sha?.slice(0, 16)}..., ${m.length} chunks x 2 replicas)`);
  },

  async restart() {
    for (const [app, port] of Object.entries(DEPLOYMENTS)) {
      const victim = readyOf(app)[0].metadata.name;
      const load = loadLoop([`http://${app}:${port}/health`], 25_000);
      await sleep(3000);
      const t = Date.now();
      k('delete', 'pod', victim, '--wait=false');
      await until(`${app} replaced`, () => { const r = readyOf(app); return r.length === 2 && !r.some((p) => p.metadata.name === victim); }, 120_000, 1000);
      const replacedS = ((Date.now() - t) / 1000).toFixed(1);
      const l = await load;
      check(l.fail === 0, `${app}: deleted ${victim}; replacement Ready in ${replacedS} s; ${l.ok} requests via the Service during it, ${l.fail} failed ${l.samples.join(' ')}`);
    }
  },

  async ['container-exit']() {
    const name = 'storage-1';
    const p0 = pods().find((p) => p.metadata.name === name);
    const r0 = p0.status.containerStatuses[0].restartCount;
    console.log(`  SIGTERM to PID 1 in ${name} (controlled exit; restartPolicy Always)  ${stamp()}`);
    try { k('exec', name, '--', 'node', '-e', 'process.kill(1, "SIGTERM")'); } catch { /* the exec may end with the container */ }
    const p1 = await until(`${name} container restarted`, () => {
      const p = pods().find((x) => x.metadata.name === name);
      return p && p.status.containerStatuses?.[0]?.restartCount > r0 && isReady(p) ? p : undefined;
    }, 120_000, 1500);
    const last = p1.status.containerStatuses[0].lastState?.terminated;
    check(p1.metadata.uid === p0.metadata.uid, `${name}: same pod UID after the container exit (${p0.metadata.uid.slice(0, 8)})`);
    check(p1.status.containerStatuses[0].restartCount === r0 + 1, `${name}: restart count ${r0} -> ${p1.status.containerStatuses[0].restartCount}; last exit code ${last?.exitCode} (${last?.reason})`);
    const d = downloadSha();
    check(d.status === 200 && d.sha === FIXTURE_SHA, `${name} back Ready with its PVC data; download sha256 matches`);
  },

  async persistence() {
    const before = await nodes();
    const victims = ['metadata-db-0', 'storage-0', 'storage-1', 'storage-2'];
    const uid = () => Object.fromEntries(pods().filter((p) => victims.includes(p.metadata.name)).map((p) => [p.metadata.name, p.metadata.uid]));
    const pvcUid = () => Object.fromEntries(kjson('get', 'pvc').items.map((p) => [p.metadata.name, p.metadata.uid]));
    const [uidBefore, pvcBefore, manifestBefore] = [uid(), pvcUid(), manifest()];
    console.log(`  deleting ${victims.join(', ')}  ${stamp()}`);
    k('delete', 'pod', ...victims, '--wait=true');
    await waitReady('metadata-db', 1);
    await waitReady('storage', 3);
    await waitReady('metadata', 2);
    await until('all 3 storage nodes re-registered', async () => (await nodes()).every((n) => n.status === 'UP' && n.epoch > before.find((b) => b.id === n.id).epoch), 60_000, 2000);
    const uidAfter = uid();
    check(victims.every((v) => uidAfter[v] && uidAfter[v] !== uidBefore[v]), `recreated pods keep their names with new UIDs (${victims.map((v) => `${v}:${uidBefore[v].slice(0, 8)}->${uidAfter[v].slice(0, 8)}`).join(' ')})`);
    check(JSON.stringify(pvcUid()) === JSON.stringify(pvcBefore), `all ${Object.keys(pvcBefore).length} PVCs retained (same UIDs) across the pod recreation`);
    const after = await nodes();
    check(after.every((n) => n.epoch > before.find((b) => b.id === n.id).epoch), `storage nodes re-registered with new epochs (${after.map((n) => `${n.id}:${before.find((b) => b.id === n.id).epoch}->${n.epoch}`).join(' ')})`);
    const m = manifest();
    check(JSON.stringify(m) === JSON.stringify(manifestBefore), 'Metadata database survived its pod restart: manifest unchanged');
    const d = downloadSha();
    check(d.status === 200 && d.sha === FIXTURE_SHA, `chunks survived Storage pod restarts (PVCs): download sha256 matches (${d.status})`);
  },

  async readiness() {
    const before = restarts('replication');
    console.log(`  scale replication-db to 0  ${stamp()}`);
    k('scale', 'statefulset', 'replication-db', '--replicas=0');
    await until('replication pods unready', () => readyOf('replication').length === 0, 60_000);
    const running = pods().filter((p) => p.metadata.labels['app.kubernetes.io/name'] === 'replication' && p.status.phase === 'Running').length;
    check(readyEndpoints('replication') === 0, 'replication Service has 0 ready endpoints while its database is down (traffic excluded)');
    check(running === 2, 'replication pods keep Running (liveness /health unaffected)');
    for (const s of ['auth', 'metadata', 'registry']) check(readyEndpoints(s) === 2, `${s} keeps 2 ready endpoints (readiness checks only its own dependencies)`);
    k('scale', 'statefulset', 'replication-db', '--replicas=1');
    await waitReady('replication-db', 1);
    await waitReady('replication', 2);
    check(readyEndpoints('replication') === 2, 'replication back to 2 ready endpoints after the database returns');
    const after = restarts('replication');
    check(JSON.stringify(before) === JSON.stringify(after), `no container restarts during the outage (${JSON.stringify(after)})`);
  },

  async scaling() {
    const urls = [`http://metadata:7102/files/${S.fileId}`];
    const auth = inPod(`out(await login(INPUT.email, INPUT.password));`, S);
    const up = loadLoop(urls, 45_000, auth);
    await sleep(2000);
    k('scale', 'deployment', 'metadata', '--replicas=4');
    await waitReady('metadata', 4);
    await until('4 metadata endpoints', () => readyEndpoints('metadata') === 4, 30_000);
    check(true, 'metadata scaled 2 -> 4: 4 pods Ready, 4 ready endpoints');
    await sleep(8000);
    k('scale', 'deployment', 'metadata', '--replicas=2');
    await until('metadata back to 2', () => readyOf('metadata').length === 2 && pods().filter((p) => p.metadata.labels['app.kubernetes.io/name'] === 'metadata').length === 2, 120_000);
    check(readyEndpoints('metadata') === 2, 'metadata scaled 4 -> 2: 2 ready endpoints');
    const l = await up;
    check(l.fail === 0, `authenticated manifest reads during 2 -> 4 -> 2: ${l.ok} ok, ${l.fail} failed ${l.samples.join(' ')}`);
  },

  async ['storage-loss']() {
    const before = (await nodes()).find((n) => n.id === 'storage-2');
    const m0 = manifest();
    const onTwo = m0.filter((c) => c.replicas.includes('storage-2')).map((c) => c.id);
    console.log(`  chunks with a copy on storage-2: ${onTwo.join(', ')}; scale storage to 2  ${stamp()}`);
    const t = Date.now();
    k('scale', 'statefulset', 'storage', '--replicas=2');
    const down = await until('storage-2 DOWN recorded', async () => {
      const n = (await nodes()).find((x) => x.id === 'storage-2');
      return n.status === 'DOWN' && n.failure_epoch > before.failure_epoch ? n : undefined;
    }, 60_000, 500);
    const gap = (Date.parse(down.status_changed_at) - Date.parse(down.last_seen)) / 1000;
    await sleep(3000); // both Registry pods keep sweeping; a second transition would show up here
    const sinceS = `${Math.ceil((Date.now() - t) / 1000) + 5}s`;
    const transitions = readyOf('registry').map((p) => k('logs', p.metadata.name, `--since=${sinceS}`).split('\n')
      .filter((l) => l.includes('"event":"node_down"') && l.includes('"node_id":"storage-2"')).length);
    check(transitions.reduce((a, b) => a + b, 0) === 1, `exactly one DOWN transition for failure epoch ${down.failure_epoch} across both Registry pods (${transitions.join('+')})`);
    check(gap >= 15 && gap <= 17, `storage-2 DOWN recorded ${gap} s after its last heartbeat (${((Date.now() - t) / 1000).toFixed(1)} s after scale-down)`);
    await until('chunks repaired onto storage-0/1', () => manifest().every((c) => c.replicas.join() === 'storage-0,storage-1'), 90_000, 2000);
    const repairedS = ((Date.now() - t) / 1000).toFixed(1);
    const tasks = inPod(`out((await j(U.replication + '/replication/tasks?limit=200', { headers: OP })).body.data.tasks);`)
      .filter((x) => onTwo.includes(x.chunk_id));
    check(tasks.length === onTwo.length && tasks.every((x) => x.status === 'SUCCEEDED' && x.cause === 'NODE_DOWN' && x.failed_node === 'storage-2'),
      `${tasks.length} NODE_DOWN repairs for ${onTwo.length} affected chunks, all SUCCEEDED, done ${repairedS} s after scale-down`);
    const hold = 60_000 - (Date.now() - t);
    if (hold > 0) await sleep(hold);
    const absent = pods().every((p) => p.metadata.name !== 'storage-2');
    const d = downloadSha();
    check(absent && d.status === 200 && d.sha === FIXTURE_SHA, `storage-2 still absent after ${((Date.now() - t) / 1000).toFixed(0)} s; download sha256 matches`);
    k('scale', 'statefulset', 'storage', '--replicas=3');
    await waitReady('storage', 3);
    const back = await until('storage-2 UP', async () => { const n = (await nodes()).find((x) => x.id === 'storage-2'); return n.status === 'UP' ? n : undefined; }, 60_000, 1000);
    check(back.epoch > before.epoch, `storage-2 rejoined with its PVC and a new epoch (${before.epoch} -> ${back.epoch})`);
    await until('stale copies on storage-2 removed', () => inPod(`
      out((await Promise.all(INPUT.ids.map((id) => fetch(U.storage(2) + '/objects/' + id, { headers: ASMETA }).then((r) => r.status)))).every((s) => s === 404));`, { ids: onTwo }), 90_000, 3000);
    check(true, `stale copies of ${onTwo.length} chunks removed from storage-2 by cleanup (${((Date.now() - t) / 1000).toFixed(1)} s after scale-down)`);
    const final = downloadSha();
    check(final.status === 200 && final.sha === FIXTURE_SHA && manifest().every((c) => !c.replicas.includes('storage-2')), `after recovery: sha256 ${final.sha} and storage-2 not re-added to the file`);
  },
};

console.log(`# k8s gate ${stamp()} steps=${STEPS.join(',')}`);
console.log(`# context=${execFileSync('kubectl', ['config', 'current-context'], { encoding: 'utf8' }).trim()} server=${k('version', '-o', 'json') && JSON.parse(k('version', '-o', 'json')).serverVersion.gitVersion}`);
ensureProbe();
try {
  for (const s of STEPS) {
    console.log(`\n## ${s}  ${stamp()}`);
    if (!STEP[s]) throw new Error(`unknown step "${s}"`);
    if (NEEDS_FIXTURE.has(s) && !S.fileId) {
      throw new Error(`${s} needs the test file from "flow": add flow before it in --steps, or pass --state FILE written by an earlier "flow --state FILE" run`);
    }
    await STEP[s]();
  }
} catch (e) {
  check(false, `step aborted: ${e.message.split('\n')[0]}`);
} finally {
  console.log(`\n## restore  ${stamp()}`);
  try {
    const failedBefore = results.some((r) => !r.ok);
    const r = restoreLab();
    // a step that passed must leave the lab as it found it; after a failure, putting it back is the job
    if (r.length) check(failedBefore, `${failedBefore ? 'after the failure' : 'a passing step left the lab changed'}: restored ${r.join(', ')}`);
    else console.log('  lab in its normal shape: normal replica counts, no chaos rules');
  } catch (e) {
    check(false, `restoring the lab failed: ${e.message.split('\n')[0]}; run "node scripts/k8s-gate.mjs --steps restore,inventory"`);
  }
  try { k('delete', 'pod', 'strata-probe', '--wait=false'); } catch { /* best effort */ }
  if (STATE && S.fileId) writeFileSync(STATE, JSON.stringify({ email: S.email, password: S.password, fileId: S.fileId, chunks: S.chunks }), { mode: 0o600 });
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n# result ${failed ? `FAIL (${failed})` : 'PASS'}  ${results.length} checks  ${stamp()}`);
process.exitCode = failed ? 1 : 0;
