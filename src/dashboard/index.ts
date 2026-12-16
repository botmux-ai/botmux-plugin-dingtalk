import {
  configureDingtalkReact,
  h,
  useEffect,
  useState,
  useSyncExternalStore,
  type DingtalkReact,
} from './react-runtime.js';
import {
  bindDingtalkStore,
  dingtalkStore,
  unbindDingtalkStore,
} from './web/dingtalk-store.js';
import type { DingtalkServiceFetch } from './web/dingtalk-api.js';
import {
  DingtalkBotDefaultsCard,
  confirmDingtalkDiscard,
} from './web/dingtalk-bot-defaults-card.js';
import { DingtalkConnectionsSection } from './web/dingtalk-connections-section.js';
import {
  createDingtalkTranslator,
  type DingtalkLocale,
} from './web/dingtalk-i18n.js';

export interface DingtalkPluginDashboardProps {
  pluginId: string;
  api: { react: DingtalkReact; serviceFetch: DingtalkServiceFetch };
  locale?: DingtalkLocale;
}

/** Host scanner mounts this at #/plugins/dingtalk. This .ts entry intentionally
 * uses the local h factory so the mandated filename needs no JSX loader exception. */
export default function DingtalkPluginDashboard({
  pluginId,
  api,
  locale,
}: DingtalkPluginDashboardProps) {
  configureDingtalkReact(api.react);
  const [selectedId, setSelectedId] = useState<string>();
  const [dirty, setDirty] = useState(false);
  const snapshot = useSyncExternalStore(dingtalkStore.subscribe, dingtalkStore.snapshot, dingtalkStore.snapshot);
  const detectedLocale = locale ?? (typeof document !== 'undefined'
    && document.documentElement.lang.toLowerCase().startsWith('en') ? 'en' : 'zh');
  const tr = createDingtalkTranslator(detectedLocale);
  useEffect(() => {
    if (pluginId !== 'dingtalk') return;
    bindDingtalkStore(api.serviceFetch);
    dingtalkStore.setAccess(true, 1);
    void dingtalkStore.refresh();
    return () => {
      setDirty(false);
      unbindDingtalkStore();
    };
  }, [api.serviceFetch, pluginId]);
  const selected = snapshot.connections.find(row => row.id === selectedId) ?? snapshot.connections[0];
  const select = (id: string) => {
    if (id === selected?.id) return;
    if (dirty && !confirmDingtalkDiscard(tr)) return;
    setDirty(false);
    setSelectedId(id);
  };
  return h('main', { className: 'dingtalk-plugin-page', 'data-plugin-route': '#/plugins/dingtalk' },
    h('h1', null, tr('dingtalk.title')),
    pluginId !== 'dingtalk' ? h('p', { role: 'alert' }, tr('dingtalk.error.dingtalk_not_found')) : null,
    pluginId === 'dingtalk' ? h('div', { className: 'dingtalk-plugin-layout' },
      h(DingtalkConnectionsSection, {
        client: dingtalkStore,
        selectedId: selected?.id,
        onSelect: select,
        tr,
      }),
      selected ? h(DingtalkBotDefaultsCard, {
        key: selected.id,
        connection: selected,
        client: dingtalkStore,
        tr,
        onDirtyChange: setDirty,
      }) : null,
    ) : null,
  );
}
