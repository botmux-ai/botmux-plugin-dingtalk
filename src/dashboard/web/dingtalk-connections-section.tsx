import { useEffect, useSyncExternalStore } from '../react-runtime.js';
import type { DingtalkStore } from './dingtalk-store.js';
import { createDingtalkTranslator, type DingtalkTranslator } from './dingtalk-i18n.js';
import { dingtalkConnectionLabel, dingtalkStatusKey } from './dingtalk-bot-defaults-card.js';

const defaultTranslate = createDingtalkTranslator('zh');
/** Overview and config share the same epoch-fenced cache and in-flight list. */
export function useDingtalkConnections(client: DingtalkStore) {
  const snapshot = useSyncExternalStore(client.subscribe, client.snapshot, client.snapshot);
  useEffect(() => {
    if (!snapshot.enabled) return;
    if (client.snapshot().loading) void client.refresh();
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!client.snapshot().pending.size) void client.refresh();
    }, 5_000);
    return () => clearInterval(timer);
  }, [client, snapshot.enabled]);
  return { ...snapshot, onRefresh: client.refresh, onAction: client.action };
}

export function DingtalkConnectionsSection({
  client,
  selectedId,
  onSelect,
  tr = defaultTranslate,
}: {
  client: DingtalkStore;
  selectedId?: string;
  onSelect(id: string): void;
  tr?: DingtalkTranslator;
}) {
  const snapshot = useDingtalkConnections(client);
  return (
    <section className="dingtalk-connections" aria-label={tr('dingtalk.connections')}>
      <div className="actions">
        <h2>{tr('dingtalk.connections')}</h2>
        <button type="button" onClick={() => void client.refresh()}>{tr('dingtalk.refresh')}</button>
      </div>
      {snapshot.loading && !snapshot.connections.length ? <p role="status">{tr('dingtalk.loading')}</p> : null}
      {snapshot.error ? <p role="alert">{snapshot.error}</p> : null}
      {!snapshot.loading && !snapshot.error && !snapshot.connections.length ? <p>{tr('dingtalk.empty')}</p> : null}
      <ul>
        {snapshot.connections.map(connection => (
          <li key={connection.id}>
            <button
              type="button"
              data-connection-select={connection.id}
              aria-pressed={selectedId === connection.id}
              onClick={() => onSelect(connection.id)}
            >
              <span>{dingtalkConnectionLabel(connection, tr)}</span>
              <small>{tr(dingtalkStatusKey(connection))}</small>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
