#!/usr/bin/env node
// Release bundles for the staging cluster (CI stages 5-7 and the rollback drill).
//
// A bundle is a directory with exactly what was deployed, so an ephemeral runner (or this laptop) can
// put a previous version back without any memory of its own:
//   images.lock.json  the five images as immutable references (registry digest, or image ID locally)
//   manifests.yaml    the rendered non-secret Kubernetes resources that use those references
//   bundle.json       commit, label, drill flags and the SHA-256 of both files
// Secrets are never part of a bundle; they keep the same names across versions (scripts/k8s-secrets.mjs).
//
//   lock-registry --registry ghcr.io/OWNER --tag SHA --out FILE   after docker push (CI stage 5)
//   lock-local    --tag TAG --out FILE [--profile strata]          images loaded into Minikube (rehearsal)
//   render        --lock FILE --out DIR [--label TEXT] [--unready DEPLOYMENT]
//   check         DIR                                             verify the bundle's checksums
//   deploy        DIR [--timeout 240]                             apply, wait for readiness, verify images
//   rollback      DIR [--timeout 300]                             restore DIR over a failed candidate
//   verify        DIR                                             running pods == the bundle's images
//
// --unready is the rollback drill: the candidate's readiness probe on one Deployment points at a path
// that does not exist, so its new pods never become Ready. maxUnavailable 0 keeps the old pods serving.
// Exit code 1 when a deployment does not become ready or the running images differ from the bundle.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAllDocuments, stringify } from 'yaml';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVICES = ['auth', 'metadata', 'registry', 'replication', 'storage'];
const WORKLOADS = { auth: 'deployment', metadata: 'deployment', registry: 'deployment', replication: 'deployment', storage: 'statefulset' };
const REPLICAS = { auth: 2, metadata: 2, registry: 2, replication: 2, storage: 3 };
const DRILL_PATH = '/__drill/never-ready';
const [cmd, ...rest] = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) flags[rest[i].slice(2)] = rest[i + 1]?.startsWith('--') || rest[i + 1] === undefined ? true : rest[++i];
  else pos.push(rest[i]);
}
const CONTEXT = flags.context ?? 'strata';
const t0 = Date.now();
const log = (m) => console.log(`[${new Date().toISOString()} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
const die = (m) => {
  console.error(`release: ${m}`);
  process.exit(2);
};
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const run = (bin, args, opts = {}) => execFileSync(bin, args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 32 << 20, ...opts }).trim();
const k = (...args) => run('kubectl', ['--context', CONTEXT, '-n', 'strata', ...args], { timeout: 600_000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const need = (name) => flags[name] && flags[name] !== true ? flags[name] : die(`missing --${name}`);
const readBundle = (dir) => {
  const meta = JSON.parse(readFileSync(join(dir, 'bundle.json'), 'utf8'));
  const lock = readFileSync(join(dir, 'images.lock.json'), 'utf8');
  const manifests = readFileSync(join(dir, 'manifests.yaml'), 'utf8');
  return { dir, meta, lockText: lock, lock: JSON.parse(lock), manifests };
};
const writeLock = (images, extra) => {
  const lock = { schema: 1, ...extra, images };
  mkdirSync(dirname(need('out')), { recursive: true });
  writeFileSync(flags.out, JSON.stringify(lock, null, 2) + '\n');
  for (const [s, v] of Object.entries(images)) log(`${s.padEnd(11)} ${v.ref}`);
};
// Container runtimes report refs with an implicit docker.io/ prefix.
const norm = (ref) => ref.replace(/^docker\.io\/(library\/)?/, '');

function checkBundle(b) {
  const problems = [];
  if (sha256(b.lockText) !== b.meta.sha256['images.lock.json']) problems.push('images.lock.json checksum');
  if (sha256(b.manifests) !== b.meta.sha256['manifests.yaml']) problems.push('manifests.yaml checksum');
  for (const s of SERVICES) if (!b.lock.images?.[s]?.ref || !/^sha256:[0-9a-f]{64}$/.test(b.lock.images[s].digest)) problems.push(`lock entry ${s}`);
  return problems;
}

/** Current pods of one service, ignoring pods that are already terminating. */
const podsOf = (svc) => JSON.parse(k('get', 'pods', '-l', `app.kubernetes.io/name=${svc}`, '-o', 'json')).items.filter((p) => !p.metadata.deletionTimestamp);
const ready = (p) => p.status.conditions?.some((c) => c.type === 'Ready' && c.status === 'True');

/** Every pod of every service is Ready and runs exactly the bundle's image (reference and digest). */
function compare(b) {
  const rows = [];
  for (const s of SERVICES) {
    const want = b.lock.images[s];
    const pods = podsOf(s);
    const bad = pods.filter((p) => {
      const st = p.status.containerStatuses?.find((c) => c.name === s) ?? p.status.containerStatuses?.[0];
      return !ready(p) || norm(p.spec.containers[0].image) !== norm(want.ref) || !st?.imageID?.endsWith(want.digest.slice('sha256:'.length));
    });
    rows.push({ service: s, pods: pods.length, want: REPLICAS[s], mismatched: bad.map((p) => p.metadata.name), digest: want.digest.slice(0, 19) });
  }
  return { ok: rows.every((r) => r.pods === r.want && r.mismatched.length === 0), rows };
}
async function verifyImages(b, timeoutMs) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const c = compare(b);
    if (c.ok || Date.now() > end) {
      for (const r of c.rows) log(`  ${r.service.padEnd(11)} ${r.pods}/${r.want} pods  ${r.mismatched.length ? 'MISMATCH ' + r.mismatched.join(',') : 'all on ' + r.digest + '...'}`);
      return c.ok;
    }
    await sleep(2000);
  }
}
/** Waits for every workload's rollout; returns the services that did not finish in time. */
function waitRollouts(timeoutS) {
  const end = Date.now() + timeoutS * 1000;
  const stuck = [];
  for (const s of SERVICES) {
    const left = Math.max(5, Math.round((end - Date.now()) / 1000));
    try {
      k('rollout', 'status', `${WORKLOADS[s]}/${s}`, `--timeout=${left}s`);
      log(`rollout ${s}: complete`);
    } catch (e) {
      log(`rollout ${s}: NOT complete within the deadline (${(e.stderr || e.message).toString().split('\n').find(Boolean)})`);
      stuck.push(s);
    }
  }
  return stuck;
}
const apply = (b) => {
  const out = run('kubectl', ['--context', CONTEXT, 'apply', '-f', '-'], { input: b.manifests, timeout: 300_000 });
  log(`applied ${b.dir}: ${out.split('\n').filter((l) => !l.endsWith(' unchanged')).length} changed object(s), ${out.split('\n').filter((l) => l.endsWith(' unchanged')).length} unchanged`);
};
const loadChecked = (dir) => {
  const b = readBundle(dir);
  const problems = checkBundle(b);
  if (problems.length) die(`bundle ${dir} failed its checks: ${problems.join(', ')}`);
  log(`bundle ${dir}: commit ${b.meta.commit?.slice(0, 7)} label "${b.meta.label}"${b.meta.unready ? ` (drill: ${b.meta.unready} never ready)` : ''}; checksums OK`);
  return b;
};

switch (cmd) {
  case 'lock-registry': {
    const registry = need('registry');
    const tag = need('tag');
    const images = {};
    for (const s of SERVICES) {
      const repoDigest = run('docker', ['image', 'inspect', '--format', '{{range .RepoDigests}}{{println .}}{{end}}', `${registry}/strata-${s}:${tag}`])
        .split('\n').find((d) => d.startsWith(`${registry}/strata-${s}@sha256:`));
      if (!repoDigest) die(`${s}: no registry digest for ${registry}/strata-${s}:${tag} (was it pushed?)`);
      images[s] = { ref: repoDigest, digest: repoDigest.split('@')[1] };
    }
    writeLock(images, { source: 'registry', commit: tag, created: new Date().toISOString() });
    break;
  }
  case 'lock-local': {
    const tag = need('tag');
    const profile = flags.profile ?? 'strata';
    const images = {};
    for (const s of SERVICES) {
      const id = JSON.parse(run('minikube', ['-p', profile, 'ssh', '--', `sudo crictl inspecti -o json docker.io/strata/${s}:${tag}`])).status.id;
      images[s] = { ref: `strata/${s}:${tag}`, digest: id };
    }
    writeLock(images, { source: 'minikube-local', commit: run('git', ['rev-parse', 'HEAD'], { cwd: root }), created: new Date().toISOString() });
    break;
  }
  case 'render': {
    const lock = JSON.parse(readFileSync(need('lock'), 'utf8'));
    const outDir = need('out');
    const docs = parseAllDocuments(run('kubectl', ['kustomize', join(root, 'deploy/k8s')])).map((d) => d.toJS()).filter(Boolean);
    let replaced = 0;
    for (const o of docs) {
      const svc = o.metadata?.name;
      if (!WORKLOADS[svc] || o.kind.toLowerCase() !== WORKLOADS[svc]) continue;
      const c = o.spec.template.spec.containers.find((x) => x.name === svc) ?? o.spec.template.spec.containers[0];
      c.image = lock.images[svc].ref;
      c.imagePullPolicy = 'IfNotPresent';
      o.spec.template.metadata.annotations = { ...o.spec.template.metadata.annotations, 'strata.dev/image-digest': lock.images[svc].digest };
      replaced++;
      if (flags.unready === svc) {
        if (o.kind !== 'Deployment') die('--unready applies to a Deployment (a StatefulSet would block on its first pod)');
        c.readinessProbe.httpGet.path = DRILL_PATH;
        o.spec.strategy = { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } };
      }
    }
    if (replaced !== SERVICES.length) die(`expected 5 workloads in deploy/k8s, found ${replaced}`);
    if (flags.unready && !WORKLOADS[flags.unready]) die(`--unready ${flags.unready}: not a service`);
    mkdirSync(outDir, { recursive: true });
    const manifests = docs.map((d) => stringify(d, { lineWidth: 0 })).join('---\n');
    const lockText = JSON.stringify(lock, null, 2) + '\n';
    writeFileSync(join(outDir, 'manifests.yaml'), manifests);
    writeFileSync(join(outDir, 'images.lock.json'), lockText);
    const meta = {
      schema: 1, commit: lock.commit, label: flags.label ?? lock.commit, rendered: new Date().toISOString(),
      unready: flags.unready ?? null, sha256: { 'images.lock.json': sha256(lockText), 'manifests.yaml': sha256(manifests) },
    };
    writeFileSync(join(outDir, 'bundle.json'), JSON.stringify(meta, null, 2) + '\n');
    log(`rendered ${outDir}: ${docs.length} objects, label "${meta.label}"${meta.unready ? `, DRILL: ${meta.unready} readiness -> ${DRILL_PATH}` : ''}`);
    break;
  }
  case 'check': {
    loadChecked(pos[0] ?? die('usage: check DIR'));
    break;
  }
  case 'deploy': {
    const b = loadChecked(pos[0] ?? die('usage: deploy DIR'));
    apply(b);
    const stuck = waitRollouts(Number(flags.timeout ?? 240));
    const ok = stuck.length === 0 && (await verifyImages(b, 30_000));
    log(ok ? `DEPLOYED ${b.meta.label}: all 11 application pods Ready on the bundle's images` : `DEPLOY FAILED ${b.meta.label}: ${stuck.length ? 'not ready: ' + stuck.join(', ') : 'running images differ from the bundle'}`);
    process.exitCode = ok ? 0 : 1;
    break;
  }
  case 'rollback': {
    const b = loadChecked(pos[0] ?? die('usage: rollback DIR'));
    log(`ROLLBACK to ${b.meta.label}: re-applying the previous bundle (pod templates, images and config together)`);
    apply(b);
    let stuck = waitRollouts(Number(flags.timeout ?? 300));
    // A StatefulSet keeps a broken pod until it is replaced; replace only pods not on the bundle's image, one at a time.
    if (stuck.includes('storage')) {
      for (const p of podsOf('storage').sort((a, c) => c.metadata.name.localeCompare(a.metadata.name))) {
        if (norm(p.spec.containers[0].image) === norm(b.lock.images.storage.ref)) continue;
        log(`replacing ${p.metadata.name} (still on ${p.spec.containers[0].image}); its PVC is kept`);
        const oldUid = p.metadata.uid;
        k('delete', 'pod', p.metadata.name, '--wait=true', '--timeout=120s');
        const end = Date.now() + 180_000;
        while (!podsOf('storage').some((x) => x.metadata.name === p.metadata.name && x.metadata.uid !== oldUid && ready(x))) {
          if (Date.now() > end) break;
          await sleep(2000);
        }
      }
      stuck = waitRollouts(120);
    }
    const ok = stuck.length === 0 && (await verifyImages(b, 60_000));
    log(ok ? `ROLLBACK COMPLETE: every application pod is Ready on ${b.meta.label}` : `ROLLBACK INCOMPLETE: ${stuck.join(', ') || 'image mismatch'}`);
    process.exitCode = ok ? 0 : 1;
    break;
  }
  case 'verify': {
    const b = loadChecked(pos[0] ?? die('usage: verify DIR'));
    process.exitCode = (await verifyImages(b, 1000)) ? 0 : 1;
    break;
  }
  default:
    die('commands: lock-registry, lock-local, render, check, deploy, rollback, verify (see the header of this file)');
}
