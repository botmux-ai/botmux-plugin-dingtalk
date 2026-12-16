import { spawn } from 'node:child_process';
import { copyFile, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const require = createRequire(import.meta.url);
const { build } = require('esbuild');
const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

const external = [
  '@botmux-ai/native-gateway-sdk',
  'react',
  'react-dom',
  'ws',
  'zod',
];
const expectedDependencies = new Set(Object.keys(packageJson.dependencies ?? {}));
if (expectedDependencies.size !== external.length || !external.every(name => expectedDependencies.has(name))) {
  throw new Error(`Runtime dependencies must exactly match the external allowlist: ${external.join(', ')}`);
}

const entries = [
  ['src/service/index.ts', 'dist/service/index.js'],
  ['src/service/runner.ts', 'dist/service/runner.js'],
  ['src/cli/index.ts', 'dist/cli/index.js'],
  ['src/dashboard/index.ts', 'dist/dashboard/index.js'],
];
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

/** Keep every runtime package external and every bundled input inside src/. */
const dependencyBoundary = {
  name: 'dingtalk-dependency-boundary',
  setup(buildApi) {
    buildApi.onResolve({ filter: /.*/ }, args => {
      if (args.kind === 'entry-point') return undefined;
      if (args.path.startsWith('node:')) return { path: args.path, external: true };
      if (path.isAbsolute(args.path)) {
        throw new Error(`Absolute imports are not portable: ${args.path}`);
      }
      if (args.path.startsWith('.')) {
        const resolved = path.resolve(path.dirname(args.importer), args.path);
        const sourceRoot = path.join(root, 'src') + path.sep;
        if (!resolved.startsWith(sourceRoot)) {
          throw new Error(`Import escapes the plugin source tree: ${args.path}`);
        }
        return undefined;
      }
      const packageName = args.path.startsWith('@')
        ? args.path.split('/').slice(0, 2).join('/')
        : args.path.split('/')[0];
      if (!external.includes(packageName)) {
        throw new Error(`Undeclared or non-runtime import is not allowed: ${args.path}`);
      }
      return { path: args.path, external: true };
    });
  },
};

const result = await build({
  absWorkingDir: root,
  entryPoints: entries.map(([input]) => input),
  outdir: dist,
  outbase: 'src',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  jsx: 'automatic',
  sourcemap: true,
  sourcesContent: false,
  metafile: true,
  plugins: [dependencyBoundary],
  logLevel: 'silent',
});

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

// Keep the raw metafile out of the published package. Validation only needs the
// portable input/output relationship, not local paths or dependency sources.
const portableMeta = { inputs: {}, outputs: {} };
for (const [input, value] of Object.entries(result.metafile.inputs)) {
  if (input.startsWith('src/')) portableMeta.inputs[input] = { bytes: value.bytes };
}
for (const [output, value] of Object.entries(result.metafile.outputs)) {
  portableMeta.outputs[output] = {
    imports: value.imports.map(item => ({ path: item.path, external: item.external })),
  };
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
console.log(`Built ${entries.length} JavaScript entries, 2 descriptors, and TypeScript declarations in ${path.relative(root, dist)}/.`);
