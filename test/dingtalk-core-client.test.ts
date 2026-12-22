import { afterEach, describe, expect, it } from 'bun:test';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { Socket } from 'node:net';
import {
  EXPECTED_CORE_BOOT_HEADER,
  NATIVE_GATEWAY_CAPABILITIES,
  NATIVE_GATEWAY_CORE_PROOF_HEADER,
  NATIVE_GATEWAY_PROTOCOL_VERSION,
  NATIVE_GATEWAY_TRIGGER_PATH,
  nativeGatewaySourceIdentityPath,
  nativeGatewayTriggerResultPath,
  signNativeGatewayCoreProof,
} from '@botmux-ai/native-gateway-sdk';
import { DingtalkCoreRejectedError, DingtalkHttpCore } from '../src/im/dingtalk/gateway/core-client.js';
import { proveDingtalkCore } from '../src/im/dingtalk/gateway/core-proof.js';
import type { DingtalkManagedCoreSettings } from '../src/im/dingtalk/contract/runtime-config.js';

const credential = 'x'.repeat(43);
const botId = 'local_dingtalk_test';
const servers: Server[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fakeCore() {
  const requests: Array<{ path: string; method?: string; boot?: string }> = [];
  let businessStatus = 200;
  let businessBody: string | undefined;
  let validProof = true;
  let identityPid = process.pid;
  let listeningPort = 0;
  const sockets = new Set<Socket>();
  const server = createServer((request, response) => {
    void (async () => {
      for await (const _chunk of request) { /* drain bounded fixture bodies */ }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const port = listeningPort;
      requests.push({
        path: url.pathname + url.search,
        method: request.method,
        ...(request.headers[EXPECTED_CORE_BOOT_HEADER] ? { boot: String(request.headers[EXPECTED_CORE_BOOT_HEADER]) } : {}),
      });
      const source = url.pathname === nativeGatewaySourceIdentityPath();
      const body = source ? JSON.stringify({
        ok: true, coreOnly: true, pid: identityPid, coreBotId: botId,
        bootInstanceId: 'proved-boot', processStart: 'fixture-birth',
        protocolVersion: NATIVE_GATEWAY_PROTOCOL_VERSION,
        capabilities: NATIVE_GATEWAY_CAPABILITIES,
      }) : businessBody ?? (url.pathname.endsWith('/interrupt')
        ? JSON.stringify({ ok: true })
        : JSON.stringify({ ok: true, state: 'completed', output: { content: 'answer' } }));
      const proof = signNativeGatewayCoreProof(credential, {
        ts: String(request.headers['x-botmux-cli-ts']),
        nonce: String(request.headers['x-botmux-cli-nonce']),
        method: request.method ?? 'GET', path: url.pathname, port, body,
      });
      response.writeHead(source ? 200 : businessStatus, {
        'content-type': 'application/json',
        [NATIVE_GATEWAY_CORE_PROOF_HEADER]: validProof ? proof : 'invalid',
      });
      response.end(body);
    })().catch(() => { response.writeHead(500); response.end(); });
  });
  server.listen(0, '127.0.0.1');
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await once(server, 'listening');
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('loopback fixture has no port');
  listeningPort = address.port;
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url, requests,
    setStatus(status: number, body?: string) { businessStatus = status; businessBody = body; },
    setProof(valid: boolean) { validProof = valid; },
    setIdentityPid(pid: number) { identityPid = pid; },
    async closeSockets() {
      await Promise.all([...sockets].map(socket => socket.destroyed ? Promise.resolve() : new Promise<void>(done => {
        socket.once('close', done);
        socket.destroy();
      })));
    },
  };
}

function fixture(core: { url: string }) {
  const stateDir = mkdtempSync(join(tmpdir(), 'dingtalk-core-client-'));
  roots.push(stateDir);
  const settings: DingtalkManagedCoreSettings = {
    botId, cli: 'codex', backend: 'pty', workingDirectory: stateDir, stateDir, port: Number(new URL(core.url).port),
  };
  const handle = { pid: process.pid, credential, url: core.url, stop: async () => {} };
  return { settings, handle };
}

describe('DingTalk authenticated dedicated-core boundary', () => {
  it('proves PID/bot/boot and reuses the authenticated socket with exact turn encoding', async () => {
    const core = await fakeCore(), f = fixture(core);
    const proof = await proveDingtalkCore(f.settings, f.handle);
    const client = new DingtalkHttpCore({ client: proof.client });
    await expect(client.result('session with spaces', 'exact/turn')).resolves.toMatchObject({ ok: true, state: 'completed' });
    await client.interrupt('session with spaces', 'exact/turn');
    expect(proof.bootId).toBe('proved-boot');
    expect(proof.binding).toContain(botId);
    expect(core.requests[0]?.path).toBe(nativeGatewaySourceIdentityPath());
    expect(core.requests[1]?.path).toContain('triggerId=exact%2Fturn');
    expect(core.requests[2]?.path).toContain('/turns/exact%2Fturn/interrupt');
    expect(core.requests.slice(1).every(request => request.boot === 'proved-boot')).toBe(true);
  });

  it('maps definitive 4xx refusals to DingtalkCoreRejectedError with the status', async () => {
    for (const status of [400, 404, 409]) {
      const core = await fakeCore(), f = fixture(core);
      const proof = await proveDingtalkCore(f.settings, f.handle);
      core.setStatus(status);
      const client = new DingtalkHttpCore({ client: proof.client });
      try {
        await client.result('session', 'turn');
        throw new Error('expected core refusal');
      } catch (error) {
        expect(error).toBeInstanceOf(DingtalkCoreRejectedError);
        expect((error as DingtalkCoreRejectedError).status).toBe(status);
      }
    }
  });

  it('re-proves after a 409 without replaying interrupt so the exact turn can be checked', async () => {
    const core = await fakeCore(), f = fixture(core);
    const proof = await proveDingtalkCore(f.settings, f.handle);
    const client = new DingtalkHttpCore({ client: proof.client });
    core.setStatus(409);
    await expect(client.interrupt('session', 'turn')).rejects.toMatchObject({ status: 409 });
    core.setStatus(200);
    await expect(client.result('session', 'turn')).resolves.toMatchObject({ ok: true, state: 'completed' });
    expect(core.requests.filter(request => request.path?.includes('/interrupt')).length).toBe(1);
    expect(core.requests.filter(request => request.path === nativeGatewaySourceIdentityPath()).length).toBe(2);
  });

  it.each([500, 502, 503, 408, 429])('maps %s to retryable unavailable without replay', async status => {
    const core = await fakeCore(), f = fixture(core);
    const proof = await proveDingtalkCore(f.settings, f.handle);
    core.setStatus(status);
    const client = new DingtalkHttpCore({ client: proof.client });
    await expect(client.result('session', 'turn')).rejects.toThrow('dingtalk_core_unavailable');
    expect(core.requests).toHaveLength(2);
  });

  it('treats malformed success and invalid response proof as unconfirmed', async () => {
    const core = await fakeCore(), f = fixture(core);
    const proof = await proveDingtalkCore(f.settings, f.handle);
    core.setStatus(200, 'not-json');
    const client = new DingtalkHttpCore({ client: proof.client });
    await expect(client.result('session', 'turn')).rejects.toThrow('dingtalk_core_unavailable');
    core.setProof(false);
    await expect(client.result('session', 'turn')).rejects.toThrow('dingtalk_core_unavailable');
  });

  it.each(['trigger', 'result'] as const)('re-proves a closed socket before any %s body is sent, without same-call replay', async kind => {
    const core = await fakeCore(), f = fixture(core);
    const proof = await proveDingtalkCore(f.settings, f.handle);
    const client = new DingtalkHttpCore({ client: proof.client });
    await core.closeSockets();
    const request = {
      source: { type: 'webhook', connectorId: 'dingtalk:client-test', requestId: 'request-1' },
      target: { kind: 'turn' },
      envelope: { format: 'text', sourceName: 'fixture', trusted: false, rawText: 'hello' },
      payloadTrusted: true,
      instruction: 'fixture',
      presentation: { thinking: 'hidden', topicMessage: null },
      options: { idempotencyKey: 'dingtalk:request-1' },
    } as const;
    const operation = () => kind === 'trigger'
      ? client.trigger(request) : client.result('session', 'turn');
    await expect(operation()).rejects.toThrow('dingtalk_core_unavailable');
    const path = kind === 'trigger' ? NATIVE_GATEWAY_TRIGGER_PATH : nativeGatewayTriggerResultPath('session', 'turn');
    expect(core.requests.filter(item => item.path?.startsWith(path))).toHaveLength(0);
    expect(core.requests.filter(item => item.path === nativeGatewaySourceIdentityPath())).toHaveLength(2);
    await expect(operation()).resolves.toMatchObject({ ok: true });
    expect(core.requests.filter(item => item.path?.startsWith(path))).toHaveLength(1);
  });

  it('refuses foreign endpoints, missing proof and identity mismatch', async () => {
    for (const url of ['http://localhost:19222', 'http://192.0.2.1:19222', 'https://127.0.0.1:19222', 'http://127.0.0.1:19222/path']) {
      expect(() => new DingtalkHttpCore({
        url, credential, expectedPid: process.pid, expectedBotId: botId,
      })).toThrow();
    }
    const core = await fakeCore(), f = fixture(core);
    const unproved = new DingtalkHttpCore({
      url: core.url, credential, expectedPid: process.pid, expectedBotId: botId,
    });
    await expect(unproved.result('session', 'turn')).rejects.toThrow('dingtalk_core_unavailable');
    expect(core.requests).toHaveLength(0);
    core.setIdentityPid(process.pid + 1);
    await expect(proveDingtalkCore(f.settings, f.handle)).rejects.toThrow();
  });
});
