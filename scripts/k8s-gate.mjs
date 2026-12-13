#!/usr/bin/env node
// Kubernetes gate for the Minikube lab (context "strata", namespace "strata"). Every HTTP check runs
// INSIDE the cluster from a disposable probe pod, through the real ClusterIP Services and ordinal DNS
// (a port-forward pins one pod and dies with it). The probe pod is a test harness created and deleted
// here; it is not part of the deployment.
//
//   node scripts/k8s-gate.mjs [--steps inventory,flow,restart,persistence,readiness,scaling,storage-loss]
//
// Faults are limited to this lab namespace: pod deletions, scaling and one database scaled to zero,
// each restored before the next step. Exit code 1 if any check fails.
import { execFileSync, spawn } from 'node:child_process';

const NS = ['--context', 'strata', '-n', 'strata'];
const DEPLOYMENTS = { auth: 7101, metadata: 7102, registry: 7104, replication: 7105 };
const stepsArg = process.argv.indexOf('--steps');
const STEPS = stepsArg > 0 ? process.argv[stepsArg + 1].split(',') : ['inventory', 'flow', 'restart', 'container-exit', 'persistence', 'readiness', 'scaling', 'storage-loss'];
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

// ---- cluster state helpers ----
const pods = () => kjson('get', 'pods').items;
const isReady = (p) => p.status.phase === 'Running' && !p.metadata.deletionTimestamp && (p.status.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True');
const readyOf = (app) => pods().filter((p) => p.metadata.labels['app.kubernetes.io/name'] === app && isReady(p));
const restarts = (app) => Object.fromEntries(pods().filter((p) => p.metadata.labels['app.kubernetes.io/name'] === app)
  .map((p) => [p.metadata.name, (p.status.containerStatuses ?? []).reduce((a, c) => a + c.restartCount, 0)]));
const readyEndpoints = (svc) => kjson('get', 'endpointslices', '-l', `kubernetes.io/service-name=${svc}`).items
  .flatMap((s) => s.endpoints ?? []).filter((e) => e.conditions?.ready).length;
const waitReady = (app, n, ms = 180_000) => until(`${app} ${n} Ready`, () => readyOf(app).length === n, ms, 1500);

function ensureProbe() {
  const exists = pods().some((p) => p.metadata.name === 'strata-probe');
  if (exists) return;
  const pod = {
    apiVersion: 'v1', kind: 'Pod',
    metadata: { name: 'strata-probe', labels: { 'app.kubernetes.io/name': 'strata-probe', 'app.kubernetes.io/component': 'test-harness' } },
    spec: {
      automountServiceAccountToken: false,
      securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: 'RuntimeDefault' } },
      containers: [{
        name: 'probe', image: 'strata/storage:dev', imagePullPolicy: 'IfNotPresent',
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

// ---- shared state between steps ----
const S = {};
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
    const [uidBefore, pvcBefore] = [uid(), pvcUid()];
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
    check(JSON.stringify(m) === JSON.stringify(S.chunks), 'Metadata database survived its pod restart: manifest unchanged');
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
    await STEP[s]();
  }
} catch (e) {
  check(false, `step aborted: ${e.message.split('\n')[0]}`);
} finally {
  try { k('delete', 'pod', 'strata-probe', '--wait=false'); } catch { /* best effort */ }
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n# result ${failed ? `FAIL (${failed})` : 'PASS'}  ${results.length} checks  ${stamp()}`);
process.exitCode = failed ? 1 : 0;
