import type * as React from 'react';

/** The host-owned React module. Keeping this reference avoids a second dispatcher. */
export type DingtalkReact = Pick<typeof React,
  'Fragment' | 'createElement' | 'useEffect' | 'useRef' | 'useState' | 'useSyncExternalStore'
>;

let hostReact: DingtalkReact | undefined;
export let Fragment: typeof React.Fragment;

/** Configure the exact React instance used by the host renderer before mounting UI. */
export function configureDingtalkReact(react: DingtalkReact): void {
  if (!react || react.Fragment == null || [
    react.createElement,
    react.useEffect,
    react.useRef,
    react.useState,
    react.useSyncExternalStore,
  ].some(value => typeof value !== 'function')) {
    throw new Error('dingtalk_dashboard_react_required');
  }
  hostReact = react;
  Fragment = react.Fragment;
}

function react(): DingtalkReact {
  if (!hostReact) throw new Error('dingtalk_dashboard_react_not_configured');
  return hostReact;
}

/** Local JSX factory used by the browser build; never imports a JSX runtime package. */
export const h: typeof React.createElement = ((
  type: React.ElementType,
  props?: (React.Attributes & Record<string, unknown>) | null,
  ...children: React.ReactNode[]
) => react().createElement(type, props, ...children)) as typeof React.createElement;

export const useEffect: typeof React.useEffect = (effect, dependencies) => (
  react().useEffect(effect, dependencies)
);
export const useRef: typeof React.useRef = ((initialValue?: unknown) => (
  react().useRef(initialValue)
)) as typeof React.useRef;
export const useState: typeof React.useState = ((initialState?: unknown) => (
  react().useState(initialState)
)) as typeof React.useState;
export const useSyncExternalStore: typeof React.useSyncExternalStore = (
  subscribe,
  getSnapshot,
  getServerSnapshot,
) => react().useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
