// Storage Node: chunk bytes on the node's own volume, registration + heartbeat, and chaos endpoints.
import { randomUUID } from 'node:crypto';
import { accessSync, constants, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  AppError, binarySchema, callerTokens, callJson, createService, errors, errorSchema, int, ok, secret, str, successSchema, UpstreamError,
  type FastifyRequest, type Service,
} from '@strata/kit';
import { Catalog, Chaos, CHUNK_ID, sha256 } from './catalog.ts';

const MIGRATION = readFileSync(fileURLToPath(new URL('../migrations/001_init.sql', import.meta.url)), 'utf8');
const MAX_CHUNK = 1_048_576;

export interface StorageConfig {
  port: number;
  nodeId: string;
  dataDir: string;
  registryUrl: string;
  baseUrl?: string;
  heartbeatSeconds: number;
  selfToken: string;
  callerTokens: Map<string, string>;
  operatorToken: string;
  chaosMaxTtlSeconds: number;
  readySentinel?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv): StorageConfig {
  // In Kubernetes the StatefulSet pod name (storage-N) is the stable identity.
  const nodeId = env.NODE_ID || env.HOSTNAME || '';
  if (!/^storage-\d{1,2}$/.test(nodeId)) throw new Error(`NODE_ID/HOSTNAME must look like storage-N, got "${nodeId}"`);
  return {
    port: int(env, 'PORT', 7103, 1, 65535),
    nodeId,
    dataDir: str(env, 'DATA_DIR'),
    registryUrl: str(env, 'REGISTRY_URL', 'http://127.0.0.1:7104'),
    baseUrl: env.BASE_URL,
    heartbeatSeconds: int(env, 'HEARTBEAT_SECONDS', 5, 1, 60),
    selfToken: secret(env, 'STRATA_SELF_TOKEN'),
    callerTokens: callerTokens(env),
    operatorToken: secret(env, 'OPERATOR_TOKEN'),
    chaosMaxTtlSeconds: int(env, 'CHAOS_MAX_TTL_SECONDS', 120, 10, 600),
    readySentinel: env.READY_SENTINEL,
  };
}

const idParams = { type: 'object', required: ['chunk_id'], properties: { chunk_id: { type: 'string', pattern: CHUNK_ID.source } } };
const receipt = {
  type: 'object',
  properties: { chunk_id: { type: 'string' }, node_id: { type: 'string' }, size: { type: 'integer' }, hash: { type: 'string' }, created: { type: 'boolean' } },
};
const ruleSchema = {
  type: 'object',
  properties: { type: { type: 'string' }, value: { type: 'number' }, enabled: { type: 'boolean' }, expires_at: { type: ['string', 'null'] } },
};

export interface StorageNode extends Service {
  catalog: Catalog;
  chaos: Chaos;
  registration: { registered: boolean; epoch: number; seq: number; bootId: string };
  heartbeatOnce(): Promise<void>;
  registerOnce(): Promise<void>;
  startBackground(): void;
}

export async function buildApp(cfg: StorageConfig, random: () => number = Math.random): Promise<StorageNode> {
  const catalog = new Catalog(cfg.dataDir, MIGRATION);
  const chaos = new Chaos(catalog.db);
  const registration = { registered: false, epoch: 0, seq: 0, bootId: randomUUID() };

  const svc = await createService({
    service: 'storage',
    version: '1.0.0',
    description: 'Storage node: immutable chunk objects on a dedicated volume, membership heartbeats and chaos injection.',
    readiness: async () => {
      let writable = true;
      try {
        accessSync(cfg.dataDir, constants.W_OK);
      } catch {
        writable = false;
      }
      return [
        { name: 'catalog', ok: catalog.db.isOpen },
        { name: 'volume_writable', ok: writable },
        { name: 'registered', ok: registration.registered },
      ];
    },
    readySentinel: cfg.readySentinel,
    callerTokens: cfg.callerTokens,
    operatorToken: cfg.operatorToken,
    bodyLimit: MAX_CHUNK + 1024,
  });
  const { app, metrics } = svc;
  // Identity on every answer, errors included: callers only treat a response as evidence about THIS node's
  // copy when it proves which node sent it (Replication integrity verdicts, ADR 0011).
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('x-node-id', cfg.nodeId);
  });
  const nodeLabel = { node_id: cfg.nodeId };
  const objectsGauge = metrics.gauge('strata_storage_objects', 'Objects in this node catalog.', ['node_id']);
  const bytesGauge = metrics.gauge('strata_storage_used_bytes', 'Bytes stored on this node.', ['node_id']);
  const injections = metrics.counter('strata_chaos_injections_total', 'Chaos faults injected into object IO.', ['node_id', 'mode']);
  const chaosActive = metrics.gauge('strata_chaos_active', '1 while a chaos rule is active.', ['node_id', 'mode']);
  const hbFailures = metrics.counter('strata_heartbeat_failures_total', 'Failed heartbeat or registration calls.', ['node_id']);
  const refreshGauges = () => {
    const s = catalog.stats();
    objectsGauge.set(nodeLabel, s.objects);
    bytesGauge.set(nodeLabel, s.bytes);
    const active = chaos.active();
    for (const mode of ['latency', 'error_rate']) chaosActive.set({ ...nodeLabel, mode }, active.some((r) => r.type === mode) ? 1 : 0);
  };

  const recovered = catalog.reconcile();
  app.log.info({ ...recovered, node_id: cfg.nodeId }, 'catalog reconciled');
  refreshGauges();

  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_CHUNK }, (_req, body, done) => done(null, body));

  // Chaos applies to object IO only; never to heartbeats, probes, metrics or chaos reset.
  async function applyChaos(req: FastifyRequest) {
    for (const rule of chaos.active()) {
      if (rule.type === 'latency') {
        injections.inc({ ...nodeLabel, mode: 'latency' });
        await new Promise((r) => setTimeout(r, rule.value));
      } else if (rule.type === 'error_rate' && random() < rule.value) {
        injections.inc({ ...nodeLabel, mode: 'error_rate' });
        req.log.info({ chaos: 'error_rate' }, 'chaos error injected');
        throw new AppError(503, 'CHAOS_INJECTED', 'Injected fault (chaos error-rate rule).', { node_id: cfg.nodeId });
      }
    }
  }
  const objectAuth = svc.requireCallerOrOperator('metadata', 'replication');
  const objectGuards = [objectAuth, applyChaos];

  app.put(
    '/objects/:chunk_id',
    {
      preHandler: objectGuards,
      schema: {
        tags: ['objects'],
        summary: 'Store an immutable chunk. Idempotent for identical bytes; 409 if the id already holds different bytes.',
        security: [{ internalCaller: [] }],
        params: idParams,
        headers: {
          type: 'object',
          required: ['x-chunk-sha256', 'content-type'],
          properties: { 'x-chunk-sha256': { type: 'string', pattern: '^[0-9a-f]{64}$' }, 'content-type': { type: 'string', const: 'application/octet-stream' } },
        },
        consumes: ['application/octet-stream'],
        response: { 200: successSchema(receipt), 201: successSchema(receipt), 400: errorSchema, 409: errorSchema, 503: errorSchema },
      },
    },
    async (req, reply) => {
      const { chunk_id } = req.params as { chunk_id: string };
      const expected = req.headers['x-chunk-sha256'] as string;
      const body = req.body as Buffer | undefined;
      if (!Buffer.isBuffer(body) || body.length === 0) throw errors.badRequest('Chunk body must be non-empty octets.');
      const actual = sha256(body);
      if (actual !== expected) throw new AppError(400, 'DIGEST_MISMATCH', 'Body digest does not match X-Chunk-SHA256.', { expected });
      const result = await catalog.put(chunk_id, body, actual);
      if (result.status === 'conflict') throw errors.conflict('CHUNK_CONFLICT', 'Chunk id already holds different bytes.');
      refreshGauges();
      const r = result.row;
      return reply
        .status(result.status === 'created' ? 201 : 200)
        .send(ok('storage', req.id, { chunk_id: r.chunk_id, node_id: cfg.nodeId, size: r.size, hash: r.hash, created: result.status === 'created' }));
    },
  );

  app.get(
    '/objects/:chunk_id',
    {
      preHandler: objectGuards,
      schema: {
        tags: ['objects'],
        summary: 'Read chunk octets. Headers carry the stored size and SHA-256; callers verify against Metadata.',
        security: [{ internalCaller: [] }],
        params: idParams,
        response: { 200: binarySchema('Chunk octets. X-Chunk-SHA256 and X-Chunk-Size carry the stored digest and length.'), 404: errorSchema, 503: errorSchema },
      },
    },
    async (req, reply) => {
      const { chunk_id } = req.params as { chunk_id: string };
      const row = catalog.get(chunk_id);
      if (!row) throw new AppError(404, 'OBJECT_NOT_FOUND', 'Chunk is not stored on this node.', { node_id: cfg.nodeId });
      const bytes = await catalog.read(row).catch(() => {
        throw new AppError(404, 'OBJECT_NOT_FOUND', 'Chunk file is missing on this node.', { node_id: cfg.nodeId });
      });
      return reply
        .header('content-type', 'application/octet-stream')
        .header('x-chunk-sha256', row.hash)
        .header('x-chunk-size', String(row.size))
        .header('x-node-id', cfg.nodeId)
        .send(bytes);
    },
  );

  app.delete(
    '/objects/:chunk_id',
    {
      preHandler: objectGuards,
      schema: {
        tags: ['objects'],
        summary: 'Delete a chunk. Idempotent: 200 also when already absent.',
        security: [{ internalCaller: [] }],
        params: idParams,
        response: { 200: successSchema({ type: 'object', properties: { chunk_id: { type: 'string' }, deleted: { type: 'boolean' } } }) },
      },
    },
    async (req) => {
      const { chunk_id } = req.params as { chunk_id: string };
      const deleted = await catalog.delete(chunk_id);
      refreshGauges();
      return ok('storage', req.id, { chunk_id, node_id: cfg.nodeId, deleted });
    },
  );

  const ttl = { type: 'integer', minimum: 1, maximum: cfg.chaosMaxTtlSeconds, default: Math.min(90, cfg.chaosMaxTtlSeconds) };
  app.post(
    '/chaos/latency',
    {
      preHandler: svc.requireOperator(),
      schema: {
        tags: ['chaos'],
        summary: 'Add fixed latency to object IO on this node only, for a bounded time.',
        security: [{ operator: [] }],
        body: { type: 'object', additionalProperties: false, required: ['ms'], properties: { ms: { type: 'integer', minimum: 1, maximum: 10000 }, ttl_s: ttl } },
        response: { 200: successSchema(ruleSchema), 400: errorSchema, 403: errorSchema },
      },
    },
    async (req) => {
      const b = req.body as { ms: number; ttl_s: number };
      const rule = chaos.set('latency', b.ms, b.ttl_s);
      refreshGauges();
      req.log.warn({ chaos: rule }, 'chaos latency enabled');
      return ok('storage', req.id, { ...rule, node_id: cfg.nodeId });
    },
  );

  app.post(
    '/chaos/error-rate',
    {
      preHandler: svc.requireOperator(),
      schema: {
        tags: ['chaos'],
        summary: 'Fail a fraction of object IO requests on this node with 503, for a bounded time.',
        security: [{ operator: [] }],
        body: {
          type: 'object', additionalProperties: false, required: ['probability'],
          properties: { probability: { type: 'number', minimum: 0, maximum: 1 }, ttl_s: ttl },
        },
        response: { 200: successSchema(ruleSchema), 400: errorSchema, 403: errorSchema },
      },
    },
    async (req) => {
      const b = req.body as { probability: number; ttl_s: number };
      const rule = chaos.set('error_rate', b.probability, b.ttl_s);
      refreshGauges();
      req.log.warn({ chaos: rule }, 'chaos error-rate enabled');
      return ok('storage', req.id, { ...rule, node_id: cfg.nodeId });
    },
  );

  app.delete(
    '/chaos',
    {
      preHandler: svc.requireOperator(),
      schema: {
        tags: ['chaos'],
        summary: 'Disable all chaos rules on this node. Always reachable; safe to repeat.',
        security: [{ operator: [] }],
        response: { 200: successSchema({ type: 'object', properties: { disabled: { type: 'array', items: ruleSchema } } }) },
      },
    },
    async (req) => {
      const disabled = chaos.reset();
      refreshGauges();
      req.log.warn({ disabled: disabled.length }, 'chaos reset');
      return ok('storage', req.id, { node_id: cfg.nodeId, disabled });
    },
  );

  const caller = { name: 'storage', token: cfg.selfToken };
  async function registerOnce() {
    const data = (await callJson<{ epoch: number }>(`${cfg.registryUrl}/nodes/register`, {
      method: 'POST',
      caller,
      json: { node_id: cfg.nodeId, boot_id: registration.bootId, used_bytes: catalog.stats().bytes, ...(cfg.baseUrl ? { base_url: cfg.baseUrl } : {}) },
      timeoutMs: 2000,
    })).data;
    registration.epoch = data.epoch;
    registration.seq = 0;
    registration.registered = true;
    app.log.info({ node_id: cfg.nodeId, epoch: data.epoch }, 'registered with registry');
  }

  async function heartbeatOnce() {
    try {
      if (!registration.registered) return await registerOnce();
      registration.seq++;
      await callJson(`${cfg.registryUrl}/nodes/${cfg.nodeId}/heartbeat`, {
        method: 'POST',
        caller,
        json: { epoch: registration.epoch, seq: registration.seq, boot_id: registration.bootId, used_bytes: catalog.stats().bytes },
        timeoutMs: 2000,
      });
    } catch (err) {
      hbFailures.inc(nodeLabel);
      const code = err instanceof UpstreamError ? err.code : 'ERROR';
      app.log.warn({ code, err: (err as Error).message }, 'heartbeat/registration failed');
      // Fenced or marked DOWN: register again with a new epoch on the next tick.
      if (err instanceof UpstreamError && ['NODE_DOWN', 'STALE_EPOCH', 'STALE_SEQUENCE', 'NOT_FOUND'].includes(err.code)) {
        await registerOnce().catch(() => undefined);
      }
    }
  }

  let timer: NodeJS.Timeout | undefined;
  const node: StorageNode = {
    ...svc,
    catalog,
    chaos,
    registration,
    registerOnce,
    heartbeatOnce,
    startBackground() {
      void heartbeatOnce();
      timer = setInterval(() => {
        refreshGauges();
        void heartbeatOnce();
      }, cfg.heartbeatSeconds * 1000);
    },
  };
  app.addHook('onClose', async () => {
    clearInterval(timer);
    catalog.close();
  });
  return node;
}
