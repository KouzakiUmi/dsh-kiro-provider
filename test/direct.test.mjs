import assert from 'node:assert/strict';
import metadata from '../package.json' with { type: 'json' };
import { crc32 } from 'node:zlib';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { LlmRuntime, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm';
import { discoverDirect, discoverSession, directModelCatalog, openDirectStream, sessionCredential } from '../src/direct-http.mjs';
import { decodeFrames, messagesResponse } from '../src/direct-stream.mjs';
import { directWire, nameMap } from '../src/direct-wire.mjs';
import { directProfile } from '../src/direct.mjs';
import { promptOf } from '../lib/adapter.mjs';
import * as plugin from '../lib/index.mjs';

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

test('client rejection stops without trying another identity', async () => {
  let attempts = 0;
  await assert.rejects(openDirectStream({ token, region: 'us-east-1', wire: {}, fetcher: async (_url, init) => {
    assert.equal(init.headers['user-agent'], `${metadata.name}/${metadata.version}`); ++attempts;
    return Response.json({ message: 'This version of Kiro is no longer supported' }, { status: 403 });
  } }), { code: 'CLIENT_UPGRADE_REQUIRED' });
  assert.equal(attempts, 1);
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
});

test('split AWS frames validate their checksums and reject truncation', async () => {
  const original = awsFrame('assistantResponseEvent', { content: 'hello' });
  for await (const frame of decodeFrames(describeFrames(original).body)) assert.equal(frame.value.content, 'hello');
  for (const breakage of [original.subarray(0, -1), Buffer.from(original).fill(255, original.length - 2)]) {
    await assert.rejects(async () => { for await (const _ of decodeFrames(describeFrames(breakage).body)) { /* consume */ } }, { code: 'MALFORMED_RESPONSE' });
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
    await assert.rejects(async () => { for (;;) { const { value, done } = await reader.read(); if (done) break; seen += Buffer.from(value); } }, { code: 'MALFORMED_RESPONSE' });
    assert.equal(failure?.code, 'MALFORMED_RESPONSE');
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
    [awsFrame('tool', {}, { ':event-type': 'assistantResponseEvent' }), 'MALFORMED_RESPONSE'],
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
  await assert.rejects(reply('END_TURN'), { code: 'MALFORMED_RESPONSE' });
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
  assert.equal(names.reverse.has(names.toWire('old-search')), false);
  const [ok, error] = current.userInputMessageContext.toolResults;
  assert.deepEqual(ok, { toolUseId: 'c0', status: 'success', content: [{ text: exact }] });
  assert.equal(error.toolUseId, 'c1'); assert.equal(error.status, 'error');
  const sent = error.content[0].text;
  assert.ok(sent.length <= limit && sent.isWellFormed()); assert.match(sent, /^start:/); assert.match(sent, /omitted/); assert.match(sent, /:result-marker$/);
  assert.equal(current.content, 'my follow-up'); assert.equal(current.images[0].source.bytes, 'AA==');
});

test('wire tool aliases handle hyphens, length, collisions and invalid starts', () => {
  const long = `mcp__${'x'.repeat(100)}`;
  const first = nameMap([tool, long, '9name'], []);
  assert.equal(first.reverse.get(first.toWire(tool)), tool);
  assert.notEqual(first.toWire(tool), tool);
  assert.match(first.toWire(long), /^[A-Za-z][A-Za-z0-9_]{0,63}$/);
  const occupied = first.toWire(tool);
  assert.notEqual(nameMap([tool, occupied], []).toWire(tool), occupied);
});

test('binary transport fails instead of making an unknown tool callable', async () => {
  const upstream = describeFrames(awsFrame('toolUseEvent', { toolUseId: 'toolu_demo', name: 'unexpected', input: {} }));
  const reply = messagesResponse(upstream.body, { id: model }, new Map());
  await assert.rejects(reply.text(), { code: 'INVALID_RESPONSE' });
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
    const body = JSON.parse(init.body);
    if (url === 'https://management.us-east-1.kiro.dev/?origin=KIRO_CLI') return Response.json({ models: [row] });
    assert.equal(url, 'https://runtime.us-east-1.kiro.dev/generateAssistantResponse');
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

test('direct profile matches the 0.2.3 ResolvedPiAiProviderProfile image budget contract', () => {
  const [catalogRow] = directModelCatalog([{ models: [row] }]);
  const profile = directProfile(catalogRow, 'kiro-native', { mode: 'normal', maxRetries: 0 });
  assert.equal(profile.maxImageBytes, 3_750_000);
  assert.equal(profile.requestImageBudgetCount, 20);
  assert.equal(profile.maxRequestImages, 50);
  assert.equal(profile.imageOffloadCountQuantum, 10);
  assert.equal(profile.maxRequestImageBytes, 10_000_000);
  assert.equal(profile.requestImagePixelBudget, 4_000_000);
  assert.ok(!('requestImageMaxBytes' in profile));
  assert.equal(directProfile(catalogRow, 'kiro-native', {}, { maxRequestImageBytes: 20_000_000 }).maxRequestImageBytes, 20_000_000);
});

test('registered direct adapter reports finite imageRequestTarget values that follow the byte budget', async t => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const signature = JSON.stringify(['direct', 'us-east-1', 'KIRO_API_KEY']);
  const rows = directModelCatalog([{ models: [row] }]);
  const catalog = { rows: rows.map(({ id, name, contextWindow, maxTokens, efforts, inputModalities }) => ({ id, name, contextWindow, maxTokens, efforts, inputModalities })), cli: null };
  const image = { attachmentId: 'fixture-attachment', mediaType: 'image/png', bytes: 3_000_000, width: 4000, height: 3000 };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ models: [row] }));
  async function run(maxRequestImageBytes) {
    const root = new Context();
    t.after(() => root.fiber.dispose());
    await root.plugin(LlmRuntime);
    await root.plugin(ctx => { ctx.provide('credentials'); ctx.set('credentials', { resolve: async () => ({ value: token }) }); });
    const stateDir = await mkdtemp(join(tmpdir(), 'dsh-kiro-image-target-'));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    await writeFile(join(stateDir, 'state.json'), JSON.stringify({ version: 1, entries: { [`catalog:${signature}`]: { value: catalog, at: Date.now() } } }), { mode: 0o600 });
    await root.plugin(plugin, { mode: 'direct', statePath: join(stateDir, 'state.json'), ...(maxRequestImageBytes ? { maxRequestImageBytes } : {}) });
    // listModels awaits the persisted snapshot load; imageRequestTarget itself is synchronous.
    const advertised = await root.llm.listModels('kiro-native');
    assert.ok(advertised.some(info => info.id === model));
    const target = root.llm.imageRequestTarget('kiro-native', model, image);
    for (const key of ['width', 'height', 'maxImageBytes', 'imageTargetBytes']) {
      assert.ok(Number.isFinite(target[key]) && Number.isInteger(target[key]) && target[key] > 0, `${key} must be a finite positive integer, got ${target[key]}`);
    }
    return target;
  }
  // Default 10_000_000 request budget: floor(10_000_000 / 20 / 4) * 3 = 375_000 per image.
  const base = await run();
  assert.equal(base.maxImageBytes, 375_000);
  assert.equal(base.imageTargetBytes, 375_000);
  // 50_000_000 request budget: floor(50_000_000 / 20 / 4) * 3 = 1_875_000, still under the 3_750_000 hard cap.
  const large = await run(50_000_000);
  assert.equal(large.maxImageBytes, 1_875_000);
  assert.equal(large.imageTargetBytes, 1_875_000);
  // Dimensions scale down to the pixel budget rather than producing NaN or zero.
  assert.ok(base.width * base.height <= 4_000_000);
  assert.ok(base.width < 4000 && base.height < 3000);
  assert.equal(base.width, large.width);
  assert.equal(base.height, large.height);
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

  const collectStream = async () => {
    const events = [];
    for await (const c of root.llm.stream({ provider: 'kiro-native', model, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], signal: AbortSignal.timeout(5000) })) events.push(c);
    return events;
  };

  // Turn 1: 12.8% of native 1_000_000 window = 128_000 inputTokens (NOT scaled by 256_000 tier).
  const first = await collectStream();
  const usage1 = first.find(c => c.type === 'usage')?.usage;
  assert.equal(usage1?.inputTokens, 128_000);
  assert.equal(usage1?.outputTokens, 3);
  assert.equal(usage1?.totalTokens, 128_003);

  // Turn 2: exact uncachedInputTokens: 0 + cacheReadTokens: 50_000 + outputTokens: 45.
  const second = await collectStream();
  const usage2 = second.find(c => c.type === 'usage')?.usage;
  assert.deepEqual(usage2, { inputTokens: 0, outputTokens: 45, cacheReadTokens: 50_000, totalTokens: 50_045 });

  // Turn 3: totalTokens (1_520) - outputTokens (20) = 1_500 inputTokens.
  const third = await collectStream();
  const usage3 = third.find(c => c.type === 'usage')?.usage;
  assert.deepEqual(usage3, { inputTokens: 1_500, outputTokens: 20, totalTokens: 1_520 });

  // Turn 4: placeholder zero tokenUsage still falls back to 10% of 1_000_000 = 100_000.
  const fourth = await collectStream();
  const usage4 = fourth.find(c => c.type === 'usage')?.usage;
  assert.deepEqual(usage4, { inputTokens: 100_000, outputTokens: 2, totalTokens: 100_002 });

  // A complete reply inside the native window is not an upstream overflow,
  // even though its observed usage exceeds the user's local planning tier.
  const fifth = await collectStream();
  assert.equal(fifth.find(c => c.type === 'usage')?.usage.inputTokens, 300_000);
  assert.equal(fifth.at(-1)?.reason?.kind, 'stop');
});
