/**
 * DingTalk's ca7 shutdown-budget formula, kept local to the plugin. The default
 * has no Remote Runner addend; outer budgets add rather than overlap.
 */
export const DEFAULT_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS = 12_000;
export const FLEET_DAEMON_KILL_SLACK_MS = 1_000;
export const FLEET_SUCCESSOR_SETTLE_MS = 3_500;
export const FLEET_DAEMON_EXIT_SLACK_MS = 1_000;

export function deriveShutdownBudgets(remoteDrainTimeoutMs: number): {
  daemonShutdownMaxMs: number;
  fleetDaemonKillTimeoutMs: number;
  fleetDaemonExitWaitMs: number;
} {
  if (!Number.isSafeInteger(remoteDrainTimeoutMs)
    || remoteDrainTimeoutMs < 12_000 || remoteDrainTimeoutMs > 86_400_000) {
    throw new Error('remote shutdown drain timeout is outside the supported range');
  }
  const daemonShutdownMaxMs = 1_000 + 1_000 + remoteDrainTimeoutMs + 20_000
    + 1_000 + Math.max(11_000, 3_000) + 2_000;
  const fleetDaemonKillTimeoutMs = daemonShutdownMaxMs + FLEET_DAEMON_KILL_SLACK_MS;
  return {
    daemonShutdownMaxMs,
    fleetDaemonKillTimeoutMs,
    fleetDaemonExitWaitMs: Math.max(60_000,
      fleetDaemonKillTimeoutMs + FLEET_SUCCESSOR_SETTLE_MS + FLEET_DAEMON_EXIT_SLACK_MS),
  };
}
