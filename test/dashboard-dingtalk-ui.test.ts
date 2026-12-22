import React from 'react';
import { configureDingtalkReact } from '../src/dashboard/react-runtime.js';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import type {
  DingtalkConfigViewDto, DingtalkConnectionDto, DingtalkLogsDto,
} from '../src/im/dingtalk/contract/dashboard-dto.js';
import type { DingtalkApi, DingtalkServiceFetch } from '../src/dashboard/web/dingtalk-api.js';
import { DingtalkDashboardRequestError } from '../src/dashboard/web/dingtalk-api.js';
import { createDingtalkStore, dingtalkStore, unbindDingtalkStore } from '../src/dashboard/web/dingtalk-store.js';
import {
  DingtalkBotDefaultsCard, dingtalkConfigPatch, dingtalkConnectionLabel, dingtalkErrorText,
  dingtalkFailureText, dingtalkRuntimeReasonText,
} from '../src/dashboard/web/dingtalk-bot-defaults-card.js';
import { DingtalkConnectionsSection, useDingtalkConnections } from '../src/dashboard/web/dingtalk-connections-section.js';
import DingtalkPluginDashboard from '../src/dashboard/index.js';
import { createDingtalkTranslator, type DingtalkLocale } from '../src/dashboard/web/dingtalk-i18n.js';
import { dingtalkProvider } from '../src/dashboard/web/providers/dingtalk.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const row: DingtalkConnectionDto = {
  id: 'c'.repeat(64), label: 'DingTalk sample', clientIdHint: '…def123', allowedUserCount: 2, adminCount: 1,
  configuration: 'ready', gateway: 'running', connection: 'connected', ownership: 'fleet',
  canStart: false, canStop: true, canRestart: true, restartState: 'unknown',
};
const config: DingtalkConfigViewDto = {
  id: row.id, revision: '2'.repeat(64), displayName: row.label,
  cli: 'codex', backend: 'pty', model: '', workingDirectory: '/host/work',
  groupSessionMode: 'per_user', hideLocalAddresses: true, allowedUsers: ['admin', 'staff'], admins: ['admin'],
  clientIdHint: row.clientIdHint, corpIdHint: '…corpid', robotCodeHint: '…robot', managedCorePort: 9000,
  credentialSource: 'env', secretEnvName: 'DINGTALK_CLIENT_SECRET',
  availableClis: ['codex', 'claude-code'], availableBackends: ['pty', 'tmux'],
  requiresRestartFields: ['cli', 'backend', 'model', 'workingDirectory'],
};
const logResponse: DingtalkLogsDto = {
  id: row.id, source: 'gateway', lines: 100, sandboxHint: false,
  streams: { out: { status: 'ok', text: '<img onerror=alert(1)> log', truncated: true }, err: { status: 'missing', text: '', truncated: false } },
};
function transport(overrides: Partial<DingtalkApi> = {}): DingtalkApi {
  return {
    list: vi.fn(async () => ({ connections: [row] })),
    config: vi.fn(async () => config),
    patch: vi.fn(async () => ({ ...config, restartFieldsChanged: false, restartState: 'required' as const })),
    action: vi.fn(async () => ({ connection: row, result: { ok: true, message: 'confirmed' } })),
    logs: vi.fn(async () => logResponse),
    ...overrides,
  };
}
let renderer: TestRenderer.ReactTestRenderer | undefined;
function fakeWindow(hash = '#/plugins/dingtalk') {
  const events = new EventTarget();
  return {
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { hash, pathname: '/', search: '' }, history: { replaceState() {} },
    confirm: () => true,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    setTimeout, clearTimeout, setInterval, clearInterval,
  };
}
async function mount(node: React.ReactElement) {
  await act(async () => { renderer = TestRenderer.create(node); });
  return renderer!;
}
async function mountCard(api = transport(), connection = row, tr = createDingtalkTranslator('zh')) {
  const client = createDingtalkStore(api, () => true);
  client.setAccess(true, 1);
  await client.refresh();
  await mount(React.createElement(DingtalkBotDefaultsCard, { connection, client, tr }));
  return { client, api, page: renderer! };
}
function pluginFetch(connections: DingtalkConnectionDto[] = [row]) {
  const calls: Array<[string, RequestInit]> = [];
  const fetcher: DingtalkServiceFetch = async (path, init = {}) => {
    calls.push([path, init]);
    if (path === '/connections') return Response.json({ connections });
    const match = /^\/connections\/([a-f0-9]{64})\/config$/.exec(path);
    if (match) {
      const id = match[1]!;
      return Response.json({ ...config, id, displayName: connections.find(item => item.id === id)?.label ?? config.displayName });
    }
    if (path.includes('/logs?')) return Response.json(logResponse);
    return Response.json({ connection: connections[0] ?? row, result: { ok: true, message: 'confirmed' } });
  };
  return { calls, fetcher };
}
async function mountPlugin(fetcher: DingtalkServiceFetch, locale: DingtalkLocale = 'zh', pluginId = 'dingtalk') {
  const page = await mount(React.createElement(DingtalkPluginDashboard, { pluginId, api: { react: React, serviceFetch: fetcher }, locale }));
  await act(async () => { await dingtalkStore.refresh(); });
  return page;
}
beforeEach(() => {
  configureDingtalkReact(React);
  vi.stubGlobal('window', fakeWindow());
  vi.stubGlobal('location', window.location);
  vi.stubGlobal('history', window.history);
  vi.stubGlobal('document', { hidden: false, documentElement: { lang: '' }, querySelector: () => null, addEventListener() {}, removeEventListener() {} });
  unbindDingtalkStore();
});
afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  unbindDingtalkStore();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('DingTalk custom profile', () => {
  it('uses only safe editable fields and CAS revision, never echoes read-only metadata in PATCH', async () => {
    const { page, api } = await mountCard();
    const names = page.root.findAll(node => ['input', 'textarea', 'select'].includes(node.type as string)).map(node => node.props.name);
    for (const forbidden of ['clientSecret', 'secretFile', 'secretEnv', 'clientId', 'admins', 'managedCorePort']) expect(names).not.toContain(forbidden);
    expect(page.root.findAllByType('form')).toHaveLength(1);
    await act(async () => {
      page.root.findByProps({ name: 'model' }).props.onChange({ currentTarget: { value: 'optional-model' } });
      page.root.findByProps({ name: 'allowedUsers' }).props.onChange({ currentTarget: { value: 'admin\nstaff\nstaff\nnew' } });
    });
    await act(async () => { page.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    expect(api.patch).toHaveBeenCalledWith(row.id, {
      revision: config.revision, displayName: config.displayName, cli: config.cli, backend: config.backend,
      model: 'optional-model', workingDirectory: config.workingDirectory, groupSessionMode: 'per_user',
      allowedUsers: ['admin', 'staff', 'new'], hideLocalAddresses: true,
    });
    expect(page.root.findByProps({ 'data-dingtalk-restart': 'required' })).toBeDefined();
  });

  it('rejects dropping an admin, shows CAS conflict without retry, and requires explicit reload', async () => {
    const api = transport({ patch: vi.fn(async () => { throw new DingtalkDashboardRequestError(409, { error: 'dingtalk_configuration_changed' }); }) });
    const { page } = await mountCard(api);
    await act(async () => { page.root.findByProps({ name: 'allowedUsers' }).props.onChange({ currentTarget: { value: 'staff' } }); });
    await act(async () => { page.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    expect(api.patch).not.toHaveBeenCalled();
    await act(async () => { page.root.findByProps({ name: 'allowedUsers' }).props.onChange({ currentTarget: { value: 'admin\nstaff' } }); });
    await act(async () => { page.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    expect(api.patch).toHaveBeenCalledTimes(1);
    expect(api.config).toHaveBeenCalledTimes(1);
    expect(page.root.findAllByProps({ role: 'alert' }).length).toBeGreaterThan(0);
    expect(page.root.findByProps({ name: 'allowedUsers' }).props.value).toBe('admin\nstaff');
  });

  it('disables all lifecycle controls while an operation is unconfirmed despite permissive can* flags', async () => {
    const connection: DingtalkConnectionDto = { ...row, canStart: true, operation: { action: 'restart', startedAt: 1, state: 'unconfirmed', timedOutAt: 10 } };
    const { page, api, client } = await mountCard(transport({ list: async () => ({ connections: [connection] }) }), connection);
    expect(page.root.findByProps({ 'data-dingtalk-operation': 'unconfirmed' })).toBeDefined();
    for (const action of ['start', 'stop', 'restart']) {
      const button = page.root.findByProps({ 'data-dingtalk-action': action });
      expect(button.props.disabled).toBe(true);
      await act(async () => { button.props.onClick(); });
    }
    expect(api.action).not.toHaveBeenCalled();
    expect(client.snapshot().connections[0]?.operation?.state).toBe('unconfirmed');
  });

  it('keeps logs available for invalid configuration; renders log text as text and reports per-stream status', async () => {
    const connection: DingtalkConnectionDto = { ...row, configuration: 'invalid', gateway: 'unknown', connection: 'unknown', canStop: false, canRestart: false };
    const api = transport({ list: async () => ({ connections: [connection] }) });
    const { page } = await mountCard(api, connection);
    expect(api.config).not.toHaveBeenCalled();
    expect(page.root.findAllByType('form')).toHaveLength(0);
    await act(async () => { page.root.findByProps({ 'data-dingtalk-read-logs': true }).props.onClick(); });
    expect(api.logs).toHaveBeenCalledWith(row.id, 'gateway', 100);
    const logs = page.root.findAllByType('pre');
    expect(logs[0]?.children).toEqual([logResponse.streams.out.text]);
    expect(logs[0]?.props.dangerouslySetInnerHTML).toBeUndefined();
    expect(logs).toHaveLength(2);
  });

  it('clears config and log views on access loss and rejects a late log response', async () => {
    let resolve!: (value: DingtalkLogsDto) => void;
    const api = transport({ logs: () => new Promise(done => { resolve = done; }) });
    const { page, client } = await mountCard(api);
    await act(async () => { page.root.findByProps({ 'data-dingtalk-read-logs': true }).props.onClick(); });
    await act(async () => { client.setAccess(false, 0); });
    expect(page.toJSON()).toBeNull();
    await act(async () => { resolve(logResponse); });
    expect(page.toJSON()).toBeNull();
    await act(async () => { client.setAccess(true, 1); });
    expect(page.root.findAllByType('pre')).toHaveLength(0);
  });

  it('does not let an old log source response replace the newly selected source', async () => {
    let resolve!: (value: DingtalkLogsDto) => void;
    const api = transport({ logs: () => new Promise(done => { resolve = done; }) });
    const { page } = await mountCard(api);
    await act(async () => { page.root.findByProps({ 'data-dingtalk-read-logs': true }).props.onClick(); });
    await act(async () => { page.root.findByProps({ name: 'logSource' }).props.onChange({ currentTarget: { value: 'core' } }); });
    await act(async () => { resolve(logResponse); });
    expect(page.root.findAllByType('pre')).toHaveLength(0);
  });

  it('keeps sandbox configuration read-only, without hiding diagnostic logs', async () => {
    const connection = { ...row, notice: 'sandbox_readonly' as const, canStart: false, canStop: false, canRestart: false };
    const { page } = await mountCard(transport({ list: async () => ({ connections: [connection] }) }), connection);
    expect(page.root.findByType('fieldset').props.disabled).toBe(true);
    expect(page.root.findByProps({ 'data-dingtalk-read-logs': true }).props.disabled).toBe(false);
  });
});

describe('DingTalk plugin page integration', () => {
  it('shows unknown as neutral and never offers a terminal or session link', async () => {
    const unknown: DingtalkConnectionDto = { ...row, gateway: 'unknown', connection: 'unknown', canStop: false, canRestart: false };
    const client = createDingtalkStore(transport({ list: async () => ({ connections: [unknown] }) }), () => true);
    client.setAccess(true, 1);
    await client.refresh();
    const html = renderToStaticMarkup(React.createElement(DingtalkBotDefaultsCard, { connection: unknown, client, tr: createDingtalkTranslator('en') }));
    expect(html).toContain('data-dingtalk-status="unknown"');
    expect(html).not.toContain('tag-ok');
    expect(html).not.toContain('#/sessions');
    expect(html).not.toContain('terminal');
  });

  it('keeps provider session and shared-profile capabilities disabled', () => {
    expect(dingtalkProvider.route).toBe('#/plugins/dingtalk');
    expect(dingtalkProvider.session.createSession).toBe(false);
    expect(dingtalkProvider.deployment.createSession).toBe(false);
    expect(dingtalkProvider.profile.sharedSections).toBe(false);
    expect(dingtalkProvider.profile.sharedActions).toBe(false);
  });

  it('renders the plugin-owned configuration card without model, terminal, or session probes', async () => {
    const { calls, fetcher } = pluginFetch();
    const page = await mountPlugin(fetcher, 'en');
    expect(page.root.findAllByType(DingtalkBotDefaultsCard)).toHaveLength(1);
    expect(page.root.findByProps({ 'data-plugin-route': '#/plugins/dingtalk' })).toBeDefined();
    expect(calls[0]?.[0]).toBe('/connections');
    expect(calls.some(([path]) => path === `/connections/${row.id}/config`)).toBe(true);
    expect(calls.filter(([path]) => /models|terminal|sessions|wecom/.test(path))).toEqual([]);
  });

  it('switches between real plugin connections without shared host roster state', async () => {
    const second: DingtalkConnectionDto = { ...row, id: 'd'.repeat(64), label: 'Second connection' };
    const { fetcher } = pluginFetch([row, second]);
    const page = await mountPlugin(fetcher, 'en');
    expect(page.root.findByType(DingtalkBotDefaultsCard).props.connection.id).toBe(row.id);
    await act(async () => { page.root.findByProps({ 'data-connection-select': second.id }).props.onClick(); });
    expect(page.root.findByType(DingtalkBotDefaultsCard).props.connection.id).toBe(second.id);
    expect(page.root.findByProps({ 'data-connection-id': second.id })).toBeDefined();
  });

  it('does not bind the service or issue requests for a foreign plugin route', async () => {
    const { calls, fetcher } = pluginFetch();
    const page = await mountPlugin(fetcher, 'en', 'another-plugin');
    expect(calls).toEqual([]);
    expect(page.root.findAllByType(DingtalkBotDefaultsCard)).toHaveLength(0);
    expect(page.root.findAllByProps({ role: 'alert' })).toHaveLength(1);
  });

  it('renders a registry warning while retaining the last known roster', async () => {
    const api = transport();
    const client = createDingtalkStore(api, () => true);
    client.setAccess(true, 1);
    await client.refresh();
    api.list = async () => { throw new DingtalkDashboardRequestError(409, { error: 'dingtalk_registry_unavailable' }); };
    await client.refresh();
    const page = await mount(React.createElement(DingtalkConnectionsSection, {
      client, selectedId: row.id, onSelect() {}, tr: createDingtalkTranslator('en'),
    }));
    expect(JSON.stringify(page.toJSON())).toContain(row.label);
    expect(JSON.stringify(page.toJSON())).toContain('dingtalk_registry_unavailable');
  });

  it('does not poll in a hidden tab and resumes visible polling', async () => {
    vi.useFakeTimers();
    const api = transport();
    const client = createDingtalkStore(api, () => true);
    client.setAccess(true, 1);
    function Observe() { useDingtalkConnections(client); return null; }
    await mount(React.createElement(Observe));
    (document as { hidden: boolean }).hidden = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(api.list).toHaveBeenCalledTimes(1);
    (document as { hidden: boolean }).hidden = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(api.list).toHaveBeenCalledTimes(2);
  });
});

describe('DingTalk plugin translations and diagnostics', () => {
  it('has translated error handling in both locales with a safe fallback for unknown server errors', () => {
    for (const locale of ['zh', 'en'] as const) {
      const tr = createDingtalkTranslator(locale);
      expect(dingtalkErrorText('dingtalk_registry_unavailable', tr)).not.toContain('dingtalk.error.');
      expect(dingtalkErrorText('unexpected_sensitive_server_text', tr)).not.toContain('unexpected_sensitive_server_text');
      expect(tr('dingtalk.restart.unknown')).not.toBe(tr('dingtalk.restart.none'));
    }
    const patch = dingtalkConfigPatch(config, 'admin');
    expect(Object.keys(patch)).not.toContain('secretEnvName');
  });

  it.each([
    'dingtalk_configuration_write_unconfirmed', 'dingtalk_working_directory_unavailable',
    'dingtalk_invalid_log_query', 'dingtalk_body_too_large', 'dingtalk_invalid_json',
    'dingtalk_not_found', 'dingtalk_operation_failed', 'control_origin_forbidden',
  ])('renders %s in each requested language without falling back to a key or generic retry', code => {
    for (const locale of ['zh', 'en'] as const) {
      const tr = createDingtalkTranslator(locale);
      const text = dingtalkErrorText(code, tr);
      expect(text).toBe(tr(`dingtalk.error.${code}`));
      expect(text).not.toBe(`dingtalk.error.${code}`);
      expect(text).not.toBe(dingtalkErrorText('unrecognized_server_error', tr));
      if (code === 'dingtalk_configuration_write_unconfirmed') {
        expect(text).toMatch(locale === 'zh' ? /重新加载.*核对/ : /reload.*(check|compare|verify)/i);
        expect(text).toMatch(locale === 'zh' ? /不要.*重试|勿.*重试/ : /do not retry/i);
      }
    }
  });

  it('localizes every lifecycle failure reason and runtime code in both locales', () => {
    const failureReasons = ['not_found', 'unmanaged_instance', 'fleet_down', 'stop_unconfirmed',
      'start_unconfirmed', 'unconfirmed', 'cli_failed', 'cli_output_invalid', 'cli_unavailable'];
    const runtimeReasons = ['configuration_or_state_unavailable', 'runtime_failed', 'drain_unconfirmed', 'core_stop_unconfirmed'];
    for (const locale of ['zh', 'en'] as const) {
      const tr = createDingtalkTranslator(locale);
      for (const reason of failureReasons) {
        const text = dingtalkFailureText(reason, tr);
        expect(text).toBe(tr(`dingtalk.failure.${reason}`));
        expect(text).not.toContain('dingtalk.failure.');
      }
      expect(dingtalkFailureText('future_reason_code', tr)).toBe(tr('dingtalk.failure.unknown'));
      for (const reason of runtimeReasons) expect(dingtalkRuntimeReasonText(reason, tr)).toBe(tr(`dingtalk.runtimeReason.${reason}`));
      expect(dingtalkRuntimeReasonText('some_future_runtime_code', tr)).toBe(tr('dingtalk.failure.unknown'));
      if (locale === 'en') {
        for (const reason of failureReasons) expect(/[一-鿿]/.test(dingtalkFailureText(reason, tr))).toBe(false);
        expect(/[一-鿿]/.test(dingtalkRuntimeReasonText('runtime_failed', tr))).toBe(false);
      } else expect(dingtalkFailureText('fleet_down', tr)).toContain('控制器');
    }
  });

  it('renders the translated failure reason instead of the backend fixed message', async () => {
    const backendMessage = '生命周期操作未确认，请检查宿主日志。';
    const connection: DingtalkConnectionDto = {
      ...row, lastFailure: { action: 'restart', reason: 'fleet_down', message: backendMessage, at: 1 },
      lastRuntimeReason: 'configuration_or_state_unavailable',
    };
    const tr = createDingtalkTranslator('zh');
    const { page } = await mountCard(transport({ list: async () => ({ connections: [connection] }) }), connection, tr);
    const alertTree = JSON.stringify(page.root.findAllByProps({ role: 'alert' }).map(node => node.children));
    expect(alertTree).toContain(tr('dingtalk.failure.fleet_down'));
    expect(alertTree).not.toContain(backendMessage);
    expect(JSON.stringify(page.toJSON())).toContain(tr('dingtalk.runtimeReason.configuration_or_state_unavailable'));
  });

  it('localizes unreadable configuration labels across card, roster, and plugin page', async () => {
    const invalidRow: DingtalkConnectionDto = {
      ...row, configuration: 'invalid', label: 'DingTalk', gateway: 'unknown', connection: 'unknown', ownership: 'unknown',
      canStart: false, canStop: false, canRestart: false, restartState: 'unknown',
    };
    const enTr = createDingtalkTranslator('en');
    expect(dingtalkConnectionLabel(invalidRow, enTr)).toBe(enTr('dingtalk.invalidLabel'));
    expect(/[一-鿿]/.test(dingtalkConnectionLabel(invalidRow, enTr))).toBe(false);
    expect(dingtalkConnectionLabel(row, enTr)).toBe(row.label);

    const { page: cardPage } = await mountCard(transport({ list: async () => ({ connections: [invalidRow] }) }), invalidRow, enTr);
    const cardText = JSON.stringify(cardPage.toJSON());
    expect(cardText).toContain(enTr('dingtalk.invalidLabel'));
    expect(cardText).not.toContain('钉钉配置不可读');
    await act(async () => renderer!.unmount());
    renderer = undefined;

    const client = createDingtalkStore(transport({ list: async () => ({ connections: [invalidRow] }) }), () => true);
    client.setAccess(true, 1);
    await client.refresh();
    const rosterHtml = renderToStaticMarkup(React.createElement(DingtalkConnectionsSection, {
      client, selectedId: invalidRow.id, onSelect() {}, tr: enTr,
    }));
    expect(rosterHtml).toContain(enTr('dingtalk.invalidLabel'));
    expect(rosterHtml).not.toContain('钉钉配置不可读');

    const { fetcher } = pluginFetch([invalidRow]);
    const defaultsPage = await mountPlugin(fetcher, 'en');
    const defaultsText = JSON.stringify(defaultsPage.toJSON());
    expect(defaultsText).toContain(enTr('dingtalk.invalidLabel'));
    expect(defaultsText).not.toContain('钉钉配置不可读');
  });
});
