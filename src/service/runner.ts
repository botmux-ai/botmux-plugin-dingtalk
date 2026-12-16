import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runDingtalkGateway } from '../im/dingtalk/gateway/command.js';
import { createDingtalkGateway } from '../im/dingtalk/gateway/runtime.js';
import { DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE } from '../im/dingtalk/contract/fleet-member.js';
import {
  DINGTALK_PLUGIN_ID,
  DINGTALK_PLUGIN_ID_ENV,
  DINGTALK_PLUGIN_TOKEN_ENV,
} from '../plugin/dingtalk/controller-contract.js';
import {
  parseDingtalkControllerPort,
  startDingtalkControllerServer,
  type DingtalkControllerServer,
} from './controller.js';

type GatewayOptions = NonNullable<Parameters<typeof runDingtalkGateway>[1]>;
type GatewayFactory = NonNullable<GatewayOptions['createGateway']>;

/** A test-only composition root. Production has no module indirection and uses
 * runDingtalkGateway's real transport/Core composition. */
async function loadFencedGatewayFactory(env: NodeJS.ProcessEnv, file: string): Promise<GatewayFactory | undefined> {
  const source = env.BOTMUX_DINGTALK_GATEWAY_FACTORY;
  if (source === undefined) return undefined;
  if (env.BOTMUX_FENCED_RUN !== '1' || !isAbsolute(source)) throw new Error('dingtalk_gateway_factory_forbidden');
  const loaded = await import(pathToFileURL(resolve(source)).href) as {
    createGateway?: (input: {
      options: { configFile: string; env: NodeJS.ProcessEnv };
      createProductionGateway: typeof createDingtalkGateway;
    }) => GatewayFactory | Promise<GatewayFactory>;
  };
  if (typeof loaded.createGateway !== 'function') throw new Error('dingtalk_gateway_factory_invalid');
  const factory = await loaded.createGateway({
    options: { configFile: file, env: { ...env } },
    createProductionGateway: createDingtalkGateway,
  });
  if (typeof factory !== 'function') throw new Error('dingtalk_gateway_factory_invalid');
  return factory;
}

export async function runDingtalkServiceRunner(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  if (argv[0] === 'gateway') {
    if (argv.length !== 3 || argv[1] !== '--config' || !argv[2]) return DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE;
    const file = resolve(argv[2]);
    try {
      const createGateway = await loadFencedGatewayFactory(env, file);
      const abort = new AbortController();
      const stop = () => abort.abort();
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
      try {
        return await runDingtalkGateway(file, {
          env,
          signal: abort.signal,
          ...(createGateway ? { createGateway } : {}),
        });
      } finally {
        process.removeListener('SIGTERM', stop);
        process.removeListener('SIGINT', stop);
      }
    } catch {
      return DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE;
    }
  }
  if (argv.length) return DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE;
  const token = env[DINGTALK_PLUGIN_TOKEN_ENV];
  const pluginId = env[DINGTALK_PLUGIN_ID_ENV];
  if (!token || pluginId !== DINGTALK_PLUGIN_ID) throw new Error('dingtalk_controller_auth_invalid');
  let service: DingtalkControllerServer | undefined;
  let pendingSignal: NodeJS.Signals | undefined;
  const finishClose = (target: DingtalkControllerServer, signal: NodeJS.Signals) => {
    void target.close().then(() => {
      process.exitCode = signal === 'SIGINT' ? 130 : 0;
    }, () => { process.exitCode = 1; });
  };
  const requestClose = (signal: NodeJS.Signals) => {
    if (pendingSignal) return;
    pendingSignal = signal;
    if (service) finishClose(service, signal);
  };
  const onTerm = () => requestClose('SIGTERM');
  const onInt = () => requestClose('SIGINT');
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onInt);
  try {
    service = await startDingtalkControllerServer({
      token,
      pluginId,
      port: parseDingtalkControllerPort(env),
      root: env.BOTMUX_DINGTALK_ROOT,
      process: { runnerFile: fileURLToPath(import.meta.url), env },
    });
  } catch (error) {
    process.removeListener('SIGTERM', onTerm);
    process.removeListener('SIGINT', onInt);
    throw error;
  }
  if (pendingSignal) finishClose(service, pendingSignal);
  return 0;
}

export function isDingtalkRunnerMain(argument: string | undefined, moduleFile = fileURLToPath(import.meta.url)): boolean {
  if (!argument) return false;
  try { return realpathSync(argument) === realpathSync(moduleFile); }
  catch { return resolve(argument) === resolve(moduleFile); }
}

if (isDingtalkRunnerMain(process.argv[1])) {
  void runDingtalkServiceRunner().catch(() => {
    // Never serialize paths, environment, response bodies or child errors.
    console.error('[dingtalk] controller failed');
    process.exitCode = 1;
  });
}
