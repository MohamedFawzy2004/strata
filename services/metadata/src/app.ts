// Metadata service: the entry point for files. Splits uploads into chunks, places and verifies replicas,
// serves ordered downloads with replica fallback, and owns the authoritative replica locations.
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import multipart from '@fastify/multipart';
import pg from 'pg';
import {
  AppError, asAppError, binarySchema, callerTokens, createService, errors, errorSchema, int, ok, PgState, secret, str, successSchema, withTx,
  type FastifyReply, type FastifyRequest, type Service,
} from '@strata/kit';
import {
  deleteChunk, getVerifiedChunk, Membership, ordinal, planChunk, putChunk, sha256, UserVerifier, type NodeInfo, type Peers,
} from './peers.ts';

export const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const EMPTY_SHA = sha256(Buffer.alloc(0));

export interface MetadataConfig {
  port: number;
  databaseUrl: string;
  peers: Peers;
  callerTokens: Map<string, string>;
  operatorToken: string;
  chunkBytes: number;
  maxUploadBytes: number;
  replicationFactor: number;
  staleUploadSeconds: number;
  maxConcurrentTransfers: number;
  maxTransfersPerUser: number;
  maxTransferMs: number;
  idleTimeoutMs: number;
  readySentinel?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv): MetadataConfig {
  return {
    port: int(env, 'PORT', 7102, 1, 65535),
    databaseUrl: str(env, 'DATABASE_URL'),
    peers: {
      authUrl: str(env, 'AUTH_URL', 'http://127.0.0.1:7101'),
      registryUrl: str(env, 'REGISTRY_URL', 'http://127.0.0.1:7104'),
      replicationUrl: str(env, 'REPLICATION_URL', 'http://127.0.0.1:7105'),
      self: { name: 'metadata', token: secret(env, 'STRATA_SELF_TOKEN') },
    },
    callerTokens: callerTokens(env),
    operatorToken: secret(env, 'OPERATOR_TOKEN'),
    chunkBytes: int(env, 'CHUNK_BYTES', 1_048_576, 1024, 1_048_576),
    maxUploadBytes: int(env, 'MAX_UPLOAD_BYTES', 33_554_432, 1024, 1_073_741_824),
    replicationFactor: int(env, 'REPLICATION_FACTOR', 2, 1, 3),
    staleUploadSeconds: int(env, 'STALE_UPLOAD_SECONDS', 600, 30, 86400),
    maxConcurrentTransfers: int(env, 'MAX_CONCURRENT_TRANSFERS', 16, 1, 256),
    maxTransfersPerUser: int(env, 'MAX_TRANSFERS_PER_USER', 4, 1, 64),
    // 32 MiB in 5 minutes is about 110 KB/s; slower clients are cut off rather than holding a slot.
    maxTransferMs: int(env, 'MAX_TRANSFER_MS', 300_000, 1000, 3_600_000),
    idleTimeoutMs: int(env, 'IDLE_TIMEOUT_MS', 30_000, 1000, 600_000),
    readySentinel: env.READY_SENTINEL,
  };
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: { userId: number; role: string };
  }
}

const idParam = { type: 'object', required: ['id'], properties: { id: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } } };
const fileSummary = {
  type: 'object',
  properties: {
    file_id: { type: 'integer' }, filename: { type: 'string' }, size: { type: 'integer' }, status: { type: 'string' },
    sha256: { type: ['string', 'null'] }, chunks: { type: 'integer' }, replication_factor: { type: 'integer' }, created_at: { type: 'string' },
  },
};
const chunkView = {
  type: 'object',
  properties: {
    chunk_id: { type: 'integer' }, chunk_no: { type: 'integer' }, size: { type: 'integer' }, hash: { type: 'string' },
    version: { type: 'integer' }, replicas: { type: 'array', items: { type: 'string' } },
  },
};

/** Safe header value for Content-Disposition (ASCII fallback + RFC 5987 UTF-8 form). */
function disposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
function cleanFilename(raw: string | undefined): string {
  const base = (raw ?? '').split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255);
  return cleaned || 'upload.bin';
}

interface ChunkRow { id: string; chunk_no: number; size: number; hash: string; version: number; replicas: string[] | null }

export interface MetadataApp extends Service {
  membership: Membership;
  cleanupOnce(): Promise<number>;
  reapStaleUploads(): Promise<number>;
  refreshGauges(): Promise<void>;
  startBackground(): void;
}

export async function buildApp(cfg: MetadataConfig, pool: pg.Pool, state: PgState): Promise<MetadataApp> {
  const svc = await createService({
    service: 'metadata',
    version: '1.0.0',
    description: 'Files, chunk catalog and replica locations. Entry point for upload and download.',
    readiness: () => state.check(),
    acceptingTraffic: () => state.migrated,
    readySentinel: cfg.readySentinel,
    idleTimeoutMs: cfg.idleTimeoutMs,
    callerTokens: cfg.callerTokens,
    operatorToken: cfg.operatorToken,
    drainMs: 2000,
  });
  const { app, metrics } = svc;
  const peers = cfg.peers;
  const users = new UserVerifier(peers);
  const membership = new Membership(peers);
  const uploads = metrics.counter('strata_uploads_total', 'Uploads by outcome.', ['result']);
  const downloads = metrics.counter('strata_downloads_total', 'Downloads by outcome.', ['result']);

  // Bounds per-pod transfer memory: an upload or download holds at most about two chunks (2 MiB) at a time,
  // so the limit caps transfer buffers at roughly 2 MiB x MAX_CONCURRENT_TRANSFERS. Beyond it the pod answers
  // 503 BUSY with Retry-After instead of queueing work it may not have memory for. A per-user cap keeps one
  // account from taking every slot. The idle timeout (createService) frees a slot held by a stalled client, and
  // MAX_TRANSFER_MS bounds a client that trickles bytes just often enough never to go idle.
  let transfers = 0;
  const perUser = new Map<number, number>();
  const transfersRejected = metrics.counter('strata_transfers_rejected_total', 'Uploads and downloads refused because the pod was at capacity.', ['kind']);
  function acquireTransfer(reply: FastifyReply, kind: 'upload' | 'download', userId: number): void {
    const mine = perUser.get(userId) ?? 0;
    const scope = mine >= cfg.maxTransfersPerUser ? 'user' : transfers >= cfg.maxConcurrentTransfers ? 'instance' : null;
    if (scope) {
      transfersRejected.inc({ kind });
      reply.header('retry-after', '1');
      const limit = scope === 'user' ? cfg.maxTransfersPerUser : cfg.maxConcurrentTransfers;
      throw errors.unavailable('BUSY', 'Too many transfers in progress; retry shortly.', { scope, limit });
    }
    transfers++;
    perUser.set(userId, mine + 1);
    let held = true;
    const deadline = setTimeout(() => reply.raw.destroy(), cfg.maxTransferMs); // closing releases the slot
    deadline.unref();
    const release = () => {
      if (held) {
        held = false;
        clearTimeout(deadline);
        transfers--;
        const left = (perUser.get(userId) ?? 1) - 1;
        if (left > 0) perUser.set(userId, left);
        else perUser.delete(userId);
      }
    };
    reply.raw.once('close', release); // finished, failed or aborted by the client
    reply.raw.once('finish', release);
  }
  const fallbacks = metrics.counter('strata_read_fallbacks_total', 'Chunk reads that needed another replica.', ['reason']);
  const underReplicated = metrics.gauge('strata_under_replicated_chunks', 'Chunks of available files with fewer verified replicas on UP nodes than the factor.');
  const locationsGauge = metrics.gauge('strata_chunk_locations', 'Verified replica locations per node.', ['node_id']);
  const cleanupPending = metrics.gauge('strata_cleanup_pending', 'Pending physical cleanup jobs.');

  await app.register(multipart, {
    limits: { fileSize: cfg.maxUploadBytes, files: 1, fields: 0, parts: 1, headerPairs: 100 },
  });

  const bearer = (req: FastifyRequest) => /^Bearer ([A-Za-z0-9._~+/=-]{10,4096})$/.exec(req.headers.authorization ?? '')?.[1];
  async function requireUser(req: FastifyRequest) {
    const token = bearer(req);
    if (!token) throw errors.unauthorized('Bearer token required.');
    req.user = await users.verify(token, req.id);
  }
  const internalOnly = svc.requireCaller('replication');
  async function userOrInternal(req: FastifyRequest) {
    if (req.headers['x-strata-caller']) return internalOnly(req);
    return requireUser(req);
  }

  async function nodeMap(requestId: string): Promise<Map<string, NodeInfo>> {
    try {
      return new Map((await membership.all(requestId)).map((n) => [n.id, n]));
    } catch (err) {
      throw asAppError(err, 'REGISTRY_UNAVAILABLE');
    }
  }

  async function enqueueCleanup(client: pg.PoolClient | pg.Pool, chunkId: string | number, nodes: string[], reason: string) {
    for (const node of new Set(nodes)) {
      await client.query(
        // A CLAIMED job keeps its claim: its delete is already in flight and satisfies the new request too.
        `INSERT INTO cleanup_queue (chunk_id, node_id, reason) VALUES ($1, $2, $3)
         ON CONFLICT (chunk_id, node_id, reason) DO UPDATE
           SET status = CASE WHEN cleanup_queue.status = 'CLAIMED' THEN 'CLAIMED' ELSE 'PENDING' END,
               next_run_at = now(), finished_at = NULL`,
        [chunkId, node, reason],
      );
    }
  }

  async function failUpload(fileId: string, reason: string) {
    await withTx(pool, async (c) => {
      // A failed attempt releases its Idempotency-Key: there is no result to replay, so a client retry
      // with the same key starts a fresh attempt instead of being blocked forever.
      const res = await c.query(
        `UPDATE files SET status = 'FAILED', idempotency_key = NULL, updated_at = now() WHERE id = $1 AND status = 'UPLOADING' RETURNING id`,
        [fileId],
      );
      if (!res.rowCount) return;
      const chunks = await c.query<{ id: string; planned_nodes: string[] }>('SELECT id, planned_nodes FROM chunks WHERE file_id = $1', [fileId]);
      for (const ch of chunks.rows) await enqueueCleanup(c, ch.id, ch.planned_nodes, 'UPLOAD_FAILED');
      await c.query('DELETE FROM chunk_locations l USING chunks ch WHERE l.chunk_id = ch.id AND ch.file_id = $1', [fileId]);
    });
    uploads.inc({ result: 'failed' });
    app.log.warn({ file_id: Number(fileId), reason }, 'upload failed; cleanup scheduled');
  }

  /** Place one chunk: durable intent (chunk row), plan, two verified writes, then record verified locations. */
  async function storeChunk(fileId: string, chunkNo: number, bytes: Buffer, requestId: string) {
    const hash = sha256(bytes);
    const chunkId = (await pool.query<{ id: string }>(
      'INSERT INTO chunks (file_id, chunk_no, hash, size) VALUES ($1, $2, $3, $4) RETURNING id',
      [fileId, chunkNo, hash, bytes.length],
    )).rows[0]!.id;
    let targets: string[];
    try {
      targets = await planChunk(peers, Number(chunkId), bytes.length, chunkNo, requestId);
    } catch (err) {
      throw asAppError(err, 'PLACEMENT_UNAVAILABLE');
    }
    if (new Set(targets).size < cfg.replicationFactor) {
      throw new AppError(503, 'INSUFFICIENT_NODES', 'Placement returned fewer distinct nodes than the replication factor.');
    }
    await pool.query('UPDATE chunks SET planned_nodes = $2 WHERE id = $1', [chunkId, targets]);
    const nodes = await nodeMap(requestId);
    const results = await Promise.allSettled(
      targets.map(async (id) => {
        const node = nodes.get(id);
        if (!node) throw new Error(`unknown node ${id}`);
        await putChunk(peers, node, Number(chunkId), bytes, hash, requestId);
        return id;
      }),
    );
    const verified = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    for (const id of verified) {
      await pool.query('INSERT INTO chunk_locations (chunk_id, node_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [chunkId, id]);
    }
    if (verified.length < cfg.replicationFactor) {
      const reasons = results.flatMap((r) => (r.status === 'rejected' ? [(r.reason as Error).message] : []));
      throw new AppError(503, 'REPLICATION_INCOMPLETE', 'Could not store the required number of verified replicas.', {
        chunk_no: chunkNo, verified: verified.length, required: cfg.replicationFactor, reasons,
      });
    }
  }

  app.post(
    '/files',
    {
      preHandler: requireUser,
      schema: {
        tags: ['files'],
        summary: 'Upload one file (multipart/form-data, field "file"). Returns AVAILABLE only after every chunk has RF verified replicas.',
        security: [{ userBearer: [] }],
        consumes: ['multipart/form-data'],
        headers: {
          type: 'object',
          properties: {
            'idempotency-key': { type: 'string', minLength: 8, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' },
            'x-content-sha256': { type: 'string', pattern: '^[0-9a-f]{64}$' },
          },
        },
        response: { 200: successSchema(fileSummary), 201: successSchema(fileSummary), 400: errorSchema, 401: errorSchema, 409: errorSchema, 413: errorSchema, 422: errorSchema, 503: errorSchema },
      },
    },
    async (req, reply) => {
      if (!req.isMultipart()) throw errors.badRequest('Expected multipart/form-data with one "file" part.');
      const owner = req.user!.userId;
      const key = req.headers['idempotency-key'] as string | undefined;
      const declared = req.headers['x-content-sha256'] as string | undefined;
      if (key && !declared) throw errors.badRequest('An Idempotency-Key requires X-Content-SHA256 so a replay can be matched to its content.');
      acquireTransfer(reply, 'upload', owner);

      const part = await req.file();
      if (!part || part.fieldname !== 'file') throw errors.badRequest('Missing multipart field "file".');
      const filename = cleanFilename(part.filename);

      let fileId: string;
      try {
        fileId = (await pool.query<{ id: string }>(
          `INSERT INTO files (owner_id, filename, status, expected_rf, idempotency_key) VALUES ($1, $2, 'UPLOADING', $3, $4) RETURNING id`,
          [owner, filename, cfg.replicationFactor, key ?? null],
        )).rows[0]!.id;
      } catch (err) {
        if ((err as { code?: string }).code !== '23505') throw err;
        part.file.resume();
        const prior = (await pool.query<{ id: string; status: string; file_hash: string | null; size: string; filename: string; n: number; created_at: Date }>(
          `SELECT f.id, f.status, f.file_hash, f.size, f.filename, f.created_at, (SELECT count(*)::int FROM chunks c WHERE c.file_id = f.id) AS n
             FROM files f WHERE owner_id = $1 AND idempotency_key = $2`, [owner, key],
        )).rows[0]!;
        if (prior.file_hash && prior.file_hash !== declared) {
          throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency key was used with different content.');
        }
        if (prior.status === 'AVAILABLE') {
          return reply.status(200).send(ok('metadata', req.id, {
            file_id: Number(prior.id), filename: prior.filename, chunks: prior.n, replication_factor: cfg.replicationFactor,
            status: 'AVAILABLE', size: Number(prior.size), sha256: prior.file_hash, created_at: prior.created_at.toISOString(),
          }));
        }
        throw errors.conflict('IDEMPOTENCY_KEY_IN_USE', `A previous upload with this key is ${prior.status}.`, { file_id: Number(prior.id) });
      }

      const fileHash = createHash('sha256');
      let total = 0;
      let chunkNo = 0;
      let pending: Buffer[] = [];
      let pendingBytes = 0;
      try {
        // Accumulate at most one chunk (plus stream buffers) before placing it; chunks are written in order.
        for await (const piece of part.file as AsyncIterable<Buffer>) {
          fileHash.update(piece);
          total += piece.length;
          pending.push(piece);
          pendingBytes += piece.length;
          while (pendingBytes >= cfg.chunkBytes) {
            const joined = Buffer.concat(pending);
            await storeChunk(fileId, chunkNo++, joined.subarray(0, cfg.chunkBytes), req.id);
            const rest = joined.subarray(cfg.chunkBytes);
            pending = rest.length ? [Buffer.from(rest)] : [];
            pendingBytes = rest.length;
          }
        }
        if (part.file.truncated) throw new AppError(413, 'PAYLOAD_TOO_LARGE', `File exceeds the ${cfg.maxUploadBytes} byte limit.`);
        if (pendingBytes > 0) await storeChunk(fileId, chunkNo++, Buffer.concat(pending), req.id);
        const digest = fileHash.digest('hex');
        if (declared && declared !== digest) throw new AppError(422, 'CONTENT_HASH_MISMATCH', 'Uploaded bytes do not match X-Content-SHA256.');

        // Finalize only if every chunk is contiguous and has RF verified locations, and sizes add up.
        const done = await withTx(pool, async (c) => {
          const check = await c.query<{ n: number; full: number; bytes: string; max_no: number | null }>(
            `SELECT count(*)::int AS n,
                    count(*) FILTER (WHERE (SELECT count(*) FROM chunk_locations l WHERE l.chunk_id = ch.id) >= $2)::int AS full,
                    coalesce(sum(size), 0) AS bytes, max(chunk_no) AS max_no
               FROM chunks ch WHERE file_id = $1`,
            [fileId, cfg.replicationFactor],
          );
          const r = check.rows[0]!;
          const contiguous = r.n === chunkNo && (r.n === 0 || r.max_no === r.n - 1);
          if (!contiguous || r.full !== r.n || Number(r.bytes) !== total) return false;
          await c.query(`UPDATE files SET status = 'AVAILABLE', size = $2, file_hash = $3, updated_at = now() WHERE id = $1 AND status = 'UPLOADING'`, [fileId, total, digest]);
          return true;
        });
        if (!done) throw new AppError(503, 'UPLOAD_INCOMPLETE', 'Upload could not be finalized with full replication.');
        uploads.inc({ result: 'available' });
        req.log.info({ file_id: Number(fileId), chunks: chunkNo, bytes: total }, 'upload available');
        return reply.status(201).send(ok('metadata', req.id, {
          file_id: Number(fileId), filename, chunks: chunkNo, replication_factor: cfg.replicationFactor, status: 'AVAILABLE',
          size: total, sha256: total === 0 ? EMPTY_SHA : digest, created_at: new Date().toISOString(),
        }));
      } catch (err) {
        part.file.resume();
        await failUpload(fileId, (err as Error).message);
        throw asAppError(err, 'UPLOAD_FAILED');
      }
    },
  );

  app.get(
    '/files',
    {
      preHandler: requireUser,
      schema: {
        tags: ['files'],
        summary: "List the caller's available files, newest first, with a keyset cursor.",
        security: [{ userBearer: [] }],
        querystring: {
          type: 'object', additionalProperties: false,
          properties: { limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }, cursor: { type: 'integer', minimum: 1 } },
        },
        response: { 200: successSchema({ type: 'object', properties: { files: { type: 'array', items: fileSummary }, next_cursor: { type: ['integer', 'null'] } } }) },
      },
    },
    async (req) => {
      const { limit, cursor } = req.query as { limit: number; cursor?: number };
      const res = await pool.query<{ id: string; filename: string; size: string; status: string; file_hash: string; expected_rf: number; created_at: Date; n: number }>(
        `SELECT f.id, f.filename, f.size, f.status, f.file_hash, f.expected_rf, f.created_at,
                (SELECT count(*)::int FROM chunks c WHERE c.file_id = f.id) AS n
           FROM files f WHERE owner_id = $1 AND status = 'AVAILABLE' AND ($2::bigint IS NULL OR id < $2)
          ORDER BY id DESC LIMIT $3`,
        [req.user!.userId, cursor ?? null, limit + 1],
      );
      const rows = res.rows.slice(0, limit);
      return ok('metadata', req.id, {
        files: rows.map((r) => ({
          file_id: Number(r.id), filename: r.filename, size: Number(r.size), status: r.status, sha256: r.file_hash, chunks: r.n,
          replication_factor: r.expected_rf, created_at: r.created_at.toISOString(),
        })),
        next_cursor: res.rows.length > limit ? Number(rows[rows.length - 1]!.id) : null,
      });
    },
  );

  async function ownedFile(fileId: number, ownerId: number) {
    const f = (await pool.query<{ id: string; filename: string; size: string; status: string; file_hash: string; expected_rf: number; created_at: Date }>(
      `SELECT id, filename, size, status, file_hash, expected_rf, created_at FROM files WHERE id = $1 AND owner_id = $2 AND status = 'AVAILABLE'`,
      [fileId, ownerId],
    )).rows[0];
    if (!f) throw errors.notFound('File not found.');
    return f;
  }
  async function manifest(fileId: number | string): Promise<ChunkRow[]> {
    return (await pool.query<ChunkRow>(
      `SELECT ch.id, ch.chunk_no, ch.size, ch.hash, ch.version,
              array_remove(array_agg(l.node_id ORDER BY l.node_id), NULL) AS replicas
         FROM chunks ch LEFT JOIN chunk_locations l ON l.chunk_id = ch.id
        WHERE ch.file_id = $1 GROUP BY ch.id ORDER BY ch.chunk_no`,
      [fileId],
    )).rows;
  }

  app.get(
    '/files/:id',
    {
      preHandler: requireUser,
      schema: {
        tags: ['files'],
        summary: 'File manifest: ordered chunks with hashes and the node IDs holding verified replicas.',
        security: [{ userBearer: [] }],
        params: idParam,
        response: { 200: successSchema({ type: 'object', properties: { ...fileSummary.properties, chunk_list: { type: 'array', items: chunkView } } }), 404: errorSchema },
      },
    },
    async (req) => {
      const { id } = req.params as { id: number };
      const f = await ownedFile(id, req.user!.userId);
      const chunks = await manifest(id);
      return ok('metadata', req.id, {
        file_id: Number(f.id), filename: f.filename, size: Number(f.size), status: f.status, sha256: f.file_hash,
        chunks: chunks.length, replication_factor: f.expected_rf, created_at: f.created_at.toISOString(),
        chunk_list: chunks.map((c) => ({ chunk_id: Number(c.id), chunk_no: c.chunk_no, size: c.size, hash: c.hash, version: c.version, replicas: c.replicas ?? [] })),
      });
    },
  );

  /** Read one chunk from the best replica: UP nodes first, verify length+digest, fall back on any failure. */
  async function readChunk(c: ChunkRow, nodes: Map<string, NodeInfo>, fileId: number, requestId: string): Promise<Buffer> {
    const candidates = (c.replicas ?? [])
      .map((id) => nodes.get(id))
      .filter((n): n is NodeInfo => !!n)
      .sort((a, b) => Number(b.status === 'UP') - Number(a.status === 'UP') || ordinal(a.id) - ordinal(b.id));
    for (const [i, node] of candidates.entries()) {
      try {
        return await getVerifiedChunk(peers, node, Number(c.id), c.size, c.hash, requestId);
      } catch (err) {
        const reason = (err as { code?: string }).code ?? 'ERROR';
        fallbacks.inc({ reason });
        app.log.warn({ chunk_id: Number(c.id), node_id: node.id, reason, remaining: candidates.length - i - 1 }, 'replica read failed');
        if (reason === 'BAD_DIGEST' || reason === 'BAD_LENGTH') {
          // Suspect copy: ask Replication for a bounded integrity scan of this file (fire and forget).
          void fetch(`${peers.replicationUrl}/integrity/check`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-strata-caller': 'metadata', 'x-strata-token': peers.self.token, 'x-request-id': requestId },
            body: JSON.stringify({ file_id: fileId }),
            signal: AbortSignal.timeout(2000),
          }).catch(() => undefined);
        }
      }
    }
    throw new AppError(503, 'NO_READABLE_REPLICA', 'No verified replica of a chunk could be read.', { chunk_no: c.chunk_no });
  }

  app.get(
    '/files/:id/download',
    {
      preHandler: requireUser,
      schema: {
        tags: ['files'],
        summary: 'Stream the file bytes in chunk order. Every chunk is verified (length + SHA-256) before it is sent.',
        security: [{ userBearer: [] }],
        params: idParam,
        response: { 200: binarySchema('File bytes in chunk order. X-Content-SHA256 carries the whole-file digest.'), 404: errorSchema, 503: errorSchema },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: number };
      const f = await ownedFile(id, req.user!.userId);
      acquireTransfer(reply, 'download', req.user!.userId);
      const chunks = await manifest(id);
      const nodes = await nodeMap(req.id);
      // The first chunk is read before headers are sent, so a total outage yields a clean 503 envelope.
      const first = chunks.length ? await readChunk(chunks[0]!, nodes, id, req.id).catch((err) => {
        downloads.inc({ result: 'unavailable' });
        throw err;
      }) : undefined;
      const log = req.log;
      async function* body() {
        if (first) yield first;
        for (const c of chunks.slice(1)) {
          try {
            yield await readChunk(c, nodes, id, req.id);
          } catch (err) {
            downloads.inc({ result: 'aborted' });
            log.error({ file_id: id, chunk_no: c.chunk_no }, 'download aborted mid-stream; client receives a truncated body');
            throw err;
          }
        }
        downloads.inc({ result: 'ok' });
      }
      return reply
        .header('content-type', 'application/octet-stream')
        .header('content-length', String(Number(f.size)))
        .header('content-disposition', disposition(f.filename))
        .header('x-content-sha256', f.file_hash ?? EMPTY_SHA)
        .header('cache-control', 'no-store')
        .header('x-content-type-options', 'nosniff')
        .send(Readable.from(body(), { objectMode: false }));
    },
  );

  app.delete(
    '/files/:id',
    {
      preHandler: requireUser,
      schema: {
        tags: ['files'],
        summary: 'Delete a file: immediate tombstone, durable physical cleanup. Safe to repeat.',
        security: [{ userBearer: [] }],
        params: idParam,
        response: {
          200: successSchema({ type: 'object', properties: { file_id: { type: 'integer' }, status: { type: 'string' }, cleanup_pending: { type: 'integer' } } }),
          202: successSchema({ type: 'object', properties: { file_id: { type: 'integer' }, status: { type: 'string' }, cleanup_pending: { type: 'integer' } } }),
          404: errorSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: number };
      const owner = req.user!.userId;
      const result = await withTx(pool, async (c) => {
        const f = (await c.query<{ status: string }>('SELECT status FROM files WHERE id = $1 AND owner_id = $2 FOR UPDATE', [id, owner])).rows[0];
        if (!f) return undefined;
        if (f.status !== 'DELETED') {
          const chunks = await c.query<{ id: string; planned_nodes: string[]; replicas: string[] | null }>(
            `SELECT ch.id, ch.planned_nodes, array_remove(array_agg(l.node_id), NULL) AS replicas
               FROM chunks ch LEFT JOIN chunk_locations l ON l.chunk_id = ch.id WHERE ch.file_id = $1 GROUP BY ch.id`,
            [id],
          );
          for (const ch of chunks.rows) await enqueueCleanup(c, ch.id, [...ch.planned_nodes, ...(ch.replicas ?? [])], 'FILE_DELETED');
          await c.query('DELETE FROM chunk_locations l USING chunks ch WHERE l.chunk_id = ch.id AND ch.file_id = $1', [id]);
          await c.query(`UPDATE files SET status = 'DELETED', updated_at = now() WHERE id = $1`, [id]);
        }
        const pending = await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM cleanup_queue q JOIN chunks ch ON ch.id = q.chunk_id WHERE ch.file_id = $1 AND q.status = 'PENDING'`,
          [id],
        );
        return pending.rows[0]!.n;
      });
      if (result === undefined) throw errors.notFound('File not found.');
      return reply
        .status(result > 0 ? 202 : 200)
        .send(ok('metadata', req.id, { file_id: id, status: 'DELETED', cleanup_pending: result }));
    },
  );

  const replicaView = {
    type: 'object',
    properties: {
      chunk_id: { type: 'integer' }, file_id: { type: 'integer' }, chunk_no: { type: 'integer' }, hash: { type: 'string' }, size: { type: 'integer' },
      version: { type: 'integer' }, file_status: { type: 'string' }, expected_rf: { type: 'integer' },
      replicas: { type: 'array', items: { type: 'object', properties: { node_id: { type: 'string' }, state: { type: 'string' }, verified_at: { type: 'string' } } } },
    },
  };
  async function replicaInfo(chunkId: number) {
    const row = (await pool.query<{ id: string; file_id: string; chunk_no: number; hash: string; size: number; version: number; status: string; owner_id: string; expected_rf: number }>(
      `SELECT ch.id, ch.file_id, ch.chunk_no, ch.hash, ch.size, ch.version, f.status, f.owner_id, f.expected_rf
         FROM chunks ch JOIN files f ON f.id = ch.file_id WHERE ch.id = $1`, [chunkId],
    )).rows[0];
    if (!row) return undefined;
    const reps = await pool.query<{ node_id: string; state: string; verified_at: Date }>(
      'SELECT node_id, state, verified_at FROM chunk_locations WHERE chunk_id = $1 ORDER BY node_id', [chunkId],
    );
    return {
      owner: Number(row.owner_id),
      view: {
        chunk_id: Number(row.id), file_id: Number(row.file_id), chunk_no: row.chunk_no, hash: row.hash, size: row.size, version: row.version,
        file_status: row.status, expected_rf: row.expected_rf,
        replicas: reps.rows.map((r) => ({ node_id: r.node_id, state: r.state, verified_at: r.verified_at.toISOString() })),
      },
    };
  }

  app.get(
    '/chunks/:id/replicas',
    {
      preHandler: userOrInternal,
      schema: {
        tags: ['chunks'],
        summary: 'Replica set of a chunk (owner of the parent file, or the Replication service).',
        security: [{ userBearer: [] }, { internalCaller: [] }],
        params: idParam,
        response: { 200: successSchema(replicaView), 404: errorSchema },
      },
    },
    async (req) => {
      const { id } = req.params as { id: number };
      const info = await replicaInfo(id);
      if (!info) throw errors.notFound('Chunk not found.');
      if (req.user && (info.owner !== req.user.userId || info.view.file_status !== 'AVAILABLE')) throw errors.notFound('Chunk not found.');
      return ok('metadata', req.id, info.view);
    },
  );

  app.put(
    '/chunks/:id/replicas',
    {
      preHandler: internalOnly,
      schema: {
        tags: ['chunks'],
        summary: 'Replace the verified replica set (Replication only). Optimistic concurrency on expected_version.',
        security: [{ internalCaller: [] }],
        params: idParam,
        body: {
          type: 'object', additionalProperties: false, required: ['expected_version', 'replicas'],
          properties: {
            expected_version: { type: 'integer', minimum: 1 },
            replicas: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', pattern: '^storage-[0-9]{1,2}$' } },
            hash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          },
        },
        response: { 200: successSchema(replicaView), 400: errorSchema, 404: errorSchema, 409: errorSchema },
      },
    },
    async (req) => {
      const { id } = req.params as { id: number };
      const body = req.body as { expected_version: number; replicas: string[]; hash?: string };
      if (new Set(body.replicas).size !== body.replicas.length) throw errors.badRequest('Duplicate node IDs in replicas.');
      const wanted = [...body.replicas].sort();
      const outcome = await withTx(pool, async (c) => {
        const row = (await c.query<{ version: number; hash: string; status: string }>(
          `SELECT ch.version, ch.hash, f.status FROM chunks ch JOIN files f ON f.id = ch.file_id WHERE ch.id = $1 FOR UPDATE OF ch, f`, [id],
        )).rows[0];
        if (!row) return { error: errors.notFound('Chunk not found.') };
        const current = (await c.query<{ node_id: string }>('SELECT node_id FROM chunk_locations WHERE chunk_id = $1 ORDER BY node_id', [id])).rows.map((r) => r.node_id);
        const added = wanted.filter((n) => !current.includes(n));
        if (row.status !== 'AVAILABLE') {
          // A concurrent delete won: discard the late copy instead of resurrecting the chunk.
          await enqueueCleanup(c, id, added, 'FILE_DELETED');
          return { error: errors.conflict('FILE_NOT_AVAILABLE', 'Parent file is no longer available.', { file_status: row.status }) };
        }
        if (body.hash && body.hash !== row.hash) return { error: errors.conflict('HASH_MISMATCH', 'Replacement hash differs from the chunk hash.') };
        if (row.version !== body.expected_version) {
          if (JSON.stringify(current) === JSON.stringify(wanted)) return { replay: true };
          return { error: errors.conflict('STALE_VERSION', 'Replica set changed; re-read and re-plan.', { current_version: row.version }) };
        }
        if (added.length) {
          // Fencing: a claimed cleanup may be deleting this very copy right now (its DELETE is on the wire).
          const busy = await c.query<{ node_id: string }>(
            `SELECT node_id FROM cleanup_queue WHERE chunk_id = $1 AND node_id = ANY($2) AND status = 'CLAIMED'`, [id, added],
          );
          if (busy.rowCount) {
            return { error: errors.conflict('CLEANUP_IN_PROGRESS', 'A copy on this node is being deleted; retry after it finishes.', {
              nodes: busy.rows.map((r) => r.node_id), current_version: row.version,
            }) };
          }
        }
        const removed = current.filter((n) => !wanted.includes(n));
        await c.query('DELETE FROM chunk_locations WHERE chunk_id = $1 AND node_id = ANY($2)', [id, removed]);
        for (const n of added) await c.query('INSERT INTO chunk_locations (chunk_id, node_id) VALUES ($1, $2)', [id, n]);
        await c.query('UPDATE chunks SET version = version + 1 WHERE id = $1', [id]);
        await enqueueCleanup(c, id, removed, 'REPLACED');
        return { replay: false, removed, added };
      });
      if ('error' in outcome && outcome.error) throw outcome.error;
      req.log.info({ chunk_id: id, ...outcome }, 'replica set updated');
      return ok('metadata', req.id, (await replicaInfo(id))!.view);
    },
  );

  // Extension X01 (ADR 0003): reverse lookup by node for repair fan-out and integrity sweeps. Internal only.
  app.get(
    '/internal/chunks',
    {
      preHandler: internalOnly,
      schema: {
        tags: ['internal (extension X01)'],
        summary: 'Paged chunks of AVAILABLE files, optionally only those with a replica on node_id or in file_id. Keyset pagination with a high-water mark.',
        security: [{ internalCaller: [] }],
        querystring: {
          type: 'object', additionalProperties: false,
          properties: {
            node_id: { type: 'string', pattern: '^storage-[0-9]{1,2}$' },
            file_id: { type: 'integer', minimum: 1 },
            after_id: { type: 'integer', minimum: 0, default: 0 },
            through_id: { type: 'integer', minimum: 0 },
            limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
          },
        },
        response: {
          200: successSchema({
            type: 'object',
            properties: {
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    chunk_id: { type: 'integer' }, file_id: { type: 'integer' }, chunk_no: { type: 'integer' }, size: { type: 'integer' },
                    hash: { type: 'string' }, version: { type: 'integer' }, expected_rf: { type: 'integer' },
                    replicas: { type: 'array', items: { type: 'string' } },
                  },
                },
              },
              through_id: { type: 'integer' },
              next_cursor: { type: ['integer', 'null'] },
            },
          }),
        },
      },
    },
    async (req) => {
      const q = req.query as { node_id?: string; file_id?: number; after_id: number; through_id?: number; limit: number };
      const through = q.through_id ?? Number((await pool.query<{ m: string | null }>('SELECT max(id) AS m FROM chunks')).rows[0]!.m ?? 0);
      const res = await pool.query<ChunkRow & { file_id: string; expected_rf: number }>(
        `SELECT ch.id, ch.file_id, ch.chunk_no, ch.size, ch.hash, ch.version, f.expected_rf,
                array_remove(array_agg(l.node_id ORDER BY l.node_id), NULL) AS replicas
           FROM chunks ch JOIN files f ON f.id = ch.file_id AND f.status = 'AVAILABLE'
           LEFT JOIN chunk_locations l ON l.chunk_id = ch.id
          WHERE ch.id > $1 AND ch.id <= $2
            AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM chunk_locations x WHERE x.chunk_id = ch.id AND x.node_id = $3))
            AND ($4::bigint IS NULL OR ch.file_id = $4)
          GROUP BY ch.id, f.expected_rf ORDER BY ch.id LIMIT $5`,
        [q.after_id, through, q.node_id ?? null, q.file_id ?? null, q.limit],
      );
      const items = res.rows.map((r) => ({
        chunk_id: Number(r.id), file_id: Number(r.file_id), chunk_no: r.chunk_no, size: r.size, hash: r.hash, version: r.version,
        expected_rf: r.expected_rf, replicas: r.replicas ?? [],
      }));
      return ok('metadata', req.id, {
        items, through_id: through, next_cursor: items.length === q.limit ? items[items.length - 1]!.chunk_id : null,
      });
    },
  );

  /**
   * Physical cleanup of unreferenced copies, fenced against concurrent repair (ADR 0010).
   * 1. Claim (short tx, chunk row locked): re-check the copy is unreferenced, mark CLAIMED with a token and lease.
   * 2. REST DELETE outside any transaction (3 s timeout, well inside the 60 s lease).
   * 3. Finish (short tx, chunk row locked): DONE only if the token still matches, and bump chunks.version so a
   *    repair that read the replica set before the delete must re-read and rewrite.
   * A crashed worker leaves an expired claim; any worker re-claims it and repeats the idempotent delete.
   */
  async function claimCleanup(jobId: string, chunkId: string, nodeId: string): Promise<{ token: string; attempts: number } | 'referenced' | null> {
    return withTx(pool, async (c) => {
      await c.query('SELECT 1 FROM chunks WHERE id = $1 FOR UPDATE', [chunkId]); // serialises with PUT /chunks/{id}/replicas
      const job = (await c.query<{ attempts: number }>(
        `SELECT attempts FROM cleanup_queue WHERE id = $1
            AND ((status = 'PENDING' AND next_run_at <= now()) OR (status = 'CLAIMED' AND claim_until < now()))
          FOR UPDATE SKIP LOCKED`, [jobId],
      )).rows[0];
      if (!job) return null; // another worker took it, or it is no longer due
      const referenced = await c.query('SELECT 1 FROM chunk_locations WHERE chunk_id = $1 AND node_id = $2', [chunkId, nodeId]);
      if (referenced.rowCount) {
        await c.query(`UPDATE cleanup_queue SET status = 'DONE', finished_at = now(), last_error = 'referenced again; not deleted',
                         claim_token = NULL, claim_until = NULL WHERE id = $1`, [jobId]);
        return 'referenced';
      }
      const token = randomUUID();
      await c.query(
        `UPDATE cleanup_queue SET status = 'CLAIMED', claim_token = $2, claim_until = now() + interval '60 seconds', attempts = attempts + 1
          WHERE id = $1`, [jobId, token],
      );
      return { token, attempts: job.attempts + 1 };
    });
  }

  async function cleanupOnce(): Promise<number> {
    const due = await pool.query<{ id: string; chunk_id: string; node_id: string }>(
      `SELECT id, chunk_id, node_id FROM cleanup_queue
        WHERE (status = 'PENDING' AND next_run_at <= now()) OR (status = 'CLAIMED' AND claim_until < now())
        ORDER BY id LIMIT 20`,
    );
    if (!due.rowCount) return 0;
    let nodes: Map<string, NodeInfo>;
    try {
      nodes = new Map((await membership.all()).map((n) => [n.id, n]));
    } catch {
      return 0;
    }
    let done = 0;
    for (const j of due.rows) {
      const claim = await claimCleanup(j.id, j.chunk_id, j.node_id);
      if (claim === null) continue;
      if (claim === 'referenced') {
        done++;
        continue;
      }
      const node = nodes.get(j.node_id);
      if (!node || node.status !== 'UP') {
        // Nothing was sent: release the claim and retry later.
        await pool.query(
          `UPDATE cleanup_queue SET status = 'PENDING', claim_token = NULL, claim_until = NULL, last_error = 'node not UP',
                  next_run_at = now() + make_interval(secs => $3)
            WHERE id = $1 AND status = 'CLAIMED' AND claim_token = $2`,
          [j.id, claim.token, Math.min(300, 2 ** Math.min(claim.attempts, 8))],
        );
        continue;
      }
      let failure: string | null = null;
      try {
        await deleteChunk(peers, node, Number(j.chunk_id));
      } catch (err) {
        failure = (err as Error).message.slice(0, 200);
      }
      // Sent, success or not: the copy may be gone (a timeout or reset says nothing about the outcome), so
      // earlier reads of the replica set are invalidated either way. On failure the claim is KEPT: it keeps
      // fencing re-adds until the lease expires, then any worker re-claims and repeats the idempotent delete.
      const finished = await withTx(pool, async (c) => {
        await c.query('SELECT 1 FROM chunks WHERE id = $1 FOR UPDATE', [j.chunk_id]);
        const res = failure === null
          ? await c.query(
              `UPDATE cleanup_queue SET status = 'DONE', finished_at = now(), last_error = NULL, claim_token = NULL, claim_until = NULL
                WHERE id = $1 AND status = 'CLAIMED' AND claim_token = $2`, [j.id, claim.token])
          : await c.query(`UPDATE cleanup_queue SET last_error = $3 WHERE id = $1 AND status = 'CLAIMED' AND claim_token = $2`, [j.id, claim.token, failure]);
        if (res.rowCount) await c.query('UPDATE chunks SET version = version + 1 WHERE id = $1', [j.chunk_id]);
        return failure === null && res.rowCount === 1;
      });
      if (finished) done++;
    }
    return done;
  }

  /** Abandoned uploads (process died mid-upload) become FAILED and their planned copies are cleaned up. */
  async function reapStaleUploads(): Promise<number> {
    const stale = await pool.query<{ id: string }>(
      `SELECT id FROM files WHERE status = 'UPLOADING' AND updated_at < now() - make_interval(secs => $1) LIMIT 50`,
      [cfg.staleUploadSeconds],
    );
    for (const r of stale.rows) await failUpload(r.id, 'stale upload reaped');
    return stale.rowCount ?? 0;
  }

  async function refreshGauges() {
    const nodes = await membership.all().catch(() => undefined);
    if (nodes) {
      const up = nodes.filter((n) => n.status === 'UP').map((n) => n.id);
      const under = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM chunks ch JOIN files f ON f.id = ch.file_id AND f.status = 'AVAILABLE'
          WHERE (SELECT count(*) FROM chunk_locations l WHERE l.chunk_id = ch.id AND l.node_id = ANY($1)) < f.expected_rf`,
        [up],
      );
      underReplicated.set(under.rows[0]!.n);
    }
    const per = await pool.query<{ node_id: string; n: number }>('SELECT node_id, count(*)::int AS n FROM chunk_locations GROUP BY node_id');
    locationsGauge.reset();
    for (const r of per.rows) locationsGauge.set({ node_id: r.node_id }, r.n);
    cleanupPending.set((await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM cleanup_queue WHERE status = 'PENDING'`)).rows[0]!.n);
  }

  let timer: NodeJS.Timeout | undefined;
  let busy = false;
  let tick = 0;
  const metadata: MetadataApp = {
    ...svc,
    membership,
    cleanupOnce,
    reapStaleUploads,
    refreshGauges,
    startBackground() {
      timer = setInterval(async () => {
        if (busy || !state.migrated) return;
        busy = true;
        try {
          await refreshGauges();
          await cleanupOnce();
          if (tick++ % 30 === 0) await reapStaleUploads();
        } catch (err) {
          app.log.warn({ err: (err as Error).message }, 'metadata background iteration failed');
        } finally {
          busy = false;
        }
      }, 2000);
    },
  };
  app.addHook('onClose', async () => clearInterval(timer));
  return metadata;
}
