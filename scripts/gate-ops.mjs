#!/usr/bin/env node
// Operational gate for the local profile (M1): every process answers /health, /ready and /metrics;
// then one service's private database is stopped, only that service turns unready (liveness stays
// 200, the others stay ready), and readiness recovers after the database is restored.
// Usage: node scripts/gate-ops.mjs [--break replication]   (needs scripts/dev-up.mjs running)
// It only stops/starts the named strata-dev compose database, never any other container.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pidFile = join(root, 'logs', 'dev-pids.json');
if (!existsSync(pidFile)) {
  console.error('Start the profile first: node scripts/dev-up.mjs');
  process.exit(2);
}
const procs = JSON.parse(readFileSync(pidFile, 'utf8'));
const breakIdx = process.argv.indexOf('--break');
const victim = breakIdx > 0 ? process.argv[breakIdx + 1] : 'replication';
if (!['auth', 'metadata', 'registry', 'replication'].includes(victim)) {
  console.error('--break must be one of auth, metadata, registry, replication');
  process.exit(2);
}
let failures = 0;
const check = (ok, msg) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!ok) failures++;
};
const stamp = () => new Date().toISOString();

async function probe(p) {
  const base = `http://127.0.0.1:${p.port}`;
  const get = async (path) => {
    try {
      const res = await fetch(base + path, { signal: AbortSignal.timeout(3000) });
      return { status: res.status, body: await res.text(), rid: res.headers.get('x-request-id') };
    } catch (err) {
      return { status: 0, body: String(err), rid: null };
    }
  };
  const [health, ready, metrics] = await Promise.all([get('/health'), get('/ready'), get('/metrics')]);
  const samples = metrics.body.split('\n').filter((l) => l && !l.startsWith('#'));
  return {
    name: p.name, health: health.status, ready: ready.status, metrics: metrics.status,
    readyBody: ready.body.slice(0, 300), samples: samples.length,
    hasHttp: metrics.body.includes('strata_http_requests_total'), hasReady: /strata_ready(\{[^}]*\})? 1/.test(metrics.body) || /strata_ready(\{[^}]*\})? 0/.test(metrics.body),
    envelope: (() => { try { const j = JSON.parse(health.body); return j.success === true && !!j.meta?.request_id; } catch { return false; } })(),
    rid: health.rid,
  };
}
const probeAll = () => Promise.all(procs.map(probe));
function table(rows) {
  for (const r of rows) {
    console.log(`  ${r.name.padEnd(12)} health=${r.health} ready=${r.ready} metrics=${r.metrics} samples=${r.samples} envelope=${r.envelope} x-request-id=${r.rid ? 'yes' : 'no'}`);
  }
}
async function waitFor(name, status, timeoutMs) {
  const p = procs.find((x) => x.name === name);
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const r = await probe(p);
    if (r.ready === status) return r;
    await new Promise((res) => setTimeout(res, 500));
  }
  return probe(p);
}
const compose = (...args) =>
  execFileSync('docker', ['compose', '--env-file', join(root, '.env'), '-f', join(root, 'deploy', 'compose.yaml'), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

console.log(`# gate-ops ${stamp()}  processes=${procs.length}  break=${victim}-db`);
console.log('\n## 1. Baseline');
for (const p of procs) await waitFor(p.name, 200, 30_000);
const baseline = await probeAll();
table(baseline);
for (const r of baseline) {
  check(r.health === 200 && r.envelope && !!r.rid, `${r.name} /health 200 with envelope and X-Request-ID`);
  check(r.ready === 200, `${r.name} /ready 200`);
  check(r.metrics === 200 && r.hasHttp && r.hasReady && r.samples > 10, `${r.name} /metrics exposition (${r.samples} samples)`);
}

console.log(`\n## 2. Stop ${victim}-db (strata-dev compose project only)  ${stamp()}`);
compose('stop', `${victim}-db`);
// Every process of the victim service shares its database (e.g. replication and replication-b under --ha).
const serviceOf = (name) => name.replace(/-b$/, '');
const victims = procs.filter((p) => serviceOf(p.name) === victim).map((p) => p.name);
const downs = [];
for (const v of victims) downs.push(await waitFor(v, 503, 20_000));
const down = downs[0];
const during = await probeAll();
table(during);
console.log(`  ${victim} /ready body: ${down.readyBody}`);
for (const d of downs) check(d.ready === 503, `${d.name} /ready 503 while its database is down`);
for (const v of victims) check(during.find((r) => r.name === v).health === 200, `${v} /health stays 200 (no restart storm)`);
for (const r of during.filter((x) => !victims.includes(x.name))) {
  check(r.ready === 200, `${r.name} unaffected: /ready 200 (readiness checks only its own dependencies)`);
}

console.log(`\n## 3. Restore ${victim}-db  ${stamp()}`);
compose('start', `${victim}-db`);
const backs = [];
for (const v of victims) backs.push(await waitFor(v, 200, 90_000));
const after = await probeAll();
table(after);
for (const b of backs) check(b.ready === 200, `${b.name} /ready recovers to 200 without a process restart`);
check(after.every((r) => r.ready === 200 && r.health === 200), 'all processes healthy and ready after restore');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
check(procs.every((p) => alive(p.pid)), `original PIDs still alive (${procs.map((p) => p.pid).join(',')}): nothing was restarted`);

console.log(`\n# result ${failures === 0 ? 'PASS' : `FAIL (${failures})`}  ${stamp()}`);
process.exitCode = failures === 0 ? 0 : 1;
