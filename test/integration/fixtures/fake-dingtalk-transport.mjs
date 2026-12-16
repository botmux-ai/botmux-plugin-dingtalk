import { realpathSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const ROBOT_TOPIC = '/v1.0/im/bot/messages/get';
const json = value => JSON.stringify(value);

/** Separate file queues for independent gateway processes in one fenced test. */
export function fakeDingtalkConnectionControlDir(base, configFile) {
  let canonical = path.resolve(configFile);
  try { canonical = realpathSync(canonical); } catch { /* The caller reports missing configs. */ }
  return path.join(base, createHash('sha256').update(canonical).digest('hex'));
}
const response = (body, status = 200) => new Response(json(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

/**
 * File-controlled, entirely in-process DingTalk transport. No method delegates
 * to fetch or WebSocket. The control directory must live under the fenced HOME.
 */
export function createFakeDingtalkTransport({ controlDir }) {
  if (!controlDir || !path.isAbsolute(controlDir)) throw new Error('fake controlDir must be absolute');
  const events = path.join(controlDir, 'events.ndjson');
  const inbound = path.join(controlDir, 'inbound');
  const state = {
    socket: undefined,
    seen: new Set(),
    sequence: 0,
    stopped: false,
  };
  const ready = (async () => {
    await mkdir(inbound, { recursive: true, mode: 0o700 });
    await writeFile(events, '', { flag: 'a', mode: 0o600 });
  })();
  async function record(type, detail = {}) {
    await ready;
    await appendFile(events, `${json({ sequence: ++state.sequence, type, ...detail })}\n`, { mode: 0o600 });
  }

  class FakeSocket extends EventEmitter {
    readyState = 0;
    sent = [];
    constructor(url) {
      super();
      this.url = url;
      state.socket = this;
      queueMicrotask(async () => {
        await ready;
        if (state.stopped || state.socket !== this) return;
        this.readyState = 1;
        await record('stream_connected', { url: new URL(url).origin });
        this.emit('open');
      });
    }
    send(raw) {
      const text = String(raw);
      this.sent.push(text);
      let frame;
      try { frame = JSON.parse(text); } catch { frame = { malformed: true }; }
      void record('stream_send', {
        code: frame.code,
        messageId: frame.headers?.messageId,
        topic: frame.headers?.topic,
      });
    }
    terminate() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => {
        void record('stream_closed');
        this.emit('close');
      });
    }
    callback(message) {
      if (this.readyState !== 1) throw new Error('fake stream is not open');
      const messageId = message.msgId;
      this.emit('message', Buffer.from(json({
        type: 'CALLBACK',
        headers: { messageId, topic: ROBOT_TOPIC },
        data: json(message),
      })));
    }
  }

  let polling = false;
  const poll = async () => {
    if (polling || state.stopped) return;
    polling = true;
    try {
      await ready;
      const names = (await readdir(inbound)).filter(name => name.endsWith('.json')).sort();
      for (const name of names) {
        if (state.seen.has(name)) continue;
        state.seen.add(name);
        const file = path.join(inbound, name);
        if (!state.socket || state.socket.readyState !== 1) {
          state.seen.delete(name);
          continue;
        }
        let message;
        try { message = JSON.parse(await readFile(file, 'utf8')); }
        finally { await unlink(file).catch(() => {}); }
        await record('inbound', { messageId: message.msgId });
        state.socket.callback(message);
      }
    } catch (error) {
      await record('fake_error', { message: error instanceof Error ? error.message : String(error) });
    } finally { polling = false; }
  };
  const timer = setInterval(poll, 20);
  timer.unref();

  async function request(input, init = {}) {
    await ready;
    const url = new URL(typeof input === 'string' ? input : input.url);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (url.href === 'https://api.dingtalk.com/v1.0/gateway/connections/open') {
      await record('stream_open', { clientId: body.clientId, hasSecret: typeof body.clientSecret === 'string' && body.clientSecret.length > 0 });
      return response({
        endpoint: 'wss://wss-open-connection.dingtalk.com/fake',
        ticket: 'fake-ticket-not-a-credential',
      });
    }
    if (url.href === 'https://api.dingtalk.com/v1.0/oauth2/accessToken') {
      await record('oauth', { appKey: body.appKey, hasSecret: typeof body.appSecret === 'string' && body.appSecret.length > 0 });
      return response({ accessToken: 'fake-access-token-not-a-credential', expireIn: 7200 });
    }
    if (url.href === 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend'
      || url.href === 'https://api.dingtalk.com/v1.0/robot/groupMessages/send') {
      const msgParam = typeof body.msgParam === 'string' ? JSON.parse(body.msgParam) : {};
      await record('proactive_reply', { path: url.pathname, text: msgParam.text, robotCode: body.robotCode });
      return response({ processQueryKey: `fake-${++state.sequence}` });
    }
    if ((url.hostname === 'api.dingtalk.com' || url.hostname === 'oapi.dingtalk.com')
      && url.pathname.startsWith('/fake/session-webhook')) {
      await record('webhook_reply', { text: body.markdown?.text, msgtype: body.msgtype });
      return response({ errcode: 0 });
    }
    await record('blocked_request', { origin: url.origin, path: url.pathname });
    return response({ code: 'fake_transport_blocked_request' }, 403);
  }

  return {
    request,
    record,
    socketFactory: url => new FakeSocket(url),
    async stop() {
      state.stopped = true;
      clearInterval(timer);
      state.socket?.terminate();
      await record('fake_stopped');
    },
  };
}

/** Write one complete inbound message for the next fake-stream poll. */
export async function publishFakeDingtalkMessage(controlDir, name, message) {
  const directory = path.join(controlDir, 'inbound');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(path.join(directory, `${name}.json`), `${json(message)}\n`, { mode: 0o600, flag: 'wx' });
}
