#!/usr/bin/env bun
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeBuiltinSet } from './node-builtins.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors: string[] = [];
const nodeBuiltins = nodeBuiltinSet();
const bundledPackages = ['@botmux-ai/native-gateway-sdk', 'ws', 'zod'];
const uiTestPackages = ['react', 'react-dom'];
const nodeCjsBanner =
  'import { createRequire as __botmuxCreateRequire } from "node:module"; const require = __botmuxCreateRequire(import.meta.url);';
const fail = (message: string): void => {
  errors.push(message);
};
const readJson = async (relative: string): Promise<any> => {
  try {
    return JSON.parse(await readFile(path.join(root, relative), 'utf8'));
  } catch (error) {
    fail(`${relative}: ${(error as Error).message}`);
    return undefined;
  }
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
  if (Object.keys(packageJson.dependencies ?? {}).length !== 0) {
    fail('Self-contained tarballs must not declare production dependencies that trigger registry resolution.');
  }
  for (const name of [...bundledPackages, ...uiTestPackages]) {
    if (typeof packageJson.devDependencies?.[name] !== 'string') {
      fail(`${name} must be declared as a development dependency.`);
    }
  }
  for (const name of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack']) {
    if (packageJson.scripts?.[name]) fail(`Install/package lifecycle script is not allowed: ${name}`);
  }
  if (
    packageJson.scripts?.build !== 'bun run scripts/build.ts'
    || packageJson.scripts?.validate !== 'bun run scripts/validate.ts'
    || typeof packageJson.scripts?.test !== 'string'
    || !packageJson.scripts.test.includes('test:integration')
  ) {
    fail('The expected build, validate, and integration script wiring is missing.');
  }
  const release = packageJson.scripts?.['test:release'] ?? '';
  if (!release.includes('test:browser') || !release.includes('test:integration:tarball')) {
    fail('The release gate must include real browser and verified-tarball integration tests.');
  }
  if (packageJson.packageManager !== 'bun@1.5.0') fail('packageManager must be pinned to bun@1.5.0.');
  if (packageJson.publishConfig?.registry !== 'https://registry.npmjs.org/') {
    fail('publishConfig.registry must be the public npm registry.');
  }
}

// bun.lock must exist and reference only the public npm registry (or omit
// resolved URLs entirely); no internal mirror may leak into the public repo.
try {
  const lockText = await readFile(path.join(root, 'bun.lock'), 'utf8');
  for (const match of lockText.matchAll(/"(https?:\/\/[^"]+)"/g)) {
    if (!match[1]!.startsWith('https://registry.npmjs.org/')) {
      fail(`bun.lock must only reference https://registry.npmjs.org/, got: ${match[1]}`);
    }
  }
  if (/bnpm\.byted\.org|byted\.org/.test(lockText)) fail('bun.lock must not contain internal domains.');
} catch {
  fail('bun.lock is missing; run bun install to generate it.');
}

const artifacts = [
  'dist/service/index.js',
  'dist/service/runner.js',
  'dist/cli/index.js',
  'dist/cli/commands.json',
  'dist/dashboard/index.js',
  'dist/dashboard/summary.json',
  'dist/LICENSE',
];
for (const relative of artifacts) {
  try {
    const stat = await lstat(path.join(root, relative));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) {
      fail(`${relative} must be a non-empty regular file.`);
    }
  } catch {
    fail(`${relative} is missing; run bun run build first.`);
  }
}
if (
  (await readFile(path.join(root, 'LICENSE'), 'utf8').catch(() => undefined))
  !== (await readFile(path.join(root, 'dist', 'LICENSE'), 'utf8').catch(() => undefined))
) {
  fail('dist/LICENSE must preserve the plugin license verbatim for non-link installs.');
}
for (const relative of ['dist/service/index.js', 'dist/service/runner.js', 'dist/cli/index.js']) {
  const text = await readFile(path.join(root, relative), 'utf8').catch(() => '');
  if (!text.startsWith(nodeCjsBanner)) fail(`${relative} must retain the Node CommonJS require banner.`);
}
const dashboardJavaScript = await readFile(path.join(root, 'dist', 'dashboard', 'index.js'), 'utf8').catch(() => '');
if (dashboardJavaScript.includes('__botmuxCreateRequire') || dashboardJavaScript.includes(nodeCjsBanner)) {
  fail('dist/dashboard/index.js must not contain the Node CommonJS require banner.');
}
for (const match of dashboardJavaScript.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)["']([^"']+)["']/g)) {
  const specifier = match[1]!;
  if (nodeBuiltins.has(specifier)) fail(`dist/dashboard/index.js imports Node builtin ${specifier}.`);
  else if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
    fail(`dist/dashboard/index.js has a bare package import: ${specifier}`);
  }
}
const commands = await readJson('dist/cli/commands.json');
if (commands) {
  if (commands.schemaVersion !== 1 || !Array.isArray(commands.commands) || commands.commands.length === 0) {
    fail('commands.json must declare schemaVersion 1 and a non-empty commands array.');
  } else {
    const names = new Set<string>();
    for (const command of commands.commands) {
      if (!command || typeof command !== 'object' || typeof command.name !== 'string'
        || !/^[a-z][a-z0-9._:-]{0,63}$/.test(command.name)) {
        fail('commands.json contains an invalid command name.');
        continue;
      }
      if (names.has(command.name)) fail(`commands.json contains duplicate command ${command.name}.`);
      names.add(command.name);
    }
    if (!names.has('dingtalk-plugin')) {
      fail('commands.json must expose dingtalk-plugin; the Core built-in dingtalk command shadows plugin fallback.');
    }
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
  for (const [output, detail] of Object.entries(boundary.outputs ?? {}) as [string, any][]) {
    if (!output.startsWith('dist/')) fail(`Build boundary has an unexpected output: ${output}`);
    for (const item of detail.imports ?? []) {
      if (output.startsWith('dist/dashboard/') && output.endsWith('.js') && item.external) {
        fail(`${output} must not contain browser external imports: ${item.path}`);
        continue;
      }
      if (!item.external) {
        fail(`${output} contains an unpackaged import: ${item.path}`);
        continue;
      }
      if (nodeBuiltins.has(item.path)) continue;
      fail(`${output} has a non-self-contained external import: ${item.path}`);
    }
  }
  const notices = boundary.bundledDependencies;
  if (!Array.isArray(notices)) fail('Build boundary must list bundled dependency license notices.');
  else {
    const names = notices.map((item: any) => item?.name).sort();
    if (JSON.stringify(names) !== JSON.stringify([...bundledPackages].sort())) {
      fail(`Bundled dependency/license inventory must be exactly: ${bundledPackages.join(', ')}`);
    }
    for (const notice of notices) {
      try {
        const relativeLicense = notice?.licenseFile;
        if (typeof relativeLicense !== 'string' || !relativeLicense.startsWith('dist/licenses/') || relativeLicense.includes('..')) {
          throw new Error();
        }
        const file = path.join(root, relativeLicense);
        const stat = await lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) throw new Error();
        const actual = createHash('sha256').update(await readFile(file)).digest('hex');
        if (actual !== notice.sha256 || typeof notice.version !== 'string' || notice.license !== 'MIT') {
          throw new Error();
        }
      } catch {
        fail(`Invalid or missing bundled license notice: ${notice?.name ?? 'unknown'}`);
      }
    }
  }
}

const skippedDirectories = new Set(['.git', 'node_modules', 'coverage', 'test-output', 'tmp']);
const textExtensions = new Set(['', '.cjs', '.css', '.html', '.js', '.json', '.jsx', '.map', '.md', '.mjs', '.ts', '.tsx', '.txt', '.yaml', '.yml']);
const files: string[] = [];
let distBytes = 0;
async function walk(directory: string, relative = ''): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      fail(`Repository text scan does not follow symbolic links: ${path.join(relative, entry.name)}`);
      continue;
    }
    const nextRelative = path.join(relative, entry.name);
    // A Git worktree stores `.git` as a *file* pointing at the common dir; it is
    // VCS metadata and must never be scanned as a portable source file.
    if (entry.name === '.git') continue;
    if (entry.isDirectory()) {
      if (!skippedDirectories.has(entry.name)) await walk(path.join(directory, entry.name), nextRelative);
    } else if (entry.isFile()) {
      if (nextRelative.startsWith(`dist${path.sep}`)) {
        distBytes += (await lstat(path.join(directory, entry.name))).size;
      }
      if (textExtensions.has(path.extname(entry.name))) files.push(nextRelative);
    }
  }
}
await walk(root);
if (distBytes > 4 * 1024 * 1024) fail(`dist exceeds the 4 MiB self-contained package budget: ${distBytes} bytes`);

const reservedHost = (hostname: string): boolean => hostname === 'example.com'
  || hostname.endsWith('.example.com')
  || hostname.endsWith('.example') || hostname.endsWith('.invalid') || hostname.endsWith('.test');
const publicHost = (hostname: string): boolean => hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
  || hostname === 'github.com' || hostname.endsWith('.github.com') || hostname.endsWith('.githubusercontent.com')
  || hostname === 'npmjs.com' || hostname.endsWith('.npmjs.com') || hostname.endsWith('.npmjs.org')
  || hostname === 'dingtalk.com' || hostname.endsWith('.dingtalk.com') || reservedHost(hostname);
function privateIpv4(hostname: string): boolean {
  const parts = hostname.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 10 || parts[0] === 0 || parts[0] === 127 || (parts[0] === 169 && parts[1] === 254)
    || (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) || (parts[0] === 192 && parts[1] === 168);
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
    let url: URL;
    try {
      url = new URL(match);
    } catch {
      if (publicFacing) fail(`${relative}: malformed URL ${match}`);
      return '';
    }
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (privateIpv4(hostname) && hostname !== '127.0.0.1') fail(`${relative}: private/network URL host ${hostname}`);
    const privateSuffix = /(?:^|\.)(?:corp|internal|intranet|lan|local|private)(?:\.|$)/i.test(hostname);
    if (!publicHost(hostname) && (privateSuffix || (publicFacing && !hostname.includes('.')))) {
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
      const domain = email[1]!.toLowerCase();
      if (!reservedHost(domain) && !/^noreply@/iu.test(email[0]!)) {
        fail(`${relative}: possible personal email address ${email[0]}`);
      }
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
  console.log(`Validated plugin manifest, ${artifacts.length} build artifacts, self-contained dependencies/licenses, ${distBytes} dist bytes, and ${files.length} repository text files.`);
}
