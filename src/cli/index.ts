import {
  NATIVE_GATEWAY_CORE_LAUNCH_ENV,
  parseNativeGatewayCoreLaunch,
  type NativeGatewayCoreLaunch,
} from '@botmux-ai/native-gateway-sdk';
import { runDingtalkCli } from './dingtalk/command.js';
import { runDingtalkSetup } from './dingtalk/setup.js';
import type { runDingtalkGateway } from '../im/dingtalk/gateway/command.js';
import type { DingtalkLifecycleDeps } from './dingtalk/lifecycle.js';
import type { SandboxContext } from '../shared/sandbox-host-hint.js';

export interface DingtalkCliRunContext {
  args: readonly string[];
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  root?: string;
  logDir?: string;
  sandbox?: SandboxContext;
  print?: (line: string) => void;
  note?: (line: string) => void;
  controller?: DingtalkLifecycleDeps;
  /** Behavior test seams; production always uses the real gateway/setup functions. */
  gateway?: typeof runDingtalkGateway;
  setup?: typeof runDingtalkSetup;
}

export interface DingtalkCliPluginApi {
  nativeGateway?: {
    /** Validated host descriptor; the plugin never derives a Core from __dirname. */
    coreLaunch?: NativeGatewayCoreLaunch | string;
  };
}

export async function run(ctx: DingtalkCliRunContext, api: DingtalkCliPluginApi = {}): Promise<number> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...ctx.env };
  const supplied = api.nativeGateway?.coreLaunch;
  if (supplied !== undefined) {
    env[NATIVE_GATEWAY_CORE_LAUNCH_ENV] = JSON.stringify(parseNativeGatewayCoreLaunch(supplied));
  }
  const options = {
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    env,
    ...(ctx.root ? { root: ctx.root } : {}),
    ...(ctx.logDir ? { logDir: ctx.logDir } : {}),
    ...(ctx.sandbox ? { sandbox: ctx.sandbox } : {}),
    ...(ctx.print ? { print: ctx.print } : {}),
    ...(ctx.note ? { note: ctx.note } : {}),
    ...(ctx.controller ? { controller: ctx.controller } : {}),
    ...(ctx.gateway ? { gateway: ctx.gateway } : {}),
  };
  if (ctx.args[0] === 'setup' && ctx.args.length === 1) {
    return (ctx.setup ?? runDingtalkSetup)({
      ...(ctx.root ? { root: ctx.root } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      env,
    });
  }
  return runDingtalkCli([...ctx.args], options);
}

const handler = { run };
export default { dingtalk: handler, 'dingtalk-plugin': handler };
