import { resolve } from 'node:path';
import {
  NativeGatewayManagedCoreSettingsError,
  nativeGatewayManagedCoreEnvironment,
  type NativeGatewayManagedCoreSettings,
} from '@botmux-ai/native-gateway-sdk';
import type { DingtalkRuntimeManagedCoreSettings } from '../contract/runtime-config.js';
import { dingtalkWebProxyBasePortForCorePorts } from './core-port-ranges.js';

export interface DingtalkManagedCoreConfig {
  managedCore?: DingtalkRuntimeManagedCoreSettings;
  secretEnv?: string;
}

export function dingtalkNativeCoreSettings(
  config: DingtalkManagedCoreConfig,
): NativeGatewayManagedCoreSettings {
  const settings = config.managedCore;
  if (!settings) throw new NativeGatewayManagedCoreSettingsError('dingtalk_managed_core_required');
  return {
    botId: settings.botId,
    cli: settings.cli,
    backend: settings.backend,
    workingDirectory: resolve(settings.workingDirectory),
    stateDir: resolve(settings.stateDir),
    port: settings.port,
    ...(settings.model ? { model: settings.model } : {}),
    // Derived from the whole registered topology; single-embedding fallback
    // applies the same aligned, collision-free range rule.
    webProxyBasePort: settings.webProxyBasePort
      ?? dingtalkWebProxyBasePortForCorePorts([settings.port]),
  };
}

/** SDK denylist projection; no Botmux/IM/session authority crosses into Core. */
export function dingtalkManagedCoreEnvironment(
  config: DingtalkManagedCoreConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return nativeGatewayManagedCoreEnvironment(
    dingtalkNativeCoreSettings(config), baseEnv, config.secretEnv ? [config.secretEnv] : [],
  );
}
