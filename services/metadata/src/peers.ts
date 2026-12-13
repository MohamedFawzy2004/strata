// REST clients Metadata uses: Auth (token verification), Registry (membership), Replication (placement)
// and Storage nodes (object IO). Every call carries the correlation ID and has a deadline.
import { createHash } from 'node:crypto';
import { AppError, callJson, request, UpstreamError, type CallerIdentity } from '@strata/kit';

export interface Peers {
  authUrl: string;
  registryUrl: string;
  replicationUrl: string;
  self: CallerIdentity;
}

export interface NodeInfo {
  id: string;
  base_url: string;
  status: 'UP' | 'DOWN';
}

export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
export const ordinal = (id: string) => Number(id.split('-')[1]);

/** Verifies user bearer tokens through Auth, with a short bounded cache keyed by the token digest. */
export class UserVerifier {
  private readonly cache = new Map<string, { userId: number; role: string; until: number }>();
  private readonly peers: Peers;
  constructor(peers: Peers) {
    this.peers = peers;
  }
  async verify(token: string, requestId: string): Promise<{ userId: number; role: string }> {
    const key = sha256(Buffer.from(token));
    const hit = this.cache.get(key);
    if (hit && hit.until > Date.now()) return hit;
    try {
      const { data } = await callJson<{ user_id: number; role: string; exp: number }>(`${this.peers.authUrl}/auth/verify`, {
        bearer: token,
        requestId,
        timeoutMs: 2000,
      });
      const until = Math.min(Date.now() + 30_000, data.exp * 1000);
      if (this.cache.size > 5000) this.cache.clear();
      this.cache.set(key, { userId: data.user_id, role: data.role, until });
      return { userId: data.user_id, role: data.role };
    } catch (err) {
      if (err instanceof UpstreamError && err.status === 401) throw new AppError(401, 'UNAUTHORIZED', 'Token is invalid or expired.');
      throw new AppError(503, 'AUTH_UNAVAILABLE', 'Token verification is temporarily unavailable.');
    }
  }
}

/** Registry membership with a 1 s cache (UP list drives placement and read preference). */
export class Membership {
  private cached?: { at: number; nodes: NodeInfo[] };
  private readonly peers: Peers;
  constructor(peers: Peers) {
    this.peers = peers;
  }
  async all(requestId?: string): Promise<NodeInfo[]> {
    if (this.cached && Date.now() - this.cached.at < 1000) return this.cached.nodes;
    const { data } = await callJson<{ nodes: NodeInfo[] }>(`${this.peers.registryUrl}/nodes?status=ALL`, {
      caller: this.peers.self,
      requestId,
      timeoutMs: 2000,
    });
    this.cached = { at: Date.now(), nodes: data.nodes };
    return data.nodes;
  }
  invalidate() {
    this.cached = undefined;
  }
}

export async function planChunk(peers: Peers, chunkId: number, size: number, chunkNo: number, requestId: string): Promise<string[]> {
  const { data } = await callJson<{ target_nodes: string[] }>(`${peers.replicationUrl}/replication/plan`, {
    method: 'POST',
    caller: peers.self,
    requestId,
    json: { chunk_id: chunkId, size, chunk_no: chunkNo },
    timeoutMs: 3000,
  });
  return data.target_nodes;
}

/** PUT one chunk to one node and verify the receipt. Retries once on transport failure. */
export async function putChunk(peers: Peers, node: NodeInfo, chunkId: number, bytes: Buffer, hash: string, requestId: string): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { data } = await callJson<{ hash: string; size: number }>(`${node.base_url}/objects/${chunkId}`, {
        method: 'PUT',
        caller: peers.self,
        requestId,
        body: bytes,
        headers: { 'x-chunk-sha256': hash },
        timeoutMs: 5000,
      });
      if (data.hash !== hash || data.size !== bytes.length) throw new Error(`receipt mismatch from ${node.id}`);
      return;
    } catch (err) {
      lastErr = err;
      if (err instanceof UpstreamError && err.status >= 400 && err.status < 500) break; // conflict or validation: do not retry
    }
  }
  throw lastErr;
}

/** GET one chunk from one node; returns bytes only if length and SHA-256 match the manifest. */
export async function getVerifiedChunk(
  peers: Peers, node: NodeInfo, chunkId: number, size: number, hash: string, requestId: string,
): Promise<Buffer> {
  const res = await request(`${node.base_url}/objects/${chunkId}`, { caller: peers.self, requestId, timeoutMs: 5000 });
  if (res.status !== 200) {
    await res.body?.cancel();
    throw new UpstreamError(node.id, res.status, 'READ_FAILED', `HTTP ${res.status} from ${node.id}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length !== size) throw new UpstreamError(node.id, 200, 'BAD_LENGTH', `length mismatch from ${node.id}`);
  if (sha256(bytes) !== hash) throw new UpstreamError(node.id, 200, 'BAD_DIGEST', `digest mismatch from ${node.id}`);
  return bytes;
}

export async function deleteChunk(peers: Peers, node: NodeInfo, chunkId: number): Promise<void> {
  await callJson(`${node.base_url}/objects/${chunkId}`, { method: 'DELETE', caller: peers.self, timeoutMs: 3000 });
}
