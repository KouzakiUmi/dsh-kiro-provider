import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { KiroProblem } from './cli.mjs';

const MAX_BYTES = 2_000_000;
const LOCK_RETRIES = 5;

// Derived snapshots only: settings stay in the Config Editor, secrets in DSH credentials.
// The store is a non-authoritative acceleration layer; corruption is discarded, never fatal.
export function createStore({ file, validate }) {
  let doc = { version: 1, entries: {} };
  let queue = Promise.resolve();
  let loading;
  let disposed = false;
  // A pending load or an older queued write must not resurrect an invalidated entry.
  const invalid = new Map();

  // writable is false for documents this version cannot interpret (e.g. a future
  // version): those must never be replaced, not even by a later normal write.
  async function readDisk() {
    let text;
    try { text = await readFile(file, 'utf8'); }
    catch (error) { if (error?.code === 'ENOENT') return { entries: {}, writable: true }; throw error; }
    if (text.length > MAX_BYTES) return { entries: {}, writable: false };
    let parsed;
    // Corrupt documents are discarded; a parseable but unknown version is not.
    try { parsed = JSON.parse(text); } catch { return { entries: {}, writable: true }; }
    if (parsed?.version !== 1 || parsed.entries === null || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
      return { entries: {}, writable: false };
    }
    const entries = {};
    for (const [key, entry] of Object.entries(parsed.entries)) {
      const sep = key.indexOf(':');
      if (sep <= 0 || !Number.isSafeInteger(entry?.at) || entry.at < 0) continue;
      const value = validate(key.slice(0, sep), entry.value);
      if (value !== undefined) entries[key] = { value, at: entry.at };
    }
    return { version: 1, entries, writable: true };
  }

  function load() {
    if (!loading) {
      loading = queue.then(async () => {
        if (!disposed) doc = { version: 1, entries: (await readDisk().catch(() => ({ entries: {} }))).entries };
      });
      queue = loading;
    }
    return loading;
  }

  function enqueue(change) {
    if (disposed) return Promise.reject(new KiroProblem('Kiro 状态存储已关闭。'));
    const task = queue.then(async () => {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const lock = `${file}.lock`;
      let handle;
      for (let attempt = 0; ; attempt++) {
        try { handle = await open(lock, 'wx', 0o600); break; }
        catch (error) {
          if (error?.code !== 'EEXIST' || attempt >= LOCK_RETRIES) throw new KiroProblem('Kiro 状态正被其他实例写入，请稍后重试。');
          await new Promise(resolve => setTimeout(resolve, 40 * (attempt + 1)));
        }
      }
      try {
        // Re-read under the lock so concurrent instances merge instead of overwriting.
        const disk = await readDisk();
        const next = { version: 1, entries: { ...disk?.entries } };
        const changed = change(next.entries);
        if (changed === false) {
          // Nothing to remove: never touch (or create) the file. This also keeps an
          // unrecognized version/foreign format intact instead of replacing it.
          doc = next;
          return;
        }
        if (!disk.writable) throw new KiroProblem('Kiro 状态文件版本不兼容，已停止写入。', 'INVALID_CONFIG');
        const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
        try {
          await writeFile(tmp, JSON.stringify(next), { mode: 0o600 });
          await rename(tmp, file);
        } catch (error) {
          await unlink(tmp).catch(() => {});
          throw error;
        }
        doc = next;
      } finally {
        await handle.close();
        await unlink(lock).catch(() => {});
      }
    });
    queue = task.then(() => {}, () => {});
    return task;
  }

  return {
    load,
    get(kind, key) {
      const id = `${kind}:${key}`;
      return invalid.has(id) ? undefined : doc.entries[id];
    },
    set(kind, key, value, at = Date.now()) {
      const normalized = validate(kind, value);
      if (normalized === undefined || !Number.isSafeInteger(at) || at < 0) return Promise.reject(new KiroProblem('Kiro 状态快照无效。'));
      const id = `${kind}:${key}`, mark = invalid.get(id);
      return enqueue(entries => { entries[id] = { value: normalized, at }; }).then(() => {
        if (invalid.get(id) === mark) invalid.delete(id);
      });
    },
    remove(kind, key) { return enqueue(entries => { delete entries[`${kind}:${key}`]; }); },
    // Migration helper: keep an entry only when keep(kind, keyWithoutKind) returns true.
    // Resolves without writing when no entry matches (unknown/absent files stay intact).
    retainWhere(keep) {
      return enqueue(entries => {
        let removed = false;
        for (const id of Object.keys(entries)) {
          const sep = id.indexOf(':');
          if (sep <= 0) continue;
          if (!keep(id.slice(0, sep), id.slice(sep + 1))) {
            delete entries[id];
            removed = true;
          }
        }
        return removed;
      });
    },
    // Mask pending load/writes, even if disk cleanup fails. Only a later successful write can restore it.
    invalidate(kind, key) {
      const id = `${kind}:${key}`, mark = Symbol();
      invalid.set(id, mark);
      void enqueue(entries => { delete entries[id]; }).then(() => {
        if (invalid.get(id) === mark) invalid.delete(id);
      }, () => {});
    },
    whenIdle() { return queue; },
    dispose() { disposed = true; },
  };
}