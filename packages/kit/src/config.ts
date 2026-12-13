// Explicit, validated runtime configuration. Invalid values stop the process at startup.
export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

export function str(env: Env, name: string, fallback?: string): string {
  const value = env[name] ?? fallback;
  if (value === undefined || value === '') throw new ConfigError(`Missing required setting ${name}`);
  return value;
}

export function int(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`Setting ${name} must be an integer in [${min}, ${max}], got ${JSON.stringify(raw)}`);
  }
  return value;
}

export function secret(env: Env, name: string): string {
  const value = str(env, name);
  if (value.length < 16 || /change-?me|placeholder|example/i.test(value)) {
    throw new ConfigError(`Secret ${name} is missing, too short or a placeholder`);
  }
  return value;
}

/**
 * Internal caller credentials: STRATA_CALLER_TOKENS="metadata=<token>,replication=<token>".
 * The receiving service lists who may call it; the sending service holds its own STRATA_SELF_TOKEN.
 */
export function callerTokens(env: Env): Map<string, string> {
  const map = new Map<string, string>();
  const raw = env.STRATA_CALLER_TOKENS ?? '';
  for (const pair of raw.split(',').map((p) => p.trim()).filter(Boolean)) {
    const at = pair.indexOf('=');
    if (at < 1) throw new ConfigError('STRATA_CALLER_TOKENS must use name=token pairs');
    const name = pair.slice(0, at);
    const token = pair.slice(at + 1);
    if (token.length < 16) throw new ConfigError(`Caller token for ${name} is too short`);
    map.set(name, token);
  }
  return map;
}
