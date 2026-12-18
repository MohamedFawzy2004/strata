#!/usr/bin/env node
// Stops exactly the processes recorded by scripts/dev-up.mjs (never anything else).
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pidFile = join(dirname(fileURLToPath(import.meta.url)), '..', 'logs', 'dev-pids.json');
if (!existsSync(pidFile)) {
  console.log('No logs/dev-pids.json: nothing to stop.');
  process.exit(0);
}
for (const { name, pid } of JSON.parse(readFileSync(pidFile, 'utf8'))) {
  try {
    process.kill(pid, 'SIGTERM');
    console.log(`stopped ${name} pid=${pid}`);
  } catch {
    console.log(`${name} pid=${pid} was not running`);
  }
}
rmSync(pidFile);
