/**
 * WeCom (WeChat Work) Smart Robot WebSocket long-connection client (zero dependencies).
 *
 * The connection is established by the built-in RFC 6455 client (ws-client.js); in testing,
 * Node's bundled undici WebSocket failed the handshake with this gateway, so we do not rely
 * on the global WebSocket and only need Node >= 18.
 *
 * Protocol source: @wecom/aibot-node-sdk (the official Tencent WeCom implementation) v1.0.x
 *   - connect: wss://openws.work.weixin.qq.com
 *   - auth:    { cmd:"aibot_subscribe", headers:{req_id}, body:{ bot_id, secret } }
 *   - ping:    { cmd:"ping", headers:{req_id} }              (server replies with the same req_id)
 *   - reply:   { cmd:"aibot_respond_msg", headers:{req_id: <inbound req_id>}, body:{ msgtype:"stream", stream:{ id, finish, content } } }
 *   - send:    { cmd:"aibot_send_msg",    headers:{req_id}, body:{ chatid, msgtype:"markdown", markdown:{content} } }
 *   - inbound: { cmd:"aibot_msg_callback", headers:{req_id}, body:{ msgid, from:{userid}, chattype, text:{content}, ... } }
 *           { cmd:"aibot_event_callback", ... }
 *
 * This channel is **outbound**: the local machine connects to Tencent's gateway, so no
 * public IP, callback URL, TLS certificate, or trusted IP is required.
 */
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { WsSocket } from './ws-client.js';

export const DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com';

export const WsCmd = {
  SUBSCRIBE: 'aibot_subscribe',
  HEARTBEAT: 'ping',
  RESPONSE: 'aibot_respond_msg',
  SEND: 'aibot_send_msg',
  CALLBACK: 'aibot_msg_callback',
  EVENT_CALLBACK: 'aibot_event_callback',
};

/** req_id format matching the official SDK: `{prefix}_{timestamp}_{8-char random hex}` */
export function generateReqId(prefix) {
  return `${prefix}_${Date.now()}_${randomBytes(4).toString('hex')}`;
}

/** Normalize an inbound callback body into the shape the bridge layer expects (matching self-built app callbacks) */
export function normalizeMessage(frame) {
  const body = frame?.body ?? {};
  return {
    MsgType: body.msgtype ?? 'unknown',
    FromUserName: body.from?.userid,
    FromUserNameRaw: body.from,
    Content: body.text?.content ?? '',
    MsgId: body.msgid,
    AgentID: body.aibotid,
    chatId: body.chatid,
    chatType: body.chattype,
    reqId: frame?.headers?.req_id,
    raw: frame,
  };
}

export class AibotClient extends EventEmitter {
  constructor({
    botId,
    secret,
    wsUrl = DEFAULT_WS_URL,
    heartbeatMs = 30_000,
    maxMissedHeartbeat = 2,
    reconnectBaseMs = 1000,
    maxReconnectAttempts = 20,
    replyAckTimeoutMs = 10_000,
    socketFactory,
    log = console,
  }) {
    super();
    if (!botId || !secret) throw new Error('aibot: 需要 botId 与 secret（企业微信后台「智能机器人」里获取）');
    this.botId = botId;
    this.secret = secret;
    this.wsUrl = wsUrl;
    this.heartbeatMs = heartbeatMs;
    this.maxMissedHeartbeat = maxMissedHeartbeat;
    this.reconnectBaseMs = reconnectBaseMs;
    this.maxReconnectAttempts = maxReconnectAttempts;
    this.replyAckTimeoutMs = replyAckTimeoutMs;
    // Use the built-in RFC 6455 implementation by default; tests can inject a fake socket
    this.socketFactory = socketFactory ?? ((url) => new WsSocket(url));
    this.log = log;

    this.socket = null;
    this.authenticated = false;
    this.closedByUser = false;
    this.reconnectAttempts = 0;
    this.missedHeartbeats = 0;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.pendingAcks = new Map();
    this.queues = new Map();
  }

  get isConnected() {
    return Boolean(this.socket && this.socket.readyState === 1 && this.authenticated);
  }

  connect() {
    this.closedByUser = false;
    this.clearReconnect();
    this.teardownSocket();
    this.authenticated = false;

    let socket;
    try {
      socket = this.socketFactory(this.wsUrl);
    } catch (error) {
      this.log.error?.(`[aibot] 建立连接失败：${error.message}`);
      this.scheduleReconnect();
      return this;
    }
    this.socket = socket;

    socket.addEventListener('open', () => {
      if (this.socket !== socket) return; // Late event from an old connection
      this.log.info?.(`[aibot] 已连接 ${this.wsUrl}，发送认证帧…`);
      this.send({
        cmd: WsCmd.SUBSCRIBE,
        headers: { req_id: generateReqId(WsCmd.SUBSCRIBE) },
        body: { bot_id: this.botId, secret: this.secret },
      });
    });

    socket.addEventListener('message', (event) => {
      if (this.socket !== socket) return;
      // Accept both shapes: the built-in WsSocket passes a string, browser/ws passes { data }
      const raw = typeof event === 'string' ? event : String(event?.data ?? '');
      let frame;
      try {
        frame = JSON.parse(raw);
      } catch {
        this.log.warn?.('[aibot] 收到无法解析的帧');
        return;
      }
      this.onFrame(frame);
    });

    socket.addEventListener('close', (event) => {
      if (this.socket !== socket) return;
      this.stopHeartbeat();
      this.authenticated = false;
      this.failPending(`连接已关闭（${event?.code ?? '?'} ${event?.reason ?? ''}）`);
      this.emit('disconnected', event?.reason || `code: ${event?.code ?? '?'}`);
      if (!this.closedByUser) this.scheduleReconnect();
    });

    socket.addEventListener('error', (error) => {
      if (this.socket !== socket) return;
      const message = error?.message ?? error?.error?.message ?? String(error);
      this.log.error?.(`[aibot] 连接错误：${message}`);
      this.emit('error', error instanceof Error ? error : new Error(message));
    });

    return this;
  }

  onFrame(frame) {
    const cmd = frame.cmd ?? '';
    const reqId = frame.headers?.req_id ?? '';

    if (cmd === WsCmd.CALLBACK || cmd === WsCmd.EVENT_CALLBACK) {
      if (frame.body?.event?.eventtype === 'disconnected_event') {
        // A newer connection for the same bot supersedes this one; the server disconnects it.
        // Do not auto-reconnect, or the two connections would keep kicking each other out.
        this.log.warn?.('[aibot] 服务端提示已有新连接，本连接停止重连');
        this.closedByUser = true;
        this.emit('superseded');
      }
      this.emit('frame', frame);
      if (cmd === WsCmd.CALLBACK) this.emit('message', normalizeMessage(frame));
      else this.emit('event', frame.body?.event ?? {}, frame);
      return;
    }

    if (reqId.startsWith(WsCmd.SUBSCRIBE)) {
      if (frame.errcode !== 0) {
        this.log.error?.(`[aibot] 认证失败 errcode=${frame.errcode} errmsg=${frame.errmsg}`);
        this.emit('error', new Error(`aibot 认证失败：${frame.errmsg}（${frame.errcode}）`));
        this.closedByUser = true;
        this.teardownSocket();
        return;
      }
      this.authenticated = true;
      this.reconnectAttempts = 0;
      this.missedHeartbeats = 0;
      this.startHeartbeat();
      this.log.info?.('[aibot] 认证成功，开始接收消息');
      this.emit('authenticated');
      return;
    }

    if (reqId.startsWith(WsCmd.HEARTBEAT)) {
      if (frame.errcode === 0) this.missedHeartbeats = 0;
      return;
    }

    const pending = this.pendingAcks.get(reqId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingAcks.delete(reqId);
      if (frame.errcode !== 0) pending.reject(new Error(`aibot 回执错误 ${frame.errcode}: ${frame.errmsg}`));
      else pending.resolve(frame);
      this.drain(reqId);
      return;
    }
  }

  send(frame) {
    if (!this.socket || this.socket.readyState !== 1) throw new Error('aibot: 连接未就绪');
    this.socket.send(JSON.stringify(frame));
  }

  /** Send messages with the same req_id serially (the server acknowledges by req_id) */
  enqueue(reqId, frame) {
    return new Promise((resolve, reject) => {
      const queue = this.queues.get(reqId) ?? [];
      queue.push({ frame, resolve, reject });
      this.queues.set(reqId, queue);
      if (queue.length === 1) this.pump(reqId);
    });
  }

  pump(reqId) {
    const queue = this.queues.get(reqId);
    if (!queue?.length) {
      this.queues.delete(reqId);
      return;
    }
    const item = queue[0];
    try {
      this.send(item.frame);
    } catch (error) {
      queue.shift();
      item.reject(error);
      this.pump(reqId);
      return;
    }
    const timer = setTimeout(() => {
      this.pendingAcks.delete(reqId);
      queue.shift();
      item.reject(new Error(`aibot: ${reqId} 回执超时`));
      this.pump(reqId);
    }, this.replyAckTimeoutMs);
    timer.unref?.();
    this.pendingAcks.set(reqId, { resolve: item.resolve, reject: item.reject, timer });
  }

  drain(reqId) {
    const queue = this.queues.get(reqId);
    if (!queue?.length) {
      this.queues.delete(reqId);
      return;
    }
    queue.shift();
    this.pump(reqId);
  }

  /**
   * Streaming reply: finish=false is an intermediate state (replaced by a later frame of the same
   * message), finish=true is the final state.
   * @param {string} reqId req_id of the inbound callback frame (must be passed through verbatim)
   */
  replyStream(reqId, streamId, content, finish = false) {
    return this.enqueue(reqId, {
      cmd: WsCmd.RESPONSE,
      headers: { req_id: reqId },
      body: { msgtype: 'stream', stream: { id: streamId, finish, content } },
    });
  }

  /** Proactive push (approval prompt, timeout notice, async continuation of long text) */
  sendMarkdown(chatid, content) {
    const reqId = generateReqId(WsCmd.SEND);
    return this.enqueue(reqId, {
      cmd: WsCmd.SEND,
      headers: { req_id: reqId },
      body: { chatid, msgtype: 'markdown', markdown: { content } },
    });
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.missedHeartbeats >= this.maxMissedHeartbeat) {
        this.log.warn?.('[aibot] 连续心跳无响应，重建连接');
        this.stopHeartbeat();
        this.teardownSocket();
        this.scheduleReconnect();
        return;
      }
      this.missedHeartbeats += 1;
      try {
        this.send({ cmd: WsCmd.HEARTBEAT, headers: { req_id: generateReqId(WsCmd.HEARTBEAT) } });
      } catch {
        /* handled by the close event */
      }
    }, this.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  scheduleReconnect() {
    if (this.closedByUser) return;
    if (this.maxReconnectAttempts !== -1 && this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.log.error?.(`[aibot] 重连次数已达上限（${this.maxReconnectAttempts}）`);
      this.emit('error', new Error('aibot: 重连次数已达上限'));
      return;
    }
    this.reconnectAttempts += 1;
    const delay = Math.min(this.reconnectBaseMs * 2 ** (this.reconnectAttempts - 1), 30_000);
    this.log.warn?.(`[aibot] ${delay}ms 后第 ${this.reconnectAttempts} 次重连`);
    this.emit('reconnecting', this.reconnectAttempts);
    this.clearReconnect();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  clearReconnect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  /**
   * Settle all unfinished messages when the connection drops: reject messages already sent
   * and waiting for an ack, and reject queued messages not sent yet, so callers' promises never hang.
   */
  failPending(reason) {
    for (const [reqId, pending] of this.pendingAcks) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`${reason}（req_id ${reqId}）`));
    }
    this.pendingAcks.clear();
    for (const [reqId, queue] of this.queues) {
      for (const item of queue) item.reject(new Error(`${reason}（req_id ${reqId}）`));
    }
    this.queues.clear();
  }

  teardownSocket() {
    if (!this.socket) return;
    try {
      this.socket.close();
    } catch {
      /* ignore */
    }
    this.socket = null;
  }

  close() {
    this.closedByUser = true;
    this.clearReconnect();
    this.stopHeartbeat();
    this.failPending('客户端主动关闭');
    this.teardownSocket();
  }
}
