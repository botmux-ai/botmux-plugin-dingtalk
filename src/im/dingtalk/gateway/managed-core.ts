// Dedicated-core lifecycle is provided by @botmux-ai/native-gateway-sdk.
// This module deliberately retains only DingTalk's public handle/error shape.
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { closeSync } from 'node:fs';
import {
  NativeGatewayCoreClient,
  NativeGatewayCoreIdentityError,
  NativeGatewayCoreReclaimError,
  NativeGatewayCoreUnavailableError,
  NativeGatewayManagedCoreSettingsError,
  nativeGatewayCoreLaunchFromEnv,
  startNativeGatewayManagedCore,
  type NativeGatewayCoreLaunch,
  type NativeGatewayCoreProofInput,
  type NativeGatewaySourceIdentity,
} from '@botmux-ai/native-gateway-sdk';
import { openRotatedAppendLog } from '../../../shared/log-rotate.js';
import type { FleetProcessIdentityRuntime } from '../../../shared/process-identity.js';
import { dingtalkNativeCoreSettings, type DingtalkManagedCoreConfig } from '../config/managed-core-env.js';
import {
  DINGTALK_MANAGED_CORE_KILL_WAIT_MS,
  DINGTALK_MANAGED_CORE_STOP_GRACE_MS,
} from '../config/gateway-budgets.js';
import { DingtalkCoreReclaimError } from './core-generation.js';
export type { DingtalkManagedCoreConfig } from '../config/managed-core-env.js';

export interface DingtalkManagedCoreHandle {
  stop(): Promise<void>;
  readonly pid: number;
  /** Fresh per start; memory/wire only, never logged or persisted. */
  readonly credential: string;
  readonly url?: string;
  /** Present when the default authenticated proof hook was used. */
  readonly coreClient?: NativeGatewayCoreClient;
  readonly identity?: NativeGatewaySourceIdentity;
}

export interface DingtalkManagedCoreOptions {
  onExit?: (code: number | null) => void;
  signal?: AbortSignal;
  /** Test/embedding seam; production uses node:child_process.spawn directly. */
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  /** Gateway environment and the sole source of BOTMUX_NATIVE_GATEWAY_CORE_LAUNCH. */
  env?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  killWaitMs?: number;
  proofTimeoutMs?: number;
  /** Mandatory recovery journal; the caller holds the instance lock throughout. */
  generation?: { file: string; configId: string; runtime?: FleetProcessIdentityRuntime };
  /** Caller-owned paths are opened/rotated here and closed after child exit. */
  logFiles?: { out: string; err: string };
  /** Isolated lifecycle tests may inject proof; production defaults to SDK client proof. */
  prove?: (input: NativeGatewayCoreProofInput) => Promise<void>;
  portProbe?: (port: number) => Promise<void>;
}

export class DingtalkManagedCoreSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DingtalkManagedCoreSettingsError';
  }
}

/** Resolve only the host-supplied direct-spawn descriptor; never plugin __dirname. */
export function resolveDingtalkCoreEntry(env: NodeJS.ProcessEnv = process.env): NativeGatewayCoreLaunch {
  const launch = nativeGatewayCoreLaunchFromEnv(env);
  if (!launch) throw new DingtalkManagedCoreSettingsError('缺少 BOTMUX_NATIVE_GATEWAY_CORE_LAUNCH 启动描述');
  return launch;
}

function openCoreLogs(logFiles: DingtalkManagedCoreOptions['logFiles']): { out?: number; err?: number } {
  if (!logFiles) return {};
  let out: number | undefined;
  try {
    out = openRotatedAppendLog(logFiles.out);
    const err = openRotatedAppendLog(logFiles.err);
    return { out, err };
  } catch {
    if (out !== undefined) {
      try { closeSync(out); } catch { /* best effort */ }
    }
    console.error('[dingtalk] 无法打开钉钉 core 日志文件，core 输出将被丢弃');
    return {};
  }
}

function translateStartError(error: unknown): Error {
  if (error instanceof DingtalkManagedCoreSettingsError || error instanceof DingtalkCoreReclaimError) return error;
  if (error instanceof NativeGatewayManagedCoreSettingsError) {
    return new DingtalkManagedCoreSettingsError(`托管钉钉 core 配置无效（${error.code}）`);
  }
  if (error instanceof NativeGatewayCoreReclaimError) {
    return new DingtalkCoreReclaimError(`钉钉 core 代次恢复未确认（${error.code}），保留现场并拒绝接管`);
  }
  if (error instanceof NativeGatewayCoreIdentityError || error instanceof NativeGatewayCoreUnavailableError) {
    return new Error('dingtalk_core_identity_unconfirmed');
  }
  if (error instanceof AggregateError && error.errors.length) return translateStartError(error.errors[0]);
  const code = error instanceof Error ? error.message : String(error);
  const messages: Record<string, string> = {
    native_gateway_core_port_unavailable: '钉钉 core 端口已占用或不可用',
    native_gateway_core_exited_before_ready: '钉钉 core 在就绪前退出',
    native_gateway_core_ready_timeout: '钉钉 core 就绪超时',
    native_gateway_core_start_aborted: '钉钉 core 启动已取消',
    native_gateway_core_stop_timeout: '钉钉 core 子进程未能退出',
    native_gateway_core_generation_not_recorded: '无法持久记录钉钉 core 的进程身份',
    native_gateway_core_child_error: '无法启动或停止钉钉 core 子进程',
    native_gateway_core_stdout_line_too_long: '钉钉 core 就绪输出无效',
    invalid_native_gateway_core_launch: '钉钉 core 启动描述无效',
  };
  return new Error(messages[code] ?? code);
}

/** Owns only the descriptor-created child. External coreUrl services never enter here. */
export async function startDingtalkManagedCore(
  config: DingtalkManagedCoreConfig,
  options: DingtalkManagedCoreOptions = {},
): Promise<DingtalkManagedCoreHandle> {
  let settings: ReturnType<typeof dingtalkNativeCoreSettings>;
  try { settings = dingtalkNativeCoreSettings(config); }
  catch (error) { throw translateStartError(error); }
  if (!options.generation) throw new DingtalkManagedCoreSettingsError('缺少钉钉 core 代次记录配置');
  const launch = resolveDingtalkCoreEntry(options.env ?? process.env);
  const logs = openCoreLogs(options.logFiles);
  let logsClosed = false;
  const closeLogs = () => {
    if (logsClosed) return;
    logsClosed = true;
    for (const fd of [logs.out, logs.err]) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* descriptor may already be closed */ }
      }
    }
  };
  let coreClient: NativeGatewayCoreClient | undefined;
  let identity: NativeGatewaySourceIdentity | undefined;
  try {
    const handle = await startNativeGatewayManagedCore(settings, launch, {
      ...(options.onExit ? {
        onExit: (code: number | null) => { closeLogs(); options.onExit!(code); },
      } : { onExit: () => closeLogs() }),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.spawn ? { spawn: options.spawn } : {}),
      ...(options.env ? { env: options.env } : {}),
      secretEnv: config.secretEnv ? [config.secretEnv] : [],
      ...(options.startupTimeoutMs !== undefined ? { startupTimeoutMs: options.startupTimeoutMs } : {}),
      shutdownTimeoutMs: options.shutdownTimeoutMs ?? DINGTALK_MANAGED_CORE_STOP_GRACE_MS,
      killWaitMs: options.killWaitMs ?? DINGTALK_MANAGED_CORE_KILL_WAIT_MS,
      ...(options.proofTimeoutMs !== undefined ? { proofTimeoutMs: options.proofTimeoutMs } : {}),
      generation: {
        file: options.generation.file,
        configId: options.generation.configId,
        ...(options.generation.runtime ? { runtime: options.generation.runtime } : {}),
      },
      ...(logs.out !== undefined || logs.err !== undefined ? {
        logFds: { ...(logs.out !== undefined ? { out: logs.out } : {}), ...(logs.err !== undefined ? { err: logs.err } : {}) },
      } : {}),
      ...(options.portProbe ? { portProbe: options.portProbe } : {}),
      prove: options.prove ?? (async input => {
        coreClient = new NativeGatewayCoreClient({
          url: input.url,
          credential: input.credential,
          expectedPid: input.pid,
          expectedBotId: input.botId,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        identity = await coreClient.prove();
      }),
    });
    // stderr was inherited by the child; the parent no longer needs its copy.
    if (logs.err !== undefined) {
      try { closeSync(logs.err); } catch { /* best effort */ }
      logs.err = undefined;
    }
    return {
      pid: handle.pid,
      credential: handle.credential,
      url: handle.url,
      ...(coreClient ? { coreClient } : {}),
      ...(identity ? { identity } : {}),
      stop: async () => {
        try { await handle.stop(); }
        catch (error) { throw translateStartError(error); }
        finally { closeLogs(); }
      },
    };
  } catch (error) {
    closeLogs();
    throw translateStartError(error);
  }
}
