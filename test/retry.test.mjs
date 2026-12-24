import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { LlmRuntime } from '@deepseek-ai/dsh-llm';
import { KiroProblem } from '../src/cli.mjs';
import { createController, snapshotValidators } from '../src/controller.mjs';
import { createStore } from '../src/store.mjs';
import { MODEL_REQUEST_TIMEOUT_MS, directModelCatalog, kiroFailure, openDirectStream, retryAfterMsOf } from '../src/direct-http.mjs';
import { messagesResponse } from '../src/direct-stream.mjs';
import { directFetch } from '../src/direct.mjs';
import { RETRYABLE_CODES, retryPolicyFor } from '../src/retry.mjs';
import * as plugin from '../src/index.mjs';

const collect = async iterable => { const rows = []; for await (const row of iterable) rows.push(row); return rows; };

// ---- 策略真源：宿主 dsh-llm-retry 按 providerRetryPolicy 整步重试 ----

test('retryPolicyFor advertises the transient codes, plugin backoff and advanced budget', () => {
  const policy = retryPolicyFor(2, 'kiro-native');
  assert.equal(policy.mode, 'normal');
  assert.equal(policy.maxRetries, 2);
  assert.deepEqual([...policy.retryableCodes].sort(), [...RETRYABLE_CODES].sort());
  assert.equal(policy.initialDelayMs, 1000);
  assert.equal(policy.maxDelayMs, 300_000);
  assert.equal(policy.jitterRatio, 0.2);
  // 缺省与 ADVANCED_BOUNDS 一致（3），显式 0 关闭；非法值回落默认而不是静默关闭。
  assert.equal(retryPolicyFor(undefined, 'kiro-native').maxRetries, 3);
  assert.equal(retryPolicyFor(0, 'kiro-native').maxRetries, 0);
  assert.equal(retryPolicyFor(-1, 'kiro-native').maxRetries, 3);
  assert.equal(retryPolicyFor(1.5, 'kiro-native').maxRetries, 3);
  assert.deepEqual([...RETRYABLE_CODES].sort(), ['EMPTY_RESPONSE', 'INVALID_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']);
});

test('Smithy server-side error frames classify as retryable SERVER, not a permanent rejection', () => {
  for (const detail of ['internalServerException', 'InternalServerException', 'serviceUnavailableError', 'ServiceUnavailableException']) {
    assert.equal(kiroFailure(0, detail).code, 'SERVER', detail);
  }
  assert.equal(kiroFailure(0, 'validationError').code, 'INVALID_RESPONSE');
});

test('HTTP throttling and server failures carry Retry-After facts within the CLI 300s cap', async () => {
  const cases = [
    { status: 429, headers: { 'x-amzn-kiro-ratelimit-retry-after': '42000' }, body: '{}', code: 'RATE_LIMIT', ms: 42_000 },
    { status: 429, headers: { 'x-amzn-kiro-ratelimit-retry-after': '42000', 'retry-after': '2' }, body: JSON.stringify({ retryAfterMilliseconds: 60_000 }), code: 'RATE_LIMIT', ms: 42_000 },
    { status: 429, headers: {}, body: JSON.stringify({ reason: 'USER_REQUEST_RATE_EXCEEDED', retryAfterMilliseconds: 60_000 }), code: 'RATE_LIMIT', ms: 60_000 },
    { status: 429, headers: { 'retry-after': '7' }, body: '{}', code: 'RATE_LIMIT', ms: 7_000 },
    { status: 429, headers: { 'x-amzn-kiro-ratelimit-retry-after': '999999' }, body: '{}', code: 'RATE_LIMIT', ms: 300_000 },
    { status: 503, headers: { 'retry-after': '5' }, body: '{}', code: 'SERVER', ms: 5_000 },
  ];
  for (const c of cases) {
    await assert.rejects(openDirectStream({ token: 'ksk_fixture_only', region: 'us-east-1', wire: {},
      fetcher: async () => new Response(c.body, { status: c.status, headers: c.headers }) }), error => {
      assert.equal(error.code, c.code);
      assert.equal(error.status, c.status);
      assert.equal(error.retryAfterMs, c.ms);
      return true;
    });
  }
  assert.equal(retryAfterMsOf(new Headers({ 'retry-after': 'not-a-date' })), undefined);
  assert.equal(retryAfterMsOf(new Headers({ 'retry-after': '0' })), undefined);
  const future = retryAfterMsOf(new Headers({ 'retry-after': new Date(Date.now() + 60_000).toUTCString() }));
  assert.ok(future >= 58_000 && future <= 61_000, `HTTP-date retry-after parsed as ${future}`);
});

test('model request header timeout matches the CLI five-minute default', () => {
  assert.equal(MODEL_REQUEST_TIMEOUT_MS, 300_000);
});

test('a model request may wait past the old 35s deadline until the CLI five-minute limit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let aborted = 0;
  const pending = openDirectStream({ token: 'ksk_fixture_only', region: 'us-east-1', wire: {},
    fetcher: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        aborted++;
        reject(init.signal.reason ?? new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    }) });
  pending.catch(() => {});
  t.mock.timers.tick(36_000);
  await Promise.resolve();
  assert.equal(aborted, 0, 'the old 35s deadline must not abort a slow response');
  t.mock.timers.tick(MODEL_REQUEST_TIMEOUT_MS - 36_000 - 1);
  await Promise.resolve();
  assert.equal(aborted, 0);
  t.mock.timers.tick(1);
  await assert.rejects(pending, { code: 'TIMEOUT' });
  assert.equal(aborted, 1);
});

test('a throttling stream error frame carries retryAfterMilliseconds without exposing upstream text', async () => {
  const secret = 'PRIVATE_UPSTREAM_DIAGNOSTIC';
  const frame = awsFrame('throttlingError', { message: secret, reason: 'USER_REQUEST_RATE_EXCEEDED', retryAfterMilliseconds: 15_000 });
  const reply = messagesResponse(eventStreamResponse([frame]).body, { id: wireRow.id }, new Map());
  await assert.rejects(reply.text(), error => {
    assert.equal(error.code, 'RATE_LIMIT');
    assert.equal(error.retryAfterMs, 15_000);
    assert.doesNotMatch(error.message, /PRIVATE_UPSTREAM/);
    return true;
  });
});

// ---- 传输分类：断线残帧与损坏工具参数都是可重试 INVALID_RESPONSE ----

function awsFrame(kind, payload) {
  const fields = { ':message-type': 'event', ':event-type': kind };
  const field = (name, value) => Buffer.concat([Buffer.of(Buffer.byteLength(name)), Buffer.from(name), Buffer.of(7, 0, Buffer.byteLength(value)), Buffer.from(value)]);
  const headers = Buffer.concat(Object.entries(fields).map(([key, value]) => field(key, value)));
  const json = Buffer.from(JSON.stringify(payload));
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(16 + headers.length + json.length, 0);
  prelude.writeUInt32BE(headers.length, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
  const unsigned = Buffer.concat([prelude, headers, json]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(unsigned));
  return Buffer.concat([unsigned, crc]);
}

const wireRow = { id: 'claude-sonnet-5.5', contextWindow: 1_000_000, maxTokens: 64_000, inputModalities: ['text'], efforts: [] };
const wireRequest = () => new Request('https://dsh-kiro-adapter.invalid/v1/messages', { method: 'POST',
  body: JSON.stringify({ model: 'claude-sonnet-5.5', messages: [{ role: 'user', content: 'Hi' }],
    tools: [{ name: 'lookup', description: 'lookup', input_schema: { type: 'object', properties: {} } }] }) });
const eventStreamResponse = frames => new Response(new ReadableStream({ start(controller) {
  for (const frame of frames) controller.enqueue(frame); controller.close();
} }), { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
const sseResponse = events => new Response(new ReadableStream({ start(controller) {
  const encoder = new TextEncoder();
  for (const event of events) controller.enqueue(encoder.encode(`data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`));
  controller.close();
} }), { headers: { 'content-type': 'text/event-stream' } });
const successFrames = () => [awsFrame('assistantResponseEvent', { content: 'ok' }), awsFrame('metadataEvent', { stopReason: 'END_TURN' })];

test('a truncated CreateResponse SSE stream is a retryable INVALID_RESPONSE failure', async () => {
  let failure;
  const fetcher = async () => sseResponse([{ type: 'response.output_text.delta', delta: 'ok' }]);
  const response = await directFetch({ row: wireRow, credential: async () => ({ region: 'us-east-1', token: 'ksk_fixture_only' }), fetcher,
    onFailure: error => { failure = error; } })(wireRequest());
  await assert.rejects(response.text(), { code: 'INVALID_RESPONSE' });
  assert.equal(failure?.code, 'INVALID_RESPONSE');
  assert.ok(RETRYABLE_CODES.includes(failure.code));
});

test('corrupted tool arguments at normal completion are retryable, even after reasoning was streamed', async () => {
  let failure;
  const fetcher = async () => sseResponse([
    { type: 'response.reasoning_text.delta', delta: 'thinking…' },
    { type: 'response.output_item.added', item: { type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '' } },
    { type: 'response.function_call_arguments.delta', delta: '{"term":' },
    { type: 'response.completed', response: { status: 'completed', usage: {} } },
  ]);
  const response = await directFetch({ row: wireRow, credential: async () => ({ region: 'us-east-1', token: 'ksk_fixture_only' }), fetcher,
    onFailure: error => { failure = error; } })(wireRequest());
  await assert.rejects(response.text(), { code: 'INVALID_RESPONSE' });
  assert.equal(failure?.code, 'INVALID_RESPONSE');
  assert.ok(RETRYABLE_CODES.includes(failure.code));
});

test('an account without the CreateResponse route falls back to the legacy event stream', async () => {
  const urls = [];
  const fetcher = async (url) => {
    urls.push(String(url));
    if (urls.length === 1) return Response.json({ message: 'Not Found' }, { status: 404 });
    return eventStreamResponse([awsFrame('assistantResponseEvent', { content: 'legacy' }), awsFrame('metadataEvent', { stopReason: 'END_TURN' })]);
  };
  const response = await directFetch({ row: wireRow, credential: async () => ({ region: 'us-east-1', token: 'ksk_fixture_only' }), fetcher })(wireRequest());
  assert.match(await response.text(), /legacy/);
  assert.deepEqual(urls, ['https://runtime.us-east-1.kiro.dev/v1/responses', 'https://runtime.us-east-1.kiro.dev/generateAssistantResponse']);
});

test('HTTP 401 forces one OAuth refresh and replays the same request', async () => {
  const tokens = [];
  let refreshes = 0;
  const fetcher = async (_url, init) => {
    tokens.push(init.headers.authorization);
    if (tokens.length === 1) return Response.json({ message: 'token expired' }, { status: 401 });
    return sseResponse([
      { type: 'response.output_text.delta', delta: 'renewed' },
      { type: 'response.completed', response: { status: 'completed', usage: {} } },
    ]);
  };
  const resolved = { region: 'us-east-1', auth: { token: 'old-token', profileArn: 'arn:aws:codewhisperer:us-east-1:000000000000:profile/fixture' } };
  const response = await directFetch({ row: wireRow, tuning: {},
    credential: async () => resolved,
    refreshCredential: async () => { refreshes++; return { ...resolved, auth: { ...resolved.auth, token: 'new-token' } }; },
    fetcher })(wireRequest());
  assert.match(await response.text(), /renewed/);
  assert.equal(refreshes, 1);
  assert.deepEqual(tokens, ['Bearer old-token', 'Bearer new-token']);
});

// ---- 集成：直连流不再插件内重试，失败原样交给宿主扩展点 ----

async function directEnvironment(t, settings) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-retry-gap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createStore({ file: join(root, 'state.json'), validate: (kind, value) => snapshotValidators[kind]?.(value) });
  const rows = directModelCatalog([{ models: [{ modelId: 'claude-sonnet-5.5', tokenLimits: { maxInputTokens: 1_000_000, maxOutputTokens: 64_000 }, supportedInputTypes: ['TEXT'] }] }]);
  const c = createController({ root, store, settings: () => settings, readKey: async () => 'ksk_fixture_only', deps: { discoverDirect: async () => rows } });
  t.after(() => c.dispose());
  const { adapterFor } = await import('../src/llm-adapter.mjs');
  await c.ready;
  await c.refresh(c.snapshot());
  return { c, adapter: adapterFor(c, { get: () => undefined }) };
}

const directSettings = { mode: 'direct', region: 'us-east-1', cliPath: '', keyRef: 'KIRO_API_KEY', disabledModels: [], enabledModels: [], modelDefaults: [] };
const streamRequest = { provider: 'kiro-native', model: 'claude-sonnet-5.5', messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] };

test('a failed attempt surfaces once with its retryable code; the host owns re-dispatch', async t => {
  const { adapter } = await directEnvironment(t, directSettings);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    throw new TypeError('fetch failed');
  });
  const chunks = await collect(adapter.stream(streamRequest));
  assert.equal(calls, 1, 'no plugin-internal retry: the host step retry re-dispatches instead');
  const finish = chunks.at(-1);
  assert.equal(finish.type, 'finish');
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, 'TRANSPORT');
  assert.ok(retryPolicyFor(undefined, 'kiro-native').retryableCodes.includes(finish.reason.failure.code));
});

test('a throttled direct attempt forwards providerRetryAfterMs to the host retry policy', async t => {
  const { adapter } = await directEnvironment(t, directSettings);
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ message: 'Too many requests', reason: 'USER_REQUEST_RATE_EXCEEDED' }), {
    status: 429, headers: { 'content-type': 'application/json', 'x-amzn-kiro-ratelimit-retry-after': '45000' } }));
  const chunks = await collect(adapter.stream(streamRequest));
  const finish = chunks.at(-1);
  assert.equal(finish.type, 'finish');
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, 'RATE_LIMIT');
  assert.equal(finish.reason.failure.status, 429);
  assert.equal(finish.reason.failure.providerRetryAfterMs, 45_000);
});

test('reasoning already streamed then an undeclared tool call: prefix and tool call pass to the host', async t => {
  const { adapter } = await directEnvironment(t, directSettings);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return sseResponse([
      { type: 'response.reasoning_text.delta', delta: 'let me think' },
      { type: 'response.output_item.added', item: { type: 'function_call', call_id: 'c1', name: 'not_declared', arguments: '' } },
      { type: 'response.function_call_arguments.delta', delta: '{}' },
      { type: 'response.completed', response: { status: 'completed', usage: {} } },
    ]);
  });
  const chunks = await collect(adapter.stream(streamRequest));
  assert.equal(calls, 1);
  // 推理块完整透传；未声明工具交给宿主工具层按 UNKNOWN_TOOL 结算，不再中断整轮。
  assert.equal(chunks.find(chunk => chunk.type === 'reasoning-delta')?.text, 'let me think');
  const toolStart = chunks.find(chunk => chunk.type === 'block-start' && chunk.blockType === 'tool-call');
  assert.ok(toolStart);
  assert.equal(chunks.at(-1).type, 'finish');
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls');
});

test('a transport-uncaptured SDK failure keeps its own retryable code (pi-ai idle timeout)', async t => {
  const { adapter } = await directEnvironment(t, { ...directSettings, streamIdleTimeoutMs: 1000 });
  let calls = 0;
  const stalled = [];
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    // Headers arrive, then the body stalls: the pi-ai idle watchdog aborts the read.
    // directFetch never sees a KiroProblem, so the SDK's own TIMEOUT must survive.
    return new Response(new ReadableStream({ start(controller) { stalled.push(controller); } }),
      { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
  });
  // adapter.stream 直接抛出（宿主 LlmRuntime 再包装成 finish 错误块）；码必须仍是 TIMEOUT。
  await assert.rejects(collect(adapter.stream(streamRequest)), { code: 'TIMEOUT' });
  for (const controller of stalled) { try { controller.close(); } catch { /* already errored by the watchdog */ } }
  assert.equal(calls, 1);
});

test('a successful stream passes through untouched', async t => {
  const { adapter } = await directEnvironment(t, directSettings);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return sseResponse([
    { type: 'response.output_text.delta', delta: 'ok' },
    { type: 'response.completed', response: { status: 'completed', usage: { 'kiro:context_usage_percentage': 10 } } },
  ]); });
  const chunks = await collect(adapter.stream(streamRequest));
  assert.equal(calls, 1);
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta')?.text, 'ok');
  assert.notEqual(chunks.at(-1).reason.kind, 'error');
});

// ---- 集成：ACP 路径失败原样抛出，分类码可被宿主策略命中 ----

async function acpEnvironment(t, settings) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createStore({ file: join(root, 'state.json'), validate: (kind, value) => snapshotValidators[kind]?.(value) });
  const c = createController({ root, store, settings: () => settings, readKey: async () => undefined, deps: {
    resolve: async () => 'fake-binary', options: async () => ({ env: {} }), check: async () => {}, version: async () => '3.5.0',
    run: async () => ({ code: 0, stdout: JSON.stringify([{ id: 'auto', name: 'Auto' }]) }),
  } });
  t.after(() => c.dispose());
  const { adapterFor } = await import('../src/llm-adapter.mjs');
  await c.ready;
  await c.refresh(c.snapshot());
  return { c, adapterFor };
}

const acpSettings = { mode: 'local', cliPath: '', keyRef: 'KIRO_API_KEY', disabledModels: [], enabledModels: [], modelDefaults: [] };

test('ACP failure throws once with its retryable code for the host recovery point', async t => {
  const { c, adapterFor } = await acpEnvironment(t, acpSettings);
  let calls = 0;
  const adapter = adapterFor(c, { get: () => undefined }, { generate: async function* () {
    calls++;
    throw new KiroProblem('等待 Kiro 响应超时。', 'TIMEOUT');
  } });
  await assert.rejects(collect(adapter.stream({ provider: 'kiro-native', model: 'auto', messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] })),
    { code: 'TIMEOUT' });
  assert.equal(calls, 1, 'no plugin-internal retry');
});

// ---- 注册链路：宿主捕获的策略随 advanced.maxRetries 保存即时刷新 ----

test('registered retry policy follows advanced.maxRetries and replaces the registration on save', async t => {
  const root = new Context();
  const dir = await mkdtemp(join(tmpdir(), 'dsh-kiro-retry-reg-'));
  // 先 dispose 插件，再删临时目录。cordis 不等待 dispose 事件监听器返回的排空
  // Promise（store.whenIdle），advanced 保存触发的状态写入可能仍在途，rm 需重试。
  t.after(async () => { await root.fiber.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });
  await root.plugin(LlmRuntime);
  await root.plugin(ctx => { ctx.provide('credentials'); ctx.set('credentials', {
    readRecord: async () => undefined, describeRecord: async () => ({ configured: false }),
    modifyRecord: async () => assert.fail('missing credentials should not write'),
  }); });
  // 模拟 Config Editor 的 volatile 语义：edit 原地改 raw，字段 getter 始终读最新值。
  const defaults = { mode: 'oauth', region: 'us-east-1', cliPath: '', keyRef: 'KIRO_API_KEY', disabledModels: [], enabledModels: [],
    modelDefaults: [], quotaRefreshSeconds: 60, streamIdleTimeoutMs: 180_000, maxRequestImageBytes: 10_000_000, maxRetries: 3,
    autoOpenBrowser: true, statePath: join(dir, 'state.json') };
  const raw = { ...defaults };
  await root.plugin(ctx => {
    ctx.provide('configEditor');
    ctx.set('configEditor', { edit: async (entry, change) => { Object.assign(raw, change(raw)); } });
  });
  const volatileConfig = Object.fromEntries(Object.keys(defaults).map(key => [key, { get: () => raw[key] }]));
  // 经模块对象注册以保留 inject=['llm']；config 用 getter 视图模拟 volatile 原地更新。
  // fiber.entry 由宿主 Loader 挂载；离线测试补一个占位 entry 使 canEdit 成立。
  await root.plugin({ ...plugin, apply: ctx => { ctx.fiber.entry ??= { id: 'dsh-kiro-provider' }; plugin.apply(ctx, volatileConfig); } });
  const before = root.llm.providerRetryPolicy('kiro-native');
  assert.equal(before.maxRetries, 3);
  assert.deepEqual([...before.retryableCodes].sort(), [...RETRYABLE_CODES].sort());
  const service = root.get('kiroProvider');
  const saved = await service.invoke({ op: 'advanced', autoOpenBrowser: true, quotaRefreshSeconds: 60, streamIdleTimeoutMs: 180_000, maxRequestImageBytes: 10_000_000, maxRetries: 5 });
  assert.equal(saved.ok, true);
  assert.equal(root.llm.providerRetryPolicy('kiro-native').maxRetries, 5, 'save replaces the registration so the host captures the new budget');
  const off = await service.invoke({ op: 'advanced', autoOpenBrowser: true, quotaRefreshSeconds: 60, streamIdleTimeoutMs: 180_000, maxRequestImageBytes: 10_000_000, maxRetries: 0 });
  assert.equal(off.ok, true);
  assert.equal(root.llm.providerRetryPolicy('kiro-native').maxRetries, 0, 'explicit 0 disables host retry');
});
