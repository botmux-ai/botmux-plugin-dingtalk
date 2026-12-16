import { getPriority } from 'node:os';

export interface SandboxContext {
  /** Host processes are invisible (Linux PID namespace). */
  hostProcessesHidden: boolean;
  /** Running inside any botmux session sandbox. */
  inSandbox: boolean;
}

/** The inherited seccomp marker survives env -i; PID 1 exists in every namespace. */
export function linuxIsolationDetected(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const priority = getPriority(1);
    return !Number.isInteger(priority) || priority < -20 || priority > 19;
  } catch {
    return true;
  }
}

export function detectSandboxContext(
  env: NodeJS.ProcessEnv = process.env,
  detectLinuxIsolation: () => boolean = linuxIsolationDetected,
): SandboxContext {
  const hostProcessesHidden = detectLinuxIsolation();
  return {
    hostProcessesHidden,
    inSandbox: hostProcessesHidden || !!env.BOTMUX_SEND_RELAY?.trim(),
  };
}

export function hostOnlyCommandMessage(command: 'dingtalk'): string {
  return `ℹ️  当前在 botmux 沙盒内，看不到宿主上的 supervisor / daemon 进程，`
    + `\`botmux ${command}\` 在这里无法正确执行。`
    + `\n   请在宿主终端执行 \`botmux ${command}\`（fleet 本身多半正常运行，不要据此重启）。`;
}
