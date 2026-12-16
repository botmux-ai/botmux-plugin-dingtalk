/**
 * CLI identifiers accepted by the ca7 DingTalk configuration contract.
 *
 * This is a plugin-owned compatibility snapshot, not an import from Botmux's
 * adapter registry. The Core launch descriptor remains responsible for the
 * executable and its own adapter support.
 */
export const ALL_CLI_IDS = [
  'claude-code', 'seed', 'relay', 'aiden', 'coco', 'codex', 'codex-app',
  'cursor', 'genius', 'opencode', 'opencode2', 'mimocode', 'antigravity',
  'antigravity-acp', 'mtr', 'hermes', 'mira', 'mir', 'traex', 'pi', 'copilot',
  'oh-my-pi', 'ebsd', 'kimi', 'grok', 'kiro-cli', 'riff', 'reasonix', 'dsh',
  'dsh-tui', 'mojo', 'minimax', 'remote-runner', 'codem', 'zcode', 'doubao',
  'codebuddy', 'nca', 'atomcode', 'qodercli', 'onlyloops',
] as const;

export function isSupportedDingtalkCli(value: string): boolean {
  return (ALL_CLI_IDS as readonly string[]).includes(value);
}
