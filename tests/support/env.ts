// Test support: loads strata/.env and creates disposable databases on the local dev instances.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!;
  }
}

export const DB_PORTS: Record<string, number> = { auth: 55441, metadata: 55442, registry: 55444, replication: 55445 };
const host = process.env.STRATA_TEST_DB_HOST ?? '127.0.0.1';

export function adminUrl(service: string, database = 'postgres'): string {
  const password = process.env[`${service.toUpperCase()}_DB_PASSWORD`];
  if (!password) throw new Error(`Missing ${service.toUpperCase()}_DB_PASSWORD; run node scripts/dev-secrets.mjs`);
  const port = Number(process.env[`${service.toUpperCase()}_DB_PORT`] ?? DB_PORTS[service]);
  return `postgres://${service}:${encodeURIComponent(password)}@${host}:${port}/${database}`;
}

/** Creates an empty database for one test file and returns its URL plus a drop function. */
export async function freshDatabase(service: string, label: string): Promise<{ url: string; drop: () => Promise<void> }> {
  const name = `${service}_t_${label}_${process.pid}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const admin = new pg.Client({ connectionString: adminUrl(service) });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  return {
    url: adminUrl(service, name),
    drop: async () => {
      const c = new pg.Client({ connectionString: adminUrl(service) });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}

export const silentLog = { info: () => undefined, warn: () => undefined };

/** Parses a Prometheus exposition and returns the value of the first sample matching name and labels. */
export function metricValue(text: string, name: string, labels: Record<string, string> = {}): number | undefined {
  for (const line of text.split('\n')) {
    if (!line.startsWith(name)) continue;
    const m = /^([a-zA-Z_:][\w:]*)(\{([^}]*)\})?\s+([-+eE0-9.NaInf]+)/.exec(line);
    if (!m || m[1] !== name) continue;
    const set = Object.fromEntries((m[3] ?? '').split(',').filter(Boolean).map((kv) => {
      const [k, v] = kv.split('=');
      return [k, (v ?? '').replace(/^"|"$/g, '')];
    }));
    if (Object.entries(labels).every(([k, v]) => set[k] === v)) return Number(m[4]);
  }
  return undefined;
}
