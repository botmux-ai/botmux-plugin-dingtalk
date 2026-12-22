import { describe, expect, it, vi } from 'bun:test';
import {
  runDingtalkLifecycleCli,
  parseDingtalkLifecycleOutput,
  dingtalkLifecycleObservationBudget,
} from '../src/dashboard/dingtalk/lifecycle-cli.js';
import { createDingtalkControllerClient } from '../src/plugin/dingtalk/controller-contract.js';
import { deferred, flushDingtalk } from './helpers/dingtalk.js';

const id = 'a'.repeat(64);
const connection = {
  id, label: 'fixture', clientIdHint: '…fixture', allowedUserCount: 0, adminCount: 0,
  configuration: 'ready', gateway: 'stopped', connection: 'disconnected', ownership: 'none',
  canStart: true, canStop: false, canRestart: false, restartState: 'none',
} as const;

describe('DingTalk lifecycle controller client lifetime', () => {
  it('delegates the exact action, waits for the controller lifetime, and never spawns a main-repo CLI', async () => {
    const lifetime = deferred<never>();
    const action = vi.fn(() => lifetime.promise);
    let settled = false;
    const result = runDingtalkLifecycleCli({ action }, 'restart', id);
    void result.then(() => { settled = true; });
    expect(action).toHaveBeenCalledExactlyOnceWith(id, 'restart');
    expect(dingtalkLifecycleObservationBudget('restart'))
      .toBeGreaterThan(dingtalkLifecycleObservationBudget('start'));
    await flushDingtalk();
    expect(settled).toBe(false);
    lifetime.resolve({ connection, result: { ok: true, message: 'confirmed' } } as never);
    expect(await result).toEqual({ ok: true, message: 'confirmed' });
  });

  it.each(['immediate', 'deferred'] as const)('maps a %s controller outage to fleet_down without leaking the raw error', async mode => {
    const pending = deferred<never>();
    const action = mode === 'immediate'
      ? vi.fn(async () => { throw new Error('raw private credential'); })
      : vi.fn(() => pending.promise);
    let unconfirmed = 0;
    const result = runDingtalkLifecycleCli({ action }, 'start', id, { onUnconfirmed: () => { unconfirmed++; } });
    if (mode === 'deferred') {
      await flushDingtalk();
      pending.reject(new Error('raw private credential'));
    }
    await expect(result).resolves.toMatchObject({ ok: false, reason: 'fleet_down' });
    expect(unconfirmed).toBe(1);
    expect(JSON.stringify(await result)).not.toContain('raw private credential');
  });

  it('bounds old stdout compatibility parsing and returns only a sanitized fleet_down result', async () => {
    const raw = `${'x'.repeat(200_000)}\n${'private-output'.repeat(10_000)}\n{"ok":false,"reason":"fleet_down","message":"private-secret"}\n`;
    const result = parseDingtalkLifecycleOutput(raw, 1);
    expect(result).toMatchObject({ ok: false, reason: 'fleet_down' });
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('contains request/stream parsing failures without process signals or raw response text', async () => {
    for (const failure of [
      () => Promise.reject(new Error('private pipe failure')),
      () => Promise.resolve(new Response('private pipe failure', { status: 200 })),
    ]) {
      const client = createDingtalkControllerClient({
        endpoint: 'http://127.0.0.1:19362', token: 'a'.repeat(43), fetch: failure as typeof fetch,
      });
      let unconfirmed = 0;
      const result = await runDingtalkLifecycleCli(client, 'start', id, { onUnconfirmed: () => { unconfirmed++; } });
      expect(result).toMatchObject({ ok: false, reason: 'fleet_down' });
      expect(unconfirmed).toBe(1);
      expect(JSON.stringify(result)).not.toContain('private pipe failure');
    }
  });

  it('never treats malformed output, a nonzero exit, or a controller outage as success', () => {
    for (const stdout of ['bad', '[]', 'null', '{"ok":true}', '{"ok":true,"message":"credential"}']) {
      expect(parseDingtalkLifecycleOutput(stdout, 1).ok).toBe(false);
      expect(JSON.stringify(parseDingtalkLifecycleOutput(stdout, 1))).not.toContain('credential');
    }
    expect(parseDingtalkLifecycleOutput('{"ok":true,"message":"done"}', 0).ok).toBe(true);
    expect(parseDingtalkLifecycleOutput('{"ok":false,"reason":"controller_unavailable","message":"private"}', 1))
      .toMatchObject({ ok: false, reason: 'fleet_down' });
  });

  it('contains throwing observation hooks without changing either successful or failed controller settlement', async () => {
    let unconfirmed = 0;
    const hooks = {
      onSpawn: () => { throw new Error('lease write failed'); },
      onUnconfirmed: () => { unconfirmed++; throw new Error('unconfirmed write failed'); },
    };
    const success = runDingtalkLifecycleCli({
      action: async () => ({ connection, result: { ok: true, message: 'confirmed' } }),
    }, 'start', id, hooks);
    expect((await success).ok).toBe(true);
    expect(unconfirmed).toBe(0);
    const failed = runDingtalkLifecycleCli({
      action: async () => { throw new Error('private controller failure'); },
    }, 'start', id, hooks);
    expect((await failed).ok).toBe(false);
    expect(unconfirmed).toBe(1);
    expect(JSON.stringify(await failed)).not.toContain('private controller failure');
  });
});
