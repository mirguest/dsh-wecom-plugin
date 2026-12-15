/**
 * Pure helpers that render Host session event streams into text suitable for WeCom.
 *
 * No DSH runtime dependency and no side effects — unit tests and the plugin share one implementation.
 */

/** Extract all text blocks from content (content may be a string or an array of blocks) */
export function textOf(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

/** readSession results can be either an array or { events } */
export function eventsOf(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.events)) return result.events;
  return [];
}

/** Largest seq among events (used to locate the start of "this turn"), or -1 when absent */
export function maxSeq(result) {
  let max = -1;
  for (const event of eventsOf(result)) {
    const seq = Number(event?.seq ?? event?.event?.seq ?? -1);
    if (seq > max) max = seq;
  }
  return max;
}

/** Last assistant text whose seq is greater than afterSeq */
export function extractAssistant(result, afterSeq = -1) {
  const events = eventsOf(result);
  let text = '';
  for (const event of events) {
    const seq = Number(event?.seq ?? event?.event?.seq ?? -1);
    if (seq <= afterSeq) continue;
    const type = event?.type ?? event?.event?.type;
    if (type !== 'assistant/message') continue;
    const data = event?.data ?? event?.event?.data ?? {};
    const candidate = textOf(data.message?.content ?? data.content);
    if (candidate) text = candidate;
  }
  return text;
}

/** Extract readable conversation from events (human input and assistant replies only; drop injected context and tool noise) */
export function extractTranscript(result) {
  const messages = [];
  let tools = 0;
  for (const event of eventsOf(result)) {
    const type = event?.type ?? event?.event?.type;
    const data = event?.data ?? event?.event?.data ?? {};
    if (type === 'user/message') {
      const kind = data.source?.kind;
      if (kind && kind !== 'user') continue; // Runtime-injected context is not conversation
      const text = textOf(data.content).trim();
      if (text) messages.push({ role: 'user', text });
    } else if (type === 'assistant/message') {
      const text = textOf(data.message?.content ?? data.content).trim();
      if (text) messages.push({ role: 'assistant', text });
    } else if (type === 'tool/call') {
      tools += 1;
    }
  }
  return { messages, tools };
}

/** Render for readability in WeCom (show only the last `limit` messages) */
export function formatTranscript(result, { limit = 8, maxChars = 700 } = {}) {
  const { messages, tools } = extractTranscript(result);
  if (!messages.length) return '这条会话里没有可读对话（可能只有工具调用或系统事件）。';
  const shown = messages.slice(-limit);
  const head = shown.length < messages.length ? `（共 ${messages.length} 条，这里显示最后 ${shown.length} 条）\n\n` : '';
  const body = shown
    .map((message) => {
      const text = message.text.length > maxChars ? `${message.text.slice(0, maxChars)}…` : message.text;
      return `${message.role === 'user' ? '【你】' : '【DSH】'}${text}`;
    })
    .join('\n\n');
  const tail = tools ? `\n\n（另有 ${tools} 次工具调用未展开）` : '';
  return `${head}${body}${tail}`;
}

/* ---------------- Compatible access to listSessions row structure ---------------- */

/** Observed row shape: { header: { id, cwd, createdAt, ... }, live, persisted, formatStatus } */
export const rowId = (row) => row?.header?.id ?? row?.id ?? row?.sessionId;
export const rowCwd = (row) => row?.header?.cwd ?? row?.cwd ?? row?.workingDirectory ?? '';
export const rowLive = (row) => Boolean(row?.live);
export const rowTime = (row) => row?.header?.createdAt ?? row?.updatedAt ?? 0;

/** Render the session list (max 15 rows); titles align with rows by index */
export function formatSessionList(rows, titles = []) {
  if (!Array.isArray(rows) || !rows.length) return '这个 Host 里没有会话。';
  const shortId = (id) => {
    const text = String(id ?? '');
    return /^session-[0-9a-f]{8}/.test(text) ? `${text.slice(0, 16)}…` : text;
  };
  return rows
    .slice(0, 15)
    .map((row, index) => {
      const when = rowTime(row) ? new Date(rowTime(row)).toLocaleString('zh-CN', { hour12: false }) : '';
      const flags = [rowLive(row) ? '运行中' : '未激活', row?.persisted ? '已落盘' : ''].filter(Boolean).join(' · ');
      const status = row?.formatStatus && row.formatStatus !== 'current' ? ` · ${row.formatStatus}` : '';
      const title = String(titles[index] ?? '').trim() || '（未命名）';
      const meta = [when, flags, status.replace(/^ · /, '')].filter(Boolean).join(' · ');
      return `${index + 1}. ${title} — ${shortId(rowId(row))}\n   ${meta} · ${rowCwd(row)}`;
    })
    .join('\n');
}
