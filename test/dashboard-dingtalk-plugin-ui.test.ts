import React from 'react';
import { configureDingtalkReact } from '../src/dashboard/react-runtime.js';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import DingtalkPluginDashboard from '../src/dashboard/index.js';
import {
  dingtalkStore,
  unbindDingtalkStore,
} from '../src/dashboard/web/dingtalk-store.js';
import type {
  DingtalkConfigViewDto,
  DingtalkConnectionDto,
} from '../src/im/dingtalk/contract/dashboard-dto.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const id1 = '1'.repeat(64), id2 = '2'.repeat(64);
const baseRow: DingtalkConnectionDto = {
  id: id1, label: 'DingTalk One', clientIdHint: '…123456', allowedUserCount: 1, adminCount: 1,
  configuration: 'ready', gateway: 'stopped', connection: 'disconnected', ownership: 'none',
  canStart: true, canStop: false, canRestart: false, restartState: 'none', desired: 'stopped',
};
const secondRow: DingtalkConnectionDto = { ...baseRow, id: id2, label: 'DingTalk Two' };
const baseConfig: DingtalkConfigViewDto = {
  id: id1, revision: 'a'.repeat(64), displayName: baseRow.label,
  cli: 'codex', backend: 'pty', model: '', workingDirectory: '/host/work',
  groupSessionMode: 'per_user', hideLocalAddresses: true, allowedUsers: ['alice'], admins: ['alice'],
  clientIdHint: baseRow.clientIdHint, corpIdHint: '…corp', robotCodeHint: '…robot', managedCorePort: 19130,
  credentialSource: 'env', secretEnvName: 'DINGTALK_TEST_SECRET',
  availableClis: ['codex', 'claude-code'], availableBackends: ['pty', 'tmux'],
  requiresRestartFields: ['cli', 'backend', 'model', 'workingDirectory'],
};

let renderer: TestRenderer.ReactTestRenderer | undefined;
let windowEvents: EventTarget;
let documentEvents: EventTarget;
beforeEach(() => {
  configureDingtalkReact(React);
  windowEvents = new EventTarget();
  documentEvents = new EventTarget();
  vi.stubGlobal('window', {
    location: { hash: '#/plugins/dingtalk' },
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    confirm: vi.fn(() => false),
  });
  vi.stubGlobal('document', Object.assign(documentEvents, {
    hidden: false,
    documentElement: { lang: 'en' },
  }));
});
afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  unbindDingtalkStore();
  vi.unstubAllGlobals();
});
async function mount(fetcher: ReturnType<typeof vi.fn>, rows = [baseRow]) {
  if (!fetcher.getMockImplementation()) fetcher.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/connections') return Response.json({ connections: rows });
    if (path.endsWith('/config') && (!init || !init.method)) return Response.json({
      ...baseConfig,
      id: path.includes(id2) ? id2 : id1,
      displayName: path.includes(id2) ? secondRow.label : baseRow.label,
    });
    throw new Error(`unexpected request ${path}`);
  });
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(DingtalkPluginDashboard, {
      pluginId: 'dingtalk', api: { react: React, serviceFetch: fetcher }, locale: 'en',
    }));
  });
  return renderer!;
}

describe('DingTalk standalone plugin Dashboard', () => {
  it('uses only api.serviceFetch for connection, config, lifecycle and log routes', async () => {
    const fetcher = vi.fn();
    const page = await mount(fetcher);
    expect(page.root.findByProps({ 'data-plugin-route': '#/plugins/dingtalk' })).toBeDefined();
    expect(page.root.findByProps({ 'data-connection-id': id1 })).toBeDefined();
    expect(fetcher.mock.calls.map(call => call[0])).toEqual(['/connections', `/connections/${id1}/config`]);
    expect(JSON.stringify(page.toJSON())).not.toContain('/api/dingtalk');
    // The existing DTO intentionally exposes the environment variable NAME;
    // neither a credential value nor a secret-file path is rendered.
    expect(JSON.stringify(page.toJSON())).not.toContain('raw-dingtalk-secret-value');
    expect(JSON.stringify(page.toJSON())).not.toContain('secretFile');

    fetcher.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === `/connections/${id1}/start` && init?.method === 'POST') return Response.json({
        connection: {
          ...baseRow, gateway: 'running', connection: 'connected', ownership: 'fleet',
          canStart: false, canStop: true, canRestart: true,
        },
        result: { ok: true, message: 'started' },
      });
      if (path === `/connections/${id1}/logs?source=core&lines=25`) return Response.json({
        id: id1, source: 'core', lines: 25, sandboxHint: false,
        streams: {
          out: { status: 'ok', text: '<img onerror=alert(1)> log', truncated: false },
          err: { status: 'missing', text: '', truncated: false },
        },
      });
      throw new Error(`unexpected request ${path}`);
    });
    await act(async () => { page.root.findByProps({ 'data-dingtalk-action': 'start' }).props.onClick(); });
    expect(fetcher).toHaveBeenCalledWith(`/connections/${id1}/start`, { method: 'POST', cache: 'no-store' });
    expect(page.root.findByProps({ 'data-dingtalk-status': 'connected' })).toBeDefined();
    await act(async () => {
      page.root.findByProps({ name: 'logSource' }).props.onChange({ currentTarget: { value: 'core' } });
      page.root.findByProps({ name: 'logLines' }).props.onChange({ currentTarget: { value: '25' } });
    });
    await act(async () => { page.root.findByProps({ 'data-dingtalk-read-logs': true }).props.onClick(); });
    const pre = page.root.findAllByType('pre');
    expect(pre[0]!.children).toEqual(['<img onerror=alert(1)> log']);
    expect(pre[0]!.props.dangerouslySetInnerHTML).toBeUndefined();
  });

  it('protects dirty edits from reload and connection switching, then permits an explicit discard', async () => {
    const fetcher = vi.fn();
    const page = await mount(fetcher, [baseRow, secondRow]);
    const initialConfigCalls = fetcher.mock.calls.filter(call => String(call[0]).endsWith('/config')).length;
    await act(async () => {
      page.root.findByProps({ name: 'model' }).props.onChange({ currentTarget: { value: 'private-model-name' } });
    });
    const beforeUnload = new Event('beforeunload', { cancelable: true });
    await act(async () => { windowEvents.dispatchEvent(beforeUnload); });
    expect(beforeUnload.defaultPrevented).toBe(true);
    const selectButtons = page.root.findAll(node => node.type === 'button' && node.props['data-connection-select']);
    await act(async () => { selectButtons[1]!.props.onClick(); });
    expect(page.root.findByProps({ 'data-connection-id': id1 })).toBeDefined();
    const reload = page.root.findAllByType('button').find(node => node.children.join('') === 'Reload configuration (discard unsaved changes)')!;
    await act(async () => { reload.props.onClick(); });
    expect(fetcher.mock.calls.filter(call => String(call[0]).endsWith('/config'))).toHaveLength(initialConfigCalls);
    (window.confirm as ReturnType<typeof vi.fn>).mockReturnValue(true);
    await act(async () => { reload.props.onClick(); });
    expect(fetcher.mock.calls.filter(call => String(call[0]).endsWith('/config')).length).toBe(initialConfigCalls + 1);
  });

  it('clears auth state and rejects a late config response after unmount', async () => {
    let resolveConfig!: (value: DingtalkConfigViewDto) => void;
    const fetcher = vi.fn(async (path: string) => {
      if (path === '/connections') return Response.json({ connections: [baseRow] });
      if (path.endsWith('/config')) return new Promise<Response>(resolve => {
        resolveConfig = value => resolve(Response.json(value));
      });
      throw new Error('unexpected');
    });
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(DingtalkPluginDashboard, {
        pluginId: 'dingtalk', api: { react: React, serviceFetch: fetcher }, locale: 'en',
      }));
    });
    expect(dingtalkStore.snapshot().enabled).toBe(true);
    await act(async () => { renderer!.unmount(); });
    renderer = undefined;
    expect(dingtalkStore.snapshot()).toMatchObject({ enabled: false, connections: [] });
    expect(dingtalkStore.snapshot().pending.size).toBe(0);
    await act(async () => { resolveConfig(baseConfig); });
    expect(dingtalkStore.snapshot().enabled).toBe(false);
  });

  it('maps a 403 to access cleanup and provides non-Chinese fallback errors', async () => {
    const fetcher = vi.fn(async () => Response.json({ error: 'private-sensitive-text' }, { status: 403 }));
    const page = await mount(fetcher);
    expect(dingtalkStore.snapshot().enabled).toBe(false);
    expect(page.root.findAllByProps({ 'data-connection-id': id1 })).toEqual([]);
    expect(JSON.stringify(page.toJSON())).not.toContain('private-sensitive-text');
  });
});
