#!/usr/bin/env node
// CI stages 6-7 and the rescue, in ONE process against ONE cluster (the cluster is held from deploy to
// rollback). The same script runs on the ephemeral CI runner and on the local Minikube lab.
//
//   node scripts/ci/staging.mjs --baseline DIR --candidate DIR --work DIR
//
//   1. deploy the known-good baseline bundle and smoke it       (fails here = no baseline: stop, no tag)
//   2. seed one file on the baseline                            (the bytes that must survive)
//   3. deploy the candidate bundle and wait for real readiness   (stage 6)
//   4. smoke the candidate and re-read the seeded file           (stage 7)
//   5. on any failure in 3-4: restore the baseline bundle, verify every pod's image digest, re-read the
//      seeded file byte-exact and smoke again. The run still FAILS: a rescued candidate is not a release.
//
// Writes WORK/staging-summary.json. Exit 0 only when the candidate passed deploy and smoke.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || !process.argv[i + 1]) {
    console.error(`usage: staging.mjs --baseline DIR --candidate DIR --work DIR  (missing --${name})`);
    process.exit(2);
  }
  return process.argv[i + 1];
};
const baseline = arg('baseline');
const candidate = arg('candidate');
const work = arg('work');
mkdirSync(work, { recursive: true });
const seed = join(work, 'seed-state.json');
rmSync(seed, { force: true });
const meta = (dir) => JSON.parse(readFileSync(join(dir, 'bundle.json'), 'utf8'));
const t0 = Date.now();
const steps = [];
const step = (name, script, args) => {
  console.log(`\n===== ${name}  (+${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  const r = spawnSync(process.execPath, [join(root, script), ...args], { stdio: 'inherit' });
  const ok = r.status === 0;
  steps.push({ name, ok, exit: r.status, at_s: Math.round((Date.now() - t0) / 1000) });
  console.log(`===== ${name}: ${ok ? 'OK' : `FAILED (exit ${r.status})`}`);
  return ok;
};
const summary = {
  baseline: { dir: baseline, label: meta(baseline).label, commit: meta(baseline).commit },
  candidate: { dir: candidate, label: meta(candidate).label, commit: meta(candidate).commit, drill: meta(candidate).unready },
  result: null, rescued: null, steps,
};
const finish = (result, rescued, code) => {
  Object.assign(summary, { result, rescued, finished: new Date().toISOString(), duration_s: Math.round((Date.now() - t0) / 1000) });
  writeFileSync(join(work, 'staging-summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(`\n# staging result: ${result}${rescued === null ? '' : rescued ? ' (baseline restored and verified)' : ' (RESCUE FAILED: manual action needed)'}`);
  process.exit(code);
};

const smoke = ['scripts/k8s-gate.mjs', ['--steps', 'inventory,flow,cleanup']];
if (!step('baseline: deploy', 'scripts/ci/release.mjs', ['deploy', baseline])) finish('BASELINE_FAILED', null, 1);
if (!step('baseline: smoke', ...smoke)) finish('BASELINE_FAILED', null, 1);
if (!step('baseline: seed a file', 'scripts/k8s-gate.mjs', ['--steps', 'flow', '--state', seed])) finish('BASELINE_FAILED', null, 1);

const candidateOk = step('candidate: deploy (stage 6)', 'scripts/ci/release.mjs', ['deploy', candidate, '--timeout', '180'])
  && step('candidate: smoke (stage 7)', ...smoke)
  && step('candidate: seeded file intact', 'scripts/k8s-gate.mjs', ['--steps', 'verify-seed', '--state', seed]);
if (candidateOk) finish('CANDIDATE_PASSED', null, 0);

const rescued = step('rollback: restore baseline bundle', 'scripts/ci/release.mjs', ['rollback', baseline])
  && step('rollback: digests match baseline', 'scripts/ci/release.mjs', ['verify', baseline])
  && step('rollback: seeded file byte-exact', 'scripts/k8s-gate.mjs', ['--steps', 'inventory,verify-seed', '--state', seed])
  && step('rollback: smoke', ...smoke);
finish('CANDIDATE_FAILED', rescued, 1);
