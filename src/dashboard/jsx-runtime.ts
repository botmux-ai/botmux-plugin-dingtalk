import type * as React from 'react';
import { h } from './react-runtime.js';

export { Fragment } from './react-runtime.js';

/** Automatic JSX runtime backed only by the configured host React instance. */
export function jsx(
  type: React.ElementType,
  props: Record<string, unknown>,
  key?: React.Key,
): React.ReactElement {
  return h(type, key === undefined ? props : { ...props, key });
}

export const jsxs = jsx;
