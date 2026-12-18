#!/usr/bin/env node
// Project lint: the architectural and hygiene rules that a generic linter does not know about.
//   1. service-imports    a service never imports another service's code (shared code lives in packages/kit)
//   2. service-sql        a service's SQL names only tables created by its own migrations (private databases)
//   3. service-database   a service reads only its own DATABASE_URL, never another service's connection string
//   4. tracked-secrets    no .env/key files tracked, no key material, and no value from the local .env in tracked files
//   5. private-material   the brief, course files and other private documents stay outside Git
//   6. test-hygiene       no focused (.only) or disabled (.skip/.todo) tests
//   7. line-endings       tracked text files use LF
// Exit code 1 if any rule fails. Values of secrets are never printed.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const rel = (p) => relative(root, p).split(sep).join('/');
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const TEXT = /\.(ts|mjs|js|json|sql|md|ya?ml|txt|css|html|svg|sh|dockerignore|gitignore|gitattributes|editorconfig|env\.example)$|(^|\/)(Dockerfile|Makefile|\.gitignore|\.gitattributes|\.dockerignore|\.editorconfig)$/;
const read = (p) => readFileSync(join(root, p), 'utf8');

const services = readdirSync(join(root, 'services'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
const results = [];
const check = (name, problems, summary) => results.push({ name, problems, summary });

// Tables owned by each service, from its own migrations.
const tables = Object.fromEntries(services.map((s) => {
  const dir = join(root, 'services', s, 'migrations');
  const sql = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.sql')).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n') : '';
  return [s, [...sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?([a-z_][a-z0-9_]*)/gi)].map((m) => m[1].toLowerCase())];
}));
const sourceFiles = (svc) => tracked.filter((f) => f.startsWith(`services/${svc}/`) && /\.(ts|mjs|js)$/.test(f));

// 1. service-imports
{
  const problems = [];
  for (const svc of services) {
    for (const f of sourceFiles(svc)) {
      for (const m of read(f).matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
        const spec = m[1];
        if (!spec.startsWith('.')) continue;
        const target = rel(resolve(root, dirname(f), spec));
        const other = /^services\/([^/]+)\//.exec(target)?.[1];
        if (other && other !== svc) problems.push(`${f} imports ${spec} (service ${other})`);
      }
    }
  }
  check('service-imports', problems, `${services.length} services, imports stay inside each service or go through @strata/kit`);
}

// 2. service-sql
{
  const problems = [];
  for (const svc of services) {
    const foreign = services.filter((o) => o !== svc).flatMap((o) => tables[o].filter((t) => !tables[svc].includes(t)).map((t) => [o, t]));
    for (const f of sourceFiles(svc)) {
      const text = read(f);
      for (const [owner, t] of foreign) {
        const re = new RegExp(`\\b(FROM|JOIN|INTO|UPDATE|TABLE|TRUNCATE)\\s+${t}\\b`, 'i');
        if (re.test(text)) problems.push(`${f} uses table ${t} owned by ${owner}`);
      }
    }
  }
  const counts = services.map((s) => `${s}:${tables[s].length}`).join(' ');
  check('service-sql', problems, `own tables only (${counts})`);
}

// 3. service-database
{
  const problems = [];
  for (const svc of services) {
    for (const f of sourceFiles(svc).filter((x) => x.includes('/src/'))) {
      for (const m of read(f).matchAll(/\b([A-Z][A-Z0-9]*_DATABASE_URL)\b/g)) problems.push(`${f} reads ${m[1]}`);
    }
  }
  check('service-database', problems, 'each service is configured with its own DATABASE_URL only');
}

// 4. tracked-secrets
{
  const problems = [];
  for (const f of tracked) {
    const base = f.split('/').pop();
    if (/^\.env($|\.)/.test(base) && base !== '.env.example') problems.push(`${f} is tracked`);
    if (/\.(pem|key|p12|pfx)$/.test(base)) problems.push(`${f} is tracked`);
  }
  const localEnv = existsSync(join(root, '.env'))
    ? readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/).map((l) => /^([A-Z0-9_]+)=(.{12,})$/.exec(l)).filter(Boolean)
    : [];
  const patterns = [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bghp_[A-Za-z0-9]{30,}\b/, /\bgithub_pat_[A-Za-z0-9_]{40,}\b/, /\bAKIA[0-9A-Z]{16}\b/];
  for (const f of tracked.filter((x) => TEXT.test(x))) {
    const text = read(f);
    for (const p of patterns) if (p.test(text)) problems.push(`${f} matches ${p.source.slice(0, 24)}...`);
    for (const [, key, value] of localEnv) if (text.includes(value)) problems.push(`${f} contains the value of .env ${key}`);
  }
  check('tracked-secrets', problems, `${tracked.length} tracked files; ${localEnv.length} local .env values checked by content (never printed)`);
}

// 5. private-material
{
  const problems = tracked.filter((f) => /\.(docx?|pdf|pptx?)$/i.test(f) || /(^|\/)(STRATA-PLAN|STRATA-RUN|brief)(\/|$)/.test(f)).map((f) => `${f} is tracked`);
  check('private-material', problems, 'no course brief, plans, run logs or office documents in Git');
}

// 6. test-hygiene
{
  const problems = [];
  for (const f of tracked.filter((x) => /\.test\.ts$/.test(x))) {
    const text = read(f);
    if (/\b(test|describe|it)\.(only|skip|todo)\s*\(/.test(text) || /\{\s*(only|skip|todo)\s*:/.test(text)) problems.push(`${f} has a focused or disabled test`);
  }
  check('test-hygiene', problems, `${tracked.filter((x) => /\.test\.ts$/.test(x)).length} test files, none focused or disabled`);
}

// 7. line-endings
{
  const problems = tracked.filter((f) => TEXT.test(f) && read(f).includes('\r\n')).map((f) => `${f} has CRLF`);
  check('line-endings', problems, 'LF only');
}

let failed = 0;
for (const r of results) {
  if (r.problems.length) {
    failed++;
    console.log(`FAIL ${r.name}`);
    for (const p of r.problems.slice(0, 20)) console.log(`     ${p}`);
    if (r.problems.length > 20) console.log(`     ... ${r.problems.length - 20} more`);
  } else {
    console.log(`PASS ${r.name}  (${r.summary})`);
  }
}
console.log(`${results.length - failed}/${results.length} rules pass`);
process.exitCode = failed ? 1 : 0;
