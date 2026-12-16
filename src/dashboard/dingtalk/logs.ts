import { join } from 'node:path';
import { readDingtalkLogStreams } from '../../im/dingtalk/config/logs.js';
import type { DingtalkLogsDto } from '../../im/dingtalk/contract/dashboard-dto.js';
import { dingtalkError, registeredDingtalkConnection } from './config.js';
import type { DingtalkSandboxContext } from './connection-state.js';

export function dingtalkDashboardLogs(id: string, query: URLSearchParams, options: {
  root?: string;
  logDir?: string;
  sandbox?: () => DingtalkSandboxContext;
} = {}): DingtalkLogsDto {
  if ([...query.keys()].some(key => key !== 'source' && key !== 'lines')
    || query.getAll('source').length > 1 || query.getAll('lines').length > 1) {
    return dingtalkError(400, 'dingtalk_invalid_log_query');
  }
  const source = query.get('source') ?? 'gateway', rawLines = query.get('lines') ?? '100';
  if ((source !== 'gateway' && source !== 'core') || !/^\d+$/.test(rawLines)) {
    return dingtalkError(400, 'dingtalk_invalid_log_query');
  }
  const lines = Number(rawLines);
  if (!Number.isInteger(lines) || lines < 1 || lines > 2000) return dingtalkError(400, 'dingtalk_invalid_log_query');
  const target = registeredDingtalkConnection(id, options.root);
  try {
    const streams = readDingtalkLogStreams({
      file: target.file,
      root: target.root,
      // The controller owns this private directory; an injected logDir is the
      // legacy read-only compatibility path used by migration tooling/tests.
      logDir: options.logDir ?? join(target.root, 'logs'),
      source,
      lines,
    });
    return {
      id, source, lines, streams,
      sandboxHint: options.sandbox?.().inSandbox ?? false,
    };
  } catch { return dingtalkError(409, 'dingtalk_log_target_invalid'); }
}
