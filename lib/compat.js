/**
 * Pure helpers for reading host payloads whose shape changed between DSH releases.
 * Kept free of runtime imports so the offline test suite can cover them directly.
 */

/** Extract one title from a `readTitleSnapshots` item, accepting 0.3 and older shapes. */
export function titleOfSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return '';
  if (snapshot.status === 'rejected') return '';
  // 0.3: { status, value: { session, title: { title: "..." } } }
  // older hosts: { title: "..." } directly.
  for (const candidate of [snapshot.value?.title, snapshot.title]) {
    if (typeof candidate === 'string') return candidate;
    if (candidate && typeof candidate === 'object' && typeof candidate.title === 'string') {
      return candidate.title;
    }
  }
  return '';
}

/**
 * Align `readTitleSnapshots` results with the requested ids.
 *
 * 0.3 returns one `SessionTitleObservationResult` per unique id in first-occurrence
 * order; older hosts returned snapshot objects directly or an id-keyed map. Items
 * that carry a `sessionId` are matched by id so a host-side reordering cannot
 * shift titles onto the wrong session.
 */
export function titlesFromSnapshots(snapshots, ids) {
  if (Array.isArray(snapshots)) {
    return ids.map((id, index) => {
      const item = snapshots[index];
      const matched = item?.sessionId && item.sessionId !== id
        ? snapshots.find((candidate) => candidate?.sessionId === id) ?? item
        : item;
      return titleOfSnapshot(matched);
    });
  }
  if (snapshots && typeof snapshots === 'object') {
    return ids.map((id) => titleOfSnapshot(snapshots[id]));
  }
  return ids.map(() => '');
}

/** Resolve a localized text: 0.3 `displayReason` is `{ en, zh, ... }`, older hosts used a plain string. */
export function localizedText(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  for (const key of ['zh', 'zh-CN', 'zh-Hans', 'en']) {
    if (typeof value[key] === 'string') return value[key];
  }
  return Object.values(value).find((item) => typeof item === 'string') ?? '';
}

/** Human-readable reason for an `approval/request`, preferring the localized display text. */
export function approvalReason(request) {
  const localized = localizedText(request?.displayReason);
  if (localized) return localized;
  return typeof request?.reason === 'string' ? request.reason : '';
}
