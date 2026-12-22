import { describe, it, expect, afterEach, vi } from 'bun:test';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import {
  startDingtalkManagedCore as startManagedCore,
  DingtalkManagedCoreSettingsError,
  resolveDingtalkCoreEntry,
  type DingtalkManagedCoreOptions,
  type DingtalkManagedCoreConfig,
} from '../src/im/dingtalk/gateway/managed-core.js';
import { spawnTsEval } from './helpers/ts-runner.js';
import { releaseDingtalkCorePorts, reserveDingtalkCorePort } from './helpers/dingtalk-core-port.js';

const roots: string[] = [];
const handles: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.stop();
  await releaseDingtalkCorePorts();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function launchEnv(): NodeJS.ProcessEnv {
  return {
    BOTMUX_NATIVE_GATEWAY_CORE_LAUNCH: JSON.stringify({
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }),
  };
}

async function config() {
  const port = await reserveDingtalkCorePort();
  const root = mkdtempSync(join(tmpdir(), 'dingtalk-managed-'));
  roots.push(root);
  return {
    secretEnv: 'MY_WECHAT_SECRET',
    managedCore: {
      botId: 'local_dingtalk_test', cli: 'codex', backend: 'pty' as const,
      workingDirectory: root, stateDir: join(root, 'state'), port,
    },
  };
}

/** Isolate process lifecycle from HTTP proof; the authenticated path has its own integration tests. */
async function startDingtalkManagedCore(
  cfg: DingtalkManagedCoreConfig,
  options: DingtalkManagedCoreOptions = {},
) {
  const root = cfg.managedCore?.workingDirectory ?? tmpdir();
  return startManagedCore(cfg, {
    generation: options.generation ?? { file: join(root, 'managed-core-test-config.json'), configId: 'test-config' },
    prove: options.prove ?? (async () => {}),
    ...options,
    env: { ...launchEnv(), ...options.env },
  });
}

function childFactory(source: string, observed?: { child?: ChildProcess; options?: SpawnOptions }): NonNullable<DingtalkManagedCoreOptions['spawn']> {
  return (_command, _args, options) => {
    const child = spawnTsEval(source, options);
    if (observed) { observed.child = child; observed.options = options; }
    return child;
  };
}
const ready = `console.log('[core-only] listening on 127.0.0.1:'+process.env.BOTMUX_API_PORT+' (bot '+process.env.BOTMUX_API_ONLY_BOT+', cli '+process.env.BOTMUX_CORE_CLI+')'); setInterval(()=>{},1000);`;

describe('DingTalk SDK managed core ownership', () => {
  it('reads only an explicit valid launch descriptor and rejects legacy path derivation', () => {
    expect(resolveDingtalkCoreEntry(launchEnv())).toEqual({
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    });
    expect(() => resolveDingtalkCoreEntry({})).toThrow(DingtalkManagedCoreSettingsError);
    expect(() => resolveDingtalkCoreEntry({
      BOTMUX_NATIVE_GATEWAY_CORE_LAUNCH: JSON.stringify({ schemaVersion: 1, command: 'relative', args: ['__core-only'] }),
    })).toThrow();
  });

  it('waits for owned stdout readiness and closes only its child with idempotent stop', async () => {
    const cfg = await config(), observed: { child?: ChildProcess } = {}, onExit = vi.fn();
    const handle = await startDingtalkManagedCore(cfg, {
      spawn: childFactory(ready, observed), onExit, shutdownTimeoutMs: 500,
    });
    handles.push(handle);
    expect(observed.child?.exitCode).toBeNull();
    await Promise.all([handle.stop(), handle.stop()]);
    expect(observed.child?.exitCode !== null || observed.child?.signalCode !== null).toBe(true);
    expect(onExit).not.toHaveBeenCalled();
  });

  it('rejects an occupied port without spawning or touching the incumbent', async () => {
    const cfg = await config(), server = createServer();
    server.listen(cfg.managedCore.port, '127.0.0.1');
    await once(server, 'listening');
    const spawn = vi.fn();
    try {
      await expect(startDingtalkManagedCore(cfg, { spawn })).rejects.toThrow(/端口已占用/);
      expect(spawn).not.toHaveBeenCalled();
      expect(server.listening).toBe(true);
    } finally { await new Promise<void>(done => server.close(() => done())); }
  });

  it('rejects a child that exits before ready and does not accept unrelated stdout', async () => {
    const cfg = await config();
    await expect(startDingtalkManagedCore(cfg, {
      spawn: childFactory("console.log('[core-only] listening on 127.0.0.1:1 (bot other, cli codex)');process.exit(0)"),
    })).rejects.toThrow(/就绪前退出/);
  });

  it('cancels startup and reaps a child that never becomes ready', async () => {
    const cfg = await config(), controller = new AbortController(), observed: { child?: ChildProcess } = {};
    const start = startDingtalkManagedCore(cfg, {
      signal: controller.signal, spawn: childFactory('setInterval(()=>{},1000)', observed), shutdownTimeoutMs: 500,
    });
    start.catch(() => {});
    while (!observed.child) await new Promise(done => setTimeout(done, 5));
    controller.abort();
    await expect(start).rejects.toThrow(/启动已取消/);
    expect(observed.child.exitCode !== null || observed.child.signalCode !== null).toBe(true);
  });

  it('times out startup and reaps a silent owned child', async () => {
    const cfg = await config(), observed: { child?: ChildProcess } = {};
    await expect(startDingtalkManagedCore(cfg, {
      spawn: childFactory('setInterval(()=>{},1000)', observed), startupTimeoutMs: 30, shutdownTimeoutMs: 100,
    })).rejects.toThrow(/就绪超时/);
    expect(observed.child?.exitCode !== null || observed.child?.signalCode !== null).toBe(true);
  });

  it('does not create a child when canceled, external-only, or missing generation', async () => {
    const cfg = await config(), controller = new AbortController();
    controller.abort();
    const spawn = vi.fn();
    await expect(startDingtalkManagedCore(cfg, { signal: controller.signal, spawn })).rejects.toThrow(/启动已取消/);
    await expect(startDingtalkManagedCore({}, { spawn })).rejects.toThrow(DingtalkManagedCoreSettingsError);
    await expect(startManagedCore(cfg, {
      spawn, env: launchEnv(), prove: async () => {},
    })).rejects.toThrow(DingtalkManagedCoreSettingsError);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('reports unexpected exit after ready without claiming other processes', async () => {
    const cfg = await config(), onExit = vi.fn(), observed: { child?: ChildProcess } = {};
    const handle = await startDingtalkManagedCore(cfg, { spawn: childFactory(ready, observed), onExit });
    handles.push(handle);
    const exited = once(observed.child!, 'exit');
    observed.child!.kill('SIGTERM');
    await exited;
    expect(onExit).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('removes gateway credentials and inherited session/fleet authority from the real child environment', async () => {
    const cfg = await config();
    const assertion = `const forbidden=['MY_WECHAT_SECRET','BOTMUX_SESSION_ID','BOTMUX_OWNER_OPEN_ID','__OWNER_OPEN_ID','BOTS_CONFIG','SESSION_DATA_DIR','CLAUDECODE','CODEX_HOME','BOTMUX_WORKFLOW','BOTMUX_NATIVE_GATEWAY_CORE_LAUNCH']; if(forbidden.some(key=>process.env[key])) process.exit(9);`;
    const observed: { options?: SpawnOptions } = {};
    const handle = await startDingtalkManagedCore(cfg, {
      spawn: childFactory(assertion + ready, observed),
      env: {
        ...process.env, MY_WECHAT_SECRET: 'secret', BOTMUX_SESSION_ID: 'session', BOTMUX_OWNER_OPEN_ID: 'owner',
        __OWNER_OPEN_ID: 'owner', BOTS_CONFIG: '/secret', SESSION_DATA_DIR: '/fleet', CLAUDECODE: '1',
        CODEX_HOME: '/sibling', BOTMUX_WORKFLOW: '1',
      },
    });
    handles.push(handle);
    expect(observed.options?.env).toMatchObject({
      BOTMUX_CORE_SKIP_DOTENV: '1', BOTMUX_CORE_STATE_DIR: cfg.managedCore.stateDir, BOTMUX_CORE_ONLY: '1',
    });
  });

  it('passes the saved model only to its dedicated core environment', async () => {
    const cfg = await config(), observed: { options?: SpawnOptions } = {};
    const handle = await startDingtalkManagedCore({
      ...cfg, managedCore: { ...cfg.managedCore, model: 'fixture-model' },
    }, { spawn: childFactory(ready, observed) });
    handles.push(handle);
    expect(observed.options?.env?.BOTMUX_CORE_MODEL).toBe('fixture-model');
  });

  it('kills a hung owned child after a bounded graceful shutdown', async () => {
    const cfg = await config(), observed: { child?: ChildProcess } = {};
    const handle = await startDingtalkManagedCore(cfg, {
      spawn: childFactory("process.on('SIGTERM',()=>{});" + ready, observed), shutdownTimeoutMs: 30,
    });
    handles.push(handle);
    await handle.stop();
    expect(observed.child?.signalCode).toBe('SIGKILL');
  });
});
