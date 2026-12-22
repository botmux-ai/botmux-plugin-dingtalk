import React from 'react';
import { configureDingtalkReact } from '../src/dashboard/react-runtime.js';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import type { DingtalkConnectionDto, DingtalkConfigViewDto } from '../src/im/dingtalk/contract/dashboard-dto.js';
import {
  createDingtalkApi,
  DingtalkDashboardRequestError,
  type DingtalkApi,
} from '../src/dashboard/web/dingtalk-api.js';
import { createDingtalkStore } from '../src/dashboard/web/dingtalk-store.js';
import {
  dingtalkConnectionCountFromSnapshot,
  startDingtalkRosterSync,
} from '../src/dashboard/web/dingtalk-roster-sync.js';
import { useDingtalkConnections } from '../src/dashboard/web/dingtalk-connections-section.js';
import { dingtalkProvider } from '../src/dashboard/web/providers/dingtalk.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const connection: DingtalkConnectionDto = {
  id: 'a'.repeat(64), label: 'DingTalk test', clientIdHint: '…abcdef', allowedUserCount: 1, adminCount: 1,
  configuration: 'ready', gateway: 'stopped', connection: 'disconnected', ownership: 'none',
  canStart: true, canStop: false, canRestart: false, restartState: 'none',
};
const config: DingtalkConfigViewDto = {
  id: connection.id, revision: '1'.repeat(64), displayName: 'DingTalk test', cli: 'codex', backend: 'pty', model: '',
  workingDirectory: '/host/work', groupSessionMode: 'per_user', hideLocalAddresses: true, allowedUsers: ['admin'], admins: ['admin'],
  clientIdHint: '…abcdef', corpIdHint: '…corp', robotCodeHint: '…robot', managedCorePort: 9000,
  credentialSource: 'file', availableClis: ['codex'], availableBackends: ['pty', 'tmux'],
  requiresRestartFields: ['cli', 'backend', 'model', 'workingDirectory'],
};
function api(overrides: Partial<DingtalkApi> = {}): DingtalkApi {
  return {
    list: vi.fn(async () => ({ connections: [connection] })),
    config: vi.fn(async () => config),
    patch: vi.fn(async () => ({ ...config, restartFieldsChanged: false, restartState: 'required' as const })),
    action: vi.fn(async (_id, action) => ({
      connection: { ...connection, operation: { action, startedAt: 10, state: 'running' as const } },
      result: { ok: true, message: 'confirmed' },
    })),
    logs: vi.fn(async (id, source, lines) => ({ id, source, lines, sandboxHint: false, streams: {
      out: { status: 'missing' as const, text: '', truncated: false }, err: { status: 'unreadable' as const, text: '', truncated: false },
    } })),
    ...overrides,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
let renderer: TestRenderer.ReactTestRenderer | undefined;
beforeEach(() => { configureDingtalkReact(React); });
afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('DingTalk provider and standalone roster', () => {
  it('isolates identity and exposes no session defaults or shared profile links', () => {
    const row = { providerBotId: connection.id };
    expect(dingtalkProvider.botKey(row)).toBe(`dingtalk:${connection.id}`);
    expect(dingtalkProvider.botKey(row)).not.toBe(dingtalkProvider.botKey({ providerBotId: 'other' }));
    expect(dingtalkProvider.route).toBe('#/plugins/dingtalk');
    expect(dingtalkProvider.session.createSession).toBe(false);
    expect(dingtalkProvider.profile.sharedSections).toBe(false);
    expect(dingtalkProvider.profile.sharedActions).toBe(false);
  });

  it('keeps non-Lark workflows disabled without importing shared deployment pages', () => {
    expect(dingtalkProvider.deployment.groupsNavigation).toBe(false);
    expect(dingtalkProvider.deployment.createSession).toBe(false);
    expect(dingtalkProvider.session.controlledWrites).toBe(true);
  });

  it('publishes an aggregate count atomically with no intermediate partial roster', () => {
    const client = createDingtalkStore(api(), () => true);
    const updates: number[] = [];
    const off = client.subscribe(() => updates.push(client.snapshot().connections.length));
    const sync = startDingtalkRosterSync({ canRead: () => true, onUpdate() {}, client });
    try {
      sync.onSummary({
        schemaVersion: 1,
        items: [{ id: 'dingtalk', label: 'DingTalk', status: 'online', count: 3 }],
      });
      expect(client.snapshot().enabled).toBe(true);
      expect(updates.length).toBeGreaterThan(0);
    } finally { off(); sync.dispose(); }
  });
});

describe('DingTalk discovery, auth epochs and service transport', () => {
  it('sends zero requests without a positive count and verified host admin', async () => {
    vi.useFakeTimers();
    const transport = api();
    let host = false;
    const client = createDingtalkStore(transport, () => host);
    const sync = startDingtalkRosterSync({ canRead: () => host, onUpdate() {}, client });
    function Observe() { useDingtalkConnections(client); return null; }
    await act(async () => { renderer = TestRenderer.create(React.createElement(Observe)); });
    try {
      for (const body of [null, {}, { dingtalkConnectionCount: 0 }, { dingtalkConnectionCount: 4 }]) sync.onSessionSnapshot(body);
      host = true;
      sync.onAuthStateLoaded();
      sync.onSessionSnapshot({ wecomConnectionCount: 2 });
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(transport.list).not.toHaveBeenCalled();
      await act(async () => { sync.onSessionSnapshot({ dingtalkConnectionCount: 1 }); });
      expect(transport.list).toHaveBeenCalledTimes(1);
    } finally { await act(async () => sync.dispose()); }
  });

  it('treats malformed or missing optional snapshot counts as zero', () => {
    for (const value of [undefined, -1, 0, 1.5, '1', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(dingtalkConnectionCountFromSnapshot({ dingtalkConnectionCount: value })).toBe(0);
    }
    expect(dingtalkConnectionCountFromSnapshot({ dingtalkConnectionCount: 2 })).toBe(2);
  });

  it('does not mistake a WeCom-only session refresh for a board announcing zero DingTalk connections', async () => {
    const client = createDingtalkStore(api(), () => true);
    const sync = startDingtalkRosterSync({ canRead: () => true, onUpdate() {}, client });
    sync.onSessionSnapshot({ wecomConnectionCount: 1, dingtalkConnectionCount: 1 });
    await client.refresh();
    sync.onSessionSnapshot({ wecomSessionIds: [], wecomConnectionCount: 1 });
    expect(client.snapshot()).toMatchObject({ enabled: true, connections: [connection] });
    sync.dispose();
  });

  it.each(['logout', 'count-zero'] as const)('rejects late list/config/log/action results after %s, even after re-entry', async mode => {
    const list = deferred<{ connections: DingtalkConnectionDto[] }>();
    const configRead = deferred<DingtalkConfigViewDto>();
    const actionRead = deferred<Awaited<ReturnType<DingtalkApi['action']>>>();
    const logsRead = deferred<Awaited<ReturnType<DingtalkApi['logs']>>>();
    let host = true;
    const transport = api();
    const client = createDingtalkStore(transport, () => host);
    const sync = startDingtalkRosterSync({ canRead: () => host, onUpdate() {}, client });
    sync.onSessionSnapshot({ dingtalkConnectionCount: 1 });
    await client.refresh();
    transport.list = () => list.promise;
    transport.config = () => configRead.promise;
    transport.action = () => actionRead.promise;
    transport.logs = () => logsRead.promise;
    const oldList = client.refresh();
    const oldConfig = client.config(connection.id).catch(error => error.message);
    const oldLogs = client.logs(connection.id, 'gateway', 100).catch(error => error.message);
    const oldAction = client.action(connection.id, 'start');
    if (mode === 'logout') { host = false; sync.onAuthStateLoaded(); }
    else sync.onSessionSnapshot({});
    expect(client.snapshot()).toMatchObject({ enabled: false, connections: [] });
    host = true;
    client.setAccess(true, 1);
    list.resolve({ connections: [connection] });
    configRead.resolve(config);
    actionRead.resolve({ connection, result: { ok: true, message: 'old' } });
    logsRead.resolve({ id: connection.id, source: 'gateway', lines: 100, sandboxHint: false, streams: {
      out: { status: 'ok', text: 'old privileged text', truncated: false }, err: { status: 'missing', text: '', truncated: false },
    } });
    await Promise.all([oldList, oldAction]);
    expect(await oldConfig).toBe('dingtalk_access_changed');
    expect(await oldLogs).toBe('dingtalk_access_changed');
    expect(client.snapshot().connections).toEqual([]);
    sync.dispose();
  });

  it('keeps the known connections on registry failure', async () => {
    const transport = api();
    const client = createDingtalkStore(transport, () => true);
    const sync = startDingtalkRosterSync({ canRead: () => true, onUpdate() {}, client });
    sync.onSessionSnapshot({ dingtalkConnectionCount: 1 });
    await client.refresh();
    transport.list = async () => { throw new DingtalkDashboardRequestError(409, { error: 'dingtalk_registry_unavailable' }); };
    await client.refresh();
    expect(client.snapshot()).toMatchObject({ connections: [connection], error: 'dingtalk_registry_unavailable', enabled: true });
    sync.dispose();
  });

  it('clears authorized caches on a server-side 403', async () => {
    const transport = api();
    const client = createDingtalkStore(transport, () => true);
    client.setAccess(true, 1);
    await client.refresh();
    transport.config = async () => { throw new DingtalkDashboardRequestError(403, { error: 'dingtalk_host_admin_required' }); };
    await expect(client.config(connection.id)).rejects.toMatchObject({ status: 403 });
    expect(client.snapshot()).toMatchObject({ enabled: false, connections: [] });
  });

  it('does not publish a late PATCH into a new authorization epoch', async () => {
    const response = deferred<Awaited<ReturnType<DingtalkApi['patch']>>>();
    const client = createDingtalkStore(api({ patch: () => response.promise }), () => true);
    client.setAccess(true, 1);
    await client.refresh();
    const patch = client.patch(connection.id, { revision: config.revision, model: 'old' }).catch(error => error.message);
    client.setAccess(false, 0);
    client.setAccess(true, 1);
    await client.refresh();
    response.resolve({ ...config, displayName: 'old privileged result', restartFieldsChanged: true, restartState: 'required' });
    expect(await patch).toBe('dingtalk_access_changed');
    expect(client.snapshot().connections).toEqual([connection]);
  });

  it('keeps lifecycle single-flight through an unconfirmed operation, including polling', async () => {
    const transport = api();
    const client = createDingtalkStore(transport, () => true);
    client.setAccess(true, 1);
    await client.refresh();
    await Promise.all([client.action(connection.id, 'start'), client.action(connection.id, 'start')]);
    expect(transport.action).toHaveBeenCalledTimes(1);
    const unconfirmed = { ...connection, operation: { action: 'start' as const, startedAt: 1, state: 'unconfirmed' as const, timedOutAt: 100 } };
    transport.list = async () => ({ connections: [unconfirmed] });
    await client.refresh();
    await client.action(connection.id, 'start');
    expect(transport.action).toHaveBeenCalledTimes(1);
    expect(client.snapshot().connections[0]?.operation?.state).toBe('unconfirmed');
    transport.list = async () => ({ connections: [connection] });
    await client.refresh();
    await client.action(connection.id, 'start');
    expect(transport.action).toHaveBeenCalledTimes(2);
  });

  it('honors backend can* flags and preserves restartState returned by a hot-field patch', async () => {
    const transport = api();
    const client = createDingtalkStore(transport, () => true);
    client.setAccess(true, 1);
    await client.refresh();
    await client.action(connection.id, 'stop');
    expect(transport.action).not.toHaveBeenCalled();
    for (const restartState of ['required', 'unknown', 'none'] as const) {
      transport.patch = async () => ({ ...config, restartFieldsChanged: false, restartState });
      await client.patch(connection.id, { revision: config.revision, displayName: 'new' });
      expect(client.snapshot().connections[0]?.restartState).toBe(restartState);
    }
  });

  it('uses serviceFetch no-store exact routes and leaves CSRF injection to the host proxy', async () => {
    const calls: Array<[string, RequestInit]> = [];
    const serviceFetch = async (path: string, init: RequestInit = {}) => {
      calls.push([path, init]);
      return Response.json({});
    };
    const client = createDingtalkApi(serviceFetch);
    await client.list();
    await client.config(connection.id);
    await client.patch(connection.id, { revision: config.revision, model: '' });
    await client.action(connection.id, 'restart');
    await client.logs(connection.id, 'core', 100);
    expect(calls.map(([url]) => url)).toEqual([
      '/connections', `/connections/${connection.id}/config`,
      `/connections/${connection.id}/config`, `/connections/${connection.id}/restart`,
      `/connections/${connection.id}/logs?source=core&lines=100`,
    ]);
    expect(calls.every(([, init]) => init.cache === 'no-store')).toBe(true);
    expect(calls[2]![1]).toMatchObject({ method: 'PATCH', headers: { 'content-type': 'application/json' } });
    expect(JSON.parse(calls[2]![1].body as string)).toEqual({ revision: config.revision, model: '' });
    expect(calls[3]![1]).toMatchObject({ method: 'POST' });
    expect(JSON.stringify(calls)).not.toContain('x-botmux-csrf');
  });

  it('does not poll in a hidden tab and resumes visible polling', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('document', { hidden: false });
    const transport = api();
    const client = createDingtalkStore(transport, () => true);
    client.setAccess(true, 1);
    function Observe() { useDingtalkConnections(client); return null; }
    await act(async () => { renderer = TestRenderer.create(React.createElement(Observe)); });
    (document as { hidden: boolean }).hidden = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(transport.list).toHaveBeenCalledTimes(1);
    (document as { hidden: boolean }).hidden = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(transport.list).toHaveBeenCalledTimes(2);
  });
});
