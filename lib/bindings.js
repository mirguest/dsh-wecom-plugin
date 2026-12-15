/**
 * Persistence for WeCom user -> DSH session bindings.
 *
 * Why: Desktop loses in-memory bindings on every restart and users would have to /use again.
 * Persisting them lets restarts reconnect automatically and replace stale sessions with a new
 * one — the foundation of the zero-binding experience.
 *
 * Location: $DSH_HOME/wecom-plugin-bindings.json (overridable with DSH_WECOM_BINDINGS_PATH).
 * Writes use "temp file + rename" for atomic replacement, so a process interruption cannot
 * corrupt the file; a corrupt JSON file is treated as empty and recorded in loadError, and
 * the next save overwrites and rebuilds it.
 */
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';

export function defaultBindingsPath(env = process.env) {
  if (env.DSH_WECOM_BINDINGS_PATH) return env.DSH_WECOM_BINDINGS_PATH;
  const base = env.DSH_HOME || join(homedir(), '.dsh');
  return join(base, 'wecom-plugin-bindings.json');
}

export class BindingsStore {
  constructor(path) {
    this.path = path;
    this.data = { version: 1, users: {} };
    this.loadError = null;
    this._loaded = Promise.resolve();
    this._writing = Promise.resolve();
  }

  /** Read the persisted file; a missing file is treated as empty. A corrupt file does not throw; callers inspect loadError. */
  load() {
    this._loaded = readFile(this.path, 'utf8')
      .then((raw) => {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.users) {
          // Merge instead of replacing wholesale: a set() may have happened while load()
          // was in flight (a message can arrive right at startup), and in-memory updates are
          // newer and must take priority over the disk contents.
          this.data = { version: 1, users: { ...parsed.users, ...this.data.users } };
        }
      })
      .catch((error) => {
        if (error.code === 'ENOENT') return;
        this.loadError = error;
        this.data = { version: 1, users: this.data.users };
      });
    return this._loaded;
  }

  get(userId) {
    return this.data.users[userId];
  }

  set(userId, patch) {
    const current = this.data.users[userId] ?? {};
    this.data.users[userId] = { ...current, ...patch, updatedAt: Date.now() };
    return this.data.users[userId];
  }

  delete(userId) {
    delete this.data.users[userId];
  }

  /** Serialize atomic saves: wait for load to finish first so stale disk contents are never written back. */
  save() {
    const write = async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const temp = `${this.path}.${randomBytes(4).toString('hex')}.tmp`;
      await writeFile(temp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
      await rename(temp, this.path);
    };
    this._writing = this._writing.then(() => this._loaded).then(write);
    return this._writing;
  }
}
