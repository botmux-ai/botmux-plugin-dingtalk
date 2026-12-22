import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'bun:test';
import { isDingtalkRunnerMain } from '../src/service/runner.js';
import { nodeTsRunnerPrefix } from './helpers/ts-runner.js';

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test port');
  const port = address.port;
  await new Promise<void>(done => server.close(() => done()));
  return port;
}

describe('DingTalk linked service runner', () => {
  it('recognizes a symlinked runner by realpath', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'dingtalk-runner-path-')));
    try {
      const target = join(root, 'target.js'), linked = join(root, 'linked.js');
      writeFileSync(target, '');
      symlinkSync(target, linked);
      expect(isDingtalkRunnerMain(linked, target)).toBe(true);
      expect(isDingtalkRunnerMain(join(root, 'other.js'), target)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('starts through a linked dist/service/runner.js, publishes a descriptor and drains on SIGTERM', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'dingtalk-linked-runner-')));
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const port = await freePort();
      const pluginRoot = join(root, 'linked-plugin');
      const linked = join(pluginRoot, 'dist', 'service', 'runner.js');
      mkdirSync(dirnameFor(linked), { recursive: true, mode: 0o700 });
      const target = fileURLToPath(new URL('../dist/service/runner.js', import.meta.url));
      symlinkSync(target, linked);
      const dataRoot = join(root, '.botmux', 'dingtalk');
      const runner = nodeTsRunnerPrefix();
      child = spawn(runner.command, [...runner.prefixArgs, linked], {
        cwd: root,
        env: {
          ...process.env,
          HOME: root,
          PORT: String(port),
          BOTMUX_DINGTALK_CONTROLLER_PORT: String(port),
          BOTMUX_DINGTALK_ROOT: dataRoot,
          BOTMUX_PLUGIN_ID: 'dingtalk',
          BOTMUX_PLUGIN_CARD_ACTION_TOKEN: 'a'.repeat(43),
          BOTMUX_PLUGIN_HOME: join(root, '.botmux', 'plugins', 'dingtalk'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr?.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-8192); });
      child.stdout?.resume();
      const descriptor = join(dataRoot, 'controller.json');
      const deadline = Date.now() + 5_000;
      while (!existsSync(descriptor)) {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error(`linked runner exited: ${stderr}`);
        if (Date.now() >= deadline) throw new Error(`linked runner did not start: ${stderr}`);
        await new Promise(done => setTimeout(done, 10));
      }
      const published = JSON.parse(readFileSync(descriptor, 'utf8'));
      expect(published).toMatchObject({
        version: 1,
        endpoint: `http://127.0.0.1:${port}`,
        pid: child.pid,
        tokenFile: join(root, '.botmux', 'plugins', 'dingtalk', 'private', 'card-actions.token'),
      });
      expect(JSON.stringify(published)).not.toContain('a'.repeat(43));
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      const [code, signal] = await closed;
      expect({ code, signal }).toEqual({ code: 0, signal: null });
      expect(existsSync(descriptor)).toBe(false);
      expect(stderr).not.toContain('a'.repeat(43));
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await once(child, 'close');
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});

function dirnameFor(file: string): string { return resolve(file, '..'); }
