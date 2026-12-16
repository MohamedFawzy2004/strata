// Node Registry: storage membership, heartbeat fencing, failure detection and the NodeDown outbox.
import { lookup } from 'node:dns/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  AppError, callerTokens, createService, errors, errorSchema, int, ok, PgState, request, secret, str, successSchema, withTx,
  type Service,
} from '@strata/kit';

export const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));

export interface RegistryConfig {
  port: number;
  databaseUrl: string;
  nodeDownSeconds: number;
  heartbeatSeconds: number;
  sweepMs: number;
  nodeUrls: Map<string, string>;
  replicationUrl: string;
  selfToken: string;
  callerTokens: Map<string, string>;
  operatorToken: string;
  readySentinel?: string;
  /** Addresses a node's derived host resolves to; requests for that node must come from one of them. */
  resolveNode: (host: string) => Promise<string[]>;
}

const resolveByDns = async (host: string) => (await lookup(host, { all: true })).map((a) => a.address);

export function loadConfig(env: NodeJS.ProcessEnv): RegistryConfig {
  const nodeUrls = new Map<string, string>();
  for (const pair of str(env, 'NODE_URLS').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [id, url] = pair.split('=');
    if (!id || !url || !/^storage-\d{1,2}$/.test(id)) throw new Error(`Bad NODE_URLS entry: ${pair}`);
    nodeUrls.set(id, new URL(url).toString().replace(/\/$/, ''));
  }
  const heartbeatSeconds = int(env, 'HEARTBEAT_SECONDS', 5, 1, 60);
  const nodeDownSeconds = int(env, 'NODE_DOWN_SECONDS', 15, 3, 600);
  if (nodeDownSeconds < heartbeatSeconds * 2) throw new Error('NODE_DOWN_SECONDS must be at least twice HEARTBEAT_SECONDS');
  return {
    port: int(env, 'PORT', 7104, 1, 65535),
    databaseUrl: str(env, 'DATABASE_URL'),
    heartbeatSeconds,
    nodeDownSeconds,
    sweepMs: int(env, 'SWEEP_MS', 1000, 100, 60000),
    nodeUrls,
    replicationUrl: str(env, 'REPLICATION_URL', 'http://127.0.0.1:7105'),
    selfToken: secret(env, 'STRATA_SELF_TOKEN'),
    callerTokens: callerTokens(env),
    operatorToken: secret(env, 'OPERATOR_TOKEN'),
    readySentinel: env.READY_SENTINEL,
    resolveNode: resolveByDns,
  };
}

const NODE_ID = '^storage-[0-9]{1,2}$';
const nodeSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' }, name: { type: 'string' }, base_url: { type: 'string' }, status: { type: 'string', enum: ['UP', 'DOWN'] },
    last_seen: { type: 'string', format: 'date-time' }, used_bytes: { type: 'integer' }, epoch: { type: 'integer' },
    failure_epoch: { type: 'integer' }, seconds_since_seen: { type: 'number' },
    status_changed_at: { type: 'string', format: 'date-time' },
  },
};

interface NodeRow {
  id: string; name: string; base_url: string; status: string; last_seen: Date; used_bytes: string; epoch: string;
  failure_epoch: string; age: number; status_changed_at: Date;
}
const toNode = (r: NodeRow) => ({
  id: r.id, name: r.name, base_url: r.base_url, status: r.status, last_seen: r.last_seen.toISOString(),
  used_bytes: Number(r.used_bytes), epoch: Number(r.epoch), failure_epoch: Number(r.failure_epoch),
  seconds_since_seen: Math.round(r.age * 10) / 10, status_changed_at: r.status_changed_at.toISOString(),
});

export interface Registry extends Service {
  sweepOnce(): Promise<Array<{ id: string; failure_epoch: number }>>;
  dispatchOnce(): Promise<number>;
  startBackground(): void;
}

export async function buildApp(cfg: RegistryConfig, pool: pg.Pool, state: PgState): Promise<Registry> {
  const svc = await createService({
    service: 'registry',
    version: '1.0.0',
    description: 'Storage membership: registration, heartbeats, DOWN detection and NodeDown notification.',
    readiness: () => state.check(),
    acceptingTraffic: () => state.migrated,
    readySentinel: cfg.readySentinel,
    callerTokens: cfg.callerTokens,
    operatorToken: cfg.operatorToken,
    bodyLimit: 8 * 1024,
  });
  const { app, metrics } = svc;
  const nodeUp = metrics.gauge('strata_node_up', '1 if the storage node is UP in the Registry.', ['node_id']);
  const usedBytes = metrics.gauge('strata_storage_used_bytes', 'Bytes stored per node, reported by heartbeat.', ['node_id']);
  const transitions = metrics.counter('strata_node_down_transitions_total', 'UP to DOWN transitions committed by this pod.', ['node_id']);
  // Create each node's series at 0. A labelled counter otherwise appears only on its first inc(), and
  // Prometheus increase()/rate() cannot see a series that starts at 1: the first DOWN after a pod start
  // would be invisible to panels and alerts.
  for (const node_id of cfg.nodeUrls.keys()) transitions.inc({ node_id }, 0);
  const outboxPending = metrics.gauge('strata_outbox_pending', 'Undelivered NodeDown events.');
  const deliveries = metrics.counter('strata_outbox_deliveries_total', 'NodeDown delivery attempts.', ['result']);
  const heartbeats = metrics.counter('strata_heartbeats_total', 'Heartbeats by outcome.', ['result']);

  // Every Storage pod holds the same caller token, so the token cannot tell storage-0 from storage-1
  // (SECURITY.md finding 3). The source address can: a node's derived host (storage-N.storage in
  // Kubernetes, 127.0.0.1 locally) resolves to that one pod, and pod-to-pod traffic keeps its source IP.
  async function requireOwnAddress(nodeId: string, url: string, remote: string, log: { warn: (o: object, m: string) => void }) {
    let addresses: string[];
    try {
      addresses = await cfg.resolveNode(new URL(url).hostname);
    } catch {
      throw new AppError(503, 'IDENTITY_UNRESOLVED', 'The address of this node cannot be resolved yet; retry.');
    }
    const from = remote.replace(/^::ffff:/, '');
    if (!addresses.some((a) => a.replace(/^::ffff:/, '') === from)) {
      log.warn({ node_id: nodeId, from, resolved: addresses }, 'node request from a foreign address rejected');
      throw new AppError(403, 'IDENTITY_MISMATCH', `Requests for ${nodeId} must come from its own address.`);
    }
  }

  app.post(
    '/nodes/register',
    {
      preHandler: svc.requireCaller('storage'),
      schema: {
        tags: ['registry'],
        summary: 'Register (or re-register) a storage node. Returns a new epoch that fences older boots.',
        security: [{ internalCaller: [] }],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['node_id', 'boot_id'],
          properties: {
            node_id: { type: 'string', pattern: NODE_ID },
            boot_id: { type: 'string', format: 'uuid' },
            base_url: { type: 'string', maxLength: 300 },
            used_bytes: { type: 'integer', minimum: 0 },
          },
        },
        response: {
          200: successSchema({
            type: 'object',
            properties: { node_id: { type: 'string' }, epoch: { type: 'integer' }, status: { type: 'string' }, heartbeat_seconds: { type: 'integer' }, node_down_seconds: { type: 'integer' } },
          }),
          400: errorSchema, 403: errorSchema, 503: errorSchema,
        },
      },
    },
    async (req) => {
      const body = req.body as { node_id: string; boot_id: string; base_url?: string; used_bytes?: number };
      const url = cfg.nodeUrls.get(body.node_id);
      if (!url) throw errors.forbidden('Node identity is not in the allowlist.');
      if (body.base_url && body.base_url.replace(/\/$/, '') !== url) {
        throw new AppError(403, 'IDENTITY_MISMATCH', 'base_url does not match the address derived for this node.');
      }
      await requireOwnAddress(body.node_id, url, req.ip, req.log);
      const res = await pool.query<{ epoch: string }>(
        `INSERT INTO nodes (id, name, base_url, status, boot_id, used_bytes, last_seen)
         VALUES ($1, $1, $2, 'UP', $3, $4, now())
         ON CONFLICT (id) DO UPDATE SET base_url = EXCLUDED.base_url, status = 'UP', boot_id = EXCLUDED.boot_id,
           used_bytes = EXCLUDED.used_bytes, epoch = nodes.epoch + 1, seq = 0, last_seen = now(), registered_at = now(),
           status_changed_at = CASE WHEN nodes.status = 'UP' THEN nodes.status_changed_at ELSE now() END
         RETURNING epoch`,
        [body.node_id, url, body.boot_id, body.used_bytes ?? 0],
      );
      nodeUp.set({ node_id: body.node_id }, 1);
      req.log.info({ node_id: body.node_id, epoch: Number(res.rows[0]!.epoch) }, 'node registered');
      return ok('registry', req.id, {
        node_id: body.node_id, epoch: Number(res.rows[0]!.epoch), status: 'UP',
        heartbeat_seconds: cfg.heartbeatSeconds, node_down_seconds: cfg.nodeDownSeconds,
      });
    },
  );

  app.post(
    '/nodes/:id/heartbeat',
    {
      preHandler: svc.requireCaller('storage'),
      schema: {
        tags: ['registry'],
        summary: 'Heartbeat for the current boot. Stale epoch, old boot or repeated sequence never advance last_seen.',
        security: [{ internalCaller: [] }],
        params: { type: 'object', properties: { id: { type: 'string', pattern: NODE_ID } }, required: ['id'] },
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['epoch', 'seq', 'boot_id'],
          properties: {
            epoch: { type: 'integer', minimum: 1 },
            seq: { type: 'integer', minimum: 1 },
            boot_id: { type: 'string', format: 'uuid' },
            used_bytes: { type: 'integer', minimum: 0 },
          },
        },
        response: {
          200: successSchema({ type: 'object', properties: { node_id: { type: 'string' }, last_seen: { type: 'string' }, status: { type: 'string' } } }),
          403: errorSchema, 404: errorSchema, 409: errorSchema, 503: errorSchema,
        },
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const b = req.body as { epoch: number; seq: number; boot_id: string; used_bytes?: number };
      const url = cfg.nodeUrls.get(id);
      if (!url) throw errors.notFound('Node is not registered.');
      await requireOwnAddress(id, url, req.ip, req.log);
      const res = await pool.query<{ last_seen: Date }>(
        `UPDATE nodes SET last_seen = now(), seq = $4, used_bytes = COALESCE($5, used_bytes)
          WHERE id = $1 AND epoch = $2 AND boot_id = $3 AND seq < $4 AND status = 'UP'
          RETURNING last_seen`,
        [id, b.epoch, b.boot_id, b.seq, b.used_bytes ?? null],
      );
      if (res.rows[0]) {
        heartbeats.inc({ result: 'accepted' });
        if (b.used_bytes !== undefined) usedBytes.set({ node_id: id }, b.used_bytes);
        return ok('registry', req.id, { node_id: id, last_seen: res.rows[0].last_seen.toISOString(), status: 'UP' });
      }
      const cur = (await pool.query<{ epoch: string; boot_id: string; status: string; seq: string }>(
        'SELECT epoch, boot_id, status, seq FROM nodes WHERE id = $1', [id],
      )).rows[0];
      let code = 'STALE_SEQUENCE';
      if (!cur) {
        heartbeats.inc({ result: 'unknown' });
        throw errors.notFound('Node is not registered.');
      } else if (cur.status !== 'UP') code = 'NODE_DOWN';
      else if (Number(cur.epoch) !== b.epoch || cur.boot_id !== b.boot_id) code = 'STALE_EPOCH';
      heartbeats.inc({ result: code.toLowerCase() });
      throw errors.conflict(code, 'Heartbeat rejected; re-register if the node restarted or was marked DOWN.');
    },
  );

  app.get(
    '/nodes',
    {
      preHandler: svc.requireCallerOrOperator('metadata', 'replication'),
      schema: {
        tags: ['registry'],
        summary: 'List storage nodes. status=UP returns only members with a fresh heartbeat.',
        security: [{ internalCaller: [] }, { operator: [] }],
        querystring: { type: 'object', additionalProperties: false, properties: { status: { type: 'string', enum: ['UP', 'DOWN', 'ALL'], default: 'ALL' } } },
        response: { 200: successSchema({ type: 'object', properties: { nodes: { type: 'array', items: nodeSchema } } }) },
      },
    },
    async (req) => {
      const { status } = req.query as { status: 'UP' | 'DOWN' | 'ALL' };
      const res = await pool.query<NodeRow & { fresh: boolean }>(
        `SELECT id, name, base_url, status, last_seen, used_bytes, epoch, failure_epoch, status_changed_at,
                EXTRACT(EPOCH FROM now() - last_seen)::float8 AS age,
                last_seen > now() - make_interval(secs => $1) AS fresh
           FROM nodes ORDER BY id`,
        [cfg.nodeDownSeconds],
      );
      const nodes = res.rows
        .map((r) => ({ ...toNode(r), status: r.status === 'UP' && r.fresh ? 'UP' : 'DOWN' }))
        .filter((n) => status === 'ALL' || n.status === status);
      return ok('registry', req.id, { nodes });
    },
  );

  /** Marks every UP node whose last heartbeat is older than the threshold DOWN and writes one outbox event per failure epoch. */
  async function sweepOnce() {
    const downed = await withTx(pool, async (c) => {
      const res = await c.query<{ id: string; failure_epoch: string; last_seen: Date }>(
        `UPDATE nodes SET status = 'DOWN', failure_epoch = failure_epoch + 1, status_changed_at = now()
          WHERE status = 'UP' AND last_seen <= now() - make_interval(secs => $1)
          RETURNING id, failure_epoch, last_seen`,
        [cfg.nodeDownSeconds],
      );
      for (const r of res.rows) {
        await c.query(
          `INSERT INTO node_events_outbox (event_id, node_id, failure_epoch)
           VALUES (gen_random_uuid(), $1, $2) ON CONFLICT (node_id, failure_epoch) DO NOTHING`,
          [r.id, r.failure_epoch],
        );
      }
      return res.rows;
    });
    for (const r of downed) {
      transitions.inc({ node_id: r.id });
      app.log.warn({ node_id: r.id, failure_epoch: Number(r.failure_epoch), last_seen: r.last_seen.toISOString(), event: 'node_down' }, 'node marked DOWN');
    }
    const all = await pool.query<{ id: string; up: boolean; used_bytes: string }>(
      `SELECT id, status = 'UP' AND last_seen > now() - make_interval(secs => $1) AS up, used_bytes FROM nodes`,
      [cfg.nodeDownSeconds],
    );
    for (const r of all.rows) {
      nodeUp.set({ node_id: r.id }, r.up ? 1 : 0);
      usedBytes.set({ node_id: r.id }, Number(r.used_bytes));
    }
    return downed.map((r) => ({ id: r.id, failure_epoch: Number(r.failure_epoch) }));
  }

  /** Claims due outbox rows with a lease and POSTs them to Replication. At-least-once; Replication deduplicates. */
  async function dispatchOnce(): Promise<number> {
    const claimed = await pool.query<{ id: string; event_id: string; node_id: string; failure_epoch: string; attempts: number; created_at: Date }>(
      `UPDATE node_events_outbox o SET lease_until = now() + interval '10 seconds', attempts = attempts + 1
        WHERE o.id IN (SELECT id FROM node_events_outbox
                        WHERE status = 'PENDING' AND next_attempt_at <= now() AND (lease_until IS NULL OR lease_until < now())
                        ORDER BY id LIMIT 10 FOR UPDATE SKIP LOCKED)
        RETURNING o.id, o.event_id, o.node_id, o.failure_epoch, o.attempts, o.created_at`,
    );
    let delivered = 0;
    for (const e of claimed.rows) {
      try {
        const res = await request(`${cfg.replicationUrl}/replication/node-down`, {
          method: 'POST',
          json: { event_id: e.event_id, node_id: e.node_id, failure_epoch: Number(e.failure_epoch), detected_at: e.created_at.toISOString() },
          caller: { name: 'registry', token: cfg.selfToken },
          timeoutMs: 3000,
        });
        if (res.status !== 202 && res.status !== 200) throw new Error(`HTTP ${res.status}`);
        await res.body?.cancel();
        await pool.query(`UPDATE node_events_outbox SET status = 'DELIVERED', delivered_at = now(), lease_until = NULL, last_error = NULL WHERE id = $1`, [e.id]);
        deliveries.inc({ result: 'delivered' });
        app.log.info({ event_id: e.event_id, node_id: e.node_id, attempts: e.attempts, event: 'node_down_delivered' }, 'NodeDown delivered');
        delivered++;
      } catch (err) {
        const backoff = Math.min(30, 2 ** Math.min(e.attempts, 5));
        await pool.query(
          `UPDATE node_events_outbox SET lease_until = NULL, last_error = $2, next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1`,
          [e.id, (err as Error).message.slice(0, 200), backoff],
        );
        deliveries.inc({ result: 'retry' });
        app.log.warn({ event_id: e.event_id, attempts: e.attempts, retry_in_s: backoff, err: (err as Error).message }, 'NodeDown delivery failed');
      }
    }
    const pending = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM node_events_outbox WHERE status = 'PENDING'");
    outboxPending.set(pending.rows[0]!.n);
    return delivered;
  }

  let timer: NodeJS.Timeout | undefined;
  let running = false;
  const registry: Registry = {
    ...svc,
    sweepOnce,
    dispatchOnce,
    startBackground() {
      timer = setInterval(async () => {
        if (running || !state.migrated) return;
        running = true;
        try {
          await sweepOnce();
          await dispatchOnce();
        } catch (err) {
          app.log.warn({ err: (err as Error).message }, 'registry loop iteration failed');
        } finally {
          running = false;
        }
      }, cfg.sweepMs);
    },
  };
  app.addHook('onClose', async () => clearInterval(timer));
  return registry;
}
