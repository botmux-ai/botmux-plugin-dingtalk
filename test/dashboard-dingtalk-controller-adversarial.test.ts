import { spawn } from 'node:child_process';
import { readFileSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'bun:test';
import { DingtalkProcessRegistry, type DingtalkProcessRegistryOptions } from '../src/service/process-registry.js';
import { DingtalkDashboardManager } from '../src/dashboard/dingtalk/manager.js';
import { dingtalkOperationLeasePath, readDingtalkOperationLease } from '../src/im/dingtalk/config/operation-lease.js';
import { dingtalkConfigId } from '../src/im/dingtalk/config/discovery.js';
import { readDingtalkDesiredStates, setDingtalkDesiredState } from '../src/im/dingtalk/config/fleet-desired-state.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';
import { flushDingtalk } from './helpers/dingtalk.js';
import {
  FakeGatewayChild,
  fakeGatewaySpawner,
  type FakeGatewayRuntime,
} from './helpers/dingtalk-controller.js';

function harness(f: Awaited<ReturnType<typeof dingtalkRuntimeFixture>>) {
  let now = 1_000;
  const scheduled: Array<{ callback: () => void; at: number }> = [];
  const spawner = fakeGatewaySpawner(f.root);
  let sleepBlocked = false;
  let releaseSleep = () => {};
  let sleepGate = Promise.resolve();
  const base = {
    root: f.root,
    runnerFile: '/fixture/service/runner.js',
    runtime: spawner.runtime,
    env: { PATH: process.env.PATH ?? '', DINGTALK_TEST_SECRET: 'fixture' },
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
      if (sleepBlocked) await sleepGate;
      else await new Promise(resolve => setTimeout(resolve, 0));
    },
    schedule: (callback: () => void, delay: number) => {
      const entry = { callback, at: now + delay };
      scheduled.push(entry);
      return () => { const index = scheduled.indexOf(entry); if (index >= 0) scheduled.splice(index, 1); };
    },
    startupTimeoutMs: 200,
    shutdownTimeoutMs: 20,
    killWaitMs: 20,
    pollMs: 1,
    initialRetryDelayMs: 10,
  } satisfies DingtalkProcessRegistryOptions;
  return {
    spawner, scheduled, now: () => now,
    advance: (ms: number) => { now += ms; },
    blockSleep: () => { sleepBlocked = true; sleepGate = new Promise<void>(resolve => { releaseSleep = resolve; }); },
    releaseSleep: () => { sleepBlocked = false; releaseSleep(); },
    make(spawnOverride?: DingtalkProcessRegistryOptions['spawn']) {
      return new DingtalkProcessRegistry({ ...base, spawn: spawnOverride ?? spawner.spawn });
    },
  };
}
function state(f: Awaited<ReturnType<typeof dingtalkRuntimeFixture>>) {
  return JSON.parse(readFileSync(join(f.botRoot, 'controller-runtime.json'), 'utf8'));
}

describe('DingTalk controller adversarial process regressions', () => {
  it('recovers a generationless synchronous spawn failure through the actual retry callback', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const h = harness(f);
      let first = true;
      const registry = h.make((command, args, options) => {
        if (first) { first = false; throw new Error('EAGAIN fixture'); }
        return h.spawner.spawn(command, args, options);
      });
      await setDingtalkDesiredState(dingtalkConfigId(f.file), 'running', f.root);
      await registry.reconcile();
      expect(state(f)).toMatchObject({ restarts: 1, lastExitCode: 1, nextAttemptAt: 1_010 });
      expect(state(f)).not.toHaveProperty('generationId');
      h.advance(10);
      h.scheduled[0]!.callback();
      await flushDingtalk();
      await registry.reconcile();
      expect(h.spawner.spawned).toHaveLength(1);
      expect((await registry.runLifecycle('start', dingtalkConfigId(f.file), { onUnconfirmed() {} })).ok).toBe(true);
    } finally { f.cleanup(); }
  });

  it('observes asynchronous ENOENT without an uncaught error and schedules a bounded retry', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const h = harness(f);
      let first = true;
      const registry = h.make((_command, args, options) => {
        if (first) {
          first = false;
          return spawn(join(f.directory, 'missing-executable'), [], options);
        }
        return h.spawner.spawn(_command, args, options);
      });
      await setDingtalkDesiredState(dingtalkConfigId(f.file), 'running', f.root);
      await registry.reconcile();
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(h.scheduled).toHaveLength(1);
      expect(state(f)).toMatchObject({ restarts: 1, lastExitCode: 1 });
      h.advance(10);
      h.scheduled[0]!.callback();
      await flushDingtalk();
      await registry.reconcile();
      expect(h.spawner.spawned).toHaveLength(1);
    } finally { f.cleanup(); }
  });

  it.each(['already-stale-on-first-scan', 'exit-after-adoption'] as const)('requires explicit start for an adopted generation with ambiguous exit metadata (%s)', async mode => {
    const f = await dingtalkRuntimeFixture();
    try {
      const h = harness(f), id = dingtalkConfigId(f.file);
      await setDingtalkDesiredState(id, 'running', f.root);
      const original = h.make();
      await original.reconcile();
      const old = h.spawner.spawned[0]!.child;
      old.removeAllListeners('exit'); // simulate the old controller disappearing
      if (mode === 'already-stale-on-first-scan') old.exit(78);
      const replacement = h.make();
      if (mode === 'exit-after-adoption') {
        await replacement.reconcile();
        old.exit(78);
      }
      await replacement.reconcile();
      expect(h.spawner.spawned).toHaveLength(1);
      expect(state(f)).toMatchObject({ requiresExplicitStart: true });
      expect(state(f).nextAttemptAt).toBeUndefined();

      // Even an explicit attempt cannot turn a subsequent spawn failure into
      // unattended retries while no trusted running generation was established.
      h.spawner.setPublishRuntime(false);
      const failing = new DingtalkProcessRegistry({
        root: f.root,
        runnerFile: '/fixture/service/runner.js',
        runtime: h.spawner.runtime,
        spawn: () => { throw new Error('spawn still unavailable'); },
      });
      expect((await failing.runLifecycle('start', id, { onUnconfirmed() {} })).ok).toBe(false);
      expect(state(f)).toMatchObject({ requiresExplicitStart: true, lastExitCode: 1 });
      expect(state(f).nextAttemptAt).toBeUndefined();
    } finally { f.cleanup(); }
  });

  it('drains an unregistered hung direct child through bounded TERM/KILL', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const h = harness(f), id = dingtalkConfigId(f.file);
      await setDingtalkDesiredState(id, 'running', f.root);
      const registry = h.make();
      await registry.reconcile();
      const child = h.spawner.spawned[0]!.child;
      child.ignoreTerm = true;
      rmSync(f.file);
      await registry.drain();
      expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(child.signalCode).toBe('SIGKILL');
      expect(h.spawner.runtime.live.has(child.pid)).toBe(false);
    } finally { f.cleanup(); }
  });

  it('never signals a reused PID after the old ChildProcess exit notification is delayed', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const h = harness(f), id = dingtalkConfigId(f.file);
      await setDingtalkDesiredState(id, 'running', f.root);
      const registry = h.make();
      await registry.reconcile();
      const old = h.spawner.spawned[0]!.child;
      const unrelated = new FakeGatewayChild(h.spawner.runtime, 'node unrelated-service.js');
      h.spawner.runtime.live.delete(old.pid);
      h.spawner.runtime.live.set(old.pid, {
        birth: 'different-birth', commandLine: 'node unrelated-service.js', child: unrelated,
      });
      rmSync(f.file);
      await registry.reconcile();
      expect(unrelated.signals).toEqual([]);
      expect(unrelated.signalCode).toBeNull();
    } finally { f.cleanup(); }
  });

  it('retains removed generations when identity is unverifiable and retries only after exact evidence returns', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const h = harness(f), id = dingtalkConfigId(f.file);
      await setDingtalkDesiredState(id, 'running', f.root);
      const registry = h.make();
      await registry.reconcile();
      const child = h.spawner.spawned[0]!.child;
      const runtime = h.spawner.runtime as FakeGatewayRuntime;
      const readIdentity = runtime.readIdentity;
      runtime.readIdentity = pid => pid === child.pid ? undefined : readIdentity(pid);
      rmSync(f.file);
      await registry.reconcile();
      expect(child.signals).toEqual([]);
      runtime.readIdentity = readIdentity;
      await registry.reconcile();
      expect(child.signals).toEqual(['SIGTERM']);
      expect(runtime.live.has(child.pid)).toBe(false);
    } finally { f.cleanup(); }
  });

  it('binds a late start join to the same exact generation without duplicate or next-generation hooks', async () => {
    const f = await dingtalkRuntimeFixture();
    const h = harness(f);
    try {
      const id = dingtalkConfigId(f.file);
      h.spawner.setPublishRuntime(false);
      await setDingtalkDesiredState(id, 'running', f.root);
      const registry = h.make();
      h.blockSleep();
      const automatic = registry.reconcile();
      while (!h.spawner.spawned.length) await new Promise(resolve => setTimeout(resolve, 1));
      const firstPid = h.spawner.spawned[0]!.child.pid;
      const oldSpawn = vi.fn(), oldUnconfirmed = vi.fn();
      const joined = registry.runLifecycle('start', id, { onSpawn: oldSpawn, onUnconfirmed: oldUnconfirmed });
      while (!oldSpawn.mock.calls.length) await new Promise(resolve => setTimeout(resolve, 1));
      expect(oldSpawn).toHaveBeenCalledExactlyOnceWith(firstPid);
      h.releaseSleep();
      h.spawner.publish(h.spawner.spawned[0]!.child, f.file);
      expect((await automatic)).toBeUndefined();
      expect((await joined).ok).toBe(true);
      expect(h.spawner.spawned).toHaveLength(1);
      expect(oldSpawn).toHaveBeenCalledTimes(1);

      h.spawner.setPublishRuntime(true);
      const newSpawn = vi.fn();
      expect((await registry.runLifecycle('restart', id, { onSpawn: newSpawn, onUnconfirmed() {} })).ok).toBe(true);
      expect(oldSpawn).toHaveBeenCalledTimes(1);
      expect(newSpawn.mock.calls.at(-1)).not.toEqual([firstPid]);
      expect(h.spawner.spawned).toHaveLength(2);
    } finally { h.releaseSleep(); f.cleanup(); }
  });

  it('joins automatic start through manager admission and binds the lease to the current generation', async () => {
    const f = await dingtalkRuntimeFixture();
    const h = harness(f);
    try {
      const id = dingtalkConfigId(f.file);
      h.spawner.setPublishRuntime(false);
      await setDingtalkDesiredState(id, 'running', f.root);
      const registry = h.make();
      const manager = new DingtalkDashboardManager({
        root: f.root, host: registry, runtime: h.spawner.runtime,
        runLifecycle: (action, target, hooks) => registry.runLifecycle(action, target, hooks),
      });
      h.blockSleep();
      const automatic = registry.reconcile();
      while (!h.spawner.spawned.length) await new Promise(resolve => setTimeout(resolve, 1));
      const pid = h.spawner.spawned[0]!.child.pid;
      const joined = manager.perform('start', id);
      const leaseFile = dingtalkOperationLeasePath(f.botRoot);
      while (!readDingtalkOperationLease(leaseFile, f.root)?.child) await new Promise(resolve => setTimeout(resolve, 1));
      expect(readDingtalkOperationLease(leaseFile, f.root)?.child).toMatchObject({ pid, processStart: `birth-${pid}` });
      h.releaseSleep();
      h.spawner.publish(h.spawner.spawned[0]!.child, f.file);
      await automatic;
      expect((await joined).result.ok).toBe(true);
      expect(h.spawner.spawned).toHaveLength(1);
    } finally { h.releaseSleep(); f.cleanup(); }
  });

  it('persists running after a confirmed restart stop and never publishes running when stop fails', async () => {
    const f = await dingtalkRuntimeFixture();
    const h = harness(f);
    try {
      const id = dingtalkConfigId(f.file);
      await setDingtalkDesiredState(id, 'running', f.root);
      const registry = h.make();
      await registry.reconcile();
      await setDingtalkDesiredState(id, 'stopped', f.root);
      expect((await registry.runLifecycle('restart', id, { onUnconfirmed() {} })).ok).toBe(true);
      expect(readDingtalkDesiredStates(f.root)[id]?.desired).toBe('running');
      expect(h.spawner.spawned).toHaveLength(2);

      await setDingtalkDesiredState(id, 'stopped', f.root);
      const currentPid = h.spawner.spawned[1]!.child.pid;
      const runtime = h.spawner.runtime;
      const readIdentity = runtime.readIdentity;
      runtime.readIdentity = pid => pid === currentPid ? undefined : readIdentity(pid);
      expect((await registry.runLifecycle('restart', id, { onUnconfirmed() {} })).ok).toBe(false);
      expect(readDingtalkDesiredStates(f.root)[id]?.desired).toBe('stopped');
      expect(h.spawner.spawned).toHaveLength(2);
    } finally { f.cleanup(); }
  });
});
