import { request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { connect } from 'node:net';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  createDingtalkControllerClient,
  type DingtalkControllerClient,
} from '../src/plugin/dingtalk/controller-contract.js';
import {
  createDingtalkControllerClientFromDisk,
  deleteDingtalkControllerDescriptor,
  publishDingtalkControllerDescriptor,
  readDingtalkControllerDescriptor,
  type DingtalkControllerDescriptor,
} from '../src/plugin/dingtalk/controller-descriptor.js';
import {
  startDingtalkControllerServer,
  type DingtalkControllerServer,
  type DingtalkControllerServerOptions,
} from '../src/service/controller.js';
import serviceDefinition from '../src/service/index.js';
import { dingtalkConfigId } from '../src/im/dingtalk/config/discovery.js';
import { readDingtalkDesiredStates } from '../src/im/dingtalk/config/fleet-desired-state.js';
import { nativeGatewayProcessRuntime } from '../src/shared/process-identity.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';
import { fakeGatewaySpawner } from './helpers/dingtalk-controller.js';

const token = 'a'.repeat(43);
const wrongToken = 'n'.repeat(43);
let active: DingtalkControllerServer | undefined;
afterEach(async () => { await active?.close(); active = undefined; });

async function serverFixture(publishRuntime = true) {
  const fixture = await dingtalkRuntimeFixture();
  const spawner = fakeGatewaySpawner(fixture.root);
  spawner.setPublishRuntime(publishRuntime);
  const pluginHome = join(fixture.directory, 'plugin-home');
  mkdirSync(join(pluginHome, 'private'), { recursive: true, mode: 0o700 });
  const tokenFile = join(pluginHome, 'private', 'card-actions.token');
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const env = {
    HOME: fixture.directory,
    BOTMUX_PLUGIN_HOME: pluginHome,
    BOTMUX_PLUGIN_CARD_ACTION_TOKEN: token,
    DINGTALK_TEST_SECRET: 'raw-dingtalk-secret-must-not-escape',
  };
  const options: DingtalkControllerServerOptions = {
    root: fixture.root,
    token,
    pluginId: 'dingtalk',
    port: 0,
    now: () => 1_000,
    reconcileIntervalMs: 60_000,
    process: {
      runnerFile: '/fixture/dist/service/runner.js',
      runtime: spawner.runtime,
      spawn: spawner.spawn,
      env,
      startupTimeoutMs: 100,
      shutdownTimeoutMs: 20,
      killWaitMs: 20,
      pollMs: 1,
      now: () => 1_000,
      sleep: () => new Promise<void>(resolve => setTimeout(resolve, 1)),
    },
  };
  const server = await startDingtalkControllerServer(options);
  active = server;
  const endpoint = `http://127.0.0.1:${server.port}`;
  return { fixture, spawner, server, endpoint, env, tokenFile, options };
}

async function rawJson(response: Response): Promise<{ status: number; text: string; body: Record<string, unknown> }> {
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) };
}

describe('DingTalk controller HTTP, descriptor and CLI control plane', () => {
  it('ships the fixed service descriptor and real dashboard entry contract', () => {
    expect(serviceDefinition.mode).toBe('auto');
    expect(serviceDefinition.port).toBe(19_362);
    expect(serviceDefinition.pm2.script).toBe('./service/runner.js');
    expect(serviceDefinition.pm2.env).toEqual({ PORT: '19362' });
    expect(serviceDefinition.urls({ host: '127.0.0.1', port: 19_362 }).healthUrl)
      .toBe('http://127.0.0.1:19362/health');
  });

  it('requires the dedicated plugin token and plugin id on every route', async () => {
    const h = await serverFixture();
    try {
      for (const path of ['/health', '/connections', '/botmux/dashboard-summary']) {
        const anonymous = await rawJson(await fetch(`${h.endpoint}${path}`));
        expect(anonymous).toMatchObject({ status: 401, body: { error: 'dingtalk_plugin_auth_required' } });
        expect(anonymous.text).not.toContain(token);
        const wrongPlugin = await rawJson(await fetch(`${h.endpoint}${path}`, {
          headers: { authorization: `Bearer ${token}`, 'x-botmux-plugin-id': 'other' },
        }));
        expect(wrongPlugin.status).toBe(401);
      }
      const nativeCredential = createDingtalkControllerClient({ endpoint: h.endpoint, token: wrongToken });
      await expect(nativeCredential.health()).rejects.toMatchObject({
        status: 401, code: 'dingtalk_plugin_auth_required',
      });
    } finally { h.fixture.cleanup(); }
  });

  it('bootstraps the CLI from disk, awaits start/stop, and emits only a sanitized Phase 1 summary', async () => {
    const h = await serverFixture();
    try {
      const descriptor = readDingtalkControllerDescriptor(h.fixture.root)!;
      expect(descriptor).toMatchObject({
        version: 1,
        endpoint: h.endpoint,
        pid: process.pid,
        processStart: nativeGatewayProcessRuntime.readIdentity(process.pid)!,
        tokenFile: h.tokenFile,
      });
      expect(descriptor.generation).toMatch(/^[a-f0-9]{32}$/);
      const rawDescriptor = readFileSync(join(h.fixture.root, 'controller.json'), 'utf8');
      expect(rawDescriptor).not.toContain(token);
      expect(rawDescriptor).not.toContain('raw-dingtalk-secret');
      expect(Object.keys(descriptor).sort()).toEqual(['endpoint', 'generation', 'pid', 'processStart', 'tokenFile', 'version']);

      const client = createDingtalkControllerClientFromDisk({ root: h.fixture.root, env: h.env });
      expect(await client.summary()).toEqual({
        schemaVersion: 1,
        items: [{ id: 'dingtalk', label: 'DingTalk', status: 'offline', detail: 'connections_stopped', count: 1 }],
      });
      const view = await client.config(dingtalkConfigId(h.fixture.file));
      expect(view.credentialSource).toBe('env');
      expect(JSON.stringify(view)).not.toContain('raw-dingtalk-secret');
      expect(view).not.toHaveProperty('secretFile');
      expect(view).not.toHaveProperty('secretEnv');
      expect(view).not.toHaveProperty('raw');

      const id = dingtalkConfigId(h.fixture.file);
      const started = await client.action(id, 'start');
      expect(started.result.ok).toBe(true);
      expect(started.connection.connection).toBe('connected');
      expect(h.spawner.spawned).toHaveLength(1);
      expect(readDingtalkDesiredStates(h.fixture.root)[id]?.desired).toBe('running');
      expect((await client.summary()).items[0]).toMatchObject({ status: 'online', count: 1 });
      const stopped = await client.action(id, 'stop');
      expect(stopped.result.ok).toBe(true);
      expect(stopped.connection.gateway).toBe('stopped');
      expect(readDingtalkDesiredStates(h.fixture.root)[id]?.desired).toBe('stopped');
      expect((await client.summary()).items[0]).toMatchObject({ status: 'offline', count: 1 });
      expect(JSON.stringify(await client.summary())).not.toContain(h.tokenFile);
      expect(JSON.stringify(await client.summary())).not.toContain('raw-dingtalk-secret');
    } finally { h.fixture.cleanup(); }
  });

  it('bounds chunked JSON bodies and never reflects malformed config or raw secret text', async () => {
    const h = await serverFixture();
    try {
      const id = dingtalkConfigId(h.fixture.file);
      const client = createDingtalkControllerClient({ endpoint: h.endpoint, token });
      const revision = (await client.config(id)).revision;
      const secretMarker = 'private-marker-in-request-body';
      const result = await new Promise<{ status: number; text: string }>((resolve, reject) => {
        const req = httpRequest({
          host: '127.0.0.1', port: h.server.port,
          path: `/connections/${id}/config`, method: 'PATCH',
          headers: {
            authorization: `Bearer ${token}`,
            'x-botmux-plugin-id': 'dingtalk',
            'content-type': 'application/json',
          },
        }, res => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(Buffer.from(chunk)));
          res.on('end', () => resolve({ status: res.statusCode!, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.write(`{"revision":"${revision}","displayName":"${secretMarker}`);
        req.end('x'.repeat(64 * 1024));
      });
      expect(result.status).toBe(413);
      expect(result.text).toBe('{"error":"dingtalk_body_too_large"}');
      expect(result.text).not.toContain(secretMarker);

      const malformed = await rawJson(await fetch(`${h.endpoint}/connections/${id}/config`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${token}`, 'x-botmux-plugin-id': 'dingtalk', 'content-type': 'application/json',
        },
        body: `{"revision":"${revision}","displayName":"${secretMarker}"`,
      }));
      expect(malformed).toMatchObject({ status: 400, body: { error: 'dingtalk_invalid_json' } });
      expect(malformed.text).not.toContain(secretMarker);
      writeFileSync(h.fixture.file, '{private-on-disk-marker', { mode: 0o600 });
      const unreadable = await rawJson(await fetch(`${h.endpoint}/connections/${id}/config`, {
        headers: { authorization: `Bearer ${token}`, 'x-botmux-plugin-id': 'dingtalk' },
      }));
      expect(unreadable).toMatchObject({ status: 409, body: { error: 'dingtalk_configuration_unavailable' } });
      expect(unreadable.text).not.toContain('private-on-disk-marker');
    } finally { h.fixture.cleanup(); }
  });

  it('admits only one concurrent lifecycle operation and completes the original caller after confirmation', async () => {
    const h = await serverFixture(false);
    try {
      const client = createDingtalkControllerClientFromDisk({ root: h.fixture.root, env: h.env });
      const id = dingtalkConfigId(h.fixture.file);
      const first = client.action(id, 'start');
      while (!h.spawner.spawned.length) await new Promise(resolve => setTimeout(resolve, 2));
      await expect(client.action(id, 'restart')).rejects.toMatchObject({
        status: 409, code: 'dingtalk_operation_in_progress',
      });
      expect(h.spawner.spawned).toHaveLength(1);
      h.spawner.publish(h.spawner.spawned[0]!.child, h.fixture.file);
      expect((await first).result.ok).toBe(true);
      expect(h.spawner.spawned).toHaveLength(1);
    } finally { h.fixture.cleanup(); }
  });

  it('rejects a second live controller for the same root without replacing its descriptor', async () => {
    const h = await serverFixture();
    try {
      const own = readDingtalkControllerDescriptor(h.fixture.root)!;
      await expect(startDingtalkControllerServer({ ...h.options, port: 0 }))
        .rejects.toThrow('dingtalk_controller_already_running');
      expect(readDingtalkControllerDescriptor(h.fixture.root)).toEqual(own);
      expect(h.spawner.spawned).toHaveLength(0);

      // Even if the descriptor is lost, the root lifetime lock still prevents a
      // second controller from replacing authority or publishing a new one.
      unlinkSync(join(h.fixture.root, 'controller.json'));
      await expect(startDingtalkControllerServer({ ...h.options, port: 0 }))
        .rejects.toThrow('dingtalk_controller_already_running');
      expect(readDingtalkControllerDescriptor(h.fixture.root)).toBeUndefined();
      expect(h.spawner.spawned).toHaveLength(0);
    } finally { h.fixture.cleanup(); }
  });

  it('closes sockets, deletes only its generation and releases the root lock when drain rejects', async () => {
    const h = await serverFixture();
    const own = readDingtalkControllerDescriptor(h.fixture.root)!;
    const drainError = new Error('fixture_drain_rejected');
    let drains = 0;
    h.server.controller.drain = async () => { drains++; throw drainError; };
    const socket = connect({ host: '127.0.0.1', port: h.server.port });
    socket.on('error', () => { /* expected forced close below */ });
    await once(socket, 'connect');
    socket.write('GET /health HTTP/1.1\r\n');
    const socketClosed = new Promise<void>(resolve => socket.once('close', () => resolve()));
    try {
      await expect(h.server.close()).rejects.toBe(drainError);
      active = undefined;
      await socketClosed;
      expect(h.server.server.listening).toBe(false);
      expect(readDingtalkControllerDescriptor(h.fixture.root)).toBeUndefined();
      expect(drains).toBe(1);
      await expect(h.server.close()).rejects.toBe(drainError);

      const replacement = await startDingtalkControllerServer({ ...h.options, port: 0 });
      active = replacement;
      const next = readDingtalkControllerDescriptor(h.fixture.root)!;
      expect(next.generation).not.toBe(own.generation);
      await active.close();
      active = undefined;
    } finally {
      socket.destroy();
      h.fixture.cleanup();
    }
  });

  it('forces live sockets closed and rolls back a post-rename startup publication failure', async () => {
    const h = await serverFixture();
    await h.server.close();
    active = undefined;
    let announce!: () => void;
    let release!: () => void;
    const announced = new Promise<void>(resolve => { announce = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const failure = new Error('fixture_post_rename_publication_failure');
    let starting: Promise<DingtalkControllerServer> | undefined;
    let socket: ReturnType<typeof connect> | undefined;
    try {
      starting = startDingtalkControllerServer({
        ...h.options,
        descriptorStore: {
          publish: async (root, descriptor) => {
            publishDingtalkControllerDescriptor(root, descriptor);
            announce();
            await gate;
            throw failure;
          },
          delete: deleteDingtalkControllerDescriptor,
        },
      });
      await announced;
      const descriptor = readDingtalkControllerDescriptor(h.fixture.root)!;
      socket = connect({ host: '127.0.0.1', port: Number(new URL(descriptor.endpoint).port) });
      socket.on('error', () => { /* expected rollback close */ });
      await once(socket, 'connect');
      socket.write('GET /health HTTP/1.1\r\n');
      const socketClosed = new Promise<void>(resolve => socket!.once('close', () => resolve()));
      release();
      await expect(starting).rejects.toThrow('dingtalk_controller_descriptor_unavailable');
      await socketClosed;
      expect(readDingtalkControllerDescriptor(h.fixture.root)).toBeUndefined();

      const replacement = await startDingtalkControllerServer({ ...h.options, port: 0 });
      active = replacement;
      await active.close();
      active = undefined;
    } finally {
      release();
      socket?.destroy();
      if (starting) await starting.catch(() => undefined);
      h.fixture.cleanup();
    }
  });

  it('deletes only the same descriptor generation and removes its own on close', async () => {
    const h = await serverFixture();
    const own = readDingtalkControllerDescriptor(h.fixture.root)!;
    const differentGeneration = own.generation === '0'.repeat(32) ? '1'.repeat(32) : '0'.repeat(32);
    expect(deleteDingtalkControllerDescriptor(h.fixture.root, { ...own, generation: differentGeneration })).toBe(false);
    expect(readDingtalkControllerDescriptor(h.fixture.root)).toEqual(own);
    const newer: DingtalkControllerDescriptor = { ...own, processStart: 'newer-controller-generation' };
    expect(deleteDingtalkControllerDescriptor(h.fixture.root, { ...own, processStart: 'old-generation' })).toBe(false);
    expect(readDingtalkControllerDescriptor(h.fixture.root)).toEqual(own);
    publishDingtalkControllerDescriptor(h.fixture.root, newer);
    expect(deleteDingtalkControllerDescriptor(h.fixture.root, own)).toBe(false);
    expect(readDingtalkControllerDescriptor(h.fixture.root)).toEqual(newer);
    await active?.close();
    active = undefined;
    expect(readDingtalkControllerDescriptor(h.fixture.root)).toEqual(newer);
    expect(deleteDingtalkControllerDescriptor(h.fixture.root, newer)).toBe(true);
    expect(readDingtalkControllerDescriptor(h.fixture.root)).toBeUndefined();
    h.fixture.cleanup();
  });
});
