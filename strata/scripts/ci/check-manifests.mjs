#!/usr/bin/env node
// CI stage 1: static checks that need no cluster and no running service.
//   - deploy/k8s and deploy/monitoring render with kustomize and meet the deployment rules
//   - the committed API contracts match the frozen operation inventory (static API drift check)
// The live drift check (regenerate OpenAPI from running services and diff) runs in stage 3.
// Usage: node scripts/ci/check-manifests.mjs      exit 1 on any failure
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAllDocuments } from 'yaml';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const results = [];
const check = (ok, what) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
};
const render = (dir) => parseAllDocuments(execFileSync('kubectl', ['kustomize', join(root, dir)], { encoding: 'utf8' }))
  .map((d) => d.toJS()).filter(Boolean);

// ---- per-service files (assignment section 8: deployment.yaml, service.yaml, configmap.yaml, secret.yaml) ----
for (const svc of ['auth', 'metadata', 'registry', 'replication', 'storage']) {
  const missing = ['deployment.yaml', 'service.yaml', 'configmap.yaml', 'secret.yaml'].filter((f) => !existsSync(join(root, 'deploy/k8s', svc, f)));
  check(missing.length === 0, `deploy/k8s/${svc}: deployment, service, configmap and secret files present${missing.length ? ` (missing ${missing.join(', ')})` : ''}`);
  const secrets = parseAllDocuments(readFileSync(join(root, 'deploy/k8s', svc, 'secret.yaml'), 'utf8')).map((d) => d.toJS()).filter(Boolean);
  const values = secrets.flatMap((s) => Object.values(s.stringData ?? {}).concat(Object.values(s.data ?? {})));
  check(secrets.every((s) => s.kind === 'Secret') && values.length > 0 && values.every((v) => /<[a-z_]+>/.test(String(v))),
    `deploy/k8s/${svc}/secret.yaml is a template: every value holds a <placeholder>`);
}

// ---- application manifests ----
const app = render('deploy/k8s');
const of = (kind, name) => app.find((o) => o.kind === kind && o.metadata.name === name);
check(!app.some((o) => o.kind === 'Secret'), 'no Secret objects in deploy/k8s (Secrets come only from scripts/k8s-secrets.mjs)');
const WANT = { auth: ['Deployment', 2], metadata: ['Deployment', 2], registry: ['Deployment', 2], replication: ['Deployment', 2], storage: ['StatefulSet', 3] };
for (const [name, [kind, replicas]] of Object.entries(WANT)) {
  const w = of(kind, name);
  check(w?.spec.replicas === replicas, `${kind} ${name}: replicas ${w?.spec.replicas} (want ${replicas})`);
  if (!w) continue;
  const pod = w.spec.template.spec;
  const c = pod.containers.find((x) => x.name === name) ?? pod.containers[0];
  const sc = c.securityContext ?? {};
  const problems = [];
  if (!new RegExp(`^strata/${name}:[\\w.-]+$`).test(c.image) || c.image.endsWith(':latest')) problems.push(`image ${c.image}`);
  for (const r of ['cpu', 'memory']) if (!c.resources?.requests?.[r] || !c.resources?.limits?.[r]) problems.push(`${r} request/limit`);
  for (const p of ['startupProbe', 'livenessProbe', 'readinessProbe']) if (!c[p]) problems.push(p);
  if (c.readinessProbe?.httpGet?.path !== '/ready' || c.livenessProbe?.httpGet?.path !== '/health') problems.push('probe paths');
  if (!(pod.securityContext?.runAsNonRoot || sc.runAsNonRoot)) problems.push('runAsNonRoot');
  if (sc.readOnlyRootFilesystem !== true) problems.push('readOnlyRootFilesystem');
  if (sc.allowPrivilegeEscalation !== false) problems.push('allowPrivilegeEscalation');
  if (!sc.capabilities?.drop?.includes('ALL')) problems.push('capabilities drop ALL');
  if (pod.automountServiceAccountToken !== false) problems.push('automountServiceAccountToken');
  if (!pod.terminationGracePeriodSeconds) problems.push('terminationGracePeriodSeconds');
  check(problems.length === 0, `${name}: image tag, requests/limits, 3 probes, non-root, read-only root, no capabilities${problems.length ? ' -- missing: ' + problems.join(', ') : ''}`);
}
for (const db of ['auth-db', 'metadata-db', 'registry-db', 'replication-db']) {
  const s = of('StatefulSet', db);
  check(s?.spec.replicas === 1 && s.spec.volumeClaimTemplates?.length === 1, `${db}: private database, 1 replica with its own volume claim`);
}
// On a fresh volume the postgres image first runs a temporary server on the Unix socket only, then restarts.
// pg_isready without -h asks that socket, reports ready during init, and clients connecting over TCP are cut
// off ("Connection terminated unexpectedly", seen in a CI unit job). Every readiness check must use TCP.
const dbProbes = app.filter((o) => o.kind === 'StatefulSet' && o.metadata.name.endsWith('-db'))
  .flatMap((s) => s.spec.template.spec.containers.flatMap((c) => ['readinessProbe', 'livenessProbe'].map((p) => [`${s.metadata.name} ${p}`, c[p]?.exec?.command ?? []])));
const composeChecks = [...readFileSync(join(root, 'deploy/compose.yaml'), 'utf8').matchAll(/pg_isready[^"\]]*/g)].map((m) => ['compose healthcheck', m[0].split(/\s+/)]);
const socketOnly = [...dbProbes, ...composeChecks].filter(([, cmd]) => cmd.includes('pg_isready') && !cmd.some((a, i) => (a === '-h' && cmd[i + 1] === '127.0.0.1') || a === '--host=127.0.0.1')).map(([w]) => w);
check(dbProbes.length === 8 && composeChecks.length > 0 && socketOnly.length === 0,
  `every pg_isready check uses TCP (-h 127.0.0.1), not the init-time socket${socketOnly.length ? ' -- socket only: ' + socketOnly.join('; ') : ` (${dbProbes.length} probes, ${composeChecks.length} compose check)`}`);
const svc = app.filter((o) => o.kind === 'Service');
for (const name of ['auth', 'metadata', 'registry', 'replication']) {
  const s = svc.find((x) => x.metadata.name === name);
  check(s && (s.spec.type ?? 'ClusterIP') === 'ClusterIP' && s.spec.clusterIP !== 'None', `Service ${name} is ClusterIP (no NodePort or LoadBalancer)`);
}
check(svc.find((x) => x.metadata.name === 'storage')?.spec.clusterIP === 'None', 'Service storage is headless (ordinal DNS for the StatefulSet)');
check(!svc.some((s) => ['NodePort', 'LoadBalancer'].includes(s.spec.type)) && !app.some((o) => o.kind === 'Ingress'), 'nothing exposed outside the cluster (no NodePort, LoadBalancer or Ingress)');

// ---- monitoring manifests ----
const mon = render('deploy/monitoring');
const ns = mon.find((o) => o.kind === 'Namespace');
check(ns?.metadata.labels?.['pod-security.kubernetes.io/enforce'] === 'restricted', 'strata-monitoring enforces Pod Security "restricted"');
const role = mon.find((o) => o.kind === 'Role');
const verbs = role?.rules.flatMap((r) => r.verbs) ?? [];
check(role?.metadata.namespace === 'strata' && role.rules.every((r) => r.resources.every((x) => x === 'pods')) && verbs.every((v) => ['get', 'list', 'watch'].includes(v)),
  `Prometheus Role: read-only on pods in namespace strata (${[...new Set(verbs)].join('/')})`);
check(!mon.some((o) => o.kind === 'ClusterRole' || o.kind === 'ClusterRoleBinding' || o.kind === 'Secret'), 'monitoring has no cluster-wide role and no Secret objects');
const dash = JSON.parse(readFileSync(join(root, 'deploy/monitoring/grafana/dashboards/strata-overview.json'), 'utf8'));
const generated = execFileSync('node', [join(root, 'deploy/monitoring/grafana/build-dashboard.mjs'), '--stdout'], { encoding: 'utf8' });
check(JSON.stringify(JSON.parse(generated)) === JSON.stringify(dash), 'Grafana dashboard JSON matches its generator (build-dashboard.mjs)');

// ---- static API drift: committed OpenAPI documents vs the frozen operation inventory ----
const { operations } = JSON.parse(readFileSync(join(root, 'contracts/operations.json'), 'utf8'));
const count = (p) => operations.filter((o) => p.test(o.id)).length;
check(count(/^B\d\d$/) === 24 && count(/^O\d\d$/) === 15 && count(/^X\d\d$/) === 1,
  `operation inventory: ${count(/^B\d\d$/)} business, ${count(/^O\d\d$/)} common, ${count(/^X\d\d$/)} extension (want 24/15/1)`);
const docs = {};
const missing = [];
for (const op of operations) {
  for (const s of op.service === 'all' ? Object.keys(WANT) : [op.service]) {
    docs[s] ??= JSON.parse(readFileSync(join(root, `contracts/openapi/${s}.json`), 'utf8'));
    const path = op.path.replace(/:(\w+)/g, '{$1}');
    if (!docs[s].paths?.[path]?.[op.method.toLowerCase()]) missing.push(`${op.id} ${s} ${op.method} ${op.path}`);
  }
}
check(missing.length === 0, `every inventory operation is in its service's committed OpenAPI document${missing.length ? ' -- missing: ' + missing.join('; ') : ''}`);

const failed = results.filter((ok) => !ok).length;
console.log(`\n# manifests and contracts: ${failed ? `FAIL (${failed})` : 'PASS'}  ${results.length} checks`);
process.exitCode = failed ? 1 : 0;
