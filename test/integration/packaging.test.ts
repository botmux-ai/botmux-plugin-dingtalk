import { describe, it, expect } from 'bun:test';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const rootDir = resolve(import.meta.dirname, '..', '..');
const PACKAGING_TIMEOUT_MS = 180_000;

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('missing free port');
  const port = addr.port;
  await new Promise<void>(r => server.close(() => r()));
  return port;
}

function runCmd(
  bin: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    // When this suite runs inside `npm publish --dry-run` (prepublishOnly), npm
    // injects npm_config_dry_run=true into every child; a nested `npm pack` would
    // then print JSON but write no tarball. The packaging probe must really pack.
    const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) };
    delete env.npm_config_dry_run;
    delete env.NPM_CONFIG_DRY_RUN;
    execFile(
      bin,
      args,
      {
        cwd: opts.cwd,
        env,
        timeout: opts.timeoutMs ?? 90_000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const exitCode =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : err
              ? 1
              : 0;
        resolvePromise({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

async function waitForFile(file: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fsp.access(file);
      return;
    } catch {
      await new Promise(r => setTimeout(r, 100));
    }
  }
  throw new Error(`Timed out waiting for ${file}`);
}

describe('DingTalk tarball packaging, self-containment, and Node + Bun runtime compatibility', () => {
  it(
    'packs via npm pack, installs with --ignore-scripts into a clean temp dir, and runs standalone dist under Node and Bun',
    async () => {
      const tmp = await fsp.mkdtemp(join(tmpdir(), 'dingtalk-pack-test-'));
      try {
        const packRes = await runCmd('npm', ['pack', '--pack-destination', tmp, '--json'], { cwd: rootDir });
        expect(packRes.exitCode, `npm pack failed: ${packRes.stderr}`).toBe(0);
        const packInfo = JSON.parse(packRes.stdout) as Array<{ filename: string; size: number }>;
        const tgzName = packInfo[0]?.filename;
        expect(tgzName, 'npm pack must emit a tarball filename').toBeTruthy();
        if (!tgzName) throw new Error('npm pack did not emit a tarball filename');
        // The self-contained tarball must stay comfortably under the 1 MiB release budget.
        expect(packInfo[0]!.size).toBeLessThan(1024 * 1024);
        const tgzPath = join(tmp, tgzName);

        const tarList = await runCmd('tar', ['-tzf', tgzPath], { cwd: tmp });
        expect(tarList.exitCode, `tar -tzf failed: ${tarList.stderr}`).toBe(0);
        const entries = tarList.stdout.split(/\r?\n/).filter(Boolean);
        for (const expected of [
          'package/package.json',
          'package/plugin.json',
          'package/README.md',
          'package/LICENSE',
          'package/docs/dingtalk.md',
          'package/dist/package.json',
          'package/dist/service/index.js',
          'package/dist/service/runner.js',
          'package/dist/cli/index.js',
          'package/dist/cli/commands.json',
          'package/dist/dashboard/index.js',
          'package/dist/dashboard/summary.json',
          'package/dist/LICENSE',
          'package/dist/.build-boundary.json',
          'package/dist/licenses/ws.txt',
          'package/dist/licenses/zod.txt',
          'package/dist/licenses/botmux-ai--native-gateway-sdk.txt',
          'package/dist/types/src/service/index.d.ts',
          'package/dist/botmux-build/stamp',
        ]) {
          expect(entries.includes(expected), `tarball must contain ${expected}`).toBeTruthy();
        }
        expect(entries.some(e => e.includes('node_modules'))).toBe(false);
        // Raw TypeScript sources are not shipped; declarations live under dist/types.
        expect(entries.some(e => e.startsWith('package/src/'))).toBe(false);

        const tgzBytes = await fsp.readFile(tgzPath);
        const sri = `sha512-${createHash('sha512').update(tgzBytes).digest('base64')}`;
        expect(sri).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);

        const installDir = join(tmp, 'install-target');
        await fsp.mkdir(installDir, { recursive: true });
        await fsp.writeFile(
          join(installDir, 'package.json'),
          JSON.stringify({ name: 'tarball-consumer', private: true, version: '1.0.0' }),
        );
        const inst = await runCmd(
          'npm',
          ['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', tgzPath],
          { cwd: installDir, timeoutMs: PACKAGING_TIMEOUT_MS },
        );
        expect(inst.exitCode, `npm install tarball failed: ${inst.stderr}`).toBe(0);

        const installedPkg = join(installDir, 'node_modules', '@botmux-ai', 'plugin-dingtalk');
        const isolatedDist = join(tmp, 'isolated-dist');
        await fsp.cp(join(installedPkg, 'dist'), isolatedDist, { recursive: true });

        const topPkgs = await fsp.readdir(join(installDir, 'node_modules'));
        expect(topPkgs.filter(p => !p.startsWith('.'))).toEqual(['@botmux-ai']);

        // In-process sanity under the bun:test runner.
        const svc = (await import(pathToFileURL(join(isolatedDist, 'service', 'index.js')).href)) as {
          default: { mode: string; pm2: { script: string } };
        };
        expect(svc.default.mode).toBe('auto');
        expect(svc.default.pm2.script).toBe('./service/runner.js');
        const cli = (await import(pathToFileURL(join(isolatedDist, 'cli', 'index.js')).href)) as {
          default: Record<string, unknown>;
        };
        expect(typeof (cli.default['dingtalk-plugin'] ?? cli.default.dingtalk)).toBe('object');

        // Explicit Node 22+ probe (the bun:test process itself is Bun).
        const nodeVer = await runCmd('node', ['--version'], { cwd: tmp });
        expect(nodeVer.exitCode).toBe(0);
        const nodeProbe = await runCmd(
          'node',
          [
            '--input-type=module',
            '-e',
            [
              `const svc = (await import(${JSON.stringify(join(isolatedDist, 'service', 'index.js'))})).default;`,
              `const cli = (await import(${JSON.stringify(join(isolatedDist, 'cli', 'index.js'))})).default;`,
              `const dash = await import(${JSON.stringify(join(isolatedDist, 'dashboard', 'index.js'))});`,
              `if (svc.mode !== 'auto' || svc.pm2.script !== './service/runner.js') process.exit(2);`,
              `if (typeof cli['dingtalk-plugin'] !== 'object' && typeof cli.dingtalk !== 'object') process.exit(3);`,
              `if (typeof dash.default !== 'function') process.exit(4);`,
              `console.log('NODE_OK');`,
            ].join(' '),
          ],
          { cwd: tmp, timeoutMs: 60_000 },
        );
        expect(nodeProbe.exitCode, `Node probe failed: ${nodeProbe.stderr}`).toBe(0);
        expect(nodeProbe.stdout.includes('NODE_OK')).toBe(true);

        // Explicit Bun probe.
        const bunVer = await runCmd('bun', ['--version'], { cwd: tmp });
        if (bunVer.exitCode === 0) {
          const bunProbe = await runCmd(
            'bun',
            [
              '-e',
              [
                `const svc = (await import(${JSON.stringify(join(isolatedDist, 'service', 'index.js'))})).default;`,
                `const cli = (await import(${JSON.stringify(join(isolatedDist, 'cli', 'index.js'))})).default;`,
                `if (svc.mode !== 'auto' || (typeof cli['dingtalk-plugin'] !== 'object' && typeof cli.dingtalk !== 'object')) process.exit(2);`,
                `console.log('BUN_OK');`,
              ].join(' '),
            ],
            { cwd: tmp, timeoutMs: 60_000 },
          );
          expect(bunProbe.exitCode, `Bun probe failed: ${bunProbe.stderr}`).toBe(0);
          expect(bunProbe.stdout.includes('BUN_OK')).toBe(true);
        }

        // Real Node process startup + health + graceful SIGTERM drain of the
        // packaged runner (no native Core is started merely to publish the
        // controller descriptor).
        // The runner enforces 0700 on its private roots; pre-creating them with
        // the default umask would trip dingtalk_unsafe_directory. Create only the
        // 0700 HOME and let the runner create its private tree securely.
        const runnerHome = join(tmp, 'runner-home');
        const dataRoot = join(runnerHome, '.botmux', 'dingtalk');
        const pluginHome = join(runnerHome, '.botmux', 'plugins', 'dingtalk');
        await fsp.mkdir(runnerHome, { recursive: true, mode: 0o700 });
        const port = await freePort();
        const runner = spawn('node', [join(isolatedDist, 'service', 'runner.js')], {
          cwd: tmp,
          env: {
            ...process.env,
            HOME: runnerHome,
            PORT: String(port),
            BOTMUX_DINGTALK_CONTROLLER_PORT: String(port),
            BOTMUX_DINGTALK_ROOT: dataRoot,
            BOTMUX_PLUGIN_ID: 'dingtalk',
            BOTMUX_PLUGIN_CARD_ACTION_TOKEN: 'a'.repeat(43),
            BOTMUX_PLUGIN_HOME: pluginHome,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let runnerErr = '';
        runner.stderr?.on('data', c => {
          runnerErr = (runnerErr + String(c)).slice(-8192);
        });
        try {
          const descriptor = join(dataRoot, 'controller.json');
          const earlyExit = new Promise<string>(resolveP => {
            runner.on('exit', code => resolveP(`runner exited early code=${code} stderr=${runnerErr}`));
          });
          const readiness = waitForFile(descriptor, 60_000).then(() => 'ready' as const);
          const outcome = await Promise.race([readiness, earlyExit]);
          if (outcome !== 'ready') throw new Error(outcome);
          const desc = JSON.parse(await fsp.readFile(descriptor, 'utf8')) as {
            endpoint: string; pid: number; tokenFile: string;
          };
          expect(desc.endpoint.startsWith('http://127.0.0.1:')).toBe(true);
          expect(desc.pid).toBe(runner.pid);
          expect(desc.tokenFile).toContain('card-actions.token');
          // The controller is a privileged control plane: the bearer-token gate
          // runs before dispatch for EVERY route, including /health. An anonymous
          // probe must therefore be 401 (never accept it via "<500"); the smoke
          // injects the controller token via BOTMUX_PLUGIN_CARD_ACTION_TOKEN (the
          // host normally materializes desc.tokenFile), so authenticate with that
          // same secret and expect a real 200 health response.
          const healthUrl = `${desc.endpoint}/health`;
          const anonHealth = await fetch(healthUrl, { signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
          expect(anonHealth, 'anonymous health probe must respond').toBeTruthy();
          expect(anonHealth!.status).toBe(401);
          const controllerToken = 'a'.repeat(43);
          const healthRes = await fetch(healthUrl, {
            signal: AbortSignal.timeout(5_000),
            headers: {
              Authorization: `Bearer ${controllerToken}`,
              'X-Botmux-Plugin-Id': 'dingtalk',
            },
          }).catch(() => undefined);
          expect(healthRes, 'authenticated health probe must respond').toBeTruthy();
          expect(healthRes!.status).toBe(200);
          const healthBody = (await healthRes!.json()) as Record<string, unknown>;
          expect(healthBody).toBeTruthy();
          expect(JSON.stringify(desc)).not.toContain('a'.repeat(43));

          const closed = new Promise<number | null>(resolveP => runner.on('close', code => resolveP(code)));
          runner.kill('SIGTERM');
          const code = await Promise.race([
            closed,
            new Promise<null>(resolveP => setTimeout(() => resolveP(null), 15_000)),
          ]);
          expect(code, `runner should exit 0 on SIGTERM; stderr=${runnerErr}`).toBe(0);
          const gone = await new Promise<boolean>(resolveP => {
            const deadline = Date.now() + 5_000;
            const tick = async (): Promise<void> => {
              try {
                await fsp.access(descriptor);
                if (Date.now() > deadline) return resolveP(false);
                setTimeout(() => void tick(), 100);
              } catch {
                resolveP(true);
              }
            };
            void tick();
          });
          expect(gone, 'runner must remove controller.json on graceful drain').toBe(true);
        } finally {
          if (runner.exitCode === null && runner.signalCode === null) {
            runner.kill('SIGKILL');
          }
        }
      } finally {
        await fsp.rm(tmp, { recursive: true, force: true });
      }
    },
    PACKAGING_TIMEOUT_MS,
  );

  it('defines Bun 1.5 CI and OIDC Trusted Publishing without internal registry leaks', async () => {
    const ci = await fsp.readFile(join(rootDir, '.github', 'workflows', 'ci.yml'), 'utf8');
    expect(ci.includes('oven-sh/setup-bun@v2')).toBe(true);
    expect(ci.includes('bun-version: 1.5.0')).toBe(true);
    expect(ci.includes('bun install --frozen-lockfile')).toBe(true);
    expect(ci.includes('bun run test')).toBe(true);
    expect(ci.includes('node-version: 22')).toBe(true);

    const pub = await fsp.readFile(join(rootDir, '.github', 'workflows', 'publish.yml'), 'utf8');
    expect(pub.includes('bun-version: 1.5.0')).toBe(true);
    expect(pub.includes('bun install --frozen-lockfile')).toBe(true);
    expect(pub.includes('npm install -g npm@^11.5.1')).toBe(true);
    expect(pub.includes('npm publish --access public --provenance')).toBe(true);
    expect(pub).toMatch(/id-token:\s*write/);
    expect(pub).not.toContain('bnpm.byted.org');

    const lock = await fsp.readFile(join(rootDir, 'bun.lock'), 'utf8');
    expect(lock.includes('bnpm.byted.org')).toBe(false);
    expect(lock.includes('byted.org')).toBe(false);
    const pkg = JSON.parse(await fsp.readFile(join(rootDir, 'package.json'), 'utf8')) as {
      publishConfig?: { registry?: string };
    };
    expect(pkg.publishConfig?.registry).toBe('https://registry.npmjs.org/');
  });
});
