#!/usr/bin/env node
// Environment doctor: read-only checks that explain why the local profile would not start.
// It never prints secret values, never starts or stops anything, and never changes configuration.
// Exit code 1 if a REQUIRED check fails; OPTIONAL checks (Kubernetes tooling) only warn.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const rows = [];
const add = (level, name, ok, detail) => rows.push({ level, name, ok, detail });
const run = (cmd, args) => {
  try {
    return { ok: true, out: execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 }).trim() };
  } catch (e) {
    return { ok: false, out: String(e.stderr || e.message).trim().split('\n')[0] };
  }
};
const portOpen = (port) =>
  new Promise((resolve) => {
    const s = createConnection({ host: '127.0.0.1', port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(800, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });

// Node and dependencies
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const [maj, min] = process.versions.node.split('.').map(Number);
add('REQUIRED', 'node', maj === 24 && min >= 15, `v${process.versions.node} (engines: ${pkg.engines.node})`);
const deps = ['fastify', 'pg', 'prom-client', 'jose', 'typescript'].filter((d) => !existsSync(join(root, 'node_modules', d, 'package.json')));
add('REQUIRED', 'dependencies', deps.length === 0, deps.length ? `missing ${deps.join(', ')}: run npm ci` : 'node_modules complete (npm ci)');

// .env: key names only
const NEEDED = ['AUTH_DB_PASSWORD', 'METADATA_DB_PASSWORD', 'REGISTRY_DB_PASSWORD', 'REPLICATION_DB_PASSWORD', 'JWT_SECRET',
  'OPERATOR_TOKEN', 'TOKEN_METADATA', 'TOKEN_REGISTRY', 'TOKEN_REPLICATION', 'TOKEN_STORAGE', 'GRAFANA_ADMIN_PASSWORD'];
const envPath = join(root, '.env');
if (!existsSync(envPath)) {
  add('REQUIRED', '.env', false, 'missing: run node scripts/dev-secrets.mjs');
} else {
  const keys = new Map(readFileSync(envPath, 'utf8').split(/\r?\n/).map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
  const missing = NEEDED.filter((k) => !keys.get(k));
  const weak = NEEDED.filter((k) => keys.get(k) && keys.get(k).length < 16);
  add('REQUIRED', '.env', missing.length === 0 && weak.length === 0,
    missing.length ? `missing keys: ${missing.join(', ')}` : weak.length ? `values shorter than 16 chars: ${weak.join(', ')}` : `${NEEDED.length} keys present (values not shown)`);
  const ignored = run('git', ['-C', root, 'check-ignore', '-q', '.env']);
  add('REQUIRED', '.env ignored by git', ignored.ok, ignored.ok ? 'yes' : 'NOT ignored: never commit it');
}

// Docker and the four private databases
const docker = run('docker', ['version', '--format', '{{.Server.Version}}']);
add('REQUIRED', 'docker engine', docker.ok, docker.ok ? `server ${docker.out}` : `${docker.out} (start Docker Desktop)`);
if (docker.ok) {
  const ps = run('docker', ['ps', '--filter', 'label=com.docker.compose.project=strata-dev', '--format', '{{.Names}} {{.Status}}']);
  const lines = ps.ok ? ps.out.split('\n').filter(Boolean) : [];
  for (const db of ['auth-db', 'metadata-db', 'registry-db', 'replication-db']) {
    const line = lines.find((l) => l.includes(`-${db}-`));
    add('REQUIRED', `database ${db}`, !!line && line.includes('(healthy)'), line ? line.slice(line.indexOf(' ') + 1) : 'not running: npm run dev:db:up');
  }
  const mem = run('docker', ['info', '--format', '{{.MemTotal}}']);
  if (mem.ok) add('OPTIONAL', 'docker memory', Number(mem.out) >= 6e9, `${(Number(mem.out) / 1e9).toFixed(1)} GB (Minikube with 11 pods wants >= 6 GB)`);
}

// Ports: free before dev:up, or held by the profile after it
const PORTS = { auth: 7101, metadata: 7102, registry: 7104, replication: 7105, 'registry-b': 7106, 'replication-b': 7107, 'storage-0': 7110, 'storage-1': 7111, 'storage-2': 7112 };
const pidFile = join(root, 'logs', 'dev-pids.json');
const ours = existsSync(pidFile) ? JSON.parse(readFileSync(pidFile, 'utf8')) : [];
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
for (const [name, port] of Object.entries(PORTS)) {
  const open = await portOpen(port);
  const rec = ours.find((p) => p.name === name && alive(p.pid));
  let ready = '';
  if (open) {
    try {
      ready = ` /ready ${(await fetch(`http://127.0.0.1:${port}/ready`, { signal: AbortSignal.timeout(1500) })).status}`;
    } catch {
      ready = ' /ready no answer';
    }
  }
  const ok = !open || !!rec;
  add('REQUIRED', `port ${port} (${name})`, ok, open ? (rec ? `profile pid ${rec.pid}${ready}` : `held by another program${ready}`) : 'free');
}

// Kubernetes tooling (M5): optional for the local profile
for (const [tool, args] of [['kubectl', ['version', '--client', '-o', 'json']], ['minikube', ['version', '--short']]]) {
  const r = run(tool, args);
  const v = r.ok ? (tool === 'kubectl' ? JSON.parse(r.out).clientVersion.gitVersion : r.out) : r.out;
  add('OPTIONAL', tool, r.ok, v);
}

let failed = 0;
for (const r of rows) {
  const tag = r.ok ? 'OK  ' : r.level === 'REQUIRED' ? 'FAIL' : 'WARN';
  if (!r.ok && r.level === 'REQUIRED') failed++;
  console.log(`${tag} ${r.name.padEnd(26)} ${r.detail}`);
}
console.log(failed ? `${failed} required check(s) failed` : 'all required checks pass');
process.exitCode = failed ? 1 : 0;
