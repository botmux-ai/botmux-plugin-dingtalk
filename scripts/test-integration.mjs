import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishFakeDingtalkMessage } from '../test/integration/fixtures/fake-dingtalk-transport.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = fileURLToPath(import.meta.url);
const isChild = process.argv.includes('--fenced-child');
const tarballMode = process.argv.includes('--tarball') || process.env.BOTMUX_DINGTALK_INTEGRATION_TARBALL === '1';
const coreCli = process.env.BOTMUX_CORE_CLI
  ?? (process.env.BOTMUX_CORE_CHECKOUT ? path.join(process.env.BOTMUX_CORE_CHECKOUT, 'dist', 'cli.js') : undefined);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function requireAbsoluteFile(file, label) {
  if (!file || !path.isAbsolute(file)) throw new Error(`${label} must be an absolute path.`);
  return lstat(file).then(stat => {
    if (!stat.isFile()) throw new Error(`${label} is not a regular file: ${file}`);
  });
}

async function execute(command, args, options = {}) {
  const { env = process.env, cwd = root, timeoutMs = 90_000, allowFailure = false } = options;
  const child = spawn(command, args, {
    cwd,
    env,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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
    const result = { code, signal, stdout, stderr };
    if (!allowFailure && (code !== 0 || timedOut)) {
      throw new Error(`Command failed${timedOut ? ' after timeout' : ''}: ${path.basename(command)} ${args.join(' ')}\nexit=${code ?? signal}\nstdout=${stdout}\nstderr=${stderr}`);
    }
    return result;
  } finally {
    clearTimeout(timer);
    clearTimeout(hardTimer);
  }
}

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  const { port } = address;
  await new Promise(resolve => server.close(resolve));
  return port;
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
  throw new Error(`Timed out waiting for ${label}`, { cause: lastError });
}

async function readJsonLines(file) {
  const text = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const complete = text.endsWith('\n') ? text : text.slice(0, text.lastIndexOf('\n') + 1);
  return complete.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

async function runFencedChild() {
  assert.equal(process.env.BOTMUX_FENCED_RUN, '1', 'integration child must run inside Core fenced-run');
  assert(coreCli, 'BOTMUX_CORE_CLI is required in the fenced child');
  await requireAbsoluteFile(coreCli, 'BOTMUX_CORE_CLI');
  const home = process.env.HOME;
  assert(home && path.isAbsolute(home), 'fenced HOME must be absolute');
  const testRoot = await mkdtemp(path.join(home, 'dingtalk-plugin-integration-'));
  const configHome = path.join(home, '.botmux');
  const dingtalkRoot = path.join(configHome, 'dingtalk');
  const controlDir = path.join(testRoot, 'fake-dingtalk');
  const workspace = path.join(testRoot, 'workspace');
  const bin = path.join(testRoot, 'bin');
  const codexHome = path.join(testRoot, 'codex-home');
  const eventsFile = path.join(controlDir, 'events.ndjson');
  const events = () => readJsonLines(eventsFile);
  const agentLog = path.join(testRoot, 'fake-agent.ndjson');
  for (const directory of [testRoot, configHome, dingtalkRoot, controlDir, workspace, bin, codexHome]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  }

  const clientId = 'integration-client';
  const connectionDir = path.join(dingtalkRoot, 'connections', createHash('sha256').update(clientId).digest('hex'));
  const secretDir = path.join(connectionDir, 'secrets');
  const stateDir = path.join(connectionDir, 'core-data');
  for (const directory of [path.dirname(connectionDir), connectionDir, secretDir, stateDir]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  }
  const secretFile = path.join(secretDir, 'integration.secret');
  await writeFile(secretFile, 'integration-only-secret\n', { mode: 0o600, flag: 'wx' });
  await chmod(secretFile, 0o600);
  const corePort = await freePort();
  let dashboardPort = await freePort();
  while (dashboardPort === corePort) dashboardPort = await freePort();
  let webProxyBasePort = await freePort();
  while ([corePort, dashboardPort].includes(webProxyBasePort)) webProxyBasePort = await freePort();
  let controllerPort = await freePort();
  while ([corePort, dashboardPort, webProxyBasePort].includes(controllerPort)) controllerPort = await freePort();
  const configFile = path.join(connectionDir, 'config.json');
  const config = {
    version: 1,
    clientId,
    corpId: 'integration-corp',
    robotCode: 'integration-robot',
    allowedUsers: ['integration-user'],
    admins: ['integration-user'],
    groupSessionMode: 'per_user',
    hideLocalAddresses: true,
    secretFile,
    displayName: 'Offline integration',
    managedCore: {
      botId: 'local_dingtalk_integration',
      cli: 'codex-app',
      backend: 'pty',
      workingDirectory: workspace,
      stateDir,
      port: corePort,
    },
  };
  await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await chmod(configFile, 0o600);
  const configId = createHash('sha256').update(await realpath(configFile)).digest('hex');
  await writeFile(path.join(dingtalkRoot, 'fleet-desired.json'), `${JSON.stringify({
    version: 1,
    connections: { [configId]: { desired: 'stopped', updatedAt: new Date().toISOString() } },
  }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });

  const fixture = path.join(root, 'test', 'integration', 'fixtures', 'fake-agent-cli.mjs');
  const factory = path.join(root, 'test', 'integration', 'fixtures', 'fake-gateway-factory.mjs');
  const shellQuote = value => `'${String(value).replace(/'/g, `'\''`)}'`;
  const codex = path.join(bin, 'codex');
  await writeFile(codex, `#!/bin/sh\nexport FAKE_AGENT_LOG=${shellQuote(agentLog)}\nexport FAKE_AGENT_REPLY=${shellQuote('fake-agent-answer:')}\nexec ${shellQuote(process.execPath)} ${shellQuote(fixture)} "$@"\n`, { mode: 0o700 });
  await chmod(codex, 0o700);

  let dashboardToken = randomBytes(32).toString('hex');
  await writeFile(path.join(configHome, 'bots.json'), '[]\n', { mode: 0o600, flag: 'wx' });
  await writeFile(path.join(configHome, '.env'), '', { mode: 0o600, flag: 'wx' });
  await writeFile(path.join(configHome, '.dashboard-token'), dashboardToken, { mode: 0o600, flag: 'wx' });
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
    BOTMUX_DINGTALK_FAKE_CONTROL_DIR: controlDir,
    BOTMUX_DINGTALK_FAKE_CORE_DIAGNOSTICS: '1',
    BOTMUX_DINGTALK_CONTROLLER_PORT: String(controllerPort),
    BOTMUX_DASHBOARD_HOST: '127.0.0.1',
    BOTMUX_DASHBOARD_PORT: String(dashboardPort),
    BOTMUX_WEB_PROXY_BASE_PORT: String(webProxyBasePort),
    NO_PROXY: '127.0.0.1,localhost',
    ...(tarballMode ? { npm_config_offline: 'true' } : {}),
  };
  const nodeBin = process.env.BOTMUX_NODE_BIN ?? 'node';
  const core = (args, options = {}) => execute(nodeBin, [coreCli, ...args], { env, ...options });
  let origin = `http://127.0.0.1:${dashboardPort}`;
  const dashboard = async route => {
    const response = await fetch(`${origin}${route}`, {
      headers: { cookie: `botmux_dashboard_token=${dashboardToken}` },
      signal: AbortSignal.timeout(4_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Dashboard ${route} returned ${response.status}: ${text.slice(0, 512)}`);
    return text ? JSON.parse(text) : {};
  };

  let daemonStarted = false;
  let serviceStarted = false;
  let tarballEvidence;
  let lifecycleMarker;
  let tarballInstall;
  let stage = 'start isolated Core';
  try {
    console.log('[integration] start isolated Core with empty bot configuration');
    daemonStarted = true;
    await core(['start', '--allow-empty'], { timeoutMs: 120_000 });
    const boundDashboardPort = await waitFor('actual Dashboard port record', async () => {
      const value = Number(await readFile(path.join(configHome, '.dashboard-port'), 'utf8').catch(() => ''));
      return Number.isInteger(value) && value > 0 && value <= 65_535 ? value : undefined;
    });
    origin = `http://127.0.0.1:${boundDashboardPort}`;
    dashboardToken = (await readFile(path.join(configHome, '.dashboard-token'), 'utf8')).trim();
    assert(dashboardToken, 'Core must publish a Dashboard host-admin token');
    await waitFor('Dashboard health', async () => {
      try { return (await fetch(`${origin}/__health`, { signal: AbortSignal.timeout(1_000) })).ok; }
      catch { return false; }
    });

    stage = 'install and enable plugin';
    console.log('[integration] install and enable through Core CLI');
    let installArgs;
    if (tarballMode) {
      stage = 'package and verify self-contained tarball';
      const packageWork = path.join(testRoot, 'package-work');
      const staging = path.join(packageWork, 'package');
      await mkdir(staging, { recursive: true, mode: 0o700 });
      await cp(path.join(root, 'dist'), path.join(staging, 'dist'), { recursive: true });
      await cp(path.join(root, 'docs'), path.join(staging, 'docs'), { recursive: true });
      for (const name of ['README.md', 'LICENSE', 'plugin.json']) {
        await cp(path.join(root, name), path.join(staging, name));
      }
      const publishedManifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
      assert.equal(Object.keys(publishedManifest.dependencies ?? {}).length, 0,
        'offline tarball must not resolve production dependencies');
      lifecycleMarker = path.join(testRoot, 'unexpected-lifecycle-hook');
      const lifecycleCode = `require("node:fs").writeFileSync(${JSON.stringify(lifecycleMarker)},"unexpected")`;
      publishedManifest.scripts = {
        ...(publishedManifest.scripts ?? {}),
        preinstall: `node -e ${shellQuote(lifecycleCode)}`,
      };
      await writeFile(path.join(staging, 'package.json'), JSON.stringify(publishedManifest), { mode: 0o600 });
      const packed = await execute('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', packageWork], {
        cwd: staging, env,
      });
      const packResult = JSON.parse(packed.stdout)[0];
      assert(packResult?.filename, 'npm pack must return the real tarball filename');
      const rootPackDir = path.join(packageWork, 'root-pack');
      await mkdir(rootPackDir, { recursive: true, mode: 0o700 });
      const rootPacked = await execute('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', rootPackDir], {
        cwd: root, env,
      });
      const rootResult = JSON.parse(rootPacked.stdout)[0];
      const paths = value => (value?.files ?? []).map(file => file.path).sort();
      assert.deepEqual(paths(packResult), paths(rootResult),
        'adversarial staging and the real repository npm pack must contain identical files');
      assert(rootResult?.size <= 1024 * 1024, 'repository tarball must stay within the 1 MiB budget');
      const archive = path.join(packageWork, packResult.filename);
      const archiveBytes = await readFile(archive);
      assert(archiveBytes.length <= 1024 * 1024, 'self-contained tarball must stay within the 1 MiB budget');
      const integrity = `sha512-${createHash('sha512').update(archiveBytes).digest('base64')}`;
      const registryFile = path.join(configHome, 'plugins-registry.json');
      const registry = JSON.parse(await readFile(registryFile, 'utf8').catch(() => '{"revision":0}'));
      const revision = registry.revision ?? 0;
      assert(Number.isSafeInteger(revision) && revision >= 0, 'registry revision must be valid');
      const guard = {
        id: 'dingtalk', packageName: publishedManifest.name, version: publishedManifest.version,
        expectedState: null,
        authorityDigest: createHash('sha256').update(dashboardToken).digest('hex'),
        expectedRevision: createHash('sha256').update(`plugin-registry-revision:${revision}`).digest('hex'),
        integrity,
      };
      const tampered = path.join(packageWork, 'tampered.tgz');
      const tamperedBytes = Buffer.from(archiveBytes);
      tamperedBytes[tamperedBytes.length - 1] ^= 1;
      await writeFile(tampered, tamperedBytes, { mode: 0o600 });
      const rejected = await core(['plugin', 'install-verified', `file:${tampered}`, '--guard-json', JSON.stringify(guard)], {
        allowFailure: true,
      });
      assert.notEqual(rejected.code, 0, 'a one-byte tarball mutation must be rejected');
      assert.match(`${rejected.stdout}\n${rejected.stderr}`, /plugin_confirmed_archive_mismatch/);
      const afterReject = JSON.parse(await readFile(registryFile, 'utf8').catch(() => '{"plugins":{}}'));
      assert.equal(afterReject.plugins?.dingtalk, undefined, 'SRI rejection must not register the plugin');
      assert(!existsSync(path.join(configHome, 'plugins', 'dingtalk', 'dist')), 'SRI rejection must not install runtime files');
      assert(!existsSync(lifecycleMarker), 'rejected install must not run lifecycle hooks');
      installArgs = ['plugin', 'install-verified', `file:${archive}`, '--guard-json', JSON.stringify(guard)];
      tarballInstall = { archive, integrity, lifecycleMarker };
      tarballEvidence = {
        installMode: 'verified-tarball', archiveBytes: archiveBytes.length,
        offline: true, tamperRejected: true,
      };
    } else {
      installArgs = ['plugin', 'install', root];
      if (process.env.BOTMUX_DINGTALK_INTEGRATION_LINK !== '0') installArgs.push('--link');
    }
    await core(installArgs);
    if (tarballMode) {
      const installedHome = path.join(configHome, 'plugins', 'dingtalk');
      assert(!existsSync(path.join(installedHome, 'node_modules')), 'non-link install must not require node_modules');
      assert(!existsSync(path.join(installedHome, 'dist', 'node_modules')), 'dist must be self-contained');
      const entries = ['service/index.js', 'service/runner.js', 'cli/index.js', 'dashboard/index.js']
        .map(file => path.join(installedHome, 'dist', file));
      await execute(process.execPath, ['--input-type=module', '-e',
        'const { pathToFileURL } = await import("node:url"); for (const file of process.argv.slice(1)) await import(pathToFileURL(file).href);',
        ...entries], { env });
      assert(!existsSync(lifecycleMarker), 'guarded install must suppress preinstall');
      const installedLicenses = await readdir(path.join(installedHome, 'dist', 'licenses'));
      const boundary = JSON.parse(await readFile(path.join(root, 'dist', '.build-boundary.json'), 'utf8'));
      const expectedLicenses = boundary.bundledDependencies.length;
      assert.equal(installedLicenses.length, expectedLicenses, 'all bundled third-party licenses must survive non-link installation');
      assert(existsSync(path.join(installedHome, 'dist', 'LICENSE')), 'plugin license must survive non-link installation');
      tarballEvidence = { ...tarballEvidence, lifecycleSuppressed: true, entrypointsImported: entries.length, licenseFiles: expectedLicenses + 1 };
    }
    await core(['plugin', 'enable', 'dingtalk']);

    stage = 'execute plugin CLI';
    const help = await core(['dingtalk-plugin', '--help']);
    assert.match(help.stdout, /dingtalk/i);
    const cliStatus = await core(['dingtalk-plugin', 'status', '--json']);
    const listed = JSON.parse(cliStatus.stdout);
    assert(Array.isArray(listed) && listed.length === 1, 'plugin CLI must discover the isolated connection');

    stage = 'start plugin service';
    console.log('[integration] start real host service and dedicated Core');
    serviceStarted = true;
    const serviceStart = await core(['plugin', 'service', 'start', 'dingtalk'], { timeoutMs: 120_000 });
    if (serviceStart.stdout.trim()) console.log(serviceStart.stdout.trim());
    if (serviceStart.stderr.trim()) console.error(serviceStart.stderr.trim());
    const serviceStatus = await core(['plugin', 'service', 'status']);
    assert.match(`${serviceStatus.stdout}\n${serviceStatus.stderr}`, /dingtalk/i);
    const connectionStart = await core(['dingtalk-plugin', 'start', '--config', configFile, '--json'], { timeoutMs: 120_000 });
    assert.equal(JSON.parse(connectionStart.stdout).ok, true, 'plugin CLI start must succeed through the real controller');

    await waitFor('fake Stream connection', async () => (await events()).some(event => event.type === 'stream_connected'), 90_000);

    stage = 'Dashboard summary';
    console.log('[integration] fetch host-admin Dashboard aggregate summary');
    const aggregate = await waitFor('DingTalk Dashboard summary', async () => {
      const body = await dashboard('/api/plugins/dashboard-summaries');
      return body.plugins?.find(plugin => plugin.pluginId === 'dingtalk' && plugin.status === 'ok' && Array.isArray(plugin.items));
    });
    assert(aggregate.items.length >= 1, 'DingTalk summary must contain at least one connection item');

    stage = 'signed Core identity';
    const generationFiles = (await readdir(connectionDir)).filter(name => /^managed-core-.+\.json$/.test(name));
    assert.equal(generationFiles.length, 1, 'one managed-core generation record is required');
    const generation = JSON.parse(await readFile(path.join(connectionDir, generationFiles[0]), 'utf8'));
    assert(Number.isInteger(generation.core?.pid) && generation.core.pid > 1, 'dedicated Core PID is missing');
    assert(Number.isInteger(generation.gateway?.pid) && generation.gateway.pid > 1, 'gateway PID is missing');
    assert.notEqual(generation.core.pid, generation.gateway.pid, 'Core must be a dedicated process');
    assert(generation.core.processStart && generation.gateway.processStart, 'birth identity must be persisted');
    process.kill(generation.core.pid, 0);
    process.kill(generation.gateway.pid, 0);

    stage = 'restart connection through plugin CLI';
    console.log('[integration] restart the connection and require a new signed Core generation');
    const connectionRestart = await core(['dingtalk-plugin', 'restart', '--config', configFile, '--json'], { timeoutMs: 120_000 });
    assert.equal(JSON.parse(connectionRestart.stdout).ok, true, 'plugin CLI restart must succeed through the real controller');
    await waitFor('replacement fake Stream connection', async () => (await events()).filter(event => event.type === 'stream_connected').length >= 2, 90_000);
    const restartedGeneration = await waitFor('replacement managed-core generation', async () => {
      const files = (await readdir(connectionDir)).filter(name => /^managed-core-.+\.json$/.test(name));
      if (files.length !== 1) return undefined;
      const current = JSON.parse(await readFile(path.join(connectionDir, files[0]), 'utf8'));
      return current.core?.pid && current.core.pid !== generation.core.pid ? current : undefined;
    });
    assert(restartedGeneration.core.processStart && restartedGeneration.gateway.processStart);
    assert.notEqual(restartedGeneration.gateway.pid, generation.gateway.pid, 'restart must replace the gateway process');
    process.kill(restartedGeneration.core.pid, 0);
    process.kill(restartedGeneration.gateway.pid, 0);
    const restartedAggregate = await waitFor('restarted DingTalk Dashboard summary', async () => {
      const body = await dashboard('/api/plugins/dashboard-summaries');
      return body.plugins?.find(plugin => plugin.pluginId === 'dingtalk' && plugin.status === 'ok'
        && plugin.items?.some(item => item.status === 'online'));
    });

    stage = 'trigger/result and DingTalk reply';
    console.log('[integration] publish fake inbound message through the real gateway');
    const message = {
      msgId: 'integration-turn-1',
      conversationType: '1',
      conversationId: 'integration-single',
      senderStaffId: 'integration-user',
      senderCorpId: 'integration-corp',
      chatbotCorpId: 'integration-corp',
      robotCode: 'integration-robot',
      isInAtList: true,
      msgtype: 'text',
      text: { content: 'hello from the isolated integration' },
      sessionWebhook: 'https://api.dingtalk.com/fake/session-webhook?session=integration',
      sessionWebhookExpiredTime: Date.now() + 600_000,
    };
    await publishFakeDingtalkMessage(controlDir, '001-turn', message);
    const stateFile = path.join(connectionDir, 'state.json');
    const task = await waitFor('persisted completed turn', async () => {
      const state = JSON.parse(await readFile(stateFile, 'utf8').catch(() => '{}'));
      return Object.values(state.tasks ?? {}).find(item => item.message?.messageId === message.msgId && item.phase === 'done');
    }, 90_000);
    assert(task.sessionId && task.triggerId, 'completed task must retain exact session and trigger IDs');
    const agentRequests = await waitFor('fake agent turn/start', async () => {
      const entries = await readJsonLines(agentLog);
      return entries.find(entry => entry.method === 'turn/start');
    });
    assert(agentRequests.params?.threadId, 'turn/start must target the fake agent thread');
    const reply = await waitFor('fake DingTalk final reply', async () => {
      const entries = await events();
      return entries.find(event => event.type === 'webhook_reply' && event.text?.includes('fake-agent-answer:'));
    });
    assert(reply.text.includes('hello from the isolated integration'), 'reply should contain the fixture response for the exact input');
    const ack = await waitFor('DingTalk callback ACK', async () => (await events()).find(event => event.type === 'stream_send' && event.messageId === message.msgId && event.code === 200));
    assert(ack, 'accepted callback must be acknowledged');

    const finalEvents = await events();
    assert(!finalEvents.some(event => event.type === 'blocked_request' || event.type === 'fake_error'), 'fake transport rejected an unexpected request');

    stage = 'stop connection through plugin CLI';
    console.log('[integration] stop the connection through the real controller');
    const connectionStop = await core(['dingtalk-plugin', 'stop', '--config', configFile, '--json'], { timeoutMs: 120_000 });
    assert.equal(JSON.parse(connectionStop.stdout).ok, true, 'plugin CLI stop must succeed through the real controller');
    await waitFor('both gateway generations stopped', async () => (await events()).filter(event => event.type === 'fake_stopped').length >= 2, 90_000);

    stage = 'stop plugin service';
    console.log('[integration] stop service and verify controlled shutdown');
    await core(['plugin', 'service', 'stop', 'dingtalk'], { timeoutMs: 120_000 });
    serviceStarted = false;
    const stoppedStatus = await core(['dingtalk-plugin', 'status', '--json']);
    assert(Array.isArray(JSON.parse(stoppedStatus.stdout)));

    console.log(JSON.stringify({
      result: 'PASS',
      dashboardItems: restartedAggregate.items.length,
      corePid: restartedGeneration.core.pid,
      gatewayPid: restartedGeneration.gateway.pid,
      previousCorePid: generation.core.pid,
      triggerId: task.triggerId,
      sessionId: task.sessionId,
      ack: ack.code,
      replyObserved: true,
      ...(tarballEvidence ?? {}),
      realDingTalkAccess: false,
    }, null, 2));
  } catch (error) {
    const recentEvents = await events().catch(() => []);
    console.error(`[integration] failed during ${stage}`);
    console.error(`[integration] recent fake events: ${JSON.stringify(recentEvents.slice(-20))}`);
    const status = await core(['plugin', 'service', 'status'], { allowFailure: true, timeoutMs: 20_000 }).catch(() => undefined);
    if (status?.stdout.trim()) console.error(`[integration] service status:\n${status.stdout}`);
    if (status?.stderr.trim()) console.error(`[integration] service status diagnostics:\n${status.stderr}`);
    const supervisorLog = await readFile(path.join(configHome, 'plugin-supervisor', 'supervisor.log'), 'utf8').catch(() => '');
    if (supervisorLog) console.error(`[integration] supervisor log tail:\n${supervisorLog.slice(-16_000)}`);
    for (const stream of ['out', 'err']) {
      const serviceLog = await readFile(path.join(configHome, 'plugin-supervisor', 'logs', `dingtalk-${stream}.log`), 'utf8').catch(() => '');
      if (serviceLog) console.error(`[integration] service ${stream} log tail:\n${serviceLog.slice(-16_000)}`);
    }
    for (const name of ['core-out.log', 'core-err.log', 'state.json']) {
      const log = await readFile(path.join(connectionDir, name), 'utf8').catch(() => '');
      if (log) console.error(`[integration] ${name} tail:\n${log.slice(-8_000)}`);
    }
    const agentEntries = await readJsonLines(agentLog).catch(() => []);
    const turns = agentEntries.filter(entry => entry.method === 'turn/start'
      || entry.method === 'fake/turn-settled' || entry.method === 'fake/error');
    if (turns.length) console.error(`[integration] fake agent turns:\n${JSON.stringify(turns)}`);
    throw error;
  } finally {
    if (serviceStarted) await core(['plugin', 'service', 'stop', 'dingtalk'], { allowFailure: true, timeoutMs: 60_000 });
    if (daemonStarted) {
      await core(['plugin', 'service', 'stop', '--all'], { allowFailure: true, timeoutMs: 60_000 });
      await core(['stop'], { allowFailure: true, timeoutMs: 60_000 });
    }
  }
  return tarballInstall;
}

if (isChild) {
  const tarballInstall = await runFencedChild();
  const { runDingtalkDualConnectionIntegration } = await import('../test/integration/dual-connection.mjs');
  // Explicitly select the Node runtime for the Core CLI / fixture subprocesses.
  const childNodeBin = process.env.BOTMUX_NODE_BIN ?? 'node';
  await runDingtalkDualConnectionIntegration({ coreCli, pluginRoot: root, nodeBin: childNodeBin, ...(tarballInstall ? { pluginArchive: tarballInstall } : {}) });
} else {
  const checkout = process.env.BOTMUX_CORE_CHECKOUT;
  if (!checkout || !path.isAbsolute(checkout)) {
    // The full Core fenced e2e is a release gate requiring a prebuilt Core
    // checkout. Skip cleanly (exit 0) so the default Bun chain stays green;
    // set BOTMUX_REQUIRE_CORE_INTEGRATION=1 to make the missing checkout fatal.
    if (process.env.BOTMUX_REQUIRE_CORE_INTEGRATION === '1') {
      throw new Error('Set BOTMUX_CORE_CHECKOUT to an absolute, prebuilt Core checkout containing scripts/fenced-run.ts.');
    }
    console.log(JSON.stringify({
      result: 'SKIP',
      reason: 'BOTMUX_CORE_CHECKOUT not set; heavy Core fenced integration requires a prebuilt Core checkout',
    }));
    process.exit(0);
  }
  const bunBin = process.env.BOTMUX_BUN
    ?? (typeof Bun !== 'undefined' ? process.execPath : 'bun');
  const resolvedCoreCli = coreCli ?? path.join(checkout, 'dist', 'cli.js');
  const fence = path.join(checkout, 'scripts', 'fenced-run.ts');
  await requireAbsoluteFile(fence, 'Core fenced-run');
  await requireAbsoluteFile(resolvedCoreCli, 'Core CLI');
  console.log('[integration] build and validate current plugin');
  await execute(bunBin, [path.join(root, 'scripts', 'build.ts')]);
  await execute(bunBin, [path.join(root, 'scripts', 'validate.ts')]);
  console.log('[integration] enter one isolated Core fenced-run');
  const result = await execute(bunBin, [fence, '--', process.execPath, script, '--fenced-child', ...(tarballMode ? ['--tarball'] : [])], {
    cwd: checkout,
    env: { ...process.env, BOTMUX_CORE_CHECKOUT: checkout, BOTMUX_CORE_CLI: resolvedCoreCli },
    timeoutMs: 8 * 60_000,
  });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
}
