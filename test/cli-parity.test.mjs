import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import metadata from '../package.json' with { type: 'json' };
import { AcpConnection, readAcpUsage } from '../src/acp.mjs';
import { generate } from '../src/adapter.mjs';
import { parseCatalog } from '../src/catalog.mjs';
import { AGENT_ID, runKiro, supportedCli } from '../src/cli.mjs';
import { adapterFor } from '../src/llm-adapter.mjs';

const target = { mode: 'local', binary: 'fixture', process: { cwd: '/fixture' } };
const prompt = { model: 'chosen', messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture prompt' }] }] };
const collect = async stream => { const chunks = []; for await (const value of stream) chunks.push(value); return chunks; };
const select = (id, currentValue, values = []) => ({ id, type: 'select', currentValue, options: values.map(value => ({ value })) });
const newSession = (configOptions = [select('model', 'chosen')]) => ({ sessionId: 's', modes: { currentModeId: AGENT_ID }, configOptions });
const msg = (type, text) => ({ sessionUpdate: type, content: { type: 'text', text } });
const text = (s = 'yes') => msg('agent_message_chunk', s);
const usage = (pct, nested = false) => ({ sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'context_usage', ...(nested ? { contextUsage: { usagePercentage: pct } } : { usagePercentage: pct }) } } });
const tUsage = { sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'turn_completion', promptTurnSummaries: [{ unit: 'credit', usage: 0.5 }] } } };
const offers = { protocolVersion: 1, agentCapabilities: { _meta: { kiro: { extensionMethods: ['_kiro/account/getUsage'] } } } };

function client(actions = {}) {
  const calls = []; let notify, closed = 0;
  return { calls, get closed() { return closed; }, connect() { return {
    async request(method, params) {
      calls.push({ method, params });
      if (actions[method]) return actions[method](params, (update, sessionId = 's') => notify?.({ sessionId, update }));
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return newSession();
      throw new Error('unexpected method: ' + method);
    },
    subscribe(fn) { notify = fn; return () => { notify = undefined; }; },
    async close() { closed++; },
  }; } };
}

// The method is official; its connection-level {} request and success/data envelope are
// corroborated by Marotte's public account_usage_test.go (v0.2.0) and engine_calls.go.
test('account usage is a negotiated, sessionless read; no CLI login, prompt or permission mutation', async () => {
  const data = { planName: 'Fixture', usageBreakdowns: [{ resourceType: 'CREDIT', used: 1.25, limit: 5, hasLimit: true }] };
  for (const mode of ['managed', 'local']) {
    for (const record of [{ success: true, data }, { success: true, message: 'admin-only' }]) {
      const c = client({ initialize: () => offers, '_kiro/account/getUsage': () => record });
      assert.deepEqual(await readAcpUsage({ ...target, mode }, undefined, c), record.data ?? null);
      assert.deepEqual(c.calls.map(x => x.method), ['initialize', '_kiro/account/getUsage']);
      assert.deepEqual(c.calls[0].params.clientInfo, { name: metadata.name, version: metadata.version });
      assert.deepEqual(c.calls[1].params, {});
      assert.equal(c.closed, 1);
    }
  }
  const notAdvertised = client();
  await assert.rejects(readAcpUsage(target, undefined, notAdvertised), e => e.code === 'UNSUPPORTED_OPTION' && e.message.includes('/usage'));
  assert.deepEqual(notAdvertised.calls.map(x => x.method), ['initialize']);
  assert.equal(notAdvertised.closed, 1);
  const noConnect = { connect: () => assert.fail('must not start a CLI') };
  await assert.rejects(readAcpUsage({ ...target, mode: 'key' }, undefined, noConnect), { code: 'UNSUPPORTED_OPTION' });
  await assert.rejects(readAcpUsage(target, AbortSignal.abort(), noConnect));
  for (const record of [{ success: false, message: 'fixture private detail' }, { success: true, data: 'fixture private detail' }]) {
    const c = client({ initialize: () => offers, '_kiro/account/getUsage': () => record });
    await assert.rejects(readAcpUsage(target, undefined, c), e => e.code === 'INVALID_RESPONSE' && !e.message.includes('private'));
    assert.equal(c.closed, 1);
  }
});

test('ACP negotiates only advertised model and dependent effort values, rechecks acknowledgements before prompting', async () => {
  const effortOpt = level => select('effortLevel', level, ['low', 'high', 'default', 'future']);
  const model = select('model', 'other');
  model.options = [{ group: 'regular', options: [{ value: 'chosen' }] }];
  for (const badAck of [false, true]) {
    const efforts = [];
    const c = client({
      'session/new': p => { assert.deepEqual(p._meta.kiro, { modeId: AGENT_ID, modelId: 'chosen', effortLevel: 'high' }); return newSession([model]); },
      'session/set_config_option': ({ configId, value }) => {
        assert.ok(configId === 'model' ? value === 'chosen' : configId === 'effortLevel' && value === 'high');
        return { configOptions: [select('model', 'chosen'), effortOpt(configId === 'model' || badAck ? 'low' : 'high')] };
      },
      'session/prompt': (_, send) => { send(text()); return { stopReason: 'end_turn' }; },
    });
    const response = collect(generate(target, { ...prompt, reasoningEffort: 'high', onEfforts: e => efforts.push(e) }, c));
    const handshake = ['initialize', 'session/new', 'session/set_config_option', 'session/set_config_option'];
    if (badAck) {
      await assert.rejects(response, { code: 'UNSUPPORTED_OPTION' });
      assert.deepEqual(c.calls.map(x => x.method), handshake);
    } else {
      assert.equal((await response).at(-1).reason.kind, 'stop');
      assert.deepEqual(c.calls.map(x => x.method), [...handshake, 'session/prompt']);
      assert.deepEqual(efforts, [['low', 'high']]);
    }
    assert.equal(c.closed, 1);
  }
  const drift = client({ 'session/prompt': (_, send) => { send({ sessionUpdate: 'config_option_update', configOptions: [select('model', 'fallback')] }); send(text('wrong')); return { stopReason: 'end_turn' }; } });
  await assert.rejects(collect(generate(target, prompt, drift)), { code: 'MODEL_UNSUPPORTED' });
  const modeDrift = client({ 'session/prompt': (_, send) => {
    send({ sessionUpdate: 'current_mode_update', currentModeId: 'vibe' }); send(text('wrong')); return { stopReason: 'end_turn' };
  } });
  await assert.rejects(collect(generate(target, prompt, modeDrift)), { code: 'AGENT_UNAVAILABLE' });
  await assert.rejects(headless(jsonl([update({ sessionUpdate: 'current_mode_update', currentModeId: 'vibe' }), update(text('wrong')), finished])), { code: 'AGENT_UNAVAILABLE' });
});

test('ACP streams deltas in arrival order before prompt settles; V3 context, usage and terminal reasons remain distinct', async () => {
  const release = Promise.withResolvers();
  const c = client({ 'session/prompt': async (_, send) => {
    send(text('first')); await release.promise; send(msg('agent_thought_chunk', 'middle')); send(text('last'));
    send(tUsage); send(usage(20, true)); send(usage(95), 'other-session');
    return { stopReason: 'max_turn_requests' };
  } });
  const it = generate(target, { ...prompt, nativeContextWindow: 2000 }, c)[Symbol.asyncIterator]();
  assert.deepEqual((await it.next()).value, { type: 'block-start', index: 0, blockType: 'text' });
  assert.equal((await it.next()).value.text, 'first');
  release.resolve();
  const rest = await collect(it);
  assert.deepEqual(rest.filter(x => x.type === 'block-end').map(x => [x.index, x.block.text]), [[0, 'first'], [1, 'middle'], [2, 'last']]);
  assert.deepEqual(rest.at(-2).usage, { inputTokens: 400, outputTokens: 0 });
  assert.equal(rest.at(-1).reason.failure.code, 'TURN_LIMIT');
  for (const [input, pct] of [[undefined, undefined], [undefined, 35], [1000, -1], [1000, 180]]) {
    const peer = client({ 'session/prompt': (_, send) => { send(text()); send(tUsage); if (pct !== undefined) send(usage(pct)); return { stopReason: 'end_turn' }; } });
    assert.ok(!(await collect(generate(target, { ...prompt, nativeContextWindow: input }, peer))).some(x => x.type === 'usage'));
  }
});

function fakeProcess() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
    kill(signal = 'SIGTERM') { if (this.signalCode) return; this.signalCode = signal; queueMicrotask(() => this.emit('close')); },
  });
  const write = frame => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  const sent = []; child.stdin.on('data', bytes => sent.push(JSON.parse(bytes)));
  return { spawn: () => child, write, sent };
}

test('ACP cancels only an active prompt, returns cancelled to pending permission and reaps on ack or timeout', async () => {
  for (const ack of [true, false]) {
    const proc = fakeProcess(), abort = new AbortController();
    const conn = new AcpConnection('fixture', {}, { spawn: proc.spawn, signal: abort.signal });
    const pending = conn.request('session/prompt', { sessionId: 's', prompt: [] });
    abort.abort();
    assert.deepEqual(proc.sent[1], { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's' } });
    proc.write({ id: 'permission', method: 'session/request_permission', params: { options: [{ kind: 'reject_once', optionId: 'r' }] } });
    assert.deepEqual(proc.sent[2].result, { outcome: { outcome: 'cancelled' } });
    if (ack) proc.write({ id: 1, result: { stopReason: 'cancelled' } });
    await assert.rejects(pending, { code: 'ABORTED' }); await conn.close();
    assert.equal(proc.sent.filter(x => x.method === 'session/cancel').length, 1);
  }
  const proc = fakeProcess();
  const conn = new AcpConnection('fixture', {}, proc);
  const turn = conn.request('session/prompt', { sessionId: 's', prompt: [] });
  proc.write({ id: 1, result: { stopReason: 'end_turn' } }); await turn; await conn.close();
  assert.deepEqual(proc.sent.map(x => x.method), ['session/prompt']);
});

test('ACP prompt timeout is idle-based and connection close remains bounded without a close event', { timeout: 5000 }, async () => {
  const proc = fakeProcess(), conn = new AcpConnection('fixture', {}, proc);
  const pending = conn.request('session/prompt', { sessionId: 's', prompt: [] }, 120, { idle: true });
  const activity = setInterval(() => proc.write({ method: 'session/update', params: { sessionId: 's', update: text('chunk') } }), 25);
  await new Promise(resolve => setTimeout(resolve, 230));
  clearInterval(activity);
  proc.write({ id: 1, result: { stopReason: 'end_turn' } });
  await pending;
  await conn.close();

  const stuck = fakeProcess(), child = stuck.spawn();
  child.kill = () => true; // Simulate a broken process handle that never emits close.
  const hanging = new AcpConnection('fixture', {}, { spawn: () => child });
  await hanging.close(); // Must resolve via its bounded cleanup fallback.
});

test('ACP typed JSON-RPC failures use bounded plugin messages, never raw text', async () => {
  for (const [error, code] of [[{ code: -32000 }, 'AUTH'], [{ code: -32603, data: { retryErrorType: 'THROTTLING' } }, 'RATE_LIMIT'], [{ code: -32603 }, 'TRANSPORT']]) {
    const proc = fakeProcess(), conn = new AcpConnection('fixture', {}, proc);
    const reply = conn.request('initialize');
    proc.write({ id: 1, error: { ...error, message: 'fixture private detail' } });
    await assert.rejects(reply, e => e.code === code && !e.message.includes('private'));
    await conn.close();
  }
});

const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const update = x => ({ type: 'sessionUpdate', data: { sessionId: 's', update: x } });
const finished = { type: 'runFinished', data: { sessionId: 's', status: 'success', stopReason: 'end_turn', finalText: 'AB', finalTextTruncated: false } };
const headless = (stdout, result = {}) => collect(generate({ ...target, mode: 'key' }, { ...prompt, nativeContextWindow: 2000 }, { run: async () => ({ code: 0, stdout, ...result }) }));

test('headless projects only verified JSONL assistant blocks; no fallback to stdout prose or duplicate final text', async () => {
  const frames = [update(text('A')), update(msg('agent_thought_chunk', 'think')), update(text('B')), update(usage(25)), finished];
  const chunks = await headless(jsonl(frames));
  assert.deepEqual(chunks.filter(x => x.type === 'block-end').map(x => x.block.text), ['A', 'think', 'B']);
  assert.deepEqual(chunks.at(-2).usage, { inputTokens: 500, outputTokens: 0 });
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  for (const blob of ['partial fixture output', jsonl(frames.slice(0, -1)), jsonl([{ type: 'runFinished', data: null }, finished]), jsonl([{ ...finished, data: { ...finished.data, finalTextTruncated: true } }])]) {
    await assert.rejects(headless(blob), { code: 'INVALID_RESPONSE' });
  }
  await assert.rejects(headless(jsonl([{ type: 'runError', data: { stage: 'prompt', retryErrorType: 'THROTTLING', message: 'private fixture' } }]), { code: 1 }),
    e => e.code === 'RATE_LIMIT' && !e.message.includes('private'));
});

test('model warning survives trailing stderr noise on exit 0; exit 4 cannot publish any partial answer', async () => {
  const emulate = (script, args = []) => runKiro(process.execPath, ['-e', script, '--', ...args], { env: {} }, { timeout: 5000 });
  const warn = await emulate(`process.stderr.write('[warn] failed to set model: Method not found\\n' + 'x'.repeat(12000));process.stdout.write('wrong')`);
  assert.equal(warn.failure.code, 'MODEL_UNSUPPORTED');
  for (const warning of ['[warn] model selection may have changed', 'rate limit: temporarily slowing down\nWARN: continuing with default model', 'Falling back to the default model']) {
    const ambiguous = await emulate(`process.stderr.write(${JSON.stringify(warning)})`, ['--no-interactive', '--model', 'chosen']);
    assert.equal(ambiguous.failure.code, 'MODEL_UNSUPPORTED');
  }
  const agentMissing = await emulate(`process.stdout.write('partial');process.exitCode=4`, ['--no-interactive']);
  assert.equal(agentMissing.failure.code, 'AGENT_UNAVAILABLE');
  await assert.rejects(headless(jsonl([finished]), warn), { code: 'MODEL_UNSUPPORTED' });
});

test('headless CLI timeout is idle-based, not a total output deadline', async () => {
  const script = `process.stdout.write('a');setTimeout(()=>process.stdout.write('b'),55);setTimeout(()=>process.stdout.write('c'),110)`;
  const result = await runKiro(process.execPath, ['-e', script], { env: {} }, { timeout: 120, idle: true });
  assert.equal(result.code, 0); assert.equal(result.stdout, 'abc');
});

test('a mode update pushed during negotiation prevents the prompt from being sent', async () => {
  const c = client({
    'session/new': (_params, send) => {
      send({ sessionUpdate: 'current_mode_update', currentModeId: 'vibe' });
      // Neither an unrelated session's restricted state nor replayed history may clear it.
      send({ sessionUpdate: 'current_mode_update', currentModeId: AGENT_ID }, 'unrelated-session');
      send({ sessionUpdate: 'current_mode_update', currentModeId: AGENT_ID, _meta: { kiro: { replay: true } } });
      return newSession();
    },
  });
  await assert.rejects(collect(generate(target, prompt, c)), { code: 'AGENT_UNAVAILABLE' });
  assert.deepEqual(c.calls.map(x => x.method), ['initialize', 'session/new'], 'must not send the prompt after leaving the restricted mode');
});

test('a mode update for another session does not block this session', async () => {
  const c = client({
    'session/new': (_params, send) => {
      send({ sessionUpdate: 'current_mode_update', currentModeId: 'vibe' }, 'unrelated-session');
      return newSession();
    },
    'session/prompt': (_params, send) => { send(text('ok')); return { stopReason: 'end_turn' }; },
  });
  const chunks = await collect(generate(target, prompt, c));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  assert.deepEqual(c.calls.map(x => x.method), ['initialize', 'session/new', 'session/prompt']);
});

test('CLI catalog uses model_name and declared default without replacing or guessing identifiers or effort choices', () => {
  const rows = parseCatalog(JSON.stringify({ default_model: 'a', models: [{ model_id: 'b', model_name: 'Pretty B' }, { model_id: 'a', model_name: 'Pretty A' }] }));
  assert.deepEqual(rows.map(r => [r.id, r.name, r.efforts]), [['a', 'Pretty A', []], ['b', 'Pretty B', []]]);
  assert.equal(supportedCli('3.5.0-garbage'), true);
  assert.equal(supportedCli('3.5.0 unexpected'), false);
});

test('first list, resolve and prepare wait for local scope initialization before capturing the snapshot', async () => {
  for (const operation of ['listModels', 'resolveModel', 'prepareCall']) {
    const gate = Promise.withResolvers(), rows = [{ id: 'chosen', name: 'Chosen', efforts: [] }];
    let scope = null, snapshots = 0;
    const current = s => { assert.equal(s.scope, 'initialized'); return rows; };
    const ctrl = { ready: gate.promise, snapshot() { snapshots++; return { scope, mode: 'local', disabledModels: [], modelDefaults: [] }; },
      ensure: async s => current(s), read: s => ({ rows: current(s) }), revalidate() {}, modelEnabled: () => true };
    const adapter = adapterFor(ctrl, {}), pending = adapter[operation]('kiro-native', 'chosen');
    assert.equal(snapshots, 0); scope = 'initialized'; gate.resolve(); await pending; assert.equal(snapshots, 1);
  }
});

test('cold selection uses freshly discovered recommendations; prepared CLI calls stay pinned and observations do not cross rows', async () => {
  let rows = [{ id: 'old', name: 'Old', efforts: [] }, { id: 'chosen', name: 'Chosen', efforts: [] }];
  let loaded = false, seen = [], explicit = [];
  const s = { mode: 'local', disabledModels: [], modelDefaults: [] };
  const ctrl = { snapshot: () => s, ready: Promise.resolve(), read: () => ({ rows }), revalidate() {},
    modelEnabled: (_, id) => !loaded || id !== 'old', ensure: async () => { loaded = true; return rows; },
    target: async () => target, signalFor: signal => signal ?? new AbortController().signal };
  const adapter = adapterFor(ctrl, {}, { generate: async function* (_target, options) {
    seen.push(options.model); explicit.push(options.reasoningEffort); options.onEfforts(['high']); options.onContextWindow(1000);
    yield { type: 'finish', reason: { kind: 'stop' } };
  } });
  await assert.rejects(adapter.prepareCall('kiro-native', 'old'), { code: 'MODEL_UNSUPPORTED' });
  const ready = await adapter.prepareCall('kiro-native', 'chosen');
  await collect(ready.stream({ ...prompt, model: 'different', reasoningEffort: 'high' }));
  assert.deepEqual(seen, ['chosen']); assert.deepEqual(explicit, ['high']);
  const enriched = (await adapter.listModels())[0];
  assert.equal(enriched.context.contextWindow, 1000); assert.equal(enriched.reasoning.efforts[0].id, 'high');
  rows = [{ id: 'chosen', name: 'New login row', efforts: [] }];
  const fresh = (await adapter.listModels())[0]; assert.equal(fresh.reasoning, undefined); assert.equal(fresh.context, undefined);
});
