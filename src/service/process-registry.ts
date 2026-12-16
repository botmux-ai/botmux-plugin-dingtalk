import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../shared/atomic-write.js';
import { rotateLogIfNeeded } from '../shared/log-rotate.js';
import {
  inspectNativeGatewayProcess,
  signalAttestedNativeGatewayProcess,
  type NativeGatewayProcessAttestation,
} from '../shared/process-identity.js';
import { dingtalkFleetMemberName } from '../im/dingtalk/contract/fleet-member.js';
import {
  ensureDingtalkPrivateDirectory,
  dingtalkRoot,
  readDingtalkPrivateText,
} from '../im/dingtalk/config/discovery.js';
import { readDingtalkConfiguration } from '../im/dingtalk/config/store.js';
import {
  readDingtalkDesiredStates,
  setDingtalkDesiredState,
} from '../im/dingtalk/config/fleet-desired-state.js';
import { readDingtalkRuntime, type DingtalkRuntimeRecord } from '../im/dingtalk/config/runtime.js';
import { DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE } from '../im/dingtalk/contract/fleet-member.js';
import type { DingtalkConnectionAction } from '../im/dingtalk/contract/dashboard-dto.js';
import type { RegisteredDingtalkConnection } from '../dashboard/dingtalk/config.js';
import { dingtalkRegistry } from '../dashboard/dingtalk/config.js';
import type {
  DingtalkDashboardHost,
  DingtalkHostObservation,
} from '../dashboard/dingtalk/manager.js';
import type {
  DingtalkEvidence,
} from '../dashboard/dingtalk/connection-state.js';
import type { DingtalkLifecycleHooks } from '../dashboard/dingtalk/lifecycle-cli.js';
import {
  DINGTALK_CONTROLLER_MARKER_ENV,
  type DingtalkLifecycleOutcome,
} from '../plugin/dingtalk/controller-contract.js';
import {
  inspectDingtalkRuntimeEvidence,
  nativeGatewayProcessRuntime,
  observeDingtalkGatewayLock,
  type NativeGatewayProcessRuntime,
} from '../plugin/dingtalk/process-evidence.js';

interface GatewayBirth {
  pid: number;
  processStart: string;
  pidNamespace?: string;
  commandLine: string;
}
interface ControllerState {
  version: 1;
  configId: string;
  generationId?: string;
  gateway?: GatewayBirth;
  spawnedAt?: number;
  restarts: number;
  lastExitCode?: number | null;
  lastExitSignal?: string;
  lastExitAt?: number;
  nextAttemptAt?: number;
  /** An adopted process disappeared without a trustworthy exit code. */
  requiresExplicitStart?: boolean;
}
interface OwnedChild {
  child: ChildProcess;
  generationId: string;
  attestation: NativeGatewayProcessAttestation;
}
export interface DingtalkProcessRegistryOptions {
  root?: string;
  env?: NodeJS.ProcessEnv;
  /** The built dist/service/runner.js (or an explicit test fixture). */
  runnerFile: string;
  execPath?: string;
  runtime?: NativeGatewayProcessRuntime;
  now?: () => number;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  sleep?: (ms: number) => Promise<void>;
  schedule?: (callback: () => void, delayMs: number) => () => void;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  killWaitMs?: number;
  pollMs?: number;
  initialRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  stableRunMs?: number;
}

const permanentRuntimeReasons = new Set(['configuration_or_state_unavailable']);
const success = (message: string): DingtalkLifecycleOutcome => ({ ok: true, message });
const failure = (reason: string): DingtalkLifecycleOutcome => ({
  ok: false, reason, message: '生命周期操作未确认，请检查连接状态与日志。',
});
const defaultSleep = (ms: number) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});
const defaultSchedule = (callback: () => void, delayMs: number) => {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
};

function statePath(entry: RegisteredDingtalkConnection): string {
  return join(entry.botRoot, 'controller-runtime.json');
}
function validBirth(value: unknown): value is GatewayBirth {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Number.isSafeInteger(row.pid) && (row.pid as number) > 1
    && typeof row.processStart === 'string' && !!row.processStart
    && typeof row.commandLine === 'string' && !!row.commandLine
    && (row.pidNamespace === undefined || typeof row.pidNamespace === 'string' && !!row.pidNamespace);
}
function parseState(raw: string | undefined, configId: string): ControllerState | undefined {
  if (raw === undefined) return undefined;
  const value = JSON.parse(raw) as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.version !== 1 || value.configId !== configId
    || !Number.isSafeInteger(value.restarts) || (value.restarts as number) < 0
    || (value.generationId !== undefined
      && (typeof value.generationId !== 'string' || !/^[a-f0-9]{32}$/.test(value.generationId)))
    || (value.requiresExplicitStart !== undefined && typeof value.requiresExplicitStart !== 'boolean')
    || (value.gateway !== undefined && !validBirth(value.gateway))
    || (!!value.generationId !== !!value.gateway)
    || (value.spawnedAt !== undefined && !Number.isFinite(value.spawnedAt))
    || (value.lastExitCode !== undefined && value.lastExitCode !== null && !Number.isInteger(value.lastExitCode))
    || (value.lastExitSignal !== undefined && typeof value.lastExitSignal !== 'string')
    || (value.lastExitAt !== undefined && !Number.isFinite(value.lastExitAt))
    || (value.nextAttemptAt !== undefined && !Number.isFinite(value.nextAttemptAt))) throw new Error();
  return value as unknown as ControllerState;
}

function openGatewayLogs(entry: RegisteredDingtalkConnection, root: string): { out: number; err: number } {
  const directory = join(root, 'logs');
  ensureDingtalkPrivateDirectory(directory, root);
  const base = join(directory, dingtalkFleetMemberName(entry.id));
  const files = { out: `${base}-out.log`, err: `${base}-err.log` };
  const opened: number[] = [];
  try {
    for (const file of [files.out, files.err]) {
      rotateLogIfNeeded(file);
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600
        || (process.getuid && stat.uid !== process.getuid())) {
        closeSync(fd);
        throw new Error('dingtalk_log_open_failed');
      }
      opened.push(fd);
    }
    return { out: opened[0]!, err: opened[1]! };
  } catch (error) {
    for (const fd of opened) try { closeSync(fd); } catch { /* best effort */ }
    throw error;
  }
}

/** Direct child registry and the sole source of controller-owned lifecycle state. */
export class DingtalkProcessRegistry implements DingtalkDashboardHost {
  readonly root: string;
  private readonly runtime: NativeGatewayProcessRuntime;
  private readonly children = new Map<string, OwnedChild>();
  private readonly starts = new Map<string, Promise<DingtalkLifecycleOutcome>>();
  private readonly startHooks = new Map<string, Set<DingtalkLifecycleHooks>>();
  private readonly adopted = new Map<string, string>();
  private readonly directGenerations = new Set<string>();
  private readonly stops = new Map<string, Promise<DingtalkLifecycleOutcome>>();
  private readonly stoppingGenerations = new Set<string>();
  private readonly retries = new Map<string, () => void>();
  private readonly known = new Set<string>();
  private draining = false;
  private reconciling?: Promise<void>;

  constructor(private readonly options: DingtalkProcessRegistryOptions) {
    this.root = dingtalkRoot({ ...options.env, BOTMUX_DINGTALK_ROOT: options.root ?? options.env?.BOTMUX_DINGTALK_ROOT });
    this.runtime = options.runtime ?? nativeGatewayProcessRuntime;
  }

  private now(): number { return (this.options.now ?? Date.now)(); }
  private sleep(ms: number): Promise<void> { return (this.options.sleep ?? defaultSleep)(ms); }
  private readState(entry: RegisteredDingtalkConnection): ControllerState | undefined {
    return parseState(readDingtalkPrivateText(statePath(entry), this.root), entry.id);
  }
  private writeState(entry: RegisteredDingtalkConnection, state: ControllerState): void {
    ensureDingtalkPrivateDirectory(dirname(statePath(entry)), this.root);
    atomicWriteFileSync(statePath(entry), JSON.stringify(state), {
      mode: 0o600, durable: true, followTargetSymlink: false,
    });
  }
  private inspect(state: ControllerState | undefined) {
    if (!state?.gateway || !state.generationId) return { status: 'stale' as const };
    if (this.runtime.isZombie(state.gateway.pid)) return { status: 'stale' as const };
    const inspected = inspectNativeGatewayProcess(
      state.gateway,
      command => command === state.gateway!.commandLine,
      this.runtime,
      true,
    );
    if (inspected.status === 'exact' && this.runtime.isZombie(state.gateway.pid)) return { status: 'stale' as const };
    return inspected;
  }
  private cancelRetry(id: string): void {
    this.retries.get(id)?.();
    this.retries.delete(id);
  }
  private scheduleRetry(entry: RegisteredDingtalkConnection, state: ControllerState): void {
    if (state.nextAttemptAt === undefined || this.draining || this.retries.has(entry.id)) return;
    const delay = Math.max(0, state.nextAttemptAt - this.now());
    const cancel = (this.options.schedule ?? defaultSchedule)(() => {
      if (this.retries.get(entry.id) !== cancel) return;
      this.retries.delete(entry.id);
      void this.reconcile();
    }, delay);
    this.retries.set(entry.id, cancel);
  }
  private retryDelay(restarts: number): number {
    const initial = this.options.initialRetryDelayMs ?? 2_000;
    const maximum = this.options.maxRetryDelayMs ?? 60_000;
    return Math.min(maximum, initial * 2 ** Math.min(20, Math.max(0, restarts - 1)));
  }
  private nextRetry(entry: RegisteredDingtalkConnection, previous: ControllerState | undefined): ControllerState {
    const now = this.now();
    const stable = previous?.spawnedAt !== undefined
      && now - previous.spawnedAt >= (this.options.stableRunMs ?? 300_000);
    const restarts = stable ? 1 : (previous?.restarts ?? 0) + 1;
    return {
      version: 1, configId: entry.id, restarts,
      ...(previous?.generationId ? { generationId: previous.generationId } : {}),
      ...(previous?.gateway ? { gateway: previous.gateway } : {}),
      ...(previous?.spawnedAt !== undefined ? { spawnedAt: previous.spawnedAt } : {}),
      ...(previous?.lastExitCode !== undefined ? { lastExitCode: previous.lastExitCode } : {}),
      ...(previous?.lastExitSignal ? { lastExitSignal: previous.lastExitSignal } : {}),
      ...(previous?.requiresExplicitStart ? { requiresExplicitStart: true } : {}),
      lastExitAt: now,
      nextAttemptAt: now + this.retryDelay(restarts),
    };
  }

  observe(input: {
    entry: RegisteredDingtalkConnection;
    runtime?: DingtalkRuntimeRecord;
    runtimeProcess: DingtalkEvidence;
  }): DingtalkHostObservation {
    let state: ControllerState | undefined;
    try { state = this.readState(input.entry); }
    catch {
      return {
        supervisor: 'unverifiable', lock: 'unverifiable', waitingForLegacy: false, retryScheduled: false,
      };
    }
    const inspected = this.inspect(state);
    const ownLive = inspected.status === 'exact';
    const lock = observeDingtalkGatewayLock(input.entry.botRoot, this.root, this.runtime);
    const waitingForLegacy = !ownLive && (input.runtimeProcess !== 'stale' || lock !== 'stale');
    const lastExitCode = state?.lastExitCode;
    return {
      supervisor: 'live',
      ...(state ? {
        member: {
          row: {
            pid: state.gateway?.pid ?? 0,
            processStart: state.gateway?.processStart ?? '',
            status: ownLive
              ? input.runtime?.phase === 'stopping' ? 'stopping' : 'online'
              : lastExitCode === DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE
                || input.runtime?.phase === 'failed' ? 'errored'
                : state.nextAttemptAt !== undefined ? 'launching' : 'stopped',
            ...(lastExitCode !== undefined ? { lastExitCode } : {}),
          },
          process: inspected.status,
        },
      } : {}),
      lock,
      waitingForLegacy,
      retryScheduled: state?.nextAttemptAt !== undefined,
    };
  }

  /** Start reconciliation is globally single-flight; individual connections still run in parallel. */
  reconcile(): Promise<void> {
    if (this.reconciling) return this.reconciling;
    const task = this.reconcileNow();
    this.reconciling = task;
    void task.finally(() => { if (this.reconciling === task) this.reconciling = undefined; });
    return task;
  }
  private async reconcileNow(): Promise<void> {
    if (this.draining) return;
    let registry: ReturnType<typeof dingtalkRegistry>;
    let desired: ReturnType<typeof readDingtalkDesiredStates>;
    try {
      registry = dingtalkRegistry(this.root);
      desired = readDingtalkDesiredStates(this.root);
    } catch { return; }
    const entries = new Map(registry.entries.map(entry => [entry.id, entry]));
    for (const id of entries.keys()) this.known.add(id);
    const removed = [...this.known].filter(id => !entries.has(id));
    await Promise.all(removed.map(async id => {
      this.cancelRetry(id);
      // Keep failed/unverifiable removals eligible for a later safe retry.
      if (await this.stopUnknownEntry(id)) this.known.delete(id);
    }));
    await Promise.all([...entries.values()].map(entry => this.reconcileOne(entry, desired)));
  }
  private async stopUnknownEntry(id: string): Promise<boolean> {
    const owned = this.children.get(id);
    return owned ? this.terminateDirect(id, owned) : true;
  }
  private inspectOwned(owned: OwnedChild) {
    return inspectNativeGatewayProcess(
      owned.attestation,
      command => command === owned.attestation.commandLine,
      this.runtime,
      true,
    );
  }
  /** Signal only the exact birth/cmdline captured for this direct generation. */
  private async terminateDirect(id: string, owned: OwnedChild): Promise<boolean> {
    this.stoppingGenerations.add(owned.generationId);
    try {
      const signal = (kind: NodeJS.Signals): boolean => {
        const result = signalAttestedNativeGatewayProcess(owned.attestation, kind, this.runtime);
        return result === 'signalled' || result === 'stale';
      };
      if (this.inspectOwned(owned).status === 'exact' && !signal('SIGTERM')) return false;
      const deadline = this.now() + (this.options.shutdownTimeoutMs ?? 12_000);
      while (this.inspectOwned(owned).status === 'exact' && this.now() < deadline) {
        await this.sleep(this.options.pollMs ?? 50);
      }
      if (this.inspectOwned(owned).status === 'exact' && !signal('SIGKILL')) return false;
      const killDeadline = this.now() + (this.options.killWaitMs ?? 5_000);
      while (this.inspectOwned(owned).status === 'exact' && this.now() < killDeadline) {
        await this.sleep(this.options.pollMs ?? 50);
      }
      if (this.inspectOwned(owned).status === 'unverifiable') return false;
      if (this.children.get(id) === owned) this.children.delete(id);
      return true;
    } catch { return false; }
    finally { this.stoppingGenerations.delete(owned.generationId); }
  }
  private async reconcileOne(
    entry: RegisteredDingtalkConnection,
    desired: ReturnType<typeof readDingtalkDesiredStates>,
  ): Promise<void> {
    if (this.draining || this.stops.has(entry.id)) return;
    let state: ControllerState | undefined;
    let runtime: DingtalkRuntimeRecord | undefined;
    let runtimeProcess: DingtalkEvidence = 'stale';
    try {
      state = this.readState(entry);
      runtime = readDingtalkRuntime(join(entry.botRoot, 'runtime.json'), this.root);
      if (runtime) runtimeProcess = inspectDingtalkRuntimeEvidence(runtime, this.runtime);
    } catch { return; }
    const own = this.inspect(state);
    if (state?.generationId && !this.directGenerations.has(state.generationId)) {
      // A fresh controller cannot use a direct ChildProcess exit event, even if
      // the recorded process had already exited before its first scan.
      this.adopted.set(entry.id, state.generationId);
    }
    if (desired[entry.id]?.desired === 'stopped') {
      this.cancelRetry(entry.id);
      if (own.status === 'exact') await this.stop(entry);
      return;
    }
    if (desired[entry.id]?.desired !== 'running' || own.status !== 'stale') return;
    const lock = observeDingtalkGatewayLock(entry.botRoot, this.root, this.runtime);
    if (runtimeProcess !== 'stale' || lock !== 'stale') return;
    if (own.status === 'stale' && state?.generationId && this.adopted.get(entry.id) === state.generationId) {
      this.adopted.delete(entry.id);
      const permanent = runtime?.phase === 'failed' && runtime.reason
        && permanentRuntimeReasons.has(runtime.reason);
      if (state.lastExitCode === DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE || permanent) return;
      if (state.lastExitCode === undefined && state.lastExitSignal === undefined) {
        state.requiresExplicitStart = true;
        state.lastExitAt = this.now();
        delete state.nextAttemptAt;
        try { this.writeState(entry, state); } catch { /* fail closed again next scan */ }
        return;
      }
      if (state.nextAttemptAt === undefined) {
        state = this.nextRetry(entry, state);
        try { this.writeState(entry, state); } catch { return; }
      }
    }
    if (state?.requiresExplicitStart) return;
    if (state?.lastExitCode === DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE
      || runtime?.phase === 'failed' && runtime.reason && permanentRuntimeReasons.has(runtime.reason)) return;
    if (state?.nextAttemptAt !== undefined && state.nextAttemptAt > this.now()) {
      this.scheduleRetry(entry, state);
      return;
    }
    try { await this.start(entry, undefined, false); }
    catch { /* a written retry record or the next periodic scan owns recovery */ }
  }

  runLifecycle(
    action: DingtalkConnectionAction,
    id: string,
    hooks: DingtalkLifecycleHooks,
  ): Promise<DingtalkLifecycleOutcome> {
    return this.run(action, id, hooks);
  }
  private entry(id: string): RegisteredDingtalkConnection {
    const entry = dingtalkRegistry(this.root).entries.find(candidate => candidate.id === id);
    if (!entry) throw new Error('dingtalk_connection_not_found');
    return entry;
  }
  private async run(
    action: DingtalkConnectionAction,
    id: string,
    hooks: DingtalkLifecycleHooks,
  ): Promise<DingtalkLifecycleOutcome> {
    if (this.draining) return failure('controller_draining');
    const entry = this.entry(id);
    // Validate before intent publication. Invalid configs stay visible but inert.
    readDingtalkConfiguration(entry.file, this.root);
    if (action === 'stop') {
      try { await setDingtalkDesiredState(id, 'stopped', this.root); }
      catch { return failure('stop_unconfirmed'); }
      return this.stop(entry, hooks);
    }
    if (action === 'start') {
      try { await setDingtalkDesiredState(id, 'running', this.root); }
      catch { return failure('start_unconfirmed'); }
      return this.start(entry, hooks, true);
    }
    const stopped = await this.stop(entry, hooks);
    if (!stopped.ok) return failure('stop_unconfirmed');
    try { await setDingtalkDesiredState(id, 'running', this.root); }
    catch { return failure('start_unconfirmed'); }
    return this.start(entry, hooks, true);
  }

  private notifySpawn(entry: RegisteredDingtalkConnection, pid: number): void {
    for (const hooks of this.startHooks.get(entry.id) ?? []) {
      try { hooks.onSpawn?.(pid); }
      catch { try { hooks.onUnconfirmed(); } catch { /* isolated observer */ } }
    }
  }
  private notifyUnconfirmed(entry: RegisteredDingtalkConnection): void {
    for (const hooks of this.startHooks.get(entry.id) ?? []) {
      try { hooks.onUnconfirmed(); } catch { /* isolated observer */ }
    }
  }
  private start(
    entry: RegisteredDingtalkConnection,
    hooks: DingtalkLifecycleHooks | undefined,
    explicit: boolean,
  ): Promise<DingtalkLifecycleOutcome> {
    if (hooks) {
      const subscribers = this.startHooks.get(entry.id) ?? new Set<DingtalkLifecycleHooks>();
      subscribers.add(hooks);
      this.startHooks.set(entry.id, subscribers);
    }
    const current = this.starts.get(entry.id);
    if (current) {
      // Bind a late joiner to the exact owned generation, not a future child.
      const owned = this.children.get(entry.id);
      if (hooks && owned) {
        try { hooks.onSpawn?.(owned.attestation.pid); }
        catch { try { hooks.onUnconfirmed(); } catch { /* isolated observer */ } }
      }
      return current;
    }
    const task = this.startNow(entry, explicit);
    this.starts.set(entry.id, task);
    void task.finally(() => {
      if (this.starts.get(entry.id) === task) this.starts.delete(entry.id);
      this.startHooks.delete(entry.id);
    });
    return task;
  }
  private async startNow(
    entry: RegisteredDingtalkConnection,
    explicit: boolean,
  ): Promise<DingtalkLifecycleOutcome> {
    if (this.draining) return failure('controller_draining');
    this.cancelRetry(entry.id);
    let previous: ControllerState | undefined;
    try { previous = this.readState(entry); } catch { return failure('start_unconfirmed'); }
    const existing = this.inspect(previous);
    if (existing.status === 'exact') {
      if (previous?.gateway) this.notifySpawn(entry, previous.gateway.pid);
      return success('网关进程仍在运行。');
    }
    if (existing.status === 'unverifiable') return failure('start_unconfirmed');
    let oldRuntime: DingtalkRuntimeRecord | undefined;
    try {
      oldRuntime = readDingtalkRuntime(join(entry.botRoot, 'runtime.json'), this.root);
      if (oldRuntime && inspectDingtalkRuntimeEvidence(oldRuntime, this.runtime) !== 'stale') {
        return failure('unmanaged_instance');
      }
      if (observeDingtalkGatewayLock(entry.botRoot, this.root, this.runtime) !== 'stale') {
        return failure('unmanaged_instance');
      }
    } catch { return failure('start_unconfirmed'); }
    if (!explicit && (previous?.lastExitCode === DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE
      || oldRuntime?.phase === 'failed' && oldRuntime.reason && permanentRuntimeReasons.has(oldRuntime.reason))) {
      return failure('start_unconfirmed');
    }

    let logs: { out: number; err: number };
    try { logs = openGatewayLogs(entry, this.root); }
    catch { return failure('start_unconfirmed'); }
    let child: ChildProcess;
    try {
      child = (this.options.spawn ?? spawn)(this.options.execPath ?? process.execPath, [
        this.options.runnerFile, 'gateway', '--config', entry.file,
      ], {
        cwd: dirname(entry.file),
        env: this.gatewayEnvironment(),
        shell: false,
        stdio: ['ignore', logs.out, logs.err],
      });
    } catch {
      closeSync(logs.out); closeSync(logs.err);
      return this.recordStartFailure(entry, previous);
    } finally {
      try { closeSync(logs.out); } catch { /* already closed on spawn failure */ }
      try { closeSync(logs.err); } catch { /* already closed on spawn failure */ }
    }
    const pid = child.pid;
    // Install the error observer before identity/IO can return or throw. An
    // asynchronous ENOENT has no PID and is retryable without any signal.
    child.on('error', () => { /* close/reconcile record the bounded outcome */ });
    const processStart = pid ? this.runtime.readIdentity(pid) : undefined;
    const commandLine = pid ? this.runtime.readCommandLine(pid) : undefined;
    if (!pid) return this.recordStartFailure(entry, previous);
    if (!processStart || !commandLine) {
      // A PID without complete identity is unknown, not safe to kill or replace.
      return failure('start_unconfirmed');
    }
    const generationId = randomBytes(16).toString('hex');
    const attestation: NativeGatewayProcessAttestation = {
      pid, processStart, commandLine,
      ...(this.runtime.readPidNamespace(pid) ? { pidNamespace: this.runtime.readPidNamespace(pid)! } : {}),
    };
    const state: ControllerState = {
      version: 1, configId: entry.id, generationId,
      gateway: { ...attestation, commandLine },
      spawnedAt: this.now(),
      restarts: previous?.restarts ?? 0,
    };
    const owned = { child, generationId, attestation };
    this.directGenerations.add(generationId);
    this.adopted.delete(entry.id);
    this.children.set(entry.id, owned);
    this.known.add(entry.id);
    child.once('exit', (code, signal) => {
      void this.childExited(entry, owned, code, signal);
    });
    try { this.writeState(entry, state); }
    catch {
      await this.terminateDirect(entry.id, owned);
      return failure('start_unconfirmed');
    }
    this.notifySpawn(entry, pid);

    const timeout = this.options.startupTimeoutMs ?? 60_000;
    const deadline = this.now() + timeout;
    let marked = false;
    while (this.now() < deadline) {
      if (this.draining) {
        await this.stop(entry);
        return failure('controller_draining');
      }
      if (this.children.get(entry.id) !== owned || this.inspect(this.readState(entry)).status !== 'exact') {
        const latest = this.readState(entry);
        return latest?.lastExitCode === DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE
          ? failure('configuration_or_state_unavailable') : failure('start_unconfirmed');
      }
      try {
        const runtime = readDingtalkRuntime(join(entry.botRoot, 'runtime.json'), this.root);
        if (runtime?.configId === entry.id && runtime.pid === pid && runtime.processStart === processStart
          && ['starting', 'connected', 'reconnecting'].includes(runtime.phase)) {
          return success('网关进程已启动并写入运行状态。');
        }
      } catch { /* keep observing until the bounded deadline */ }
      if (!marked && timeout > 0 && this.now() + (this.options.pollMs ?? 50) >= deadline) {
        marked = true;
        this.notifyUnconfirmed(entry);
      }
      await this.sleep(this.options.pollMs ?? 50);
    }
    this.notifyUnconfirmed(entry);
    return failure('start_unconfirmed');
  }
  private async recordStartFailure(
    entry: RegisteredDingtalkConnection,
    previous: ControllerState | undefined,
  ): Promise<DingtalkLifecycleOutcome> {
    try {
      const next = this.nextRetry(entry, previous);
      next.lastExitCode = 1;
      if (next.requiresExplicitStart) delete next.nextAttemptAt;
      this.writeState(entry, next);
      if (!next.requiresExplicitStart) this.scheduleRetry(entry, next);
    } catch { /* no unrecorded automatic retry */ }
    return failure('cli_unavailable');
  }
  private async childExited(
    entry: RegisteredDingtalkConnection,
    owned: OwnedChild,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    if (this.children.get(entry.id) !== owned) return;
    this.children.delete(entry.id);
    let state: ControllerState | undefined;
    try {
      state = this.readState(entry);
      if (state?.generationId !== owned.generationId) return;
      state.lastExitCode = code;
      state.lastExitAt = this.now();
      if (signal) state.lastExitSignal = signal;
      delete state.nextAttemptAt;
      if (code !== DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE
        && !this.stoppingGenerations.has(owned.generationId) && !this.draining) {
        state = this.nextRetry(entry, state);
      }
      this.writeState(entry, state);
    } catch { return; }
    if (!this.draining && !this.stops.has(entry.id)) {
      if (state.nextAttemptAt !== undefined) this.scheduleRetry(entry, state);
      else if (code === DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE) this.cancelRetry(entry.id);
      else void this.reconcile();
    }
  }

  private gatewayEnvironment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...(this.options.env ?? process.env) };
    for (const key of Object.keys(env)) {
      if (key.startsWith('BOTMUX_PLUGIN_') || key === 'PORT'
        || key === 'BOTMUX_DINGTALK_ROOT' || key === DINGTALK_CONTROLLER_MARKER_ENV) delete env[key];
    }
    env.BOTMUX_DINGTALK_ROOT = this.root;
    env.BOTMUX_DINGTALK_FLEET_MEMBER = '1';
    env[DINGTALK_CONTROLLER_MARKER_ENV] = '1';
    return env;
  }

  private stop(
    entry: RegisteredDingtalkConnection,
    hooks?: DingtalkLifecycleHooks,
  ): Promise<DingtalkLifecycleOutcome> {
    const current = this.stops.get(entry.id);
    if (current) return current;
    const task = this.stopNow(entry, hooks);
    this.stops.set(entry.id, task);
    void task.finally(() => { if (this.stops.get(entry.id) === task) this.stops.delete(entry.id); });
    return task;
  }
  private async stopNow(
    entry: RegisteredDingtalkConnection,
    hooks?: DingtalkLifecycleHooks,
  ): Promise<DingtalkLifecycleOutcome> {
    this.cancelRetry(entry.id);
    let state: ControllerState | undefined;
    try { state = this.readState(entry); } catch { return failure('stop_unconfirmed'); }
    if (!state?.gateway || !state.generationId) return success('连接已停止。');
    const inspected = this.inspect(state);
    if (inspected.status === 'stale') return success('连接已停止。');
    if (inspected.status !== 'exact') { hooks?.onUnconfirmed(); return failure('stop_unconfirmed'); }
    const generationId = state.generationId;
    this.stoppingGenerations.add(generationId);
    try {
      try { hooks?.onSpawn?.(state.gateway.pid); } catch { hooks?.onUnconfirmed(); }
      const signal = (kind: NodeJS.Signals): boolean => {
        const result = signalAttestedNativeGatewayProcess(inspected.attestation, kind, this.runtime);
        return result === 'signalled' || result === 'stale';
      };
      if (!signal('SIGTERM')) { hooks?.onUnconfirmed(); return failure('stop_unconfirmed'); }
      const grace = this.options.shutdownTimeoutMs ?? 12_000;
      const deadline = this.now() + grace;
      while (this.inspect(this.readState(entry)).status === 'exact' && this.now() < deadline) {
        await this.sleep(this.options.pollMs ?? 50);
      }
      if (this.inspect(this.readState(entry)).status === 'exact') {
        if (!signal('SIGKILL')) { hooks?.onUnconfirmed(); return failure('stop_unconfirmed'); }
      }
      const killDeadline = this.now() + (this.options.killWaitMs ?? 5_000);
      while (this.inspect(this.readState(entry)).status === 'exact' && this.now() < killDeadline) {
        await this.sleep(this.options.pollMs ?? 50);
      }
      const final = this.inspect(this.readState(entry));
      if (final.status === 'exact') { hooks?.onUnconfirmed(); return failure('stop_unconfirmed'); }
      if (final.status === 'unverifiable') { hooks?.onUnconfirmed(); return failure('stop_unconfirmed'); }
      try {
        const latest = this.readState(entry);
        if (latest?.generationId === generationId) {
          delete latest.nextAttemptAt;
          latest.lastExitAt ??= this.now();
          this.writeState(entry, latest);
        }
      } catch { hooks?.onUnconfirmed(); return failure('stop_unconfirmed'); }
      return success('网关进程已停止。');
    } finally { this.stoppingGenerations.delete(generationId); }
  }

  private drainTask?: Promise<void>;
  /** Stop every owned generation without changing operator desired state. */
  drain(): Promise<void> {
    if (this.drainTask) return this.drainTask;
    this.drainTask = this.drainNow();
    return this.drainTask;
  }
  private async drainNow(): Promise<void> {
    this.draining = true;
    for (const cancel of this.retries.values()) cancel();
    this.retries.clear();
    await Promise.allSettled([...this.starts.values()]);
    let entries: RegisteredDingtalkConnection[] = [];
    try { entries = dingtalkRegistry(this.root).entries; } catch { /* direct children below still drain */ }
    const results: PromiseSettledResult<DingtalkLifecycleOutcome | boolean>[] = [];
    results.push(...await Promise.allSettled(entries.map(entry => this.stop(entry))));
    // Registry damage must not strand a child spawned by this process.
    const direct = [...this.children.entries()];
    results.push(...await Promise.allSettled(direct.map(async ([id, owned]) => {
      if (this.children.get(id) !== owned) return true;
      return this.terminateDirect(id, owned);
    })));
    results.push(...await Promise.allSettled([...this.stops.values()]));
    if (results.some(result => result.status === 'rejected'
      || result.status === 'fulfilled' && (result.value === false
        || typeof result.value === 'object' && result.value.ok === false))) {
      throw new Error('dingtalk_drain_unconfirmed');
    }
  }
}
