#!/usr/bin/env node
// Writes contracts/openapi/<service>.json from the running local profile (scripts/dev-up.mjs).
// The documents are generated from the same route schemas Fastify validates requests with.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORTS = { auth: 7101, metadata: 7102, storage: 7110, registry: 7104, replication: 7105 };
const out = join(root, 'contracts', 'openapi');
mkdirSync(out, { recursive: true });
for (const [service, port] of Object.entries(PORTS)) {
  const res = await fetch(`http://127.0.0.1:${port}/openapi.json`, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) {
    console.error(`${service}: HTTP ${res.status}`);
    process.exit(1);
  }
  const doc = await res.json();
  // Local addresses are not part of the contract.
  delete doc.servers;
  writeFileSync(join(out, `${service}.json`), JSON.stringify(doc, null, 2) + '\n');
  console.log(`wrote contracts/openapi/${service}.json  paths=${Object.keys(doc.paths ?? {}).length}`);
}
