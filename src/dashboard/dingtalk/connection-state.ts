import type { DingtalkRuntimeRecord } from '../../im/dingtalk/config/runtime.js';
import type { DingtalkConnectionDto, DingtalkRestartState } from '../../im/dingtalk/contract/dashboard-dto.js';

export interface DingtalkSandboxContext {
  inSandbox: boolean;
  hostProcessesHidden: boolean;
}

export type DingtalkEvidence = 'exact' | 'stale' | 'unverifiable';
export interface DingtalkControllerMemberRow {
  pid: number;
  processStart: string;
  status: 'online' | 'launching' | 'stopping' | 'stopped' | 'errored';
  lastExitCode?: number | null;
}
export interface DingtalkConnectionFacts {
  id: string;
  sandbox: DingtalkSandboxContext;
  desired: { status: 'ok'; value?: 'running' | 'stopped' } | { status: 'unavailable' };
  /** The plugin controller itself is live; this is not main-repository fleet evidence. */
  supervisor: 'live' | 'down' | 'unverifiable';
  member?: { row: DingtalkControllerMemberRow; process: DingtalkEvidence };
  runtime: { status: 'ok'; record?: DingtalkRuntimeRecord; process: DingtalkEvidence } | { status: 'unavailable' };
  lock: DingtalkEvidence;
  settingsFingerprint: string;
  waitingForLegacy?: boolean;
  retryScheduled?: boolean;
}
export type DingtalkStateProjection = Pick<DingtalkConnectionDto,
  'gateway' | 'connection' | 'ownership' | 'canStart' | 'canStop' | 'canRestart' |
  'restartState' | 'desired' | 'notRunning' | 'notice' | 'lastRuntimeReason' | 'message'>;

export function unknownDingtalkState(
  notice: DingtalkConnectionDto['notice'] = 'evidence_unavailable',
): DingtalkStateProjection {
  return {
    gateway: 'unknown', connection: 'unknown', ownership: 'unknown',
    canStart: false, canStop: false, canRestart: false, restartState: 'unknown', notice,
  };
}
const noActions = { canStart: false, canStop: false, canRestart: false };
function runtimeState(record: DingtalkRuntimeRecord): Pick<DingtalkStateProjection, 'gateway' | 'connection'> {
  switch (record.phase) {
    case 'connected': return { gateway: 'running', connection: 'connected' };
    case 'reconnecting': return { gateway: 'running', connection: 'reconnecting' };
    case 'starting': return { gateway: 'starting', connection: 'connecting' };
    case 'stopping': return { gateway: 'stopping', connection: 'disconnected' };
    default: return { gateway: 'starting', connection: 'unknown' };
  }
}
const runtimeReasons = new Set([
  'configuration_or_state_unavailable', 'runtime_failed', 'drain_unconfirmed', 'core_stop_unconfirmed',
]);

/** Compatibility projection over controller-owned process facts. It never reads
 * or interprets the main repository's fleet-state.json. */
export function deriveDingtalkConnectionState(f: DingtalkConnectionFacts): DingtalkStateProjection {
  if (f.sandbox.hostProcessesHidden) return unknownDingtalkState('sandbox_readonly');
  if (f.runtime.status === 'unavailable' || f.supervisor === 'unverifiable'
    || f.member?.process === 'unverifiable' || f.runtime.process === 'unverifiable') return unknownDingtalkState();
  const record = f.runtime.record;
  if (record && record.configId !== f.id) return unknownDingtalkState();
  const liveRuntime = f.runtime.process === 'exact' && record !== undefined;
  const liveMember = f.member?.process === 'exact';
  if (liveRuntime && liveMember && (record.pid !== f.member!.row.pid
    || record.processStart !== f.member!.row.processStart)) return unknownDingtalkState();
  const validConnection = liveRuntime && record.phase !== 'failed' && record.phase !== 'stopped';
  const restartState: DingtalkRestartState = validConnection && record.settingsFingerprint
    ? record.settingsFingerprint === f.settingsFingerprint ? 'none' : 'required' : 'unknown';
  const desired = f.desired.status === 'ok' ? f.desired.value : undefined;
  const diagnostic = record?.phase === 'failed' && record.reason && runtimeReasons.has(record.reason)
    ? { lastRuntimeReason: record.reason } : {};
  const legacy = f.waitingForLegacy ? { message: 'waiting_for_legacy' } : {};

  // A live runtime without the controller's exact generation is a legacy or
  // foreground owner, even when its old record says supervised=true.
  if (liveRuntime && (!record.supervised || !liveMember)) {
    return {
      ...(validConnection ? runtimeState(record) : { gateway: 'running' as const, connection: 'unknown' as const }),
      ...noActions, ownership: 'external', restartState, notice: 'external_instance', desired, ...diagnostic, ...legacy,
    };
  }
  if (liveMember) {
    return {
      ...(validConnection ? runtimeState(record) : { gateway: 'starting' as const, connection: 'unknown' as const }),
      ownership: 'fleet', restartState, desired, ...diagnostic,
      canStart: false,
      canStop: !f.sandbox.inSandbox && f.desired.status === 'ok',
      canRestart: !f.sandbox.inSandbox && desired === 'running' && f.supervisor === 'live',
      ...(f.sandbox.inSandbox ? { notice: 'sandbox_readonly' as const }
        : desired === 'stopped' ? { notice: 'stop_pending' as const }
          : !validConnection ? { notice: 'no_connection_evidence' as const } : {}),
    };
  }
  if (f.sandbox.inSandbox) return { ...unknownDingtalkState('sandbox_readonly'), ...diagnostic };
  if (f.lock === 'unverifiable') return { ...unknownDingtalkState(), ...diagnostic };
  if (f.lock === 'exact') return {
    gateway: 'running', connection: 'unknown', ownership: 'external', restartState: 'unknown',
    ...noActions, notice: 'external_instance', ...diagnostic, ...legacy,
  };
  if (f.desired.status === 'unavailable') return { ...unknownDingtalkState('desired_state_unavailable'), ...diagnostic };
  const base = {
    gateway: 'stopped' as const, connection: 'disconnected' as const,
    restartState: 'none' as const, desired, ...diagnostic,
  };
  if (desired !== 'running') return { ...base, ownership: 'none', canStart: true, canStop: false, canRestart: false };
  const row = f.member?.row;
  const cause = f.retryScheduled ? 'restarting'
    : f.supervisor === 'down' ? 'fleet_down' : !row ? 'not_in_fleet'
      : row.status === 'errored' ? 'errored' : row.status === 'launching' ? 'restarting'
        : row.status === 'stopped' ? 'stopped' : 'exited';
  return {
    ...base, ownership: 'fleet', canStart: true, canStop: !f.sandbox.inSandbox && f.retryScheduled === true,
    canRestart: f.supervisor === 'live',
    notRunning: { cause, ...(row?.lastExitCode !== undefined ? { exitCode: row.lastExitCode } : {}) },
  };
}
