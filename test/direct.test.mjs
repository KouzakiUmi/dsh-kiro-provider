import assert from 'node:assert/strict';
import metadata from '../package.json' with { type: 'json' };
import { crc32 } from 'node:zlib';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { LlmRuntime, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm';
import piCore from '@deepseek-ai/dsh-llm-pi-ai/package.json' with { type: 'json' };
import { discoverDirect, discoverSession, directModelCatalog, openDirectStream, sessionCredential } from '../src/direct-http.mjs';
import { decodeFrames, decodeResponsesEvents, messagesResponse } from '../src/direct-stream.mjs';
import { canonicalToolIds, conversationIdFor, directWire, nameMap, responsesBodyFromWire } from '../src/direct-wire.mjs';
import { directFetch, directProfile } from '../src/direct.mjs';
import { promptOf } from '../lib/adapter.mjs';
import * as plugin from '../lib/index.mjs';

const rc1 = piCore.version === '0.2.2-rc.1';
const token = 'ksk_fixture_not_real';
const model = 'claude-sonnet-5.5';
const tool = 'mcp__context7__query-docs';
const row = { modelId: model, tokenLimits: { maxInputTokens: 1_000_000, maxOutputTokens: 64_000 },
  supportedInputTypes: ['TEXT', 'IMAGE'], additionalModelRequestFieldsSchema: { properties: {
    thinking: { properties: { type: { enum: ['adaptive'] } } }, output_config: { properties: { effort: { enum: ['low', 'high', 'max'] } } },
  } } };

function awsFrame(kind, payload, fields = { ':message-type': 'event', ':event-type': kind }) {
  const field = (name, value) => Buffer.concat([Buffer.of(Buffer.byteLength(name)), Buffer.from(name), Buffer.of(7, 0, Buffer.byteLength(value)), Buffer.from(value)]);
  const headers = Buffer.concat(Object.entries(fields).map(([key, value]) => field(key, value)));
  const json = payload === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload));
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(16 + headers.length + json.length, 0);
  prelude.writeUInt32BE(headers.length, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
  const unsigned = Buffer.concat([prelude, headers, json]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(unsigned));
  return Buffer.concat([unsigned, crc]);
}

const describeFrames = (...frames) => new Response(new ReadableStream({ start(c) {
  for (const f of frames) { c.enqueue(f.subarray(0, 7)); c.enqueue(f.subarray(7)); } c.close();
} }), { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
const describeEvents = (...events) => new Response(new ReadableStream({ start(c) {
  const encoder = new TextEncoder();
  for (const e of events) c.enqueue(encoder.encode(`data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`));
  c.close();
} }), { headers: { 'content-type': 'text/event-stream' } });

test('direct catalog is limited to named Kiro hosts and paginates without exposing keys', async () => {
  const requests = [];
  const found = await discoverDirect(token, 'eu-central-1', undefined, async (url, init) => {
    assert.equal(url, 'https://management.eu-central-1.kiro.dev/?origin=KIRO_CLI');
    assert.equal(init.headers.authorization, `Bearer ${token}`);
    assert.equal(init.redirect, 'error');
    const data = JSON.parse(init.body); requests.push(data.nextToken);
    return Response.json(data.nextToken ? { models: [row] } : { nextToken: 'next' });
  });
  assert.deepEqual(requests, [undefined, 'next']);
  assert.deepEqual(found[0].efforts, ['low', 'high', 'max']);
  assert.deepEqual(found[0].inputModalities, ['text', 'image']);
  assert.doesNotMatch(JSON.stringify(found), /ksk_/);
  await assert.rejects(discoverDirect(token, 'wrong-region'), { code: 'INVALID_CONFIG' });
  assert.throws(() => directModelCatalog([{ models: [{ ...row, tokenLimits: {} }] }]), { code: 'INVALID_CATALOG' });
});

test('a response-body timeout is reported as TIMEOUT, not malformed catalog JSON', async t => {
  const original = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', () => original(15));
  await assert.rejects(discoverDirect(token, 'us-east-1', undefined, async (_url, init) => new Response(new ReadableStream({
    start(controller) { init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true }); },
  }))), { code: 'TIMEOUT' });
});

test('client rejection stops without trying another identity', async () => {
  let attempts = 0;
  await assert.rejects(openDirectStream({ token, region: 'us-east-1', wire: {}, fetcher: async (_url, init) => {
    assert.equal(init.headers['user-agent'], `${metadata.name}/${metadata.version}`); ++attempts;
    return Response.json({ message: 'This version of Kiro is no longer supported' }, { status: 403 });
  } }), { code: 'CLIENT_UPGRADE_REQUIRED' });
  assert.equal(attempts, 1);
});

test('an over-context HTTP 400 is classified as a context window, not a generic rejection', async () => {
  // Real generateAssistantResponse body observed against Kiro 3.10-era control/runtime services.
  for (const payload of [
    JSON.stringify({ message: 'Input content length exceeds threshold.', reason: 'CONTENT_LENGTH_EXCEEDS_THRESHOLD' }),
    JSON.stringify({ reason: 'CONTENT_LENGTH_EXCEEDS_THRESHOLD' }),
    JSON.stringify({ message: 'Prompt too long' }),
  ]) {
    await assert.rejects(openDirectStream({ token, region: 'us-east-1', wire: {}, fetcher: async () =>
      new Response(payload, { status: 400, headers: { 'content-type': 'application/json' } }) }),
      { code: 'CONTEXT_WINDOW_EXCEEDED' });
  }
  // An unrelated 400 still falls through to the generic rejection instead of being mislabelled.
  await assert.rejects(openDirectStream({ token, region: 'us-east-1', wire: {}, fetcher: async () =>
    new Response(JSON.stringify({ message: 'Invalid model configuration' }), { status: 400 }) }),
    { code: 'INVALID_RESPONSE' });
});

test('session discovery binds an unexpired token to the profile region', async () => {
  const session = { accessToken: 'fixture-sso-token', expiresAt: Date.now() + 60_000, method: 'sso',
    profileArn: 'arn:aws:codewhisperer:eu-central-1:012345678901:profile/fixture' };
  const auth = sessionCredential(JSON.stringify(session));
  assert.throws(() => sessionCredential(JSON.stringify({ ...session, expiresAt: Date.now() })), { code: 'AUTH' });
  assert.throws(() => sessionCredential(JSON.stringify({ ...session, profileArn: 'https://example.invalid' })), { code: 'INVALID_CREDENTIAL' });
  const catalog = await discoverSession(auth, undefined, async (url, init) => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://management.eu-central-1.kiro.dev');
    assert.equal(target.pathname, '/List-Available-Models');
    assert.equal(target.searchParams.get('profileArn'), session.profileArn);
    assert.equal(init.method, 'GET');
    assert.equal(init.headers.tokentype, 'SSO_OIDC');
    return Response.json({ models: [row] });
  });
  assert.ok(catalog.some(x => x.id === model));
});

test('known upstream limits and effort fields are included without inventing limits', () => {
  const m = { ...row, additionalModelRequestFieldsSchema: { properties: { ...row.additionalModelRequestFieldsSchema.properties, max_tokens: { type: 'integer', minimum: 8, maximum: 1024 } } } };
  const [known] = directModelCatalog([{ models: [m] }]);
  const request = { model, messages: [{ role: 'user', content: 'test' }] };
  const { wire } = directWire(request, known, { effort: 'low', maxTokens: 12 });
  assert.deepEqual(wire.additionalModelRequestFields, { thinking: { type: 'adaptive' }, output_config: { effort: 'low' }, max_tokens: 12 });
  assert.throws(() => directWire(request, known, { maxTokens: 4 }), { code: 'INVALID_REQUEST' });
  assert.throws(() => directWire(request, { ...known, maxTokenRange: undefined }, { maxTokens: 12 }), { code: 'UNSUPPORTED_OPTION' });
  // Preserve the legacy Claude wire; an independently declared summary must not overwrite it or max_tokens.
  const all = { ...known, reasoningSummaries: ['detailed'] };
  assert.deepEqual(directWire(request, all, { effort: 'low', maxTokens: 12, summary: 'detailed' }).wire.additionalModelRequestFields, {
    thinking: { type: 'adaptive' }, output_config: { effort: 'low' }, reasoning: { summary: 'detailed' }, max_tokens: 12,
  });
  assert.throws(() => directWire(request, { ...all, adaptive: false }, { effort: 'low' }), { code: 'INVALID_REQUEST' });
});

test('direct discovery only advertises provable string choices and intersects enum with literal alternatives', () => {
  // Synthetic capability shapes; the exact Ergo alternation and summary enum also run through both packaged SDKs.
  const catalogRow = (effort, extra = {}) => directModelCatalog([{ models: [{ ...row, modelId: 'fixture-pattern',
    additionalModelRequestFieldsSchema: { properties: { ...extra, reasoning: { properties: { effort } } } } }] }])[0];
  const choice = pattern => catalogRow({ type: 'string', pattern, default: 'medium' });
  assert.deepEqual(choice('^(max|future_level|default|high|low|high)$').efforts, ['low', 'high', 'max']);
  assert.deepEqual(choice('^(?:xhigh|medium)$').efforts, ['medium', 'xhigh']);
  assert.deepEqual(catalogRow({ enum: ['low', 'high', 'medium'], pattern: '^(max|high|medium)$' }).efforts, ['medium', 'high']);
  for (const schema of [undefined, { type: 'string', default: 'medium' }, { enum: ['default'] },
    { enum: [], pattern: '^(high|low)$' }, { enum: ['high'], pattern: '^(low|max)$' }, { enum: 'high' },
    { enum: ['low', 'high'], allOf: [{ const: 'high' }] },
    { type: 'object', pattern: '^(high|low)$' }, ...['high|low', '^low|high$', '^(low|hi.*)$', '^(high+)+$',
      '^(low||max)$', '^(low|high)$\n', '^(' + 'unknown|'.repeat(40) + 'max)$'].map(pattern => ({ pattern }))]) {
    const current = catalogRow(schema);
    assert.deepEqual(current.efforts, []);
    assert.equal(current.effortField, undefined);
  }
  const mixed = catalogRow({ pattern: '^(low|high)$' }, {
    thinking: { properties: { type: { enum: ['adaptive'] } } }, output_config: { properties: { effort: { enum: ['default'] } } },
  });
  assert.equal(mixed.effortField, 'reasoning');
  assert.deepEqual(directWire({ model: mixed.id, messages: [{ role: 'user', content: 'test' }] }, mixed, { effort: 'high' }).wire.additionalModelRequestFields, { reasoning: { effort: 'high' } });
});

test('reasoning summary is an independent declared field, never an effort or an inferred SDK setting', () => {
  const [known] = directModelCatalog([{ models: [{ ...row, additionalModelRequestFieldsSchema: { properties: {
    reasoning: { properties: { summary: { type: 'string', enum: ['concise', 'auto', 'other'] } } },
  } } }] }]);
  const req = { model: known.id, messages: [{ role: 'user', content: 'test' }], thinking: { type: 'adaptive', display: 'summarized' }, max_tokens: 123 };
  assert.deepEqual(known.efforts, []);
  assert.deepEqual(known.reasoningSummaries, ['auto', 'concise']);
  assert.ok(!('additionalModelRequestFields' in directWire(req, known).wire));
  assert.deepEqual(directWire(req, known, { summary: 'concise' }).wire.additionalModelRequestFields, { reasoning: { summary: 'concise' } });
  assert.throws(() => directWire(req, known, { summary: 'detailed' }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => directWire(req, known, { effort: 'off' }), { code: 'INVALID_REQUEST' });
  assert.throws(() => directWire(req, known, { maxTokens: 123 }), { code: 'UNSUPPORTED_OPTION' });
});

test('split AWS frames validate their checksums and reject truncation', async () => {
  const original = awsFrame('assistantResponseEvent', { content: 'hello' });
  for await (const frame of decodeFrames(describeFrames(original).body)) assert.equal(frame.value.content, 'hello');
  for (const breakage of [original.subarray(0, -1), Buffer.from(original).fill(255, original.length - 2)]) {
    await assert.rejects(async () => { for await (const _ of decodeFrames(describeFrames(breakage).body)) { /* consume */ } }, { code: 'INVALID_RESPONSE' });
  }
});

test('Messages accepts split UTF-8 frames and clean metadata-free EOF, never a broken final frame', async () => {
  const text = awsFrame('assistantResponseEvent', { content: '早安🌤️' });
  const last = awsFrame('contextUsageEvent', { contextUsagePercentage: 5 });
  const normal = Buffer.concat([text, last]);
  const body = new ReadableStream({ start(c) { for (const byte of normal) c.enqueue(Uint8Array.of(byte)); c.close(); } });
  const reply = await messagesResponse(body, { id: model }, new Map()).text();
  assert.match(reply, /早安🌤️/); assert.match(reply, /event: message_stop/);
  for (const tail of [last.subarray(0, 4), last.subarray(0, 12), last.subarray(0, -2)]) {
    let failure;
    const result = messagesResponse(describeFrames(text, tail).body, { id: model }, new Map(), { onFailure: e => { failure = e; } });
    const reader = result.body.getReader(); let seen = '';
    await assert.rejects(async () => { for (;;) { const { value, done } = await reader.read(); if (done) break; seen += Buffer.from(value); } }, { code: 'INVALID_RESPONSE' });
    assert.equal(failure?.code, 'INVALID_RESPONSE');
    assert.match(seen, /早安🌤️/); assert.doesNotMatch(seen, /event: message_stop/);
  }
});

test('error envelopes or unsuccessful stops after valid output never report success or expose diagnostics', async () => {
  const text = awsFrame('assistantResponseEvent', { content: 'partial' });
  const secret = 'PRIVATE_UPSTREAM_DIAGNOSTIC';
  for (const [frame, code] of [
    [awsFrame(undefined, undefined, { ':message-type': 'error', ':error-code': 'ThrottlingError', ':error-message': secret }), 'RATE_LIMIT'],
    [awsFrame(undefined, { message: secret }, { ':message-type': 'exception', ':exception-type': 'ModelContextWindowExceeded' }), 'CONTEXT_WINDOW_EXCEEDED'],
    [awsFrame('validationError', { message: secret }), 'INVALID_RESPONSE'],
    [awsFrame('metadataEvent', { stopReason: 'MODEL_CONTEXT_WINDOW_EXCEEDED' }), 'CONTEXT_WINDOW_EXCEEDED'],
    [awsFrame('metadataEvent', { stopReason: 'CONTENT_FILTERED' }), 'CONTENT_REFUSED'],
    [awsFrame('metadataEvent', { stopReason: 'CANCELLED' }), 'ABORTED'],
    [awsFrame('metadataEvent', { stopReason: secret }), 'INVALID_RESPONSE'],
    [awsFrame('tool', {}, { ':event-type': 'assistantResponseEvent' }), 'INVALID_RESPONSE'],
  ]) {
    const reply = messagesResponse(describeFrames(text, frame).body, { id: model }, new Map());
    await assert.rejects(reply.text(), e => { assert.equal(e.code, code); assert.doesNotMatch(e.message, /PRIVATE_UPSTREAM/); return true; });
  }
  await assert.rejects(messagesResponse(describeFrames().body, { id: model }, new Map()).text(), { code: 'EMPTY_RESPONSE' });
});

test('an output limit may cut tool JSON; an apparent ordinary tool completion may not', async () => {
  const cut = awsFrame('toolUseEvent', { name: 'lookup', toolUseId: 'c1', input: '{"term":' });
  const reply = stop => messagesResponse(describeFrames(cut, awsFrame('metadataEvent', { stopReason: stop })).body,
    { id: model }, new Map([['lookup', 'lookup']])).text();
  assert.match(await reply('MAX_TOKENS'), /"stop_reason":"max_tokens"/);
  await assert.rejects(reply('END_TURN'), { code: 'INVALID_RESPONSE' });
});

test('partial usage frames reconcile the aggregate exactly once, independent of arrival order', async () => {
  const project = async (snapshots, percentage) => {
    const frames = [awsFrame('assistantResponseEvent', { content: 'some output' }), ...snapshots.map(tokenUsage => awsFrame('metadataEvent', { tokenUsage }))];
    if (percentage !== undefined) frames.push(awsFrame('contextUsageEvent', { contextUsagePercentage: percentage }));
    const sse = await messagesResponse(describeFrames(...frames).body, { id: model, contextWindow: 10_000 }, new Map()).text();
    return sse.split('\n').filter(s => s.startsWith('data: ')).map(s => JSON.parse(s.slice(6))).find(e => e.type === 'message_delta').usage;
  };
  const pieces = [{ totalTokens: 1000 }, { cacheReadInputTokens: 25, cacheWriteInputTokens: 5 }, { outputTokens: 15 }];
  const expected = { input_tokens: 955, output_tokens: 15, cache_read_input_tokens: 25, cache_creation_input_tokens: 5 };
  assert.deepEqual(await project(pieces, 99), expected);
  assert.deepEqual(await project(pieces.toReversed(), 99), expected);
  assert.deepEqual(await project([{ inputTokens: 955 }, { cacheReadInputTokens: 25, cacheWriteInputTokens: 5 }, { totalTokens: 1000 }]), expected);
  assert.deepEqual(await project([{ cacheReadInputTokens: 60 }, { outputTokens: 5 }], 3),
    { input_tokens: 240, output_tokens: 5, cache_read_input_tokens: 60, cache_creation_input_tokens: 0 });
  for (const prompt of [{ uncachedInputTokens: 10 }, { uncachedInputTokens: 0, cacheReadInputTokens: 10 }]) {
    const actual = await project([{ ...prompt, outputTokens: 0 }], 60);
    assert.equal(actual.output_tokens, 0); assert.equal(actual.input_tokens + actual.cache_read_input_tokens, 10);
  }
  const estimated = await project([{ totalTokens: 100 }]);
  assert.ok(estimated.output_tokens > 0); assert.equal(estimated.input_tokens + estimated.output_tokens, 100);
  assert.equal((await project([{ outputTokens: 4 }, { outputTokens: null }], 501)).output_tokens, 4);
});

test('caller abort or consumer cancellation releases a blocked, signal-independent upstream reader', { timeout: 4000 }, async () => {
  for (const action of ['cancel', 'abort']) {
    const wait = Promise.withResolvers(); let cancels = 0, failure;
    const input = new ReadableStream({ pull() { wait.resolve(); }, cancel() { ++cancels; } }, { highWaterMark: 0 });
    const caller = new AbortController();
    const result = messagesResponse(input, { id: model }, new Map(), { signal: caller.signal, onFailure: e => { failure = e; } });
    const reader = result.body.getReader();
    await reader.read(); // message_start
    const pending = reader.read();
    await wait.promise;
    if (action === 'cancel') {
      await reader.cancel(); assert.equal((await pending).done, true); assert.equal(failure, undefined);
    } else {
      caller.abort(); await assert.rejects(pending, { code: 'ABORTED' }); assert.equal(failure?.code, 'ABORTED');
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cancels, 1); assert.equal(input.locked, false);
  }
});

test('normal multi-tool history keeps original input, visible text, result IDs, statuses, images and bounded log tails', () => {
  const limit = 249_900;
  const log = 'start:' + '📃'.repeat(130_000) + ':result-marker';
  const exact = 'x'.repeat(limit);
  const tools = ['old-search', 'lookup'];
  const msg = { model, system: [{ type: 'text', text: 'rules' }], tools: [{ name: 'lookup' }], messages: [
    { role: 'user', content: 'please check' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'not visible' }, { type: 'text', text: 'checking' },
      ...tools.map((name, i) => ({ type: 'tool_use', name, id: `c${i}`, input: { n: i } }))] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', is_error: true, content: log }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c0', content: [{ type: 'text', text: exact },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] }, { type: 'text', text: 'my follow-up' }] },
  ] };
  const original = structuredClone(msg);
  const { wire, names } = directWire(msg, { id: model, inputModalities: ['text', 'image'] });
  const { history, currentMessage: { userInputMessage: current } } = wire.conversationState;
  assert.deepEqual(msg, original);
  assert.equal(history[0].userInputMessage.content, 'rules\n\nplease check');
  assert.deepEqual(history[1].assistantResponseMessage, { content: 'checking', toolUses: tools.map((n, i) => ({ name: names.toWire(n), toolUseId: `c${i}`, input: { n: i } })) });
  assert.equal(names.reverse.get(names.toWire('old-search')), 'old-search');
  const [ok, error] = current.userInputMessageContext.toolResults;
  assert.deepEqual(ok, { toolUseId: 'c0', status: 'success', content: [{ text: exact }] });
  assert.equal(error.toolUseId, 'c1'); assert.equal(error.status, 'error');
  const sent = error.content[0].text;
  assert.ok(sent.length <= limit && sent.isWellFormed()); assert.match(sent, /^start:/); assert.match(sent, /omitted/); assert.match(sent, /:result-marker$/);
  assert.equal(current.content, 'my follow-up'); assert.equal(current.images[0].source.bytes, 'AA==');
});

test('aborting a successful response body read reports ABORTED, not malformed catalog', async t => {
  const controller = new AbortController();
  const body = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('{"models":[{'));
      setTimeout(() => { controller.abort(); c.error(controller.signal.reason); }, 5);
    },
  });
  await assert.rejects(discoverDirect(token, 'us-east-1', controller.signal, async () =>
    new Response(body, { headers: { 'content-type': 'application/json' } })), { code: 'ABORTED' });
});

test('wire keeps colliding tool IDs distinct and pairs their results by call order', () => {
  const pairs = [['toolu_a_b', 'toolu_a_b'], ['x'.repeat(64), 'x'.repeat(64)]];
  for (const ids of pairs) {
    const { wire } = directWire({ model, messages: [
      { role: 'user', content: 'run both' },
      { role: 'assistant', content: ids.map((id, i) => ({ type: 'tool_use', id, name: `tool-${i}`, input: { i } })) },
      ...ids.map((id, i) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `RESULT_${i}` }] })),
    ] }, { id: model, inputModalities: ['text'] });
    const state = wire.conversationState;
    const calls = state.history.at(-1).assistantResponseMessage.toolUses;
    const results = state.currentMessage.userInputMessage.userInputMessageContext.toolResults;
    assert.notEqual(calls[0].toolUseId, calls[1].toolUseId);
    assert.deepEqual(results.map(r => [r.toolUseId, r.content[0].text]), calls.map((c, i) => [c.toolUseId, `RESULT_${i}`]));
  }
});

test('canonical tool IDs pair calls and results by original ID, independent of order', () => {
  const out = canonicalToolIds([
    { role: 'user', content: 'run both' },
    { role: 'assistant', content: [
      { type: 'tool-call', id: 'toolu_a:b', name: 'tool-0', arguments: '{}' },
      { type: 'tool-call', id: 'toolu_a?b', name: 'tool-1', arguments: '{}' },
    ] },
    { role: 'tool', toolCallId: 'toolu_a?b', content: [{ type: 'text', text: 'RESULT_1' }] },
    { role: 'tool', toolCallId: 'toolu_a:b', content: [{ type: 'text', text: 'RESULT_0' }] },
  ]);
  const calls = out[1].content;
  const results = [out[2], out[3]];
  assert.equal(calls[0].id, results[1].toolCallId);
  assert.equal(calls[1].id, results[0].toolCallId);
  assert.notEqual(calls[0].id, calls[1].id);
  for (const id of [calls[0].id, calls[1].id]) assert.match(id, /^[A-Za-z0-9_-]{1,100}$/);
});

test('canonical tool IDs never pair a result with a later turn of the same name', () => {
  const out = canonicalToolIds([
    { role: 'user', content: 'first' },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'same', name: 'tool', arguments: '{}' }] },
    { role: 'user', content: 'no result for the first turn' },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'same', name: 'tool', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'same', content: [{ type: 'text', text: 'second' }] },
  ]);
  const firstCall = out[1].content[0].id;
  const secondCall = out[3].content[0].id;
  assert.notEqual(firstCall, secondCall);
  assert.equal(out[4].toolCallId, secondCall);
});

test('wire tool aliases handle hyphens, length, collisions and invalid starts', () => {
  const long = `mcp__${'x'.repeat(100)}`;
  const first = nameMap([tool, long, '9name'], []);
  assert.equal(first.reverse.get(first.toWire(tool)), tool);
  assert.notEqual(first.toWire(tool), tool);
  assert.match(first.toWire(long), /^[A-Za-z][A-Za-z0-9_]{0,63}$/);
  const occupied = first.toWire(tool);
  assert.notEqual(nameMap([tool, occupied], []).toWire(tool), occupied);
  const historical = nameMap(['lookup'], [tool]);
  assert.equal(historical.reverse.get(historical.toWire(tool)), tool);
});

test('a DSH session reuses one Kiro conversation identity across steps and retries', () => {
  const request = { model, messages: [{ role: 'user', content: 'Hi' }] };
  const a = directWire(request, { id: model, inputModalities: ['text'] }, { sessionId: 'session-a' }).wire.conversationState;
  const again = directWire(request, { id: model, inputModalities: ['text'] }, { sessionId: 'session-a' }).wire.conversationState;
  const b = directWire(request, { id: model, inputModalities: ['text'] }, { sessionId: 'session-b' }).wire.conversationState;
  assert.equal(a.conversationId, again.conversationId);
  assert.equal(a.rootConversationId, a.conversationId);
  assert.notEqual(a.conversationId, b.conversationId);
  assert.match(a.conversationId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(conversationIdFor(), conversationIdFor());
});

test('CreateResponse request mirrors CLI input, tools, reasoning and metadata', () => {
  const richRow = { id: model, inputModalities: ['text', 'image'], efforts: ['low', 'high'], effortField: 'output_config', adaptive: true,
    reasoningSummaries: ['concise'], maxTokenRange: { min: 1, max: 1000 } };
  const request = { model, system: [{ type: 'text', text: 'rules' }],
    tools: [{ name: tool, description: 'query docs', input_schema: { title: 'Query', default: {}, examples: [{}], $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object', properties: { q: { type: 'string', description: 'query text', default: 'all' } }, required: ['q'] } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'please check' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: tool, input: { q: 'a' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'result text' }] },
      { role: 'user', content: 'follow up' },
    ] };
  const { wire, names } = directWire(request, richRow, { effort: 'high', summary: 'concise', maxTokens: 12, sessionId: 'session-a' });
  const body = responsesBodyFromWire(wire, model, { profileArn: 'arn:aws:codewhisperer:us-east-1:000000000000:profile/fixture' });
  assert.equal(body.model, model);
  assert.equal(body.origin, 'AI_EDITOR');
  assert.equal(body.stream, true);
  assert.equal(body.profileArn, 'arn:aws:codewhisperer:us-east-1:000000000000:profile/fixture');
  assert.equal(body.metadata['kiro:agent_mode'], 'vibe');
  assert.equal(body.metadata['kiro:conversation_id'], wire.conversationState.conversationId);
  assert.equal(body.metadata['kiro:root_conversation_id'], wire.conversationState.rootConversationId);
  assert.deepEqual(body.tools, [{ type: 'function', name: names.toWire(tool), description: 'query docs',
    parameters: { type: 'object', properties: { q: { type: 'string', description: 'query text', default: 'all' } }, required: ['q'] } }]);
  assert.deepEqual(body.reasoning, { type: 'adaptive', effort: 'high', summary: 'concise' });
  assert.equal(body.max_output_tokens, 12);
  const user = body.input[0];
  assert.equal(user.role, 'user');
  assert.deepEqual(user.content, [
    { type: 'input_text', text: 'rules\n\nplease check' },
    { type: 'input_image', image_url: 'data:image/png;base64,AA==' },
  ]);
  assert.deepEqual(body.input[1], { type: 'function_call', call_id: 'c1', name: names.toWire(tool), arguments: '{"q":"a"}' });
  assert.deepEqual(body.input[2], { type: 'function_call_output', call_id: 'c1', output: 'result text' });
});

test('signed and redacted reasoning replay in legacy and CreateResponse history, unsigned is dropped', () => {
  const replay = (blocks) => directWire({ model, messages: [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: blocks },
    { role: 'user', content: 'next' },
  ] }, { id: model, inputModalities: ['text'] }).wire;
  const signed = replay([{ type: 'thinking', thinking: 'plan', signature: 'sig-1' }, { type: 'text', text: 'answer' }]);
  const signedEntry = signed.conversationState.history.find(e => e.assistantResponseMessage);
  assert.deepEqual(signedEntry.assistantResponseMessage.reasoningContent, { reasoningText: { text: 'plan', signature: 'sig-1' } });
  const signedBody = responsesBodyFromWire(signed, model);
  assert.deepEqual(signedBody.input[1], { type: 'reasoning', summary: [], encrypted_content: JSON.stringify({ reasoningText: { text: 'plan', signature: 'sig-1' } }) });
  assert.deepEqual(signedBody.input[2], { role: 'assistant', content: 'answer' });

  const redacted = replay([{ type: 'redacted_thinking', data: 'REDACTED_DATA' }, { type: 'text', text: 'answer' }]);
  const redactedEntry = redacted.conversationState.history.find(e => e.assistantResponseMessage);
  assert.deepEqual(redactedEntry.assistantResponseMessage.reasoningContent, { redactedContent: 'REDACTED_DATA' });
  const redactedBody = responsesBodyFromWire(redacted, model);
  assert.deepEqual(redactedBody.input[1], { type: 'reasoning', summary: [], encrypted_content: JSON.stringify({ redactedContent: 'REDACTED_DATA' }) });

  const unsigned = replay([{ type: 'thinking', thinking: 'plan' }, { type: 'text', text: 'answer' }]);
  assert.equal('reasoningContent' in unsigned.conversationState.history.find(e => e.assistantResponseMessage).assistantResponseMessage, false);
  assert.equal(responsesBodyFromWire(unsigned, model).input.some(item => item.type === 'reasoning'), false);
});

test('CreateResponse SSE maps reasoning, text, buffered tool calls and context usage', async () => {
  const wireTool = nameMap([tool], []).toWire(tool);
  const events = [
    { type: 'response.reasoning_text.delta', delta: 'think' },
    { type: 'response.output_text.delta', delta: 'hello' },
    { type: 'response.output_item.added', item: { type: 'function_call', call_id: 'c1', name: wireTool, arguments: '' } },
    { type: 'response.function_call_arguments.delta', delta: '{"q":' },
    { type: 'response.function_call_arguments.delta', delta: '"a"}' },
    { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name: wireTool, arguments: '{"q":"a"}' } },
    { type: 'response.output_item.added', item: { type: 'function_call', call_id: 'c2', name: wireTool, arguments: '' } },
    { type: 'response.function_call_arguments.delta', delta: '{}' },
    { type: 'response.completed', response: { status: 'completed', usage: { 'kiro:context_usage_percentage': 25 } } },
  ];
  const reply = messagesResponse(describeEvents(...events).body, { id: model, contextWindow: 10_000 },
    new Map([[wireTool, tool]]), { decode: decodeResponsesEvents });
  const sse = await reply.text();
  const mapped = sse.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  assert.equal(mapped.filter(e => e.type === 'content_block_delta' && e.delta.type === 'thinking_delta').map(e => e.delta.thinking).join(''), 'think');
  assert.equal(mapped.filter(e => e.type === 'content_block_delta' && e.delta.type === 'text_delta').map(e => e.delta.text).join(''), 'hello');
  const starts = mapped.filter(e => e.type === 'content_block_start' && e.content_block?.type === 'tool_use');
  assert.deepEqual(starts.map(e => [e.content_block.id, e.content_block.name]), [['c1', tool], ['c2', tool]]);
  assert.equal(mapped.filter(e => e.type === 'content_block_delta' && e.delta.type === 'input_json_delta').map(e => e.delta.partial_json).join(''),
    '{"q":"a"}{}');
  assert.equal(mapped.find(e => e.type === 'message_delta')?.delta?.stop_reason, 'tool_use');
});

test('signed and redacted reasoning events reach the Anthropic replay stream', async () => {
  const parse = async response => (await response.text()).split('\n')
    .filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  const legacy = await parse(messagesResponse(describeFrames(
    awsFrame('reasoningContentEvent', { text: 'thinking' }),
    awsFrame('reasoningContentEvent', { signature: 'sig-gar' }),
    awsFrame('assistantResponseEvent', { content: 'ok' }),
    awsFrame('metadataEvent', { stopReason: 'END_TURN' })).body,
    { id: model }, new Map()));
  assert.equal(legacy.find(e => e.type === 'content_block_delta' && e.delta.type === 'signature_delta')?.delta.signature, 'sig-gar');
  const legacyRedacted = await parse(messagesResponse(describeFrames(
    awsFrame('reasoningContentEvent', { redactedContent: 'REDACTED_GAR' }),
    awsFrame('assistantResponseEvent', { content: 'ok' }),
    awsFrame('metadataEvent', { stopReason: 'END_TURN' })).body,
    { id: model }, new Map()));
  assert.equal(legacyRedacted.find(e => e.type === 'content_block_start' && e.content_block.type === 'redacted_thinking')?.content_block.data, 'REDACTED_GAR');
  const created = await parse(messagesResponse(describeEvents(
    { type: 'response.reasoning_text.delta', delta: 'thinking' },
    { type: 'response.output_item.done', item: { type: 'reasoning',
      encrypted_content: JSON.stringify({ reasoningText: { text: 'thinking', signature: 'sig-cr' } }) } },
    { type: 'response.output_text.delta', delta: 'ok' },
    { type: 'response.completed', response: { status: 'completed', usage: {} } }).body,
    { id: model }, new Map(), { decode: decodeResponsesEvents }));
  assert.equal(created.find(e => e.type === 'content_block_delta' && e.delta.type === 'signature_delta')?.delta.signature, 'sig-cr');
  const createdRedacted = await parse(messagesResponse(describeEvents(
    { type: 'response.output_item.done', item: { type: 'reasoning',
      encrypted_content: JSON.stringify({ redactedContent: 'REDACTED_CR' }) } },
    { type: 'response.output_text.delta', delta: 'ok' },
    { type: 'response.completed', response: { status: 'completed', usage: {} } }).body,
    { id: model }, new Map(), { decode: decodeResponsesEvents }));
  assert.equal(createdRedacted.find(e => e.type === 'content_block_start' && e.content_block.type === 'redacted_thinking')?.content_block.data, 'REDACTED_CR');
});

test('CreateResponse error events are classified without leaking upstream text', async () => {
  const secret = 'PRIVATE_CREATE_RESPONSE_DETAIL';
  const cases = [
    [{ type: 'response.failed', response: { status: 'failed', error: { type: 'too_many_requests', code: 'rate_limit_exceeded', message: secret, retryAfterMilliseconds: 12_000 } } }, 'RATE_LIMIT', 429, 12_000],
    [{ type: 'error', error: { code: 'context_length_exceeded', message: secret } }, 'CONTEXT_WINDOW_EXCEEDED', 413, undefined],
    [{ type: 'error', error: { code: 'credit_balance_exhausted', message: secret } }, 'QUOTA', 402, undefined],
    [{ type: 'error', error: { code: 'server_is_overloaded', message: secret } }, 'SERVER', 503, undefined],
  ];
  for (const [event, code, status, retryAfterMs] of cases) {
    const reply = messagesResponse(describeEvents(event).body, { id: model }, new Map(), { decode: decodeResponsesEvents });
    await assert.rejects(reply.text(), error => {
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.equal(error.retryAfterMs, retryAfterMs);
      assert.doesNotMatch(error.message, /PRIVATE_CREATE_RESPONSE/);
      return true;
    });
  }
  const incomplete = messagesResponse(describeEvents({ type: 'response.incomplete', response: { status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' }, usage: {} } }).body, { id: model }, new Map(), { decode: decodeResponsesEvents });
  assert.match(await incomplete.text(), /"stop_reason":"max_tokens"/);
});

test('directFetch uses the CreateResponse route and headers by default for a session', async () => {
  const seen = [];
  const encoder = new TextEncoder();
  const fetcher = async (url, init) => {
    seen.push({ url: String(url), init });
    return new Response(new ReadableStream({ start(c) {
      c.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"ok"}\n\n'));
      c.enqueue(encoder.encode('data: {"type":"response.completed","response":{"status":"completed","usage":{}}}\n\n'));
      c.close();
    } }), { headers: { 'content-type': 'text/event-stream' } });
  };
  const response = await directFetch({ row: { id: model, inputModalities: ['text'], efforts: [] }, tuning: { sessionId: 'session-a' },
    credential: async () => ({ region: 'us-east-1', auth: { token: 'fixture-token', profileArn: 'arn:aws:codewhisperer:us-east-1:000000000000:profile/fixture' } }), fetcher })(
    new Request('https://dsh-kiro-adapter.invalid/v1/messages', { method: 'POST', body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hi' }] }) }));
  assert.match(await response.text(), /"text":"ok"/);
  assert.equal(seen[0].url, 'https://runtime.us-east-1.kiro.dev/v1/responses');
  assert.equal(seen[0].init.headers['x-amzn-kiro-origin'], 'AI_EDITOR');
  assert.equal(seen[0].init.headers['x-amzn-kiro-profile'], 'arn:aws:codewhisperer:us-east-1:000000000000:profile/fixture');
  const body = JSON.parse(seen[0].init.body);
  assert.equal(body.model, model);
  assert.equal(body.profileArn, 'arn:aws:codewhisperer:us-east-1:000000000000:profile/fixture');
  assert.equal(body.metadata['kiro:conversation_id'], conversationIdFor('session-a'));
});

test('an undeclared tool call is forwarded to the host tool layer instead of failing the stream', async () => {
  const upstream = describeFrames(awsFrame('toolUseEvent', { toolUseId: 'toolu_demo', name: 'unexpected', input: {} }));
  const reply = messagesResponse(upstream.body, { id: model }, new Map());
  const sse = await reply.text();
  const events = sse.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  assert.equal(events.find(e => e.type === 'content_block_start')?.content_block?.name, 'unexpected');
  assert.equal(events.find(e => e.type === 'message_delta')?.delta?.stop_reason, 'tool_use');
  const malformedId = messagesResponse(describeFrames(awsFrame('toolUseEvent', { toolUseId: 'x'.repeat(161), name: 'lookup', input: '{}' })).body,
    { id: model }, new Map([['lookup', 'lookup']]));
  await assert.rejects(malformedId.text(), { code: 'INVALID_RESPONSE' });
});

test('cancelling the Messages response aborts the underlying binary fetch signal', async () => {
  const upstream = new AbortController();
  const body = new ReadableStream({ start(c) { upstream.signal.addEventListener('abort', () => c.error(upstream.signal.reason), { once: true }); } });
  const reply = messagesResponse(body, { id: model }, new Map(), { signal: upstream.signal, cancel: () => upstream.abort() });
  const reader = reply.body.getReader();
  assert.equal((await reader.read()).done, false);
  await reader.cancel();
  assert.equal(upstream.signal.aborted, true);
});

test('DSH replays native tool results to Kiro without replaying reasoning as text', async t => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(LlmRuntime);
  await root.plugin(ctx => { ctx.provide('credentials'); ctx.set('credentials', { resolve: async () => ({ value: token }) }); });
  const bodies = [];
  const reasoning = 'FIXTURE_REASONING_NOT_FOR_REPLAY';
  const assistantText = 'FIXTURE_ASSISTANT_TEXT';
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(typeof url, 'string');
    assert.equal(init.headers.authorization, `Bearer ${token}`);
    if (url === 'https://management.us-east-1.kiro.dev/?origin=KIRO_CLI') return Response.json({ models: [row] });
    if (url === 'https://runtime.us-east-1.kiro.dev/v1/responses') return Response.json({ message: 'Not Found' }, { status: 404 });
    assert.equal(url, 'https://runtime.us-east-1.kiro.dev/generateAssistantResponse');
    const body = JSON.parse(init.body);
    bodies.push(body);
    const context = body.conversationState.currentMessage.userInputMessage.userInputMessageContext;
    const wireName = context.tools[0].toolSpecification.name;
    assert.match(wireName, /^[A-Za-z][A-Za-z0-9_]{0,63}$/);
    return bodies.length === 1 ? describeFrames(
      awsFrame('reasoningContentEvent', { text: reasoning }),
      awsFrame('assistantResponseEvent', { content: assistantText }),
      awsFrame('toolUseEvent', { toolUseId: 'toolu_demo', name: wireName, input: '{"query":' }),
      awsFrame('toolUseEvent', { input: '"alpha"}', stop: true }),
    ) : describeFrames(awsFrame('assistantResponseEvent', { content: 'KIRO_DSH_TOOL_OK' }));
  });
  const { mkdtempDisposable } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const stateDir = await mkdtempDisposable(join(tmpdir(), 'dsh-kiro-direct-history-'));
  t.after(() => stateDir.remove());
  await root.plugin(plugin, { mode: 'direct', statePath: join(stateDir.path, 'state.json') });
  const provider = 'kiro-native';
  const initial = { role: 'user', content: [{ type: 'text', text: 'Test lookup' }] };
  const tools = [{ name: tool, description: 'Test lookup', parameters: { type: 'object' } }];
  async function turn(messages) {
    const events = [];
    for await (const c of root.llm.stream({ provider, model, messages, tools, signal: AbortSignal.timeout(5000) })) events.push(c);
    return { content: events.filter(c => c.type === 'block-end').map(c => c.block), finish: events.at(-1) };
  }
  const a = await turn([initial]);
  assert.equal(a.finish?.reason?.kind, 'tool-calls', JSON.stringify(a.finish));
  assert.deepEqual(a.content.slice(0, 2), [{ type: 'reasoning', text: reasoning }, { type: 'text', text: assistantText }]);
  assert.equal(a.finish.replayState.blocks[0].thinkingSignature, '');
  const call = a.content.find(c => c.type === 'tool-call');
  assert.equal(call?.name, tool);
  assert.deepEqual(JSON.parse(call.arguments), { query: 'alpha' });
  const prior = createAssistantMessage({ content: a.content, source: { provider, model, replayState: a.finish.replayState } });
  const result = createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: 'KIRO_DSH_TOOL_OK' }], isError: false });
  const b = await turn([initial, prior, result]);
  assert.equal(b.finish?.reason?.kind, 'stop');
  assert.equal(b.content[0]?.text, 'KIRO_DSH_TOOL_OK');
  const state = bodies[1].conversationState;
  assert.equal(JSON.stringify(bodies[1]).includes(reasoning), false);
  assert.equal(state.history.at(-1).assistantResponseMessage.content, assistantText);
  assert.equal(state.history.at(-1).assistantResponseMessage.toolUses[0].toolUseId, state.currentMessage.userInputMessage.userInputMessageContext.toolResults[0].toolUseId);
  assert.equal(prior.content[0].text, reasoning);
});

test('real SDK projection cannot swap results when distinct DSH tool IDs normalize to the same ID', async t => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(LlmRuntime);
  await root.plugin(ctx => { ctx.provide('credentials'); ctx.set('credentials', { resolve: async () => ({ value: token }) }); });
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === 'https://management.us-east-1.kiro.dev/?origin=KIRO_CLI') return Response.json({ models: [row] });
    if (url === 'https://runtime.us-east-1.kiro.dev/v1/responses') return Response.json({ message: 'Not Found' }, { status: 404 });
    assert.equal(url, 'https://runtime.us-east-1.kiro.dev/generateAssistantResponse');
    bodies.push(JSON.parse(init.body));
    return describeFrames(awsFrame('assistantResponseEvent', { content: 'done' }));
  });
  const { mkdtempDisposable } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const stateDir = await mkdtempDisposable(join(tmpdir(), 'dsh-kiro-tool-collision-'));
  t.after(() => stateDir.remove());
  await root.plugin(plugin, { mode: 'direct', statePath: join(stateDir.path, 'state.json') });
  const ids = ['toolu_a:b', 'toolu_a?b'];
  const prior = createAssistantMessage({ content: ids.map((id, i) => ({ type: 'tool-call', id, name: tool, arguments: JSON.stringify({ i }) })),
    source: { provider: 'kiro-native', model } });
  // Reverse the result order (each callId still identifies its call): pairing must
  // follow the original IDs, not the arrival order of the result messages.
  const results = ids.map((callId, i) => createToolResultMessage({ callId, content: [{ type: 'text', text: `RESULT_${i}` }], isError: false })).reverse();
  const chunks = await Array.fromAsync(root.llm.stream({ provider: 'kiro-native', model,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'history' }] }, prior, ...results],
    tools: [{ name: tool, description: 'fixture', parameters: { type: 'object' } }], signal: AbortSignal.timeout(5000) }));
  assert.equal(chunks.at(-1)?.reason?.kind, 'stop', JSON.stringify(chunks.at(-1)));
  const state = bodies[0].conversationState;
  const calls = state.history.at(-1).assistantResponseMessage.toolUses;
  const sent = state.currentMessage.userInputMessage.userInputMessageContext.toolResults;
  assert.notEqual(calls[0].toolUseId, calls[1].toolUseId);
  assert.deepEqual(sent.map(r => [r.toolUseId, r.content[0].text]), calls.map((c, i) => [c.toolUseId, `RESULT_${i}`]));
});

test('signed reasoning replay reaches the next CreateResponse request as encrypted reasoning', async t => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(LlmRuntime);
  await root.plugin(ctx => { ctx.provide('credentials'); ctx.set('credentials', { resolve: async () => ({ value: token }) }); });
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === 'https://management.us-east-1.kiro.dev/?origin=KIRO_CLI') return Response.json({ models: [row] });
    assert.equal(url, 'https://runtime.us-east-1.kiro.dev/v1/responses');
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) return describeEvents(
      { type: 'response.reasoning_text.delta', delta: 'PLAN' },
      { type: 'response.output_item.done', item: { type: 'reasoning',
        encrypted_content: JSON.stringify({ reasoningText: { text: 'PLAN', signature: 'SIG' } }) } },
      { type: 'response.output_text.delta', delta: 'ANSWER' },
      { type: 'response.completed', response: { status: 'completed', usage: {} } },
    );
    return describeEvents(
      { type: 'response.output_text.delta', delta: 'DONE' },
      { type: 'response.completed', response: { status: 'completed', usage: {} } },
    );
  });
  const { mkdtempDisposable } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const stateDir = await mkdtempDisposable(join(tmpdir(), 'dsh-kiro-reasoning-replay-'));
  t.after(() => stateDir.remove());
  await root.plugin(plugin, { mode: 'direct', statePath: join(stateDir.path, 'state.json') });
  const provider = 'kiro-native';
  const initial = { role: 'user', content: [{ type: 'text', text: 'Hi' }] };
  const run = messages => Array.fromAsync(root.llm.stream({ provider, model, messages, signal: AbortSignal.timeout(5000) }));
  const first = await run([initial]);
  const finish = first.at(-1);
  assert.equal(finish.reason.kind, 'stop', JSON.stringify(finish));
  assert.equal(finish.replayState.blocks[0].thinkingSignature, 'SIG');
  const prior = createAssistantMessage({ content: first.filter(c => c.type === 'block-end').map(c => c.block),
    source: { provider, model, replayState: finish.replayState } });
  await run([initial, prior, { role: 'user', content: [{ type: 'text', text: 'next' }] }]);
  assert.equal(bodies.length, 2);
  const reasoning = bodies[1].input.find(item => item.type === 'reasoning');
  assert.ok(reasoning, JSON.stringify(bodies[1].input));
  assert.equal(reasoning.encrypted_content, JSON.stringify({ reasoningText: { text: 'PLAN', signature: 'SIG' } }));
  assert.ok(bodies[1].input.indexOf(reasoning) < bodies[1].input.findIndex(item => item.role === 'assistant' && item.content === 'ANSWER'));
});

test('direct profile keeps the modern image policy and adds a static raw-byte cap only on rc.1', () => {
  const [catalogRow] = directModelCatalog([{ models: [row] }]);
  const profileFor = maxRequestImageBytes => directProfile(catalogRow, 'kiro-native', { mode: 'normal', maxRetries: 0 }, { maxRequestImageBytes });
  for (const [budget, cap] of [
    [undefined, 375_000], [20_000_000, 750_000], [10_000_079, 375_000], // a partial base64 quantum adds no raw bytes
    [200_000_000, 3_750_000], // never exceed the per-image cap, even above the configurable range
  ]) {
    const profile = profileFor(budget);
    assert.equal(profile.maxImageBytes, 3_750_000);
    assert.equal(profile.requestImageBudgetCount, 20);
    assert.equal(profile.maxRequestImages, 50);
    assert.equal(profile.imageOffloadCountQuantum, 10);
    assert.equal(profile.maxRequestImageBytes, budget ?? 10_000_000);
    assert.equal(profile.requestImagePixelBudget, 4_000_000);
    if (rc1) assert.equal(profile.requestImageMaxBytes, cap);
    else assert.ok(!('requestImageMaxBytes' in profile));
  }
  if (rc1) for (const invalid of [NaN, 79]) assert.throws(() => profileFor(invalid), { code: 'INVALID_CONFIG' });
});

test('direct image targets use a freshly authenticated in-memory catalog, never a stale file', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const image = { attachmentId: 'fixture-attachment', mediaType: 'image/png', bytes: 3_000_000, width: 4000, height: 3000 };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ models: [row] }));
  async function run(maxRequestImageBytes) {
    const root = new Context();
    t.after(() => root.fiber.dispose());
    await root.plugin(LlmRuntime);
    await root.plugin(ctx => { ctx.provide('credentials'); ctx.set('credentials', { resolve: async () => ({ value: token }) }); });
    const stateDir = await mkdtemp(join(tmpdir(), 'dsh-kiro-image-target-'));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    await root.plugin(plugin, { mode: 'direct', statePath: join(stateDir, 'state.json'), ...(maxRequestImageBytes ? { maxRequestImageBytes } : {}) });
    const discovered = await root.get('kiroProvider').invoke({ op: 'refresh' });
    assert.equal(discovered.ok, true);
    const advertised = await root.llm.listModels('kiro-native');
    assert.ok(advertised.some(info => info.id === model));
    return root.llm.imageRequestTarget('kiro-native', model, image);
  }
  // The host owns the resize policy; 0.4 additionally caps image dimensions.
  // Verify the provider still reaches the real image route with the byte
  // budget and respects the 4M pixel limit without pinning host rounding.
  for (const [budget, perImage] of [[undefined, 375_000], [50_000_000, 1_875_000]]) {
    const { width, height, ...limits } = await run(budget);
    assert.ok(Number.isSafeInteger(width) && Number.isSafeInteger(height));
    assert.ok(width > 0 && height > 0 && width < image.width && height < image.height);
    assert.ok(width * height <= 4_000_000);
    assert.ok(Math.abs(width * image.height / image.width - height) <= 1);
    assert.deepEqual(limits, rc1 ? { maxBytes: perImage } : { maxImageBytes: perImage, imageTargetBytes: perImage });
  }
});

test('promptOf preserves multiple system messages and distinguishes section replacement, retirement, and reset', () => {
  const legacy = [
    { role: 'system', content: [{ type: 'text', text: 'BASELINE_RULES' }] },
    { role: 'system', content: [{ type: 'text', text: 'DELTA_SECTION_ONE' }] },
    { role: 'system', content: [{ type: 'text', text: 'DELTA_SECTION_TWO' }] },
  ];
  const prompt = promptOf({ messages: [...legacy, { role: 'user', content: [{ type: 'text', text: 'hello' }] }] });
  const positions = ['BASELINE_RULES', 'DELTA_SECTION_ONE', 'DELTA_SECTION_TWO'].map(marker => {
    const at = prompt.indexOf(marker);
    assert.ok(at >= 0, `missing system text ${marker}`);
    return at;
  });
  assert.ok(positions[0] < positions[1] && positions[1] < positions[2], 'system messages must keep their order');
  const withSystemField = promptOf({ system: 'FIELD_SYSTEM', messages: legacy });
  assert.ok(withSystemField.indexOf('FIELD_SYSTEM') >= 0);
  assert.ok(withSystemField.indexOf('BASELINE_RULES') >= 0);

  const parseHistory = text => JSON.parse(text.slice(text.indexOf('\n') + 1));
  const initial = {
    role: 'system',
    content: [{ type: 'text', text: 'RED' }],
    source: { kind: 'system-prompt', sections: [{ name: 'format', state: 'active', order: 0, contentIndex: 0 }] },
  };
  const userTurn = { role: 'user', content: [{ type: 'text', text: 'check' }] };
  const replacedPrompt = promptOf({
    messages: [
      initial,
      {
        role: 'system',
        content: [{ type: 'text', text: 'BLUE' }],
        source: { kind: 'system-prompt', sections: [{ name: 'format', state: 'active', order: 0, contentIndex: 0 }] },
      },
      userTurn,
    ],
  });
  const addedPrompt = promptOf({
    messages: [
      initial,
      {
        role: 'system',
        content: [{ type: 'text', text: 'BLUE' }],
        source: { kind: 'system-prompt', sections: [{ name: 'independent-format', state: 'active', order: 1, contentIndex: 0 }] },
      },
      userTurn,
    ],
  });
  assert.notEqual(replacedPrompt, addedPrompt, 'same-name replacement with empty notice must differ from independent section addition');
  const replacedHistory = parseHistory(replacedPrompt);
  assert.equal(replacedHistory[0].sections[0].state, 'active');
  assert.equal(replacedHistory[0].sections[0].name, 'format');
  assert.equal(replacedHistory[1].sections[0].state, 'replaced');
  assert.equal(replacedHistory[1].sections[0].name, 'format');
  const addedHistory = parseHistory(addedPrompt);
  assert.equal(addedHistory[1].sections[0].state, 'active');
  assert.equal(addedHistory[1].sections[0].name, 'independent-format');

  const retiredHistory = parseHistory(promptOf({
    messages: [
      initial,
      {
        role: 'system',
        content: [{ type: 'text', text: 'The earlier instructions from format no longer apply.' }],
        source: { kind: 'system-prompt', sections: [{ name: 'format', state: 'retired', noticeIndex: [0] }] },
      },
      {
        role: 'system',
        content: [
          { type: 'text', text: 'From this point onward, the following complete system prompt replaces all earlier system-prompt sections.' },
          { type: 'text', text: 'ONLY_NEW' },
        ],
        source: { kind: 'system-prompt', reset: true, complete: true, sections: [{ name: 'format', state: 'active', order: 0, contentIndex: 1 }] },
      },
      userTurn,
    ],
  }));
  assert.deepEqual(retiredHistory[1].sections, [{ name: 'format', state: 'retired', notices: ['The earlier instructions from format no longer apply.'] }]);
  assert.equal(retiredHistory[2].reset, true);
  assert.equal(retiredHistory[2].complete, true);
  assert.deepEqual(retiredHistory[2].notices, ['From this point onward, the following complete system prompt replaces all earlier system-prompt sections.']);
  assert.deepEqual(retiredHistory[2].sections, [{ name: 'format', order: 0, state: 'active', text: 'ONLY_NEW' }]);
});

test('direct stream translates contextUsageEvent and metadata tokenUsage into DSH usage chunks', async t => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(LlmRuntime);
  await root.plugin(ctx => { ctx.provide('credentials'); ctx.set('credentials', { resolve: async () => ({ value: token }) }); });
  let turnIndex = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === 'https://management.us-east-1.kiro.dev/?origin=KIRO_CLI') return Response.json({ models: [row] });
    if (url === 'https://runtime.us-east-1.kiro.dev/v1/responses') return Response.json({ message: 'Not Found' }, { status: 404 });
    turnIndex++;
    if (turnIndex === 1) {
      // Kiro OAuth/session traffic commonly sends contextUsageEvent without metadataEvent.tokenUsage.
      return describeFrames(
        awsFrame('assistantResponseEvent', { content: '0123456789ab' }),
        awsFrame('contextUsageEvent', { contextUsagePercentage: 12.8 }),
      );
    }
    if (turnIndex === 2) {
      // Exact disjoint tokenUsage counts must win over contextUsagePercentage without double-counting.
      return describeFrames(
        awsFrame('assistantResponseEvent', { content: 'cached reply' }),
        awsFrame('metadataEvent', { stopReason: 'END_TURN', tokenUsage: { uncachedInputTokens: 0, outputTokens: 45, cacheReadInputTokens: 50_000, contextUsagePercentage: 9 } }),
        awsFrame('contextUsageEvent', { contextUsagePercentage: 9 }),
      );
    }
    if (turnIndex === 3) {
      return describeFrames(
        awsFrame('assistantResponseEvent', { content: 'abcd' }),
        awsFrame('metadataEvent', { tokenUsage: { outputTokens: 20, totalTokens: 1_520 } }),
      );
    }
    if (turnIndex === 5) return describeFrames(awsFrame('assistantResponseEvent', { content: 'complete' }),
      awsFrame('metadataEvent', { stopReason: 'END_TURN', tokenUsage: { inputTokens: 300_000, outputTokens: 2 } }));
    // Placeholder zero tokenUsage counts must still fall back to contextUsagePercentage.
    return describeFrames(
      awsFrame('assistantResponseEvent', { content: '01234567' }),
      awsFrame('metadataEvent', { tokenUsage: { uncachedInputTokens: 0, outputTokens: 0 } }),
      awsFrame('contextUsageEvent', { contextUsagePercentage: 10 }),
    );
  });
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-kiro-direct-usage-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await root.plugin(plugin, { mode: 'direct', statePath: join(stateDir, 'state.json'), modelDefaults: [{ id: model, contextTier: 'standard' }] });

  const call = await root.llm.prepareCall({ provider: 'kiro-native', model }, AbortSignal.timeout(5000));
  assert.equal(call.context?.contextWindow, 256_000);

  async function expectUsage(counts) {
    const events = await Array.fromAsync(root.llm.stream({ provider: 'kiro-native', model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], signal: AbortSignal.timeout(5000) }));
    // The distributed mobile rc.1 build carries a raw-frame hook; the public
    // npm rc.1's Usage type omits `reported`. The mobile pack gate explicitly
    // requires it, and any rc.1 host emitting it must retain exact counts.
    const actual = events.filter(c => c.type === 'usage').map(c => c.usage);
    const expectReported = rc1 && (process.env.KIRO_REQUIRE_MOBILE_REPORTED === '1'
      || actual.some(usage => Object.hasOwn(usage, 'reported')));
    const expected = expectReported ? { ...counts, reported: { inputTokens: counts.inputTokens, outputTokens: counts.outputTokens,
      cacheReadTokens: counts.cacheReadTokens ?? 0, cacheWriteTokens: counts.cacheWriteTokens ?? 0 } } : counts;
    assert.deepEqual(actual, [expected]);
    assert.equal(events.at(-1)?.reason?.kind, 'stop');
  }

  // Turn 1: 12.8% of native 1_000_000 window (NOT the 256_000 planning tier).
  await expectUsage({ inputTokens: 128_000, outputTokens: 3, totalTokens: 128_003 });
  // Turn 2: exact zero uncached input, distinct from the 50_000 cached tokens.
  await expectUsage({ inputTokens: 0, outputTokens: 45, cacheReadTokens: 50_000, totalTokens: 50_045 });
  // Turn 3: totalTokens (1_520) - outputTokens (20) = 1_500 inputTokens.
  await expectUsage({ inputTokens: 1_500, outputTokens: 20, totalTokens: 1_520 });
  // Turn 4: placeholder zeros still fall back to 10% of 1_000_000.
  await expectUsage({ inputTokens: 100_000, outputTokens: 2, totalTokens: 100_002 });
  // Turn 5: exceeding the planning tier is not upstream context overflow.
  await expectUsage({ inputTokens: 300_000, outputTokens: 2, totalTokens: 300_002 });
});
