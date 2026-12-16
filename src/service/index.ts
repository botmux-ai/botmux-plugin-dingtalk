import {
  DINGTALK_CONTROLLER_PORT_ENV,
} from '../plugin/dingtalk/controller-contract.js';

function declaredPort(): number {
  const raw = process.env[DINGTALK_CONTROLLER_PORT_ENV];
  if (raw === undefined || raw === '') return 19_362;
  if (!/^\d+$/.test(raw)) throw new Error('dingtalk_controller_port_invalid');
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('dingtalk_controller_port_invalid');
  }
  return port;
}

const port = declaredPort();

/** Botmux PluginServiceContribution: one auto controller, not one host service
 * per connection. runner.js creates the isolated per-connection gateway children. */
export default {
  mode: 'auto' as const,
  port,
  pm2: {
    script: './service/runner.js',
    env: { PORT: String(port) },
    autorestart: true,
    // Full gateway drain + bounded Core cleanup is owned by the runner.
    killTimeoutMs: 30_000,
  },
  urls({ host, port: actualPort }: { host: string; port?: number }) {
    const base = `http://${host}:${actualPort ?? port}`;
    return { openUrl: `${base}/health`, healthUrl: `${base}/health` };
  },
};
