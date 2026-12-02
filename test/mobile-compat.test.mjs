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
      // The shipped mobile SDK's raw-frame hook includes evidence. Do NOT strip it in the provider.
      if (rc1) expected.reported = { inputTokens, outputTokens, cacheReadTokens: cacheReadTokens ?? 0, cacheWriteTokens: 0 };
      assert.deepEqual(chunks.find(c => c.type === 'usage')?.usage, expected);
    }
    assert.deepEqual(prepared, [target]);
    assert.deepEqual(wires[0].images, [{ format: 'png', source: { bytes: png.toString('base64') } }]);
    await installed.dispose();
    assert.deepEqual(await root.llm.listProviders(), []);
    assert.equal(root.get('kiroProvider'), undefined);
  });
}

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
