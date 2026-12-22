import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import {
  fakeDingtalkConnectionControlDir,
  publishFakeDingtalkMessage,
} from './fixtures/fake-dingtalk-transport.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function execute(command, args, options) {
  const { env, cwd, timeoutMs = 90_000, allowFailure = false } = options;
  const child = spawn(command, args, { env, cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout = `${stdout}${chunk}`.slice(-131_072); });
  child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-131_072); });
  let timedOut = false;
  let hardTimer;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
    hardTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    hardTimer.unref();
  }, timeoutMs);
  timer.unref();
  try {
    const [code, signal] = await once(child, 'close');
    if (!allowFailure && (code !== 0 || timedOut)) {
      throw new Error(`Dual-connection command failed${timedOut ? ' after timeout' : ''}: ${args.join(' ')}\nexit=${code ?? signal}\nstdout=${stdout}\nstderr=${stderr}`);
    }
    return { code, signal, stdout, stderr };
  } finally {
    clearTimeout(timer);
    clearTimeout(hardTimer);
  }
}

async function waitFor(label, predicate, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) { lastError = error; }
    await delay(100);
  }
  throw new Error(`Dual-connection timeout: ${label}`, { cause: lastError });
}

async function lines(file) {
  const text = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const complete = text.endsWith('\n') ? text : text.slice(0, text.lastIndexOf('\n') + 1);
  return complete.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

/** Read only the assigned range key; never print or persist the Core environment. */
async function actualCoreProxyBase(pid) {
  if (process.platform !== 'linux') {
    throw new Error('The dual-connection actual-process range probe currently requires Linux /proc.');
  }
  const entries = (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0');
  const item = entries.find(entry => entry.startsWith('BOTMUX_CORE_WEB_PROXY_BASE_PORT='));
  const value = Number(item?.slice('BOTMUX_CORE_WEB_PROXY_BASE_PORT='.length));
  assert(Number.isSafeInteger(value) && value > 0 && value <= 65_535, 'managed Core must receive its derived proxy base');
  return value;
}

export async function runDingtalkDualConnectionIntegration({ coreCli, pluginRoot, pluginArchive, nodeBin }) {
  assert.equal(process.env.BOTMUX_FENCED_RUN, '1');
  assert(path.isAbsolute(coreCli) && path.isAbsolute(pluginRoot));
  // The Core CLI and the fixture subprocesses must run under the explicitly
  // selected Node executable (BOTMUX_NODE_BIN), not the Bun runtime that may be
  // executing this harness. Callers pass the resolved binary explicitly.
  const selectedNodeBin = nodeBin || process.env.BOTMUX_NODE_BIN || process.execPath;
  if (pluginArchive) {
    assert(path.isAbsolute(pluginArchive.archive) && /^sha512-[A-Za-z0-9+/]+={0,2}$/.test(pluginArchive.integrity));
    assert(path.isAbsolute(pluginArchive.lifecycleMarker));
  }
  const outerHome = process.env.HOME;
  assert(outerHome && path.isAbsolute(outerHome));
  const home = await mkdtemp(path.join(outerHome, 'dingtalk-dual-home-'));
  const testRoot = await mkdtemp(path.join(home, 'runtime-'));
  const configHome = path.join(home, '.botmux');
  const dingtalkRoot = path.join(configHome, 'dingtalk');
  const controlRoot = path.join(testRoot, 'fake-transport');
  const bin = path.join(testRoot, 'bin');
  const codexHome = path.join(testRoot, 'codex-home');
  const agentLog = path.join(testRoot, 'fake-agent.ndjson');
  for (const directory of [configHome, dingtalkRoot, controlRoot, bin, codexHome]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  }

  const usedPorts = new Set();
  async function uniquePort() {
    for (;;) {
      const server = createServer();
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert(address && typeof address === 'object');
      const port = address.port;
      await new Promise(resolve => server.close(resolve));
      if (!usedPorts.has(port)) { usedPorts.add(port); return port; }
    }
  }
  const dashboardPort = await uniquePort();
  const controllerPort = await uniquePort();
  const webProxyBasePort = await uniquePort();

  const connections = [];
  for (const name of ['a', 'b']) {
    const clientId = `integration-client-${name}`;
    const connectionDir = path.join(dingtalkRoot, 'connections', createHash('sha256').update(clientId).digest('hex'));
    const secretDir = path.join(connectionDir, 'secrets');
    const stateDir = path.join(connectionDir, 'core-data');
    const workspace = path.join(testRoot, `workspace-${name}`);
    for (const directory of [path.dirname(connectionDir), connectionDir, secretDir, stateDir, workspace]) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await chmod(directory, 0o700);
    }
    const configFile = path.join(connectionDir, 'config.json');
    const secretFile = path.join(secretDir, 'integration.secret');
    const corePort = await uniquePort();
    await writeFile(secretFile, `integration-only-secret-${name}\n`, { mode: 0o600, flag: 'wx' });
    await writeFile(configFile, `${JSON.stringify({
      version: 1,
      clientId,
      corpId: `integration-corp-${name}`,
      robotCode: `integration-robot-${name}`,
      allowedUsers: ['integration-user'],
      admins: ['integration-user'],
      groupSessionMode: 'per_user',
      hideLocalAddresses: true,
      secretFile,
      displayName: `Offline integration ${name.toUpperCase()}`,
      managedCore: {
        botId: `local_dingtalk_integration_${name}`,
        cli: 'codex-app',
        backend: 'pty',
        workingDirectory: workspace,
        stateDir,
        port: corePort,
      },
    }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    const configId = createHash('sha256').update(await realpath(configFile)).digest('hex');
    const controlDir = fakeDingtalkConnectionControlDir(controlRoot, configFile);
    connections.push({
      name, clientId, configFile, configId, connectionDir, corePort, controlDir,
      eventsFile: path.join(controlDir, 'events.ndjson'),
      stateFile: path.join(connectionDir, 'state.json'),
      events: () => lines(path.join(controlDir, 'events.ndjson')),
    });
  }
  const [a, b] = connections;
  await writeFile(path.join(dingtalkRoot, 'fleet-desired.json'), `${JSON.stringify({
    version: 1,
    connections: Object.fromEntries(connections.map(connection => [connection.configId, {
      desired: 'stopped', updatedAt: new Date().toISOString(),
    }])),
  }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });

  const fakeAgent = path.join(pluginRoot, 'test', 'integration', 'fixtures', 'fake-agent-cli.mjs');
  const factory = path.join(pluginRoot, 'test', 'integration', 'fixtures', 'fake-gateway-factory.mjs');
  const shellQuote = value => `'${String(value).replace(/'/g, `'\''`)}'`;
  const codex = path.join(bin, 'codex');
  await writeFile(codex, `#!/bin/sh\nexport FAKE_AGENT_LOG=${shellQuote(agentLog)}\nexport FAKE_AGENT_REPLY=${shellQuote('fake-agent-answer:')}\nexec ${shellQuote(selectedNodeBin)} ${shellQuote(fakeAgent)} "$@"\n`, { mode: 0o700 });
  await chmod(codex, 0o700);

  const dashboardTokenFile = path.join(configHome, '.dashboard-token');
  await writeFile(path.join(configHome, 'bots.json'), '[]\n', { mode: 0o600, flag: 'wx' });
  await writeFile(path.join(configHome, '.env'), '', { mode: 0o600, flag: 'wx' });
  await writeFile(dashboardTokenFile, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  await writeFile(path.join(configHome, '.dashboard-secret'), randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
    BOTS_CONFIG: path.join(configHome, 'bots.json'),
    SESSION_DATA_DIR: path.join(configHome, 'data'),
    CODEX_HOME: codexHome,
    BOTMUX_FENCED_RUN: '1',
    BOTMUX_DINGTALK_ROOT: dingtalkRoot,
    BOTMUX_DINGTALK_GATEWAY_FACTORY: factory,
    BOTMUX_DINGTALK_FAKE_CONTROL_DIR: controlRoot,
    BOTMUX_DINGTALK_FAKE_PER_CONNECTION: '1',
    BOTMUX_DINGTALK_FAKE_CORE_DIAGNOSTICS: '1',
    BOTMUX_DINGTALK_CONTROLLER_PORT: String(controllerPort),
    BOTMUX_DASHBOARD_HOST: '127.0.0.1',
    BOTMUX_DASHBOARD_PORT: String(dashboardPort),
    BOTMUX_WEB_PROXY_BASE_PORT: String(webProxyBasePort),
    NO_PROXY: '127.0.0.1,localhost',
    ...(pluginArchive ? { npm_config_offline: 'true' } : {}),
  };
  const core = (args, options = {}) => execute(selectedNodeBin, [coreCli, ...args], { env, cwd: home, ...options });
  let origin = `http://127.0.0.1:${dashboardPort}`;
  let dashboardToken = '';
  async function dashboardSummary() {
    const response = await fetch(`${origin}/api/plugins/dashboard-summaries`, {
      headers: { cookie: `botmux_dashboard_token=${dashboardToken}` },
      signal: AbortSignal.timeout(4_000),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(`Dual Dashboard summary failed with ${response.status}`);
    return body.plugins?.find(plugin => plugin.pluginId === 'dingtalk');
  }

  const descriptorFile = path.join(dingtalkRoot, 'controller.json');
  const tokenFile = path.join(configHome, 'plugins', 'dingtalk', 'private', 'card-actions.token');
  const readDescriptor = async () => JSON.parse(await readFile(descriptorFile, 'utf8'));
  const readGeneration = async connection => {
    const files = (await readdir(connection.connectionDir)).filter(name => /^managed-core-.+\.json$/.test(name));
    assert.equal(files.length, 1, `${connection.name} must have exactly one Core generation record`);
    return JSON.parse(await readFile(path.join(connection.connectionDir, files[0]), 'utf8'));
  };
  const assertLiveGeneration = generation => {
    assert(generation.core?.pid > 1 && generation.gateway?.pid > 1);
    assert(generation.core.processStart && generation.gateway.processStart);
    assert.notEqual(generation.core.pid, generation.gateway.pid);
    process.kill(generation.core.pid, 0);
    process.kill(generation.gateway.pid, 0);
  };

  let daemonStarted = false;
  let serviceStarted = false;
  let stage = 'startup';
  try {
    console.log(`[dual] start isolated Core and install/enable the ${pluginArchive ? 'verified tarball' : 'linked'} plugin`);
    daemonStarted = true;
    await core(['start', '--allow-empty'], { timeoutMs: 120_000 });
    const actualDashboardPort = await waitFor('actual Dashboard port', async () => {
      const value = Number(await readFile(path.join(configHome, '.dashboard-port'), 'utf8').catch(() => ''));
      return value > 0 ? value : undefined;
    });
    origin = `http://127.0.0.1:${actualDashboardPort}`;
    dashboardToken = (await readFile(dashboardTokenFile, 'utf8')).trim();
    await waitFor('Dashboard health', async () => {
      try { return (await fetch(`${origin}/__health`, { signal: AbortSignal.timeout(1_000) })).ok; }
      catch { return false; }
    });
    let installMode = 'link';
    if (pluginArchive) {
      const registryFile = path.join(configHome, 'plugins-registry.json');
      const registry = JSON.parse(await readFile(registryFile, 'utf8').catch(() => '{"revision":0}'));
      const revision = registry.revision ?? 0;
      assert(Number.isSafeInteger(revision) && revision >= 0);
      const packageManifest = JSON.parse(await readFile(path.join(pluginRoot, 'package.json'), 'utf8'));
      const guard = {
        id: 'dingtalk', packageName: packageManifest.name, version: packageManifest.version,
        expectedState: null,
        authorityDigest: createHash('sha256').update(dashboardToken).digest('hex'),
        expectedRevision: createHash('sha256').update(`plugin-registry-revision:${revision}`).digest('hex'),
        integrity: pluginArchive.integrity,
      };
      await core(['plugin', 'install-verified', `file:${pluginArchive.archive}`, '--guard-json', JSON.stringify(guard)]);
      installMode = 'verified-tarball';
      assert(!existsSync(pluginArchive.lifecycleMarker), 'dual guarded install must not execute the tarball preinstall');
      assert(!existsSync(path.join(configHome, 'plugins', 'dingtalk', 'node_modules')));
      assert(existsSync(path.join(configHome, 'plugins', 'dingtalk', 'dist', 'LICENSE')));
    } else {
      await core(['plugin', 'install', pluginRoot, '--link']);
    }
    await core(['plugin', 'enable', 'dingtalk']);
    const initialStatus = await core(['dingtalk-plugin', 'status', '--json']);
    assert.equal(JSON.parse(initialStatus.stdout).length, 2);

    stage = 'service start and controller descriptor';
    serviceStarted = true;
    await core(['plugin', 'service', 'start', 'dingtalk'], { timeoutMs: 120_000 });
    const descriptor = await waitFor('published controller descriptor', readDescriptor);
    assert.equal(descriptor.endpoint, `http://127.0.0.1:${controllerPort}`);
    assert.equal(descriptor.tokenFile, tokenFile);
    assert(descriptor.pid > 1 && descriptor.processStart);
    process.kill(descriptor.pid, 0);
    const tokenStat = await lstat(tokenFile);
    assert(tokenStat.isFile() && (tokenStat.mode & 0o777) === 0o600, 'controller token file must stay private');
    const tokenValue = await readFile(tokenFile, 'utf8');
    assert(/^[A-Za-z0-9_-]{43,256}$/.test(tokenValue.trim()));

    stage = 'independent CLI starts';
    for (const connection of connections) {
      const started = await core(['dingtalk-plugin', 'start', '--config', connection.configFile, '--json'], { timeoutMs: 120_000 });
      assert.equal(JSON.parse(started.stdout).ok, true, `start ${connection.name}`);
      await waitFor(`${connection.name} Stream connected`, async () => (await connection.events()).some(event => event.type === 'stream_connected'), 90_000);
    }
    const [generationA, generationB] = await Promise.all(connections.map(readGeneration));
    assertLiveGeneration(generationA);
    assertLiveGeneration(generationB);
    const fourPids = [generationA.core.pid, generationA.gateway.pid, generationB.core.pid, generationB.gateway.pid];
    assert.equal(new Set(fourPids).size, 4, 'two connections require separate gateway and dedicated Core processes');
    assert(!fourPids.includes(descriptor.pid), 'gateway/Core processes must be separate from the controller');

    const ranges = new Map();
    for (const [connection, generation] of [[a, generationA], [b, generationB]]) {
      ranges.set(connection.name, await actualCoreProxyBase(generation.core.pid));
    }
    assert(Math.abs(ranges.get('a') - ranges.get('b')) >= 100, '100-port proxy ranges must not overlap');
    for (const connection of connections) {
      for (const base of ranges.values()) {
        assert(connection.corePort < base || connection.corePort >= base + 100,
          `${connection.name} Core listener must not fall inside either proxy range`);
      }
    }
    const summary = await waitFor('two online connections in Dashboard summary', async () => {
      const value = await dashboardSummary();
      return value?.status === 'ok' && value.items?.[0]?.count === 2 && value.items[0].status === 'online' ? value : undefined;
    });
    assert(summary);

    stage = 'initial concurrent turns before any restart';
    const [initialA, initialB] = await Promise.all([send(a, 'dual-a-0'), send(b, 'dual-b-0')]);
    assert.notEqual(initialA.task.sessionId, initialB.task.sessionId);
    assert.notEqual(initialA.task.triggerId, initialB.task.triggerId);

    stage = 'restart A without touching B';
    const restarted = await core(['dingtalk-plugin', 'restart', '--config', a.configFile, '--json'], { timeoutMs: 120_000 });
    assert.equal(JSON.parse(restarted.stdout).ok, true);
    await waitFor('A replacement Stream', async () => (await a.events()).filter(event => event.type === 'stream_connected').length >= 2, 90_000);
    await waitFor('A old fake stopped', async () => (await a.events()).some(event => event.type === 'fake_stopped'));
    const restartedA = await waitFor('A replacement Core generation', async () => {
      const current = await readGeneration(a);
      return current.core?.pid !== generationA.core.pid ? current : undefined;
    });
    assertLiveGeneration(restartedA);
    assert.notEqual(restartedA.gateway.pid, generationA.gateway.pid);
    assertLiveGeneration(await readGeneration(b));
    assert.equal((await readGeneration(b)).core.pid, generationB.core.pid, 'A restart must not replace B Core');
    assert.equal(await actualCoreProxyBase(restartedA.core.pid), ranges.get('a'), 'unchanged topology must retain A range');
    assert.equal(await actualCoreProxyBase(generationB.core.pid), ranges.get('b'));
    assert.equal(await readFile(descriptorFile, 'utf8'), JSON.stringify(descriptor), 'connection restart must retain controller identity');
    assert.equal(await readFile(tokenFile, 'utf8'), tokenValue, 'connection restart must retain the host token file');
    await waitFor('summary online after A restart', async () => {
      const value = await dashboardSummary();
      return value?.status === 'ok' && value.items?.[0]?.count === 2 && value.items[0].status === 'online';
    });

    stage = 'message isolation and trigger/result';
    async function send(connection, id) {
      const marker = `${id}-${connection.name}-unique-payload`;
      const message = {
        msgId: id,
        conversationType: '1',
        conversationId: `integration-single-${connection.name}`,
        senderStaffId: 'integration-user',
        senderCorpId: `integration-corp-${connection.name}`,
        chatbotCorpId: `integration-corp-${connection.name}`,
        robotCode: `integration-robot-${connection.name}`,
        isInAtList: true,
        msgtype: 'text',
        text: { content: marker },
        sessionWebhook: `https://api.dingtalk.com/fake/session-webhook?session=${connection.name}`,
        sessionWebhookExpiredTime: Date.now() + 600_000,
      };
      await publishFakeDingtalkMessage(connection.controlDir, id, message);
      const task = await waitFor(`${id} completed`, async () => {
        const state = JSON.parse(await readFile(connection.stateFile, 'utf8').catch(() => '{}'));
        return Object.values(state.tasks ?? {}).find(item => item.message?.messageId === id && item.phase === 'done');
      }, 90_000);
      await waitFor(`${id} exact reply`, async () => (await connection.events()).find(event => event.type === 'webhook_reply' && event.text?.includes(marker)));
      await waitFor(`${id} ACK`, async () => (await connection.events()).find(event => event.type === 'stream_send' && event.messageId === id && event.code === 200));
      return { task, marker };
    }
    const [turnA, turnB] = await Promise.all([send(a, 'dual-a-1'), send(b, 'dual-b-1')]);
    assert.notEqual(turnA.task.sessionId, turnB.task.sessionId);
    assert.notEqual(turnA.task.triggerId, turnB.task.triggerId);
    assert.equal(turnA.task.sessionId, initialA.task.sessionId, 'A restart must resume only A session');
    assert.equal(turnB.task.sessionId, initialB.task.sessionId, 'B must retain B session during A restart');
    assert.notEqual(turnA.task.triggerId, initialA.task.triggerId);
    assert.notEqual(turnB.task.triggerId, initialB.task.triggerId);
    assert(!JSON.stringify(await a.events()).includes(turnB.marker), 'B payload/reply leaked into A transport');
    assert(!JSON.stringify(await b.events()).includes(turnA.marker), 'A payload/reply leaked into B transport');
    const agentEntries = await lines(agentLog);
    const agentA = agentEntries.find(entry => entry.method === 'turn/start' && JSON.stringify(entry).includes(turnA.marker));
    const agentB = agentEntries.find(entry => entry.method === 'turn/start' && JSON.stringify(entry).includes(turnB.marker));
    assert(agentA?.fakeAgentPid > 1 && agentB?.fakeAgentPid > 1);
    assert.notEqual(agentA.fakeAgentPid, agentB.fakeAgentPid, 'isolated Cores must not share one fake agent process');

    stage = 'stop A without touching B';
    const stoppedA = await core(['dingtalk-plugin', 'stop', '--config', a.configFile, '--json'], { timeoutMs: 120_000 });
    assert.equal(JSON.parse(stoppedA.stdout).ok, true);
    await waitFor('A current fake stopped', async () => (await a.events()).filter(event => event.type === 'fake_stopped').length >= 2, 90_000);
    assert(!(await b.events()).some(event => event.type === 'fake_stopped'), 'A stop must not stop B transport');
    assertLiveGeneration(await readGeneration(b));
    const turnB2 = await send(b, 'dual-b-2');
    assert.equal(turnB2.task.sessionId, turnB.task.sessionId, 'B second turn must continue its own session');
    assert.notEqual(turnB2.task.triggerId, turnB.task.triggerId, 'B continuation requires a new exact trigger');

    const stoppedB = await core(['dingtalk-plugin', 'stop', '--config', b.configFile, '--json'], { timeoutMs: 120_000 });
    assert.equal(JSON.parse(stoppedB.stdout).ok, true);
    await waitFor('B fake stopped', async () => (await b.events()).some(event => event.type === 'fake_stopped'), 90_000);
    assert.equal(await readFile(descriptorFile, 'utf8'), JSON.stringify(descriptor), 'connection stop must not remove the live controller descriptor');
    assert.equal(await readFile(tokenFile, 'utf8'), tokenValue);
    await waitFor('offline summary after both connection stops', async () => {
      const value = await dashboardSummary();
      return value?.status === 'ok' && value.items?.[0]?.count === 2 && value.items[0].status === 'offline';
    });

    stage = 'service stop and descriptor cleanup';
    await core(['plugin', 'service', 'stop', 'dingtalk'], { timeoutMs: 120_000 });
    serviceStarted = false;
    await waitFor('controller descriptor removed with service', async () => {
      try { await lstat(descriptorFile); return false; }
      catch (error) { return error.code === 'ENOENT'; }
    });
    assert.equal(await readFile(tokenFile, 'utf8'), tokenValue, 'service stop must preserve the host-owned token for the next generation');

    console.log(JSON.stringify({
      result: 'PASS',
      installMode,
      connections: 2,
      gatewayPids: [restartedA.gateway.pid, generationB.gateway.pid],
      corePids: [restartedA.core.pid, generationB.core.pid],
      proxyRanges: [ranges.get('a'), ranges.get('b')],
      messageIsolation: true,
      stopIsolation: true,
      continuationObserved: true,
      controllerDescriptorDeleted: true,
      tokenFilePreserved: true,
      realDingTalkAccess: false,
    }, null, 2));
  } catch (error) {
    console.error(`[dual] failed during ${stage}`);
    for (const connection of connections) {
      const events = await connection.events().catch(() => []);
      console.error(`[dual] ${connection.name} events: ${JSON.stringify(events.slice(-20))}`);
    }
    const status = await core(['plugin', 'service', 'status'], { allowFailure: true, timeoutMs: 20_000 }).catch(() => undefined);
    if (status?.stdout.trim()) console.error(`[dual] service status:\n${status.stdout}`);
    for (const stream of ['out', 'err']) {
      const log = await readFile(path.join(configHome, 'plugin-supervisor', 'logs', `dingtalk-${stream}.log`), 'utf8').catch(() => '');
      if (log) console.error(`[dual] service ${stream} tail:\n${log.slice(-16_000)}`);
    }
    const gatewayLogDir = path.join(dingtalkRoot, 'logs');
    for (const name of await readdir(gatewayLogDir).catch(() => [])) {
      if (!name.endsWith('.log')) continue;
      const log = await readFile(path.join(gatewayLogDir, name), 'utf8').catch(() => '');
      if (log) console.error(`[dual] gateway ${name} tail:\n${log.slice(-12_000)}`);
    }
    for (const connection of connections) {
      for (const name of ['core-out.log', 'core-err.log', 'runtime.json', 'controller-runtime.json', 'state.json']) {
        const log = await readFile(path.join(connection.connectionDir, name), 'utf8').catch(() => '');
        const limit = name.endsWith('.json') ? 12_000 : 3_000;
        if (log) console.error(`[dual] ${connection.name}/${name} tail:\n${log.slice(-limit)}`);
      }
    }
    const agentDiagnostics = await lines(agentLog).catch(() => []);
    const relevantAgentEvents = agentDiagnostics.filter(entry => entry.method === 'turn/start'
      || entry.method === 'fake/turn-settled' || entry.method === 'fake/error');
    if (relevantAgentEvents.length) console.error(`[dual] fake agent turns:\n${JSON.stringify(relevantAgentEvents)}`);
    throw error;
  } finally {
    if (serviceStarted) await core(['plugin', 'service', 'stop', 'dingtalk'], { allowFailure: true, timeoutMs: 60_000 });
    if (daemonStarted) {
      await core(['plugin', 'service', 'stop', '--all'], { allowFailure: true, timeoutMs: 60_000 });
      await core(['stop'], { allowFailure: true, timeoutMs: 60_000 });
    }
  }
}
