import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createController, snapshotValidators } from '../src/controller.mjs';
import { KiroProblem } from '../src/cli.mjs';
import { adapterFor } from '../src/llm-adapter.mjs';
import { oauthGrants } from '../src/oauth-grant.mjs';
import { createInvoker } from '../src/service.mjs';
import { createStore } from '../src/store.mjs';

const NOW = 1_700_000_000_000;
const flush = () => new Promise(resolve => setImmediate(resolve));
const defer = () => Promise.withResolvers();
const quota = (plan, extra = {}) => ({ subscriptionInfo: { subscriptionTitle: plan }, usageBreakdownList: [{
  displayName: 'Credits', currentUsage: 5, usageLimit: 20, ...extra }] });
const rows = (id = 'model') => [{ id, name: id, efforts: [], inputModalities: ['text'], contextWindow: 200_000, maxTokens: 4096 }];

function clock(t) {
  const pending = new Map();
  let now = NOW, next = 0;
  t.mock.method(Date, 'now', () => now);
  return {
    setTimeout(fn, delay) { const id = next++; pending.set(id, { fn, at: now + delay }); return id; },
    clearTimeout(id) { pending.delete(id); },
    advance(ms) { now += ms; },
    get size() { return pending.size; },
    get at() { return [...pending.values()][0]?.at; },
    fire() {
      assert.equal(pending.size, 1, 'exactly one timer is armed');
      const [[id, { fn, at }]] = pending;
      pending.delete(id);
      now = Math.max(at, now);
      return fn();
    },
  };
}

async function environment(t) {
  const root = await mkdtemp(join(tmpdir(), 'kiro-monitor-'));
  const file = join(root, 'state.json'), timers = clock(t), opened = [];
  t.after(async () => {
    for (const { c, store } of opened) { c.dispose(); store.dispose(); await store.whenIdle(); }
    await rm(root, { recursive: true, force: true });
  });
  return { file, timers, open({ config = {}, deps = {}, readOAuthScope, readOAuth } = {}) {
    const settings = { mode: 'direct', keyRef: 'FIXTURE_A', region: 'us-east-1', cliPath: '',
      disabledModels: [], quotaRefreshSeconds: 120, ...config };
    const store = createStore({ file, validate: (kind, v) => snapshotValidators[kind]?.(v) });
    const c = createController({ root, store, settings: () => settings, readKey: async ref => `ksk_fixture_${ref}`,
      readOAuthScope, readOAuth, deps: { timers, discoverDirect: async () => rows(), usageDirect: async () => quota('Default'),
        discoverSession: async () => rows(), usageSession: async () => quota('Default'), ...deps } });
    const invoke = createInvoker({ controller: c, oauth: { pending: () => false }, grants: {},
      edit: async fn => Object.assign(settings, fn(settings)), modelsChanged: c.reset });
    const adapter = adapterFor(c, { get: () => undefined });
    opened.push({ c, store });
    return { settings, store, c, adapter, invoke, usage: () => c.status(c.snapshot()).usage };
  } };
}

test('only cold status primes quota; catalog and model reads do not fetch it or bypass a long/short interval', async t => {
  const { open, timers } = await environment(t);
  let calls = 0, slow = defer();
  const { c, invoke, adapter, usage } = open({ deps: { usageDirect: async () => {
    calls++; return slow ? slow.promise : quota('Later');
  } } });
  await c.ready;
  await invoke({ op: 'refresh' });
  assert.equal((await adapter.listModels()).length, 1);
  assert.equal(calls, 0);
  const first = await invoke({ op: 'status' });
  assert.equal(first.value.usage.at, null, 'read returned before its pending upstream');
  await flush();
  assert.equal(calls, 1);
  assert.equal(timers.size, 0);
  const joined = Promise.all([invoke({ op: 'usage' }), invoke({ op: 'usage' })]);
  await flush();
  slow.resolve(quota('Start', { bonuses: [{ status: 'ACTIVE', currentUsage: 0, usageLimit: 1, expiresAt: (NOW + 20_000) / 1000 }] }));
  slow = null;
  const result = await joined;
  assert.ok(result.every(r => r.value.usage.plan === 'Start'));
  assert.equal(calls, 1);
  assert.equal(timers.at, NOW + 120_000);
  timers.advance(60_001);
  await Promise.all([invoke({ op: 'refresh' }), adapter.listModels(), invoke({ op: 'status' })]);
  assert.equal(calls, 1);
  assert.equal(usage().stale, false);
  assert.ok(!usage().windows.some(w => w.kind === 'bonus'));
  await timers.fire();
  assert.equal(calls, 2);
  const edited = await invoke({ op: 'advanced', autoOpenBrowser: false, quotaRefreshSeconds: 5, streamIdleTimeoutMs: 180_000, maxRequestImageBytes: 10_000_000, maxRetries: 3 });
  assert.equal(edited.ok, true);
  assert.equal(timers.at, Date.now() + 5_000);
  await timers.fire();
  assert.equal(calls, 3, 'shorter interval is not held to a 60s TTL');
});

test('tick, status and concurrent manual calls count one real failure, pause after six and resume only by usage', async t => {
  const { timers, open } = await environment(t);
  let calls = 0, pending, fail = false;
  const { c, usage, adapter, invoke } = open({ config: { quotaRefreshSeconds: 5 }, deps: { usageDirect: async () => {
    calls++; if (pending) return pending.promise;
    if (fail) throw new KiroProblem('Kiro 服务暂时不可用。', 'SERVER');
    return quota('Good');
  } } });
  await c.ready;
  await invoke({ op: 'usage' });
  pending = defer();
  const tick = timers.fire();
  const manual = Promise.all([invoke({ op: 'usage' }), invoke({ op: 'usage' })]);
  await flush();
  assert.equal(calls, 2);
  pending.reject(new Error('fake-upstream-private')); pending = null; fail = true;
  await tick; const errors = await manual;
  assert.ok(errors.every(r => !r.ok && !r.error.message.includes('private')));
  assert.equal(usage().refreshFailures, 1);
  assert.equal(usage().stale, true);
  assert.equal(usage().plan, 'Good');
  assert.equal(timers.at, Date.now() + 10_000);
  for (let n = 2; n <= 6; n++) {
    await invoke({ op: 'status' });
    assert.equal(calls, n);
    await timers.fire();
    assert.equal(usage().refreshFailures, n);
    assert.equal(calls, n + 1);
  }
  assert.equal(usage().autoRefreshPaused, true);
  timers.advance(3_600_000);
  await Promise.all([adapter.listModels(), invoke({ op: 'refresh' }), invoke({ op: 'status' })]);
  assert.equal(timers.size, 0);
  assert.equal(calls, 7, 'catalog/status never bypass a paused scheduler');
  fail = false;
  assert.equal((await invoke({ op: 'usage' })).ok, true);
  assert.equal(usage().refreshFailures, 0);
  assert.equal(usage().autoRefreshPaused, false);
  assert.equal(timers.size, 1);
});

test('changing reference or disposing during quota fetch ignores late replies and scheduler outcomes', async t => {
  const { open, timers, file } = await environment(t);
  const old = defer(), late = defer(); let last = false;
  const { c, settings, store, invoke, usage } = open({ deps: { usageDirect: async key => {
    if (key.endsWith('_A')) return old.promise;
    return last ? late.promise : quota('Account B');
  } } });
  await c.ready;
  const a = c.snapshot(), fromA = c.refreshUsage(a);
  await flush();
  const switched = await invoke({ op: 'connection', mode: 'direct', region: 'us-east-1', keyRef: 'FIXTURE_B' });
  assert.equal(switched.value.usage.plan, undefined);
  await invoke({ op: 'usage' });
  const before = usage();
  old.resolve(quota('Account A'));
  await assert.rejects(fromA, error => error.code === 'ABORTED');
  assert.deepEqual(usage(), before);
  assert.equal(c.status(a).usage.plan, undefined);
  c.revalidate(a, { statusRead: true });
  await assert.rejects(c.refreshUsage(a), error => error.code === 'ABORTED');
  last = true;
  const outstanding = invoke({ op: 'usage' }); await flush();
  c.dispose(); late.reject(new Error('private'));
  assert.equal((await outstanding).ok, false);
  assert.equal(timers.size, 0);
  await store.whenIdle();
  const second = open({ config: settings }); await second.c.ready;
  assert.equal(second.usage().plan, undefined, 'unversioned key cannot restore personal counters from another process');
  assert.doesNotMatch(await readFile(file, 'utf8'), /Account [AB]|ksk_fixture/);
});

test('CLI account usage is manual-only, deduplicated, short-lived and never restored; CLI key never probes ACP', async t => {
  const { open, timers } = await environment(t);
  let binaries = 0, probes = 0, pending = defer(), unsupported = false;
  const { c, settings, invoke, usage } = open({ config: { mode: 'local' }, deps: {
    resolve: async () => { binaries++; return 'fake-binary'; }, options: async () => ({ env: {} }), check: async () => {},
    version: async () => '3.0.0', run: async () => ({ code: 0, stdout: '[{"id":"cli-model"}]' }),
    readAcpUsage: async () => { probes++; if (unsupported) throw new KiroProblem('此版本不支持额度查询。', 'UNSUPPORTED_OPTION'); return pending.promise; },
  } });
  await c.ready;
  assert.equal((await invoke({ op: 'status' })).value.usage.manualOnly, true);
  assert.equal(timers.size, 0);
  assert.equal(binaries, 0, 'polling cannot start a CLI process');
  await invoke({ op: 'refresh' });
  assert.equal(probes, 0);
  const pair = Promise.all([invoke({ op: 'usage' }), invoke({ op: 'usage' })]);
  await flush(); assert.equal(probes, 1);
  pending.resolve({ planName: 'First CLI', usageBreakdowns: [{ displayName: 'Credit', hasLimit: true, used: 7, limit: 100 }] });
  assert.ok((await pair).every(r => r.value.usage.plan === 'First Cli'));
  const fresh = open({ config: { mode: 'local' } }); await fresh.c.ready;
  assert.equal(fresh.usage().at, null);
  timers.advance(60_000);
  assert.equal(usage().plan, undefined);
  assert.equal(usage().stale, true);
  unsupported = true;
  assert.equal((await invoke({ op: 'usage' })).ok, false);
  assert.match(usage().error, /不支持/);
  assert.equal(usage().windows, undefined);
  assert.equal(usage().refreshFailures, undefined);
  unsupported = false; pending = defer();
  const again = invoke({ op: 'usage' }); await flush();
  pending.resolve(null);
  assert.deepEqual((await again).value.usage.windows, []);
  settings.mode = 'key';
  assert.equal((await invoke({ op: 'status' })).value.usage.supported, false);
  assert.equal((await invoke({ op: 'usage' })).ok, false);
  assert.equal(probes, 3);
  assert.equal(timers.size, 0);
});

test('OAuth login namespace survives renewal/restart, not another login, an in-flight change, logout or a legacy grant', async t => {
  const { open, file, timers } = await environment(t);
  let record, writes = 0, renewals = 0, gate, label = 'First';
  const service = { readRecord: async () => record, deleteRecord: async () => { record = undefined; },
    modifyRecord: async (_key, change) => { writes++; record = await change(record) ?? record; return record; } };
  const grants = oauthGrants(() => service, async saved => { renewals++; return { ...saved, accessToken: 'fixture-renewed-token', expiresAt: NOW + 3_600_000 }; });
  const grant = { version: 1, method: 'social', profileArn: 'arn:aws:codewhisperer:us-east-1:000000000000:profile/FIXTURE',
    accessToken: 'fixture-access-token', refreshToken: 'fixture-refresh-token', expiresAt: NOW + 3_600_000 };
  const config = { mode: 'oauth' };
  const opts = { config, readOAuth: grants.auth, readOAuthScope: grants.scope,
    deps: { usageSession: async () => gate ? gate.promise : quota(label), discoverSession: async () => rows(`model-${label.toLowerCase()}`) } };
  const first = open(opts); await first.c.ready;
  assert.equal(first.c.oauthConnected(), false);
  assert.equal((await first.invoke({ op: 'status' })).value.usage.nextRefreshAt, null);
  assert.equal(timers.size, 0);
  await grants.save(grant); await first.c.updateOAuth();
  const scopeA = await grants.scope();
  assert.ok(scopeA);
  await Promise.all([first.invoke({ op: 'usage' }), first.invoke({ op: 'refresh' })]);
  const onDisk = await readFile(file, 'utf8');
  assert.ok(onDisk.includes('First'));
  assert.ok(!onDisk.includes(scopeA));
  assert.doesNotMatch(onDisk, /fixture-access|fixture-refresh|profile\/FIXTURE/);
  record.payload.expiresAt = NOW;
  await grants.auth();
  assert.equal(renewals, 1);
  assert.equal(await grants.scope(), scopeA);
  await first.c.updateOAuth({ event: true });
  assert.equal(first.usage().plan, 'First');
  first.c.dispose();
  let available = false;
  const late = open({ ...opts, readOAuthScope: async () => {
    if (!available) throw new Error('not ready');
    return grants.scope();
  } });
  await late.c.ready;
  assert.equal(late.usage().at, null);
  available = true;
  assert.equal(await late.c.updateOAuth(), true);
  assert.equal(late.usage().plan, 'First', 'late service restores the persisted snapshot');
  available = false;
  assert.equal(await late.c.updateOAuth({ event: true }), false);
  assert.equal(late.c.oauthConnected(), true);
  assert.equal(late.usage().plan, 'First', 'read errors do not invalidate an established namespace');
  await late.store.whenIdle();
  assert.ok((await readFile(file, 'utf8')).includes('First'));
  late.c.dispose();
  timers.advance(119_999);
  // Real adapter entry points may be called before the local credential namespace and disk load finish.
  const second = open(opts);
  const [models] = await Promise.all([second.adapter.listModels(), second.adapter.prepareCall('kiro-native', 'model-first')]);
  assert.equal(models[0].id, 'model-first');
  assert.equal(second.usage().plan, 'First');
  assert.equal(timers.at, NOW + 120_000, 'reopen must not extend the observation by another interval');
  gate = defer(); const responseA = second.c.refreshUsage(second.c.snapshot()); await flush();
  await grants.save(grant); label = 'Next';
  assert.notEqual(await grants.scope(), scopeA, 'another login, even with the same profileArn, has a different namespace');
  const changed = second.c.updateOAuth({ event: true });
  assert.equal(second.usage().plan, undefined, 'never expose the old account during the local scope check');
  await changed;
  const previous = gate; gate = undefined;
  assert.equal(second.usage().plan, undefined);
  assert.equal((await second.invoke({ op: 'usage' })).value.usage.plan, 'Next');
  previous.resolve(quota('Late A'));
  await assert.rejects(responseA, e => e.code === 'ABORTED');
  assert.equal(second.usage().plan, 'Next');
  await grants.forget(); await second.c.updateOAuth({ event: true });
  assert.equal(second.c.oauthConnected(), false);
  assert.equal(second.usage().at, null); assert.equal(timers.size, 0);
  assert.equal((await second.invoke({ op: 'usage' })).ok, false);
  await second.store.whenIdle();
  assert.doesNotMatch(await readFile(file, 'utf8'), /First|Next|Late A|model-first/);
  record = { kind: 'grant', payload: grant };
  const before = writes;
  await second.c.updateOAuth({ event: true });
  assert.equal(await grants.scope(), '');
  await second.invoke({ op: 'usage' });
  const legacyRestart = open(opts); await legacyRestart.c.ready;
  assert.equal(legacyRestart.usage().plan, undefined);
  assert.equal(writes, before, 'legacy grants are not rewritten just to display a balance');
});
