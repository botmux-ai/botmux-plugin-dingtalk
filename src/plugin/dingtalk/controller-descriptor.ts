import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../../shared/atomic-write.js';
import { withFileLockSync } from '../../shared/file-lock.js';
import {
  ensureDingtalkPrivateDirectory,
  readDingtalkPrivateText,
  syncDingtalkDirectory,
} from '../../im/dingtalk/config/discovery.js';
import { nativeGatewayProcessRuntime } from '../../shared/process-identity.js';
import {
  createDingtalkControllerClient,
  DINGTALK_PLUGIN_ID,
  type DingtalkControllerClient,
} from './controller-contract.js';

export interface DingtalkControllerDescriptor {
  version: 1;
  endpoint: string;
  pid: number;
  processStart: string;
  tokenFile: string;
  /** Random per server start. Optional only when reading legacy descriptors. */
  generation?: string;
}

export function dingtalkControllerDescriptorPath(root: string): string {
  return join(root, 'controller.json');
}
export function defaultDingtalkControllerTokenFile(env: NodeJS.ProcessEnv = process.env): string {
  const pluginHome = env.BOTMUX_PLUGIN_HOME
    ?? join(env.HOME ?? homedir(), '.botmux', 'plugins', DINGTALK_PLUGIN_ID);
  return join(pluginHome, 'private', 'card-actions.token');
}

function validEndpoint(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1'
      && !!url.port && url.pathname === '/' && !url.username && !url.password
      && !url.search && !url.hash;
  } catch { return false; }
}
function parseDescriptor(raw: string | undefined): DingtalkControllerDescriptor | undefined {
  if (raw === undefined) return undefined;
  const value = JSON.parse(raw) as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['version', 'endpoint', 'pid', 'processStart', 'tokenFile', 'generation'].includes(key))
    || value.version !== 1 || typeof value.endpoint !== 'string' || !validEndpoint(value.endpoint)
    || !Number.isSafeInteger(value.pid) || (value.pid as number) <= 1
    || typeof value.processStart !== 'string' || !value.processStart
    || typeof value.tokenFile !== 'string' || !value.tokenFile
    || (value.generation !== undefined
      && (typeof value.generation !== 'string' || !/^[a-f0-9]{32}$/.test(value.generation)))) throw new Error();
  return value as unknown as DingtalkControllerDescriptor;
}

export function readDingtalkControllerDescriptor(root: string): DingtalkControllerDescriptor | undefined {
  try { return parseDescriptor(readDingtalkPrivateText(dingtalkControllerDescriptorPath(root), root)); }
  catch { throw new Error('dingtalk_controller_descriptor_unavailable'); }
}

/** Startup publication and shutdown deletion share the same advisory lock. */
export function publishDingtalkControllerDescriptor(
  root: string,
  descriptor: DingtalkControllerDescriptor,
): void {
  ensureDingtalkPrivateDirectory(root);
  parseDescriptor(JSON.stringify(descriptor));
  const file = dingtalkControllerDescriptorPath(root);
  withFileLockSync(file, () => {
    atomicWriteFileSync(file, JSON.stringify(descriptor), {
      mode: 0o600, durable: true, followTargetSymlink: false,
    });
  });
}

function sameDescriptor(left: DingtalkControllerDescriptor, right: DingtalkControllerDescriptor): boolean {
  return left.version === right.version && left.endpoint === right.endpoint
    && left.pid === right.pid && left.processStart === right.processStart
    && left.tokenFile === right.tokenFile && left.generation === right.generation;
}

export function deleteDingtalkControllerDescriptor(
  root: string,
  expected: DingtalkControllerDescriptor,
): boolean {
  const file = dingtalkControllerDescriptorPath(root);
  try {
    return withFileLockSync(file, () => {
      const current = readDingtalkControllerDescriptor(root);
      if (!current || !sameDescriptor(current, expected)) return false;
      unlinkSync(file);
      syncDingtalkDirectory(root);
      return true;
    });
  } catch { return false; }
}

function tokenPath(value: string, env: NodeJS.ProcessEnv): string {
  const expanded = value === '~' ? (env.HOME ?? homedir())
    : value.startsWith('~/') ? join(env.HOME ?? homedir(), value.slice(2)) : value;
  if (!isAbsolute(expanded)) throw new Error('dingtalk_controller_token_unavailable');
  return resolve(expanded);
}
function readToken(file: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024
      || (stat.mode & 0o777) !== 0o600 || (process.getuid && stat.uid !== process.getuid())) throw new Error();
    const buffer = Buffer.alloc(1025);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes > 1024) throw new Error();
    return buffer.subarray(0, bytes).toString('utf8').trim();
  } catch { throw new Error('dingtalk_controller_token_unavailable'); }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** CLI disk bootstrap: validate the recorded controller generation before
 * reading/sending the dedicated plugin token. No native credential fallback. */
export function createDingtalkControllerClientFromDisk(options: {
  root: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}): DingtalkControllerClient {
  const env = options.env ?? process.env;
  const descriptor = readDingtalkControllerDescriptor(options.root);
  if (!descriptor) throw new Error('dingtalk_controller_unavailable');
  const identity = nativeGatewayProcessRuntime.readIdentity(descriptor.pid, descriptor.processStart);
  if (!identity || identity !== descriptor.processStart) throw new Error('dingtalk_controller_unavailable');
  const second = nativeGatewayProcessRuntime.readIdentity(descriptor.pid, identity);
  if (second !== identity) throw new Error('dingtalk_controller_unavailable');
  return createDingtalkControllerClient({
    endpoint: descriptor.endpoint,
    token: readToken(tokenPath(descriptor.tokenFile, env)),
    pluginId: DINGTALK_PLUGIN_ID,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
}
