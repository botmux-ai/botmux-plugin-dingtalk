import { EventEmitter } from 'node:events';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { dirname, join } from 'node:path';
import { writeDingtalkRuntime, type DingtalkRuntimeRecord } from '../../src/im/dingtalk/config/runtime.js';
import { readDingtalkConfiguration } from '../../src/im/dingtalk/config/store.js';
import { dingtalkConfigId } from '../../src/im/dingtalk/config/discovery.js';
import { dingtalkRestartSettingsFingerprint } from '../../src/im/dingtalk/contract/runtime-config.js';
import {
  nativeGatewayProcessRuntime,
  type NativeGatewayProcessRuntime,
} from '../../src/shared/process-identity.js';

export class FakeGatewayChild extends EventEmitter {
  static nextPid = 10_000;
  readonly pid = FakeGatewayChild.nextPid++;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  ignoreTerm = false;
  readonly signals: string[] = [];
  constructor(private readonly runtime: FakeGatewayRuntime, readonly commandLine: string) {
    super();
    runtime.live.set(this.pid, { birth: `birth-${this.pid}`, commandLine, child: this });
  }
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal);
    if (signal === 'SIGTERM' && this.ignoreTerm) return true;
    queueMicrotask(() => this.exit(null, signal));
    return true;
  }
  exit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.runtime.live.delete(this.pid);
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }
  asChildProcess(): ChildProcess { return this as unknown as ChildProcess; }
}

export class FakeGatewayRuntime implements NativeGatewayProcessRuntime {
  readonly live = new Map<number, { birth: string; commandLine: string; child: FakeGatewayChild }>();
  readIdentity(pid: number, recorded?: string): string | undefined {
    if (pid === process.pid) return nativeGatewayProcessRuntime.readIdentity(pid, recorded);
    return this.live.get(pid)?.birth;
  }
  readDescriptorIdentity(pid: number): string | undefined { return this.readIdentity(pid); }
  readCommandLine(pid: number): string | undefined {
    if (pid === process.pid) return nativeGatewayProcessRuntime.readCommandLine(pid);
    return this.live.get(pid)?.commandLine;
  }
  readPidNamespace(pid: number): string | undefined {
    if (pid === process.pid) return nativeGatewayProcessRuntime.readPidNamespace(pid);
    return this.live.has(pid) ? 'fixture-ns' : undefined;
  }
  pidExists(pid: number): boolean {
    return pid === process.pid ? nativeGatewayProcessRuntime.pidExists(pid) : this.live.has(pid);
  }
  isZombie(pid: number): boolean { return false; }
  sendSignal = (pid: number, signal: NodeJS.Signals): void => {
    const child = this.live.get(pid)?.child;
    if (!child) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    child.kill(signal);
  };
}

export function fakeGatewaySpawner(root: string, runtime = new FakeGatewayRuntime()) {
  const spawned: Array<{ child: FakeGatewayChild; args: string[]; options: SpawnOptions }> = [];
  let publishRuntime = true;
  const publish = (child: FakeGatewayChild, file: string, phase: DingtalkRuntimeRecord['phase'] = 'connected') => {
    const config = readDingtalkConfiguration(file, root).config;
    const configId = dingtalkConfigId(file);
    writeDingtalkRuntime(join(dirname(file), 'runtime.json'), {
      version: 1,
      configId,
      pid: child.pid,
      processStart: `birth-${child.pid}`,
      pidNamespace: 'fixture-ns',
      supervised: true,
      phase,
      updatedAt: new Date().toISOString(),
      settingsFingerprint: dingtalkRestartSettingsFingerprint(config),
    }, root);
  };
  const spawn = (_command: string, args: string[], options: SpawnOptions): ChildProcess => {
    const child = new FakeGatewayChild(runtime, args.join(' '));
    spawned.push({ child, args, options });
    if (publishRuntime) publish(child, args[3]!);
    return child.asChildProcess();
  };
  return {
    runtime,
    spawned,
    spawn,
    publish,
    setPublishRuntime(value: boolean) { publishRuntime = value; },
  };
}

export const noOperationHooks = { onUnconfirmed() {}, onSpawn(_pid: number) {} };
