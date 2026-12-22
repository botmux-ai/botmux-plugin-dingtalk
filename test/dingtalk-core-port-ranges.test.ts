import { describe, expect, it } from 'bun:test';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  allocateDingtalkCorePortRanges,
  DINGTALK_WEB_PROXY_RANGE_SIZE,
  dingtalkWebProxyBasePortForCorePorts,
} from '../src/im/dingtalk/config/core-port-ranges.js';
import { dingtalkConfigId, dingtalkConfigPath } from '../src/im/dingtalk/config/discovery.js';
import { commitDingtalkConfiguration, readDingtalkConfiguration } from '../src/im/dingtalk/config/store.js';
import { dingtalkRestartSettingsFingerprint } from '../src/im/dingtalk/contract/runtime-config.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';
import { testDingtalkConfig } from './helpers/dingtalk.js';

async function add(root: string, workingDirectory: string, clientId: string, port: number) {
  const file = dingtalkConfigPath(clientId, root);
  const botRoot = dirname(file);
  await commitDingtalkConfiguration({
    file, root, expectedRaw: undefined,
    value: {
      ...testDingtalkConfig(), clientId,
      managedCore: {
        botId: `local_${clientId}`, cli: 'codex', backend: 'pty', workingDirectory,
        stateDir: join(botRoot, 'core-data'), port,
      },
    },
  });
  return { file, botRoot, id: dingtalkConfigId(file) };
}

describe('DingTalk deterministic native Core port ranges', () => {
  it('allocates non-overlapping ranges for concurrent connections and refingerprints add/delete topology', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const initial = readDingtalkConfiguration(f.file, f.root).config;
      expect(initial.managedCore.webProxyBasePort).toBe(20_000);
      expect(JSON.stringify(initial)).toContain('webProxyBasePort');
      expect(readDingtalkConfiguration(f.file, f.root).raw).not.toContain('webProxyBasePort');
      const [a, b] = await Promise.all([
        add(f.root, f.directory, 'second-connection', 19_131),
        add(f.root, f.directory, 'third-connection', 19_132),
      ]);
      const before = allocateDingtalkCorePortRanges(f.root);
      const files = [f.file, a.file, b.file];
      const configs = files.map(file => readDingtalkConfiguration(file, f.root).config);
      const ranges = configs.map(config => config.managedCore.webProxyBasePort!);
      expect(new Set(ranges).size).toBe(3);
      for (const base of ranges) {
        for (const config of configs) {
          expect(config.managedCore.port < base
            || config.managedCore.port >= base + DINGTALK_WEB_PROXY_RANGE_SIZE).toBe(true);
        }
      }
      const fingerprints = new Map(files.map(file => [file,
        dingtalkRestartSettingsFingerprint(readDingtalkConfiguration(file, f.root).config)]));
      const third = await add(f.root, f.directory, 'fourth-connection', 20_050);
      const afterAdd = allocateDingtalkCorePortRanges(f.root);
      expect(new Set([...afterAdd.values()].map(row => row.webProxyBasePort)).size).toBe(4);
      expect([...afterAdd.values()].some(row => row.webProxyBasePort !== before.get(row.configId)?.webProxyBasePort)).toBe(true);
      expect(files.some(file => dingtalkRestartSettingsFingerprint(readDingtalkConfiguration(file, f.root).config)
        !== fingerprints.get(file))).toBe(true);
      rmSync(third.botRoot, { recursive: true, force: true });
      const afterDelete = allocateDingtalkCorePortRanges(f.root);
      expect([...afterDelete.entries()].map(([id, row]) => [id, row.webProxyBasePort]))
        .toEqual([...before.entries()].map(([id, row]) => [id, row.webProxyBasePort]));
      for (const file of files) {
        expect(dingtalkRestartSettingsFingerprint(readDingtalkConfiguration(file, f.root).config)).toBe(fingerprints.get(file));
      }
      expect(a.id).not.toBe(b.id);
    } finally { f.cleanup(); }
  });

  it('rejects duplicate Core listeners before publication and skips occupied ranges without hash modulo', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      expect(dingtalkWebProxyBasePortForCorePorts([20_000, 20_100])).toBe(20_200);
      expect(() => dingtalkWebProxyBasePortForCorePorts([19_130, 19_130])).toThrow('dingtalk_core_port_conflict');
      await expect(add(f.root, f.directory, 'duplicate-listener', f.config.managedCore.port))
        .rejects.toThrow('dingtalk_configuration_write_failed');
      const duplicate = dingtalkConfigPath('duplicate-listener', f.root);
      expect(readDingtalkConfiguration(f.file, f.root).config.managedCore.webProxyBasePort).toBe(20_000);
      expect(allocateDingtalkCorePortRanges(f.root).size).toBe(1);
      expect(() => readDingtalkConfiguration(duplicate, f.root)).toThrow('dingtalk_configuration_unavailable');
    } finally { f.cleanup(); }
  });
});
