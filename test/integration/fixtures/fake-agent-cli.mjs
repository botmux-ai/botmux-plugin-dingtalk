#!/usr/bin/env node

import { appendFileSync, writeFileSync } from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('codex-cli 0.0.0-integration-fixture\n');
  process.exit(0);
}
if (args[0] !== 'app-server') {
  process.stderr.write('The integration fake accepts only app-server or --version.\n');
  process.exit(2);
}

const logPath = process.env.FAKE_AGENT_LOG;
const finalText = process.env.FAKE_AGENT_REPLY ?? 'fake-agent-answer';
let turnSequence = 0;
let threadSequence = 0;
const active = new Map();

function write(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}
function log(message) {
  if (!logPath) return;
  appendFileSync(logPath, `${JSON.stringify({ ...message, fakeAgentPid: process.pid })}\n`, { mode: 0o600 });
}
function respond(id, result = {}) {
  write({ id, result });
}
function notify(method, params) {
  write({ method, params });
}
function inputText(input) {
  const full = typeof input === 'string' ? input : !Array.isArray(input) ? ''
    : input.map(item => typeof item === 'string' ? item : item?.text ?? item?.content ?? '').join('\n');
  // Core wraps rawText in a structured external-event envelope. Echo only the
  // exact user text, not routing instructions or terminal metadata.
  const match = /"rawText"\s*:\s*("(?:\\.|[^"\\])*")/.exec(full);
  if (match) {
    try { return JSON.parse(match[1]); } catch { /* fall through to full input */ }
  }
  return full;
}

function handle(request) {
  log(request);
  if (request.id === undefined || request.method === undefined) return;
  const { id, method, params = {} } = request;
  if (method === 'initialize') {
    respond(id, { userAgent: 'botmux-dingtalk-integration-fake' });
    return;
  }
  if (method === 'thread/start') {
    const threadId = `fake-thread-${++threadSequence}`;
    respond(id, { thread: { id: threadId }, model: 'fake-model' });
    return;
  }
  if (method === 'thread/resume') {
    respond(id, { thread: { id: params.threadId }, model: 'fake-model' });
    return;
  }
  if (method === 'thread/read') {
    respond(id, { thread: { id: params.threadId, name: null, preview: '<botmux_routing> integration preview', updatedAt: 100 } });
    return;
  }
  if (method === 'model/list') {
    respond(id, { data: [{ model: 'fake-model', supportedReasoningEfforts: [] }], nextCursor: null });
    return;
  }
  if (method === 'turn/start') {
    const threadId = params.threadId;
    const turnId = `fake-turn-${++turnSequence}`;
    const text = `${finalText} ${inputText(params.input)}`.trim();
    active.set(turnId, threadId);
    respond(id, { turn: { id: turnId } });
    notify('turn/started', { threadId, turn: { id: turnId } });
    notify('item/started', {
      threadId,
      turnId,
      item: { id: `fake-message-${turnSequence}`, type: 'agentMessage', phase: 'final_answer', delivery: null },
    });
    notify('item/completed', {
      threadId,
      turnId,
      item: {
        id: `fake-message-${turnSequence}`,
        type: 'agentMessage',
        phase: 'final_answer',
        delivery: null,
        text,
      },
    });
    notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
    active.delete(turnId);
    log({ method: 'fake/turn-settled', threadId, turnId, text });
    return;
  }
  if (method === 'turn/interrupt') {
    const turnId = params.turnId;
    const threadId = params.threadId ?? active.get(turnId);
    active.delete(turnId);
    respond(id);
    if (threadId) notify('turn/completed', { threadId, turn: { id: turnId, status: 'interrupted' } });
    return;
  }
  if (method === 'thread/turns/list') {
    respond(id, { data: [], nextCursor: null, backwardsCursor: null });
    return;
  }
  if (method === 'thread/archive') {
    respond(id);
    return;
  }
  if (method === 'thread/unarchive') {
    respond(id, { thread: { id: params.threadId } });
    return;
  }
  // Lifecycle/settings calls used during clean startup and shutdown have no
  // fixture-specific side effects. Unknown methods still receive valid JSON-RPC.
  respond(id);
}

if (logPath) writeFileSync(logPath, '', { flag: 'a', mode: 0o600 });
const reader = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
reader.on('line', line => {
  if (!line.trim()) return;
  try { handle(JSON.parse(line)); }
  catch (error) {
    log({ method: 'fake/error', message: error instanceof Error ? error.message : String(error) });
  }
});
