/**
 * Offline end-to-end test for question forwarding (user-questions/request):
 * questions for a bound session are pushed to WeCom (prepend gets ahead of the Web UI bridge);
 * index replies / custom text / multi-select / multi-question batches / timeout fallback / unbound fallback.
 * The fake socket auto-acks; no network and no real ~/.dsh.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as plugin from '../lib/index.js';

const workDir = mkdtempSync(join(tmpdir(), 'wecom-questions-'));

/** Fake socket: every sent frame is immediately acked by the server, so promises settle quickly */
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
    const frame = JSON.parse(data);
    this.sent.push(frame);
    setTimeout(() => {
      this.listeners
        .get('message')
        ?.forEach((fn) => fn(JSON.stringify({ headers: { req_id: frame.headers?.req_id }, errcode: 0 })));
    }, 0);
  }
  close() {
    this.readyState = 3;
  }
}

const SESSION_ID = 'session-12345678-1234-1234-1234-123456789abc';

async function boot({ questionTimeoutMs = 180_000 } = {}) {
  const fake = new FakeSocket();
  const handlers = {};
  const handlerOptions = {};
  const ctx = {
    get: () => undefined,
    on: (name, fn, options) => {
      handlers[name] = fn;
      handlerOptions[name] = options;
    },
    effect: () => {},
    sessionQuery: {
      listSessions: async () => [{ header: { id: SESSION_ID, cwd: 'C:\\work', createdAt: 1794541437043 }, live: false, persisted: true }],
      readTitleSnapshots: async () => [],
      readSession: async () => ({ events: [] }),
      listEvents: async () => [],
    },
  };
  plugin.apply(ctx, {
    botId: 'fake-bot',
    secret: 'fake-secret',
    allowUsers: ['u1'],
    socketFactory: () => fake,
    logPath: join(workDir, 'plugin.log'),
    bindingsPath: join(workDir, `bindings-${Math.random().toString(36).slice(2)}.json`),
    questionTimeoutMs,
  });

  fake.readyState = 1;
  fake.listeners.get('open')?.forEach((fn) => fn({}));
  await new Promise((resolve) => setTimeout(resolve, 10));

  const send = (content, reqId) => {
    fake.listeners.get('message')?.forEach((fn) =>
      fn(
        JSON.stringify({
          cmd: 'aibot_msg_callback',
          headers: { req_id: reqId },
          body: { msgid: `m-${reqId}`, from: { userid: 'u1' }, chattype: 'single', text: { content } },
        }),
      ),
    );
  };
  const lastStream = (reqId) => {
    const frames = fake.sent.filter((f) => f.headers?.req_id === reqId && f.body?.msgtype === 'stream');
    return frames[frames.length - 1]?.body?.stream?.content ?? '';
  };
  const lastNotify = () => {
    const frames = fake.sent.filter((f) => f.cmd === 'aibot_send_msg');
    return frames[frames.length - 1]?.body?.markdown?.content ?? '';
  };
  const waitFor = async (predicate, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  };

  return { fake, handlers, handlerOptions, send, lastStream, lastNotify, waitFor };
}

const question = (overrides = {}) => ({
  id: 'q1',
  question: '用哪个分支？',
  options: [{ label: 'main' }, { label: 'dev' }],
  ...overrides,
});

const nextOf = () => {
  const spy = { called: false };
  const fn = async () => {
    spy.called = true;
    return { answers: [] };
  };
  return { spy, fn };
};

try {
  // 1) A question for a bound session is pushed to WeCom, answered by index; the desktop bridge is not triggered
  {
    const t = await boot();
    assert.ok(t.handlerOptions['user-questions/request']?.prepend, '追问监听必须 prepend');
    await t.send('/use 1', 'use-1');
    assert.ok(await t.waitFor(() => t.lastStream('use-1').includes('已绑定')), '/use 应完成绑定');

    const { spy, fn } = nextOf();
    const pending = t.handlers['user-questions/request'](
      { agent: { session: { id: SESSION_ID } }, questions: [question()] },
      fn,
    );
    assert.ok(await t.waitFor(() => /用哪个分支/.test(t.lastNotify())), '追问应推送到企业微信');
    assert.match(t.lastNotify(), /1\. main/);
    assert.match(t.lastNotify(), /2\. dev/);
    assert.match(t.lastNotify(), /回序号/);

    t.send('2', 'ans-1');
    const result = await pending;
    assert.deepEqual(result, { answers: [{ id: 'q1', selected: ['dev'] }] });
    assert.equal(spy.called, false, '已由微信作答，不该再交回桌面端');
    assert.ok(await t.waitFor(() => /已提交回答/.test(t.lastNotify())), '应确认提交');
  }

  // 2) Multi-question batch: pushed one at a time; index + custom text
  {
    const t = await boot();
    await t.send('/use 1', 'use-2');
    await t.waitFor(() => t.lastStream('use-2').includes('已绑定'));

    const { spy, fn } = nextOf();
    const pending = t.handlers['user-questions/request'](
      {
        agent: { session: { id: SESSION_ID } },
        questions: [question(), { id: 'q2', question: '备注写什么？' }],
      },
      fn,
    );
    assert.ok(await t.waitFor(() => /问题 1\/2/.test(t.lastNotify())), '第一题应带批次序号');
    t.send('1', 'ans-2a');
    assert.ok(await t.waitFor(() => /问题 2\/2/.test(t.lastNotify())), '第二题应继续推送');
    assert.match(t.lastNotify(), /直接回复内容/);
    t.send('就按这个来', 'ans-2b');
    const result = await pending;
    assert.deepEqual(result, {
      answers: [
        { id: 'q1', selected: ['main'] },
        { id: 'q2', selected: ['就按这个来'] },
      ],
    });
    assert.equal(spy.called, false);
  }

  // 3) Multi-select: comma-separated indices expand to multiple options
  {
    const t = await boot();
    await t.send('/use 1', 'use-3');
    await t.waitFor(() => t.lastStream('use-3').includes('已绑定'));

    const pending = t.handlers['user-questions/request'](
      {
        agent: { session: { id: SESSION_ID } },
        questions: [question({ multiSelect: true, options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }] })],
      },
      nextOf().fn,
    );
    await t.waitFor(() => /可多选/.test(t.lastNotify()));
    t.send('1, 3', 'ans-3');
    const result = await pending;
    assert.deepEqual(result, { answers: [{ id: 'q1', selected: ['a', 'c'] }] });
  }

  // 4) Unbound session: immediately next() back to the desktop
  {
    const t = await boot();
    const { spy, fn } = nextOf();
    const result = await t.handlers['user-questions/request'](
      { agent: { session: { id: 'session-unbound' } }, questions: [question()] },
      fn,
    );
    assert.equal(spy.called, true, '未绑定会话应交回桌面端');
    assert.deepEqual(result, { answers: [] });
  }

  // 5) Never answered in WeCom: after the timeout next() returns it to the desktop
  {
    const t = await boot({ questionTimeoutMs: 80 });
    await t.send('/use 1', 'use-5');
    await t.waitFor(() => t.lastStream('use-5').includes('已绑定'));

    const { spy, fn } = nextOf();
    const pending = t.handlers['user-questions/request'](
      { agent: { session: { id: SESSION_ID } }, questions: [question()] },
      fn,
    );
    await t.waitFor(() => /用哪个分支/.test(t.lastNotify()));
    // The question timeout timer is unref'd; without a regular timer the event loop would drain early and the test would be silently interrupted
    const keepAlive = setInterval(() => {}, 20);
    const result = await pending;
    clearInterval(keepAlive);
    assert.equal(spy.called, true, '超时应交回桌面端');
    assert.deepEqual(result, { answers: [] });
  }
} finally {
  rmSync(workDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
}
