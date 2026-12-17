import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const require = createRequire(import.meta.url);
const { build } = require('esbuild');
const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

// The Core installer copies only dist/. Runtime packages are therefore bundled,
// and are development dependencies rather than install-time registry requests.
const bundled = [
  '@botmux-ai/native-gateway-sdk',
  'ws',
  'zod',
];
const testOnly = ['react', 'react-dom'];
const optionalExternal = new Set(['bufferutil', 'utf-8-validate']);
const nodeBuiltins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));
const development = new Set(Object.keys(packageJson.devDependencies ?? {}));
if (Object.keys(packageJson.dependencies ?? {}).length !== 0
  || ![...bundled, ...testOnly].every(name => development.has(name))) {
  throw new Error('Runtime bundle and UI test sources must be development dependencies; production dependencies must be empty.');
}

const nodeEntries = [
  ['src/service/index.ts', 'dist/service/index.js'],
  ['src/service/runner.ts', 'dist/service/runner.js'],
  ['src/cli/index.ts', 'dist/cli/index.js'],
];
const browserEntries = [
  ['src/dashboard/index.ts', 'dist/dashboard/index.js'],
];
const entries = [...nodeEntries, ...browserEntries];
for (const [input] of entries) {
  try {
    const stat = await lstat(path.join(root, input));
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('not a regular file');
  } catch {
    throw new Error(`Missing build entry ${input}; the public plugin entry contract is required.`);
  }
}

const distStat = await lstat(dist).catch(() => undefined);
if (distStat?.isSymbolicLink()) throw new Error('Refusing to replace a symbolic-link dist directory.');
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

/** Plugin sources stay inside src/; only declared packages may enter Node bundles. */
const dependencyBoundary = ({ browser = false } = {}) => ({
  name: browser ? 'dingtalk-browser-dependency-boundary' : 'dingtalk-node-dependency-boundary',
  setup(buildApi) {
    buildApi.onResolve({ filter: /.*/ }, args => {
      if (args.kind === 'entry-point') return undefined;
      if (nodeBuiltins.has(args.path)) {
        if (browser) throw new Error(`Dashboard browser build cannot import Node builtin: ${args.path}`);
        return { path: args.path, external: true };
      }
      if (path.isAbsolute(args.path)) throw new Error(`Absolute imports are not portable: ${args.path}`);
      if (args.path.startsWith('.')) {
        const importer = path.resolve(args.importer);
        const sourceRoot = path.join(root, 'src') + path.sep;
        if (importer.startsWith(sourceRoot)) {
          const resolved = path.resolve(path.dirname(importer), args.path);
          if (!resolved.startsWith(sourceRoot)) {
            throw new Error(`Import escapes the plugin source tree: ${args.path}`);
          }
        }
        return undefined;
      }
      if (browser && args.path === 'react/jsx-runtime') {
        return { path: path.join(root, 'src', 'dashboard', 'jsx-runtime.ts') };
      }
      if (browser) throw new Error(`Dashboard browser build cannot import a package: ${args.path}`);
      const packageName = args.path.startsWith('@')
        ? args.path.split('/').slice(0, 2).join('/')
        : args.path.split('/')[0];
      if (optionalExternal.has(packageName)) {
        return { path: path.join(root, 'src', 'shared', 'ws-optional-native.ts') };
      }
      if (!bundled.includes(packageName)) {
        throw new Error(`Undeclared or non-runtime import is not allowed: ${args.path}`);
      }
      return undefined;
    });
  },
});

const common = {
  absWorkingDir: root,
  outdir: dist,
  outbase: 'src',
  bundle: true,
  format: 'esm',
  minify: true,
  sourcemap: true,
  sourcesContent: false,
  // Keep a linked public SDK under its node_modules name in source maps instead
  // of exposing the host's real checkout path.
  preserveSymlinks: true,
  metafile: true,
  logLevel: 'silent',
};
// esbuild wraps externalized CommonJS builtin requires. Bind those wrappers to
// this ESM file without exposing a dependency search hook to optional packages.
const nodeCjsBanner = 'import { createRequire as __botmuxCreateRequire } from "node:module"; const require = __botmuxCreateRequire(import.meta.url);';
const nodeResult = await build({
  ...common,
  entryPoints: nodeEntries.map(([input]) => input),
  platform: 'node',
  target: 'node22',
  jsx: 'automatic',
  banner: { js: nodeCjsBanner },
  plugins: [dependencyBoundary()],
});
const browserResult = await build({
  ...common,
  entryPoints: browserEntries.map(([input]) => input),
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  plugins: [dependencyBoundary({ browser: true })],
});
const results = [nodeResult, browserResult];

const copied = [
  ['src/cli/commands.json', 'dist/cli/commands.json'],
  ['src/dashboard/summary.json', 'dist/dashboard/summary.json'],
];
for (const [input, output] of copied) {
  const source = path.join(root, input);
  let descriptor;
  try {
    descriptor = JSON.parse(await readFile(source, 'utf8'));
  } catch (error) {
    throw new Error(`Missing or invalid ${input}: ${error.message}`);
  }
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    throw new Error(`${input} must contain a JSON object.`);
  }
  await mkdir(path.dirname(path.join(root, output)), { recursive: true });
  await copyFile(source, path.join(root, output));
}

// The installer retains only dist/, so preserve the plugin's own license too.
await copyFile(path.join(root, 'LICENSE'), path.join(dist, 'LICENSE'));

// Preserve each bundled package's license verbatim. Optional ws accelerators are
// deliberately not bundled and therefore have no native binary/license payload.
const bundledDependencies = [];
for (const name of bundled) {
  const packageFile = require.resolve(`${name}/package.json`);
  const packageRoot = path.dirname(packageFile);
  const pkg = JSON.parse(await readFile(packageFile, 'utf8'));
  let licenseSource;
  for (const candidate of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE']) {
    const candidatePath = path.join(packageRoot, candidate);
    const stat = await lstat(candidatePath).catch(() => undefined);
    if (stat?.isFile() && !stat.isSymbolicLink()) { licenseSource = candidatePath; break; }
  }
  if (!licenseSource) throw new Error(`Bundled dependency ${name} has no regular LICENSE file.`);
  const bytes = await readFile(licenseSource);
  if (!bytes.length) throw new Error(`Bundled dependency ${name} has an empty license.`);
  const filename = `${name.replace(/^@/, '').replace(/\//g, '--')}.txt`;
  const relative = `dist/licenses/${filename}`;
  await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
  await copyFile(licenseSource, path.join(root, relative));
  bundledDependencies.push({
    name, version: pkg.version, license: pkg.license, licenseFile: relative,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
}

// Keep the raw metafile out of the published package. Validation only needs the
// portable input/output relationship and package identities, not local paths.
const portableMeta = {
  inputs: {}, outputs: {}, bundledDependencies,
  optionalExternalImports: [],
};
for (const result of results) {
  for (const [input, value] of Object.entries(result.metafile.inputs)) {
    if (input.startsWith('src/')) portableMeta.inputs[input] = { bytes: value.bytes };
  }
  for (const [output, value] of Object.entries(result.metafile.outputs)) {
    portableMeta.outputs[output] = {
      imports: value.imports.map(item => ({ path: item.path, external: item.external === true })),
    };
  }
}

const tsc = process.execPath;
const typeScriptCli = require.resolve('typescript/lib/tsc.js');
await new Promise((resolve, reject) => {
  const child = spawn(tsc, [typeScriptCli, '--project', path.join(root, 'tsconfig.json'), '--emitDeclarationOnly', '--pretty', 'false'], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, NO_COLOR: '1' },
  });
  child.once('error', reject);
  child.once('exit', (code, signal) => {
    if (code === 0) resolve();
    else reject(new Error(`Type declaration generation failed (${signal ?? `exit ${code}`}).`));
  });
});

// A successful boundary marker is the final build commit point. If declaration
// generation fails, validate must reject the partial dist tree instead.
await writeFile(path.join(dist, '.build-boundary.json'), `${JSON.stringify(portableMeta, null, 2)}\n`, { mode: 0o600 });

for (const [, output] of [...entries, ...copied]) {
  const stat = await lstat(path.join(root, output));
  if (!stat.isFile() || stat.size === 0) throw new Error(`Build did not produce ${output}`);
}
const outputBytes = results.flatMap(result => Object.values(result.metafile.outputs))
  .reduce((sum, item) => sum + (item.bytes ?? 0), 0);
console.log(`Built ${nodeEntries.length} self-contained Node entries and ${browserEntries.length} browser entry, 2 descriptors, ${bundledDependencies.length} license notices, and declarations in ${path.relative(root, dist)}/ (${outputBytes} JS/map bytes).`);
