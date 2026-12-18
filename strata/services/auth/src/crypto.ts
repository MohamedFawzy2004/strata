// Password hashing (Argon2id, Node 24 built-in) and token primitives.
import { argon2, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';

export interface Argon2Params {
  memoryKiB: number;
  passes: number;
  parallelism: number;
}

const TAG = 32;

function argon2Async(message: string, nonce: Buffer, p: Argon2Params): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    argon2(
      'argon2id',
      { message, nonce, parallelism: p.parallelism, tagLength: TAG, memory: p.memoryKiB, passes: p.passes },
      (err, key) => (err ? reject(err) : resolve(Buffer.from(key))),
    ),
  );
}

/** Small semaphore: bounds concurrent memory-hard hashes per pod. */
export class Gate {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((r) => this.waiters.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiters.shift()?.();
    }
  }
}

/** PHC string: $argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash> */
export async function hashPassword(password: string, p: Argon2Params): Promise<string> {
  const salt = randomBytes(16);
  const hash = await argon2Async(password, salt, p);
  return `$argon2id$v=19$m=${p.memoryKiB},t=${p.passes},p=${p.parallelism}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export async function verifyPassword(password: string, phc: string): Promise<boolean> {
  const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([\w-]+)\$([\w-]+)$/.exec(phc);
  if (!m) return false;
  const params = { memoryKiB: Number(m[1]), passes: Number(m[2]), parallelism: Number(m[3]) };
  const expected = Buffer.from(m[5] ?? '', 'base64url');
  const actual = await argon2Async(password, Buffer.from(m[4] ?? '', 'base64url'), params);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export const sha256hex = (value: string) => createHash('sha256').update(value).digest('hex');
export const newRefreshToken = () => randomBytes(32).toString('base64url');

export interface TokenConfig {
  key: Uint8Array;
  issuer: string;
  audience: string;
  accessTtlSeconds: number;
}

export async function signAccess(cfg: TokenConfig, userId: string, role: string): Promise<{ token: string; exp: number }> {
  const exp = Math.floor(Date.now() / 1000) + cfg.accessTtlSeconds;
  const token = await new SignJWT({ role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(userId)
    .setIssuer(cfg.issuer)
    .setAudience(cfg.audience)
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(cfg.key);
  return { token, exp };
}

export async function verifyAccess(cfg: TokenConfig, token: string): Promise<{ userId: number; role: string; exp: number }> {
  const { payload } = await jwtVerify(token, cfg.key, {
    algorithms: ['HS256'],
    issuer: cfg.issuer,
    audience: cfg.audience,
    requiredClaims: ['sub', 'exp', 'iat'],
  });
  const userId = Number(payload.sub);
  const role = payload.role;
  if (!Number.isSafeInteger(userId) || userId <= 0 || (role !== 'user' && role !== 'admin')) throw new Error('bad claims');
  return { userId, role, exp: payload.exp as number };
}
