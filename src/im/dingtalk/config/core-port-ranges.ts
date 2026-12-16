import { readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  canonicalDingtalkPath,
  dingtalkConfigId,
  dingtalkPrivateDirectoryExists,
  readDingtalkPrivateText,
} from './discovery.js';
import {
  parseDingtalkRuntimeConfig,
  type DingtalkRuntimeConfig,
} from '../contract/runtime-config.js';

export const DINGTALK_WEB_PROXY_RANGE_START = 20_000;
export const DINGTALK_WEB_PROXY_RANGE_SIZE = 100;

export interface DingtalkCorePortAllocation {
  configId: string;
  webProxyBasePort: number;
}

function registeredFile(root: string, file: string): boolean {
  const parts = relative(canonicalDingtalkPath(root), canonicalDingtalkPath(file)).split(sep);
  return parts.length === 3 && parts[0] === 'connections'
    && /^[a-f0-9]{64}$/.test(parts[1]!) && parts[2] === 'config.json';
}

/** First aligned 100-port range not containing any dedicated Core listener. */
export function dingtalkWebProxyBasePortForCorePorts(ports: readonly number[]): number {
  const unique = new Set(ports);
  if (unique.size !== ports.length || [...unique].some(port => !Number.isSafeInteger(port) || port < 1024 || port > 65_535)) {
    throw new Error('dingtalk_core_port_conflict');
  }
  for (let base = DINGTALK_WEB_PROXY_RANGE_START;
    base + DINGTALK_WEB_PROXY_RANGE_SIZE - 1 <= 65_535;
    base += DINGTALK_WEB_PROXY_RANGE_SIZE) {
    if (![...unique].some(port => port >= base && port < base + DINGTALK_WEB_PROXY_RANGE_SIZE)) return base;
  }
  throw new Error('dingtalk_web_proxy_range_exhausted');
}

/**
 * Deterministic topology allocation: configId order, never hash modulo. Every
 * aligned range containing any managedCore.port is skipped, including stopped
 * connections, so a future start cannot collide with another Core's proxy.
 */
export interface DingtalkCoreTopologyRow {
  file: string;
  configId: string;
  config: DingtalkRuntimeConfig;
  corePort: number;
}

/** Read the registry without consulting desired-state health. */
export function readDingtalkCoreTopology(
  root: string,
  overrides: ReadonlyMap<string, DingtalkRuntimeConfig> = new Map(),
): DingtalkCoreTopologyRow[] {
  const configs = new Map<string, DingtalkRuntimeConfig>(overrides);
  const canonicalRoot = canonicalDingtalkPath(root);
  const directory = join(canonicalRoot, 'connections');
  if (dingtalkPrivateDirectoryExists(directory, canonicalRoot)) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!/^[a-f0-9]{64}$/.test(entry.name)) continue;
      if (!entry.isDirectory() || !dingtalkPrivateDirectoryExists(join(directory, entry.name), canonicalRoot)) {
        throw new Error('dingtalk_core_port_registry_unavailable');
      }
      const file = join(directory, entry.name, 'config.json');
      if (configs.has(canonicalDingtalkPath(file))) continue;
      const raw = readDingtalkPrivateText(file, canonicalRoot);
      if (raw === undefined) continue; // Aborted pairing draft.
      configs.set(canonicalDingtalkPath(file), parseDingtalkRuntimeConfig(JSON.parse(raw)));
    }
  }
  return [...configs].filter(([file]) => registeredFile(canonicalRoot, file))
    .map(([file, config]) => ({
      file, config, configId: dingtalkConfigId(file), corePort: config.managedCore.port,
    })).sort((left, right) => left.configId.localeCompare(right.configId));
}

export function allocateDingtalkCorePortRanges(
  root: string,
  overrides: ReadonlyMap<string, DingtalkRuntimeConfig> = new Map(),
): Map<string, DingtalkCorePortAllocation> {
  const rows = readDingtalkCoreTopology(root, overrides);
  const corePorts = rows.map(row => row.corePort);
  if (new Set(corePorts).size !== corePorts.length) throw new Error('dingtalk_core_port_conflict');
  // Validate once even when there are no registered rows; this also rejects an
  // out-of-schema port before any range is advertised.
  dingtalkWebProxyBasePortForCorePorts(corePorts);
  const reserved = new Set(corePorts);
  const allocatedRanges: Array<[number, number]> = [];
  const result = new Map<string, DingtalkCorePortAllocation>();
  let candidate = DINGTALK_WEB_PROXY_RANGE_START;
  for (const row of rows) {
    for (;;) {
      const end = candidate + DINGTALK_WEB_PROXY_RANGE_SIZE - 1;
      if (end > 65_535) throw new Error('dingtalk_web_proxy_range_exhausted');
      const containsCore = [...reserved].some(port => port >= candidate && port <= end);
      const overlaps = allocatedRanges.some(([start, finish]) => candidate <= finish && end >= start);
      if (!containsCore && !overlaps) break;
      candidate += DINGTALK_WEB_PROXY_RANGE_SIZE;
    }
    result.set(row.configId, { configId: row.configId, webProxyBasePort: candidate });
    allocatedRanges.push([candidate, candidate + DINGTALK_WEB_PROXY_RANGE_SIZE - 1]);
    candidate += DINGTALK_WEB_PROXY_RANGE_SIZE;
  }
  return result;
}

/** Attach derived runtime state only; persistence never gains this field. */
export function withDingtalkCorePortAllocation(
  file: string,
  root: string | undefined,
  config: DingtalkRuntimeConfig,
): DingtalkRuntimeConfig {
  if (!root || !registeredFile(root, file)) return config;
  const canonicalFile = canonicalDingtalkPath(file);
  const allocations = allocateDingtalkCorePortRanges(root, new Map([[canonicalFile, config]]));
  const allocation = allocations.get(dingtalkConfigId(canonicalFile));
  if (!allocation) throw new Error('dingtalk_web_proxy_range_unavailable');
  return {
    ...config,
    managedCore: { ...config.managedCore, webProxyBasePort: allocation.webProxyBasePort },
  };
}

export function isRegisteredDingtalkConfiguration(root: string, file: string): boolean {
  return registeredFile(resolve(root), resolve(file));
}
