// Helpers for tests that drive the running local profile (scripts/dev-up.mjs) over real HTTP.
import { randomUUID } from 'node:crypto';
import './env.ts';

export const URLS = {
  auth: 'http://127.0.0.1:7101',
  metadata: 'http://127.0.0.1:7102',
  registry: 'http://127.0.0.1:7104',
  replication: 'http://127.0.0.1:7105',
  storage: ['http://127.0.0.1:7110', 'http://127.0.0.1:7111', 'http://127.0.0.1:7112'],
};
const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} missing from strata/.env`);
  return v;
};
export const operator = () => ({ 'x-strata-operator-token': need('OPERATOR_TOKEN') });
export const asMetadata = () => ({ 'x-strata-caller': 'metadata', 'x-strata-token': need('TOKEN_METADATA') });
export const asStorage = () => ({ 'x-strata-caller': 'storage', 'x-strata-token': need('TOKEN_STORAGE') });
export const asReplication = () => ({ 'x-strata-caller': 'replication', 'x-strata-token': need('TOKEN_REPLICATION') });
export const asRegistry = () => ({ 'x-strata-caller': 'registry', 'x-strata-token': need('TOKEN_REGISTRY') });

export async function json(url: string, init: RequestInit = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}
export const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  json(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) });

/** Registers and logs in a fresh user; returns the bearer header plus the token pair. */
export async function newUser(label: string) {
  const email = `${label}-${randomUUID().slice(0, 8)}@strata.test`;
  const password = 'Fixture123';
  const reg = await post(`${URLS.auth}/auth/register`, { name: label, email, password });
  if (reg.status !== 201) throw new Error(`register ${reg.status}: ${JSON.stringify(reg.body)}`);
  const login = await post(`${URLS.auth}/auth/login`, { email, password });
  if (login.status !== 200) throw new Error(`login ${login.status}: ${JSON.stringify(login.body)}`);
  return { email, password, reg: reg.body.data, login: login.body.data, auth: { authorization: `Bearer ${login.body.data.token}` } };
}

export async function upload(bytes: Buffer, filename: string, headers: Record<string, string>) {
  const form = new FormData();
  // Zero-copy view typed as ArrayBuffer-backed (Buffer may be typed over SharedArrayBuffer).
  form.append('file', new Blob([new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.length)]), filename);
  return json(`${URLS.metadata}/files`, { method: 'POST', headers, body: form });
}

export async function download(fileId: number, headers: Record<string, string>) {
  const res = await fetch(`${URLS.metadata}/files/${fileId}/download`, { headers, signal: AbortSignal.timeout(60_000) });
  return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
}

export async function waitUntil<T>(what: string, fn: () => Promise<T | undefined | false>, timeoutMs: number, everyMs = 500): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** Fails fast with a clear message when the profile is not running. */
export async function requireProfile() {
  for (const url of [URLS.auth, URLS.metadata, URLS.registry, URLS.replication, ...URLS.storage]) {
    const r = await fetch(`${url}/ready`, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
    if (r?.status !== 200) throw new Error(`${url}/ready is not 200. Start the profile: node scripts/dev-up.mjs`);
  }
}
