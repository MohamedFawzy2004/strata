// Replication service: placement, NodeDown handling, leased repair tasks, integrity scans and a safety sweep.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  callerTokens, callJson, createService, errors, errorSchema, int, ok, PgState, request, secret, str, successSchema,
  UpstreamError, type CallerIdentity, type Service,
} from '@strata/kit';

export const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const ordinal = (id: string) => Number(id.split('-')[1]);

export interface ReplicationConfig {
  port: number;
  databaseUrl: string;
  registryUrl: string;
  metadataUrl: string;
  self: CallerIdentity;
  callerTokens: Map<string, string>;
  operatorToken: string;
  replicationFactor: number;
  workerMs: number;
  sweepSeconds: number;
  leaseSeconds: number;
  maxAttempts: number;
  readySentinel?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv): ReplicationConfig {
  return {
    port: int(env, 'PORT', 7105, 1, 65535),
    databaseUrl: str(env, 'DATABASE_URL'),
    registryUrl: str(env, 'REGISTRY_URL', 'http://127.0.0.1:7104'),
    metadataUrl: str(env, 'METADATA_URL', 'http://127.0.0.1:7102'),
    self: { name: 'replication', token: secret(env, 'STRATA_SELF_TOKEN') },
    callerTokens: callerTokens(env),
    operatorToken: secret(env, 'OPERATOR_TOKEN'),
    replicationFactor: int(env, 'REPLICATION_FACTOR', 2, 1, 3),
    workerMs: int(env, 'WORKER_MS', 1000, 100, 60000),
    sweepSeconds: int(env, 'SWEEP_SECONDS', 30, 5, 3600),
    leaseSeconds: int(env, 'LEASE_SECONDS', 30, 5, 600),
    maxAttempts: int(env, 'MAX_ATTEMPTS', 6, 1, 50),
    readySentinel: env.READY_SENTINEL,
  };
}

interface NodeInfo { id: string; base_url: string; status: 'UP' | 'DOWN' }
interface ChunkItem { chunk_id: number; file_id: number; chunk_no: number; size: number; hash: string; version: number; expected_rf: number; replicas: string[] }
interface ReplicaView { chunk_id: number; hash: string; size: number; version: number; file_status: string; expected_rf: number; replicas: Array<{ node_id: string }> }
interface TaskRow { id: string; chunk_id: string; failed_node: string | null; attempts: number; claim_token: string; cause: string }

const taskSchema = {
  type: 'object',
  properties: {
    id: { type: 'integer' }, chunk_id: { type: 'integer' }, source_node: { type: ['string', 'null'] }, target_node: { type: ['string', 'null'] },
    failed_node: { type: ['string', 'null'] }, status: { type: 'string' }, attempts: { type: 'integer' }, cause: { type: 'string' },
    last_error: { type: ['string', 'null'] }, created_at: { type: 'string' }, updated_at: { type: 'string' }, finished_at: { type: ['string', 'null'] },
  },
};

export interface ReplicationApp extends Service {
  scanInboxOnce(): Promise<number>;
  runTasksOnce(): Promise<number>;
  sweepOnce(): Promise<number>;
  integrityOnce(): Promise<number>;
  startBackground(): void;
}

export async function buildApp(cfg: ReplicationConfig, pool: pg.Pool, state: PgState): Promise<ReplicationApp> {
  const svc = await createService({
    service: 'replication',
    version: '1.0.0',
    description: 'Placement, re-replication after NodeDown events, retries and integrity checks.',
    readiness: () => state.check(),
    acceptingTraffic: () => state.migrated,
    readySentinel: cfg.readySentinel,
    callerTokens: cfg.callerTokens,
    operatorToken: cfg.operatorToken,
  });
  const { app, metrics } = svc;
  const repairs = metrics.counter('strata_repairs_total', 'Repair task outcomes.', ['result']);
  const taskGauge = metrics.gauge('strata_replication_tasks', 'Replication tasks by status.', ['status']);
  const findings = metrics.counter('strata_integrity_findings_total', 'Integrity scan findings.', ['kind']);
  const events = metrics.counter('strata_node_down_events_total', 'NodeDown events received.', ['result']);
  const self = cfg.self;

  // Keep the stored policy in sync with the configured factor (ConfigMap is the source of truth).
  async function syncPolicy() {
    await pool.query('UPDATE replication_policies SET default_factor = $1, updated_at = now() WHERE id = 1 AND default_factor <> $1', [cfg.replicationFactor]);
  }

  async function nodes(requestId?: string): Promise<NodeInfo[]> {
    const { data } = await callJson<{ nodes: NodeInfo[] }>(`${cfg.registryUrl}/nodes?status=ALL`, { caller: self, requestId, timeoutMs: 2000 });
    return data.nodes.sort((a, b) => ordinal(a.id) - ordinal(b.id));
  }

  app.post(
    '/replication/plan',
    {
      preHandler: svc.requireCaller('metadata'),
      schema: {
        tags: ['replication'],
        summary: 'Choose RF distinct UP nodes for a chunk: sorted UP nodes, starting at chunk_id mod N.',
        security: [{ internalCaller: [] }],
        body: {
          type: 'object', additionalProperties: false, required: ['chunk_id', 'size'],
          properties: {
            chunk_id: { type: 'integer', minimum: 1 },
            size: { type: 'integer', minimum: 1, maximum: 1048576 },
          },
          examples: [{ chunk_id: 21, size: 1048576 }],
        },
        response: {
          200: successSchema({ type: 'object', properties: { chunk_id: { type: 'integer' }, target_nodes: { type: 'array', items: { type: 'string' } }, replication_factor: { type: 'integer' } } }),
          503: errorSchema,
        },
      },
    },
    async (req) => {
      const b = req.body as { chunk_id: number; size: number };
      let up: NodeInfo[];
      try {
        up = (await nodes(req.id)).filter((n) => n.status === 'UP');
      } catch {
        throw errors.unavailable('REGISTRY_UNAVAILABLE', 'Node membership is unavailable.');
      }
      const factor = cfg.replicationFactor;
      if (up.length < factor) {
        throw errors.unavailable('INSUFFICIENT_NODES', `${factor} healthy storage nodes are required.`, { required: factor, available: up.length });
      }
      // Rotate by chunk_id. Ids are sequential, so one file's chunks still rotate across the nodes and
      // consecutive files start on different nodes. (Rotating by chunk_no put every first chunk on the
      // same pair, which left storage-2 almost empty under a workload of single-chunk files.)
      const target_nodes = Array.from({ length: factor }, (_, i) => up[(b.chunk_id + i) % up.length]!.id);
      return ok('replication', req.id, { chunk_id: b.chunk_id, target_nodes, replication_factor: factor });
    },
  );

  app.post(
    '/replication/node-down',
    {
      preHandler: svc.requireCaller('registry'),
      schema: {
        tags: ['replication'],
        summary: 'Asynchronous NodeDown event from the Registry outbox. Durable receipt; duplicates are acknowledged without new work.',
        security: [{ internalCaller: [] }],
        body: {
          type: 'object', additionalProperties: false, required: ['event_id', 'node_id', 'failure_epoch'],
          properties: {
            event_id: { type: 'string', format: 'uuid' },
            node_id: { type: 'string', pattern: '^storage-[0-9]{1,2}$' },
            failure_epoch: { type: 'integer', minimum: 1 },
            detected_at: { type: 'string', format: 'date-time' },
          },
        },
        response: { 202: successSchema({ type: 'object', properties: { event_id: { type: 'string' }, duplicate: { type: 'boolean' } } }) },
      },
    },
    async (req, reply) => {
      const b = req.body as { event_id: string; node_id: string; failure_epoch: number };
      const res = await pool.query(
        `INSERT INTO node_down_inbox (event_id, node_id, failure_epoch) VALUES ($1, $2, $3) ON CONFLICT (event_id) DO NOTHING`,
        [b.event_id, b.node_id, b.failure_epoch],
      );
      const duplicate = res.rowCount === 0;
      events.inc({ result: duplicate ? 'duplicate' : 'accepted' });
      req.log.warn({ ...b, duplicate, event: 'node_down_received' }, 'NodeDown received');
      return reply.status(202).send(ok('replication', req.id, { event_id: b.event_id, node_id: b.node_id, duplicate }));
    },
  );

  app.get(
    '/replication/tasks',
    {
      preHandler: svc.requireOperator(),
      schema: {
        tags: ['replication'],
        summary: 'Repair tasks (newest first) and recent integrity scans.',
        security: [{ operator: [] }],
        querystring: {
          type: 'object', additionalProperties: false,
          properties: {
            status: { type: 'string', enum: ['PENDING', 'RUNNING', 'RETRY_WAIT', 'SUCCEEDED', 'FAILED', 'CANCELLED'] },
            limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
            cursor: { type: 'integer', minimum: 1 },
          },
        },
        response: { 200: successSchema({ type: 'object', properties: { tasks: { type: 'array', items: taskSchema }, next_cursor: { type: ['integer', 'null'] }, scans: { type: 'array' } } }) },
      },
    },
    async (req) => {
      const q = req.query as { status?: string; limit: number; cursor?: number };
      const res = await pool.query(
        `SELECT id, chunk_id, source_node, target_node, failed_node, status, attempts, cause, last_error, created_at, updated_at, finished_at
           FROM replication_tasks WHERE ($1::text IS NULL OR status = $1) AND ($2::bigint IS NULL OR id < $2)
          ORDER BY id DESC LIMIT $3`,
        [q.status ?? null, q.cursor ?? null, q.limit + 1],
      );
      const rows = res.rows.slice(0, q.limit).map((r) => ({
        ...r, id: Number(r.id), chunk_id: Number(r.chunk_id), created_at: r.created_at.toISOString(),
        updated_at: r.updated_at.toISOString(), finished_at: r.finished_at?.toISOString() ?? null,
      }));
      const scans = await pool.query(
        `SELECT id, file_id, status, checked, healthy, corrupt, missing, unreachable, unknown, inconclusive, repairs_queued, lost_chunks,
                created_at, finished_at
           FROM integrity_scans ORDER BY created_at DESC LIMIT 5`,
      );
      return ok('replication', req.id, { tasks: rows, next_cursor: res.rows.length > q.limit ? rows[rows.length - 1]!.id : null, scans: scans.rows });
    },
  );

  app.post(
    '/integrity/check',
    {
      preHandler: svc.requireCallerOrOperator('metadata'),
      schema: {
        tags: ['integrity'],
        summary: 'Start a bounded integrity scan (one file, or all available chunks). Verifies every registered replica.',
        security: [{ operator: [] }, { internalCaller: [] }],
        body: { type: 'object', additionalProperties: false, properties: { file_id: { type: 'integer', minimum: 1 } } },
        response: { 202: successSchema({ type: 'object', properties: { scan_id: { type: 'string' }, file_id: { type: ['integer', 'null'] } } }) },
      },
    },
    async (req, reply) => {
      const fileId = (req.body as { file_id?: number } | undefined)?.file_id ?? null;
      const scanId = randomUUID();
      await pool.query('INSERT INTO integrity_scans (id, file_id) VALUES ($1, $2)', [scanId, fileId]);
      req.log.info({ scan_id: scanId, file_id: fileId }, 'integrity scan queued');
      return reply.status(202).send(ok('replication', req.id, { scan_id: scanId, file_id: fileId, status: 'RUNNING' }));
    },
  );

  async function internalChunks(params: Record<string, string | number>) {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
    return (await callJson<{ items: ChunkItem[]; through_id: number; next_cursor: number | null }>(
      `${cfg.metadataUrl}/internal/chunks?${qs}`, { caller: self, timeoutMs: 5000 },
    )).data;
  }

  async function enqueue(chunkId: number, cause: string, failedNode: string | null, eventId: string | null): Promise<boolean> {
    // One active task per chunk. A NodeDown for a different node re-targets a task that is still waiting, so the
    // claim order (ADR 0013) sees the failure that is open now rather than an older one that may have recovered.
    // A running task is left alone; a sweep (no failed node) never overrides an event; an INTEGRITY task keeps its
    // failed_node, which names the node with the confirmed bad copy (target preference, ADR 0008).
    const res = await pool.query(
      `INSERT INTO replication_tasks (chunk_id, failed_node, status, cause, event_id) VALUES ($1, $2, 'PENDING', $3, $4)
       ON CONFLICT (chunk_id) WHERE status IN ('PENDING', 'RUNNING', 'RETRY_WAIT')
       DO UPDATE SET failed_node = EXCLUDED.failed_node, cause = EXCLUDED.cause, event_id = EXCLUDED.event_id, updated_at = now()
        WHERE EXCLUDED.cause = 'NODE_DOWN' AND replication_tasks.status <> 'RUNNING' AND replication_tasks.cause <> 'INTEGRITY'
          AND replication_tasks.failed_node IS DISTINCT FROM EXCLUDED.failed_node`,
      [chunkId, failedNode, cause, eventId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  /** Fan out NodeDown events into per-chunk tasks. Idempotent: concurrent scanners only race on deduplicated inserts. */
  async function scanInboxOnce(): Promise<number> {
    const inbox = await pool.query<{ event_id: string; node_id: string; cursor_id: string; high_water_id: string | null }>(
      `SELECT event_id, node_id, cursor_id, high_water_id FROM node_down_inbox WHERE status = 'SCANNING' ORDER BY received_at LIMIT 5`,
    );
    let queued = 0;
    for (const e of inbox.rows) {
      const page = await internalChunks({
        node_id: e.node_id, after_id: e.cursor_id, limit: 100, ...(e.high_water_id ? { through_id: e.high_water_id } : {}),
      });
      for (const item of page.items) if (await enqueue(item.chunk_id, 'NODE_DOWN', e.node_id, e.event_id)) queued++;
      const last = page.items.at(-1)?.chunk_id ?? Number(e.cursor_id);
      await pool.query(
        `UPDATE node_down_inbox SET cursor_id = GREATEST(cursor_id, $2), high_water_id = COALESCE(high_water_id, $3),
                status = CASE WHEN $4 THEN 'DONE' ELSE status END, completed_at = CASE WHEN $4 THEN now() ELSE completed_at END
          WHERE event_id = $1`,
        [e.event_id, last, page.through_id, page.next_cursor === null],
      );
      if (page.next_cursor === null) app.log.info({ event_id: e.event_id, node_id: e.node_id, event: 'node_down_scan_done' }, 'NodeDown fan-out complete');
    }
    return queued;
  }

  async function finish(t: TaskRow, status: string, fields: { source?: string; target?: string; error?: string } = {}) {
    const terminal = ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(status);
    const backoff = Math.min(16, 2 ** Math.max(0, t.attempts - 1)) * (0.75 + Math.random() * 0.5);
    await pool.query(
      `UPDATE replication_tasks SET status = $3, source_node = COALESCE($4, source_node), target_node = COALESCE($5, target_node),
              last_error = $6, lease_until = NULL, updated_at = now(),
              finished_at = CASE WHEN $7 THEN now() ELSE NULL END,
              next_run_at = CASE WHEN $7 THEN next_run_at ELSE now() + make_interval(secs => $8) END
        WHERE id = $1 AND claim_token = $2`,
      [t.id, t.claim_token, status, fields.source ?? null, fields.target ?? null, fields.error ?? null, terminal, backoff],
    );
  }

  /** One repair: verified source -> distinct healthy non-holder -> read-back -> conditional metadata update. */
  async function repair(t: TaskRow): Promise<void> {
    const rid = randomUUID();
    const chunkId = Number(t.chunk_id);
    for (let round = 0; round < 2; round++) {
      let view: ReplicaView;
      try {
        view = (await callJson<ReplicaView>(`${cfg.metadataUrl}/chunks/${chunkId}/replicas`, { caller: self, requestId: rid, timeoutMs: 3000 })).data;
      } catch (err) {
        if (err instanceof UpstreamError && err.status === 404) return finish(t, 'CANCELLED', { error: 'CHUNK_GONE' });
        throw err;
      }
      if (view.file_status !== 'AVAILABLE') return finish(t, 'CANCELLED', { error: 'FILE_NOT_AVAILABLE' });
      const all = await nodes(rid);
      const up = all.filter((n) => n.status === 'UP');
      const holders = view.replicas.map((r) => r.node_id);
      const healthy = up.filter((n) => holders.includes(n.id));
      const factor = view.expected_rf;
      if (healthy.length >= factor) {
        repairs.inc({ result: 'already_satisfied' });
        return finish(t, 'SUCCEEDED', { error: 'ALREADY_SATISFIED' });
      }
      // A verified source: re-read and recompute the digest; never trust a byte count.
      let bytes: Buffer | undefined;
      let source: NodeInfo | undefined;
      for (const n of healthy) {
        const res = await request(`${n.base_url}/objects/${chunkId}`, { caller: self, requestId: rid, timeoutMs: 5000 }).catch(() => undefined);
        if (!res || res.status !== 200) {
          await res?.body?.cancel();
          continue;
        }
        const b = Buffer.from(await res.arrayBuffer());
        if (b.length === view.size && sha256(b) === view.hash) {
          bytes = b;
          source = n;
          break;
        }
        findings.inc({ kind: 'corrupt_source' });
      }
      if (!bytes || !source) return finish(t, t.attempts >= cfg.maxAttempts ? 'FAILED' : 'RETRY_WAIT', { error: 'NO_VALID_SOURCE' });
      // Prefer a node other than the one that lost/corrupted the copy: its catalog may still hold
      // the old entry until Metadata's cleanup removes it.
      const target = up.find((n) => !holders.includes(n.id) && n.id !== t.failed_node) ?? up.find((n) => !holders.includes(n.id));
      if (!target) return finish(t, t.attempts >= cfg.maxAttempts ? 'FAILED' : 'RETRY_WAIT', { error: 'INSUFFICIENT_TARGETS' });

      const put = await request(`${target.base_url}/objects/${chunkId}`, {
        method: 'PUT', caller: self, requestId: rid, body: bytes, headers: { 'x-chunk-sha256': view.hash }, timeoutMs: 5000,
      });
      await put.body?.cancel();
      if (put.status !== 200 && put.status !== 201) throw new Error(`PUT to ${target.id} returned ${put.status}`);
      const back = await request(`${target.base_url}/objects/${chunkId}`, { caller: self, requestId: rid, timeoutMs: 5000 });
      const backBytes = back.status === 200 ? Buffer.from(await back.arrayBuffer()) : Buffer.alloc(0);
      if (sha256(backBytes) !== view.hash) throw new Error(`read-back verification failed on ${target.id}`);

      // Fence: only the current lease holder may commit.
      const still = await pool.query('SELECT 1 FROM replication_tasks WHERE id = $1 AND claim_token = $2 AND status = $3', [t.id, t.claim_token, 'RUNNING']);
      if (!still.rowCount) return;
      const replicas = [...healthy.map((n) => n.id), target.id].slice(0, factor);
      try {
        await callJson(`${cfg.metadataUrl}/chunks/${chunkId}/replicas`, {
          method: 'PUT', caller: self, requestId: rid, timeoutMs: 3000,
          json: { expected_version: view.version, replicas, hash: view.hash },
        });
      } catch (err) {
        if (err instanceof UpstreamError && err.code === 'STALE_VERSION') continue; // re-read and re-plan once
        if (err instanceof UpstreamError && err.code === 'FILE_NOT_AVAILABLE') return finish(t, 'CANCELLED', { error: 'FILE_NOT_AVAILABLE' });
        // Metadata is deleting an old copy on this target (ADR 0010): back off and redo the whole repair later.
        if (err instanceof UpstreamError && err.code === 'CLEANUP_IN_PROGRESS') {
          return finish(t, t.attempts >= cfg.maxAttempts ? 'FAILED' : 'RETRY_WAIT', { error: 'CLEANUP_IN_PROGRESS' });
        }
        throw err;
      }
      repairs.inc({ result: 'success' });
      app.log.info({ chunk_id: chunkId, source: source.id, target: target.id, failed_node: t.failed_node, attempts: t.attempts, event: 'repair_succeeded' }, 'chunk re-replicated');
      return finish(t, 'SUCCEEDED', { source: source.id, target: target.id });
    }
    return finish(t, 'RETRY_WAIT', { error: 'STALE_VERSION' });
  }

  /**
   * Lease due tasks (short transaction, SKIP LOCKED), then run them outside any SQL transaction.
   * Claim order (ADR 0013): event-driven repairs (NODE_DOWN, INTEGRITY) before safety-sweep tasks; then tasks whose
   * failed node is DOWN right now before tasks whose failed node has returned; then oldest first. After a cluster
   * restart a node can be DOWN for seconds and leave thousands of mostly satisfied tasks, and a real, ongoing node
   * loss must not wait behind them. If the Registry cannot be reached the down list is empty (plain event/id order).
   */
  async function runTasksOnce(): Promise<number> {
    const down = await nodes()
      .then((all) => all.filter((n) => n.status === 'DOWN').map((n) => n.id))
      .catch(() => [] as string[]);
    const claimed = await pool.query<TaskRow>(
      `UPDATE replication_tasks t SET status = 'RUNNING', attempts = attempts + 1, claim_token = gen_random_uuid(),
              lease_until = now() + make_interval(secs => $1), updated_at = now()
        WHERE t.id IN (SELECT id FROM replication_tasks
                        WHERE (status IN ('PENDING', 'RETRY_WAIT') AND next_run_at <= now())
                           OR (status = 'RUNNING' AND lease_until < now())
                        ORDER BY (cause = 'SWEEP'), (failed_node = ANY($2::text[])) IS NOT TRUE, id
                        LIMIT 4 FOR UPDATE SKIP LOCKED)
        RETURNING t.id, t.chunk_id, t.failed_node, t.attempts, t.claim_token, t.cause`,
      [cfg.leaseSeconds, down],
    );
    await Promise.all(
      claimed.rows.map(async (t) => {
        try {
          await repair(t);
        } catch (err) {
          repairs.inc({ result: 'retry' });
          app.log.warn({ chunk_id: Number(t.chunk_id), attempts: t.attempts, err: (err as Error).message }, 'repair attempt failed');
          await finish(t, t.attempts >= cfg.maxAttempts ? 'FAILED' : 'RETRY_WAIT', { error: (err as Error).message.slice(0, 200) });
        }
      }),
    );
    const counts = await pool.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM replication_tasks GROUP BY status');
    taskGauge.reset();
    for (const r of counts.rows) taskGauge.set({ status: r.status }, r.n);
    return claimed.rowCount ?? 0;
  }

  /** Safety sweep: any chunk below RF on UP nodes without an active task gets one (missed events, returning capacity). */
  async function sweepOnce(): Promise<number> {
    const up = new Set((await nodes()).filter((n) => n.status === 'UP').map((n) => n.id));
    let after = 0;
    let queued = 0;
    for (let pages = 0; pages < 100; pages++) {
      const page = await internalChunks({ after_id: after, limit: 500 });
      for (const c of page.items) {
        if (c.replicas.filter((r) => up.has(r)).length < c.expected_rf && (await enqueue(c.chunk_id, 'SWEEP', null, null))) queued++;
      }
      if (page.next_cursor === null) break;
      after = page.next_cursor;
    }
    return queued;
  }

  /** Integrity: verify every registered replica of the scan scope; drop bad copies only when a good one exists. */
  type ReadOutcome = 'HEALTHY' | 'MISSING' | 'MISMATCH' | 'UNREACHABLE' | 'UNKNOWN';
  type Verdict = 'HEALTHY' | 'MISSING' | 'CORRUPT' | 'UNREACHABLE' | 'UNKNOWN';

  /** One read of one replica. Only the node's own answer counts as evidence; everything else is UNKNOWN. */
  async function readOnce(node: NodeInfo, c: { chunk_id: number; size: number; hash: string }): Promise<ReadOutcome> {
    let res: Response;
    try {
      res = await request(`${node.base_url}/objects/${c.chunk_id}`, { caller: self, timeoutMs: 5000 });
    } catch {
      return 'UNREACHABLE'; // refused, reset or timed out: says nothing about the copy
    }
    const answeredBy = res.headers.get('x-node-id');
    if (res.status === 404) {
      const body = (await res.json().catch(() => null)) as { error?: { code?: string; details?: { node_id?: string } } } | null;
      const fromNode = body?.error?.details?.node_id;
      // Removal evidence must prove who answered: the node's own error code AND its node_id (header too, when sent).
      const own = body?.error?.code === 'OBJECT_NOT_FOUND' && fromNode === node.id && (answeredBy === null || answeredBy === node.id);
      return own ? 'MISSING' : 'UNKNOWN';
    }
    if (res.status !== 200 || answeredBy !== node.id) {
      await res.body?.cancel();
      return 'UNKNOWN'; // 5xx/chaos, or a different node answered: not evidence either way
    }
    let bytes: Buffer;
    try {
      bytes = Buffer.from(await res.arrayBuffer());
    } catch {
      return 'UNREACHABLE'; // transfer aborted mid-body
    }
    return bytes.length === c.size && sha256(bytes) === c.hash ? 'HEALTHY' : 'MISMATCH';
  }

  /** MISSING and CORRUPT need two consistent reads; a single good read is enough for HEALTHY. */
  async function probe(node: NodeInfo | undefined, c: { chunk_id: number; size: number; hash: string }): Promise<Verdict> {
    if (!node || node.status !== 'UP') return 'UNREACHABLE';
    const first = await readOnce(node, c);
    if (first !== 'MISSING' && first !== 'MISMATCH') return first;
    const second = await readOnce(node, c);
    if (second === first) return first === 'MISMATCH' ? 'CORRUPT' : 'MISSING';
    return second === 'HEALTHY' ? 'HEALTHY' : 'UNKNOWN';
  }

  /**
   * One leased page of the oldest RUNNING scan. Leasing (SKIP LOCKED + lease_until) keeps two Replication pods
   * from scanning the same page; a crashed pod's lease expires and another continues from cursor_id.
   */
  async function integrityOnce(): Promise<number> {
    const token = randomUUID();
    const scan = (await pool.query<{ id: string; file_id: string | null; cursor_id: string }>(
      `UPDATE integrity_scans SET claim_token = $1, lease_until = now() + interval '120 seconds'
        WHERE id = (SELECT id FROM integrity_scans WHERE status = 'RUNNING' AND (lease_until IS NULL OR lease_until < now())
                     ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING id, file_id, cursor_id`, [token],
    )).rows[0];
    if (!scan) return 0;
    const deadline = Date.now() + 60_000; // stay well inside the lease
    const page = await internalChunks({ after_id: scan.cursor_id, limit: 50, ...(scan.file_id ? { file_id: scan.file_id } : {}) });
    const all = new Map((await nodes()).map((n) => [n.id, n]));
    const tally = { checked: 0, healthy: 0, corrupt: 0, missing: 0, unreachable: 0, unknown: 0, inconclusive: 0, queued: 0, lost: 0 };
    let last = Number(scan.cursor_id);
    let complete = true;
    for (const c of page.items) {
      if (Date.now() > deadline) {
        complete = false;
        break;
      }
      const verdicts = new Map<string, Verdict>();
      for (const nodeId of c.replicas) {
        const v = await probe(all.get(nodeId), c);
        verdicts.set(nodeId, v);
        tally.checked++;
        if (v === 'HEALTHY') tally.healthy++;
        else if (v === 'MISSING') tally.missing++;
        else if (v === 'CORRUPT') tally.corrupt++;
        else if (v === 'UNREACHABLE') tally.unreachable++;
        else tally.unknown++;
        if (v === 'MISSING' || v === 'CORRUPT') {
          findings.inc({ kind: v === 'MISSING' ? 'missing' : 'corrupt' });
          app.log.error({ chunk_id: c.chunk_id, node_id: nodeId, verdict: v, event: 'integrity_bad_replica' }, 'confirmed bad replica');
        }
      }
      last = c.chunk_id;
      const verified = c.replicas.filter((r) => verdicts.get(r) === 'HEALTHY');
      const confirmedBad = c.replicas.filter((r) => ['MISSING', 'CORRUPT'].includes(verdicts.get(r)!));
      const unverified = c.replicas.filter((r) => ['UNREACHABLE', 'UNKNOWN'].includes(verdicts.get(r)!));
      if (unverified.length) tally.inconclusive++;
      if (!confirmedBad.length) continue;
      if (!verified.length) {
        // Never act without a verified copy. Lost only when every replica is confirmed bad.
        if (!unverified.length) {
          tally.lost++;
          findings.inc({ kind: 'no_valid_copy' });
          app.log.error({ chunk_id: c.chunk_id, event: 'integrity_lost' }, 'every replica confirmed bad; left degraded, not invented');
        }
        continue;
      }
      try {
        await callJson(`${cfg.metadataUrl}/chunks/${c.chunk_id}/replicas`, {
          method: 'PUT', caller: self, timeoutMs: 3000,
          json: { expected_version: c.version, replicas: c.replicas.filter((r) => !confirmedBad.includes(r)), hash: c.hash },
        });
        if (await enqueue(c.chunk_id, 'INTEGRITY', confirmedBad[0]!, null)) tally.queued++;
      } catch (err) {
        app.log.warn({ chunk_id: c.chunk_id, err: (err as Error).message }, 'integrity fix deferred (set changed; the next scan re-checks)');
      }
    }
    const done = complete && page.next_cursor === null;
    const saved = await pool.query(
      `UPDATE integrity_scans SET cursor_id = GREATEST(cursor_id, $3), checked = checked + $4, healthy = healthy + $5, corrupt = corrupt + $6,
              missing = missing + $7, unreachable = unreachable + $8, unknown = unknown + $9, inconclusive = inconclusive + $10,
              repairs_queued = repairs_queued + $11, lost_chunks = lost_chunks + $12,
              status = CASE WHEN $13 THEN 'DONE' ELSE status END, finished_at = CASE WHEN $13 THEN now() ELSE NULL END,
              claim_token = NULL, lease_until = NULL
        WHERE id = $1 AND claim_token = $2`,
      [scan.id, token, last, tally.checked, tally.healthy, tally.corrupt, tally.missing, tally.unreachable, tally.unknown,
        tally.inconclusive, tally.queued, tally.lost, done],
    );
    if (!saved.rowCount) app.log.warn({ scan_id: scan.id }, 'scan lease lost; page results discarded (another worker continues)');
    return tally.checked;
  }

  let timer: NodeJS.Timeout | undefined;
  let busy = false;
  let lastSweep = 0;
  const replication: ReplicationApp = {
    ...svc,
    scanInboxOnce,
    runTasksOnce,
    sweepOnce,
    integrityOnce,
    startBackground() {
      timer = setInterval(async () => {
        if (busy || !state.migrated) return;
        busy = true;
        try {
          await syncPolicy();
          await scanInboxOnce();
          await runTasksOnce();
          await integrityOnce();
          if (Date.now() - lastSweep > cfg.sweepSeconds * 1000) {
            lastSweep = Date.now();
            await sweepOnce();
          }
        } catch (err) {
          app.log.warn({ err: (err as Error).message }, 'replication loop iteration failed');
        } finally {
          busy = false;
        }
      }, cfg.workerMs);
    },
  };
  app.addHook('onClose', async () => clearInterval(timer));
  return replication;
}
