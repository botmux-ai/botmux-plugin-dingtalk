import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'bun:test';
import plugin from '../src/cli/index.js';
import { runDingtalkSetup } from '../src/cli/dingtalk/setup.js';
import { hasParsableDingtalkConfig } from '../src/im/dingtalk/config/fleet-config-presence.js';
import { dingtalkDesiredStatePath } from '../src/im/dingtalk/config/fleet-desired-state.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';
import { dingtalkTemp } from './helpers/dingtalk.js';

describe('DingTalk source handoff through the public plugin CLI', () => {
  it.each(['dingtalk', 'dingtalk-plugin'] as const)('%s selects setup without entering a credential prompt', async name => {
    const temp = dingtalkTemp();
    try {
      let calls = 0;
      const result = await plugin[name].run({
        args: ['setup'], root: temp.directory,
        setup: async options => {
          calls++;
          expect(options.interactive).toBeUndefined();
          return 0;
        },
      });
      expect(result).toBe(0);
      expect(calls).toBe(1);
    } finally { temp.cleanup(); }
  });

  it('does not prompt or create storage for piped/noninteractive setup', async () => {
    const temp = dingtalkTemp();
    try {
      expect(await runDingtalkSetup({
        interactive: false, root: temp.directory,
        prompter: {
          ask: async () => { throw new Error('unexpected credential prompt'); },
          write: () => { throw new Error('unexpected prompter'); },
        },
      })).toBe(2);
      expect(existsSync(join(temp.directory, 'bots.json'))).toBe(false);
    } finally { temp.cleanup(); }
  });

  it('first-run cancellation does not create or migrate Feishu configuration', async () => {
    const temp = dingtalkTemp(), root = join(temp.directory, '.botmux', 'dingtalk');
    const answers = ['client', 'fixture-secret', 'DingTalk', 'codex', temp.directory, 'pty', '', '19130', 'no'];
    try {
      expect(await runDingtalkSetup({
        interactive: true, root,
        prompter: { ask: async () => answers.shift()!, write: () => {} },
      })).toBe(0);
      expect(existsSync(join(temp.directory, '.botmux', 'bots.json'))).toBe(false);
      expect(existsSync(join(temp.directory, '.botmux', '.env'))).toBe(false);
      expect(existsSync(root)).toBe(false);
    } finally { temp.cleanup(); }
  });

  it('recognizes a DingTalk-only host even when desired state needs repair', async () => {
    const fixture = await dingtalkRuntimeFixture();
    try {
      expect(hasParsableDingtalkConfig(fixture.root)).toBe(true);
      writeFileSync(dingtalkDesiredStatePath(fixture.root), '{broken', { mode: 0o600 });
      expect(hasParsableDingtalkConfig(fixture.root)).toBe(true);
    } finally { fixture.cleanup(); }
  });
});
