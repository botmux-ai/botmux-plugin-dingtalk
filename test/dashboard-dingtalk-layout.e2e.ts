import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function execute(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd ?? root,
    env: options.env ?? process.env,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout = `${stdout}${chunk}`.slice(-8_000_000); });
  child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-131_072); });
  const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 45_000);
  try {
    const [code, signal] = await once(child, 'close');
    if (code !== 0) throw new Error(`${path.basename(command)} exited ${code ?? signal}\n${stderr}`);
    return { stdout, stderr };
  } finally { clearTimeout(timer); }
}

function findChromium(): string | undefined {
  const candidates = [
    process.env.BOTMUX_CHROMIUM,
    '/usr/bin/chromium', '/bin/chromium', '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  return candidates.find(candidate => existsSync(candidate));
}

function chromiumExecutable() {
  const executable = findChromium();
  if (!executable) throw new Error('Chromium is required; set BOTMUX_CHROMIUM to its executable path.');
  return executable;
}

// No real browser in this environment: skip cleanly unless explicitly required
// (the release gate sets BOTMUX_REQUIRE_BROWSER=1 on a Chrome host).
const chromium = findChromium();
if (!chromium) {
  if (process.env.BOTMUX_REQUIRE_BROWSER === '1') {
    throw new Error('Chromium is required; set BOTMUX_CHROMIUM to its executable path.');
  }
  console.log(JSON.stringify({ result: 'SKIP', reason: 'chromium-not-found', realBrowser: false }));
  process.exit(0);
}

// Build the production plugin first; the browser must never see src/ or the
// development node_modules through the plugin's dynamic URL.
await execute(process.execPath, [path.join(root, 'scripts', 'build.ts')]);
const hostBuild = await Bun.build({
  entrypoints: [path.join(root, 'test', 'fixtures', 'dingtalk-dashboard-browser.tsx')],
  target: 'browser',
  format: 'iife',
  minify: true,
  external: ['/plugin.js'],
});
if (!hostBuild.success) {
  throw new Error(`Bun.build host fixture failed: ${hostBuild.logs.map(l => l.message).join('\n')}`);
}
const hostArtifact = hostBuild.outputs.find(o => o.kind === 'entry-point') ?? hostBuild.outputs[0];
const hostJs = hostArtifact ? await new Response(hostArtifact).text() : '';
const pluginJs = readFileSync(path.join(root, 'dist', 'dashboard', 'index.js'), 'utf8');
assert(hostJs && pluginJs);
assert(!pluginJs.includes('node:module'), 'browser plugin must not contain the Node CJS banner');

const server = createServer((request, response) => {
  if (request.url === '/host.js') {
    response.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
    response.end(hostJs);
    return;
  }
  if (request.url === '/plugin.js') {
    response.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
    response.end(pluginJs);
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  response.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body><div id="root"></div><script src="/host.js"></script></body></html>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert(address && typeof address === 'object');
const profile = mkdtempSync(path.join(tmpdir(), 'dingtalk-browser-'));
try {
  const result = await execute(chromium, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--no-first-run', '--no-default-browser-check', '--metrics-recording-only',
    '--no-proxy-server', '--virtual-time-budget=10000', '--dump-dom',
    `--user-data-dir=${profile}`, `http://127.0.0.1:${address.port}/`,
  ]);
  const dom = result.stdout;
  assert(!dom.includes('data-browser-errors='), `browser reported an error: ${dom.slice(0, 2000)}`);
  assert(dom.includes('data-fixture-complete="true"'), 'plugin did not finish host-rendered config/log interaction');
  assert(dom.includes('data-plugin-route="#/plugins/dingtalk"'));
  assert(dom.includes('name="displayName"'), 'host React did not render the controlled configuration form');
  assert(dom.includes('browser-log'), 'log interaction did not complete');
  assert(!dom.includes('<unsafe>'), 'log text was interpreted as markup');
  console.log(JSON.stringify({
    result: 'PASS', realBrowser: true, dynamicPluginImport: true,
    hostReact: true, configurationRendered: true, logsRead: true,
    realDingTalkAccess: false,
  }, null, 2));
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  rmSync(profile, { recursive: true, force: true });
}
