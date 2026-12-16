import { homedir } from 'node:os';
import { join } from 'node:path';

/** Existing gateway supervisor log location; retained for `dingtalk logs`. */
export function legacyBotmuxLogDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME ?? homedir(), '.botmux', 'logs');
}
