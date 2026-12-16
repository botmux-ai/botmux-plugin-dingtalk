import type {
  DingtalkConfigPatchDto,
  DingtalkConfigPatchResultDto,
  DingtalkConfigViewDto,
  DingtalkConnectionAction,
  DingtalkConnectionDto,
  DingtalkLogsDto,
  DingtalkLogSource,
} from '../../im/dingtalk/contract/dashboard-dto.js';

export const DINGTALK_PLUGIN_ID = 'dingtalk';
export const DINGTALK_CONTROLLER_DEFAULT_PORT = 19_362;
export const DINGTALK_CONTROLLER_BODY_LIMIT = 64 * 1024;
export const DINGTALK_PLUGIN_TOKEN_ENV = 'BOTMUX_PLUGIN_CARD_ACTION_TOKEN';
export const DINGTALK_PLUGIN_ID_ENV = 'BOTMUX_PLUGIN_ID';
export const DINGTALK_CONTROLLER_PORT_ENV = 'BOTMUX_DINGTALK_CONTROLLER_PORT';
export const DINGTALK_CONTROLLER_MARKER_ENV = 'BOTMUX_DINGTALK_CONTROLLER';

export interface DingtalkLifecycleOutcome {
  ok: boolean;
  reason?: string;
  /** Fixed, non-sensitive text. Raw process/network errors are never wire output. */
  message: string;
}

export interface DingtalkControllerActionResult {
  connection: DingtalkConnectionDto;
  result: DingtalkLifecycleOutcome;
}

export type DingtalkDashboardSummaryStatus = 'online' | 'offline' | 'degraded' | 'unknown';
export interface DingtalkDashboardSummaryItem {
  id: string;
  label: string;
  status: DingtalkDashboardSummaryStatus;
  detail?: string;
  count?: number;
}
export interface DingtalkDashboardSummary {
  schemaVersion: 1;
  items: DingtalkDashboardSummaryItem[];
}

export interface DingtalkControllerHealth {
  ok: true;
  status: 'ready' | 'draining';
  connections: number;
  degraded: number;
}

export interface DingtalkControllerClient {
  health(): Promise<DingtalkControllerHealth>;
  list(): Promise<{ connections: DingtalkConnectionDto[] }>;
  config(id: string): Promise<DingtalkConfigViewDto>;
  patch(id: string, patch: DingtalkConfigPatchDto): Promise<DingtalkConfigPatchResultDto>;
  logs(id: string, source: DingtalkLogSource, lines: number): Promise<DingtalkLogsDto>;
  action(id: string, action: DingtalkConnectionAction): Promise<DingtalkControllerActionResult>;
  summary(): Promise<DingtalkDashboardSummary>;
}

export class DingtalkControllerRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly body: unknown,
  ) {
    super(code);
    this.name = 'DingtalkControllerRequestError';
  }
}

function checkedEndpoint(value: string): string {
  const url = new URL(value);
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost'
    || url.hostname === '::1' || url.hostname === '[::1]';
  if (url.protocol !== 'http:' || !loopback || url.username || url.password
    || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new TypeError('dingtalk_controller_loopback_required');
  }
  return url.origin;
}

export interface DingtalkControllerClientOptions {
  /** For example http://127.0.0.1:19362. No Dashboard or native-core URL fallback. */
  endpoint: string;
  /** The plugin-specific loopback token, never a Dashboard token or Core credential. */
  token: string;
  pluginId?: string;
  fetch?: typeof fetch;
}

/**
 * Public CLI/embedding adapter. The caller must explicitly provide the plugin
 * service endpoint and plugin token; this client never reads native-core
 * credentials, Dashboard storage, or Botmux's private implementation.
 */
export function createDingtalkControllerClient(
  options: DingtalkControllerClientOptions,
): DingtalkControllerClient {
  const endpoint = checkedEndpoint(options.endpoint);
  const pluginId = options.pluginId ?? DINGTALK_PLUGIN_ID;
  if (pluginId !== DINGTALK_PLUGIN_ID || !/^[A-Za-z0-9_-]{43,256}$/.test(options.token)) {
    throw new TypeError('dingtalk_controller_auth_invalid');
  }
  const request = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const response = await (options.fetch ?? globalThis.fetch)(`${endpoint}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${options.token}`,
        'x-botmux-plugin-id': pluginId,
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
      cache: 'no-store',
      redirect: 'manual',
    });
    let body: unknown;
    try { body = await response.json(); }
    catch { throw new DingtalkControllerRequestError(response.status, 'dingtalk_controller_response_invalid', undefined); }
    if (!response.ok) {
      const code = body && typeof body === 'object' && !Array.isArray(body)
        && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error : 'dingtalk_request_failed';
      throw new DingtalkControllerRequestError(response.status, code, body);
    }
    return body as T;
  };
  const connection = (id: string) => `/connections/${encodeURIComponent(id)}`;
  return {
    health: () => request('/health'),
    list: () => request('/connections'),
    config: id => request(`${connection(id)}/config`),
    patch: (id, patch) => request(`${connection(id)}/config`, {
      method: 'PATCH', body: JSON.stringify(patch),
    }),
    logs: (id, source, lines) => request(`${connection(id)}/logs?source=${source}&lines=${lines}`),
    action: (id, action) => request(`${connection(id)}/${action}`, { method: 'POST' }),
    summary: () => request('/botmux/dashboard-summary'),
  };
}
