// Fastify service factory shared by all five services: request IDs, JSON logs,
// envelopes, /health, /ready, /metrics, OpenAPI and graceful shutdown.
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import swagger from '@fastify/swagger';
import { AppError, errors, errorSchema, fail, ok, successSchema } from './envelope.ts';
import { createMetrics, type Metrics } from './metrics.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ReadyCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface ServiceOptions {
  service: string;
  version: string;
  description: string;
  logLevel?: string;
  bodyLimit?: number;
  /** Local dependency checks only (own DB, own volume). Never call other services here. */
  readiness: () => Promise<ReadyCheck[]>;
  /** If this file exists the pod reports unready (used by the readiness-exclusion test). */
  readySentinel?: string;
  callerTokens?: Map<string, string>;
  operatorToken?: string;
  /** Milliseconds to keep serving after SIGTERM while readiness reports 503. */
  drainMs?: number;
  /**
   * A connection with no bytes moving in either direction for this long is closed (default 30 s).
   * Stops a stalled upload or a client that stops reading a download from holding a slot forever.
   */
  idleTimeoutMs?: number;
  /**
   * Business routes answer 503 NOT_READY until this returns true (e.g. migrations applied).
   * The process listens early so liveness and readiness are observable during startup.
   */
  acceptingTraffic?: () => boolean;
}

export interface Service {
  app: FastifyInstance;
  metrics: Metrics;
  name: string;
  onClose(fn: () => Promise<void> | void): void;
  listen(port: number, host?: string): Promise<string>;
  /** preHandler: caller must present a configured internal identity from the list. */
  requireCaller(...allowed: string[]): (req: FastifyRequest) => Promise<void>;
  /** preHandler: operator (demo admin) credential required. */
  requireOperator(): (req: FastifyRequest) => Promise<void>;
  /** preHandler: either an allowed internal caller or the operator. */
  requireCallerOrOperator(...allowed: string[]): (req: FastifyRequest) => Promise<void>;
  isDraining(): boolean;
  /** Start draining: /ready turns 503 and responses carry Connection: close. Called by the SIGTERM handler. */
  beginDrain(): void;
}

declare module 'fastify' {
  interface FastifyRequest {
    strataStart?: bigint;
    caller?: string;
  }
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function headerValue(req: FastifyRequest, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export async function createService(opts: ServiceOptions): Promise<Service> {
  const pod = process.env.HOSTNAME ?? 'local';
  const app = Fastify({
    bodyLimit: opts.bodyLimit ?? 1_048_576,
    connectionTimeout: opts.idleTimeoutMs ?? 30_000,
    // Our own onResponse hook writes one structured line per request; Fastify's per-request lines are off.
    logController: new LogController({ disableRequestLogging: true, requestIdLogLabel: 'request_id' }),
    genReqId: (req) => {
      const raw = req.headers['x-request-id'];
      const candidate = Array.isArray(raw) ? raw[0] : raw;
      return candidate && UUID.test(candidate) ? candidate.toLowerCase() : randomUUID();
    },
    logger: {
      level: opts.logLevel ?? process.env.LOG_LEVEL ?? 'info',
      base: { service: opts.service, pod },
      messageKey: 'msg',
      timestamp: () => `,"time":"${new Date().toISOString()}"`,
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers["x-strata-token"]',
          'req.headers["x-strata-operator-token"]',
          'password',
          'token',
          'refresh_token',
          '*.password',
          '*.token',
          '*.refresh_token',
        ],
        censor: '[redacted]',
      },
    },
    ajv: { customOptions: { removeAdditional: false, coerceTypes: 'array', useDefaults: true } },
  });

  const metrics = createMetrics(opts.service);
  const closers: Array<() => Promise<void> | void> = [];
  let draining = false;

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: `Strata ${opts.service} service`, version: opts.version, description: opts.description },
      components: {
        securitySchemes: {
          userBearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'User access token issued by Auth.' },
          internalCaller: {
            type: 'apiKey',
            in: 'header',
            name: 'X-Strata-Token',
            description: 'Internal service credential, sent with X-Strata-Caller naming the calling service.',
          },
          operator: { type: 'apiKey', in: 'header', name: 'X-Strata-Operator-Token', description: 'Demo operator credential.' },
        },
      },
    },
  });

  // Every documented route also documents the failures the shared guards and validators produce, so the
  // OpenAPI files list every status a client can actually receive (checked by tests/contract/routes.test.ts):
  // 400 when the route validates input, 401 for user-bearer routes, 403 for internal or operator routes.
  app.addHook('onRoute', (route) => {
    const schema = route.schema as
      | { hide?: boolean; response?: Record<string, unknown>; body?: unknown; querystring?: unknown; params?: unknown; security?: Array<Record<string, unknown>> }
      | undefined;
    if (!schema?.response || schema.hide) return;
    const add = (code: string) => {
      if (!schema.response![code]) schema.response![code] = errorSchema;
    };
    if (schema.body || schema.querystring || schema.params) add('400');
    const schemes = new Set((schema.security ?? []).flatMap((s) => Object.keys(s)));
    if (schemes.has('userBearer')) add('401');
    if (schemes.has('internalCaller') || schemes.has('operator')) add('403');
  });

  const OPS = new Set(['/health', '/ready', '/metrics', '/openapi.json']);
  app.addHook('onRequest', async (req, reply) => {
    req.strataStart = process.hrtime.bigint();
    reply.header('x-request-id', req.id);
    // While draining, ask keep-alive clients to drop the socket after this response. Otherwise a pooled socket
    // still points at this pod when app.close() ends the drain, and a request sent on it gets ECONNRESET.
    if (draining) reply.header('connection', 'close');
    if (opts.acceptingTraffic && !opts.acceptingTraffic() && !OPS.has(req.url.split('?')[0]!)) {
      return reply.status(503).header('retry-after', '1').send(
        fail(opts.service, req.id, 'NOT_READY', 'Service is starting; schema migrations are not applied yet.'),
      );
    }
  });

  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    const seconds = Number(process.hrtime.bigint() - (req.strataStart ?? process.hrtime.bigint())) / 1e9;
    if (route !== '/metrics') metrics.observeHttp(req.method, route, reply.statusCode, seconds);
    const line = {
      method: req.method,
      route,
      code: reply.statusCode,
      duration_ms: Math.round(seconds * 1000 * 10) / 10,
      caller: req.caller,
    };
    if (route === '/metrics' || route === '/health' || route === '/ready') req.log.debug(line, 'request');
    else req.log.info(line, 'request');
  });

  app.setErrorHandler((error: Error & { statusCode?: number; code?: string; validation?: unknown }, req, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send(fail(opts.service, req.id, error.code, error.message, error.details));
    }
    if (error.validation) {
      return reply
        .status(400)
        .send(fail(opts.service, req.id, 'VALIDATION_ERROR', 'Request validation failed.', { issues: error.validation }));
    }
    if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || error.statusCode === 413) {
      return reply.status(413).send(fail(opts.service, req.id, 'PAYLOAD_TOO_LARGE', 'Request body exceeds the limit.'));
    }
    const status = error.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      const code = (error.code ?? 'BAD_REQUEST').replace(/^FST_ERR_/, '').replace(/[^A-Z0-9_]/g, '_');
      return reply.status(status).send(fail(opts.service, req.id, code, error.message));
    }
    req.log.error({ err: error }, 'unhandled error');
    return reply.status(500).send(fail(opts.service, req.id, 'INTERNAL_ERROR', 'Internal server error.'));
  });

  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send(fail(opts.service, req.id, 'ROUTE_NOT_FOUND', `No route for ${req.method} ${req.url.split('?')[0]}`));
  });

  const opsTags = ['operations'];
  app.get(
    '/health',
    {
      schema: {
        tags: opsTags,
        summary: 'Liveness: 200 while the process runs. No dependency calls.',
        response: { 200: successSchema({ type: 'object', properties: { status: { type: 'string' }, uptime_s: { type: 'number' } } }) },
      },
    },
    async (req) => ok(opts.service, req.id, { status: 'ok', uptime_s: Math.round(process.uptime()) }),
  );

  app.get(
    '/ready',
    {
      schema: {
        tags: opsTags,
        summary: 'Readiness: 200 when local dependencies are ready, 503 otherwise.',
        response: {
          200: successSchema({ type: 'object', properties: { status: { type: 'string' }, checks: { type: 'array' } } }),
          503: errorSchema,
        },
      },
    },
    async (req, reply) => {
      let checks: ReadyCheck[];
      try {
        checks = await opts.readiness();
      } catch (err) {
        checks = [{ name: 'readiness', ok: false, detail: (err as Error).message }];
      }
      if (opts.readySentinel && existsSync(opts.readySentinel)) checks.push({ name: 'sentinel', ok: false, detail: 'forced unready' });
      if (draining) checks.push({ name: 'shutdown', ok: false, detail: 'draining' });
      const ready = checks.every((c) => c.ok);
      metrics.ready.set(ready ? 1 : 0);
      if (!ready) {
        return reply.status(503).send(fail(opts.service, req.id, 'NOT_READY', 'Service is not ready.', { checks }));
      }
      return ok(opts.service, req.id, { status: 'ready', checks });
    },
  );

  app.get(
    '/metrics',
    {
      schema: {
        tags: opsTags,
        summary: 'Prometheus exposition text (internal).',
        response: { 200: { description: 'Prometheus text format 0.0.4', content: { 'text/plain': { schema: { type: 'string' } } } } },
      },
    },
    async (_req, reply) => {
      reply.header('content-type', metrics.registry.contentType);
      return metrics.registry.metrics();
    },
  );

  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  function callerCheck(req: FastifyRequest, allowed: string[]): boolean {
    const name = headerValue(req, 'x-strata-caller');
    const token = headerValue(req, 'x-strata-token');
    if (!name || !token || !allowed.includes(name)) return false;
    const expected = opts.callerTokens?.get(name);
    if (!expected || !safeEqual(token, expected)) return false;
    req.caller = name;
    return true;
  }

  function operatorCheck(req: FastifyRequest): boolean {
    const token = headerValue(req, 'x-strata-operator-token');
    if (!token || !opts.operatorToken || !safeEqual(token, opts.operatorToken)) return false;
    req.caller = 'operator';
    return true;
  }

  const service: Service = {
    app,
    metrics,
    name: opts.service,
    onClose: (fn) => void closers.push(fn),
    isDraining: () => draining,
    beginDrain: () => {
      draining = true;
    },
    // HOST lets the local profile bind to loopback; containers keep the all-interfaces default.
    async listen(port, host = process.env.HOST || '0.0.0.0') {
      const address = await app.listen({ port, host });
      const shutdown = async (signal: string) => {
        if (draining) return;
        service.beginDrain();
        app.log.info({ signal }, 'shutdown requested, draining');
        // DRAIN_MS (deployment setting) keeps serving with /ready 503 so the Service stops routing first.
        const drainMs = Number(process.env.DRAIN_MS ?? opts.drainMs ?? 0);
        await new Promise((r) => setTimeout(r, Number.isFinite(drainMs) && drainMs >= 0 ? Math.min(drainMs, 30_000) : 0));
        await app.close();
        for (const fn of closers.reverse()) await fn();
        app.log.info('shutdown complete');
        process.exit(0);
      };
      process.once('SIGTERM', () => void shutdown('SIGTERM'));
      process.once('SIGINT', () => void shutdown('SIGINT'));
      return address;
    },
    requireCaller: (...allowed) => async (req) => {
      if (!callerCheck(req, allowed)) throw errors.forbidden('Internal caller identity required.');
    },
    requireOperator: () => async (req) => {
      if (!operatorCheck(req)) throw errors.forbidden('Operator credential required.');
    },
    requireCallerOrOperator: (...allowed) => async (req) => {
      if (!callerCheck(req, allowed) && !operatorCheck(req)) throw errors.forbidden('Internal caller or operator credential required.');
    },
  };
  app.addHook('onClose', async () => {
    draining = true;
  });
  return service;
}

export type { FastifyInstance, FastifyReply, FastifyRequest };
