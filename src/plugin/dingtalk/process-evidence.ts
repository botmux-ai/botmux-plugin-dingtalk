import { join } from 'node:path';
import { readDingtalkPrivateText } from '../../im/dingtalk/config/discovery.js';
import type { DingtalkRuntimeRecord } from '../../im/dingtalk/config/runtime.js';
import type { DingtalkEvidence } from '../../dashboard/dingtalk/connection-state.js';
import {
  inspectNativeGatewayProcess,
  nativeGatewayProcessRuntime,
  type NativeGatewayProcessBirth,
  type NativeGatewayProcessRuntime,
} from '../../shared/process-identity.js';

export type { NativeGatewayProcessRuntime } from '../../shared/process-identity.js';
export { nativeGatewayProcessRuntime } from '../../shared/process-identity.js';

/** Read old CLI and new plugin runner shapes for observation only. Ownership is
 * still decided by the controller generation record, never by this matcher. */
export function dingtalkGatewayCommandMatches(command: string): boolean {
  return /(?:^|[\s\\/])dingtalk(?:\s|$)/.test(command)
    || /(?:^|[\s\\/])runner\.(?:js|ts)(?:\s|$)/.test(command)
      && /(?:^|\s)gateway(?:\s|$)/.test(command);
}

export function inspectDingtalkRuntimeEvidence(
  record: DingtalkRuntimeRecord,
  runtime: NativeGatewayProcessRuntime = nativeGatewayProcessRuntime,
): DingtalkEvidence {
  return inspectNativeGatewayProcess({
    pid: record.pid,
    processStart: record.processStart,
    ...(record.pidNamespace ? { pidNamespace: record.pidNamespace } : {}),
  }, dingtalkGatewayCommandMatches, runtime, true).status;
}

interface LockHolder extends NativeGatewayProcessBirth {
  parent?: LockHolder;
}
function parseHolder(value: unknown): LockHolder | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 1
    ? { pid: value, processStart: '' } : undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (!Number.isSafeInteger(row.pid) || (row.pid as number) <= 1) return undefined;
  const procStart = typeof row.procStart === 'string' ? row.procStart
    : typeof row.processStart === 'string' ? row.processStart : '';
  const bootId = typeof row.bootId === 'string' && row.bootId ? row.bootId : undefined;
  const processStart = bootId && procStart && !procStart.includes(':') ? `${bootId}:${procStart}` : procStart;
  const parent = row.parent === undefined ? undefined : parseHolder(row.parent);
  if (row.parent !== undefined && !parent) return undefined;
  return {
    pid: row.pid as number,
    processStart,
    ...(parent ? { parent } : {}),
  };
}

function holderEvidence(holder: LockHolder, runtime: NativeGatewayProcessRuntime): DingtalkEvidence {
  const own = holder.processStart
    ? inspectNativeGatewayProcess(holder, () => true, runtime, false).status
    : runtime.pidExists(holder.pid) ? 'unverifiable' : 'stale';
  const parent = holder.parent ? holderEvidence(holder.parent, runtime) : 'stale';
  if (own === 'exact' || parent === 'exact') return 'exact';
  return own === 'unverifiable' || parent === 'unverifiable' ? 'unverifiable' : 'stale';
}

/** Observe gateway.lock without acquiring, repairing, unlinking or signalling it. */
export function observeDingtalkGatewayLock(
  botRoot: string,
  root: string,
  runtime: NativeGatewayProcessRuntime = nativeGatewayProcessRuntime,
): DingtalkEvidence {
  try {
    const raw = readDingtalkPrivateText(join(botRoot, 'gateway.lock'), root);
    if (raw === undefined) return 'stale';
    let value: unknown = JSON.parse(raw);
    if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
    const holder = parseHolder(value);
    return holder ? holderEvidence(holder, runtime) : 'unverifiable';
  } catch {
    return 'unverifiable';
  }
}
