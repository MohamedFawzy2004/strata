// Recovery drill on the local profile: lose storage-2 and verify detection, event-driven repair,
// availability and cleanup after it returns. It only stops and restarts the storage-2 process that
// scripts/dev-up.mjs started (PID from logs/dev-pids.json).
// Run: node scripts/dev-up.mjs   then   node --test --test-concurrency=1 "tests/recovery/**/*.test.ts"
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURE_SHA256, fixtureBytes, placementOf } from '../support/fixture.ts';
import { asMetadata, download, json, newUser, operator, requireProfile, upload, URLS, waitUntil } from '../support/live.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const pidFile = join(root, 'logs', 'dev-pids.json');
const sample = fixtureBytes();
const timeline: Record<string, number | string> = {};
let user: Awaited<ReturnType<typeof newUser>>;
let fileId: number;
let chunkIds: number[] = [];
let onTwo: number[] = []; // chunks placed with a copy on storage-2
let killedAt = 0;

const nodeStatus = async (id: string) =>
  (await json(`${URLS.registry}/nodes?status=ALL`, { headers: operator() })).body.data.nodes.find((n: { id: string }) => n.id === id);
const manifest = async () => (await json(`${URLS.metadata}/files/${fileId}`, { headers: user.auth })).body.data.chunk_list as Array<{ chunk_id: number; chunk_no: number; replicas: string[] }>;

before(async () => {
  await requireProfile();
  user = await newUser('drill');
  const up = await upload(sample, 'strata-fixture.bin', user.auth);
  assert.equal(up.status, 201, JSON.stringify(up.body));
  fileId = up.body.data.file_id;
  const list = await manifest();
  chunkIds = list.map((c) => c.chunk_id);
  for (const c of list) assert.deepEqual([...c.replicas].sort(), placementOf(c.chunk_id));
  onTwo = chunkIds.filter((id) => placementOf(id).includes('storage-2'));
});

after(() => console.log(`RECOVERY_TIMELINE ${JSON.stringify(timeline)}`));

describe('storage-2 loss and recovery', () => {
  test('Registry marks storage-2 DOWN after the 15 s threshold (not before)', async () => {
    const before = await nodeStatus('storage-2');
    timeline.epoch_before = before.epoch;
    const pid = JSON.parse(readFileSync(pidFile, 'utf8')).find((p: { name: string }) => p.name === 'storage-2').pid;
    process.kill(pid); // hard stop: no deregistration, heartbeats just stop
    killedAt = Date.now();
    timeline.killed_at = new Date(killedAt).toISOString();
    const early = await new Promise<string>((r) => setTimeout(async () => r((await nodeStatus('storage-2')).status), 8000));
    assert.equal(early, 'UP', 'still UP 8 s after the last heartbeat');
    // GET /nodes reports a stale node as DOWN at once (membership view); the recorded transition (sweep:
    // failure_epoch + 1, status_changed_at) can follow up to one sweep later. Wait for the recorded one.
    const down = await waitUntil('storage-2 DOWN transition recorded', async () => {
      const n = await nodeStatus('storage-2');
      return n.status === 'DOWN' && n.failure_epoch > before.failure_epoch ? n : undefined;
    }, 30_000, 250);
    const observed = Date.now();
    // The threshold runs from the LAST HEARTBEAT (up to one 5 s interval before the kill). It is checked on the
    // Registry's database clock alone: status_changed_at - last_seen. Mixing in this process's clock is wrong
    // whenever the database host's clock is skewed (measured 1.39 s for the Docker VM after a restart).
    const dbGap = (Date.parse(down.status_changed_at) - Date.parse(down.last_seen)) / 1000;
    const sinceKill = (observed - killedAt) / 1000;
    timeline.detected_after_kill_s = sinceKill;
    timeline.detected_after_last_heartbeat_s = dbGap;
    assert.ok(dbGap >= 15 && dbGap <= 17, `DOWN recorded ${dbGap}s after the last heartbeat (threshold 15 s + 1 s sweep)`);
    assert.ok(sinceKill >= 10 && sinceKill <= 17.5, `DOWN ${sinceKill}s after the kill (15 s minus up to one 5 s interval, plus sweep)`);
  });

  test('one NODE_DOWN repair per chunk that had a copy on storage-2 (4 of 6); every chunk ends on (storage-0, storage-1)', async () => {
    await waitUntil('all chunks repaired', async () => {
      const list = await manifest();
      return list.every((c) => [...c.replicas].sort().join() === 'storage-0,storage-1');
    }, 60_000);
    timeline.repaired_after_kill_s = (Date.now() - killedAt) / 1000;
    const res = await json(`${URLS.replication}/replication/tasks?limit=200`, { headers: operator() });
    const mine = res.body.data.tasks.filter((t: { chunk_id: number }) => chunkIds.includes(t.chunk_id));
    timeline.tasks_for_file = mine.length;
    assert.equal(mine.length, onTwo.length, JSON.stringify(mine));
    assert.ok(mine.every((t: { status: string; cause: string; failed_node: string }) =>
      t.status === 'SUCCEEDED' && t.cause === 'NODE_DOWN' && t.failed_node === 'storage-2'));
    const repaired = mine.map((t: { chunk_id: number }) => t.chunk_id).sort((a: number, b: number) => a - b);
    assert.deepEqual(repaired, [...onTwo].sort((a, b) => a - b), 'exactly the chunks that had a copy on storage-2');
  });

  test('the file downloads byte-exact while storage-2 is still down', async () => {
    assert.equal((await nodeStatus('storage-2')).status, 'DOWN');
    const up = await json(`${URLS.registry}/nodes?status=UP`, { headers: operator() });
    assert.deepEqual(up.body.data.nodes.map((n: { id: string }) => n.id).sort(), ['storage-0', 'storage-1'], 'expired member excluded from UP');
    const dl = await download(fileId, user.auth);
    assert.equal(dl.status, 200);
    assert.ok(dl.bytes.equals(sample));
    assert.equal(dl.headers.get('x-content-sha256'), FIXTURE_SHA256);
  });

  test('storage-2 returns with a new epoch and its stale copies are cleaned up', async () => {
    const child = spawn(process.execPath, ['scripts/dev-up.mjs', '--only', 'storage-2'], { cwd: root, detached: true, stdio: 'ignore' });
    child.unref();
    const back = await waitUntil('storage-2 UP again', async () => {
      const n = await nodeStatus('storage-2');
      return n.status === 'UP' ? n : undefined;
    }, 30_000);
    timeline.epoch_after = back.epoch;
    assert.ok(back.epoch > Number(timeline.epoch_before), 'rejoined with a higher epoch');
    const stale = onTwo;
    await waitUntil('stale copies on storage-2 removed', async () => {
      const codes = await Promise.all(stale.map((id) => fetch(`${URLS.storage[2]}/objects/${id}`, { headers: asMetadata() }).then((r) => r.status)));
      return codes.every((c) => c === 404);
    }, 60_000);
    timeline.cleanup_done_after_kill_s = (Date.now() - killedAt) / 1000;
    const list = await manifest();
    assert.ok(list.every((c) => !c.replicas.includes('storage-2')), 'storage-2 is not re-added to this file');
  });
});
