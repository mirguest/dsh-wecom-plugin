import assert from 'node:assert/strict';
import { AibotClient, generateReqId, normalizeMessage, WsCmd } from '../lib/aibot.js';

// req_id format: prefix_timestamp_8-char hex
assert.match(generateReqId('stream'), /^stream_\d+_[0-9a-f]{8}$/);

// Inbound callback normalization
const msg = normalizeMessage({
  headers: { req_id: 'req-1' },
  body: { msgtype: 'text', from: { userid: 'zhangsan' }, text: { content: 'hi' }, msgid: 'm1', chatid: 'c1' },
});
assert.equal(msg.FromUserName, 'zhangsan');
assert.equal(msg.Content, 'hi');
assert.equal(msg.reqId, 'req-1');
assert.equal(msg.chatId, 'c1');

// Serial send for the same req_id + settlement on disconnect (queued messages must reject too, never hang)
{
  const frames = [];
  const client = new AibotClient({ botId: 'b', secret: 's', socketFactory: () => ({ readyState: 1, addEventListener() {}, send: (d) => frames.push(d) }) });
  client.socket = { readyState: 1, send: (d) => frames.push(d) };

  const p1 = client.enqueue('r1', { cmd: 'x' });
  const p2 = client.enqueue('r1', { cmd: 'y' });
  assert.equal(frames.length, 1, '队头先发，后面的排队');
  client.failPending('测试断连');
  await assert.rejects(p1, /测试断连/);
  await assert.rejects(p2, /测试断连/);
}

// Ack-driven pump: the next frame is sent only after an ack
{
  const frames = [];
  const client = new AibotClient({ botId: 'b', secret: 's' });
  client.socket = { readyState: 1, send: (d) => frames.push(d) };
  const p1 = client.replyStream('r2', 's1', 'one');
  const p2 = client.replyStream('r2', 's1', 'two');
  assert.equal(frames.length, 1);
  client.onFrame({ headers: { req_id: 'r2' }, errcode: 0 });
  await p1;
  assert.equal(frames.length, 2, 'ack 后才发下一条');
  client.onFrame({ headers: { req_id: 'r2' }, errcode: 0 });
  await p2;
}

// Ack error -> reject
{
  const client = new AibotClient({ botId: 'b', secret: 's' });
  client.socket = { readyState: 1, send: () => {} };
  const p = client.sendMarkdown('c', 'hi');
  client.onFrame({ headers: { req_id: client.pendingAcks.keys().next().value }, errcode: 1, errmsg: 'bad' });
  await assert.rejects(p, /bad/);
}

// Events from a stale connection must not affect a new one (socket identity guard)
{
  const registry = new Map();
  const oldSock = { readyState: 1, addEventListener: (type, fn) => registry.set(type, fn), send: () => {} };
  const client = new AibotClient({ botId: 'b', secret: 's', socketFactory: () => oldSock });
  client.connect(); // attach event listeners to oldSock
  let disconnected = 0;
  client.on('disconnected', () => { disconnected += 1; });
  client.socket = null; // simulate connect() having switched to a new connection
  registry.get('close')?.({ code: 1000, reason: 'stale' }); // late close event from the old connection
  assert.equal(disconnected, 0, '旧连接的迟到 close 不应触发 disconnected');
  client.close();
  assert.equal(WsCmd.CALLBACK, 'aibot_msg_callback');
}
