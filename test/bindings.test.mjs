/**
 * Unit tests for binding persistence: path resolution, save/load round trip, corrupt-file
 * self-healing, and concurrent saves.
 * Everything lives in a temporary directory; the real ~/.dsh is never touched.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BindingsStore, defaultBindingsPath } from '../lib/bindings.js';

const workDir = mkdtempSync(join(tmpdir(), 'wecom-bindings-'));

try {
  // Path resolution: explicit override > fixed filename under DSH_HOME
  assert.equal(defaultBindingsPath({ DSH_WECOM_BINDINGS_PATH: 'C:\\x\\b.json' }), 'C:\\x\\b.json');
  assert.ok(defaultBindingsPath({ DSH_HOME: 'C:\\home' }).endsWith('wecom-plugin-bindings.json'));
  assert.match(defaultBindingsPath({}), /wecom-plugin-bindings\.json$/);

  // Save/load round trip: a new instance can load what was saved; delete works
  const path = join(workDir, 'bindings.json');
  const store = new BindingsStore(path);
  await store.load();
  store.set('u1', { sessionId: 'session-a', cwd: 'C:\\work' });
  await store.save();

  const again = new BindingsStore(path);
  await again.load();
  assert.equal(again.get('u1').sessionId, 'session-a');
  assert.equal(again.get('u1').cwd, 'C:\\work');

  again.delete('u1');
  await again.save();
  const third = new BindingsStore(path);
  await third.load();
  assert.equal(third.get('u1'), undefined, 'delete 后应读不到');

  // Corrupt file: no throw, loadError recorded, treated as empty; the next save overwrites and rebuilds
  writeFileSync(path, '{broken json', 'utf8');
  const broken = new BindingsStore(path);
  await broken.load();
  assert.ok(broken.loadError, '损坏文件应记录 loadError');
  assert.equal(broken.get('u1'), undefined, '损坏文件按空处理');
  broken.set('u1', { sessionId: 'session-b' });
  await broken.save();
  const fixed = new BindingsStore(path);
  await fixed.load();
  assert.equal(fixed.get('u1').sessionId, 'session-b', 'save 应覆盖坏文件并重建');

  // save() called before load() finishes: save waits for load and does not lose existing data
  const racing = new BindingsStore(path);
  const loading = racing.load();
  racing.set('u2', { sessionId: 'session-c' });
  await racing.save();
  await loading;
  const late = new BindingsStore(path);
  await late.load();
  assert.equal(late.get('u2').sessionId, 'session-c', '新增数据应落盘');
  assert.equal(late.get('u1').sessionId, 'session-b', 'load 中已有的旧数据不应被覆盖');

  // A missing file loads as empty
  const fresh = new BindingsStore(join(workDir, 'never-written.json'));
  await fresh.load();
  assert.equal(fresh.get('u1'), undefined);
  assert.ok(readFileSync(path, 'utf8').includes('"session-c"'));
} finally {
  rmSync(workDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
}
