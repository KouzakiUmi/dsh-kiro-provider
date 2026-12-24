import { createHash } from 'node:crypto';
import { profileNames, resolveCli, cliOptions, cliVersion, runKiro, checkRuntimeHome, KiroProblem } from './cli.mjs';
import { apiKey, discoverDirect, discoverSession, sessionCredential, usageDirect, usageSession } from './direct-http.mjs';
import { createCatalog, parseCatalog, validateCatalog } from './catalog.mjs';
import { createUsage, currentUsage, parseAcpUsage, parseUsage, validateUsage } from './usage.mjs';
import { readAcpUsage } from './acp.mjs';
import { waitWithSignal } from './resource.mjs';
import { createUsageScheduler } from './usage-scheduler.mjs';
import { CLI_USAGE_TTL_MS, normalizeAdvanced, directMode, normalizeModelDefault, catalogModelDefaults, reasoningSummaryOptions } from './remote.mjs';
import { legacyModelIds } from './model-name.mjs';

export const ROUTE = 'kiro-native';
export { directMode };
const CATALOG_ARGS = ['chat', '--v3', '--list-models', '--format', 'json'];

export const snapshotValidators = { catalog: validateCatalog, usage: validateUsage };

function normalizeDefaults(rows) {
  const seen = new Set();
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const next = normalizeModelDefault(row);
    if (!next || seen.has(next.id)) continue;
    seen.add(next.id);
    out.push(next);
  }
  return out;
}

export function createController({ root, store, settings, readKey, readOAuth, refreshOAuth, readOAuthScope, onUpdate, deps = {} }) {
  const resolve = deps.resolve ?? resolveCli;
  const options = deps.options ?? cliOptions;
  const version = deps.version ?? cliVersion;
  const run = deps.run ?? runKiro;
  const check = deps.check ?? checkRuntimeHome;
  const discover = deps.discoverDirect ?? discoverDirect;
  const discoverSess = deps.discoverSession ?? discoverSession;
  const usageKey = deps.usageDirect ?? usageDirect;
  const usageSess = deps.usageSession ?? usageSession;
  const acpUsage = deps.readAcpUsage ?? readAcpUsage;
  const life = new AbortController();
  const signalFor = signal => signal ? AbortSignal.any([signal, life.signal]) : life.signal;
  const manualOnly = mode => mode === 'local' || mode === 'managed';
  const modeOf = () => { const m = settings().mode; return m === 'gateway' ? 'direct' : m; };
  const signature = s => JSON.stringify([s.mode, directMode(s.mode) ? s.region : s.cliPath, s.keyRef]);
  const usageKeyOf = s => s.mode === 'oauth' && s.scope ? `oauth:${s.scope}` : signature(s);
  const persistentUsage = s => s.mode === 'oauth' && Boolean(s.scope);
  // A credential reference is only a name, not an account identity. DSH explicitly
  // supports rotating the secret behind it. Without a verified account namespace,
  // a previous process's model list must never become this connection's fallback.
  const persistentCatalog = s => s.mode === 'oauth' && Boolean(s.scope);
  let scope = !readOAuthScope && readOAuth ? '' : null; // null = absent, '' = unscoped legacy grant
  let scopeKnown = false;
  let generation = 0, scopeCheck = 0, checkingScope = false, connection, interval;

  function subject() {
    const s = settings(), mode = s.mode === 'gateway' ? 'direct' : s.mode;
    return { ...s, mode, scope, advanced: normalizeAdvanced(s) };
  }

  function snapshot() {
    const s = subject(), { mode, advanced } = s, key = signature(s);
    if (!directMode(mode) && !profileNames.includes(mode)) throw new KiroProblem('Kiro 连接方式无效。');
    const changed = connection !== undefined && key !== connection;
    const previous = connection;
    const reschedule = interval !== undefined && interval !== advanced.quotaRefreshSeconds;
    connection = key;
    interval = advanced.quotaRefreshSeconds;
    if (changed) {
      clear(key, mode);
      // A key change also means any snapshot persisted for the previous configuration
      // (including entries written by versions before 0.1.10) must not survive.
      if (previous !== undefined && previous !== key) {
        store.invalidate('catalog', previous);
        store.invalidate('usage', previous);
      }
    }
    else if (reschedule) scheduler.schedule();
    return Object.freeze({ ...s, disabledModels: [...s.disabledModels], enabledModels: [...(s.enabledModels ?? [])],
      modelDefaults: normalizeDefaults(s.modelDefaults), generation });
  }

  const current = s => !life.signal.aborted && snapshot().generation === s.generation && (s.mode !== 'oauth' || s.scope === scope);
  function checkCurrent(s) {
    if (!current(s)) throw new KiroProblem('Kiro 连接已更改，原请求已取消。', 'ABORTED');
  }

  const keyFor = async s => apiKey(await readKey(s.keyRef));
  const sessionFor = async (s, signal) => s.mode === 'oauth' ? readOAuth(signalFor(signal)) : sessionCredential(await readKey(s.keyRef));
  const refreshSession = async (s, signal) => {
    if (s.mode !== 'oauth' || typeof refreshOAuth !== 'function') throw new KiroProblem('Kiro 登录已断开，请重新登录。', 'AUTH');
    return refreshOAuth(signalFor(signal));
  };

  async function target(s, signal) {
    signal = signalFor(signal);
    signal.throwIfAborted();
    const binary = await resolve(s.cliPath);
    let key;
    if (s.mode === 'key') key = await keyFor(s);
    const process = await options(root, s.mode, key);
    await check(process.env);
    const cli = await version(binary, process, signal);
    signal.throwIfAborted();
    return { mode: s.mode, binary, process, cli };
  }

  async function fetchCatalog(s, signal) {
    signal = signalFor(signal);
    if (s.mode === 'direct') return { rows: await discover(await keyFor(s), s.region, signal), cli: null };
    if (s.mode === 'session' || s.mode === 'oauth') return { rows: await discoverSess(await sessionFor(s, signal), signal), cli: null };
    const selected = await target(s, signal);
    const answer = await run(selected.binary, CATALOG_ARGS, selected.process, { signal });
    if (answer.failure) throw answer.failure;
    if (answer.code !== 0) throw new KiroProblem('Kiro 模型目录不可用；请核对登录或 API Key 后重试。');
    return { rows: parseCatalog(answer.stdout), cli: selected.cli };
  }

  async function fetchUsage(s, signal) {
    signal = signalFor(signal);
    if (manualOnly(s.mode)) return parseAcpUsage(await acpUsage(await target(s, signal), signal));
    const raw = s.mode === 'direct' ? await usageKey(await keyFor(s), s.region, signal) : await usageSess(await sessionFor(s, signal), signal);
    return parseUsage(raw);
  }

  const catalog = createCatalog({ store, keyOf: usageKeyOf, fetch: fetchCatalog, onUpdate, persist: persistentCatalog });
  const usage = createUsage({ store, keyOf: usageKeyOf, fetch: fetchUsage, persist: persistentUsage,
    retainOnRefresh: s => !manualOnly(s.mode), ttl: s => manualOnly(s.mode) ? CLI_USAGE_TTL_MS : s.advanced.quotaRefreshSeconds * 1000 });
  const canFetch = mode => mode !== 'oauth' || (!checkingScope && scope !== null);
  const scheduler = createUsageScheduler({
    beforeTick: snapshot,
    refresh: options => usage.refresh(snapshot(), options),
    intervalSeconds: () => normalizeAdvanced(settings()).quotaRefreshSeconds,
    retryAt: () => usage.retryAt(subject()),
    enabled: () => directMode(modeOf()) && canFetch(modeOf()),
    timers: deps.timers,
  });
  // Only a non-secret random login namespace survives token rotation. It is hashed
  // into the disk key, not copied out of the grant. Unverifiable identities stay in RAM.
  async function updateOAuth({ initial = false, event = false } = {}) {
    if (!readOAuthScope) return false;
    const ticket = ++scopeCheck;
    checkingScope = true; // Hide the former account while resolving an observed credential change.
    let raw;
    try { raw = await readOAuthScope(); }
    catch {
      if (!life.signal.aborted && ticket === scopeCheck) checkingScope = false;
      return false;
    }
    if (life.signal.aborted || ticket !== scopeCheck) return false;
    checkingScope = false;
    const next = raw ? createHash('sha256').update(raw).digest('hex') : raw;
    const firstRead = !scopeKnown;
    scopeKnown = true;
    if (next === scope && !(event && next === '')) {
      // A due timer could have fired while the grant namespace was being checked.
      if (!initial && modeOf() === 'oauth') scheduler.ensureScheduled();
      return false;
    }
    const previous = scope;
    scope = next;
    if (!initial && previous) invalidate(`oauth:${previous}`);
    if (!initial && modeOf() === 'oauth') {
      // A late first observation restores this namespace; reset() would erase its disk snapshots.
      if (firstRead) scheduler.schedule(usage.read(subject()).at);
      else reset();
    }
    return !initial && modeOf() === 'oauth';
  }
  const ready = Promise.all([
    store.load().catch(() => {}),
    // Versions before 0.1.10 persisted direct/session and CLI rows by configuration
    // only. Neither a reference name nor a CLI home proves the current account after
    // a restart/external CLI login, so discard those unscoped snapshots on upgrade.
    store.retainWhere((kind, key) => (kind === 'catalog' || kind === 'usage') ? key.startsWith('oauth:') : true)
      .catch(() => {}),
    updateOAuth({ initial: true }),
  ]).then(() => {
    if (life.signal.aborted) return;
    const s = snapshot();
    // Honor the original observation time, not the time this process loaded the file.
    scheduler.schedule(persistentUsage(s) ? usage.read(s).at : undefined);
  });

  // Read paths never touch the upstream; they serve memory, then the persisted snapshot.
  function read(s) {
    if (!current(s) || !canFetch(s.mode)) return { rows: [], cli: null, at: null, source: 'none', stale: true };
    const view = catalog.read(s);
    return { rows: view.value?.rows ?? [], cli: view.value?.cli ?? null, at: view.at ?? null, source: view.source, stale: view.stale, ...(view.error ? { error: view.error } : {}) };
  }

  function usageRead(s) {
    if (!directMode(s.mode) && !manualOnly(s.mode)) return { supported: false };
    const manual = manualOnly(s.mode);
    const view = current(s) && canFetch(s.mode) ? usage.read(s) : { stale: true };
    // A CLI login can change outside DSH. Never advertise a failed/expired sample as that user's balance.
    const value = (!manual || !view.stale) && view.value ? currentUsage(view.value) : undefined;
    return { supported: true, ...value, at: view.at ?? null, stale: view.stale, ...(view.error ? { error: view.error } : {}),
      ...(manual ? { manualOnly: true } : scheduler.state()) };
  }

  // 三态启停：显式关闭 > 显式开启 > 推荐默认（同家族更高版本或后继在目录内存在的旧版默认关闭）。
  // legacy 按 rows 引用缓存，避免逐行调用时重复 O(n²) 判定。
  let legacyCache = { rows: null, ids: [] };
  function legacyIds(rows) {
    if (legacyCache.rows !== rows) legacyCache = { rows, ids: legacyModelIds(rows) };
    return legacyCache.ids;
  }
  function modelEnabled(s, id) {
    if (s.disabledModels.includes(id)) return false;
    if (s.enabledModels.includes(id)) return true;
    return !legacyIds(read(s).rows).includes(id);
  }

  function status(s) {
    const current = read(s);
    const legacy = new Set(legacyIds(current.rows));
    const enabled = id => !s.disabledModels.includes(id) && (s.enabledModels.includes(id) || !legacy.has(id));
    return { mode: s.mode, cliVersion: current.cli, cliConfigured: Boolean(s.cliPath), keyRef: s.keyRef, region: s.region,
      // Managed mode never returns a host path; the settings page points users at the
      // plugin-owned subdirectory relative to the DSH storage root instead.
      ...(s.mode === 'managed' ? { managedHomeConfigured: true } : {}),
      models: current.rows.map(row => {
        const { reasoningSummaries, ...fields } = row;
        const summaries = reasoningSummaryOptions(s.mode, row);
        return { ...fields, ...(summaries.length ? { reasoningSummaries: summaries } : {}), enabled: enabled(row.id), legacy: legacy.has(row.id) };
      }),
      catalogAt: current.at, catalogSource: current.source, ...(current.error ? { modelError: current.error } : {}),
      usage: usageRead(s), modelDefaults: catalogModelDefaults(s.modelDefaults, s.mode, current.rows), advanced: s.advanced };
  }

  async function refresh(s, { force = false, signal } = {}) {
    await ready;
    checkCurrent(s);
    return catalog.refresh(s, { force, signal });
  }

  async function refreshUsage(s, { signal } = {}) {
    await ready;
    checkCurrent(s);
    signal?.throwIfAborted();
    if (manualOnly(s.mode)) return usage.refresh(s, { force: true, signal });
    if (!directMode(s.mode)) throw new KiroProblem('当前连接方式不支持读取 Kiro 额度；请在 Kiro 账户页查看。', 'UNSUPPORTED_OPTION');
    if (!canFetch(s.mode)) throw new KiroProblem('请先在 Kiro Provider 中完成浏览器登录。', 'AUTH');
    return waitWithSignal(scheduler.manual(), signal);
  }

  // Model discovery and settings polling have separate interests: polling must not launch a CLI.
  function revalidate(s, { statusRead = false } = {}) {
    void ready.then(() => {
      if (!current(s) || !canFetch(s.mode)) return;
      if (!statusRead || directMode(s.mode)) catalog.revalidate(s);
      if (statusRead && directMode(s.mode) && usage.read(s).source === 'none') scheduler.cold();
    });
  }

  // Model calls use the persisted rows when present; only a cold start waits for a fetch.
  async function ensure(s, signal) {
    await ready;
    checkCurrent(s);
    const view = read(s);
    if (view.rows.length) return view.rows;
    return (await catalog.refresh(s, { signal })).rows;
  }

  async function detect(s, signal) {
    await ready;
    checkCurrent(s);
    const value = await catalog.refresh(s, { force: true, signal });
    return { cliVersion: value.cli, modelCount: value.rows.length, mode: s.mode };
  }

  function invalidate(key) {
    store.invalidate('catalog', key);
    store.invalidate('usage', key);
  }

  function clear(key, mode) {
    ++generation;
    catalog.reset();
    usage.reset();
    invalidate(key); // Also remove snapshots produced by versions without login scoping.
    if (mode === 'oauth' && scope) invalidate(`oauth:${scope}`);
    scheduler.reset();
  }

  function reset() {
    if (life.signal.aborted) return;
    const before = generation, s = snapshot();
    if (generation === before) clear(signature(s), s.mode);
  }

  return { ready, snapshot, target, read, status, modelEnabled, refresh, refreshUsage, revalidate, ensure, detect, keyFor, sessionFor, refreshSession, reset, signalFor,
    updateOAuth, oauthConnected: () => canFetch('oauth'),
    dispose: () => { scheduler.dispose(); life.abort(); catalog.reset(); usage.reset(); } };
}
