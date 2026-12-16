import { realpathSync } from 'node:fs';
import {
  NativeGatewayCoreClient,
} from '@botmux-ai/native-gateway-sdk';
import type { DingtalkManagedCoreSettings } from '../contract/runtime-config.js';
import type { DingtalkManagedCoreHandle } from './managed-core.js';

export interface DingtalkCoreProof {
  bootId: string;
  binding: string;
  client: NativeGatewayCoreClient;
}

/**
 * Prove the business client under the gateway's I/O lifetime. The launch-proof
 * signal is aborted when SDK startup finishes, so its client is never reused.
 */
export async function proveDingtalkCore(
  settings: DingtalkManagedCoreSettings,
  handle: DingtalkManagedCoreHandle,
  options: { client?: NativeGatewayCoreClient; signal?: AbortSignal } = {},
): Promise<DingtalkCoreProof> {
  const client = options.client ?? new NativeGatewayCoreClient({
    url: handle.url ?? `http://127.0.0.1:${settings.port}`,
    credential: handle.credential,
    expectedPid: handle.pid,
    expectedBotId: settings.botId,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const identity = await client.prove();
  return {
    bootId: identity.bootInstanceId,
    binding: JSON.stringify([settings.botId, realpathSync(settings.stateDir)]),
    client,
  };
}
