import type {
  DingtalkConfigPatchDto,
  DingtalkConfigPatchResultDto,
  DingtalkConfigViewDto,
  DingtalkConnectionAction,
  DingtalkConnectionDto,
  DingtalkLogsDto,
  DingtalkLogSource,
} from '../../im/dingtalk/contract/dashboard-dto.js';
import type { DingtalkControllerActionResult } from '../../plugin/dingtalk/controller-contract.js';

export type DingtalkServiceFetch = (path: string, init?: RequestInit) => Promise<Response>;
export interface DingtalkApi {
  list(): Promise<{ connections: DingtalkConnectionDto[] }>;
  config(id: string): Promise<DingtalkConfigViewDto>;
  patch(id: string, patch: DingtalkConfigPatchDto): Promise<DingtalkConfigPatchResultDto>;
  action(id: string, action: DingtalkConnectionAction): Promise<DingtalkControllerActionResult>;
  logs(id: string, source: DingtalkLogSource, lines: number): Promise<DingtalkLogsDto>;
}

export class DingtalkDashboardRequestError extends Error {
  constructor(readonly status: number, readonly body: unknown) {
    super('dingtalk_request_failed');
    this.name = 'DingtalkDashboardRequestError';
  }
}

async function requestJson<T>(fetcher: DingtalkServiceFetch, path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try { response = await fetcher(path, { ...init, cache: 'no-store' }); }
  catch { throw new DingtalkDashboardRequestError(0, { error: 'dingtalk_request_failed' }); }
  let body: unknown;
  try { body = await response.json(); }
  catch { throw new DingtalkDashboardRequestError(response.status, { error: 'dingtalk_request_failed' }); }
  if (!response.ok) throw new DingtalkDashboardRequestError(response.status, body);
  return body as T;
}

/** The host proxy supplies admin auth, readOnly enforcement and CSRF. */
export function createDingtalkApi(serviceFetch: DingtalkServiceFetch): DingtalkApi {
  const request = <T,>(path: string, init?: RequestInit) => requestJson<T>(serviceFetch, path, init);
  const base = (id: string) => `/connections/${encodeURIComponent(id)}`;
  return {
    list: () => request('/connections'),
    config: id => request(`${base(id)}/config`),
    patch: (id, patch) => request(`${base(id)}/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    }),
    action: (id, action) => request(`${base(id)}/${action}`, { method: 'POST' }),
    logs: (id, source, lines) => request(`${base(id)}/logs?source=${source}&lines=${lines}`),
  };
}
