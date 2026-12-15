/**
 * Offline end-to-end test: use a fake socket to walk the whole "auth -> inbound message ->
 * command routing -> outbound reply" path without touching the network or the user's logs.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as plugin from '../lib/index.js';

const workDir = mkdtempSync(join(tmpdir(), 'wecom-cmd-'));

/** Minimal fake socket: records outbound frames; tests trigger events manually */
class FakeSocket {
  constructor() {
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener() {}
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
}

const SESSION_ID = 'session-12345678-1234-1234-1234-123456789abc';
const fake = new FakeSocket();
const handlers = {};
const ctx = {
  get: () => undefined, // no agents service -> resume chat will fail (the test asserts this error text)
  on: (name, fn) => { handlers[name] = fn; },
  effect: () => {},
  sessionQuery: {
    listSessions: async () => [{ header: { id: SESSION_ID, cwd: 'C:\\work', createdAt: 1794541437043 }, live: true, persisted: true }],
    readTitleSnapshots: async (ids) => ids.map(() => ({ title: '测试会话' })),
    readSession: async () => ({ events: [
      { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'ok' }] } } },
    ] }),
    listEvents: async () => [],
  },
};

plugin.apply(ctx, {
  botId: 'fake-bot',
  secret: 'fake-secret',
  allowUsers: ['u1'],
  socketFactory: () => fake,
  logPath: join(workDir, 'plugin.log'),
  bindingsPath: join(workDir, 'bindings.json'),
});

const emit = (type, payload) => fake.listeners.get(type)?.forEach((fn) => fn(payload));
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const framesFor = (reqId) => fake.sent.filter((f) => f.headers?.req_id === reqId);
const lastContentFor = (reqId) => {
  const frames = framesFor(reqId);
  return frames[frames.length - 1]?.body?.stream?.content ?? '';
};

async function sendMessage(userId, content, reqId) {
  emit('message', JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: reqId },
    body: { msgid: `m-${reqId}`, from: { userid: userId }, chattype: 'single', text: { content } },
  }));
  await tick();
}

/** /use and /unuse now wait for a real disk write, so the reply frame may arrive a few event-loop turns later */
async function waitReply(reqId, regex, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (regex.test(lastContentFor(reqId))) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

try {
  // 1) Auth handshake (a real WsSocket emits open only after the upgrade completes and readyState=1)
  fake.readyState = 1;
  emit('open');
  assert.equal(fake.sent[0]?.cmd, 'aibot_subscribe', 'open 后应发认证帧');
  emit('message', JSON.stringify({ cmd: 'aibot_subscribe', headers: { req_id: 'aibot_subscribe_1' }, errcode: 0 }));
  await tick();

  // 2) /ping and /help
  await sendMessage('u1', '/ping', 'msg-1');
  assert.match(lastContentFor('msg-1'), /pong/, '/ping 应回 pong');
  await sendMessage('u1', '/help', 'msg-2');
  assert.match(lastContentFor('msg-2'), /\/sessions/, '/help 应列出命令');

  // 3) /sessions list (with titles)
  await sendMessage('u1', '/sessions', 'msg-3');
  assert.match(lastContentFor('msg-3'), /1\. 测试会话 — session-12345678…/, '/sessions 应带标题与短 id');

  // 4) /read: replies "reading" first, then sends the second frame after the ack
  await sendMessage('u1', '/read 1', 'msg-4');
  assert.match(lastContentFor('msg-4'), /读取 session-/, '/read 先回读取中');
  emit('message', JSON.stringify({ headers: { req_id: 'msg-4' }, errcode: 0 }));
  await tick();
  assert.match(lastContentFor('msg-4'), /【你】hi/, 'ack 后应出历史正文');
  assert.match(lastContentFor('msg-4'), /【DSH】ok/);

  // 5) /use binding and /status
  await sendMessage('u1', '/use 1', 'msg-5');
  assert.ok(await waitReply('msg-5', new RegExp(`已绑定：${SESSION_ID}`)), '/use 应绑定会话');
  await sendMessage('u1', '/status', 'msg-6');
  assert.match(lastContentFor('msg-6'), /运行中/, '/status 应显示运行中');

  // 5.5) /use binding should be persisted synchronously (reconnect after a desktop restart)
  const persisted = JSON.parse(readFileSync(join(workDir, 'bindings.json'), 'utf8'));
  assert.equal(persisted.users.u1.sessionId, SESSION_ID, '/use 应持久化绑定');

  // 6) Send plain text after binding -> no agents service, so expect a clear error, not silence
  await sendMessage('u1', '继续干活', 'msg-7');
  assert.match(lastContentFor('msg-7'), /agents 服务/, '无 agents 时应回错误文案');

  // 7) Approval: bound user receives the notice, replies 1 to allow once
  const approvalPromise = handlers['approval/request'](
    { agent: { session: { id: SESSION_ID } }, tool: { name: 'pwsh' } },
    async () => 'from-desktop',
  );
  await tick();
  const push = fake.sent.find((f) => f.cmd === 'aibot_send_msg');
  assert.match(push?.body?.markdown?.content ?? '', /需要你审批/, '审批提示应推送到企业微信');
  await sendMessage('u1', '1', 'msg-8');
  assert.equal(await approvalPromise, 'allowed-once', '回 1 应返回 allowed-once');
  assert.match(lastContentFor('msg-8'), /已允许/, '投票后应确认');

  // 8) Allowlist: a user not on the list is rejected
  await sendMessage('u2', '/ping', 'msg-9');
  assert.match(lastContentFor('msg-9'), /没有权限/, '非白名单用户应被拒绝');

  // 9) /unuse unbinds (and clears the persisted binding)
  await sendMessage('u1', '/unuse', 'msg-10');
  assert.ok(await waitReply('msg-10', /已解除绑定/), '/unuse 应回解除确认');
  const afterUnuse = JSON.parse(readFileSync(join(workDir, 'bindings.json'), 'utf8'));
  assert.equal(afterUnuse.users.u1, undefined, '/unuse 应清除持久化绑定');
} finally {
  // On Windows a freshly written file may still be held by antivirus/indexers, so rmSync needs retries
  rmSync(workDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
}
