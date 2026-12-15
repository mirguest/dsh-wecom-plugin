import assert from 'node:assert/strict';
import {
  approvalReason,
  localizedText,
  titleOfSnapshot,
  titlesFromSnapshots,
} from '../lib/compat.js';

// DSH 0.3: SessionTitleObservationResult[] — fulfilled items wrap the snapshot in `value`.
const ids = ['session-a', 'session-b', 'session-c'];
const current = [
  { sessionId: 'session-a', status: 'fulfilled', value: { session: {}, title: { title: '修登录' } } },
  { sessionId: 'session-b', status: 'rejected', reason: new Error('gone') },
  { sessionId: 'session-c', status: 'fulfilled', value: { session: {} } },
];
assert.deepEqual(titlesFromSnapshots(current, ids), ['修登录', '', '']);
assert.equal(titleOfSnapshot({ value: { title: { title: 'x' } } }), 'x', '兼容没有 status 的包装');
assert.equal(titleOfSnapshot({ title: '旧形状' }), '旧形状', '兼容 0.2 的直接快照');
assert.equal(titleOfSnapshot({ status: 'rejected', value: { title: { title: 'x' } } }), '', 'rejected 不带标题');
assert.equal(titleOfSnapshot({ value: { title: {} } }), '', '标题不是字符串时不炸');

// Align by sessionId when the Host reorders results; titles must not land on the wrong session.
const reordered = [current[2], current[0], current[1]];
assert.deepEqual(titlesFromSnapshots(reordered, ids), ['修登录', '', '']);

// Two older 0.2 shapes: an array of snapshots directly; an object keyed by id.
assert.deepEqual(titlesFromSnapshots([{ title: 'A' }, { title: 'B' }], ['a', 'b']), ['A', 'B']);
assert.deepEqual(titlesFromSnapshots({ a: { title: 'A' }, b: { title: 'B' } }, ['a', 'b']), ['A', 'B']);
assert.deepEqual(titlesFromSnapshots(null, ['a']), ['']);
assert.deepEqual(titlesFromSnapshots([], []), []);

// DSH 0.3: displayReason is a localized map; older hosts used a string.
const localized = { en: 'Allow this operation with workspace-write permissions: test', zh: '允许本次操作使用 workspace-write 权限：test' };
assert.equal(localizedText(localized), localized.zh, '中文优先');
assert.equal(localizedText({ en: 'only english' }), 'only english');
assert.equal(localizedText('legacy string'), 'legacy string');
assert.equal(localizedText(undefined), '');
assert.equal(localizedText(null), '');
assert.equal(localizedText({ ja: '日本語のみ' }), '日本語のみ', '不认识的语言也取第一个字符串');

assert.equal(
  approvalReason({ toolName: 'pwsh', reason: 'audit reason', displayReason: localized }),
  localized.zh,
);
assert.equal(
  approvalReason({ toolName: 'pwsh', reason: 'audit reason' }),
  'audit reason',
  '没有 displayReason 时退回 reason',
);
assert.equal(approvalReason({ displayReason: 'plain legacy display' }), 'plain legacy display');
assert.equal(approvalReason({}), '');
