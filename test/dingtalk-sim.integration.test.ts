// Include this real-Core simulation in the complete bun:test run (41 files /
// 470 cases):
//   export BOTMUX_CORE_CHECKOUT=/absolute/path/to/prebuilt/core
//   bun run test:unit
// Without it, this test is intentionally skipped (469 passed, 1 skipped).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { expect, it } from 'bun:test';
import { DingTalkSim, paths, wait } from './helpers/dingtalk-sim.mjs';
import { releaseDingtalkCorePorts, reserveDingtalkCorePort } from './helpers/dingtalk-core-port.js';
import { resolveNodeExecutable } from './helpers/ts-runner.js';
import { runDingtalkSetup } from '../src/cli/dingtalk/setup.js';
import { runDingtalkIdentify } from '../src/cli/dingtalk/identify.js';
import { runDingtalkIdentityChallenge } from '../src/im/dingtalk/protocol/identity-challenge.js';
import { DingtalkStream, type DingtalkStreamOptions } from '../src/im/dingtalk/protocol/transport.js';
import { dingtalkConfigPath, dingtalkConfigId } from '../src/im/dingtalk/config/discovery.js';
import { readDingtalkConfiguration } from '../src/im/dingtalk/config/store.js';
import { readDingtalkSecret } from '../src/im/dingtalk/config/config.js';
import { runDingtalkGateway } from '../src/im/dingtalk/gateway/command.js';
import { createDingtalkGateway } from '../src/im/dingtalk/gateway/runtime.js';
import { readDingtalkRuntime } from '../src/im/dingtalk/config/runtime.js';
import { NATIVE_GATEWAY_CORE_LAUNCH_ENV } from '@botmux-ai/native-gateway-sdk';
import {
  fleetProcessIdentityRuntime,
  signalAttestedFleetProcess,
} from '../src/shared/process-identity.js';

const coreCheckout = process.env.BOTMUX_CORE_CHECKOUT;
const coreEntry = coreCheckout ? join(coreCheckout, 'dist', 'index-core-only.js') : undefined;
const runIntegration = coreEntry && existsSync(coreEntry) ? it : it.skip;

runIntegration('pairs, identifies, runs a dedicated ca7 Core and delivers through the real DingTalk gateway', async () => {
  const home = realpathSync(await import('node:fs/promises').then(fs => fs.mkdtemp(join(tmpdir(), 'dingtalk-plugin-sim-'))));
  const root = join(home, '.botmux', 'dingtalk'), workspace = join(home, 'workspace'), bin = join(home, 'bin');
  const config = dingtalkConfigPath('sim-client', root), clientDir = dirname(config);
  const state = join(clientDir, 'state.json'), runtime = join(clientDir, 'runtime.json');
  const sim = new DingTalkSim(), abort = new AbortController();
  const output: string[] = [];
  const fakeLog = join(home, 'fake-turns.jsonl'), releaseCli = join(home, 'finish-turns');
  const corePort = await reserveDingtalkCorePort();
  const node = resolveNodeExecutable()!;
  const marker = 'http://127.0.0.1:17771/debug';
  const answer = `${'填'.repeat(999)}😀\n仿真回复 😀\n\`\`\`text\n${marker}\n${workspace}/src/demo.ts\n\`\`\`\n  `;
  let running: Promise<number> | undefined;
  const task = (id: string): any => existsSync(state)
    && Object.values(JSON.parse(readFileSync(state, 'utf8')).tasks).find((row: any) => row.message.messageId === id);
  try {
    for (const directory of [root, workspace, bin]) mkdirSync(directory, { recursive: true, mode: 0o700 });
    await sim.start();
    const endpoints = new Map([
      ['/v1.0/gateway/connections/open', 'api.dingtalk.com'], ['/v1.0/oauth2/accessToken', 'api.dingtalk.com'],
      ['/v1.0/robot/oToMessages/batchSend', 'api.dingtalk.com'], ['/v1.0/robot/groupMessages/send', 'api.dingtalk.com'],
      ['/robot/sendBySession', 'oapi.dingtalk.com'],
    ]);
    const transport: Pick<DingtalkStreamOptions, 'request' | 'socketFactory'> = {
      request(input, init) {
        const url = new URL(String(input));
        assert.ok(endpoints.has(url.pathname));
        assert.equal(url.origin, `https://${endpoints.get(url.pathname)}`);
        return fetch(sim.base + url.pathname + url.search, init);
      },
      socketFactory(input, options) {
        const url = new URL(input);
        assert.equal(url.origin, 'wss://wss-open-connection-cn-hz.dingtalk.com');
        return new WebSocket(sim.base.replace('http:', 'ws:') + url.pathname + url.search, options);
      },
    };
    const answers = ['sim-client', 'fixture-only', 'Offline', 'codex-app', workspace, 'pty', '', String(corePort), 'yes'];
    const setup = await runDingtalkSetup({
      interactive: true, root,
      prompter: { ask: async () => answers.shift()!, write: line => output.push(line) },
      challenge: options => runDingtalkIdentityChallenge({
        ...options,
        onChallenge: code => {
          options.onChallenge(code);
          sim.frame(sim.message('setup', code));
        },
        createStream: settings => new DingtalkStream({ ...settings, ...transport }),
      }),
    });
    expect(setup).toBe(0);
    expect(statSync(config).mode & 0o777).toBe(0o600);
    const saved = readDingtalkConfiguration(config, root).config;
    expect(statSync(saved.secretFile!).mode & 0o777).toBe(0o600);
    expect(output.join('\n')).not.toContain('fixture-only');

    const identity = join(home, 'identity.json');
    const identifying = runDingtalkIdentify({
      ...saved, secret: () => readDingtalkSecret(saved), botRoot: clientDir, output: identity,
      onChallenge: code => { sim.frame(sim.message('identify', code)); },
    }, { createStream: settings => new DingtalkStream({ ...settings, ...transport }) });
    await identifying;
    expect(JSON.parse(readFileSync(identity, 'utf8')).staffId).toBe('alice');
    expect(statSync(identity).mode & 0o777).toBe(0o600);

    const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
    writeFileSync(releaseCli, 'ready');
    writeFileSync(join(bin, 'codex'), `#!/bin/sh\nexport FAKE_CODEX_FINAL_TEXT=${quote(answer)} FAKE_CODEX_LOG=${quote(fakeLog)} FAKE_CODEX_FINISH_GATE=${quote(releaseCli)}\nexec ${quote(node)} ${quote(fileURLToPath(new URL('./fixtures/fake-codex-app-server.mjs', import.meta.url)))} "$@"\n`, { mode: 0o700 });
    const env: NodeJS.ProcessEnv = {
      HOME: home, USERPROFILE: home, PATH: `${bin}:/usr/bin:/bin`,
      BOTMUX_DINGTALK_ROOT: root,
      [NATIVE_GATEWAY_CORE_LAUNCH_ENV]: JSON.stringify({ schemaVersion: 1, command: node, args: [coreEntry!] }),
    };
    const streamOpensBeforeGateway = sim.count(paths.open);
    running = runDingtalkGateway(config, {
      env, signal: abort.signal, pollMs: 25,
      createGateway: options => createDingtalkGateway({ ...options, ...transport }),
    });
    await wait('gateway connected', () => readDingtalkRuntime(runtime, root)?.phase === 'connected' && sim.peers.length > 0, 60_000);
    const id = dingtalkConfigId(config);
    const generation = JSON.parse(readFileSync(join(clientDir, `managed-core-${id}.json`), 'utf8'));
    expect(generation.core.pid).not.toBe(generation.gateway.pid);
    expect(generation.gateway.pid).toBe(process.pid);
    expect(sim.count(paths.open)).toBe(streamOpensBeforeGateway + 1);

    const ack = await sim.ack(sim.message('short', '短回复'));
    expect(ack.code).toBe(200);
    await wait('short turn done', () => task('short')?.phase === 'done', 60_000);
    const chunks = sim.calls.filter((call: any) => call.path === paths.passive).map((call: any) => call.body.markdown.text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toContain('仿真回复');
    expect(chunks.every((text: string) => text.trim() && Buffer.byteLength(text) <= 3000 && !text.includes('�'))).toBe(true);
    expect(chunks.at(-1)).not.toContain(marker);
    expect(chunks.at(-1)).not.toContain(workspace);
    expect(readFileSync(fakeLog, 'utf8')).toContain('turn/start');
    expect(sim.count(paths.oauth)).toBe(0);

    await sim.ack(sim.message('denied', '主动投递', { sessionWebhookExpiredTime: 0 }));
    await wait('proactive refusal is terminal', () => task('denied')?.phase === 'failed');
    expect(task('denied').failureReason).toBe('proactive_permission_denied');
    expect(sim.count(paths.single)).toBe(1);
    expect(sim.errors).toEqual([]);

    abort.abort();
    expect(await running).toBe(0);
    running = undefined;
    await wait('dedicated Core stopped', () => !existsSync(join(clientDir, `managed-core-${id}.json`)));
  } finally {
    abort.abort();
    if (running) await Promise.race([running, delay(20_000)]);
    if (existsSync(config)) {
      const generationFile = join(clientDir, `managed-core-${dingtalkConfigId(config)}.json`);
      if (existsSync(generationFile)) {
        const record = JSON.parse(readFileSync(generationFile, 'utf8'));
        const commandLine = fleetProcessIdentityRuntime.readCommandLine(record.core.pid);
        if (commandLine?.includes('index-core-only')) {
          signalAttestedFleetProcess({ ...record.core, commandLine }, 'SIGKILL');
        }
      }
    }
    await releaseDingtalkCorePorts();
    if (sim.http) await sim.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 150_000);
