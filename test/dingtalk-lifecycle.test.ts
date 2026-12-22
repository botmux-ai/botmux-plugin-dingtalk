import { describe, expect, it, vi } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dingtalkConfigId } from '../src/im/dingtalk/config/discovery.js';
import { readDingtalkDesiredStates, setDingtalkDesiredState } from '../src/im/dingtalk/config/fleet-desired-state.js';
import { writeDingtalkRuntime } from '../src/im/dingtalk/config/runtime.js';
import { runDingtalkLifecycle, productionDingtalkLifecycleDeps, type DingtalkLifecycleDeps } from '../src/cli/dingtalk/lifecycle.js';
import { dingtalkLifecycleObservationBudget } from '../src/dashboard/dingtalk/lifecycle-cli.js';
import { defaultDingtalkControllerTokenFile } from '../src/plugin/dingtalk/controller-descriptor.js';
import type { DingtalkLifecycleReason } from '../src/cli/dingtalk/lifecycle.js';
import { dingtalkFleetMemberName } from '../src/im/dingtalk/contract/fleet-member.js';
import { fleetProcessIdentityRuntime } from '../src/shared/process-identity.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';

function deps(outcomes: Array<{ ok: boolean; reason?: DingtalkLifecycleReason }> = [{ ok: true }]) {
  const calls: Array<{ action: string; id: string }> = [];
  const value: DingtalkLifecycleDeps = {
    action: async (id, action) => {
      calls.push({ action, id });
      return { connection: {} as never, result: outcomes[Math.min(calls.length - 1, outcomes.length - 1)]! };
    },
  };
  return { value, calls };
}

describe('DingTalk controller lifecycle commands', () => {
  it('persists operator intent before the exact connection/action request', async () => {
    const f = await dingtalkRuntimeFixture(), d = deps(), id = dingtalkConfigId(f.file);
    try {
      d.value.action = async (id, action) => {
        expect(readDingtalkDesiredStates(f.root)[id]?.desired).toBe('running');
        d.calls.push({ action, id });
        return { connection: {} as never, result: { ok: true } };
      };
      expect((await runDingtalkLifecycle({ op: 'start', target: id, root: f.root }, d.value)).ok).toBe(true);
      expect(d.calls).toEqual([{ action: 'start', id }]);
    } finally { f.cleanup(); }
  });

  it('accepts config path or member target and keeps restart as one idempotent controller action', async () => {
    const f = await dingtalkRuntimeFixture(), d = deps(), id = dingtalkConfigId(f.file);
    try {
      await setDingtalkDesiredState(id, 'running', f.root);
      expect((await runDingtalkLifecycle({ op: 'restart', target: f.file, root: f.root }, d.value)).ok).toBe(true);
      expect((await runDingtalkLifecycle({ op: 'stop', target: dingtalkFleetMemberName(id), root: f.root }, d.value)).ok).toBe(true);
      expect(d.calls.map(call => call.action)).toEqual(['restart', 'stop']);
      expect(readDingtalkDesiredStates(f.root)[id]?.desired).toBe('stopped');
    } finally { f.cleanup(); }
  });

  it('retains stopped intent when the controller is unavailable and start remains unconfirmed', async () => {
    const f = await dingtalkRuntimeFixture(), d = deps([{ ok: false, reason: 'fleet_down' }]), id = dingtalkConfigId(f.file);
    try {
      expect((await runDingtalkLifecycle({ op: 'stop', target: id, root: f.root }, d.value)).ok).toBe(true);
      expect(readDingtalkDesiredStates(f.root)[id]?.desired).toBe('stopped');
      const started = await runDingtalkLifecycle({ op: 'start', target: id, root: f.root }, d.value);
      expect(started).toMatchObject({ ok: false, reason: 'fleet_down' });
      expect(readDingtalkDesiredStates(f.root)[id]?.desired).toBe('running');
    } finally { f.cleanup(); }
  });

  it('preserves controller stage reasons without replaying a rejected operation', async () => {
    for (const reason of ['stop_unconfirmed', 'start_unconfirmed', 'unconfirmed'] as const) {
      const f = await dingtalkRuntimeFixture(), d = deps([{ ok: false, reason }]), id = dingtalkConfigId(f.file);
      try {
        const result = await runDingtalkLifecycle({ op: 'restart', target: id, root: f.root }, d.value);
        expect(result).toMatchObject({ ok: false, reason });
        expect(d.calls).toHaveLength(1);
      } finally { f.cleanup(); }
    }
  });

  it('does not write intent for a missing registration or live unmanaged instance', async () => {
    const f = await dingtalkRuntimeFixture(), d = deps(), id = dingtalkConfigId(f.file);
    try {
      expect((await runDingtalkLifecycle({ op: 'start', target: 'absent', root: f.root }, d.value))
        .reason).toBe('not_found');
      writeDingtalkRuntime(join(f.botRoot, 'runtime.json'), {
        version: 1, configId: id, pid: process.pid,
        processStart: fleetProcessIdentityRuntime.readIdentity(process.pid)!,
        ...(fleetProcessIdentityRuntime.readPidNamespace(process.pid)
          ? { pidNamespace: fleetProcessIdentityRuntime.readPidNamespace(process.pid) } : {}),
        supervised: false, phase: 'connected', updatedAt: new Date().toISOString(),
      }, f.root);
      const result = await runDingtalkLifecycle({ op: 'stop', target: id, root: f.root }, {
        action: async () => { throw new Error('must not execute'); },
        inspectRuntime: () => ({ status: 'unverifiable' }),
      });
      expect(result.reason).toBe('unmanaged_instance');
      expect(d.calls).toHaveLength(0);
      expect(readDingtalkDesiredStates(f.root)).toEqual({});
    } finally { f.cleanup(); }
  });

  it('applies the legacy observation deadline and maps timeout to unconfirmed without replay', async () => {
    const f = await dingtalkRuntimeFixture();
    const timeout = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    let requests = 0;
    vi.stubGlobal('fetch', vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      requests++;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    }));
    try {
      const tokenFile = defaultDingtalkControllerTokenFile({ HOME: f.directory });
      mkdirSync(join(tokenFile, '..'), { recursive: true, mode: 0o700 });
      writeFileSync(tokenFile, 'a'.repeat(43), { mode: 0o600 });
      writeFileSync(join(f.root, 'controller.json'), JSON.stringify({
        version: 1, endpoint: 'http://127.0.0.1:19362', pid: process.pid,
        processStart: fleetProcessIdentityRuntime.readIdentity(process.pid), generation: 'a'.repeat(32), tokenFile,
      }), { mode: 0o600 });
      const id = dingtalkConfigId(f.file);
      const pending = runDingtalkLifecycle({ op: 'start', target: id, root: f.root },
        productionDingtalkLifecycleDeps(f.root, { HOME: f.directory }));
      await vi.waitFor(() => { expect(requests).toBe(1); });
      expect(timeoutSpy).toHaveBeenCalledWith(dingtalkLifecycleObservationBudget('start'));
      timeout.abort(new DOMException('observation deadline', 'TimeoutError'));
      await expect(pending).resolves.toMatchObject({ ok: false, reason: 'unconfirmed' });
      expect(requests).toBe(1);
      expect(readDingtalkDesiredStates(f.root)[id]?.desired).toBe('running');
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });
});
