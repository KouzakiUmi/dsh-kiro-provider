// Run the same built provider against both hosts, including their distinct profile/target/usage contracts.
// No user profile, credential service, real CLI or remote inference is used.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { Context } from '@deepseek-ai/cordis';
import { LlmRuntime } from '@deepseek-ai/dsh-llm';
import piCore from '@deepseek-ai/dsh-llm-pi-ai/package.json' with { type: 'json' };
import { directModelCatalog } from '../lib/direct-http.mjs';
import { directProfile } from '../lib/direct.mjs';
import * as plugin from '../lib/index.mjs';
import metadata from '../package.json' with { type: 'json' };

const rc1 = piCore.version === '0.2.2-rc.1';
const provider = 'kiro-native';
const model = 'compat-vision';
const catalog = { models: [{ modelId: model, tokenLimits: { maxInputTokens: 1_000_000, maxOutputTokens: 64000 }, supportedInputTypes: ['TEXT', 'IMAGE'] }] };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOoD1D4DwAEMAHvFpPSgQAAAABJRU5ErkJggg==', 'base64');
const image = { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 3_000_000, width: 4000, height: 3000 };
const turns = [
  { text: '0123456789ab', percent: 12.8, counts: [128_000, 3, 128_003] },
  { text: 'cached reply', raw: { uncachedInputTokens: 0, outputTokens: 45, cacheReadInputTokens: 50_000 }, percent: 9, counts: [0, 45, 50_045, 50_000] },
  { text: 'abcd', raw: { outputTokens: 20, totalTokens: 1_520 }, counts: [1_500, 20, 1_520] },
  { text: '01234567', raw: { uncachedInputTokens: 0, outputTokens: 0 }, percent: 10, counts: [100_000, 2, 100_002] },
  { text: 'complete', raw: { inputTokens: 300_000, outputTokens: 2 }, counts: [300_000, 2, 300_002] }, // larger than the local tier, still inside the native window
];

function frame(kind, body) {
  const header = (k, v) => Buffer.concat([Buffer.of(k.length), Buffer.from(k), Buffer.of(7, 0, v.length), Buffer.from(v)]);
  const headers = Buffer.concat([header(':message-type', 'event'), header(':event-type', kind)]);
  const data = Buffer.from(JSON.stringify(body));
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(16 + headers.length + data.length);
  prelude.writeUInt32BE(headers.length, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
  const prefix = Buffer.concat([prelude, headers, data]), crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(prefix));
  return Buffer.concat([prefix, crc]);
}

for (const [budget, perImage] of [[undefined, 375_000], [50_000_000, 1_875_000]]) {
  test(`packaged provider: ${budget ?? 'default'} byte budget reaches attachment serialization on ${piCore.version}`, async t => {
    const tuning = budget === undefined ? {} : { maxRequestImageBytes: budget };
    const [row] = directModelCatalog([catalog]);
    const profile = directProfile(row, provider, { mode: 'normal', maxRetries: 0 }, tuning);
    assert.equal(profile.maxRequestImageBytes, budget ?? 10_000_000);
    assert.equal(profile.maxImageBytes, 3_750_000);
    assert.equal(profile.requestImageBudgetCount, 20);
    if (rc1) assert.equal(profile.requestImageMaxBytes, perImage);
    else assert.ok(!('requestImageMaxBytes' in profile));

    const root = new Context(), dir = await mkdtemp(join(tmpdir(), 'kiro-image-contract-'));
    t.after(async () => { await root.fiber.dispose(); await rm(dir, { recursive: true, force: true }); });
    const prepared = [], wires = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.equal(init.headers['user-agent'], `${metadata.name}/${metadata.version}`);
      assert.equal(init.headers.authorization, 'Bearer ksk_fixture_compat_only');
      if (url === 'https://management.us-east-1.kiro.dev/?origin=KIRO_CLI') return Response.json(catalog);
      if (url === 'https://runtime.us-east-1.kiro.dev/v1/responses') return Response.json({ message: 'Not Found' }, { status: 404 });
      assert.equal(url, 'https://runtime.us-east-1.kiro.dev/generateAssistantResponse');
      const turn = turns[wires.length];
      wires.push(JSON.parse(init.body).conversationState.currentMessage.userInputMessage);
      const frames = [frame('assistantResponseEvent', { content: turn.text })];
      if (turn.raw) frames.push(frame('metadataEvent', { tokenUsage: turn.raw }));
      if (turn.percent) frames.push(frame('contextUsageEvent', { contextUsagePercentage: turn.percent }));
      return new Response(Buffer.concat(frames), { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
    });
    await root.plugin(LlmRuntime);
    await root.plugin(ctx => {
      ctx.provide('credentials'); ctx.set('credentials', { resolve: async () => ({ value: 'ksk_fixture_compat_only' }) });
      ctx.provide('attachments'); ctx.set('attachments', {
        imageHostPath: () => undefined,
        async readImageRequest(ref, target) {
          assert.equal(ref.attachmentId, image.attachmentId);
          prepared.push(target);
          return { width: 1, height: 1, bytes: png.length, mediaType: 'image/png', data: png };
        },
      });
    });
    const installed = root.plugin(plugin, { mode: 'direct', statePath: join(dir, 'state.json'), autoOpenBrowser: false,
      ...tuning, modelDefaults: [{ id: model, contextTier: 'standard' }] });
    await installed;
    assert.deepEqual(await root.llm.listProviders(), [{ id: provider, name: 'Kiro Provider' }]);
    assert.equal((await root.get('kiroProvider').invoke({ op: 'detect' })).ok, true);
    const target = root.llm.imageRequestTarget(provider, model, image);
    const { width, height } = target;
    assert.ok(Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0);
    assert.ok(width < image.width && height < image.height && width * height <= 4_000_000);
    assert.deepEqual(target, { width, height, ...(rc1 ? { maxBytes: perImage } : { maxImageBytes: perImage, imageTargetBytes: perImage }) });
    const call = await root.llm.prepareCall({ provider, model }, AbortSignal.timeout(5000));
    assert.equal(call.context?.contextWindow, 256_000); // token estimates must still use the native million-token window
    for (const [i, turn] of (budget ? turns.slice(0, 1) : turns).entries()) {
      const content = [{ type: 'text', text: 'offline fixture' }, ...(i ? [] : [{ type: 'image', attachment: image }])];
      const chunks = await Array.fromAsync(root.llm.stream({ provider, model, messages: [{ role: 'user', content }], signal: AbortSignal.timeout(5000) }));
      assert.equal(chunks.at(-1)?.reason.kind, 'stop', JSON.stringify(chunks.at(-1)));
      assert.equal(chunks.find(c => c.type === 'block-end')?.block.text, turn.text);
      const [inputTokens, outputTokens, totalTokens, cacheReadTokens] = turn.counts;
      const expected = { inputTokens, outputTokens, totalTokens, ...(cacheReadTokens ? { cacheReadTokens } : {}) };
      // The public npm rc.1 type lacks this field; the distributed mobile
      // build's raw-frame hook must still report the exact evidence. The pack
      // gate sets the flag for that build rather than guessing from version.
      const actual = chunks.find(c => c.type === 'usage')?.usage;
      if (rc1 && (process.env.KIRO_REQUIRE_MOBILE_REPORTED === '1' || Object.hasOwn(actual ?? {}, 'reported')))
        expected.reported = { inputTokens, outputTokens, cacheReadTokens: cacheReadTokens ?? 0, cacheWriteTokens: 0 };
      assert.deepEqual(actual, expected);
    }
    assert.deepEqual(prepared, [target]);
    assert.deepEqual(wires[0].images, [{ format: 'png', source: { bytes: png.toString('base64') } }]);
    await installed.dispose();
    assert.deepEqual(await root.llm.listProviders(), []);
    assert.equal(root.get('kiroProvider'), undefined);
  });
}

test(`packaged provider: refresh an Ergo catalog, dispatch its controls and reopen it on ${piCore.version}`, async t => {
  const id = 'amazon-ergo', route = { provider, model: id }, region = 'us-east-1', keyRef = 'FIXTURE_KIRO_SESSION';
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
  const summaries = ['auto', 'concise', 'detailed'];
  const session = { method: 'social', profileArn: `arn:aws:codewhisperer:${region}:000000000000:profile/fixture`,
    accessToken: 'fixture-session-token', expiresAt: Date.now() + 3_600_000 };
  const reasoningProperties = {
    effort: { type: 'string', pattern: '^(low|medium|high|xhigh|max)$', default: 'medium' },
    summary: { type: 'string', enum: summaries, default: 'auto' },
  };
  const page = { models: [{ modelId: id, supportedInputTypes: ['TEXT'], tokenLimits: { maxInputTokens: 1_000_000, maxOutputTokens: 64_000 },
    additionalModelRequestFieldsSchema: { type: 'object', properties: { reasoning: { type: 'object', properties: reasoningProperties } } },
  }] };

  const dir = await mkdtemp(join(tmpdir(), 'kiro-ergo-contract-')), statePath = join(dir, 'state.json');
  const savedHome = process.env.DSH_HOME;
  process.env.DSH_HOME = join(dir, 'dsh-home');
  let root;
  t.after(async () => {
    try { await root?.fiber.dispose(); } finally {
      if (savedHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = savedHome;
      await rm(dir, { recursive: true, force: true });
    }
  });
  // Seed a pre-fix snapshot to ensure migration cannot advertise it under a new credential.
  const staleRow = { id: 'old-account-only', name: 'Old account only', efforts: [], contextWindow: 1_000_000, maxTokens: 64_000, inputModalities: ['text'], adaptive: false };
  const key = `catalog:${JSON.stringify(['session', region, keyRef])}`;
  await writeFile(statePath, JSON.stringify({ version: 1, entries: { [key]: { at: Date.now(), value: { cli: null, rows: [staleRow] } } } }), { mode: 0o600 });

  const wires = [];
  let catalogGets = 0;
  const http = t.mock.method(globalThis, 'fetch', async (url, init) => {
    const target = new URL(url);
    assert.equal(init.headers.authorization, `Bearer ${session.accessToken}`);
    if (target.origin === `https://management.${region}.kiro.dev`) {
      ++catalogGets;
      assert.equal(init.method, 'GET');
      assert.equal(target.pathname, '/List-Available-Models');
      assert.equal(target.searchParams.get('profileArn'), session.profileArn);
      return Response.json(page);
    }
    if (target.href === `https://runtime.${region}.kiro.dev/v1/responses`) return Response.json({ message: 'Not Found' }, { status: 404 });
    assert.equal(target.href, `https://runtime.${region}.kiro.dev/generateAssistantResponse`);
    assert.equal(init.method, 'POST');
    wires.push(JSON.parse(init.body));
    return new Response(frame('assistantResponseEvent', { content: 'offline Ergo reply' }), { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
  });
  // Both SDKs project reasoning out of LlmRuntime.listModels. Observe the real registered
  // adapter's listing without replacing registration, resolution, preparation or dispatch.
  const registration = t.mock.method(LlmRuntime.prototype, 'registerAdapter');
  async function boot(modelDefaults = []) {
    await root?.fiber.dispose();
    root = new Context();
    await root.plugin(LlmRuntime);
    await root.plugin(ctx => {
      ctx.provide('credentials'); ctx.set('credentials', { resolve: async ref => ref === keyRef ? { value: JSON.stringify(session) } : undefined });
    });
    await root.plugin(plugin, { mode: 'session', keyRef, region, statePath, modelDefaults, autoOpenBrowser: false, quotaRefreshSeconds: 3600 });
    return registration.mock.calls.at(-1).arguments[1];
  }
  async function expectEfforts(adapter, expected) {
    assert.deepEqual((await root.llm.listModels(provider)).map(m => m.id), [id]);
    const [listed] = await adapter.listModels(provider);
    const resolved = await root.llm.resolveModelInfo(provider, id);
    let prepared;
    const call = await root.llm.prepareCall(route, AbortSignal.timeout(5000), (controls, info) => { prepared = info; return controls; });
    for (const [source, info] of Object.entries({ listed, resolved, prepared })) {
      assert.equal(info?.id, id, source);
      assert.deepEqual(info.reasoning?.efforts.map(e => e.id) ?? [], expected, `${source}: selectable efforts`);
    }
    return call.config;
  }
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'offline fixture' }] }];
  const stream = controls => Array.fromAsync(root.llm.stream({ ...route, ...controls, messages, signal: AbortSignal.timeout(5000) }));
  async function expectWire(controls, expected) {
    const before = wires.length, chunks = await stream(controls);
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop', JSON.stringify(chunks.at(-1)));
    assert.equal(wires.length, before + 1);
    const { additionalModelRequestFields, ...envelope } = wires[before];
    assert.equal(envelope.profileArn, session.profileArn);
    assert.equal(envelope.conversationState.currentMessage.userInputMessage.modelId, id);
    assert.deepEqual(additionalModelRequestFields, expected);
    assert.doesNotMatch(JSON.stringify(envelope), /"(?:reasoning|reasoning_effort|effort|summary|thinking|output_config|max_tokens)":/, 'misplaced model controls');
  }

  async function refresh() {
    const refreshed = await root.get('kiroProvider').invoke({ op: 'refresh' });
    assert.equal(refreshed.ok, true, refreshed.error?.message);
    return refreshed.value.models[0];
  }

  const adapter = await boot();
  const coldModels = await root.llm.listModels(provider);
  assert.deepEqual(coldModels, [], 'legacy direct rows must not bypass an authenticated refresh');
  assert.equal(http.mock.callCount(), 0);
  const row = await refresh();
  assert.equal(catalogGets, 1);
  assert.equal(row.contextWindow, 1_000_000);
  assert.equal(row.maxTokens, 64_000);
  assert.equal(row.maxTokenRange, undefined, 'output capacity is not a configurable max_tokens');
  const preparedConfig = await expectEfforts(adapter, efforts);
  assert.deepEqual(row.reasoningSummaries, summaries);
  assert.equal(preparedConfig.reasoningEffort, undefined, 'the upstream default is not a client setting');
  assert.equal(preparedConfig.maxTokens, undefined, 'output capacity is not a client setting');
  await expectWire({}, undefined); // neither upstream schema default belongs in the request
  for (const effort of ['medium', 'max', 'xhigh']) await expectWire({ reasoningEffort: effort }, { reasoning: { effort } });
  for (const controls of [{ reasoningEffort: 'off' }, { reasoningEffort: 'minimal' }, { maxTokens: 512 }]) {
    const before = http.mock.callCount(), chunks = await stream(controls);
    assert.equal(chunks.at(-1)?.reason?.kind, 'error', JSON.stringify(controls));
    assert.equal(http.mock.callCount(), before, `unsupported control reached Kiro: ${JSON.stringify(controls)}`);
  }

  const summaryOnly = await boot([{ id, summary: 'detailed' }]);
  await expectWire({}, { reasoning: { summary: 'detailed' } });
  assert.equal(catalogGets, 2, 'unscoped direct catalogs must not be restored across restarts');
  const restarted = await boot([{ id, effort: 'high', summary: 'concise' }]);
  await expectWire({}, { reasoning: { effort: 'high', summary: 'concise' } });
  await expectWire({ reasoningEffort: 'low' }, { reasoning: { effort: 'low', summary: 'concise' } });
  assert.equal(catalogGets, 3, 'each cold start authenticates the direct account before advertising models');

  // Same account and saved settings, but the next live catalog no longer allows high or concise.
  reasoningProperties.effort.pattern = '^(low|medium)$';
  reasoningProperties.summary.enum = ['auto'];
  const reduced = await refresh();
  assert.equal(catalogGets, 4);
  assert.deepEqual(reduced.reasoningSummaries, ['auto']);
  await expectEfforts(restarted, ['low', 'medium']);
  await expectWire({}, undefined);
});

// Exercise the built plugin -> registered provider -> real child stdio seam. Only this
// temporary executable is launched; even its CLI home/workspace are inside the fixture.
test('packaged provider: simulated CLI negotiates a sessionless account read and a separate ACP prompt', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kiro-acp-contract-')), root = new Context();
  t.mock.method(globalThis, 'fetch', () => assert.fail('ACP fixture attempted HTTP'));
  const savedHome = process.env.DSH_HOME;
  process.env.DSH_HOME = join(dir, 'dsh-home');
  t.after(async () => {
    try { await root.fiber.dispose(); } finally {
      if (savedHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = savedHome;
      await rm(dir, { recursive: true, force: true });
    }
  });
  const binary = join(dir, 'kiro-cli'), trace = join(dir, 'calls.jsonl');
  // TMPDIR may be under this ESM repository in an isolated build. Keep the stub CJS everywhere.
  await writeFile(join(dir, 'package.json'), '{"type":"commonjs"}\n');
  await writeFile(binary, `#!${process.execPath}
const fs = require('node:fs'); const log = x => fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(x) + '\\n');
const args = process.argv.slice(2); log({args});
if (args[0] === '--version') console.log('kiro-cli 3.5.0');
else if (args.includes('--list-models')) console.log(JSON.stringify([{ id: 'auto', name: 'Auto' }]));
else if (args.join(' ') === 'acp --agent-engine=v3 --auth-method=cli') {
  const write = x => console.log(JSON.stringify({ jsonrpc: '2.0', ...x }));
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, params, id } = JSON.parse(line); log({method, params});
    if (method === 'initialize') write({id, result:{ protocolVersion:1, agentCapabilities:{_meta:{kiro:{extensionMethods:['_kiro/account/getUsage']}}}}});
    else if (method === '_kiro/account/getUsage') write({id, result:{ success:true, data:{ planName:'Fixture only', usageBreakdowns:[] }}});
    else if (method === 'session/new') write({id, result:{sessionId:'s', modes:{currentModeId:'dsh-provider-text'}, configOptions:[{id:'model',currentValue:'auto'}]}});
    else if (method === 'session/prompt') {
      write({method:'session/update', params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'offline ACP reply'}}}});
      write({id, result:{stopReason:'end_turn'}});
    } else write({id, error:{code:-32601,message:'unexpected fixture method'}});
  });
} else process.exitCode = 1;
`, { mode: 0o700 });
  await root.plugin(LlmRuntime);
  await root.plugin(plugin, { mode: 'managed', cliPath: binary, statePath: join(dir, 'state.json'), autoOpenBrowser: false });
  const service = root.get('kiroProvider');
  const account = await service.invoke({ op: 'usage' });
  assert.equal(account.ok, true, account.error?.message);
  assert.equal(account.value.usage.plan, 'Fixture Only');
  const chunks = await Array.fromAsync(root.llm.stream({ provider, model: 'auto', messages: [{ role: 'user', content: [{ type: 'text', text: 'offline prompt' }] }], signal: AbortSignal.timeout(10000) }));
  assert.equal(chunks.at(-1)?.reason.kind, 'stop');
  assert.equal(chunks.find(c => c.type === 'block-end')?.block.text, 'offline ACP reply');
  const rpc = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(x => x.method);
  assert.deepEqual(rpc.map(x => x.method), ['initialize', '_kiro/account/getUsage', 'initialize', 'session/new', 'session/prompt']);
  for (const { params } of [rpc[0], rpc[2]]) assert.deepEqual(params.clientInfo, { name: metadata.name, version: metadata.version });
  assert.deepEqual(rpc[1].params, {});
  assert.equal(rpc[3].params._meta.kiro.modelId, 'auto');
  assert.deepEqual(rpc[3].params.mcpServers, []);
  assert.match(rpc[4].params.prompt[0].text, /offline prompt/);
});
