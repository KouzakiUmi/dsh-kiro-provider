import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { LlmRuntime } from '@deepseek-ai/dsh-llm';
import * as plugin from '../lib/index.mjs';
import { parseRequest, readSettingsReply } from '../lib/remote.mjs';
import { createController, snapshotValidators } from '../lib/controller.mjs';
import { createInvoker } from '../lib/service.mjs';
import { createStore } from '../lib/store.mjs';

const tempState = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-kiro-host-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'state.json');
};

const view = overrides => ({
  mode: 'direct', keyRef: 'KIRO_API_KEY', region: 'us-east-1', oauthConnected: false,
  models: [{ id: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5', enabled: true, efforts: ['low', 'max'], contextWindow: 200000, creditRate: 1.3 }],
  catalogAt: 1700000000000, catalogSource: 'disk',
  usage: { supported: true, plan: 'Kiro Pro', windows: [{ kind: 'plan', name: 'Credits', used: 10, limit: 100, percent: 10 }], at: 1700000000000 },
  modelDefaults: [{ id: 'claude-sonnet-5.5', effort: 'max' }],
  advanced: { quotaRefreshSeconds: 60, streamIdleTimeoutMs: 180000, maxRequestImageBytes: 10000000, maxRetries: 3, autoOpenBrowser: true },
  ...overrides,
});

test('target DSH core registers the independent provider and removes it on unload', async t => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(LlmRuntime);
  await root.plugin(ctx => { ctx.provide('credentials'); ctx.set('credentials', {
    readRecord: async () => undefined, describeRecord: async () => ({ configured: false }),
    modifyRecord: async () => assert.fail('missing credentials should not write'),
  }); });
  const installed = root.plugin(plugin, { statePath: await tempState(t) });
  await installed;
  assert.deepEqual(await root.llm.listProviders(), [{ id: 'kiro-native', name: 'Kiro Provider' }]);
  // 重试交给宿主 dsh-llm-retry 整步执行：注册即广告默认 3 次与瞬时失败码集合。
  const policy = root.llm.providerRetryPolicy('kiro-native');
  assert.equal(policy.maxRetries, 3);
  assert.deepEqual([...policy.retryableCodes].sort(), ['EMPTY_RESPONSE', 'INVALID_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']);
  const service = root.get('kiroProvider');
  const result = await service.invoke({ op: 'status' });
  assert.equal(result.ok, true);
  assert.equal(result.value.mode, 'oauth');
  assert.deepEqual(result.value.models, []);
  assert.equal(result.value.catalogSource, 'none');
  assert.equal(result.value.catalogAt, null);
  // The browser sees the RemoteResult envelope outside the Host result.
  const status = readSettingsReply({ ok: true, value: result }, 'status');
  assert.equal(status.keyRef, 'KIRO_API_KEY');
  assert.deepEqual(status.models, []);
  assert.deepEqual(status.modelDefaults, []);
  const refresh = await service.invoke({ op: 'refresh' });
  assert.throws(() => readSettingsReply({ ok: true, value: refresh }, 'refresh'), /浏览器登录/);
  await installed.dispose();
  assert.deepEqual(await root.llm.listProviders(), []);
  assert.equal(root.get('kiroProvider'), undefined);
});

test('settings responses validate the full view and distinguish connection checks', () => {
  const wrap = value => ({ ok: true, value: { ok: true, value } });
  assert.throws(() => readSettingsReply(wrap({ mode: 'direct', keyRef: 'KIRO_API_KEY', region: 'us-east-1', oauthConnected: false }), 'status'), /设置数据不完整/);
  assert.deepEqual(readSettingsReply(wrap(view()), 'status').models[0].creditRate, 1.3);
  assert.deepEqual(readSettingsReply(wrap(view()), 'refresh').usage.plan, 'Kiro Pro');
  assert.throws(() => readSettingsReply(wrap(view({ catalogSource: 'cloud' })), 'status'), /设置数据不完整/);
  assert.throws(() => readSettingsReply(wrap(view({ usage: { supported: 'yes' } })), 'status'), /设置数据不完整/);
  assert.throws(() => readSettingsReply(wrap(view({ modelDefaults: [{ id: 'm', effort: 'ultra' }] })), 'status'), /设置数据不完整/);
  assert.throws(() => readSettingsReply(wrap(view({ modelDefaults: [{ id: 'm', contextTier: 'ultra' }] })), 'status'), /设置数据不完整/);
  assert.throws(() => readSettingsReply(wrap(view({ models: [{ id: 'm', name: 'M', enabled: true, creditRate: -1 }] })), 'status'), /设置数据不完整/);
  const detected = { mode: 'direct', cliVersion: null, modelCount: 2 };
  assert.deepEqual(readSettingsReply(wrap(detected), 'detect'), detected);
  assert.throws(() => readSettingsReply({ ok: false }, 'status'), /无法连接/);
});

test('reasoning summary RPC distinguishes omission/clear and validates reported capabilities and defaults', () => {
  const req = { op: 'modelSettings', id: 'kiro-ergo' };
  for (const summary of ['', 'auto', 'concise', 'detailed']) {
    assert.deepEqual(parseRequest({ ...req, summary }), { ...req, summary });
  }
  assert.deepEqual(parseRequest(req), req);
  for (const summary of [null, false, 0, [], {}, 'low', 'brief', 'AUTO']) assert.throws(() => parseRequest({ ...req, summary }));
  assert.deepEqual(parseRequest({ op: 'modelContext', id: req.id, contextTier: '', summary: 'auto' }), { op: 'modelContext', id: req.id, contextTier: '' });

  const wire = (mode, reasoningSummaries, summary, id = req.id) => readSettingsReply({ ok: true, value: { ok: true, value: view({ mode,
    models: [{ id: req.id, name: 'Ergo', enabled: true, efforts: [], ...(reasoningSummaries !== undefined ? { reasoningSummaries } : {}) }],
    modelDefaults: summary !== undefined ? [{ id, summary }] : [] }) } }, 'status');
  for (const mode of ['direct', 'session', 'oauth']) {
    assert.equal(wire(mode, ['detailed'], 'detailed').modelDefaults[0].summary, 'detailed');
    assert.deepEqual(wire(mode, ['auto'], undefined).modelDefaults, []);
  }
  for (const mode of ['managed', 'key', 'local']) assert.throws(() => wire(mode, ['auto'], 'auto'), /设置数据不完整/);
  for (const choices of ['auto', {}, ['auto', 'unknown']]) assert.throws(() => wire('oauth', choices, undefined), /设置数据不完整/);
  for (const choices of [undefined, [], ['detailed']]) assert.throws(() => wire('oauth', choices, 'auto'), /设置数据不完整/);
  for (const bad of [null, '', 'low']) assert.throws(() => wire('oauth', ['auto'], bad), /设置数据不完整/);
  assert.throws(() => wire('oauth', ['auto'], 'auto', 'other-model'), /设置数据不完整/);
});

test('usage wire accepts incomplete measurements without manufacturing percentages', () => {
  const wire = (rows, extras = {}) => readSettingsReply({ ok: true, value: { ok: true,
    value: view({ mode: 'managed', usage: { supported: true, manualOnly: true, partial: true, at: 1, windows: rows, ...extras } }) } }, 'usage').usage;
  const row = { kind: 'plan', name: 'Credits', resourceType: 'CREDIT', unit: 'credits', limit: 0 };
  assert.equal(wire([row]).windows[0].limit, 0);
  assert.equal(wire([{ ...row, limit: 99, totalUsed: 25 }]).windows[0].used, undefined);
  assert.equal(wire([], { resetDate: '2027-04-01' }).resetDate, '2027-04-01');
  assert.throws(() => wire([{ ...row, percent: 0 }]));
  assert.throws(() => wire([{ ...row, used: 3, totalUsed: 3 }]));
  assert.throws(() => wire([{ ...row, expiresAt: 'not a date' }]));
});

test('request parsing covers usage and per-model settings within bounds', () => {
  assert.deepEqual(parseRequest({ op: 'usage' }), { op: 'usage' });
  assert.deepEqual(parseRequest({ op: 'recommend' }), { op: 'recommend' });
  assert.deepEqual(parseRequest({ op: 'modelSettings', id: 'claude-sonnet-5.5', effort: 'high', maxTokens: 4096 }),
    { op: 'modelSettings', id: 'claude-sonnet-5.5', effort: 'high', maxTokens: 4096 });
  assert.deepEqual(parseRequest({ op: 'modelSettings', id: 'm' }), { op: 'modelSettings', id: 'm' });
  assert.deepEqual(parseRequest({ op: 'modelSettings', id: 'm', contextTier: 'extended' }),
    { op: 'modelSettings', id: 'm', contextTier: 'extended' });
  assert.throws(() => parseRequest({ op: 'modelSettings', id: 'm', effort: 'ultra' }));
  assert.throws(() => parseRequest({ op: 'modelSettings', id: 'm', contextTier: 'ultra' }));
  assert.deepEqual(parseRequest({ op: 'modelContext', id: 'm', contextTier: 'standard' }), { op: 'modelContext', id: 'm', contextTier: 'standard' });
  assert.deepEqual(parseRequest({ op: 'modelContext', id: 'm', contextTier: '' }), { op: 'modelContext', id: 'm', contextTier: '' });
  assert.throws(() => parseRequest({ op: 'modelContext', id: 'm', contextTier: 'ultra' }));
  assert.throws(() => parseRequest({ op: 'modelContext', id: 'm' }));
  assert.throws(() => parseRequest({ op: 'modelSettings', id: 'm', maxTokens: 2_000_000 }));
  assert.throws(() => parseRequest({ op: 'modelSettings', id: '--bad' }));
  assert.deepEqual(parseRequest({ op: 'advanced', autoOpenBrowser: true, quotaRefreshSeconds: 120, streamIdleTimeoutMs: 240000, maxRequestImageBytes: 5000000, maxRetries: 2 }),
    { op: 'advanced', autoOpenBrowser: true, quotaRefreshSeconds: 120, streamIdleTimeoutMs: 240000, maxRequestImageBytes: 5000000, maxRetries: 2 });
  assert.deepEqual(parseRequest({ op: 'advanced', autoOpenBrowser: true, quotaRefreshSeconds: 60, streamIdleTimeoutMs: 180000, maxRequestImageBytes: 10000000, maxRetries: 0 }).maxRetries, 0);
  assert.throws(() => parseRequest({ op: 'advanced', autoOpenBrowser: true, quotaRefreshSeconds: 1, streamIdleTimeoutMs: 240000, maxRequestImageBytes: 5000000, maxRetries: 3 }));
  assert.throws(() => parseRequest({ op: 'advanced', autoOpenBrowser: true, quotaRefreshSeconds: 60, streamIdleTimeoutMs: 180000, maxRequestImageBytes: 10000000, maxRetries: 6 }));
  assert.throws(() => parseRequest({ op: 'advanced', quotaRefreshSeconds: 60, streamIdleTimeoutMs: 240000, maxRequestImageBytes: 5000000, maxRetries: 3 }));
  assert.throws(() => readSettingsReply({ ok: true, value: { ok: true, value: view({ advanced: { quotaRefreshSeconds: 60 } }) } }, 'status'), /设置数据不完整/);
});

test('service model/recommend/modelSettings ops write the override arrays correctly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-kiro-svc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore({ file: join(dir, 'state.json'), validate: (kind, value) => snapshotValidators[kind]?.(value) });
  let config = { mode: 'local', cliPath: '', keyRef: 'KIRO_API_KEY', disabledModels: [], enabledModels: [], modelDefaults: [],
    quotaRefreshSeconds: 60, streamIdleTimeoutMs: 180000, maxRequestImageBytes: 10000000, maxRetries: 3, autoOpenBrowser: true };
  const catalog = [{ id: 'claude-sonnet-4.5', reasoning_efforts: ['low', 'max'] }, { id: 'claude-sonnet-5.5', reasoning_efforts: ['low', 'max'] }];
  const controller = createController({ root: dir, store, settings: () => config, readKey: async () => undefined, deps: {
    resolve: async () => 'fake-binary', options: async () => ({ env: {} }), check: async () => {}, version: async () => '3.5.0',
    run: async () => ({ code: 0, stdout: JSON.stringify(catalog) }),
  } });
  const invoke = createInvoker({ controller, oauth: { pending: () => false }, grants: { connected: async () => false },
    edit: async fn => { config = fn(config); }, modelsChanged: () => {}, notifyModels: () => { notified += 1; }, canEdit: () => true });
  let notified = 0;
  await controller.ready;
  assert.equal((await invoke({ op: 'refresh' })).ok, true);
  // 开启旧版 → 写入 enabledModels，与 disabledModels 互斥。
  assert.equal((await invoke({ op: 'model', id: 'claude-sonnet-4.5', enabled: true })).ok, true);
  assert.deepEqual(config.enabledModels, ['claude-sonnet-4.5']);
  assert.deepEqual(config.disabledModels, []);
  assert.equal((await invoke({ op: 'model', id: 'claude-sonnet-4.5', enabled: false })).ok, true);
  assert.deepEqual(config.enabledModels, []);
  assert.deepEqual(config.disabledModels, ['claude-sonnet-4.5']);
  // 恢复推荐 → 清空两数组。
  assert.equal((await invoke({ op: 'recommend' })).ok, true);
  assert.deepEqual(config.enabledModels, []);
  assert.deepEqual(config.disabledModels, []);
  // 模型默认设置按目录校验后写入；上下文档位写入并通知选择器刷新。
  assert.equal((await invoke({ op: 'modelSettings', id: 'claude-sonnet-5.5', effort: 'max', maxTokens: 0 })).ok, true);
  assert.deepEqual(config.modelDefaults, [{ id: 'claude-sonnet-5.5', effort: 'max' }]);
  assert.equal((await invoke({ op: 'modelSettings', id: 'claude-sonnet-5.5', effort: 'max', maxTokens: 0, contextTier: 'extended' })).ok, true);
  assert.deepEqual(config.modelDefaults, [{ id: 'claude-sonnet-5.5', effort: 'max', contextTier: 'extended' }]);
  assert.equal(notified, 5); // model ×2 + recommend + modelSettings ×2
  assert.equal((await invoke({ op: 'modelSettings', id: 'claude-sonnet-5.5', effort: 'xhigh', maxTokens: 0 })).ok, false);
  // modelContext 字段级合并：只动 contextTier，保留配置中已有的 effort/maxTokens。
  assert.equal((await invoke({ op: 'modelContext', id: 'claude-sonnet-5.5', contextTier: 'standard' })).ok, true);
  assert.deepEqual(config.modelDefaults, [{ id: 'claude-sonnet-5.5', effort: 'max', contextTier: 'standard' }]);
  assert.equal((await invoke({ op: 'modelContext', id: 'claude-sonnet-5.5', contextTier: '' })).ok, true);
  assert.deepEqual(config.modelDefaults, [{ id: 'claude-sonnet-5.5', effort: 'max' }]);
  controller.dispose();
  store.dispose();
});

test('model default writes preserve untouched fields, strip lost summary support and recheck SWR at commit', async t => {
  const file = await tempState(t);
  const store = createStore({ file, validate: (kind, value) => snapshotValidators[kind]?.(value) });
  const id = 'kiro-ergo', other = { id: 'other', contextTier: 'standard' };
  const model = { id, name: 'Ergo', efforts: ['low', 'high'], maxTokenRange: { min: 1, max: 8192 }, reasoningSummaries: ['auto', 'concise'] };
  let rows = [model], config = { mode: 'direct', region: 'us-east-1', keyRef: 'KIRO_API_KEY', disabledModels: [],
    modelDefaults: [other, { id, effort: 'high', maxTokens: 4096, contextTier: 'standard', summary: 'invalid' }] };
  const c = createController({ root: '', store, settings: () => config, readKey: async () => 'ksk_fixture_only', deps: {
    discoverDirect: async () => rows,
    resolve: async () => 'fake', options: async () => ({ env: {} }), version: async () => '3.5.0', check: async () => {},
    run: async () => ({ code: 0, stdout: JSON.stringify([model]) }),
  } });
  t.after(async () => { c.dispose(); store.dispose(); await store.whenIdle(); });
  let beforeEdit;
  const invoke = createInvoker({ controller: c, edit: async fn => { await beforeEdit?.(); config = fn(config); } });
  const write = args => invoke({ op: 'modelSettings', id, ...args });
  const context = contextTier => invoke({ op: 'modelContext', id, contextTier });
  const published = () => c.status(c.snapshot()).modelDefaults.find(d => d.id === id);
  const stored = () => config.modelDefaults.find(d => d.id === id);
  assert.equal((await invoke({ op: 'refresh' })).ok, true);
  assert.equal(Object.hasOwn(published(), 'summary'), false); // 不回显配置中的非法值。
  assert.equal((await write({ summary: 'detailed' })).ok, false); // 合法 enum，但此行未公布。
  assert.equal((await write({ summary: 'concise' })).ok, true);
  assert.deepEqual(stored(), { id, effort: 'high', maxTokens: 4096, contextTier: 'standard', summary: 'concise' });
  assert.equal((await write({ effort: 'low', maxTokens: 2048, contextTier: 'extended' })).ok, true); // 四参旧客户端。
  assert.equal(stored().summary, 'concise');
  assert.equal((await context('')).ok, true);
  assert.deepEqual(stored(), { id, effort: 'low', maxTokens: 2048, summary: 'concise' });

  // 等待 Config Editor 时另一处写了摘要。药丸字段合并必须使用那次更新后的配置。
  beforeEdit = () => { config = { ...config, modelDefaults: [other, { ...stored(), summary: 'auto' }] }; };
  assert.equal((await context('standard')).ok, true);
  assert.equal(stored().summary, 'auto');
  beforeEdit = async () => { rows = [{ ...model, reasoningSummaries: ['concise'] }]; await c.refresh(c.snapshot(), { force: true }); };
  assert.equal((await write({ summary: 'auto' })).ok, false); // 不把先前 ensure 的旧目录当作当前依据。
  beforeEdit = undefined;
  assert.equal(Object.hasOwn(published(), 'summary'), false);
  assert.equal(stored().summary, 'auto'); // status 不得改写配置。
  assert.equal((await context('extended')).ok, true);
  assert.deepEqual(stored(), { id, effort: 'low', maxTokens: 2048, contextTier: 'extended' }); // 只清 stale 摘要。

  rows = [{ id, name: 'Ergo', efforts: [], reasoningSummaries: ['auto'] }];
  await c.refresh(c.snapshot(), { force: true });
  assert.equal((await write({ effort: '', maxTokens: 0, contextTier: '', summary: 'auto' })).ok, true);
  assert.deepEqual(stored(), { id, summary: 'auto' }); // 无 effort 和 max token 范围也可只设摘要。
  assert.equal((await write({ summary: '' })).ok, true);
  assert.deepEqual(config.modelDefaults, [other]);
  assert.equal((await write({ summary: 'auto' })).ok, true);
  config = { ...config, mode: 'local' }; // 未切换回直连前，同 ID 也不能投影或写入摘要。
  assert.equal(published(), undefined);
  assert.equal((await invoke({ op: 'refresh' })).ok, true);
  assert.equal((await write({ summary: 'auto' })).ok, false);
  assert.equal((await context('')).ok, true);
  assert.deepEqual(config.modelDefaults, [other]);
  c.dispose(); store.dispose(); await store.whenIdle();
});

test('alpha.2 gateway configuration migrates to direct mode without contacting a loopback URL', async t => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(LlmRuntime);
  const before = globalThis.fetch;
  const seen = [];
  t.mock.method(globalThis, 'fetch', (...args) => { seen.push(args[0]); return before(...args); });
  await root.plugin(plugin, { mode: 'gateway', gatewayOrigin: 'http://127.0.0.1:3425', statePath: await tempState(t) });
  const service = root.get('kiroProvider');
  assert.equal((await service.invoke({ op: 'status' })).value.mode, 'direct');
  const refresh = await service.invoke({ op: 'refresh' });
  assert.equal(refresh.ok, false);
  assert.match(refresh.error.message, /API Key/);
  assert.deepEqual(seen, []);
});
