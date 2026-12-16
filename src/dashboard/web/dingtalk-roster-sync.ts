import type { DingtalkDashboardSummary } from '../../plugin/dingtalk/controller-contract.js';
import { dingtalkStore, type DingtalkStore } from './dingtalk-store.js';

export function dingtalkConnectionCountFromSnapshot(body: unknown): number {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 0;
  const count = (body as { dingtalkConnectionCount?: unknown }).dingtalkConnectionCount;
  return Number.isSafeInteger(count) && (count as number) >= 0 ? count as number : 0;
}

/** Optional host-board adapter for the plugin's aggregate summary. It never
 * imports the main repository's roster/store modules. */
export function startDingtalkRosterSync(options: {
  canRead(): boolean;
  onUpdate(): void;
  client?: DingtalkStore;
}) {
  const client = options.client ?? dingtalkStore;
  let lastCount = 0;
  const off = client.subscribe(options.onUpdate);
  const apply = (count: number) => {
    client.setAccess(options.canRead(), count);
    if (options.canRead() && count > 0 && count !== lastCount) void client.refresh();
    lastCount = count;
    options.onUpdate();
  };
  return {
    onSummary(summary: DingtalkDashboardSummary) {
      const item = summary.schemaVersion === 1
        ? summary.items.find(candidate => candidate.id === 'dingtalk') : undefined;
      apply(item && Number.isSafeInteger(item.count) && item.count! >= 0 ? item.count! : 0);
    },
    /** Legacy host-board input during migration. A WeCom-only session refresh is
     * not evidence that the DingTalk roster disappeared. */
    onSessionSnapshot(body: unknown) {
      if (body && typeof body === 'object' && !Array.isArray(body)
        && 'wecomSessionIds' in body && !('dingtalkConnectionCount' in body)) return;
      apply(dingtalkConnectionCountFromSnapshot(body));
    },
    onAuthStateLoaded() {
      if (!options.canRead()) { lastCount = 0; client.setAccess(false, 0); }
    },
    dispose() {
      off();
      lastCount = 0;
      client.setAccess(false, 0);
    },
  };
}
