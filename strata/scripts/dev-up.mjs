#!/usr/bin/env node
// Local integration profile: starts the five services as independent processes (three Storage
// nodes) against the private compose databases. Each process gets only its own configuration.
// Logs go to logs/<name>.log, PIDs to logs/dev-pids.json (used by scripts/dev-down.mjs).
// Prerequisites: node scripts/dev-secrets.mjs, then npm run dev:db:up.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = join(root, '.env');
if (!existsSync(envFile)) {
  console.error('Missing .env. Run: node scripts/dev-secrets.mjs');
  process.exit(1);
}
const env = Object.fromEntries(
  readFileSync(envFile, 'utf8').split(/\r?\n/).map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]),
);
const need = (k) => {
  if (!env[k]) {
    console.error(`Missing ${k} in .env`);
    process.exit(1);
  }
  return env[k];
};
const host = '127.0.0.1';
const db = (svc, port) => `postgres://${svc}:${encodeURIComponent(need(`${svc.toUpperCase()}_DB_PASSWORD`))}@${host}:${port}/${svc}`;
const url = (port) => `http://${host}:${port}`;
const T = { metadata: need('TOKEN_METADATA'), replication: need('TOKEN_REPLICATION'), registry: need('TOKEN_REGISTRY'), storage: need('TOKEN_STORAGE') };
const tokens = (...names) => names.map((n) => `${n}=${T[n]}`).join(',');
const PORTS = { auth: 7101, metadata: 7102, registry: 7104, replication: 7105, registryB: 7106, replicationB: 7107, storage: [7110, 7111, 7112] };
const common = { HOST: '127.0.0.1', NODE_ENV: 'development', LOG_LEVEL: process.env.LOG_LEVEL ?? 'info' };
const OPERATOR = need('OPERATOR_TOKEN'); // only services with operator endpoints get it (not Auth)
const storageUrls = PORTS.storage.map((p, i) => `storage-${i}=${url(p)}`).join(',');

const services = [
  { name: 'auth', dir: 'services/auth', env: { PORT: PORTS.auth, DATABASE_URL: db('auth', 55441), JWT_SECRET: need('JWT_SECRET') } },
  {
    name: 'registry', dir: 'services/registry',
    env: {
      OPERATOR_TOKEN: OPERATOR, PORT: PORTS.registry, DATABASE_URL: db('registry', 55444), NODE_URLS: storageUrls, REPLICATION_URL: url(PORTS.replication),
      STRATA_SELF_TOKEN: T.registry, STRATA_CALLER_TOKENS: tokens('storage', 'metadata', 'replication'),
    },
  },
  {
    name: 'replication', dir: 'services/replication',
    env: {
      OPERATOR_TOKEN: OPERATOR, PORT: PORTS.replication, DATABASE_URL: db('replication', 55445), REGISTRY_URL: url(PORTS.registry), METADATA_URL: url(PORTS.metadata),
      STRATA_SELF_TOKEN: T.replication, STRATA_CALLER_TOKENS: tokens('metadata', 'registry'),
    },
  },
  {
    name: 'metadata', dir: 'services/metadata',
    env: {
      OPERATOR_TOKEN: OPERATOR, PORT: PORTS.metadata, DATABASE_URL: db('metadata', 55442), AUTH_URL: url(PORTS.auth), REGISTRY_URL: url(PORTS.registry),
      REPLICATION_URL: url(PORTS.replication), STRATA_SELF_TOKEN: T.metadata, STRATA_CALLER_TOKENS: tokens('replication'),
    },
  },
  // --ha: a second Registry and a second Replication process on the SAME databases, as two K8s pods would be.
  // B instances talk to each other, so NodeDown delivery and repair run through both pods.
  {
    name: 'registry-b', dir: 'services/registry', extra: true,
    env: {
      OPERATOR_TOKEN: OPERATOR, PORT: PORTS.registryB, DATABASE_URL: db('registry', 55444), NODE_URLS: storageUrls, REPLICATION_URL: url(PORTS.replicationB),
      STRATA_SELF_TOKEN: T.registry, STRATA_CALLER_TOKENS: tokens('storage', 'metadata', 'replication'),
    },
  },
  {
    name: 'replication-b', dir: 'services/replication', extra: true,
    env: {
      OPERATOR_TOKEN: OPERATOR, PORT: PORTS.replicationB, DATABASE_URL: db('replication', 55445), REGISTRY_URL: url(PORTS.registryB), METADATA_URL: url(PORTS.metadata),
      STRATA_SELF_TOKEN: T.replication, STRATA_CALLER_TOKENS: tokens('metadata', 'registry'),
    },
  },
  ...PORTS.storage.map((port, i) => ({
    name: `storage-${i}`, dir: 'services/storage',
    env: {
      OPERATOR_TOKEN: OPERATOR, PORT: port, NODE_ID: `storage-${i}`, DATA_DIR: join(root, 'data', `storage-${i}`), REGISTRY_URL: url(PORTS.registry), BASE_URL: url(port),
      STRATA_SELF_TOKEN: T.storage, STRATA_CALLER_TOKENS: tokens('metadata', 'replication'),
    },
  })),
];

// --only <name>[,<name>] starts just those processes (e.g. restart one Storage node after a failure test)
// and merges them into the existing PID file.
const onlyIdx = process.argv.indexOf('--only');
const only = onlyIdx > 0 ? new Set(process.argv[onlyIdx + 1].split(',')) : undefined;
const ha = process.argv.includes('--ha');
const selected = only ? services.filter((s) => only.has(s.name)) : services.filter((s) => ha || !s.extra);
if (only && selected.length !== only.size) {
  console.error(`--only expects names from: ${services.map((s) => s.name).join(', ')}`);
  process.exit(1);
}
const logs = join(root, 'logs');
mkdirSync(logs, { recursive: true });
const pidFile = join(logs, 'dev-pids.json');
const children = [];
for (const s of selected) {
  if (s.env.DATA_DIR) mkdirSync(s.env.DATA_DIR, { recursive: true });
  const out = openSync(join(logs, `${s.name}.log`), 'a');
  // Only PATH/SYSTEMROOT-style basics are inherited; no other service's secrets leak in.
  const base = Object.fromEntries(['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  const child = spawn(process.execPath, ['src/main.ts'], {
    cwd: join(root, s.dir),
    // HOSTNAME labels logs and metrics with the process name (pod label), e.g. replication vs replication-b.
    env: { ...base, ...common, HOSTNAME: s.name, ...Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, String(v)])) },
    stdio: ['ignore', out, out],
  });
  children.push({ name: s.name, pid: child.pid, port: s.env.PORT, proc: child });
  child.on('exit', (code, signal) => console.log(`${s.name} exited code=${code} signal=${signal}`));
  console.log(`started ${s.name.padEnd(12)} pid=${child.pid} ${url(s.env.PORT)}`);
}
const previous = only && existsSync(pidFile) ? JSON.parse(readFileSync(pidFile, 'utf8')).filter((p) => !only.has(p.name)) : [];
const order = services.map((s) => s.name);
const merged = [...previous, ...children.map(({ name, pid, port }) => ({ name, pid, port }))].sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
writeFileSync(pidFile, JSON.stringify(merged, null, 2));

function stopAll() {
  for (const c of children) if (c.proc.exitCode === null) c.proc.kill('SIGTERM');
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', stopAll);
process.on('SIGTERM', stopAll);
console.log(`PIDs in ${pidFile}. Ctrl+C here, or: node scripts/dev-down.mjs`);
