import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createDingtalkControllerClientFromDisk } from '../src/plugin/dingtalk/controller-descriptor.js';
import { startDingtalkControllerServer, type DingtalkControllerServer } from '../src/service/controller.js';
import { dingtalkConfigPath } from '../src/im/dingtalk/config/discovery.js';
import { commitDingtalkConfiguration } from '../src/im/dingtalk/config/store.js';
import { dingtalkTemp, testDingtalkConfig } from './helpers/dingtalk.js';
import { fakeGatewaySpawner } from './helpers/dingtalk-controller.js';

let service: DingtalkControllerServer | undefined;
afterEach(async () => { await service?.close(); service = undefined; });

describe('Dashboard board summary and DingTalk connections', () => {
  it('omits DingTalk items without connections and reports the count to the authenticated host admin once one exists', async () => {
    const temp = dingtalkTemp();
    try {
      const root = join(temp.directory, 'dingtalk');
      const pluginHome = join(temp.directory, 'plugin-home');
      mkdirSync(join(pluginHome, 'private'), { recursive: true, mode: 0o700 });
      writeFileSync(join(pluginHome, 'private', 'card-actions.token'), 'a'.repeat(43), { mode: 0o600 });
      const spawner = fakeGatewaySpawner(root);
      const env = { ...process.env, HOME: temp.directory, BOTMUX_PLUGIN_HOME: pluginHome };
      service = await startDingtalkControllerServer({
        root, token: 'a'.repeat(43), pluginId: 'dingtalk', port: 0, reconcileIntervalMs: 60_000,
        process: { runnerFile: '/fixture/service/runner.js', runtime: spawner.runtime, spawn: spawner.spawn, env },
      });
      const client = createDingtalkControllerClientFromDisk({ root, env });
      expect(await client.summary()).toEqual({ schemaVersion: 1, items: [] });

      const file = dingtalkConfigPath('board-client', root);
      await commitDingtalkConfiguration({
        file,
        expectedRaw: undefined,
        value: {
          ...testDingtalkConfig(), clientId: 'board-client',
          managedCore: {
            botId: 'local_dingtalk_board', cli: 'codex', backend: 'pty', workingDirectory: temp.directory,
            stateDir: join(dirname(file), 'core-data'), port: 19_130,
          },
        },
      });
      const summary = await client.summary();
      expect(summary).toEqual({
        schemaVersion: 1,
        items: [{ id: 'dingtalk', label: 'DingTalk', status: 'offline', detail: 'connections_stopped', count: 1 }],
      });
      expect(JSON.stringify(summary)).not.toContain('board-client');
      expect(JSON.stringify(summary)).not.toContain(file);
      await service.close(); service = undefined;
    } finally { temp.cleanup(); }
  });
});
