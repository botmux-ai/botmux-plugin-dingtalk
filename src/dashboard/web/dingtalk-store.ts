import type {
  DingtalkConfigPatchDto,
  DingtalkConfigPatchResultDto,
  DingtalkConfigViewDto,
  DingtalkConnectionAction,
  DingtalkConnectionDto,
  DingtalkLogsDto,
  DingtalkLogSource,
} from '../../im/dingtalk/contract/dashboard-dto.js';
import type { DingtalkApi, DingtalkServiceFetch } from './dingtalk-api.js';
import { createDingtalkApi } from './dingtalk-api.js';

export interface DingtalkSnapshot {
  enabled: boolean;
  epoch: number;
  connections: DingtalkConnectionDto[];
  loading: boolean;
  error?: string;
  pending: ReadonlySet<string>;
}
export function dingtalkErrorCode(error: unknown): string {
  const code = (error as { body?: { error?: unknown } })?.body?.error;
  return typeof code === 'string' ? code : 'dingtalk_request_failed';
}
const statusOf = (error: unknown): number => (error as { status?: number })?.status ?? 0;

/** Epoch-fenced plugin-local store. No auth, tokens, config or logs are persisted. */
export function createDingtalkStore(api: DingtalkApi, canRead: () => boolean) {
  let state: DingtalkSnapshot = {
    enabled: false, epoch: 0, connections: [], loading: false, pending: new Set(),
  };
  const listeners = new Set<() => void>();
  let listSequence = 0;
  let inFlight: Promise<void> | undefined;
  const emit = (patch: Partial<DingtalkSnapshot>) => {
    const next = { ...state, ...patch };
    if (JSON.stringify({ ...next, pending: [...next.pending] })
      === JSON.stringify({ ...state, pending: [...state.pending] })) return;
    state = next;
    for (const listener of listeners) listener();
  };
  const setAccess = (hostAdmin: boolean, count: number) => {
    const enabled = hostAdmin && Number.isSafeInteger(count) && count > 0;
    if (enabled === state.enabled) return;
    listSequence++;
    inFlight = undefined;
    emit({
      enabled,
      epoch: state.epoch + 1,
      connections: [],
      error: undefined,
      pending: new Set(),
      loading: enabled,
    });
  };
  const valid = (epoch: number) => state.enabled && state.epoch === epoch && canRead();
  const fail = (error: unknown, epoch: number) => {
    if (!valid(epoch)) return;
    if ([401, 403].includes(statusOf(error))) setAccess(false, 0);
    else emit({ error: dingtalkErrorCode(error) });
  };
  const guarded = async <T,>(run: () => Promise<T>): Promise<T> => {
    const epoch = state.epoch;
    if (!valid(epoch)) throw new Error('dingtalk_access_changed');
    try {
      const result = await run();
      if (!valid(epoch)) throw new Error('dingtalk_access_changed');
      return result;
    } catch (error) {
      if ([401, 403].includes(statusOf(error))) fail(error, epoch);
      throw error;
    }
  };
  const refresh = (): Promise<void> => {
    if (!valid(state.epoch)) return Promise.resolve();
    if (inFlight) return inFlight;
    const epoch = state.epoch;
    const sequence = ++listSequence;
    const task = (async () => {
      try {
        const result = await api.list();
        if (!valid(epoch) || sequence !== listSequence) return;
        if (!Array.isArray(result.connections)) throw new Error('invalid list');
        emit({ connections: result.connections, loading: false, error: undefined });
      } catch (error) {
        if (sequence === listSequence) fail(error, epoch);
      } finally {
        if (valid(epoch) && sequence === listSequence) emit({ loading: false });
      }
    })();
    inFlight = task;
    void task.finally(() => { if (inFlight === task) inFlight = undefined; });
    return task;
  };
  return {
    snapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setAccess,
    refresh,
    async action(id: string, action: DingtalkConnectionAction): Promise<void> {
      const row = state.connections.find(item => item.id === id);
      const allowed = action === 'start' ? row?.canStart : action === 'stop' ? row?.canStop : row?.canRestart;
      if (!valid(state.epoch) || !allowed || row?.operation || state.pending.has(id)) return;
      const epoch = state.epoch;
      listSequence++;
      inFlight = undefined;
      emit({ pending: new Set([...state.pending, id]), error: undefined });
      try {
        const { connection, result } = await guarded(() => api.action(id, action));
        if (!valid(epoch)) return;
        listSequence++;
        inFlight = undefined;
        emit({
          connections: state.connections.map(item => item.id === id ? connection : item),
          ...(result.ok ? {} : { error: 'dingtalk_operation_failed' }),
        });
      } catch (error) { fail(error, epoch); }
      finally {
        if (valid(epoch)) emit({ pending: new Set([...state.pending].filter(value => value !== id)) });
      }
    },
    config: (id: string): Promise<DingtalkConfigViewDto> => guarded(() => api.config(id)),
    async patch(id: string, patch: DingtalkConfigPatchDto): Promise<DingtalkConfigPatchResultDto> {
      const epoch = state.epoch;
      const result = await guarded(() => api.patch(id, patch));
      if (!valid(epoch)) throw new Error('dingtalk_access_changed');
      listSequence++;
      inFlight = undefined;
      emit({
        connections: state.connections.map(row => row.id === id
          ? { ...row, label: result.displayName, restartState: result.restartState } : row),
      });
      return result;
    },
    logs: (id: string, source: DingtalkLogSource, lines: number): Promise<DingtalkLogsDto> =>
      guarded(() => api.logs(id, source, Math.max(1, Math.min(2000, Math.trunc(lines) || 100)))),
  };
}
export type DingtalkStore = ReturnType<typeof createDingtalkStore>;

let activeServiceFetch: DingtalkServiceFetch | undefined;
const boundServiceFetch: DingtalkServiceFetch = (path, init) => activeServiceFetch
  ? activeServiceFetch(path, init)
  : Promise.reject(new Error('dingtalk_request_failed'));

/** The one real store used by the mounted plugin page. Binding supplies only the
 * host function reference; no Dashboard token or response data is stored here. */
export const dingtalkStore = createDingtalkStore(createDingtalkApi(boundServiceFetch), () => true);
export function bindDingtalkStore(serviceFetch: DingtalkServiceFetch): DingtalkStore {
  activeServiceFetch = serviceFetch;
  return dingtalkStore;
}
export function unbindDingtalkStore(): void {
  activeServiceFetch = undefined;
  dingtalkStore.setAccess(false, 0);
}
