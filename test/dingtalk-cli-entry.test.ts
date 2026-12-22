import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin, { run } from '../src/cli/index.js';

const host = { inSandbox: false, hostProcessesHidden: false };
const launch = { schemaVersion: 1 as const, command: process.execPath, args: ['__core-only'] };

function root() {
  const directory = mkdtempSync(join(tmpdir(), 'dingtalk-cli-entry-'));
  return { directory, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

describe('DingTalk plugin CLI registration and forwarding', () => {
  it('registers dingtalk and dingtalk-plugin on the same handler', () => {
    expect(plugin.dingtalk.run).toBe(run);
    expect(plugin['dingtalk-plugin'].run).toBe(run);
    const descriptor = JSON.parse(readFileSync(new URL('../src/cli/commands.json', import.meta.url), 'utf8'));
    expect(descriptor.schemaVersion).toBe(1);
    expect(descriptor.commands.map((command: { name: string }) => command.name)).toEqual(['dingtalk', 'dingtalk-plugin']);
  });

  it.each(['dingtalk', 'dingtalk-plugin'] as const)('%s forwards setup and preserves its exit code', async name => {
    const temp = root();
    const calls: unknown[] = [];
    try {
      const result = await plugin[name].run({
        args: ['setup'], root: temp.directory, env: { DINGTALK_TEST_SECRET: 'fixture' },
        setup: async options => { calls.push(options); return 78; },
      });
      expect(result).toBe(78);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ root: temp.directory, env: { DINGTALK_TEST_SECRET: 'fixture' } });
      const output: string[] = [];
      expect(await plugin[name].run({
        args: ['setup', 'extra'], root: temp.directory, sandbox: host,
        print: line => output.push(line), setup: async () => { throw new Error('must not run'); },
      })).toBe(2);
      expect(output.join('\n')).toContain('botmux dingtalk setup');
    } finally { temp.cleanup(); }
  });

  it.each(['dingtalk', 'dingtalk-plugin'] as const)('%s forwards the host Core launch to the foreground gateway', async name => {
    const temp = root();
    const seen: NodeJS.ProcessEnv[] = [];
    try {
      const code = await plugin[name].run({
        args: ['--config', join(temp.directory, 'connections', 'config.json')],
        root: temp.directory,
        sandbox: host,
        gateway: async (_file, options) => { seen.push(options?.env ?? {}); return 0; },
      }, { nativeGateway: { coreLaunch: launch } });
      expect(code).toBe(0);
      expect(seen).toHaveLength(1);
      expect(JSON.parse(seen[0]!.BOTMUX_NATIVE_GATEWAY_CORE_LAUNCH!)).toEqual(launch);
    } finally { temp.cleanup(); }
  });

  it('rejects malformed usage through the existing exit-2 path for both names', async () => {
    for (const name of ['dingtalk', 'dingtalk-plugin'] as const) {
      const output: string[] = [];
      expect(await plugin[name].run({ args: ['start'], sandbox: host, print: line => output.push(line) })).toBe(2);
      expect(output.length).toBeGreaterThan(0);
    }
  });
});
