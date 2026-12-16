import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];
const fail = message => errors.push(message);
const readJson = async relative => {
  try { return JSON.parse(await readFile(path.join(root, relative), 'utf8')); }
  catch (error) { fail(`${relative}: ${error.message}`); return undefined; }
};

const packageJson = await readJson('package.json');
const manifest = await readJson('plugin.json');
if (packageJson && manifest) {
  if (packageJson.name !== '@botmux-ai/plugin-dingtalk') fail('package.json has an unexpected package name.');
  if (packageJson.private === true) fail('The public plugin package must not be marked private.');
  if (manifest.schemaVersion !== 1 || manifest.id !== 'dingtalk') fail('plugin.json has an unsupported schema or id.');
  if (manifest.package !== packageJson.name) fail('plugin.json package does not match package.json name.');
  if (packageJson.botmux?.id !== manifest.id || packageJson.botmux?.schemaVersion !== manifest.schemaVersion) {
    fail('package.json botmux identity does not match plugin.json.');
  }
  if (manifest.compatibility?.nativeGatewayProtocol !== 1 || packageJson.botmux?.service?.nativeGateway !== 1) {
    fail('Both manifests must declare native gateway protocol 1.');
  }
  if (packageJson.botmux?.service?.mode !== 'auto' || packageJson.botmux?.service?.hostAdminOnly !== true) {
    fail('The service must be auto-managed and host-admin only.');
  }
  if (packageJson.botmux?.dashboard?.summary !== 1 || manifest.dashboard?.summary !== 1) {
    fail('package.json and plugin.json must both declare dashboard.summary = 1.');
  }
  const expectedExternals = ['@botmux-ai/native-gateway-sdk', 'react', 'react-dom', 'ws', 'zod'];
  const dependencies = Object.keys(packageJson.dependencies ?? {}).sort();
  if (JSON.stringify(dependencies) !== JSON.stringify([...expectedExternals].sort())) {
    fail(`Runtime dependencies must be exactly: ${expectedExternals.join(', ')}`);
  }
  if (packageJson.scripts?.build !== 'node ./scripts/build.mjs'
    || packageJson.scripts?.validate !== 'node ./scripts/validate.mjs'
    || packageJson.scripts?.test?.includes('test:integration') !== true) {
    fail('The expected build, validate, and integration script wiring is missing.');
  }
}

const artifacts = [
  'dist/service/index.js',
  'dist/service/runner.js',
  'dist/cli/index.js',
  'dist/cli/commands.json',
  'dist/dashboard/index.js',
  'dist/dashboard/summary.json',
];
for (const relative of artifacts) {
  try {
    const stat = await lstat(path.join(root, relative));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) fail(`${relative} must be a non-empty regular file.`);
  } catch { fail(`${relative} is missing; run npm run build first.`); }
}
const commands = await readJson('dist/cli/commands.json');
if (commands) {
  if (commands.schemaVersion !== 1 || !Array.isArray(commands.commands) || commands.commands.length === 0) {
    fail('commands.json must declare schemaVersion 1 and a non-empty commands array.');
  } else {
    const names = new Set();
    for (const command of commands.commands) {
      if (!command || typeof command !== 'object' || typeof command.name !== 'string' || !/^[a-z][a-z0-9._:-]{0,63}$/.test(command.name)) {
        fail('commands.json contains an invalid command name.');
        continue;
      }
      if (names.has(command.name)) fail(`commands.json contains duplicate command ${command.name}.`);
      names.add(command.name);
    }
    if (!names.has('dingtalk-plugin')) fail('commands.json must expose dingtalk-plugin; the Core built-in dingtalk command shadows plugin fallback.');
  }
}
const summary = await readJson('dist/dashboard/summary.json');
if (summary) {
  if (summary.schemaVersion !== 1) fail('summary.json must declare schemaVersion 1.');
  if (summary.endpoint !== undefined && summary.endpoint !== '/botmux/dashboard-summary') {
    fail('summary.json endpoint, when present, must be /botmux/dashboard-summary.');
  }
}

const boundary = await readJson('dist/.build-boundary.json');
if (boundary) {
  for (const input of Object.keys(boundary.inputs ?? {})) {
    if (!input.startsWith('src/') || input.includes('node_modules') || input.includes('..')) {
      fail(`Build boundary contains a non-plugin input: ${input}`);
    }
  }
  const runtime = new Set(['@botmux-ai/native-gateway-sdk', 'react', 'react-dom', 'ws', 'zod']);
  for (const [output, detail] of Object.entries(boundary.outputs ?? {})) {
    if (!output.startsWith('dist/')) fail(`Build boundary has an unexpected output: ${output}`);
    for (const item of detail.imports ?? []) {
      if (!item.external) fail(`${output} contains an unpackaged import: ${item.path}`);
      if (!item.path.startsWith('node:')) {
        const name = item.path.startsWith('@') ? item.path.split('/').slice(0, 2).join('/') : item.path.split('/')[0];
        if (!runtime.has(name)) fail(`${output} imports non-runtime dependency ${name}.`);
      }
      if (!item.external) continue;
    }
  }
}

const skippedDirectories = new Set(['.git', 'node_modules', 'coverage', 'test-output', 'tmp']);
const textExtensions = new Set(['', '.cjs', '.css', '.html', '.js', '.json', '.jsx', '.md', '.mjs', '.ts', '.tsx', '.txt', '.yaml', '.yml']);
const files = [];
async function walk(directory, relative = '') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) { fail(`Repository text scan does not follow symbolic links: ${path.join(relative, entry.name)}`); continue; }
    const nextRelative = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      if (!skippedDirectories.has(entry.name)) await walk(path.join(directory, entry.name), nextRelative);
    } else if (entry.isFile() && textExtensions.has(path.extname(entry.name))) {
      files.push(nextRelative);
    }
  }
}
await walk(root);

const reservedHost = hostname => hostname === 'example.com' || hostname.endsWith('.example.com')
  || hostname.endsWith('.example') || hostname.endsWith('.invalid') || hostname.endsWith('.test');
const publicHost = hostname => hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
  || hostname === 'github.com' || hostname.endsWith('.github.com') || hostname.endsWith('.githubusercontent.com')
  || hostname === 'npmjs.com' || hostname.endsWith('.npmjs.com') || hostname.endsWith('.npmjs.org')
  || hostname === 'dingtalk.com' || hostname.endsWith('.dingtalk.com') || reservedHost(hostname);
function privateIpv4(hostname) {
  const parts = hostname.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 10 || parts[0] === 0 || parts[0] === 127 || parts[0] === 169 && parts[1] === 254
    || parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31 || parts[0] === 192 && parts[1] === 168;
}

for (const relative of files) {
  const text = await readFile(path.join(root, relative), 'utf8');
  const publicFacing = relative === 'README.md' || relative === 'package.json' || relative === 'plugin.json'
    || relative.startsWith(`docs${path.sep}`);
  const withoutUrls = text.replace(/\b(?:https?|wss?):\/\/[^\s<>'"`)]+/giu, rawMatch => {
    const match = rawMatch.replace(/[.,;:!?，。；！？]+$/u, '');
    // Source and tests legitimately contain URL parsers, malformed-input cases,
    // and template literals. Public prose/manifests never need those placeholders.
    if (!publicFacing && (match.includes('${') || match.includes('...'))) return '';
    let url;
    try { url = new URL(match); }
    catch {
      if (publicFacing) fail(`${relative}: malformed URL ${match}`);
      return '';
    }
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (privateIpv4(hostname) && hostname !== '127.0.0.1') fail(`${relative}: private/network URL host ${hostname}`);
    const privateSuffix = /(?:^|\.)(?:corp|internal|intranet|lan|local|private)(?:\.|$)/i.test(hostname);
    if (!publicHost(hostname) && (privateSuffix || publicFacing && !hostname.includes('.'))) {
      fail(`${relative}: non-public or private URL host ${hostname}`);
    }
    return '';
  });
  // Public repository URLs are removed above, so an absolute checkout path is
  // distinguishable from the final component of an HTTPS URL.
  const checkoutPath = /(?<![:A-Za-z0-9_.-])\/(?:root|home|Users|data00|data|tmp|private|opt|mnt|workspaces?|worktrees?)\/[^\s<>'"`)\]}]*botmux[^\s<>'"`)\]}]*/giu;
  const match = withoutUrls.match(checkoutPath);
  if (match) fail(`${relative}: absolute Botmux checkout path is not portable (${match[0]})`);

  if (publicFacing) {
    for (const email of withoutUrls.matchAll(/\b[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})\b/giu)) {
      const domain = email[1].toLowerCase();
      if (!reservedHost(domain) && !/^noreply@/iu.test(email[0])) fail(`${relative}: possible personal email address ${email[0]}`);
    }
  }
  if (/(?:Co-Authored-By|Reviewed-By|Reported-By|Tested-By)\s*:/iu.test(text)) {
    fail(`${relative}: personal attribution/review trailer is not allowed.`);
  }
  if (/(?:^|\s)@(codex|claude|antigravity|grok)\b/gimu.test(text)) {
    fail(`${relative}: collaborator mention or review alias is not allowed.`);
  }
}

if (errors.length) {
  console.error(`Validation failed with ${errors.length} issue(s):`);
  for (const error of errors) console.error(`- ${error}`);
  process.exitCode = 1;
} else {
  console.log(`Validated plugin manifest, ${artifacts.length} build artifacts, dependency boundaries, and ${files.length} repository text files.`);
}
