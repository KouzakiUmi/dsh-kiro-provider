import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import test from 'node:test';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { KiroProblem } from '../src/cli.mjs';
import { createController, snapshotValidators } from '../src/controller.mjs';
import { createStore } from '../src/store.mjs';
import { directModelCatalog, kiroFailure } from '../src/direct-http.mjs';
import { directFetch } from '../src/direct.mjs';
import { RETRYABLE_CODES, retryDelayMs, withAutoRetry } from '../src/retry.mjs';

const collect = async iterable => { const rows = []; for await (const row of iterable) rows.push(row); return rows; };
const finishError = (code, message = 'fixture failure') => ({ type: 'finish', reason: { kind: 'error', failure: { code, message } } });
const noDelay = async () => true;
const textChunks = function* (text = 'ok') {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'finish', reason: { kind: 'stop' } };
};

test('retryDelayMs backs off exponentially with jitter, caps, and honors Retry-After', () => {
  assert.equal(retryDelayMs(1, { code: 'TIMEOUT' }, () => 0.5), 1000);
  assert.equal(retryDelayMs(2, { code: 'TIMEOUT' }, () => 0.5), 2000);
  assert.equal(retryDelayMs(3, { code: 'TRANSPORT' }, () => 0.5), 4000);
  assert.equal(retryDelayMs(10, { code: 'TIMEOUT' }, () => 0.5), 30_000);
  assert.equal(retryDelayMs(1, { code: 'RATE_LIMIT' }, () => 0.5), 5000);
  assert.equal(retryDelayMs(2, { code: 'RATE_LIMIT' }, () => 0.5), 10_000);
  // jitter ∈ [0.8, 1.2]×exponential, capped at MAX_DELAY_MS.
  assert.equal(retryDelayMs(1, { code: 'TIMEOUT' }, () => 0), 800);
  assert.equal(retryDelayMs(1, { code: 'TIMEOUT' }, () => 1), 1200);
  assert.equal(retryDelayMs(10, { code: 'TIMEOUT' }, () => 1), 30_000);
  assert.equal(retryDelayMs(1, { code: 'RATE_LIMIT', providerRetryAfterMs: 2500 }, () => 0.5), 2500);
  assert.equal(retryDelayMs(1, { code: 'RATE_LIMIT', providerRetryAfterMs: 999_999 }, () => 0.5), 30_000);
  assert.equal(retryDelayMs(1, { code: 'TIMEOUT', providerRetryAfterMs: -1 }, () => 0.5), 1000);
  assert.equal(retryDelayMs(1, { code: 'TIMEOUT', providerRetryAfterMs: NaN }, () => 0.5), 1000);
  assert.deepEqual([...RETRYABLE_CODES].sort(), ['EMPTY_RESPONSE', 'INVALID_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']);
});

test('maxRetries=0 passes the failed attempt through untouched', async () => {
  let calls = 0;
  const chunks = await collect(withAutoRetry(function* () { calls++; yield finishError('TIMEOUT'); }, { maxRetries: 0, delay: noDelay }));
  assert.equal(calls, 1);
  assert.deepEqual(chunks, [finishError('TIMEOUT')]);
});

test('transient failures before any output are retried until success', async () => {
  for (const code of RETRYABLE_CODES) {
    let calls = 0;
    const chunks = await collect(withAutoRetry(function* () {
      calls++;
      if (calls === 1) { yield finishError(code); return; }
      yield* textChunks();
    }, { maxRetries: 3, delay: noDelay }));
    assert.equal(calls, 2, code);
    assert.deepEqual(chunks, [...textChunks()], code);
  }
});

test('permanent failures are never retried', async () => {
  for (const code of ['CONTENT_REFUSED', 'AUTH', 'QUOTA', 'CONTEXT_WINDOW_EXCEEDED', 'ABORTED', 'UNKNOWN', 'CLIENT_UPGRADE_REQUIRED', 'INVALID_REQUEST', 'UNSUPPORTED_OPTION', 'MISSING_CREDENTIAL']) {
    let calls = 0;
    const chunks = await collect(withAutoRetry(function* () { calls++; yield finishError(code); }, { maxRetries: 3, delay: noDelay }));
    assert.equal(calls, 1, code);
    assert.deepEqual(chunks, [finishError(code)], code);
  }
});

test('any emitted content block (text, reasoning, or tool call) disables retry', async () => {
  const prefixes = [
    [{ type: 'block-start', index: 0, blockType: 'text' }],
    [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'partial' }],
    [{ type: 'block-start', index: 0, blockType: 'reasoning' }, { type: 'reasoning-delta', index: 0, text: 'thinking' }],
    [{ type: 'block-start', index: 0, blockType: 'tool-call' }, { type: 'tool-call-delta', index: 0, argumentsDelta: '{}' }],
  ];
  for (const prefix of prefixes) {
    let calls = 0;
    const chunks = await collect(withAutoRetry(function* () { calls++; yield* prefix; yield finishError('TIMEOUT'); }, { maxRetries: 3, delay: noDelay }));
    assert.equal(calls, 1, JSON.stringify(prefix));
    assert.deepEqual(chunks, [...prefix, finishError('TIMEOUT')]);
  }
});

test('exhausted retries surface the last failure unchanged', async () => {
  let calls = 0;
  const chunks = await collect(withAutoRetry(function* () { calls++; yield finishError('TIMEOUT', `attempt ${calls}`); }, { maxRetries: 2, delay: noDelay }));
  assert.equal(calls, 3);
  assert.deepEqual(chunks, [finishError('TIMEOUT', 'attempt 3')]);
});

test('thrown transient errors are retried; permanent throws rethrow the original object', async () => {
  let calls = 0;
  const chunks = await collect(withAutoRetry(function* () {
    calls++;
    if (calls === 1) throw new KiroProblem('等待 Kiro 响应超时。', 'TIMEOUT');
    yield* textChunks();
  }, { maxRetries: 3, delay: noDelay }));
  assert.equal(calls, 2);
  assert.deepEqual(chunks, [...textChunks()]);

  calls = 0;
  const chunks2 = await collect(withAutoRetry(function* () {
    calls++;
    if (calls === 1) throw new LlmError('无法连接 Kiro 服务。', 'TRANSPORT');
    yield* textChunks();
  }, { maxRetries: 3, delay: noDelay }));
  assert.equal(calls, 2);
  assert.deepEqual(chunks2, [...textChunks()]);

  const permanent = new LlmError('Kiro 拒绝了凭据或账号权限。', 'AUTH');
  calls = 0;
  await assert.rejects(collect(withAutoRetry(function* () { calls++; throw permanent; }, { maxRetries: 3, delay: noDelay })),
    error => error === permanent);
  assert.equal(calls, 1);

  calls = 0;
  await assert.rejects(collect(withAutoRetry(function* () { calls++; throw new KiroProblem('等待 Kiro 响应超时。', 'TIMEOUT'); }, { maxRetries: 1, delay: noDelay })),
    { code: 'TIMEOUT' });
  assert.equal(calls, 2);
});

test('cancellation stops retrying and surfaces ABORTED', async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(collect(withAutoRetry(function* () { calls++; yield finishError('TIMEOUT'); }, {
    signal: controller.signal, maxRetries: 3, delay: async () => { controller.abort(); return false; },
  })), { code: 'ABORTED' });
  assert.equal(calls, 1);

  // Already-aborted signal: the attempt's own ABORTED outcome passes through, no retry.
  const aborted = new AbortController();
  aborted.abort();
  calls = 0;
  await assert.rejects(collect(withAutoRetry(function* () { calls++; throw new LlmError('Kiro 请求已取消。', 'ABORTED'); }, {
    signal: aborted.signal, maxRetries: 3, delay: noDelay,
  })), { code: 'ABORTED' });
  assert.equal(calls, 1);

  // An aborted finish chunk is a terminal outcome, not a retryable error.
  calls = 0;
  const chunks = await collect(withAutoRetry(function* () {
    calls++;
    yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Kiro 请求已取消。' } } };
  }, { maxRetries: 3, delay: noDelay }));
  assert.equal(calls, 1);
  assert.equal(chunks[0].reason.kind, 'aborted');
});

test('buffered invisible chunks keep their order and flush before the first content block', async () => {
  const usage = { type: 'usage', usage: { inputTokens: 10, outputTokens: 0 } };
  let calls = 0;
  const chunks = await collect(withAutoRetry(function* () {
    calls++;
    yield usage;
    if (calls === 1) { yield finishError('EMPTY_RESPONSE'); return; }
    yield* textChunks();
  }, { maxRetries: 3, delay: noDelay }));
  assert.equal(calls, 2);
  assert.deepEqual(chunks, [usage, ...textChunks()]);
});

test('Retry-After from the failure reaches the delay hook', async () => {
  const delays = [];
  let calls = 0;
  await collect(withAutoRetry(function* () {
    calls++;
    if (calls === 1) { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '限流', providerRetryAfterMs: 2500 } } }; return; }
    yield* textChunks();
  }, { maxRetries: 3, delay: async ms => { delays.push(ms); return true; } }));
  assert.deepEqual(delays, [2500]);
});

// ---- 集成：ACP 路径经 adapterFor 的流包装自动重试 ----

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

test('ACP stream retries a TIMEOUT throw and yields only the successful attempt', async t => {
  const { c, adapterFor } = await acpEnvironment(t, acpSettings);
  let calls = 0;
  const adapter = adapterFor(c, { get: () => undefined }, { generate: async function* () {
    calls++;
    if (calls === 1) throw new KiroProblem('等待 Kiro 响应超时。', 'TIMEOUT');
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: 'ok' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } });
  const chunks = await collect(adapter.stream({ provider: 'kiro-native', model: 'auto', messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] }));
  assert.equal(calls, 2);
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta')?.text, 'ok');
  assert.equal(chunks.at(-1).type, 'finish');
  assert.notEqual(chunks.at(-1).reason.kind, 'error');
});

test('ACP stream with maxRetries=0 keeps the single failed attempt', async t => {
  const { c, adapterFor } = await acpEnvironment(t, { ...acpSettings, maxRetries: 0 });
  let calls = 0;
  const adapter = adapterFor(c, { get: () => undefined }, { generate: async function* () {
    calls++;
    throw new KiroProblem('等待 Kiro 响应超时。', 'TIMEOUT');
  } });
  // adapter.stream 不经 LlmRuntime 的 throw→finish 包装，失败保持抛出（与改动前一致）。
  await assert.rejects(collect(adapter.stream({ provider: 'kiro-native', model: 'auto', messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] })),
    { code: 'TIMEOUT' });
  assert.equal(calls, 1);
});

// ---- 集成：直连路径 fetch 失败一次后重试成功 ----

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

test('direct stream retries a transport failure before any frame and completes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-retry-direct-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createStore({ file: join(root, 'state.json'), validate: (kind, value) => snapshotValidators[kind]?.(value) });
  const settings = { mode: 'direct', region: 'us-east-1', cliPath: '', keyRef: 'KIRO_API_KEY', disabledModels: [], enabledModels: [], modelDefaults: [] };
  const rows = [{ id: 'claude-sonnet-5.5', name: 'claude-sonnet-5.5', contextWindow: 1_000_000, maxTokens: 64_000, inputModalities: ['text'], efforts: [] }];
  const c = createController({ root, store, settings: () => settings, readKey: async () => 'ksk_fixture_only', deps: { discoverDirect: async () => rows } });
  t.after(() => c.dispose());
  const { adapterFor } = await import('../src/llm-adapter.mjs');
  const adapter = adapterFor(c, { get: () => undefined });
  await c.ready;
  await c.refresh(c.snapshot());
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) throw new TypeError('fetch failed');
    const frames = [awsFrame('assistantResponseEvent', { content: 'ok' }), awsFrame('metadataEvent', { stopReason: 'END_TURN' })];
    return new Response(new ReadableStream({ start(controller) { for (const f of frames) controller.enqueue(f); controller.close(); } }),
      { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
  });
  const chunks = await collect(adapter.stream({ provider: 'kiro-native', model: 'claude-sonnet-5.5', messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] }));
  assert.equal(calls, 2);
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta')?.text, 'ok');
  assert.equal(chunks.at(-1).type, 'finish');
  assert.notEqual(chunks.at(-1).reason.kind, 'error');
});

// ---- 兜底回归：断线残帧、损坏工具参数与缺省重试预算 ----

test('omitted maxRetries falls back to the configured default instead of disabling retry', async () => {
  let calls = 0;
  const chunks = await collect(withAutoRetry(function* () {
    calls++;
    if (calls === 1) { yield finishError('TIMEOUT'); return; }
    yield* textChunks();
  }, { delay: noDelay }));
  assert.equal(calls, 2);
  assert.deepEqual(chunks, [...textChunks()]);
});

test('Smithy server-side error frames classify as retryable SERVER, not a permanent rejection', () => {
  for (const detail of ['internalServerException', 'InternalServerException', 'serviceUnavailableError', 'ServiceUnavailableException']) {
    assert.equal(kiroFailure(0, detail).code, 'SERVER', detail);
  }
  assert.equal(kiroFailure(0, 'validationError').code, 'INVALID_RESPONSE');
});

const wireRow = { id: 'claude-sonnet-5.5', contextWindow: 1_000_000, maxTokens: 64_000, inputModalities: ['text'], efforts: [] };
const wireRequest = () => new Request('https://dsh-kiro-adapter.invalid/v1/messages', { method: 'POST',
  body: JSON.stringify({ model: 'claude-sonnet-5.5', messages: [{ role: 'user', content: 'Hi' }],
    tools: [{ name: 'lookup', description: 'lookup', input_schema: { type: 'object', properties: {} } }] }) });

test('a truncated event stream is a retryable INVALID_RESPONSE failure', async () => {
  let failure;
  const full = awsFrame('assistantResponseEvent', { content: 'ok' });
  const fetcher = async () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(full.subarray(0, full.length - 3)); controller.close();
  } }), { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
  const response = await directFetch({ row: wireRow, credential: async () => ({ region: 'us-east-1', token: 'ksk_fixture_only' }), fetcher,
    onFailure: error => { failure = error; } })(wireRequest());
  await assert.rejects(response.text(), { code: 'INVALID_RESPONSE' });
  assert.equal(failure?.code, 'INVALID_RESPONSE');
  assert.ok(RETRYABLE_CODES.includes(failure.code));
});

test('corrupted tool arguments at normal completion are retryable before any output', async () => {
  let failure;
  const frames = [awsFrame('toolUseEvent', { name: 'lookup', toolUseId: 'c1', input: '{"term":' }),
    awsFrame('metadataEvent', { stopReason: 'END_TURN' })];
  const fetcher = async () => new Response(new ReadableStream({ start(controller) {
    for (const frame of frames) controller.enqueue(frame); controller.close();
  } }), { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
  const response = await directFetch({ row: wireRow, credential: async () => ({ region: 'us-east-1', token: 'ksk_fixture_only' }), fetcher,
    onFailure: error => { failure = error; } })(wireRequest());
  await assert.rejects(response.text(), { code: 'INVALID_RESPONSE' });
  assert.equal(failure?.code, 'INVALID_RESPONSE');
  assert.ok(RETRYABLE_CODES.includes(failure.code));
});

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
  return adapterFor(c, { get: () => undefined });
}

const directSettings = { mode: 'direct', region: 'us-east-1', cliPath: '', keyRef: 'KIRO_API_KEY', disabledModels: [], enabledModels: [], modelDefaults: [] };
const streamRequest = { provider: 'kiro-native', model: 'claude-sonnet-5.5', messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] };
const eventStreamResponse = frames => new Response(new ReadableStream({ start(controller) {
  for (const frame of frames) controller.enqueue(frame); controller.close();
} }), { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
const successFrames = () => [awsFrame('assistantResponseEvent', { content: 'ok' }), awsFrame('metadataEvent', { stopReason: 'END_TURN' })];

test('direct stream retries a mid-stream disconnect before any content and completes', async t => {
  const adapter = await directEnvironment(t, directSettings);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) {
      const full = awsFrame('assistantResponseEvent', { content: 'partial' });
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(full.subarray(0, full.length - 3)); controller.close(); } }),
        { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
    }
    return eventStreamResponse(successFrames());
  });
  const chunks = await collect(adapter.stream(streamRequest));
  assert.equal(calls, 2);
  assert.equal(chunks.filter(chunk => chunk.type === 'block-start').length, 1);
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta')?.text, 'ok');
  assert.notEqual(chunks.at(-1).reason.kind, 'error');
});

test('direct stream retries an undeclared tool call before any output', async t => {
  const adapter = await directEnvironment(t, directSettings);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) return eventStreamResponse([awsFrame('toolUseEvent', { name: 'not_declared', toolUseId: 'c1', input: '{}' })]);
    return eventStreamResponse(successFrames());
  });
  const chunks = await collect(adapter.stream(streamRequest));
  assert.equal(calls, 2);
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta')?.text, 'ok');
  assert.notEqual(chunks.at(-1).reason.kind, 'error');
});

test('a transport-uncaptured SDK failure keeps its own retryable code (pi-ai idle timeout)', async t => {
  const adapter = await directEnvironment(t, { ...directSettings, streamIdleTimeoutMs: 1000 });
  let calls = 0;
  const stalled = [];
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) {
      // Headers arrive, then the body stalls: the pi-ai idle watchdog aborts the read.
      // directFetch never sees a KiroProblem, so the SDK's own TIMEOUT must survive.
      return new Response(new ReadableStream({ start(controller) { stalled.push(controller); } }),
        { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
    }
    return eventStreamResponse(successFrames());
  });
  const chunks = await collect(adapter.stream(streamRequest));
  for (const controller of stalled) { try { controller.close(); } catch { /* already errored by the watchdog */ } }
  assert.equal(calls, 2);
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta')?.text, 'ok');
  assert.notEqual(chunks.at(-1).reason.kind, 'error');
});
