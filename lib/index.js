/**
 * dsh-wecom-plugin — exposes a WeCom (WeChat Work) channel inside the DSH Desktop Host process.
 *
 * Why it must be an in-process plugin: Desktop sessions are held by this process's Agent with
 * the write handle; another process resuming the same session is refused ("already owned by an
 * active write handle"). The plugin shares the desktop UI's Cordis container and Agent Runtime,
 * so it naturally sees the same sessions and message streams and creates no cross-process writes.
 *
 * Capabilities:
 *   - /sessions /read   read-only browsing of sessions in the Host (ctx.sessionQuery)
 *   - /use + plain text bind a session and continue chatting (ctx.agents.resume + agent.followup)
 *   - approval/request  waterfall responder: forwards "allow or not" to a WeCom vote
 */
import { AibotClient, generateReqId } from './aibot.js';
import { BindingsStore, defaultBindingsPath } from './bindings.js';
import { approvalReason, titlesFromSnapshots } from './compat.js';
import { createLogger } from './log.js';
import {
  eventsOf,
  extractAssistant,
  formatSessionList,
  formatTranscript,
  maxSeq,
  rowCwd,
  rowId,
  rowLive,
} from './session-format.js';
import { randomUUID } from 'node:crypto';

export const name = 'wecom-bridge';
/** Only depends on the session query service; agents / approval are probed on demand and fall back to read-only when absent */
export const inject = ['sessionQuery'];

/* ---------------- Configuration ---------------- */

/** config.allowUsers accepts a YAML array or a comma-separated string; empty = no allowlist (everyone allowed) */
const toUserList = (value) => {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(',').map((item) => item.trim()).filter(Boolean);
  return [];
};

export function resolveConfig(config = {}) {
  const env = process.env;
  return {
    botId: config.botId || env.DSH_WECOM_BOT_ID || '',
    secret: config.secret || env.DSH_WECOM_SECRET || '',
    wsUrl: config.wsUrl || env.DSH_WECOM_WS_URL || '',
    allowUsers: toUserList(config.allowUsers?.length != null ? config.allowUsers : env.DSH_WECOM_ALLOW_USERS),
    provider: config.provider || env.DSH_WECOM_PROVIDER || 'deepseek-official',
    model: config.model || env.DSH_WECOM_MODEL || 'deepseek-flash',
    logPath: config.logPath || env.DSH_WECOM_LOG_PATH || undefined,
    questionTimeoutMs: Number(config.questionTimeoutMs || env.DSH_WECOM_QUESTION_TIMEOUT_MS || 180_000),
    newSessionCwd: config.newSessionCwd || env.DSH_WECOM_NEW_SESSION_CWD || '',
    bindingsPath: config.bindingsPath || env.DSH_WECOM_BINDINGS_PATH || undefined,
    socketFactory: config.socketFactory,
  };
}

/* ---------------- Approval vocabulary ---------------- */

const APPROVE = new Set(['1', 'y', 'yes', '允许', '同意', '批准', 'allow']);
const DENY = new Set(['2', 'n', 'no', '拒绝', 'deny', 'reject']);

const HELP = [
  'DSH Desktop 企业微信通道',
  '',
  '/sessions   列出 Desktop 里的会话',
  '/read <序号> 看某条会话的历史（只读）',
  '/use <序号> 绑定/切换会话（可省略）',
  '/status     查看当前绑定',
  '/unuse      解除绑定',
  '/debug      会话行字段结构',
  '/ping       连通性',
  '/id         你的 UserID',
  '',
  '直接发消息 = 投进当前会话；没绑定时自动开一条新会话，绑定跨重启保留。',
  '需要审批时这里会收到提示：回 1 允许一次，回 2 拒绝（3 分钟不回复按取消）。',
  '需要回答问题时同样推到这里：回序号（可多选逗号分隔），或直接回复内容。',
].join('\n');

/* ---------------- Plugin body ---------------- */

export function apply(ctx, config = {}) {
  const options = resolveConfig(config);
  const bootLog = createLogger(options.logPath);
  const { botId, secret, wsUrl, allowUsers, provider, model } = options;

  bootLog(`apply() called; botId=${botId ? 'set' : 'MISSING'} secret=${secret ? 'set' : 'MISSING'} allowUsers=${allowUsers.join('|') || '(无白名单=放行所有人)'}`);
  if (!botId || !secret) {
    bootLog('缺少 botId / secret，插件不启动。请配置 cordis.patch.yml 或环境变量 DSH_WECOM_BOT_ID / DSH_WECOM_SECRET');
    return;
  }

  const client = new AibotClient({
    botId,
    secret,
    wsUrl: wsUrl || undefined,
    socketFactory: options.socketFactory,
    log: { info: bootLog, warn: bootLog, error: bootLog, debug: () => {} },
  });

  /** WeCom user -> reply context of their latest inbound message (used for proactive pushes such as approval prompts) */
  const lastCtx = new Map();
  /** WeCom user -> bound DSH session */
  const bound = new Map();
  /** Persisted binding store: reconnects automatically after a restart without another /use */
  const bindings = new BindingsStore(options.bindingsPath ?? defaultBindingsPath());
  const bindingsReady = bindings.load().then(() => {
    if (bindings.loadError) bootLog(`绑定文件损坏，将忽略并重建：${bindings.loadError.message}`);
    return bindings;
  });
  /** Automatic bindings triggered concurrently by the same user run only once */
  const bindingInFlight = new Map();
  /** WeCom user -> last /sessions result */
  const listed = new Map();
  /** agents service (the Host's Agent registry); falls back to read-only when unavailable */
  const agents = ctx.get?.('agents');
  /** Session controller: the same path as Desktop's "New session / reconnect session" (preset composition, default model, full tool set) */
  const sessionController = ctx.get?.('sessionController');

  /** Reply in the inbound message's streaming bubble (reqId is per message so streams never cross) */
  const reply = async (ctxInfo, text, final = true) => {
    if (!ctxInfo?.reqId) return;
    await client.replyStream(ctxInfo.reqId, ctxInfo.streamId, text, final);
  };

  /** Proactive message: approval prompts cannot reuse an inbound message's streaming bubble. Fire-and-forget; only log failures */
  const notify = (userId, text) => {
    const c = lastCtx.get(userId);
    client.sendMarkdown(c?.chatid ?? userId, text).catch((error) => bootLog(`主动推送失败：${error?.message ?? error}`));
  };

  client.on('message', (message) => {
    const ctxInfo = {
      reqId: message.reqId,
      streamId: generateReqId('stream'),
      chatid: message.chatId || message.FromUserName,
    };
    lastCtx.set(message.FromUserName, ctxInfo);
    void handle(message, ctxInfo).catch((error) => {
      bootLog(`处理失败：${error?.message ?? error}`);
      reply(ctxInfo, `处理失败：${error?.message ?? error}`).catch(() => {});
    });
  });

  /* ---------------- Approval forwarding ---------------- */

  const approvals = new Map(); // userId -> { resolve }
  /**
   * The responder is a listener on the approval/request waterfall: returning a value answers
   * the request, otherwise next() returns it to the desktop's existing answer chain.
   * It only claims requests for the user bound to that session; everything else goes to the
   * desktop UI.
   *
   * It must be prepended: dsh-api-remotes bridges approval/request into a remote waterfall
   * event, and the Web UI registers first and holds the waterfall while its dialog is open;
   * without prepend the plugin would always be queued behind it and approvals for bound
   * sessions would never reach WeCom.
   */
  ctx.on('approval/request', async (req, next) => {
    const sessionId = req?.agent?.session?.id ?? req?.agent?.id ?? req?.sessionId;
    const userId = [...bound.entries()].find(([, id]) => id === sessionId)?.[0];
    if (!userId) return next();
    if (approvals.has(userId)) {
      bootLog(`审批请求 session=${sessionId}：该用户已有待决审批，转交桌面端`);
      return next();
    }

    const tool = req?.toolName ?? req?.tool?.name ?? req?.tool ?? '敏感操作';
    const reason = approvalReason(req);
    bootLog(`审批请求 session=${sessionId} tool=${tool}`);

    // If no connection is established, the notice cannot be sent; delegate to the desktop so the approval does not hang
    if (!client.isConnected) {
      bootLog('企业微信连接未就绪，审批转交桌面端');
      return next();
    }
    notify(userId, `⚠️ 需要你审批\n工具：${tool}${reason ? `\n原因：${reason}` : ''}\n\n回复 1 = 允许一次\n回复 2 = 拒绝（3 分钟不回复按取消）`);

    const outcome = await new Promise((resolve) => {
      const finish = (value) => {
        approvals.delete(userId);
        resolve(value);
      };
      const timer = setTimeout(() => finish('cancelled'), 180_000);
      approvals.set(userId, {
        resolve: (value) => {
          clearTimeout(timer);
          finish(value);
        },
      });
      req?.signal?.addEventListener?.(
        'abort',
        () => {
          clearTimeout(timer);
          finish('cancelled');
        },
        { once: true },
      );
    });

    bootLog(`审批结果 ${tool} -> ${outcome}`);
    return outcome;
  }, { prepend: true });

  /* ---------------- Question forwarding ---------------- */

  /** WeCom user -> pending question batch (questions / index / answers / settle) */
  const questionPending = new Map();

  /** Render the current question as a few lines easy to read in WeCom */
  async function askQuestion(userId) {
    const pending = questionPending.get(userId);
    if (!pending) return;
    const question = pending.questions[pending.index];
    const options = Array.isArray(question?.options) ? question.options : [];
    const lines = [
      pending.questions.length > 1 ? `❓ 问题 ${pending.index + 1}/${pending.questions.length}` : '❓ 需要你回答',
      question?.header ? `【${question.header}】` : '',
      question?.question ?? '',
      question?.detail ? `说明：${question.detail}` : '',
    ].filter(Boolean);
    options.forEach((option, i) => {
      const label = typeof option === 'string' ? option : option.label;
      const desc = typeof option === 'string' ? '' : option.description;
      lines.push(`${i + 1}. ${label}${desc ? ` —— ${desc}` : ''}`);
    });
    lines.push(
      '',
      options.length
        ? question?.multiSelect
          ? '可多选：回序号（逗号分隔）；也可以直接回复自定义内容。'
          : '回序号；也可以直接回复自定义内容。'
        : '直接回复内容。',
    );
    await notify(userId, lines.join('\n'));
  }

  /** Treat an inbound message as the answer to the current question; settle the whole waterfall once the batch is done */
  function answerQuestion(userId, text) {
    const pending = questionPending.get(userId);
    if (!pending) return false;
    const question = pending.questions[pending.index];
    const options = Array.isArray(question?.options) ? question.options : [];
    const tokens = String(text).split(/[,，、\s]+/).map((item) => item.trim()).filter(Boolean);
    const valid = tokens
      .map((item) => (/^\d+$/.test(item) ? Number(item) : NaN))
      .filter((n) => !Number.isNaN(n) && n >= 1 && n <= options.length);
    let answer;
    if (valid.length && options.length && (question.multiSelect || tokens.length === 1)) {
      answer = {
        id: question.id,
        selected: valid.map((n) => (typeof options[n - 1] === 'string' ? options[n - 1] : options[n - 1].label)),
      };
    } else if (options.length) {
      answer = { id: question.id, selected: [], custom: text };
    } else {
      answer = { id: question.id, selected: [text] };
    }
    pending.answers.push(answer);
    pending.index += 1;
    if (pending.index < pending.questions.length) {
      void askQuestion(userId);
      return true;
    }
    pending.settle(pending.answers);
    return true;
  }

  /**
   * Responder for user-questions/request: same "only claim bound sessions" rule as approvals,
   * and it must also be prepended — the Web UI's remote waterfall bridge holds the question
   * first, so without prepend WeCom would never get a turn. On timeout or request cancellation
   * it gives no answer and next() returns it to the desktop.
   */
  async function onQuestion(req, next) {
    const sessionId = req?.agent?.session?.id ?? req?.agent?.id ?? req?.sessionId;
    const userId = [...bound.entries()].find(([, id]) => id === sessionId)?.[0];
    if (!userId) return next();
    const list = Array.isArray(req?.questions) ? req.questions : [];
    if (!list.length) return next();
    if (questionPending.has(userId)) {
      bootLog(`追问 session=${sessionId}：该用户已有待答追问，转交桌面端`);
      return next();
    }
    if (!client.isConnected) {
      bootLog('企业微信连接未就绪，追问转交桌面端');
      return next();
    }

    bootLog(`追问 session=${sessionId}（${list.length} 题）`);
    const answers = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        questionPending.delete(userId);
        resolve(null); // Timeout: treat as "unanswered"
      }, options.questionTimeoutMs);
      timer.unref?.();
      req?.signal?.addEventListener?.(
        'abort',
        () => {
          clearTimeout(timer);
          questionPending.delete(userId);
          resolve(null);
        },
        { once: true },
      );
      questionPending.set(userId, {
        questions: list,
        answers: [],
        index: 0,
        settle: (value) => {
          clearTimeout(timer);
          questionPending.delete(userId);
          resolve(value);
        },
      });
      void askQuestion(userId); // Push the first question immediately instead of waiting for an answer
    });

    if (answers === null) {
      bootLog(`追问未在微信端作答 session=${sessionId}，交回桌面端`);
      return next();
    }
    await notify(userId, '✅ 已提交回答。');
    return { answers };
  }

  ctx.on('user-questions/request', (req, next) => onQuestion(req, next), { prepend: true });

  /* ---------------- Session reads and writes ---------------- */

  /**
   * Manually compose the default preset through agentPresets (a fallback path for Hosts without
   * sessionController). Desktop never takes this path: sessionController already does the same.
   */
  async function composedPreset() {
    const presets = ctx.get?.('agentPresets');
    if (!presets) return null;
    try {
      const resolvedId = (await presets.resolve(undefined)).id;
      return {
        agentPreset: resolvedId,
        setup: async (agentCtx) => {
          try {
            const { installModelSelection } = await import('@deepseek-ai/dsh-agent');
            installModelSelection?.(agentCtx);
          } catch {
            /* Skip model-selection installation when dsh-agent is missing */
          }
          await presets.mount(agentCtx, resolvedId);
        },
      };
    } catch (error) {
      bootLog(`解析默认预设失败，退化为无预设创建：${error.message}`);
      return null;
    }
  }

  /** Get the Host's Agent: prefer sessionController (with preset composition), otherwise look up live / resume manually */
  async function getAgent(sessionId) {
    if (sessionController?.resolveAgent) {
      const result = await sessionController.resolveAgent(sessionId);
      if ('error' in result) throw new Error(result.error?.message ?? '会话不可用');
      return result.agent;
    }
    if (!agents) throw new Error('Host 内没有 agents 服务，无法续聊');
    const existing = agents.get?.(sessionId);
    if (existing) return existing;
    bootLog(`resume 会话 ${sessionId}（provider=${provider} model=${model}）`);
    const composed = await composedPreset();
    const { handle } = await agents.resume({
      resumeSessionId: sessionId,
      agentOptions: { provider, model },
      ...(composed ? { setup: composed.setup } : {}),
    });
    return handle.agent;
  }

  /** Session title (the latest title folded by the Host); return an empty string when unavailable, without failing the list */
  async function titlesFor(rows) {
    const ids = rows.map((row) => rowId(row));
    try {
      const snaps = await ctx.sessionQuery.readTitleSnapshots(ids);
      return titlesFromSnapshots(snaps, ids);
    } catch (error) {
      bootLog(`readTitleSnapshots 失败：${error.message}`);
    }
    return ids.map(() => '');
  }

  async function sessionListText() {
    const rows = (await ctx.sessionQuery.listSessions()) ?? [];
    const titles = await titlesFor(rows);
    return { rows, text: formatSessionList(rows, titles) };
  }

  /** Deliver one message into a session, wait for the turn to end, and return the assistant text */
  async function promptSession(ctxInfo, sessionId, text) {
    const before = await ctx.sessionQuery.readSession(sessionId).catch(() => null);
    const baseline = maxSeq(before);
    const baseCount = eventsOf(before).length;
    const agent = await getAgent(sessionId);

    agent.followup({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    });
    bootLog(`已投递到 ${sessionId}（baseline=${baseline} count=${baseCount}）`);
    await reply(ctxInfo, '已投递到该会话，等待这一轮结束…', false);

    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      let changed = false;
      try {
        const light = await ctx.sessionQuery.listEvents(sessionId);
        // listEvents returns lightweight records: use seq when present, otherwise fall back to comparing counts
        changed = maxSeq(light) > baseline || eventsOf(light).length > baseCount;
      } catch (error) {
        bootLog(`listEvents 失败：${error.message}`);
      }
      if (!changed) continue;
      const full = await ctx.sessionQuery.readSession(sessionId).catch(() => null);
      const ended = eventsOf(full).some(
        (event) => (event?.type ?? event?.event?.type) === 'turn/end' && Number(event?.seq ?? event?.event?.seq) > baseline,
      );
      if (!ended) continue;
      const answer = extractAssistant(full, baseline);
      await reply(ctxInfo, answer || '（这一轮结束了，但没有可显示的助手文本）');
      return;
    }
    await reply(ctxInfo, '等待超时（3 分钟）。任务可能还在跑，可以到桌面端查看进度。');
  }

  /* ---------------- Command routing ---------------- */

  /** Find a session by index or sessionId in the cached list */
  async function pickSession(userId, target) {
    const rows = listed.get(userId) ?? (await ctx.sessionQuery.listSessions()) ?? [];
    listed.set(userId, rows);
    if (!Array.isArray(rows) || !rows.length) return null;
    if (/^\d+$/.test(target)) return rows[Number(target) - 1] ?? null;
    return rows.find((row) => rowId(row) === (target.startsWith('session-') ? target : `session-${target}`)) ?? null;
  }

  /* ---------------- Zero-binding: automatic reconnect / automatic new session ---------------- */

  /** Default working directory for an automatically created session: configured value > cwd of the most recent session > Host default */
  async function defaultNewSessionCwd() {
    const configured = String(options.newSessionCwd ?? '').trim();
    if (configured) return configured;
    try {
      const rows = (await ctx.sessionQuery.listSessions()) ?? [];
      const cwd = rows.length ? rowCwd(rows[0]) : '';
      if (cwd) return cwd;
    } catch (error) {
      bootLog(`读取最近会话 cwd 失败：${error.message}`);
    }
    return '';
  }

  /** Create a brand-new session inside the Host and bind it (the same path as Desktop's "New session": presets, default model, full tools) */
  async function createAndBind(userId) {
    const cwd = await defaultNewSessionCwd();

    // Prefer the session controller: this is exactly the path Desktop UI's "New session" uses (preset composition -> shell and other tools)
    if (sessionController?.create) {
      bootLog(`经 sessionController 开新会话（cwd=${cwd || '(Host 默认)'}）`);
      const created = await sessionController.create({ ...(cwd ? { cwd } : {}) });
      return await finishBinding(userId, created.sessionId, cwd);
    }

    // Fallback: Hosts without a session controller (headless, etc.) compose the preset manually
    if (!agents) throw new Error('Host 内没有 agents 服务，无法自动开新会话');
    const sessionId = `session-${randomUUID()}`;
    const composed = await composedPreset();
    bootLog(`自动开新会话 ${sessionId}（cwd=${cwd || '(Host 默认)'}，预设=${composed?.agentPreset ?? '(无)'}）`);
    await agents.create({
      sessionId,
      meta: {
        ...(cwd ? { cwd } : {}),
        ...(composed?.agentPreset ? { agentPreset: composed.agentPreset } : {}),
      },
      agentOptions: { provider, model },
      ...(composed ? { setup: composed.setup } : {}),
    });
    return await finishBinding(userId, sessionId, cwd);
  }

  /** Bind in memory and on disk, and tell the user */
  async function finishBinding(userId, sessionId, cwd) {
    bound.set(userId, sessionId);
    bindings.set(userId, { sessionId, ...(cwd ? { cwd } : {}) });
    await bindings.save();
    notify(userId, `已自动开新会话：${sessionId}\n直接发消息就能继续；/sessions 看全部会话，/use <序号> 换绑，/unuse 解绑。`);
    return sessionId;
  }

  /**
   * No manual /use needed: use the in-memory binding when present; otherwise try to reconnect
   * the persisted binding (if the session is still in the local list); if neither works, create
   * a new session automatically.
   */
  function autoBind(userId) {
    const inMemory = bound.get(userId);
    if (inMemory) return Promise.resolve(inMemory);
    const inflight = bindingInFlight.get(userId);
    if (inflight) return inflight;
    const task = (async () => {
      await bindingsReady;
      const saved = bindings.get(userId);
      if (saved?.sessionId) {
        const rows = (await ctx.sessionQuery.listSessions()) ?? [];
        if (rows.some((row) => rowId(row) === saved.sessionId)) {
          bound.set(userId, saved.sessionId);
          bootLog(`自动接回持久化绑定 ${userId} -> ${saved.sessionId}`);
          return saved.sessionId;
        }
        bootLog(`持久化绑定 ${saved.sessionId} 已不存在，自动开新会话`);
      }
      return await createAndBind(userId);
    })();
    bindingInFlight.set(userId, task);
    void task.then(
      () => bindingInFlight.delete(userId),
      () => bindingInFlight.delete(userId),
    );
    return task;
  }

  async function handle(message, ctxInfo) {
    const userId = message.FromUserName;
    if (!userId) return;
    if (allowUsers.length && !allowUsers.includes(userId)) {
      bootLog(`拒绝非白名单用户 ${userId}`);
      await reply(ctxInfo, '你没有权限使用这个机器人。');
      return;
    }
    const text = String(message.Content ?? '').trim();
    if (!text) return;

    // When an approval is pending, treat this message as a vote first
    const pendingApproval = approvals.get(userId);
    if (pendingApproval) {
      const key = text.toLowerCase();
      if (APPROVE.has(key)) {
        pendingApproval.resolve('allowed-once');
        await reply(ctxInfo, '✅ 已允许这一次。');
        return;
      }
      if (DENY.has(key)) {
        pendingApproval.resolve('rejected');
        await reply(ctxInfo, '🚫 已拒绝。');
        return;
      }
      notify(userId, '这条是待审批的操作，请回复 1（允许一次）或 2（拒绝）。');
      return;
    }

    // When a question is pending, treat this message as the answer (index or custom text)
    if (questionPending.has(userId)) {
      if (answerQuestion(userId, text)) return;
    }

    if (text === '/help' || text === '/帮助') {
      await reply(ctxInfo, HELP);
      return;
    }
    if (text === '/id') {
      await reply(ctxInfo, `企业微信 UserID：${userId}\nHost：DSH Desktop（进程内插件）`);
      return;
    }
    if (text === '/ping') {
      await reply(ctxInfo, 'pong（插件已加载在 Desktop Host 内）');
      return;
    }
    if (text === '/sessions' || text === '/列表') {
      const { rows, text: listText } = await sessionListText();
      listed.set(userId, rows);
      bootLog(`listSessions -> ${rows.length} 行（含标题）`);
      await reply(ctxInfo, `DSH Desktop 会话（${rows.length} 条）：\n\n${listText}\n\n看某条聊了什么：/read <序号>；换绑：/use <序号>（直接发消息会自动开会话）`);
      return;
    }
    if (text.startsWith('/use ') || text === '/use') {
      const arg = text.slice(4).trim();
      if (!arg) {
        await reply(ctxInfo, '用法：/use <序号|sessionId>（先发 /sessions 拿列表）');
        return;
      }
      const picked = await pickSession(userId, arg);
      if (!picked) {
        await reply(ctxInfo, '没找到这条会话。先发 /sessions，或用完整的 sessionId。');
        return;
      }
      const id = rowId(picked);
      bound.set(userId, id);
      bindings.set(userId, { sessionId: id });
      await bindings.save();
      let live = false;
      try {
        live = Boolean(agents?.get?.(id));
      } catch {
        live = false;
      }
      await reply(
        ctxInfo,
        `已绑定：${id}\n状态：${rowLive(picked) ? '运行中（桌面端正在用它）' : '未激活'}` +
          `\n${live ? 'Host 内已持有它的 Agent 句柄。' : 'Host 内暂无 Agent 句柄，需要时再恢复。'}` +
          '\n绑定后直接发文字即可续聊。',
      );
      return;
    }
    if (text.startsWith('/read ') || text === '/read') {
      const [target, countArg] = text.replace('/read', '').trim().split(/\s+/);
      if (!target) {
        await reply(ctxInfo, '用法：/read <序号|sessionId> [条数]\n先发 /sessions 拿列表。');
        return;
      }
      const picked = await pickSession(userId, target);
      if (!picked) {
        await reply(ctxInfo, '没找到这条会话。先发 /sessions，或用完整的 sessionId。');
        return;
      }
      const limit = Math.min(Math.max(Number(countArg) || 8, 1), 30);
      const id = rowId(picked);
      await reply(ctxInfo, `读取 ${id} …`, false);
      try {
        const result = await ctx.sessionQuery.readSession(id);
        await reply(ctxInfo, `会话 ${id}\n${rowCwd(picked)}\n\n${formatTranscript(result, { limit })}`);
      } catch (error) {
        await reply(ctxInfo, `读取失败：${error.message}`);
      }
      return;
    }
    if (text === '/status' || text === '/状态') {
      const id = bound.get(userId);
      if (!id) {
        await reply(ctxInfo, '还没有绑定会话。直接发消息会自动开一条新会话；也可以 /sessions → /use <序号> 手动绑定。');
        return;
      }
      const rows = (await ctx.sessionQuery.listSessions()) ?? [];
      const row = rows.find((item) => rowId(item) === id);
      await reply(
        ctxInfo,
        `绑定会话：${id}\n${row ? (rowLive(row) ? '运行中' : '未激活') + ' · ' + rowCwd(row) : '（列表里暂时看不到它）'}`,
      );
      return;
    }
    if (text === '/unuse') {
      bound.delete(userId);
      bindings.delete(userId);
      await bindings.save();
      await reply(ctxInfo, '已解除绑定。');
      return;
    }
    if (text === '/debug') {
      // Used to inspect the structure of the installed version: only field names and samples, nothing is changed.
      // Note: the reply contains session metadata (such as working directory); use it only in trusted chats.
      const rows = (await ctx.sessionQuery.listSessions()) ?? [];
      const first = rows[0];
      const keys = first ? Object.keys(first) : [];
      let titleSample = '（未取到）';
      try {
        const snaps = await ctx.sessionQuery.readTitleSnapshots(rows.length ? [rowId(first)] : []);
        titleSample = JSON.stringify(snaps, null, 2).slice(0, 600);
      } catch (error) {
        titleSample = `调用失败：${error.message}`;
      }
      await reply(
        ctxInfo,
        `listSessions 行字段：\n${keys.join(', ') || '(空)'}\n\n首行样例：\n${JSON.stringify(first, null, 2).slice(0, 900)}\n\nreadTitleSnapshots 样例：\n${titleSample}`,
      );
      return;
    }

    // Works without binding: reconnect the previous binding automatically, or create a new session if there is none (no manual /use)
    const boundId = bound.get(userId) ?? (await autoBind(userId));
    await promptSession(ctxInfo, boundId, text);
  }

  /* ---------------- Connection lifecycle ---------------- */

  client.on('authenticated', () => bootLog('企业微信认证成功，开始接收消息'));
  client.on('error', (error) => bootLog(`连接错误：${error?.message ?? error}`));
  client.on('disconnected', (reason) => bootLog(`连接断开：${reason}`));
  client.connect();
  bootLog(`正在连接 ${wsUrl || 'wss://openws.work.weixin.qq.com'} …`);

  ctx.effect(() => () => {
    bootLog('插件卸载，关闭企业微信连接');
    client.close();
  });
}
