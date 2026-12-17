#!/usr/bin/env node
// CI stage 1: policy checks on .github/workflows/pipeline.yml (the rules a syntax linter does not know).
//   - triggers: pull_request, push to main and workflow_dispatch only (no pull_request_target, no tag loop)
//   - default token read-only; packages:write only in "push", contents:write only in "tag"
//   - stages run in order: lint -> unit + integration -> build -> push -> staging -> tag
//   - stages 5-8 only on a manual dispatch on main; "tag" only in mode=release, in environment "release"
//   - every action pinned to a full commit SHA; checkout never keeps the token
//   - no ${{ }} expression inside a run script (inputs reach scripts through env, never as code)
//   - every job has a timeout
// Usage: node scripts/ci/check-workflow.mjs [file]      exit 1 on any failure
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const file = process.argv[2] ?? join(root, '.github/workflows/pipeline.yml');
const wf = parse(readFileSync(file, 'utf8'));
const results = [];
const check = (ok, what) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
};
const jobs = wf.jobs ?? {};
const steps = Object.entries(jobs).flatMap(([id, j]) => (j.steps ?? []).map((s) => ({ job: id, ...s })));

const on = wf.on ?? wf[true]; // YAML 1.1 readers may turn the key "on" into true
const triggers = Object.keys(on ?? {}).sort();
check(triggers.join(',') === 'pull_request,push,workflow_dispatch', `triggers: ${triggers.join(', ')}`);
check(JSON.stringify(on?.push?.branches) === '["main"]' && !on?.push?.tags, 'push runs on main only, never on tags (no release-tag loop)');
check(JSON.stringify(wf.permissions) === '{"contents":"read"}', `default token permissions: ${JSON.stringify(wf.permissions)}`);

const ORDER = { lint: [], unit: ['lint'], integration: ['lint'], build: ['integration', 'unit'], push: ['build'], staging: ['push'], tag: ['staging'] };
check(JSON.stringify(Object.keys(jobs).sort()) === JSON.stringify(Object.keys(ORDER).sort()), `eight stages as seven jobs (6 and 7 share the cluster): ${Object.keys(jobs).join(', ')}`);
for (const [id, want] of Object.entries(ORDER)) {
  const got = [jobs[id]?.needs ?? []].flat().sort();
  check(JSON.stringify(got) === JSON.stringify(want), `${id} needs [${got.join(', ')}]`);
}
const TRUSTED = "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'";
for (const id of ['push', 'staging', 'tag']) check(String(jobs[id]?.if ?? '').includes(TRUSTED), `${id} runs only on a manual dispatch on main`);
check(String(jobs.tag?.if).includes("inputs.mode == 'release'") && jobs.tag?.environment === 'release', 'tag runs only in mode=release and waits for the protected "release" environment');
for (const [id, j] of Object.entries(jobs)) {
  const p = j.permissions ?? wf.permissions;
  const writes = Object.entries(p).filter(([, v]) => v === 'write').map(([k]) => k);
  const allowed = { push: ['packages'], tag: ['contents'] }[id] ?? [];
  check(JSON.stringify(writes) === JSON.stringify(allowed), `${id}: write scopes [${writes.join(', ')}]`);
  check(Number.isInteger(j['timeout-minutes']), `${id}: timeout ${j['timeout-minutes']} min`);
}
const unpinned = steps.filter((s) => s.uses && !/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/.test(s.uses)).map((s) => `${s.job}: ${s.uses}`);
check(unpinned.length === 0, `every action pinned to a full commit SHA${unpinned.length ? ' -- ' + unpinned.join('; ') : ` (${steps.filter((s) => s.uses).length} uses)`}`);
const keepsToken = steps.filter((s) => s.uses?.startsWith('actions/checkout@') && s.with?.['persist-credentials'] !== false).map((s) => s.job);
check(keepsToken.length === 0, `checkout never persists the token${keepsToken.length ? ' -- ' + keepsToken.join(', ') : ''}`);
const injected = steps.filter((s) => typeof s.run === 'string' && s.run.includes('${{')).map((s) => `${s.job}: ${s.name ?? s.run.slice(0, 40)}`);
check(injected.length === 0, `no \${{ }} expressions inside run scripts${injected.length ? ' -- ' + injected.join('; ') : ''}`);
const secretsIn = Object.entries(jobs).filter(([id, j]) => !['push', 'staging', 'tag'].includes(id) && /\$\{\{\s*secrets\./.test(JSON.stringify(j))).map(([id]) => id);
check(secretsIn.length === 0, `stages 1-4 (pull requests) use no secrets${secretsIn.length ? ' -- ' + secretsIn.join(', ') : ''}`);
check(jobs.staging?.concurrency?.group && jobs.staging.concurrency['cancel-in-progress'] === false, 'staging deployments are serialized and never cancelled mid-deploy');
// GitHub runs a step without `shell:` as `bash -e {0}`, which has no pipefail: `staging.mjs ... | tee log`
// then exits with tee's status and a failed staging turns the job green (seen in the first remote drill).
// Naming the shell `bash` makes GitHub use `bash --noprofile --norc -eo pipefail {0}` for every step.
const shells = steps.filter((s) => typeof s.run === 'string' && (s.shell ?? jobs[s.job]?.defaults?.run?.shell ?? wf.defaults?.run?.shell) !== 'bash').map((s) => `${s.job}: ${s.name ?? s.run.trim().split('\n')[0].slice(0, 40)}`);
check(shells.length === 0, `every run step uses bash with pipefail, so a failing command in a pipe fails the step${shells.length ? ` -- ${shells.length} steps without it, e.g. ${shells.slice(0, 3).join('; ')}` : ''}`);

const failed = results.filter((ok) => !ok).length;
console.log(`\n# workflow policy: ${failed ? `FAIL (${failed})` : 'PASS'}  ${results.length} checks`);
process.exitCode = failed ? 1 : 0;
