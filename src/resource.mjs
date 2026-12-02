import { KiroProblem, safeProblem } from './cli.mjs';

// Cancelling one caller must not cancel another caller's copy of a shared request.
export function waitWithSignal(promise, signal, onAbort) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const cancel = () => { onAbort?.(); reject(signal.reason); };
    signal.addEventListener('abort', cancel, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    if (signal.aborted) cancel();
  });
}

// One read-through cache and one flight per connection. Read never waits for upstream.
export function createResource({ kind, store, keyOf, fetch, ttl = 300_000, maxBackoff = 8, onUpdate,
  persist = () => true, retainOnRefresh = () => true }) {
  let memory;
  const flights = new Map();
  const failures = new Map();
  const ttlOf = subject => typeof ttl === 'function' ? ttl(subject) : ttl;

  function retryAt(subject) {
    const failure = failures.get(keyOf(subject));
    return failure ? failure.at + ttlOf(subject) * Math.min(2 ** failure.count, maxBackoff) : 0;
  }

  function read(subject) {
    const key = keyOf(subject);
    const failure = failures.get(key);
    const problem = failure ? { error: failure.message } : {};
    let source = 'memory';
    if (memory?.key !== key) {
      const entry = persist(subject) && store.get(kind, key);
      if (!entry) return { source: 'none', stale: true, ...problem };
      memory = { key, value: entry.value, at: entry.at };
      source = 'disk';
    }
    return { value: memory.value, at: memory.at, source, stale: Boolean(failure) || Date.now() >= memory.at + ttlOf(subject), ...problem };
  }

  async function refresh(subject, { force = false, signal } = {}) {
    signal?.throwIfAborted();
    const key = keyOf(subject);
    let flight = flights.get(key);
    if (!flight) {
      const failure = failures.get(key);
      if (!force && failure && Date.now() < retryAt(subject)) throw new KiroProblem(failure.message, 'BACKOFF');
      if (!retainOnRefresh(subject) && memory?.key === key) memory = undefined;
      const controller = new AbortController();
      flight = { controller, waiters: 0 };
      flights.set(key, flight);
      flight.promise = (async () => {
        try {
          const value = await fetch(subject, controller.signal);
          controller.signal.throwIfAborted();
          const at = Date.now();
          memory = { key, value, at };
          failures.delete(key);
          if (persist(subject)) await store.set(kind, key, value, at).catch(() => {});
          controller.signal.throwIfAborted();
          onUpdate?.();
          return value;
        } catch (error) {
          if (!controller.signal.aborted) {
            failures.set(key, { count: (failures.get(key)?.count ?? 0) + 1, at: Date.now(), message: safeProblem(error) });
          }
          throw error;
        } finally { if (flights.get(key) === flight) flights.delete(key); }
      })();
    }
    flight.waiters++;
    return waitWithSignal(flight.promise, signal, () => {
      if (--flight.waiters === 0 && flights.get(key) === flight) {
        flights.delete(key);
        flight.controller.abort();
      }
    });
  }

  function revalidate(subject) {
    if (read(subject).stale && Date.now() >= retryAt(subject) && !flights.has(keyOf(subject))) void refresh(subject).catch(() => {});
  }

  function reset() {
    for (const { controller } of flights.values()) controller.abort(new KiroProblem('Kiro 连接已更改，原请求已取消。', 'ABORTED'));
    flights.clear();
    memory = undefined;
    failures.clear();
  }
  return { read, refresh, revalidate, reset, retryAt };
}
