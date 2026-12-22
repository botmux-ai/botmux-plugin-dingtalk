import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'bun:test';
import { DingtalkProcessRegistry } from '../src/service/process-registry.js';
import { DingtalkDashboardManager } from '../src/dashboard/dingtalk/manager.js';
import { buildDingtalkDashboardSummary } from '../src/service/controller.js';
import {
  dingtalkConfigId,
  dingtalkConfigPath,
} from '../src/im/dingtalk/config/discovery.js';
import { commitDingtalkConfiguration } from '../src/im/dingtalk/config/store.js';
import {
  readDingtalkDesiredStates,
  setDingtalkDesiredState,
} from '../src/im/dingtalk/config/fleet-desired-state.js';
import { writeDingtalkRuntime } from '../src/im/dingtalk/config/runtime.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';
import { flushDingtalk } from './helpers/dingtalk.js';
import {
  FakeGatewayChild,
  fakeGatewaySpawner,
  noOperationHooks,
} from './helpers/dingtalk-controller.js';

async function secondConnection(f: Awaited<ReturnType<typeof dingtalkRuntimeFixture>>) {
  const file = dingtalkConfigPath('client-two', f.root);
  const config = await commitDingtalkConfiguration({
    file,
    expectedRaw: undefined,
    value: {
      ...f.config,
      clientId: 'client-two', corpId: 'corp-two', robotCode: 'robot-two',
      managedCore: {
        ...f.config.managedCore,
        botId: 'local_dingtalk_two', port: 19_131, stateDir: join(dirname(file), 'core-data'),
      },
    },
  });
  return { file, config, id: dingtalkConfigId(file) };
}
function harness(f: Awaited<ReturnType<typeof dingtalkRuntimeFixture>>) {
  let now = 1_000;
  const scheduled: Array<{ at: number; callback: () => void }> = [];
  const spawner = fakeGatewaySpawner(f.root);
  const registry = new DingtalkProcessRegistry({
    root: f.root,
    runnerFile: '/fixture/dist/service/runner.js',
    runtime: spawner.runtime,
    spawn: spawner.spawn,
    env: {
      PATH: process.env.PATH ?? '',
      DINGTALK_TEST_SECRET: 'gateway-secret',
      BOTMUX_PLUGIN_CARD_ACTION_TOKEN: 'plugin-token-must-not-leak',
      BOTMUX_NATIVE_GATEWAY_CORE_LAUNCH: '{"schemaVersion":1,"command":"/core","args":["core"]}',
    },
    now: () => now,
    sleep: async ms => { now += ms; },
    schedule: (callback, delay) => {
      const entry = { at: now + delay, callback };
      scheduled.push(entry);
      return () => { const index = scheduled.indexOf(entry); if (index >= 0) scheduled.splice(index, 1); };
    },
    startupTimeoutMs: 100,
    shutdownTimeoutMs: 20,
    killWaitMs: 20,
    pollMs: 1,
    initialRetryDelayMs: 10,
    maxRetryDelayMs: 40,
    stableRunMs: 100,
  });
  const manager = new DingtalkDashboardManager({
    root: f.root,
    host: registry,
    runtime: spawner.runtime,
    runLifecycle: (action, id, hooks) => registry.runLifecycle(action, id, hooks),
  });
  return { registry, manager, spawner, scheduled, advance: (ms: number) => { now += ms; }, now: () => now };
}

describe('DingTalk controller-owned multi-connection processes', () => {
  it('starts isolated children, stops one through the confirmed manager operation, and restarts another generation', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const second = await secondConnection(f);
      const h = harness(f);
      const first = dingtalkConfigId(f.file);
      await setDingtalkDesiredState(first, 'running', f.root);
      await setDingtalkDesiredState(second.id, 'running', f.root);
      await h.registry.reconcile();
      expect(h.spawner.spawned).toHaveLength(2);
      expect(new Set(h.spawner.spawned.map(row => row.child.pid)).size).toBe(2);
      for (const row of h.spawner.spawned) {
        expect(row.args).toEqual(['/fixture/dist/service/runner.js', 'gateway', '--config', row.args[3]]);
        expect(row.options.env).toMatchObject({
          BOTMUX_DINGTALK_CONTROLLER: '1',
          BOTMUX_DINGTALK_FLEET_MEMBER: '1',
          BOTMUX_DINGTALK_ROOT: f.root,
          DINGTALK_TEST_SECRET: 'gateway-secret',
        });
        expect(row.options.env?.BOTMUX_PLUGIN_CARD_ACTION_TOKEN).toBeUndefined();
        expect(row.options.env?.PORT).toBeUndefined();
        expect(row.options.shell).toBe(false);
      }
      expect(buildDingtalkDashboardSummary(h.manager.list())).toEqual({
        schemaVersion: 1,
        items: [{ id: 'dingtalk', label: 'DingTalk', status: 'online', detail: 'connections_ready', count: 2 }],
      });

      const stopped = await h.manager.perform('stop', first);
      expect(stopped.result.ok).toBe(true);
      expect(readDingtalkDesiredStates(f.root)[first]?.desired).toBe('stopped');
      const firstChild = h.spawner.spawned.find(row => row.args[3] === f.file)!.child;
      const secondChild = h.spawner.spawned.find(row => row.args[3] === second.file)!.child;
      expect(firstChild.signalCode).toBe('SIGTERM');
      expect(secondChild.exitCode).toBeNull();
      const before = secondChild;
      const restarted = await h.manager.perform('restart', second.id);
      expect(restarted.result.ok).toBe(true);
      expect(h.spawner.spawned).toHaveLength(3);
      expect(h.spawner.spawned[2]!.child.pid).not.toBe(before.pid);
      expect(before.signalCode).toBe('SIGTERM');
    } finally { f.cleanup(); }
  });

  it('backs off crashes, ignores late exits from an old generation, and parks exit 78 until explicit start', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const h = harness(f), id = dingtalkConfigId(f.file);
      await setDingtalkDesiredState(id, 'running', f.root);
      await h.registry.reconcile();
      const first = h.spawner.spawned[0]!.child;
      first.exit(1);
      await flushDingtalk();
      const failed = JSON.parse(readFileSync(join(f.botRoot, 'controller-runtime.json'), 'utf8'));
      expect(failed).toMatchObject({ generationId: failed.generationId, lastExitCode: 1, restarts: 1 });
      expect(failed.nextAttemptAt).toBe(h.now() + 10);
      expect(h.scheduled).toHaveLength(1);
      await h.registry.reconcile();
      expect(h.spawner.spawned).toHaveLength(1);
      h.advance(10);
      h.scheduled[0]!.callback();
      await flushDingtalk();
      await h.registry.reconcile();
      expect(h.spawner.spawned).toHaveLength(2);
      const second = h.spawner.spawned[1]!.child;
      const activeGeneration = JSON.parse(readFileSync(join(f.botRoot, 'controller-runtime.json'), 'utf8')).generationId;
      first.emit('exit', 0, null);
      await flushDingtalk();
      expect(JSON.parse(readFileSync(join(f.botRoot, 'controller-runtime.json'), 'utf8')).generationId).toBe(activeGeneration);
      second.exit(78);
      await flushDingtalk();
      const parked = JSON.parse(readFileSync(join(f.botRoot, 'controller-runtime.json'), 'utf8'));
      expect(parked).toMatchObject({ lastExitCode: 78 });
      expect(parked.nextAttemptAt).toBeUndefined();
      await h.registry.reconcile();
      expect(h.spawner.spawned).toHaveLength(2);
      const started = await h.manager.perform('start', id);
      expect(started.result.ok).toBe(true);
      expect(h.spawner.spawned).toHaveLength(3);
    } finally { f.cleanup(); }
  });

  it('waits for a legacy gateway without signalling it or spawning a replacement', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const h = harness(f), id = dingtalkConfigId(f.file);
      const legacy = new FakeGatewayChild(h.spawner.runtime, 'node legacy.js dingtalk --config old');
      writeDingtalkRuntime(join(f.botRoot, 'runtime.json'), {
        version: 1, configId: id, pid: legacy.pid, processStart: `birth-${legacy.pid}`,
        pidNamespace: 'fixture-ns', supervised: true, phase: 'connected', updatedAt: new Date().toISOString(),
      }, f.root);
      await setDingtalkDesiredState(id, 'running', f.root);
      await h.registry.reconcile();
      expect(h.spawner.spawned).toHaveLength(0);
      expect(h.manager.list()[0]).toMatchObject({
        ownership: 'external', connection: 'connected', message: 'waiting_for_legacy',
        canStart: false, canStop: false, canRestart: false,
      });
      expect(buildDingtalkDashboardSummary(h.manager.list()).items[0]).toMatchObject({
        status: 'degraded', detail: 'waiting_for_legacy', count: 1,
      });
      await h.registry.drain();
      expect(legacy.signals).toEqual([]);
    } finally { f.cleanup(); }
  });

  it('drains every owned connection without changing desired state and refuses later reconciliation', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const second = await secondConnection(f), h = harness(f);
      const first = dingtalkConfigId(f.file);
      await setDingtalkDesiredState(first, 'running', f.root);
      await setDingtalkDesiredState(second.id, 'running', f.root);
      await h.registry.reconcile();
      await h.registry.drain();
      expect(h.spawner.spawned.map(row => row.child.signalCode)).toEqual(['SIGTERM', 'SIGTERM']);
      expect(readDingtalkDesiredStates(f.root)[first]?.desired).toBe('running');
      expect(readDingtalkDesiredStates(f.root)[second.id]?.desired).toBe('running');
      await h.registry.reconcile();
      expect(h.spawner.spawned).toHaveLength(2);
    } finally { f.cleanup(); }
  });

  it('uses bounded SIGKILL only for the same hung generation', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const h = harness(f), id = dingtalkConfigId(f.file);
      await setDingtalkDesiredState(id, 'running', f.root);
      await h.registry.reconcile();
      h.spawner.spawned[0]!.child.ignoreTerm = true;
      const outcome = await h.registry.runLifecycle('stop', id, noOperationHooks);
      expect(outcome.ok).toBe(true);
      expect(h.spawner.spawned[0]!.child.signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(h.spawner.spawned[0]!.child.signalCode).toBe('SIGKILL');
      expect(readDingtalkDesiredStates(f.root)[id]?.desired).toBe('stopped');
    } finally { f.cleanup(); }
  });
});
