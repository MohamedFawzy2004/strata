// Auth service: registration, login, refresh rotation and token verification.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { AppError, createService, errors, int, ok, PgState, secret, str, successSchema, errorSchema, withTx, type Service } from '@strata/kit';
import { LoginThrottle } from './throttle.ts';
import { Gate, hashPassword, newRefreshToken, sha256hex, signAccess, verifyAccess, verifyPassword, type TokenConfig } from './crypto.ts';

export const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));

export interface AuthConfig {
  port: number;
  databaseUrl: string;
  tokens: TokenConfig;
  refreshTtlSeconds: number;
  argon: { memoryKiB: number; passes: number; parallelism: number };
  maxConcurrentHashes: number;
  loginWindowSeconds: number;
  loginMaxFailures: number;
  readySentinel?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv): AuthConfig {
  return {
    port: int(env, 'PORT', 7101, 1, 65535),
    databaseUrl: str(env, 'DATABASE_URL'),
    tokens: {
      key: new TextEncoder().encode(secret(env, 'JWT_SECRET')),
      issuer: str(env, 'JWT_ISSUER', 'strata-auth'),
      audience: str(env, 'JWT_AUDIENCE', 'strata'),
      accessTtlSeconds: int(env, 'ACCESS_TTL_SECONDS', 900, 60, 3600),
    },
    refreshTtlSeconds: int(env, 'REFRESH_TTL_SECONDS', 604800, 300, 2592000),
    argon: {
      memoryKiB: int(env, 'ARGON2_MEMORY_KIB', 19456, 8192, 262144),
      passes: int(env, 'ARGON2_PASSES', 2, 1, 10),
      parallelism: 1,
    },
    maxConcurrentHashes: int(env, 'MAX_CONCURRENT_HASHES', 4, 1, 32),
    loginWindowSeconds: int(env, 'LOGIN_WINDOW_SECONDS', 900, 10, 86400),
    loginMaxFailures: int(env, 'LOGIN_MAX_FAILURES', 5, 1, 100),
    readySentinel: env.READY_SENTINEL,
  };
}

const EMAIL = '^\\s*[^\\s@]{1,64}@[^\\s@]{1,190}\\.[^\\s@]{2,63}\\s*$';
const tokenPair = {
  type: 'object',
  properties: {
    user_id: { type: 'integer' },
    token: { type: 'string' },
    refresh_token: { type: 'string' },
    token_type: { type: 'string' },
    expires_in: { type: 'integer' },
  },
};
const bearer = (header: string | undefined) => /^Bearer ([A-Za-z0-9._~+/=-]{10,4096})$/.exec(header ?? '')?.[1];

export async function buildApp(cfg: AuthConfig, pool: pg.Pool, state: PgState): Promise<Service> {
  const svc = await createService({
    service: 'auth',
    version: '1.0.0',
    description: 'Identity and access: registration, login, refresh rotation and token verification.',
    readiness: () => state.check(),
    acceptingTraffic: () => state.migrated,
    readySentinel: cfg.readySentinel,
    bodyLimit: 16 * 1024,
  });
  const { app, metrics } = svc;
  const gate = new Gate(cfg.maxConcurrentHashes);
  const throttle = new LoginThrottle(pool, cfg.loginWindowSeconds, cfg.loginMaxFailures);
  const authEvents = metrics.counter('strata_auth_events_total', 'Auth outcomes.', ['event']);
  // A dummy hash keeps the timing of unknown-email logins close to wrong-password logins.
  const dummyHash = await hashPassword(randomUUID(), cfg.argon);

  async function issue(client: pg.PoolClient | pg.Pool, userId: string, role: string, familyId: string) {
    const access = await signAccess(cfg.tokens, userId, role);
    const refresh = newRefreshToken();
    await client.query(
      `INSERT INTO refresh_tokens (user_id, token_hash, family_id, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(secs => $4))`,
      [userId, sha256hex(refresh), familyId, cfg.refreshTtlSeconds],
    );
    return { user_id: Number(userId), token: access.token, refresh_token: refresh, token_type: 'Bearer', expires_in: cfg.tokens.accessTtlSeconds };
  }


  app.post(
    '/auth/register',
    {
      schema: {
        tags: ['auth'],
        summary: 'Register a user (role is always "user").',
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'email', 'password'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100 },
            email: { type: 'string', maxLength: 254, pattern: EMAIL },
            password: { type: 'string', minLength: 8, maxLength: 128 },
          },
          examples: [{ name: 'Ali', email: 'a@mail.com', password: 'Strong123' }],
        },
        response: { 201: successSchema(tokenPair), 400: errorSchema, 409: errorSchema },
      },
    },
    async (req, reply) => {
      const body = req.body as { name: string; email: string; password: string };
      const name = body.name.trim();
      const email = body.email.trim().toLowerCase();
      if (!name) throw errors.badRequest('Name must not be blank.');
      if (!/[A-Za-z]/.test(body.password) || !/\d/.test(body.password)) {
        throw errors.badRequest('Password needs at least one letter and one digit.');
      }
      const hash = await gate.run(() => hashPassword(body.password, cfg.argon));
      try {
        const data = await withTx(pool, async (client) => {
          const res = await client.query<{ id: string; role: string }>(
            'INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id, role',
            [name, email, hash],
          );
          const user = res.rows[0]!;
          return issue(client, user.id, user.role, randomUUID());
        });
        authEvents.inc({ event: 'register' });
        return reply.status(201).send(ok('auth', req.id, data));
      } catch (err) {
        if ((err as { code?: string }).code === '23505') throw errors.conflict('EMAIL_TAKEN', 'Email is already registered.');
        throw err;
      }
    },
  );

  app.post(
    '/auth/login',
    {
      schema: {
        tags: ['auth'],
        summary: 'Exchange credentials for an access token and a refresh token.',
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['email', 'password'],
          properties: { email: { type: 'string', maxLength: 254 }, password: { type: 'string', minLength: 1, maxLength: 128 } },
        },
        response: { 200: successSchema(tokenPair), 401: errorSchema, 429: errorSchema },
      },
    },
    async (req, reply) => {
      const body = req.body as { email: string; password: string };
      const email = body.email.trim().toLowerCase();
      // Reserve the attempt before the slow hash so concurrent guesses cannot all pass the check.
      if (!(await throttle.reserve(email))) {
        authEvents.inc({ event: 'login_throttled' });
        return reply.status(429).send({
          success: false,
          error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many failed logins. Try again later.', details: {} },
          meta: { service: 'auth', request_id: req.id },
        });
      }
      const res = await pool.query<{ id: string; role: string; password_hash: string }>(
        'SELECT id, role, password_hash FROM users WHERE email = $1',
        [email],
      );
      const user = res.rows[0];
      const valid = await gate.run(() => verifyPassword(body.password, user?.password_hash ?? dummyHash));
      if (!user || !valid) {
        authEvents.inc({ event: 'login_failed' });
        throw errors.unauthorized('Invalid email or password.');
      }
      await throttle.succeed(email);
      authEvents.inc({ event: 'login' });
      return ok('auth', req.id, await issue(pool, user.id, user.role, randomUUID()));
    },
  );

  app.post(
    '/auth/refresh',
    {
      schema: {
        tags: ['auth'],
        summary: 'Rotate a refresh token. Each refresh token is single-use; reuse revokes the family.',
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['refresh_token'],
          properties: { refresh_token: { type: 'string', minLength: 20, maxLength: 200 } },
        },
        response: { 200: successSchema(tokenPair), 401: errorSchema },
      },
    },
    async (req) => {
      const presented = (req.body as { refresh_token: string }).refresh_token;
      const outcome = await withTx(pool, async (client) => {
        const res = await client.query<{ id: string; user_id: string; family_id: string; revoked: boolean; expired: boolean; role: string }>(
          `SELECT t.id, t.user_id, t.family_id, t.revoked_at IS NOT NULL AS revoked, t.expires_at <= now() AS expired, u.role
             FROM refresh_tokens t JOIN users u ON u.id = t.user_id
            WHERE t.token_hash = $1 FOR UPDATE OF t`,
          [sha256hex(presented)],
        );
        const row = res.rows[0];
        if (!row) return { error: 'REFRESH_INVALID' as const };
        if (row.revoked) {
          await client.query('UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL', [row.family_id]);
          return { error: 'REFRESH_REUSED' as const };
        }
        if (row.expired) return { error: 'REFRESH_EXPIRED' as const };
        await client.query('UPDATE refresh_tokens SET revoked_at = now() WHERE id = $1', [row.id]);
        return { data: await issue(client, row.user_id, row.role, row.family_id) };
      });
      if (!outcome.data) {
        const code = outcome.error ?? 'REFRESH_INVALID';
        authEvents.inc({ event: code.toLowerCase() });
        throw new AppError(401, code, 'Refresh token is invalid, expired or already used.');
      }
      authEvents.inc({ event: 'refresh' });
      return ok('auth', req.id, outcome.data);
    },
  );

  app.get(
    '/auth/verify',
    {
      schema: {
        tags: ['auth'],
        summary: 'Verify a bearer access token (used by Metadata).',
        security: [{ userBearer: [] }],
        response: {
          200: successSchema({
            type: 'object',
            properties: { user_id: { type: 'integer' }, role: { type: 'string' }, exp: { type: 'integer' } },
          }),
          401: errorSchema,
        },
      },
    },
    async (req) => {
      const token = bearer(req.headers.authorization);
      if (!token) throw errors.unauthorized('Bearer token required.');
      try {
        const claims = await verifyAccess(cfg.tokens, token);
        return ok('auth', req.id, { user_id: claims.userId, role: claims.role, exp: claims.exp });
      } catch {
        authEvents.inc({ event: 'verify_rejected' });
        throw errors.unauthorized('Token is invalid or expired.');
      }
    },
  );

  // Retention: purge refresh tokens a day after they expire, and finished throttle windows.
  const purge = setInterval(() => {
    if (!state.migrated) return;
    pool.query("DELETE FROM refresh_tokens WHERE expires_at < now() - interval '1 day'").catch((err) =>
      app.log.warn({ err: (err as Error).message }, 'refresh token purge failed'),
    );
    throttle.purge().catch((err) => app.log.warn({ err: (err as Error).message }, 'throttle purge failed'));
  }, 600_000);
  purge.unref();
  app.addHook('onClose', async () => clearInterval(purge));
  return svc;
}
