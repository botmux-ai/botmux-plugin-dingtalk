// Lifecycle algorithm is delegated to the public native-gateway SDK; DingTalk
// keeps only its established names and sanitized error compatibility here.
/**
 * Which managed core belongs to which gateway generation.
 *
 * Recovery still requires the original configId, a stale gateway birth, an
 * exactly attested core-only child and a consistent same-PID core descriptor.
 * Records stay at `<botRoot>/managed-core-<configId>.json`; legacy records
 * without generationId remain readable. Unverifiable state is never signalled.
 */
import {
  NativeGatewayCoreReclaimError,
  forgetNativeGatewayCoreGeneration,
  isNativeGatewayCoreOnlyCommandLine,
  nativeGatewayCoreGenerationFile,
  readNativeGatewayCoreGeneration,
  recordNativeGatewayCoreGeneration,
  reclaimNativeGatewayCoreGeneration,
  type NativeGatewayCoreGeneration,
} from '@botmux-ai/native-gateway-sdk';
import {
  fleetProcessIdentityRuntime,
  readProcessStartIdentity,
  type FleetProcessIdentityRuntime,
} from '../../../shared/process-identity.js';

export type DingtalkCoreGeneration = NativeGatewayCoreGeneration;

export class DingtalkCoreReclaimError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DingtalkCoreReclaimError';
  }
}

function translate(error: unknown): DingtalkCoreReclaimError {
  if (error instanceof DingtalkCoreReclaimError) return error;
  const code = error instanceof NativeGatewayCoreReclaimError
    ? error.code : 'native_gateway_core_reclaim_failed';
  return new DingtalkCoreReclaimError(`钉钉 core 代次恢复未确认（${code}），保留现场并拒绝接管`);
}

export function dingtalkCoreGenerationFile(botRoot: string, configId: string): string {
  try { return nativeGatewayCoreGenerationFile(botRoot, configId); }
  catch (error) { throw translate(error); }
}

export function readDingtalkCoreGeneration(file: string): DingtalkCoreGeneration | undefined {
  try { return readNativeGatewayCoreGeneration(file); }
  catch (error) { throw translate(error); }
}

/** Compatibility wrapper for older embedders; managed-core itself uses the SDK directly. */
export function recordDingtalkCoreGeneration(input: {
  file: string;
  configId: string;
  corePid: number;
  coreBotId: string;
  port: number;
  stateDir: string;
  runtime?: FleetProcessIdentityRuntime;
}): boolean {
  try {
    return recordNativeGatewayCoreGeneration(input) !== undefined;
  } catch {
    return false;
  }
}

/** Delete only the exact currently recorded generation for this core PID. */
export function forgetDingtalkCoreGeneration(file: string, corePid: number): void {
  try {
    const record = readNativeGatewayCoreGeneration(file);
    if (!record || record.core.pid !== corePid) return;
    forgetNativeGatewayCoreGeneration(file, record);
  } catch (error) { throw translate(error); }
}

export function isDingtalkCoreCommandLine(commandLine: string): boolean {
  return isNativeGatewayCoreOnlyCommandLine(commandLine);
}

export interface ReclaimDingtalkCoreOptions {
  file: string;
  configId: string;
  graceMs: number;
  killWaitMs: number;
  signal?: AbortSignal;
  runtime?: FleetProcessIdentityRuntime;
  readStartIdentity?: (pid: number) => string | undefined;
  pollMs?: number;
  log?: (line: string) => void;
}

export async function reclaimDingtalkCoreGeneration(
  options: ReclaimDingtalkCoreOptions,
): Promise<'none' | 'stale' | 'reclaimed'> {
  const base = options.runtime ?? fleetProcessIdentityRuntime;
  const runtime = options.readStartIdentity
    ? { ...base, readDescriptorIdentity: options.readStartIdentity } : base;
  try {
    return await reclaimNativeGatewayCoreGeneration({
      file: options.file,
      configId: options.configId,
      graceMs: options.graceMs,
      killWaitMs: options.killWaitMs,
      ...(options.signal ? { signal: options.signal } : {}),
      runtime,
      ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
      log: options.log ?? (line => console.error(`[dingtalk] ${line}`)),
    });
  } catch (error) { throw translate(error); }
}

/** Kept for consumers that used the old default descriptor probe. */
export const readDingtalkCoreDescriptorIdentity = readProcessStartIdentity;
