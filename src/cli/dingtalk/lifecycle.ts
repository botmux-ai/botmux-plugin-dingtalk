import { dirname, join } from 'node:path';
import { listDingtalkFleetConnections } from '../../im/dingtalk/config/fleet-members.js';
import { canonicalDingtalkPath, dingtalkRoot } from '../../im/dingtalk/config/discovery.js';
import { setDingtalkDesiredState } from '../../im/dingtalk/config/fleet-desired-state.js';
import { readDingtalkRuntime, inspectDingtalkRuntime } from '../../im/dingtalk/config/runtime.js';
import {
  DingtalkControllerRequestError,
  type DingtalkControllerClient,
} from '../../plugin/dingtalk/controller-contract.js';
import { createDingtalkControllerClientFromDisk } from '../../plugin/dingtalk/controller-descriptor.js';
import { dingtalkLifecycleObservationBudget } from '../../dashboard/dingtalk/lifecycle-cli.js';

export type DingtalkLifecycleReason =
  | 'not_found' | 'unmanaged_instance' | 'fleet_down'
  | 'stop_unconfirmed' | 'start_unconfirmed' | 'unconfirmed';
export type DingtalkLifecycleDeps = Pick<DingtalkControllerClient, 'action'> & {
  inspectRuntime?: typeof inspectDingtalkRuntime;
};

export interface DingtalkLifecycleResult {
  ok: boolean;
  message: string;
  member?: string;
  reason?: DingtalkLifecycleReason;
}

const REASONS = new Set<DingtalkLifecycleReason>([
  'not_found', 'unmanaged_instance', 'fleet_down', 'stop_unconfirmed', 'start_unconfirmed', 'unconfirmed',
]);

export function productionDingtalkLifecycleDeps(
  root: string,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): DingtalkLifecycleDeps {
  return {
    action: async (id, action) => {
      // The controller may accept a request and never answer. Preserve the
      // legacy per-stage deadline, and abort only this observation; never replay
      // a lifecycle operation after a timeout.
      const deadline = AbortSignal.timeout(dingtalkLifecycleObservationBudget(action));
      const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const fetchWithSignal = (input: RequestInfo | URL, init: RequestInit = {}) => fetch(input, {
        ...init,
        signal: init.signal ? AbortSignal.any([init.signal, requestSignal]) : requestSignal,
      });
      return createDingtalkControllerClientFromDisk({
        // A typed fetch wrapper is structurally compatible at runtime; newer
        // @types/node augments global fetch with static members (preconnect)
        // that a plain wrapper does not declare.
        root, ...(env ? { env } : {}), fetch: fetchWithSignal as typeof fetch,
      }).action(id, action);
    },
  };
}

function requestFailure(error: unknown, signal?: AbortSignal): DingtalkLifecycleReason {
  if (signal?.aborted) return 'unconfirmed';
  const name = (error as { name?: unknown })?.name;
  // An internal observation deadline is not proof that the controller is down;
  // the request may have been accepted, so it is always an unconfirmed result.
  if (name === 'TimeoutError' || name === 'AbortError') return 'unconfirmed';
  if (error instanceof DingtalkControllerRequestError) {
    if (error.status === 404) return 'not_found';
    if (error.status === 503) return 'fleet_down';
    return REASONS.has(error.code as DingtalkLifecycleReason)
      ? error.code as DingtalkLifecycleReason : 'unconfirmed';
  }
  return 'fleet_down';
}

/** Preserve CLI intent, unmanaged-instance refusal and legacy result/exit semantics. */
export async function runDingtalkLifecycle(input: {
  op: 'start' | 'stop' | 'restart';
  target: string;
  root?: string;
  signal?: AbortSignal;
}, deps?: DingtalkLifecycleDeps): Promise<DingtalkLifecycleResult> {
  const root = input.root ?? dingtalkRoot();
  const controller = deps ?? productionDingtalkLifecycleDeps(root, undefined, input.signal);
  const connections = listDingtalkFleetConnections(root);
  const matches = connections.filter(item => item.configId === input.target || item.memberName === input.target
    || item.file === canonicalDingtalkPath(input.target));
  if (matches.length !== 1) return { ok: false, reason: 'not_found', message: '未找到唯一的已登记钉钉连接。' };
  const connection = matches[0]!, member = connection.memberName;
  const runtime = readDingtalkRuntime(join(dirname(connection.file), 'runtime.json'), root);
  if (runtime && !runtime.supervised && (deps?.inspectRuntime ?? inspectDingtalkRuntime)(runtime).status !== 'stale') {
    return { ok: false, member, reason: 'unmanaged_instance', message: '该机器人有非受管实例；请在原终端停止，不会强杀或接管。' };
  }
  const desired = input.op === 'stop' ? 'stopped' : 'running';
  try {
    await setDingtalkDesiredState(connection.configId, desired, root);
  } catch {
    return { ok: false, member, reason: 'unconfirmed', message: '运行意图未能持久保存；未向 controller 发起操作。' };
  }
  let outcome: { ok: boolean; reason?: DingtalkLifecycleReason };
  try {
    const response = await controller.action(connection.configId, input.op);
    const result = response?.result;
    if (!result || typeof result.ok !== 'boolean') outcome = { ok: false, reason: 'unconfirmed' };
    else outcome = {
      ok: result.ok,
      ...(result.reason && REASONS.has(result.reason as DingtalkLifecycleReason)
        ? { reason: result.reason as DingtalkLifecycleReason } : !result.ok ? { reason: 'unconfirmed' } : {}),
    };
  } catch (error) {
    outcome = { ok: false, reason: requestFailure(error, input.signal) };
  }
  if (outcome.ok) {
    return { ok: true, member, message: 'controller 操作已处理；连接是否通过钉钉认证请查看 dingtalk status。' };
  }
  const reason = outcome.reason ?? 'unconfirmed';
  if (reason === 'fleet_down') {
    return {
      ok: input.op === 'stop', member, reason,
      message: input.op === 'stop'
        ? '停止意图已保存；插件 controller 当前未运行。'
        : '运行意图已保存；插件 controller 当前未运行，请在宿主启动插件服务后核查 status。',
    };
  }
  return {
    ok: false, member, reason,
    message: 'controller 操作未确认；期望状态已保留，不会自动重放，请检查 status 与宿主日志。',
  };
}
