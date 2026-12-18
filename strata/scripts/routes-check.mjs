#!/usr/bin/env node
// Route inventory: compares each service's OpenAPI document with contracts/operations.json.
// Source of the documents (first that applies):
//   --live            fetch /openapi.json from the local profile (scripts/dev-up.mjs)
//   default           read contracts/openapi/<service>.json (written by scripts/export-openapi.mjs)
// Exit 0 only when every frozen operation is present and no undeclared route exists.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { operations } = JSON.parse(readFileSync(join(root, 'contracts', 'operations.json'), 'utf8'));
const PORTS = { auth: 7101, metadata: 7102, storage: 7110, registry: 7104, replication: 7105 };
const live = process.argv.includes('--live');

async function load(service) {
  if (live) {
    const res = await fetch(`http://127.0.0.1:${PORTS[service]}/openapi.json`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`${service}: HTTP ${res.status}`);
    return res.json();
  }
  const file = join(root, 'contracts', 'openapi', `${service}.json`);
  if (!existsSync(file)) throw new Error(`${file} missing; run node scripts/export-openapi.mjs`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

let problems = 0;
const rows = [];
for (const service of Object.keys(PORTS)) {
  const doc = await load(service);
  const found = new Set();
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    for (const method of Object.keys(item)) {
      if (['get', 'post', 'put', 'delete', 'patch'].includes(method)) found.add(`${method.toUpperCase()} ${path}`);
    }
  }
  const declared = operations.filter((o) => o.service === service);
  for (const o of declared) {
    const key = `${o.method} ${o.path}`;
    const ok = found.has(key);
    if (!ok) problems++;
    rows.push(`${ok ? 'OK     ' : 'MISSING'} ${o.id.padEnd(4)} ${service.padEnd(12)} ${key}${o.scope === 'Proposed' ? '   [extension]' : ''}`);
    found.delete(key);
  }
  for (const extra of found) {
    problems++;
    rows.push(`EXTRA   ---- ${service.padEnd(12)} ${extra}   (not in contracts/operations.json)`);
  }
}
console.log(rows.join('\n'));
const b = operations.filter((o) => o.id.startsWith('B')).length;
const c = operations.filter((o) => o.id.startsWith('O')).length;
console.log(`\n${operations.length} frozen operations (${b} business, ${c} common, ${operations.length - b - c} extension); source=${live ? 'live' : 'contracts/openapi'}; problems=${problems}`);
process.exitCode = problems === 0 ? 0 : 1; // not process.exit(): lets keep-alive sockets close (Windows libuv assertion)
