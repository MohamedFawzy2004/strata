// Auth service tests against a real, disposable PostgreSQL database.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { PgState } from '@strata/kit';
import { freshDatabase, metricValue, silentLog } from '../../../tests/support/env.ts';
import { buildApp, loadConfig, MIGRATIONS } from '../src/app.ts';
import { SignJWT } from 'jose';
import { LoginThrottle } from '../src/throttle.ts';

const db = await freshDatabase('auth', 'unit');
const cfg = loadConfig({
  DATABASE_URL: db.url,
  JWT_SECRET: 'test-signing-key-0123456789abcdef',
  ARGON2_MEMORY_KIB: '8192',
  ARGON2_PASSES: '1',
  LOGIN_MAX_FAILURES: '3',
  LOG_LEVEL: 'silent',
});
const pool = new pg.Pool({ connectionString: db.url, max: 5 });
const state = new PgState(pool, MIGRATIONS, 7101);
const svc = await buildApp(cfg, pool, state);
const app = svc.app;

before(async () => state.migrateWithRetry(silentLog));
after(async () => {
  await app.close();
  await pool.end();
  await db.drop();
});

const register = (body: object) => app.inject({ method: 'POST', url: '/auth/register', payload: body });

describe('operational routes', () => {
  test('health, ready and metrics answer with the envelope / exposition', async () => {
    const health = await app.inject('/health');
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().success, true);
    assert.equal(health.json().meta.service, 'auth');
    const ready = await app.inject('/ready');
    assert.equal(ready.statusCode, 200);
    const metrics = await app.inject('/metrics');
    assert.equal(metrics.statusCode, 200);
    assert.match(metrics.headers['content-type'] as string, /text\/plain/);
    assert.ok(metricValue(metrics.body, 'strata_http_requests_total', { route: '/health', code_class: '2xx' })! >= 1);
  });

  test('request id is echoed when valid and generated when not', async () => {
    const id = '3f0e8a9c-1d2b-4c5d-8e6f-7a8b9c0d1e2f';
    const res = await app.inject({ url: '/health', headers: { 'x-request-id': id } });
    assert.equal(res.json().meta.request_id, id);
    assert.equal(res.headers['x-request-id'], id);
    const bad = await app.inject({ url: '/health', headers: { 'x-request-id': 'not-a-uuid' } });
    assert.notEqual(bad.json().meta.request_id, 'not-a-uuid');
  });

  test('unknown routes use the error envelope', async () => {
    const res = await app.inject('/nope');
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().success, false);
    assert.equal(res.json().error.code, 'ROUTE_NOT_FOUND');
  });
});

describe('register and login', () => {
  test('register returns 201 with user_id and token; email is normalized', async () => {
    const res = await register({ name: 'Ali', email: ' A@Mail.com ', password: 'Strong123' });
    assert.equal(res.statusCode, 201);
    const data = res.json().data;
    assert.ok(Number.isInteger(data.user_id));
    assert.ok(data.token.split('.').length === 3);
    assert.ok(data.refresh_token.length >= 40);
    const row = await pool.query('SELECT email, role, password_hash FROM users WHERE id = $1', [data.user_id]);
    assert.equal(row.rows[0].email, 'a@mail.com');
    assert.equal(row.rows[0].role, 'user');
    assert.match(row.rows[0].password_hash, /^\$argon2id\$/);
    assert.doesNotMatch(row.rows[0].password_hash, /Strong123/);
  });

  test('duplicate email (any case) is 409', async () => {
    const res = await register({ name: 'Ali2', email: 'a@MAIL.com', password: 'Strong123' });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'EMAIL_TAKEN');
  });

  test('role input is rejected (no privilege escalation)', async () => {
    const res = await register({ name: 'Eve', email: 'eve@mail.com', password: 'Strong123', role: 'admin' });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, 'VALIDATION_ERROR');
    const count = await pool.query("SELECT count(*)::int AS n FROM users WHERE email = 'eve@mail.com'");
    assert.equal(count.rows[0].n, 0);
  });

  test('weak password and malformed email are rejected', async () => {
    assert.equal((await register({ name: 'x', email: 'x@mail.com', password: 'short' })).statusCode, 400);
    assert.equal((await register({ name: 'x', email: 'x@mail.com', password: 'lettersonly' })).statusCode, 400);
    assert.equal((await register({ name: 'x', email: 'not-an-email', password: 'Strong123' })).statusCode, 400);
  });

  test('login succeeds; wrong password and unknown email give the same generic 401', async () => {
    const good = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'a@mail.com', password: 'Strong123' } });
    assert.equal(good.statusCode, 200);
    const wrong = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'a@mail.com', password: 'Wrong1234' } });
    const unknown = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'zz@mail.com', password: 'Wrong1234' } });
    assert.equal(wrong.statusCode, 401);
    assert.equal(unknown.statusCode, 401);
    assert.equal(wrong.json().error.message, unknown.json().error.message);
  });

  test('repeated failures are throttled with 429', async () => {
    await register({ name: 'Bo', email: 'bo@mail.com', password: 'Strong123' });
    for (let i = 0; i < 3; i++) {
      await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'bo@mail.com', password: 'Wrong1234' } });
    }
    const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'bo@mail.com', password: 'Strong123' } });
    assert.equal(res.statusCode, 429);
    assert.equal(res.json().error.code, 'TOO_MANY_ATTEMPTS');
  });
});

describe('login throttle (security review fix)', () => {
  test('parallel wrong guesses cannot exceed the limit before the hash completes', async () => {
    await register({ name: 'Par', email: 'par@mail.com', password: 'Strong123' });
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'par@mail.com', password: 'Wrong1234' } })),
    );
    assert.equal(results.filter((r) => r.statusCode === 401).length, 3, 'only LOGIN_MAX_FAILURES guesses are evaluated');
    assert.equal(results.filter((r) => r.statusCode === 429).length, 7);
  });

  test('spraying other emails cannot reset a victim counter (no eviction)', async () => {
    await register({ name: 'Vic', email: 'vic@mail.com', password: 'Strong123' });
    for (let i = 0; i < 2; i++) {
      await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'vic@mail.com', password: 'Wrong1234' } });
    }
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        app.inject({ method: 'POST', url: '/auth/login', payload: { email: `spray${i}@mail.com`, password: 'Wrong1234' } })),
    );
    const third = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'vic@mail.com', password: 'Wrong1234' } });
    assert.equal(third.statusCode, 401, 'third failure is still evaluated');
    const fourth = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'vic@mail.com', password: 'Strong123' } });
    assert.equal(fourth.statusCode, 429, 'counter survived the spray: even the right password is throttled');
  });

  test('state is shared across pods, keys are hashed, success clears, windows expire', async () => {
    const a = new LoginThrottle(pool, 900, 2);
    const b = new LoginThrottle(pool, 900, 2); // a second Auth pod against the same database
    assert.equal(await a.reserve('pod@mail.com'), true);
    assert.equal(await b.reserve('pod@mail.com'), true);
    assert.equal(await a.reserve('pod@mail.com'), false, 'limit is global, not per pod');
    const rows = await pool.query('SELECT key_hash FROM login_attempts');
    assert.ok(rows.rows.every((r) => /^[0-9a-f]{64}$/.test(r.key_hash)), 'no plain-text emails stored');
    await b.succeed('pod@mail.com');
    assert.equal(await a.reserve('pod@mail.com'), true, 'success cleared the counter');
    await pool.query("UPDATE login_attempts SET window_start = now() - interval '901 seconds'");
    assert.equal(await a.reserve('pod@mail.com'), true, 'expired window restarts at 1');
    await pool.query("UPDATE login_attempts SET window_start = now() - interval '901 seconds'");
    assert.ok((await a.purge()) >= 1, 'expired rows are purged');
  });
});

describe('refresh rotation and verification', () => {
  test('refresh is single-use and replay revokes the family', async () => {
    const reg = (await register({ name: 'Cy', email: 'cy@mail.com', password: 'Strong123' })).json().data;
    const first = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refresh_token: reg.refresh_token } });
    assert.equal(first.statusCode, 200);
    const rotated = first.json().data.refresh_token;
    assert.notEqual(rotated, reg.refresh_token);
    const replay = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refresh_token: reg.refresh_token } });
    assert.equal(replay.statusCode, 401);
    assert.equal(replay.json().error.code, 'REFRESH_REUSED');
    // the whole family is now revoked, including the token issued by the legitimate rotation
    const after = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refresh_token: rotated } });
    assert.equal(after.statusCode, 401);
  });

  test('concurrent refresh with the same token yields exactly one winner', async () => {
    const reg = (await register({ name: 'Di', email: 'di@mail.com', password: 'Strong123' })).json().data;
    const results = await Promise.all(
      Array.from({ length: 5 }, () => app.inject({ method: 'POST', url: '/auth/refresh', payload: { refresh_token: reg.refresh_token } })),
    );
    assert.equal(results.filter((r) => r.statusCode === 200).length, 1);
  });

  test('expired and unknown refresh tokens fail', async () => {
    const reg = (await register({ name: 'Ed', email: 'ed@mail.com', password: 'Strong123' })).json().data;
    await pool.query("UPDATE refresh_tokens SET expires_at = now() - interval '1 second' WHERE user_id = $1", [reg.user_id]);
    const expired = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refresh_token: reg.refresh_token } });
    assert.equal(expired.json().error.code, 'REFRESH_EXPIRED');
    const unknown = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refresh_token: 'x'.repeat(43) } });
    assert.equal(unknown.json().error.code, 'REFRESH_INVALID');
  });

  test('verify accepts a valid token and rejects wrong audience, issuer, expiry and alg', async () => {
    const reg = (await register({ name: 'Fa', email: 'fa@mail.com', password: 'Strong123' })).json().data;
    const okRes = await app.inject({ url: '/auth/verify', headers: { authorization: `Bearer ${reg.token}` } });
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.json().data.user_id, reg.user_id);
    assert.equal(okRes.json().data.role, 'user');

    const key = cfg.tokens.key;
    const now = Math.floor(Date.now() / 1000);
    const forge = (aud: string, iss: string, exp: number) =>
      new SignJWT({ role: 'admin' }).setProtectedHeader({ alg: 'HS256' }).setSubject('1').setAudience(aud).setIssuer(iss).setIssuedAt(now - 100).setExpirationTime(exp).sign(key);
    for (const token of [
      await forge('other', 'strata-auth', now + 60),
      await forge('strata', 'someone-else', now + 60),
      await forge('strata', 'strata-auth', now - 10),
      'eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIiwicm9sZSI6ImFkbWluIn0.',
    ]) {
      const res = await app.inject({ url: '/auth/verify', headers: { authorization: `Bearer ${token}` } });
      assert.equal(res.statusCode, 401, token.slice(0, 20));
    }
    assert.equal((await app.inject('/auth/verify')).statusCode, 401);
  });
});

describe('readiness reflects the database', () => {
  test('ready is 503 when the pool cannot reach the database, health stays 200', async () => {
    const broken = new pg.Pool({ connectionString: db.url.replace(/:\d+\//, ':1/'), connectionTimeoutMillis: 300 });
    const s2 = new PgState(broken, MIGRATIONS, 7101);
    s2.migrated = true;
    const svc2 = await buildApp(cfg, broken, s2);
    const ready = await svc2.app.inject('/ready');
    assert.equal(ready.statusCode, 503);
    assert.equal(ready.json().error.code, 'NOT_READY');
    assert.equal((await svc2.app.inject('/health')).statusCode, 200);
    await svc2.app.close();
    await broken.end();
  });
});
