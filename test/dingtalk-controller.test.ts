import { afterEach, describe, expect, it } from 'bun:test';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  createDingtalkControllerClient,
  DINGTALK_CONTROLLER_DEFAULT_PORT,
} from '../src/plugin/dingtalk/controller-contract.js';
import {
  createDingtalkControllerClientFromDisk,
  defaultDingtalkControllerTokenFile,
  readDingtalkControllerDescriptor,
} from '../src/plugin/dingtalk/controller-descriptor.js';
import { productionDingtalkLifecycleDeps } from '../src/cli/dingtalk/lifecycle.js';
import { dingtalkConfigId } from '../src/im/dingtalk/config/discovery.js';
import { fleetProcessIdentityRuntime } from '../src/shared/process-identity.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';

const token = 'a'.repeat(64);
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
});

function authority(root: string, home: string, endpoint = `http://127.0.0.1:${DINGTALK_CONTROLLER_DEFAULT_PORT}`) {
  const tokenFile = defaultDingtalkControllerTokenFile({ HOME: home });
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  for (let directory = dirname(tokenFile); directory !== dirname(directory); directory = dirname(directory)) {
    if (directory === join(home, '.botmux', 'plugins')) break;
    chmodSync(directory, 0o700);
  }
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  writeFileSync(join(root, 'controller.json'), JSON.stringify({
    version: 1, endpoint, pid: process.pid,
    processStart: fleetProcessIdentityRuntime.readIdentity(process.pid), tokenFile,
  }), { mode: 0o600 });
  return tokenFile;
}

describe('DingTalk shared controller contract and strict discovery', () => {
  it('calls /connections/:id/action with only the plugin token and id', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createDingtalkControllerClient({
      endpoint: 'http://127.0.0.1:19362', token,
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ connection: {}, result: { ok: true, message: 'ok' } }));
      },
    });
    const id = 'a'.repeat(64);
    await client.action(id, 'start');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`http://127.0.0.1:19362/connections/${id}/start`);
    expect(calls[0]!.init).toMatchObject({ method: 'POST' });
    const headers = new Headers(calls[0]!.init?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${token}`);
    expect(headers.get('x-botmux-plugin-id')).toBe('dingtalk');
  });

  it('reads only the fixed private card-actions.token and exact live descriptor', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const tokenFile = authority(f.root, f.directory);
      const discovered = readDingtalkControllerDescriptor(f.root);
      expect(discovered?.endpoint).toBe(`http://127.0.0.1:${DINGTALK_CONTROLLER_DEFAULT_PORT}`);
      const calls: string[] = [];
      const client = createDingtalkControllerClientFromDisk({
        root: f.root, env: { HOME: f.directory },
        fetch: async url => {
          calls.push(String(url));
          return new Response(JSON.stringify({ connection: {}, result: { ok: true, message: 'ok' } }));
        },
      });
      const id = dingtalkConfigId(f.file);
      await client.action(id, 'restart');
      expect(calls[0]).toBe(`http://127.0.0.1:${DINGTALK_CONTROLLER_DEFAULT_PORT}/connections/${id}/restart`);
      writeFileSync(join(f.root, 'controller.json'), JSON.stringify({
        version: 1, endpoint: `http://127.0.0.1:${DINGTALK_CONTROLLER_DEFAULT_PORT}`,
        pid: process.pid, processStart: fleetProcessIdentityRuntime.readIdentity(process.pid),
        tokenFile: join(f.root, 'missing-controller-token'),
      }), { mode: 0o600 });
      expect(() => createDingtalkControllerClientFromDisk({ root: f.root, env: { HOME: f.directory } }))
        .toThrow('dingtalk_controller_token_unavailable');
      chmodSync(tokenFile, 0o644);
      expect(() => createDingtalkControllerClientFromDisk({ root: f.root, env: { HOME: f.directory } }))
        .toThrow('dingtalk_controller_token_unavailable');
    } finally { f.cleanup(); }
  });

  it('uses the discovered endpoint/token for a real lifecycle action without fallback', async () => {
    const f = await dingtalkRuntimeFixture();
    const calls: Array<{ url?: string; authorization?: string }> = [];
    const server = createServer((request, response) => {
      calls.push({ url: request.url, authorization: request.headers.authorization });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ connection: {}, result: { ok: true, message: 'ok' } }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no lifecycle port');
    try {
      authority(f.root, f.directory, `http://127.0.0.1:${address.port}`);
      const client = productionDingtalkLifecycleDeps(f.root, { HOME: f.directory });
      const id = dingtalkConfigId(f.file);
      const result = await client.action(id, 'stop');
      expect(result.result.ok).toBe(true);
      expect(calls).toEqual([{ url: `/connections/${id}/stop`, authorization: `Bearer ${token}` }]);
    } finally { f.cleanup(); }
  });
});
