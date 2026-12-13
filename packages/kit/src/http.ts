// Bounded REST client for service-to-service calls. Always sends the correlation ID
// and the caller identity, always has a deadline, and validates the envelope shape.
import { AppError } from './envelope.ts';

export interface CallerIdentity {
  name: string;
  token: string;
}

export interface CallOptions {
  method?: string;
  json?: unknown;
  body?: Buffer | Uint8Array;
  headers?: Record<string, string>;
  timeoutMs?: number;
  requestId?: string;
  caller?: CallerIdentity;
  bearer?: string;
  operatorToken?: string;
}

/** Thrown when another service answers with an error envelope, times out or is unreachable. */
export class UpstreamError extends Error {
  readonly status: number;
  readonly code: string;
  readonly target: string;
  constructor(target: string, status: number, code: string, message: string) {
    super(message);
    this.name = 'UpstreamError';
    this.target = target;
    this.status = status;
    this.code = code;
  }
}

export async function request(url: string, opts: CallOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.requestId) headers['x-request-id'] = opts.requestId;
  if (opts.caller) {
    headers['x-strata-caller'] = opts.caller.name;
    headers['x-strata-token'] = opts.caller.token;
  }
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.operatorToken) headers['x-strata-operator-token'] = opts.operatorToken;
  let body: BodyInit | undefined;
  if (opts.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.json);
  } else if (opts.body) {
    headers['content-type'] ??= 'application/octet-stream';
    body = opts.body as BodyInit;
  }
  const target = new URL(url).host;
  try {
    return await fetch(url, {
      method: opts.method ?? 'GET',
      headers,
      body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 2000),
    });
  } catch (err) {
    const name = (err as Error).name;
    const code = name === 'TimeoutError' ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE';
    throw new UpstreamError(target, 0, code, `${code} calling ${target}`);
  }
}

/** Call a JSON endpoint and return `data` from a success envelope. */
export async function callJson<T>(url: string, opts: CallOptions = {}): Promise<{ status: number; data: T }> {
  const res = await request(url, opts);
  const target = new URL(url).host;
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    throw new UpstreamError(target, res.status, 'UPSTREAM_BAD_RESPONSE', `Non-JSON response from ${target}`);
  }
  const env = parsed as { success?: boolean; data?: T; error?: { code?: string; message?: string } };
  if (res.ok && env?.success === true) return { status: res.status, data: env.data as T };
  throw new UpstreamError(
    target,
    res.status,
    env?.error?.code ?? 'UPSTREAM_ERROR',
    env?.error?.message ?? `HTTP ${res.status} from ${target}`,
  );
}

/** Map an upstream failure into a client-visible error of this service. */
export function asAppError(err: unknown, fallbackCode = 'DEPENDENCY_UNAVAILABLE'): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof UpstreamError) {
    return new AppError(503, fallbackCode, 'A required service is unavailable.', { target: err.target, upstream_code: err.code });
  }
  return new AppError(500, 'INTERNAL_ERROR', 'Internal server error.');
}
