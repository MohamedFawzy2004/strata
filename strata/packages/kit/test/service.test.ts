import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createService } from '../src/index.ts';

/** One GET over a shared keep-alive agent; resolves with status, headers and whether the server closed the socket. */
function get(agent: http.Agent, port: number, path: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; socketClosed: Promise<void> }>((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, agent }, (res) => {
      const socketClosed = new Promise<void>((r) => res.socket.once('close', () => r()));
      res.resume();
      res.once('end', () => resolve({ status: res.statusCode!, headers: res.headers, socketClosed }));
    });
    req.once('error', reject);
  });
}

test('draining answers with Connection: close so keep-alive clients leave before the server closes', async () => {
  // Found by the k8s gate (e9ac490): one probe request hit ECONNRESET when a deleted metadata pod closed a
  // pooled keep-alive socket at the end of its drain window.
  const svc = await createService({ service: 'kit-test', version: '0', description: 'test', logLevel: 'silent', readiness: async () => [] });
  await svc.app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = svc.app.server.address() as AddressInfo;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const before = await get(agent, port, '/health');
    assert.equal(before.status, 200);
    assert.notEqual(before.headers.connection, 'close', 'a serving pod keeps connections alive');

    svc.beginDrain();
    assert.equal(svc.isDraining(), true);
    const during = await get(agent, port, '/health');
    assert.equal(during.status, 200, 'liveness keeps answering while draining');
    assert.equal(during.headers.connection, 'close');
    await Promise.race([during.socketClosed, new Promise((_, rej) => setTimeout(() => rej(new Error('server kept the socket open')), 2000))]);
    assert.equal((await get(agent, port, '/ready')).status, 503, 'readiness reports draining');
  } finally {
    agent.destroy();
    await svc.app.close();
  }
});
