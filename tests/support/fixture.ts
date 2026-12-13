// Offline fixture: the same deterministic bytes as the project's oracle (STRATA-PLAN/fixture/fixture.mjs).
// 5 MiB + 17 bytes -> 6 chunks of 1 MiB (last 17 bytes). Expected values are pinned below so a
// change to the formula fails loudly instead of silently changing what the tests prove.
import { createHash } from 'node:crypto';

export const UNIT = 1_048_576;
export const FIXTURE_BYTES = 5 * UNIT + 17;
export const FIXTURE_SHA256 = 'a0fc293c62940505f2fe3d8729d8bcda7d5e2465a54bca071f60fb48d4ed994e';
export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

export function fixtureBytes(): Buffer {
  const sample = Buffer.alloc(FIXTURE_BYTES);
  for (let i = 0; i < sample.length; i++) sample[i] = (31 * i + (i >>> 16) + 17 * Math.floor(i / UNIT) + 7) & 255;
  if (sha256(sample) !== FIXTURE_SHA256) throw new Error('fixture formula drifted from the pinned SHA-256');
  return sample;
}

const node = (i: number) => `storage-${i % 3}`;
/** Expected placement with all three nodes UP: chunk n -> (n mod 3, n+1 mod 3). */
export const expectedChunks = (sample: Buffer) =>
  Array.from({ length: 6 }, (_, n) => {
    const bytes = sample.subarray(n * UNIT, (n + 1) * UNIT);
    const initial = [node(n), node(n + 1)];
    return { chunk_no: n, bytes: bytes.length, sha256: sha256(bytes), initial, needsRepairOn2Loss: initial.includes('storage-2') };
  });
