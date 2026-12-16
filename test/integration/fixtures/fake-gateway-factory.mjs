import {
  createFakeDingtalkTransport,
  fakeDingtalkConnectionControlDir,
} from './fake-dingtalk-transport.mjs';

/**
 * Runner injection seam (test-only). The runner loads this module only under
 * BOTMUX_FENCED_RUN=1, then awaits this bootstrap to obtain the ordinary
 * createGateway(options) callback used by runDingtalkGateway.
 */
export async function createGateway({ options: bootstrap, createProductionGateway }) {
  if (bootstrap?.env?.BOTMUX_FENCED_RUN !== '1' || process.env.BOTMUX_FENCED_RUN !== '1') {
    throw new Error('fake gateway requires BOTMUX_FENCED_RUN=1');
  }
  if (typeof createProductionGateway !== 'function') {
    throw new Error('runner must provide createProductionGateway to the fenced gateway factory');
  }
  const controlRoot = bootstrap?.env?.BOTMUX_DINGTALK_FAKE_CONTROL_DIR;
  if (!controlRoot) throw new Error('BOTMUX_DINGTALK_FAKE_CONTROL_DIR is required by the fake gateway');
  const controlDir = bootstrap?.env?.BOTMUX_DINGTALK_FAKE_PER_CONNECTION === '1'
    ? fakeDingtalkConnectionControlDir(controlRoot, bootstrap.configFile)
    : controlRoot;

  return options => {
    const transport = createFakeDingtalkTransport({ controlDir });
    let core = options.core;
    if (bootstrap.env.BOTMUX_DINGTALK_FAKE_CORE_DIAGNOSTICS === '1') {
      core = Object.fromEntries(['trigger', 'result', 'interrupt'].map(method => [method, async (...args) => {
        try {
          const result = await options.core[method](...args);
          await transport.record('core_call', {
            method,
            ...(method === 'result' ? { ok: result?.ok, state: result?.state } : {}),
            ...(method === 'trigger' ? { ok: result?.ok, hasSession: Boolean(result?.async?.sessionId ?? result?.target?.sessionId), hasTriggerId: Boolean(result?.triggerId) } : {}),
          });
          return result;
        } catch (error) {
          await transport.record('core_error', {
            method,
            name: error?.name,
            code: error?.code,
            status: error?.status,
            reason: typeof error?.message === 'string' && /^dingtalk_[a-z0-9_]+$/.test(error.message) ? error.message : undefined,
          });
          throw error;
        }
      }]));
    }
    const gateway = createProductionGateway({
      ...options,
      core,
      request: transport.request,
      socketFactory: transport.socketFactory,
    });
    if (!gateway || typeof gateway.stop !== 'function' || typeof gateway.stream?.start !== 'function'
      || typeof gateway.bridge?.tick !== 'function') {
      throw new Error('production gateway factory returned an invalid gateway');
    }
    const stop = gateway.stop.bind(gateway);
    return {
      ...gateway,
      stop: async () => {
        try { await stop(); }
        finally { await transport.stop(); }
      },
    };
  };
}

export default createGateway;
