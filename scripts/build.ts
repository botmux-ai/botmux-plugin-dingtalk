#!/usr/bin/env bun
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeBuiltinSet } from './node-builtins.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');
const stampDirName = 'botmux-build';
const require = createRequire(import.meta.url);

// The Core installer copies only dist/. Runtime packages are therefore bundled,
// and are development dependencies rather than install-time registry requests.
const bundledPackages = ['@botmux-ai/native-gateway-sdk', 'ws', 'zod'];
const optionalExternal = new Set(['bufferutil', 'utf-8-validate']);
const nodeBuiltins = nodeBuiltinSet();
const sourceRoot = join(rootDir, 'src');

// Keep the exact marker the validate contract expects at the head of every
// Node ESM bundle (binds the CJS require shim for bundled CJS dependencies).
const nodeCjsBanner =
  'import { createRequire as __botmuxCreateRequire } from "node:module"; const require = __botmuxCreateRequire(import.meta.url);';

type BoundaryRecord = {
  externals: string[];
};

function assertNoSymlinks(dir: string): void {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink in build output: ${full}`);
    }
    if (st.isDirectory()) assertNoSymlinks(full);
  }
}

/**
 * P1 guard from the Phase 1/2 review: the atomic swap must never rename/delete
 * through a symlink that points outside the repo (e.g. a linked
 * dist/botmux-build). Reject a symlinked dist root or any symlinked top-level
 * entry before touching the tree.
 */
function assertDistSwapSafe(): void {
  if (!existsSync(distDir)) return;
  if (lstatSync(distDir).isSymbolicLink()) {
    throw new Error(`Refusing to swap through a symbolic-link dist directory: ${distDir}`);
  }
  for (const name of readdirSync(distDir)) {
    const full = join(distDir, name);
    if (lstatSync(full).isSymbolicLink()) {
      throw new Error(`Refusing to swap through symbolic-link dist entry: ${full}`);
    }
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !resolve(rel).startsWith('..'));
}

/**
 * Port of the esbuild dependencyBoundary plugin to Bun's plugin API. It keeps
 * the exact portability contract: only declared packages may enter the Node
 * bundles; the browser bundle can never see Node builtins or bare packages.
 */
function dependencyBoundary(browser: boolean, record: BoundaryRecord) {
  return {
    name: browser ? 'dingtalk-browser-dependency-boundary' : 'dingtalk-node-dependency-boundary',
    setup(build: Bun.PluginBuilder) {
      build.onResolve({ filter: /.*/ }, args => {
        // Bun reports entrypoints as 'entry-point-build' (esbuild uses 'entry-point').
        if (String(args.kind).startsWith('entry-point')) return undefined;
        const specifier = args.path;

        if (nodeBuiltins.has(specifier)) {
          if (browser) throw new Error(`Dashboard browser build cannot import Node builtin: ${specifier}`);
          record.externals.push(specifier);
          return { external: true };
        }

        if (specifier.startsWith('/')) {
          throw new Error(`Absolute imports are not portable: ${specifier}`);
        }

        if (specifier.startsWith('.')) {
          const importer = args.importer ? resolve(args.importer) : undefined;
          if (importer && isInside(importer, sourceRoot)) {
            const resolved = resolve(dirname(importer), specifier);
            if (!isInside(resolved, sourceRoot)) {
              throw new Error(`Import escapes the plugin source tree: ${specifier}`);
            }
          }
          return undefined;
        }

        if (browser && specifier === 'react/jsx-runtime') {
          return { path: join(sourceRoot, 'dashboard', 'jsx-runtime.ts') };
        }
        if (browser) throw new Error(`Dashboard browser build cannot import a package: ${specifier}`);

        const packageName = specifier.startsWith('@')
          ? specifier.split('/').slice(0, 2).join('/')
          : specifier.split('/')[0]!;
        if (optionalExternal.has(packageName)) {
          return { path: join(sourceRoot, 'shared', 'ws-optional-native.ts') };
        }
        if (!bundledPackages.includes(packageName)) {
          throw new Error(`Undeclared or non-runtime import is not allowed: ${specifier}`);
        }
        return undefined;
      });
    },
  };
}

async function bundleEntry(
  entryAbs: string,
  outFileAbs: string,
  target: 'node' | 'browser',
  record: BoundaryRecord,
): Promise<void> {
  const result = await Bun.build({
    entrypoints: [entryAbs],
    target,
    format: 'esm',
    minify: true,
    sourcemap: 'external',
    ...(target === 'node' ? { banner: nodeCjsBanner } : {}),
    plugins: [dependencyBoundary(target === 'browser', record)],
  });
  if (!result.success) {
    const logs = result.logs.map(log => `${log.level}: ${log.message}`).join('\n');
    throw new Error(`Bun.build failed for ${entryAbs}\n${logs}`);
  }
  mkdirSync(dirname(outFileAbs), { recursive: true });
  const jsArtifact = result.outputs.find(o => o.kind === 'entry-point');
  const mapArtifact = result.outputs.find(o => o.kind === 'sourcemap');
  if (!jsArtifact) throw new Error(`Bun.build produced no JS output for ${entryAbs}`);
  await Bun.write(outFileAbs, jsArtifact);
  if (mapArtifact) {
    const mapText = await new Response(mapArtifact).text();
    try {
      const map = JSON.parse(mapText) as { sources?: string[]; sourcesContent?: unknown; [k: string]: unknown };
      delete map.sourcesContent; // esbuild baseline emitted no embedded source
      if (Array.isArray(map.sources)) {
        // Bun emits cwd-relative sources (src/...); make them relative to the
        // emitted .map so source maps keep working and never embed host paths.
        const mapDir = dirname(outFileAbs);
        map.sources = map.sources.map(source => {
          if (source.startsWith('..') || source.startsWith('/')) return source;
          return relative(mapDir, resolve(rootDir, source));
        });
      }
      await Bun.write(`${outFileAbs}.map`, JSON.stringify(map));
    } catch {
      await Bun.write(`${outFileAbs}.map`, mapText);
    }
  }
}

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function copyRegular(source: string, target: string): void {
  const st = lstatSync(source);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(`Expected regular file: ${source}`);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target);
}

function collectSrcInputs(): Record<string, { bytes: number }> {
  const inputs: Record<string, { bytes: number }> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx|json)$/.test(name)) {
        const rel = relative(rootDir, full).split(join('/')).join('/');
        inputs[rel] = { bytes: st.size };
      }
    }
  };
  walk(sourceRoot);
  return inputs;
}

function copyBundledLicenses(stagingDir: string) {
  const notices: Array<{
    name: string;
    version: string;
    license: string;
    licenseFile: string;
    sha256: string;
  }> = [];
  for (const name of bundledPackages) {
    const packageFile = require.resolve(`${name}/package.json`);
    const packageRoot = dirname(packageFile);
    const pkg = JSON.parse(readFileSync(packageFile, 'utf8')) as {
      version: string;
      license?: string;
    };
    let licenseSource: string | undefined;
    for (const candidate of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE']) {
      const candidatePath = join(packageRoot, candidate);
      let st;
      try {
        st = lstatSync(candidatePath);
      } catch {
        continue;
      }
      if (st.isFile() && !st.isSymbolicLink()) {
        licenseSource = candidatePath;
        break;
      }
    }
    if (!licenseSource) throw new Error(`Bundled dependency ${name} has no regular LICENSE file.`);
    const bytes = readFileSync(licenseSource);
    if (!bytes.length) throw new Error(`Bundled dependency ${name} has an empty license.`);
    const filename = `${name.replace(/^@/, '').replace(/\//g, '--')}.txt`;
    const relativeLicense = `dist/licenses/${filename}`;
    const target = join(stagingDir, 'licenses', filename);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    notices.push({
      name,
      version: pkg.version,
      license: pkg.license ?? 'UNKNOWN',
      licenseFile: relativeLicense,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }
  return notices;
}

function emitDeclarations(stagingDir: string): void {
  const typeScriptCli = require.resolve('typescript/lib/tsc.js');
  const result = spawnSync(
    'node',
    [typeScriptCli, '--project', join(rootDir, 'tsconfig.json'), '--emitDeclarationOnly', '--pretty', 'false', '--outDir', join(stagingDir, 'types')],
    { cwd: rootDir, stdio: 'inherit', env: { ...process.env, NO_COLOR: '1' } },
  );
  if (result.status !== 0) {
    throw new Error(`Type declaration generation failed (${result.signal ?? `exit ${result.status}`}).`);
  }
}

function swapDistAtomically(stagingDir: string): void {
  assertDistSwapSafe();
  mkdirSync(distDir, { recursive: true });
  const backupDir = join(rootDir, `.dist-previous-${process.pid}-${Date.now()}`);
  mkdirSync(backupDir, { recursive: true });

  const movedOut: string[] = [];
  const movedIn: string[] = [];
  try {
    for (const name of readdirSync(distDir)) {
      if (name === stampDirName) continue;
      renameSync(join(distDir, name), join(backupDir, name));
      movedOut.push(name);
    }
    for (const name of readdirSync(stagingDir)) {
      if (name === stampDirName) continue;
      renameSync(join(stagingDir, name), join(distDir, name));
      movedIn.push(name);
    }
    // Stamp LAST so the Botmux --link supervisor reloads once cleanly.
    const stampDir = join(distDir, stampDirName);
    mkdirSync(stampDir, { recursive: true });
    writeFileSync(join(stampDir, 'stamp'), `${Date.now()}\n`, 'utf8');

    rmSync(stagingDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
  } catch (err) {
    for (const name of movedIn) rmSync(join(distDir, name), { recursive: true, force: true });
    for (const name of movedOut) {
      if (existsSync(join(backupDir, name))) renameSync(join(backupDir, name), join(distDir, name));
    }
    rmSync(stagingDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
    throw err;
  }
}

async function main(): Promise<void> {
  const stagingDir = join(rootDir, `.dist-next-${process.pid}-${Date.now()}`);
  mkdirSync(stagingDir, { recursive: true });

  const nodeEntries: Array<[string, string]> = [
    ['src/service/index.ts', 'service/index.js'],
    ['src/service/runner.ts', 'service/runner.js'],
    ['src/cli/index.ts', 'cli/index.js'],
  ];
  const browserEntries: Array<[string, string]> = [['src/dashboard/index.ts', 'dashboard/index.js']];
  const allEntries = [...nodeEntries, ...browserEntries];

  for (const [input] of allEntries) {
    const st = lstatSync(join(rootDir, input));
    if (!st.isFile() || st.isSymbolicLink()) throw new Error(`Missing build entry ${input}; the public plugin entry contract is required.`);
  }

  const boundaryOutputs: Record<string, { imports: Array<{ path: string; external: boolean }> }> = {};

  try {
    // Standalone dist always resolves as ESM even when copied without the root manifest.
    writeJson(join(stagingDir, 'package.json'), { private: true, type: 'module' });

    for (const [input, outputRel] of nodeEntries) {
      const record: BoundaryRecord = { externals: [] };
      const outAbs = join(stagingDir, outputRel);
      await bundleEntry(join(rootDir, input), outAbs, 'node', record);
      boundaryOutputs[`dist/${outputRel}`] = {
        imports: record.externals.map(path => ({ path, external: true })),
      };
      boundaryOutputs[`dist/${outputRel}.map`] = { imports: [] };
    }
    for (const [input, outputRel] of browserEntries) {
      const record: BoundaryRecord = { externals: [] };
      const outAbs = join(stagingDir, outputRel);
      await bundleEntry(join(rootDir, input), outAbs, 'browser', record);
      if (record.externals.length > 0) {
        throw new Error(`Browser bundle must have no external imports: ${record.externals.join(', ')}`);
      }
      boundaryOutputs[`dist/${outputRel}`] = { imports: [] };
      boundaryOutputs[`dist/${outputRel}.map`] = { imports: [] };
    }

    // Static descriptors copied verbatim (they are the public command/summary contracts).
    copyRegular(join(rootDir, 'src/cli/commands.json'), join(stagingDir, 'cli/commands.json'));
    copyRegular(join(rootDir, 'src/dashboard/summary.json'), join(stagingDir, 'dashboard/summary.json'));
    copyRegular(join(rootDir, 'LICENSE'), join(stagingDir, 'LICENSE'));

    const bundledDependencies = copyBundledLicenses(stagingDir);

    // Declarations (.d.ts) are part of the published dist contract.
    emitDeclarations(stagingDir);

    const portableMeta = {
      inputs: collectSrcInputs(),
      outputs: boundaryOutputs,
      bundledDependencies,
    };
    writeFileSync(join(stagingDir, '.build-boundary.json'), `${JSON.stringify(portableMeta, null, 2)}\n`, { mode: 0o600 });

    // Every declared artifact must exist and be non-empty.
    const required = [
      ...allEntries.map(([, out]) => out),
      'cli/commands.json',
      'dashboard/summary.json',
      'LICENSE',
      '.build-boundary.json',
      'package.json',
      'types/src/service/index.d.ts',
    ];
    for (const rel of required) {
      const full = join(stagingDir, rel);
      const st = lstatSync(full);
      if (!st.isFile() || st.size === 0) throw new Error(`Build did not produce non-empty ${rel}`);
    }

    assertNoSymlinks(stagingDir);
    swapDistAtomically(stagingDir);

    console.log(
      `Built ${nodeEntries.length} self-contained Node entries and ${browserEntries.length} browser entry, 2 descriptors, ${bundledDependencies.length} license notices, and declarations in dist/ (atomic stamp updated).`,
    );
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

await main();
