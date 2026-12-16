import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type {
  DingtalkConnectionAction,
  DingtalkConnectionDto,
  DingtalkOperationDto,
} from '../../im/dingtalk/contract/dashboard-dto.js';
import type { DingtalkRuntimeRecord } from '../../im/dingtalk/config/runtime.js';
import { readDingtalkDesiredStates } from '../../im/dingtalk/config/fleet-desired-state.js';
import { readDingtalkConfiguration } from '../../im/dingtalk/config/store.js';
import { readDingtalkRuntime } from '../../im/dingtalk/config/runtime.js';
import {
  acquireDingtalkOperationLease,
  attachDingtalkOperationLeaseChild,
  dingtalkOperationLeasePath,
  observeDingtalkOperationLease,
  releaseDingtalkOperationLease,
  updateDingtalkOperationLease,
} from '../../im/dingtalk/config/operation-lease.js';
import { dingtalkRestartSettingsFingerprint } from '../../im/dingtalk/contract/runtime-config.js';
import {
  inspectDingtalkRuntimeEvidence,
  nativeGatewayProcessRuntime,
  observeDingtalkGatewayLock,
  type NativeGatewayProcessRuntime,
} from '../../plugin/dingtalk/process-evidence.js';
import {
  deriveDingtalkConnectionState,
  unknownDingtalkState,
  type DingtalkControllerMemberRow,
  type DingtalkEvidence,
  type DingtalkSandboxContext,
} from './connection-state.js';
import { dingtalkError, dingtalkRegistry, type RegisteredDingtalkConnection } from './config.js';
import type {
  DingtalkLifecycleHooks,
  DingtalkLifecycleOutcome,
} from './lifecycle-cli.js';

export interface DingtalkHostObservation {
  supervisor: 'live' | 'down' | 'unverifiable';
  member?: { row: DingtalkControllerMemberRow; process: DingtalkEvidence };
  lock: DingtalkEvidence;
  waitingForLegacy: boolean;
  retryScheduled: boolean;
}
export interface DingtalkDashboardHost {
  inspectRuntime?(record: DingtalkRuntimeRecord, entry: RegisteredDingtalkConnection): DingtalkEvidence;
  observe(input: {
    entry: RegisteredDingtalkConnection;
    runtime?: DingtalkRuntimeRecord;
    runtimeProcess: DingtalkEvidence;
  }): DingtalkHostObservation;
}
export interface DingtalkDashboardManagerOptions {
  root?: string;
  sandbox?: () => DingtalkSandboxContext;
  runtime?: NativeGatewayProcessRuntime;
  host?: DingtalkDashboardHost;
  now?: () => number;
  releaseLease?: typeof releaseDingtalkOperationLease;
  runLifecycle?: (
    action: DingtalkConnectionAction,
    id: string,
    hooks: DingtalkLifecycleHooks,
    root: string,
  ) => Promise<DingtalkLifecycleOutcome>;
}
interface Failure extends NonNullable<DingtalkConnectionDto['lastFailure']> {
  fingerprint?: string;
  configFingerprint?: string;
}
interface PendingRelease {
  leaseId: string;
  operation: DingtalkOperationDto;
}
function fingerprint(row: DingtalkConnectionDto): string {
  const { operation: _operation, lastFailure: _failure, ...state } = row;
  return JSON.stringify(state);
}
function configFingerprint(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}
function evidenceUnavailable(row: DingtalkConnectionDto): boolean {
  return row.gateway === 'unknown';
}
const defaultSandbox = (): DingtalkSandboxContext => ({ inSandbox: false, hostProcessesHidden: false });
const unavailableOutcome = (): DingtalkLifecycleOutcome => ({
  ok: false, reason: 'controller_unavailable', message: '生命周期控制器不可用。',
});

export class DingtalkDashboardManager {
  private readonly operations = new Map<string, DingtalkOperationDto>();
  private readonly completions = new Map<string, Promise<DingtalkLifecycleOutcome>>();
  private readonly failures = new Map<string, Failure>();
  private readonly configRevisions = new Map<string, string>();
  private readonly pendingReleases = new Map<string, PendingRelease>();
  constructor(private readonly options: DingtalkDashboardManagerOptions = {}) {}
  private context(): DingtalkSandboxContext { return (this.options.sandbox ?? defaultSandbox)(); }
  private now(): number { return (this.options.now ?? Date.now)(); }
  private runtime(): NativeGatewayProcessRuntime { return this.options.runtime ?? nativeGatewayProcessRuntime; }
  private releaseLease(file: string, leaseId: string, root: string): boolean {
    return (this.options.releaseLease ?? releaseDingtalkOperationLease)(file, leaseId, root);
  }

  private rows(): DingtalkConnectionDto[] {
    const { root, entries } = dingtalkRegistry(this.options.root);
    if (!entries.length) return [];
    const sandbox = this.context();
    let desired: ReturnType<typeof readDingtalkDesiredStates> | undefined;
    try { desired = readDingtalkDesiredStates(root); } catch { /* invalid intent remains unknown */ }
    return entries.map(entry => {
      let config;
      try {
        const snapshot = readDingtalkConfiguration(entry.file, root);
        config = snapshot.config;
        this.configRevisions.set(entry.id, configFingerprint(snapshot.raw));
      } catch {
        this.configRevisions.delete(entry.id);
        /* diagnostic row */
      }
      let row: DingtalkConnectionDto = {
        id: entry.id, label: config?.displayName ?? 'DingTalk',
        clientIdHint: config ? `…${config.clientId.slice(-6)}` : '—',
        allowedUserCount: config?.allowedUsers.length ?? 0, adminCount: config?.admins.length ?? 0,
        configuration: config ? 'ready' : 'invalid', ...unknownDingtalkState(),
      };
      if (config && sandbox.hostProcessesHidden) row = { ...row, ...unknownDingtalkState('sandbox_readonly') };
      else if (config) {
        let runtime: { status: 'ok'; record?: DingtalkRuntimeRecord; process: DingtalkEvidence } | { status: 'unavailable' };
        try {
          const record = readDingtalkRuntime(joinRuntimePath(entry), root);
          const process = record
            ? this.options.host?.inspectRuntime
              ? this.options.host.inspectRuntime(record, entry)
              : inspectDingtalkRuntimeEvidence(record, this.runtime())
            : 'stale';
          runtime = { status: 'ok', record, process };
        } catch { runtime = { status: 'unavailable' }; }
        let observed: DingtalkHostObservation;
        try {
          observed = this.options.host?.observe({
            entry,
            runtime: runtime.status === 'ok' ? runtime.record : undefined,
            runtimeProcess: runtime.status === 'ok' ? runtime.process : 'unverifiable',
          }) ?? {
            supervisor: 'down',
            lock: observeDingtalkGatewayLock(entry.botRoot, root, this.runtime()),
            waitingForLegacy: runtime.status === 'ok' && runtime.process !== 'stale',
            retryScheduled: false,
          };
        } catch {
          observed = {
            supervisor: 'unverifiable', lock: 'unverifiable', waitingForLegacy: false, retryScheduled: false,
          };
        }
        row = {
          ...row,
          ...deriveDingtalkConnectionState({
            id: entry.id, sandbox,
            supervisor: observed.supervisor,
            member: observed.member,
            runtime,
            lock: observed.lock,
            desired: desired ? { status: 'ok', value: desired[entry.id]?.desired } : { status: 'unavailable' },
            settingsFingerprint: dingtalkRestartSettingsFingerprint(config),
            waitingForLegacy: observed.waitingForLegacy,
            retryScheduled: observed.retryScheduled,
          }),
        };
      }
      if (sandbox.inSandbox) row = { ...row, notice: 'sandbox_readonly', canStart: false, canStop: false, canRestart: false };
      const failure = this.failures.get(entry.id);
      if (failure) {
        if (failure.reason === 'fleet_down' && row.notRunning?.cause === 'fleet_down') {
          this.failures.delete(entry.id);
        } else if (failure.fingerprint === undefined) {
          if (evidenceUnavailable(row)) {
            // Unknown evidence cannot establish or invalidate a baseline.
          } else if (failure.configFingerprint !== undefined
            && this.configRevisions.has(entry.id)
            && failure.configFingerprint !== this.configRevisions.get(entry.id)) {
            this.failures.delete(entry.id);
          } else failure.fingerprint = fingerprint(row);
        } else if (!evidenceUnavailable(row) && failure.fingerprint !== fingerprint(row)) {
          this.failures.delete(entry.id);
        }
      }
      const shown = this.failures.get(entry.id);
      if (shown) {
        const { fingerprint: _fingerprint, configFingerprint: _cfg, ...view } = shown;
        row.lastFailure = view;
      }
      const operation = this.operations.get(entry.id);
      if (operation) row = {
        ...row, operation: { ...operation }, canStart: false, canStop: false, canRestart: false,
      };
      else if (!sandbox.hostProcessesHidden) {
        const pending = this.pendingReleases.get(entry.id);
        const observed = observeDingtalkOperationLease(
          dingtalkOperationLeasePath(entry.botRoot), root, this.runtime(),
        );
        let settledOperation: DingtalkOperationDto | undefined;
        let releasedPending = false;
        if (pending) {
          let safelyReleased = observed.status === 'absent'
            || !!observed.record && observed.record.leaseId !== pending.leaseId;
          // The business operation has already settled. Only retry deletion of
          // the same lease; never replay the lifecycle action itself.
          if (!safelyReleased && observed.status !== 'absent' && observed.record?.leaseId === pending.leaseId
            && (observed.status === 'active' || observed.status === 'stale')) {
            safelyReleased = this.releaseLease(
              dingtalkOperationLeasePath(entry.botRoot), pending.leaseId, root,
            );
          }
          if (safelyReleased) {
            this.pendingReleases.delete(entry.id);
            releasedPending = true;
          } else settledOperation = { ...pending.operation, state: 'unconfirmed' };
        }
        if (settledOperation) row = {
          ...row, operation: settledOperation, canStart: false, canStop: false, canRestart: false,
        };
        else if (!releasedPending && observed.status === 'active') row = {
          ...row, operation: { ...observed.operation }, canStart: false, canStop: false, canRestart: false,
        };
        else if (!releasedPending && observed.status === 'unverifiable') {
          const fallbackOp = observed.record ? {
            action: observed.record.action, startedAt: observed.record.startedAt,
            state: 'unconfirmed' as const,
            timedOutAt: observed.record.timedOutAt ?? observed.record.startedAt,
          } : undefined;
          row = {
            ...row,
            ...(fallbackOp ? { operation: fallbackOp } : { notice: row.notice ?? 'evidence_unavailable' }),
            canStart: false, canStop: false, canRestart: false,
          };
        }
      }
      return row;
    });
  }
  list(): DingtalkConnectionDto[] { return this.rows(); }
  connection(id: string): DingtalkConnectionDto | undefined { return this.rows().find(row => row.id === id); }

  /** Synchronous admission before any await/spawn. */
  begin(action: DingtalkConnectionAction, id: string): DingtalkConnectionDto {
    if (this.context().inSandbox) return dingtalkError(409, 'dingtalk_host_required');
    if (this.operations.has(id)) return dingtalkError(409, 'dingtalk_operation_in_progress');
    const registry = dingtalkRegistry(this.options.root);
    const entry = registry.entries.find(item => item.id === id);
    const row = this.connection(id);
    if (!row || !entry) return dingtalkError(404, 'dingtalk_connection_not_found');
    if (row.configuration !== 'ready') return dingtalkError(409, 'dingtalk_configuration_invalid');
    const root = registry.root;
    const processes = this.runtime();
    const leaseFile = dingtalkOperationLeasePath(entry.botRoot);
    const existingLease = observeDingtalkOperationLease(leaseFile, root, processes);
    if (row.operation || existingLease.status === 'active' || existingLease.status === 'unverifiable') {
      return dingtalkError(409, 'dingtalk_operation_in_progress');
    }
    const joinAutomaticStart = action === 'start' && row.desired === 'running'
      && row.ownership === 'fleet' && (row.gateway === 'running' || row.gateway === 'starting')
      && !row.operation;
    const allowed = action === 'start' ? row.canStart || joinAutomaticStart
      : action === 'stop' ? row.canStop : row.canRestart;
    if (!allowed) return dingtalkError(409, 'dingtalk_gateway_not_owned_or_unknown');
    const startedAt = this.now();
    let leaseId: string;
    try {
      const acquired = acquireDingtalkOperationLease({
        file: leaseFile, root, configId: id, action, startedAt, runtime: processes,
      });
      if (!acquired.acquired) return dingtalkError(409, 'dingtalk_operation_in_progress');
      leaseId = acquired.record.leaseId;
    } catch { return dingtalkError(409, 'dingtalk_operation_in_progress'); }
    const beforeConfig = this.configRevisions.get(id);
    const op: DingtalkOperationDto = { action, startedAt, state: 'running' };
    this.operations.set(id, op);
    this.failures.delete(id);
    const hooks: DingtalkLifecycleHooks = {
      onSpawn: pid => {
        if (this.operations.get(id) !== op) return;
        let bound = false;
        try { bound = attachDingtalkOperationLeaseChild(leaseFile, leaseId, pid, root, processes, this.now()); }
        catch { bound = false; }
        if (!bound) { op.state = 'unconfirmed'; op.timedOutAt ??= this.now(); }
      },
      onUnconfirmed: () => {
        if (this.operations.get(id) !== op) return;
        op.state = 'unconfirmed'; op.timedOutAt ??= this.now();
        try {
          updateDingtalkOperationLease(leaseFile, leaseId, current => ({
            ...current, state: 'unconfirmed', timedOutAt: op.timedOutAt,
          }), root);
        } catch { /* retain in-memory slot and persistent lease */ }
      },
    };
    const settled = (async () => {
      let outcome: DingtalkLifecycleOutcome;
      try {
        outcome = await (this.options.runLifecycle
          ? this.options.runLifecycle(action, id, hooks, root) : unavailableOutcome());
      } catch { outcome = unavailableOutcome(); }
      if (this.operations.get(id) !== op) return outcome;
      if (!this.releaseLease(leaseFile, leaseId, root)) {
        op.state = 'unconfirmed'; op.timedOutAt ??= this.now();
        this.operations.delete(id);
        this.pendingReleases.set(id, { leaseId, operation: { ...op } });
        return { ok: false, reason: 'unconfirmed', message: '生命周期租约未确认释放。' };
      }
      this.pendingReleases.delete(id);
      this.operations.delete(id);
      if (!outcome.ok) {
        let current: DingtalkConnectionDto | undefined;
        try { current = this.connection(id); } catch { /* preserve failure until readable */ }
        if (outcome.reason === 'fleet_down' && current?.notRunning?.cause === 'fleet_down') return outcome;
        this.failures.set(id, {
          action, reason: outcome.reason ?? 'controller_unavailable',
          message: '生命周期操作未确认，请检查连接状态与日志。', at: this.now(),
          fingerprint: current && !evidenceUnavailable(current)
            ? fingerprint(current) : undefined, configFingerprint: beforeConfig,
        });
      }
      return outcome;
    })();
    this.completions.set(id, settled);
    void settled.finally(() => { if (this.completions.get(id) === settled) this.completions.delete(id); });
    void settled.catch(() => hooks.onUnconfirmed());
    const { lastFailure: _cleared, ...cleanRow } = row;
    return { ...cleanRow, operation: { ...op }, canStart: false, canStop: false, canRestart: false };
  }

  async perform(action: DingtalkConnectionAction, id: string): Promise<{
    connection: DingtalkConnectionDto;
    result: DingtalkLifecycleOutcome;
  }> {
    const accepted = this.begin(action, id);
    const completion = this.completions.get(id);
    const result = completion ? await completion : unavailableOutcome();
    let connection: DingtalkConnectionDto;
    try { connection = this.connection(id) ?? accepted; }
    catch {
      const { operation: _operation, lastFailure: _failure, ...identity } = accepted;
      connection = { ...identity, ...unknownDingtalkState() };
    }
    return { connection, result };
  }
}

function joinRuntimePath(entry: RegisteredDingtalkConnection): string {
  return join(entry.botRoot, 'runtime.json');
}
