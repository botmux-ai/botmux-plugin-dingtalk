import type { DingtalkConnectionAction } from '../../im/dingtalk/contract/dashboard-dto.js';
import { DINGTALK_GATEWAY_KILL_TIMEOUT_MS } from '../../im/dingtalk/config/gateway-budgets.js';
import type {
  DingtalkControllerClient,
  DingtalkLifecycleOutcome,
} from '../../plugin/dingtalk/controller-contract.js';

export type { DingtalkLifecycleOutcome } from '../../plugin/dingtalk/controller-contract.js';
export interface DingtalkLifecycleHooks {
  onUnconfirmed(): void;
  onSpawn?(pid: number): void;
}

const OUTPUT_REASONS = new Set([
  'not_found', 'unmanaged_instance', 'fleet_down', 'stop_unconfirmed', 'start_unconfirmed',
  'unconfirmed', 'controller_draining', 'configuration_or_state_unavailable',
]);
/** Parse only the bounded tail's final JSON result; never echo raw stdout. */
export function parseDingtalkLifecycleOutput(stdout: string, code: number | null): DingtalkLifecycleOutcome {
  try {
    const tail = stdout.slice(-64 * 1024);
    const parsed = JSON.parse(tail.trim().split('\n').at(-1) ?? '');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || typeof parsed.ok !== 'boolean' || typeof parsed.message !== 'string'
      || parsed.ok && code !== 0) throw new Error();
    const reason = parsed.reason === 'controller_unavailable' ? 'fleet_down' : parsed.reason;
    return {
      ok: parsed.ok,
      ...(!parsed.ok ? { reason: OUTPUT_REASONS.has(reason) ? reason : 'fleet_down' } : {}),
      message: parsed.ok ? '生命周期命令已处理，请以连接状态为准。' : '生命周期命令未确认，请检查连接状态与控制器日志。',
    };
  } catch {
    return {
      ok: false,
      reason: code === 0 ? 'cli_output_invalid' : 'cli_failed',
      message: '生命周期命令未返回可确认的结果。',
    };
  }
}
export function dingtalkLifecycleObservationBudget(action: DingtalkConnectionAction): number {
  return (action === 'restart' ? 2 : 1) * (DINGTALK_GATEWAY_KILL_TIMEOUT_MS + 10_000) + 15_000;
}

function unconfirmed(hooks?: DingtalkLifecycleHooks): void {
  try { hooks?.onUnconfirmed(); } catch { /* observation hooks cannot change transport settlement */ }
}
/** Complete controller request, with legacy CLI reason mapping at the edge. */
export async function runDingtalkLifecycleController(
  client: Pick<DingtalkControllerClient, 'action'>,
  action: DingtalkConnectionAction,
  id: string,
  hooks?: DingtalkLifecycleHooks,
): Promise<DingtalkLifecycleOutcome> {
  try {
    return (await client.action(id, action)).result;
  } catch (error) {
    unconfirmed(hooks);
    const status = (error as { status?: unknown })?.status;
    return {
      ok: false,
      reason: status === 409 ? 'unconfirmed' : status === 404 ? 'not_found' : 'fleet_down',
      message: '生命周期操作未确认，请检查控制器状态。',
    };
  }
}
/** Compatibility export with controller semantics, not a spawned main-repo CLI. */
export const runDingtalkLifecycleCli = runDingtalkLifecycleController;
