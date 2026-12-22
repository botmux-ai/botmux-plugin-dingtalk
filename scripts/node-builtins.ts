import { spawnSync } from 'node:child_process';

/**
 * Canonical Node built-in module names.
 *
 * Build/validate scripts run under Bun 1.5, whose `node:module.builtinModules`
 * is *augmented* with Bun-compat entries (`ws`, `undici`, `bun:*`, ...). That
 * augmentation is wrong for the plugin boundary: the npm `ws` package must be
 * bundled (the esbuild/Node build did so), and treating Bun's compat `ws` as a
 * Node builtin would externalise it and break the zero-node_modules contract.
 * Resolve the list from the actual Node runtime (CI/local both provide Node
 * 22+), with a static fallback for the public core modules.
 */
const FALLBACK_NODE_BUILTINS = [
  'assert', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'dns', 'domain', 'events', 'fs', 'http', 'http2',
  'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks',
  'process', 'punycode', 'querystring', 'readline', 'repl', 'stream',
  'string_decoder', 'sys', 'timers', 'tls', 'trace_events', 'tty', 'url',
  'util', 'v8', 'vm', 'worker_threads', 'zlib',
];

let cached: Set<string> | undefined;

export function nodeBuiltinSet(): Set<string> {
  if (cached) return cached;
  try {
    const result = spawnSync(
      'node',
      ['-e', 'process.stdout.write(JSON.stringify(require("module").builtinModules))'],
      { encoding: 'utf8' },
    );
    if (result.status === 0 && result.stdout) {
      const names = JSON.parse(result.stdout) as string[];
      cached = new Set(names.flatMap(name => [name, `node:${name}`]));
      return cached;
    }
  } catch {
    // fall through to static list
  }
  cached = new Set(FALLBACK_NODE_BUILTINS.flatMap(name => [name, `node:${name}`]));
  return cached;
}
