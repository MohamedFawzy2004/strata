#!/usr/bin/env node
// Prints the Kubernetes Secrets for namespaces "strata" and "strata-monitoring" (skip the latter with
// --app-only) built from strata/.env, for piping into kubectl:
//   node scripts/k8s-secrets.mjs | kubectl apply -f -
// Nothing is written to disk. Each Secret holds only what its owner needs (least privilege):
// a service gets its own DATABASE_URL, its own STRATA_SELF_TOKEN and the tokens of the callers it accepts.
// See deploy/k8s/<service>/secret.yaml for the shape with placeholder values.
import { existsSync, readFileSync } from 'node:fs';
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
const T = { metadata: need('TOKEN_METADATA'), replication: need('TOKEN_REPLICATION'), registry: need('TOKEN_REGISTRY'), storage: need('TOKEN_STORAGE') };
const callers = (...names) => names.map((n) => `${n}=${T[n]}`).join(',');
const dbUrl = (svc) => `postgres://${svc}:${encodeURIComponent(need(`${svc.toUpperCase()}_DB_PASSWORD`))}@${svc}-db:5432/${svc}`;
const operator = need('OPERATOR_TOKEN');

const secrets = {
  'auth-db': { POSTGRES_PASSWORD: need('AUTH_DB_PASSWORD') },
  'metadata-db': { POSTGRES_PASSWORD: need('METADATA_DB_PASSWORD') },
  'registry-db': { POSTGRES_PASSWORD: need('REGISTRY_DB_PASSWORD') },
  'replication-db': { POSTGRES_PASSWORD: need('REPLICATION_DB_PASSWORD') },
  // Auth has no operator endpoints, so it never receives the operator token.
  'auth-secrets': { DATABASE_URL: dbUrl('auth'), JWT_SECRET: need('JWT_SECRET') },
  'metadata-secrets': { DATABASE_URL: dbUrl('metadata'), STRATA_SELF_TOKEN: T.metadata, STRATA_CALLER_TOKENS: callers('replication'), OPERATOR_TOKEN: operator },
  'registry-secrets': { DATABASE_URL: dbUrl('registry'), STRATA_SELF_TOKEN: T.registry, STRATA_CALLER_TOKENS: callers('storage', 'metadata', 'replication'), OPERATOR_TOKEN: operator },
  'replication-secrets': { DATABASE_URL: dbUrl('replication'), STRATA_SELF_TOKEN: T.replication, STRATA_CALLER_TOKENS: callers('metadata', 'registry'), OPERATOR_TOKEN: operator },
  'storage-secrets': { STRATA_SELF_TOKEN: T.storage, STRATA_CALLER_TOKENS: callers('metadata', 'replication'), OPERATOR_TOKEN: operator },
};
// Monitoring lives in its own namespace; Grafana gets only its admin login (Prometheus needs no secret).
const monitoring = { 'grafana-admin': { GF_SECURITY_ADMIN_USER: 'admin', GF_SECURITY_ADMIN_PASSWORD: need('GRAFANA_ADMIN_PASSWORD') } };
const withNs = (ns, map) => Object.entries(map).map(([name, data]) => [ns, name, data]);
const docs = [...withNs('strata', secrets), ...(process.argv.includes('--app-only') ? [] : withNs('strata-monitoring', monitoring))].map(([namespace, name, data]) => ({
  apiVersion: 'v1',
  kind: 'Secret',
  type: 'Opaque',
  metadata: { name, namespace, labels: { 'app.kubernetes.io/part-of': 'strata' } },
  data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, Buffer.from(v).toString('base64')])),
}));
process.stdout.write(JSON.stringify({ apiVersion: 'v1', kind: 'List', items: docs }));
