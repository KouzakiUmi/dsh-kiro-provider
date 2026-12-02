// One quota attempt owns its timer and its outcome, however many callers join it.
export const PAUSE_AFTER = 6;

export function createUsageScheduler({ refresh, intervalSeconds, enabled, retryAt = () => 0, beforeTick, timers = { setTimeout, clearTimeout } }) {
  let timer, flight;
  let failures = 0;
  let nextRefreshAt = null;
  let disposed = false;
  const paused = () => failures >= PAUSE_AFTER;

  function stop() {
    if (timer !== undefined) timers.clearTimeout(timer);
    timer = undefined;
    nextRefreshAt = null;
  }

  function schedule(lastAt) {
    stop();
    if (disposed || paused() || flight || !enabled()) return;
    const now = Date.now();
    nextRefreshAt = Math.max(now, Math.min(lastAt ?? now, now) + intervalSeconds() * 1000, retryAt());
    const id = timers.setTimeout(() => {
      if (timer !== id) return; // Also reject an already queued callback after reset/reschedule.
      beforeTick?.(); // Volatile settings may have changed since this timer was armed.
      if (!disposed && !paused() && enabled() && timer === id) return run(false).catch(() => {});
      if (timer === id) stop();
    }, nextRefreshAt - now);
    timer = id;
    timer?.unref?.();
  }

  function run(manual) {
    if (flight) return flight.promise;
    stop();
    const job = {};
    flight = job;
    job.promise = (async () => {
      try {
        const value = await refresh({ force: manual });
        if (flight === job) failures = 0;
        return value;
      } catch (error) {
        // A resource backoff or cancellation did not fail another upstream attempt.
        if (flight === job && error?.code !== 'BACKOFF' && error?.code !== 'ABORTED' && error?.name !== 'AbortError') failures++;
        throw error;
      } finally {
        if (flight === job) { flight = undefined; schedule(); }
      }
    })();
    return job.promise;
  }

  return {
    schedule,
    ensureScheduled() { if (timer === undefined) schedule(); },
    state: () => ({ autoRefreshPaused: paused(), nextRefreshAt, refreshFailures: failures }),
    manual() {
      if (disposed || !enabled()) return Promise.reject(new Error('Kiro 额度采集未启用。'));
      return run(true);
    },
    // A cold status read may start the first attempt. Once attempted, only the clock
    // or a manual action retries; read traffic cannot shorten the configured interval.
    cold() { if (!disposed && !paused() && !failures && enabled()) void run(false).catch(() => {}); },
    reset() { flight = undefined; failures = 0; schedule(); },
    dispose() { disposed = true; flight = undefined; stop(); },
  };
}
