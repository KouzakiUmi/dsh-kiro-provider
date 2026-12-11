import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { AcpConnection } from '../src/acp.mjs';
import { generate, promptOf } from '../src/adapter.mjs';
import { AGENT_ID, cliOptions, checkRuntimeHome, classifyCliFailure, resolveCli, supportedCli } from '../src/cli.mjs';
import { createController, snapshotValidators } from '../src/controller.mjs';
import { parseCatalog } from '../src/catalog.mjs';
import { createStore } from '../src/store.mjs';
import { parseRequest } from '../src/remote.mjs';

const msg = (text, role = 'user') => ({ role, content: [{type:'text', text}] });
const request = { messages: [msg('Hello')], model: 'auto' };
const collect = async iterable => { const rows = []; for await (const row of iterable) rows.push(row); return rows; };

test('catalog accepts observed field variants, does not invent missing facts', () => {
  const rows = parseCatalog(JSON.stringify({models:[{id:'auto', display_name:'Auto'},
    {model_id:'claude-sonnet-5', name:'Claude', context_window_tokens:1000000, reasoning_efforts:['low','max','unknown']},
    {id:'auto'}, {id:'--trust-all-tools'}]}));
  assert.deepEqual(rows, [{ id:'auto', name:'Auto', efforts:[] },
    { id:'claude-sonnet-5', name:'Claude', contextWindow:1000000, efforts:['low','max'] }]);
  assert.throws(() => parseCatalog('{shaped wrong'));
  // CLI 2.x/3.x 实测 JSON：model_id/model_name/context_window_tokens/rate_multiplier。
  const real = parseCatalog(JSON.stringify({ models: [
    { model_name: 'deepseek-3.2', description: 'x', model_id: 'deepseek-3.2', context_window_tokens: 164000, rate_multiplier: 0.25, rate_unit: 'Credit' },
    { model_name: 'qwen3-coder-next', model_id: 'qwen3-coder-next', context_window_tokens: 256000, rate_multiplier: 0.05, rate_unit: 'Credit' },
  ], default_model: 'deepseek-3.2' }));
  assert.deepEqual(real, [
    { id: 'deepseek-3.2', name: 'deepseek-3.2', contextWindow: 164000, efforts: [], creditRate: 0.25 },
    { id: 'qwen3-coder-next', name: 'qwen3-coder-next', contextWindow: 256000, efforts: [], creditRate: 0.05 },
  ]);
});

test('CLI 版本门禁接受 2.37+ 与 3.x，拒绝 1.x 与缺失输出', () => {
  for (const ok of ['2.37.0', '2.37.1', '3.0.0', '3.5.0', '3.6.2', '10.0.0']) assert.equal(supportedCli(ok), true, ok);
  for (const bad of ['1.9.0', '2.0.0', '2.36.9', '', undefined, 'garbage']) assert.equal(supportedCli(bad), false, String(bad));
});

test('CLI 发现支持配置路径命名变体与 Windows 版本化布局回退', async t => {
  // resolveCli 返回 realpath；TMPDIR 可能经符号链接（如 /tmp → boot 目录），期望值须同基准。
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-kiro-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const exe = process.platform === 'win32' ? 'kiro-cli.exe' : 'kiro-cli';
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, exe), '');
  if (process.platform !== 'win32') await chmod(join(bin, exe), 0o755);
  // PATH 解析按精确文件名命中。
  assert.equal(await resolveCli('', `${bin}${process.platform === 'win32' ? ';' : ':'}/nonexistent`), join(bin, exe));
  // 配置路径拒绝任意二进制名。
  await assert.rejects(resolveCli(join(root, 'bin', 'evil.exe')), /绝对路径/);
  await assert.rejects(resolveCli('relative-kiro-cli'), /绝对路径/);
  if (process.platform === 'win32') {
    // 桌面应用版本化内核命名被接受（2.x Windows 布局）。
    const versioned = join(root, 'bin', 'chat-cli-2.37.0.exe');
    await writeFile(versioned, '');
    assert.equal(await resolveCli(versioned), versioned);
  }
});

test('LOCALAPPDATA 版本化布局回退：扫描取数字最高版本，坏条目跳过不放弃次高', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = join(root, 'kiro-cli', 'run');
  await mkdir(run, { recursive: true });
  for (const name of ['chat-cli-2.9.0.exe', 'chat-cli-2.37.0.exe']) {
    await writeFile(join(run, name), '');
    if (process.platform !== 'win32') await chmod(join(run, name), 0o755);
  }
  await writeFile(join(run, 'not-a-cli.txt'), '');
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  t.after(() => { if (previous === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previous; });
  // PATH 无命中时回退扫描，数字排序取 2.37.0 而非字符串排序的 2.9.0。
  assert.equal(await resolveCli('', 'Z:\\nonexistent'), join(run, 'chat-cli-2.37.0.exe'));
  // 删除最高版本后回退取次高。
  await rm(join(run, 'chat-cli-2.37.0.exe'));
  assert.equal(await resolveCli('', 'Z:\\nonexistent'), join(run, 'chat-cli-2.9.0.exe'));
});


test('setup separates Kiro homes, filters host secrets, and rejects edited policies', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = { PATH:'example', OTHER_ACCESS_TOKEN:'not inherited', KIRO_API_KEY:'not inherited' };
  const local = await cliOptions(root, 'local', undefined, source);
  const managed = await cliOptions(root, 'managed', undefined, source);
  const key = await cliOptions(root, 'key', 'ksk_fixture_only', source);
  assert.equal(local.env.KIRO_HOME, undefined);
  assert.equal(local.env.KIRO_API_KEY, undefined);
  assert.notEqual(managed.env.KIRO_HOME, key.env.KIRO_HOME);
  assert.equal(key.env.KIRO_API_KEY, 'ksk_fixture_only');
  assert.equal(key.env.KIRO_LOG_LEVEL, 'warn');
  for (const opts of [local, managed, key]) assert.equal(opts.env.KIRO_AGENT_CONFIG_DIR, join(opts.cwd, '.kiro', 'agents'));
  assert.equal(key.env.OTHER_ACCESS_TOKEN, undefined);
  assert.match(await readFile(join(key.env.KIRO_HOME,'settings','permissions.yaml'), 'utf8'), /effect: deny/);
  await mkdir(join(key.env.KIRO_HOME,'hooks'));
  await writeFile(join(key.env.KIRO_HOME,'hooks','item.json'), '{}');
  await assert.rejects(checkRuntimeHome(key.env), /Hooks/);
  await writeFile(join(key.env.KIRO_HOME,'settings','permissions.yaml'),'changed');
  await assert.rejects(cliOptions(root, 'key', 'ksk_fixture_only', source), /配置已更改/);
});

test('catalog reads never fetch; refresh deduplicates, isolates connections and keeps CLI rows in memory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'state.json');
  const open = () => createStore({ file, validate: (kind, value) => snapshotValidators[kind]?.(value) });
  let current = { mode: 'local', cliPath: '', keyRef: 'KIRO_API_KEY', disabledModels: [], modelDefaults: [] };
  let probes = 0;
  const deps = {
    resolve: async () => 'fake-binary', options: async (_root, _mode, key) => ({ env: { KIRO_API_KEY: key } }), check: async () => {}, version: async () => '3.5.0',
    run: async (_exe, args, opt) => {
      assert.deepEqual(args, ['chat', '--v3', '--list-models', '--format', 'json']);
      probes++;
      return { code: 0, stdout: JSON.stringify([{ id: opt.env.KIRO_API_KEY ? 'key-model' : 'local-model' }]) };
    },
  };
  const c = createController({ root, store: open(), settings: () => current, readKey: async () => 'ksk_fixture_only', deps });
  await c.ready;
  assert.deepEqual(c.read(c.snapshot()).rows, []);
  assert.equal(probes, 0);
  const [first, second] = await Promise.all([c.refresh(c.snapshot()), c.refresh(c.snapshot())]);
  assert.equal(probes, 1);
  assert.equal(first.rows[0].id, 'local-model');
  assert.equal(second.rows[0].id, 'local-model');
  assert.equal(c.read(c.snapshot()).rows[0].id, 'local-model');
  assert.equal(probes, 1);
  current = { ...current, mode: 'key' };
  assert.deepEqual(c.read(c.snapshot()).rows, []);
  const keyed = await c.refresh(c.snapshot());
  assert.equal(keyed.rows[0].id, 'key-model');
  assert.equal(probes, 2);
  assert.doesNotMatch(JSON.stringify(c.status(c.snapshot())), /ksk_fixture_only/);
  // A CLI login can change outside DSH; a cold process must not trust its prior catalog.
  const reopened = createController({ root, store: open(), settings: () => current, readKey: async () => 'ksk_fixture_only',
    deps: { ...deps, options: async (_root, _mode, key) => ({ env: { KIRO_API_KEY: key } }) } });
  await reopened.ready;
  assert.deepEqual(reopened.read(reopened.snapshot()).rows, []);
  const restored = await reopened.refresh(reopened.snapshot());
  assert.equal(restored.rows[0].id, 'key-model');
  assert.equal(restored.cli, '3.5.0');
  assert.equal(reopened.status(reopened.snapshot()).catalogSource, 'memory');
  assert.equal(probes, 3);
  c.dispose();
  reopened.dispose();
});

test('credential or CLI-account rotation cannot restore the previous account catalog', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-account-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'state.json'), ref = 'SAME_REFERENCE', region = 'us-east-1';
  const row = id => ({ id, name: id, efforts: [], contextWindow: 1_000_000, maxTokens: 64000, inputModalities: ['text'] });
  for (const mode of ['direct', 'session', 'local', 'managed', 'key']) {
    const key = JSON.stringify([mode, mode === 'direct' || mode === 'session' ? region : '', ref]);
    const open = () => createStore({ file, validate: (kind, value) => snapshotValidators[kind]?.(value) });
    const seed = open();
    await seed.set('catalog', key, { rows: [row(`${mode}-old-account-only`)], cli: null });
    seed.dispose(); await seed.whenIdle();
    let calls = 0;
    const config = { mode, region, keyRef: ref, cliPath: '', disabledModels: [], enabledModels: [], modelDefaults: [] };
    const store = open();
    const c = createController({ root, store, settings: () => config,
      readKey: async () => mode === 'session' ? JSON.stringify({ method: 'social',
        profileArn: 'arn:aws:codewhisperer:us-east-1:000000000000:profile/fixture', accessToken: 'fixture-different', expiresAt: Date.now() + 3_600_000 })
        : 'ksk_fixture_different_account', deps: {
        discoverDirect: async () => { ++calls; throw new Error('offline fixture'); },
        discoverSession: async () => { ++calls; throw new Error('offline fixture'); },
        resolve: async () => 'fake-binary', options: async () => ({ env: {} }), check: async () => {}, version: async () => '3.5.0',
        run: async () => { ++calls; throw new Error('offline fixture'); },
      } });
    await c.ready;
    assert.equal(store.get('catalog', key), undefined, `${mode}: stale persisted catalog must be deleted on upgrade`);
    assert.equal(store.get('usage', key), undefined, `${mode}: stale persisted usage must be deleted on upgrade`);
    assert.equal(c.read(c.snapshot()).source, 'none', `${mode}: stale disk catalog must not load`);
    await assert.rejects(c.ensure(c.snapshot()), /offline fixture/);
    assert.equal(c.read(c.snapshot()).rows.length, 0);
    assert.equal(calls, 1, 'cold model resolution authenticates instead of advertising another account');
    c.dispose();
  }
});

test('upgrade migration keeps only OAuth-scoped persisted snapshots', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-migrate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'state.json');
  const scope = createHash('sha256').update('fixture-login-scope').digest('hex');
  const row = id => ({ id, name: id, efforts: [], contextWindow: 1_000_000, maxTokens: 64000, inputModalities: ['text'] });
  const directKey = '["direct","us-east-1","KIRO_API_KEY"]';
  const open = () => createStore({ file, validate: (kind, value) => snapshotValidators[kind]?.(value) });
  const seed = open();
  await seed.set('catalog', directKey, { rows: [row('direct-old-account')], cli: null });
  await seed.set('catalog', `oauth:${scope}`, { rows: [row('oauth-account')], cli: null });
  await seed.set('usage', directKey, { supported: true, at: 1, windows: [] });
  seed.dispose(); await seed.whenIdle();

  const store = open();
  const c = createController({ root, store,
    settings: () => ({ mode: 'oauth', region: 'us-east-1', keyRef: '', cliPath: '', disabledModels: [], enabledModels: [], modelDefaults: [] }),
    readKey: async () => 'offline', readOAuth: async () => { throw new Error('offline fixture'); },
    readOAuthScope: async () => 'fixture-login-scope' });
  await c.ready;
  assert.equal(store.get('catalog', directKey), undefined);
  assert.equal(store.get('usage', directKey), undefined);
  assert.equal(store.get('catalog', `oauth:${scope}`)?.value?.rows[0].id, 'oauth-account');
  assert.equal(c.read(c.snapshot()).rows[0].id, 'oauth-account');
  c.dispose();
});

test('managed status exposes no host paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-managed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const c = createController({ root,
    store: createStore({ file: join(root, 'state.json'), validate: (kind, value) => snapshotValidators[kind]?.(value) }),
    settings: () => ({ mode: 'managed', cliPath: '', keyRef: 'KIRO_API_KEY', disabledModels: [], enabledModels: [], modelDefaults: [] }),
    readKey: async () => 'offline',
    deps: { resolve: async () => 'fake-binary', options: async () => ({ env: {} }), check: async () => {}, version: async () => '3.5.0',
      run: async () => ({ code: 0, stdout: JSON.stringify([{ id: 'auto', name: 'Auto' }]) }) } });
  await c.ready;
  const status = c.status(c.snapshot());
  assert.equal(status.managedHomeConfigured, true);
  assert.equal('loginHome' in status, false);
  assert.ok(!JSON.stringify(status).includes(root), 'the status payload must not contain a host path');
  c.dispose();
});

test('recommended defaults disable legacy versions; explicit overrides win', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createStore({ file: join(root, 'state.json'), validate: (kind, value) => snapshotValidators[kind]?.(value) });
  let current = { mode: 'local', cliPath: '', keyRef: 'KIRO_API_KEY', disabledModels: [], enabledModels: [], modelDefaults: [] };
  const catalog = [{ id: 'claude-sonnet-4.5' }, { id: 'claude-sonnet-5.5' }, { id: 'foo-5.6-sol' }, { id: 'foo-5.6-terra' }];
  const c = createController({ root, store, settings: () => current, readKey: async () => undefined, deps: {
    resolve: async () => 'fake-binary', options: async () => ({ env: {} }), check: async () => {}, version: async () => '3.5.0',
    run: async () => ({ code: 0, stdout: JSON.stringify(catalog) }),
  } });
  await c.ready;
  await c.refresh(c.snapshot());
  const byId = Object.fromEntries(c.status(c.snapshot()).models.map(m => [m.id, m]));
  assert.equal(byId['claude-sonnet-4.5'].enabled, false);
  assert.equal(byId['claude-sonnet-4.5'].legacy, true);
  assert.equal(byId['claude-sonnet-5.5'].enabled, true);
  assert.equal(byId['claude-sonnet-5.5'].legacy, false);
  assert.equal(byId['foo-5.6-sol'].enabled, true);
  assert.equal(byId['foo-5.6-terra'].enabled, true);
  assert.equal(c.modelEnabled(c.snapshot(), 'claude-sonnet-4.5'), false);
  current = { ...current, enabledModels: ['claude-sonnet-4.5'] };
  assert.equal(c.modelEnabled(c.snapshot(), 'claude-sonnet-4.5'), true);
  current = { ...current, disabledModels: ['claude-sonnet-4.5'] };
  assert.equal(c.modelEnabled(c.snapshot(), 'claude-sonnet-4.5'), false);
  c.dispose();
});

test('listModels advertises readable names and rate badges to the selector', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createStore({ file: join(root, 'state.json'), validate: (kind, value) => snapshotValidators[kind]?.(value) });
  const current = { mode: 'local', cliPath: '', keyRef: 'KIRO_API_KEY', disabledModels: [], enabledModels: [],
    modelDefaults: [{ id: 'claude-sonnet-5.5', contextTier: 'standard' }] };
  const catalog = [{ id: 'claude-sonnet-5.5', rate_multiplier: 1.3, rate_unit: 'credit', context_window_tokens: 1000000 }, { id: 'auto' }];
  const c = createController({ root, store, settings: () => current, readKey: async () => undefined, deps: {
    resolve: async () => 'fake-binary', options: async () => ({ env: {} }), check: async () => {}, version: async () => '3.5.0',
    run: async () => ({ code: 0, stdout: JSON.stringify(catalog) }),
  } });
  const { adapterFor } = await import('../src/llm-adapter.mjs');
  const adapter = adapterFor(c, { get: () => undefined });
  await c.ready;
  await c.refresh(c.snapshot());
  const models = await adapter.listModels();
  const sonnet = models.find(m => m.id === 'claude-sonnet-5.5');
  assert.equal(sonnet.name, 'Claude Sonnet 5.5');
  assert.deepEqual(sonnet.badge, { text: { en: 'x1.30', zh: 'x1.30' }, tone: 'neutral' });
  assert.equal(sonnet.context.contextWindow, 256000);
  assert.equal(models.find(m => m.id === 'auto').badge, undefined);
  c.dispose();
});

test('direct mode resolveModel advertises the tier-capped context window', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createStore({ file: join(root, 'state.json'), validate: (kind, value) => snapshotValidators[kind]?.(value) });
  const current = { mode: 'direct', region: 'us-east-1', cliPath: '', keyRef: 'KIRO_API_KEY', disabledModels: [], enabledModels: [],
    modelDefaults: [{ id: 'claude-sonnet-5.5', contextTier: 'standard' }] };
  const rows = [{ id: 'claude-sonnet-5.5', name: 'claude-sonnet-5.5', contextWindow: 1000000, maxTokens: 64000, inputModalities: ['text'], efforts: [] }];
  const c = createController({ root, store, settings: () => current, readKey: async () => 'ksk_fixture_only', deps: {
    discoverDirect: async () => rows,
  } });
  const { adapterFor } = await import('../src/llm-adapter.mjs');
  const adapter = adapterFor(c, { get: () => undefined });
  await c.ready;
  await c.refresh(c.snapshot());
  const model = await adapter.resolveModel('kiro-native', 'claude-sonnet-5.5');
  assert.equal(model.context.contextWindow, 256000);
  c.dispose();
});

test('model defaults normalize and apply only to unset options', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createStore({ file: join(root, 'state.json'), validate: (kind, value) => snapshotValidators[kind]?.(value) });
  const current = { mode: 'local', cliPath: '', keyRef: 'KIRO_API_KEY', disabledModels: [],
    modelDefaults: [{ id: 'm', effort: 'max', maxTokens: 4096 }, { id: 'm', effort: 'low' }, { id: 'bad id', effort: 'max' }, { id: 'n', effort: 'unknown', maxTokens: 0 }] };
  const c = createController({ root, store, settings: () => current, readKey: async () => undefined });
  assert.deepEqual(c.snapshot().modelDefaults, [{ id: 'm', effort: 'max', maxTokens: 4096 }]);
  c.dispose();
});

test('ACP model/mode confirmation and stream assembly, including replay and other sessions', async () => {
  let listener;
  let closed;
  const connect = () => ({
    async request(method, params) {
      if (method === 'initialize') return {protocolVersion:1,authMethods:[{id:'kiro'}]};
      if (method === 'session/new') {
        assert.equal(params._meta.kiro.modeId,AGENT_ID);
        return { sessionId:'fixture', modes:{currentModeId:AGENT_ID}, configOptions:[{id:'model',currentValue:'auto'}] };
      }
      assert.equal(method,'session/prompt');
      assert.match(params.prompt[0].text, /Hello/);
      const push = (id, sessionUpdate, text, replay) => listener({sessionId:id,update:{sessionUpdate,content:{type:'text',text},_meta:{kiro:{replay}}}});
      push('other','agent_message_chunk','foreign');
      push('fixture','agent_message_chunk','old',true);
      push('fixture','agent_thought_chunk','thinking');
      push('fixture','agent_message_chunk','你好');
      return {stopReason:'max_tokens'};
    }, subscribe(fn) { listener = fn; return () => { listener = undefined; }; }, async close(id) { closed = id; },
  });
  const chunks = await collect(generate({mode:'local',binary:'fake',process:{cwd:'/fixture'}},request,{connect}));
  assert.equal(closed,'fixture');
  assert.deepEqual(chunks.filter(x=>x.type==='block-end').map(x=>x.block.text), ['thinking','你好']);
  assert.deepEqual(chunks.at(-1), {type:'finish',reason:{kind:'max-tokens'}});
});

test('ACP never submits prompts if the restricted mode or model is unconfirmed', async () => {
  for (const missing of ['mode', 'model']) {
    let calls = [];
    const connect = () => ({ async request(method) {
      calls.push(method);
      if (method==='initialize') return {protocolVersion:1};
      return { sessionId:'fixture',modes:{currentModeId:missing==='mode'?'vibe':AGENT_ID},configOptions:[{id:'model',currentValue:missing==='model'?'other':'auto'}] };
    }, subscribe() { return () => {}; }, async close() { calls.push('close'); } });
    await assert.rejects(collect(generate({mode:'managed',binary:'fake',process:{cwd:'/fixture'}},request,{connect})), /请求未发送/);
    assert.deepEqual(calls,['initialize','session/new','close']);
  }
});

test('headless path sends prompt over stdin, without trust flags or secrets in arguments', async () => {
  const chunks = await collect(generate({mode:'key',binary:'fake',process:{env:{KIRO_API_KEY:'ksk_fixture_only'}}},request,{run:async (_bin,args,_opts,{input}) => {
    assert.ok(args.includes('--no-interactive'));
    assert.ok(!args.some(x=>x.includes('trust')||x.includes('ksk_')||x.includes('Hello')));
    assert.match(input,/Hello/);
    assert.ok(args.includes('stream-json'));
    return {code:0,stdout:JSON.stringify({type:'runFinished',data:{sessionId:'s',status:'success',stopReason:'end_turn',finalText:'Answer',finalTextTruncated:false}})};
  }}));
  assert.equal(chunks[2].block.text,'Answer');
});

test('JSON-RPC refuses ACP permission requests and stops on cancellation', async () => {
  const child = new EventEmitter();
  Object.assign(child,{exitCode:null,signalCode:null,stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill(){this.exitCode=0;queueMicrotask(()=>this.emit('close'));}});
  const written = [];
  child.stdin.on('data',chunk=>written.push(JSON.parse(chunk.toString())));
  const abort = new AbortController();
  const connection = new AcpConnection('fake', {}, {spawn: () => child, signal:abort.signal});
  const pending = connection.request('initialize');
  child.stdout.write(JSON.stringify({jsonrpc:'2.0',id:'s1',method:'session/request_permission',params:{options:[{kind:'allow_always',optionId:'a'},{kind:'reject_once',optionId:'r'}]}})+'\n');
  assert.deepEqual(written[1].result,{outcome:{outcome:'selected',optionId:'r'}});
  abort.abort();
  await assert.rejects(pending,/已取消/);
  await connection.close();
});

test('request parsing drops extraneous fields and text projection rejects images', () => {
  assert.deepEqual(parseRequest({op:'connection',mode:'key',keyRef:'KIRO_API_KEY',secret:'hidden'}), {op:'connection',mode:'key',keyRef:'KIRO_API_KEY'});
  assert.throws(()=>parseRequest({op:'connection',mode:'override',keyRef:'A'}));
  assert.deepEqual(parseRequest({op:'connection',mode:'local',keyRef:''}), {op:'connection',mode:'local',keyRef:'KIRO_API_KEY'});
  assert.throws(()=>promptOf({messages:[{role:'user',content:[{type:'image'}]}]}),/仅支持文本/);
  assert.match(promptOf({messages:[msg('a','assistant'),msg('b')]}),/"role":"assistant"/);
});

test('diagnostic classification does not disclose upstream strings', () => {
  const failure = classifyCliFailure('Authentication required, ksk_fixture_only');
  assert.equal(failure.code, 'AUTH');
  assert.doesNotMatch(failure.message, /ksk_/);
  assert.match(classifyCliFailure('This version of Kiro is no longer supported').message, /更新官方/);
});

test('catalog accepts context window field aliases without inventing missing values', () => {
  const rows = parseCatalog(JSON.stringify({
    models: [
      { id: 'm-snake', context_window: 128_000, max_output_tokens: 8_192 },
      { id: 'm-camel', contextWindow: 200_000, maxOutputTokens: 16_384 },
      { id: 'm-nested', token_limits: { max_input_tokens: 500_000, max_output_tokens: 32_768 } },
    ],
  }));
  assert.deepEqual(rows.map(r => [r.id, r.contextWindow, r.maxTokens]), [
    ['m-snake', 128_000, 8_192],
    ['m-camel', 200_000, 16_384],
    ['m-nested', 500_000, 32_768],
  ]);
});

test('ACP path emits usage before finish from usage_update, _kiro.dev/metadata, and PromptResponse.usage', async () => {
  const observedSizes = [];
  const connectWith = (pushEvents, promptResult = { stopReason: 'end_turn' }) => () => {
    let listener;
    return {
      async request(method) {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 's1', modes: { currentModeId: AGENT_ID }, configOptions: [{ id: 'model', currentValue: 'auto' }] };
        pushEvents(listener);
        return promptResult;
      },
      subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
      async close() {},
    };
  };

  // Case 1: ACP usage_update only -> emits usage chunk & reports observed context window size.
  const usageUpdateChunks = await collect(generate(
    { mode: 'local', binary: 'fake', process: { cwd: '/fixture' } },
    { ...request, onContextWindow: s => observedSizes.push(s) },
    {
      connect: connectWith(push => {
        push({ sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 4_200, size: 200_000 } });
        push({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } });
      }),
    },
  ));
  assert.deepEqual(observedSizes, [200_000]);
  assert.deepEqual(usageUpdateChunks.slice(-2), [
    { type: 'usage', usage: { inputTokens: 4_200, outputTokens: 0 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);

  // Case 2: PromptResponse.usage takes precedence and maps ACP cache/thought fields.
  const promptUsageChunks = await collect(generate(
    { mode: 'local', binary: 'fake', process: { cwd: '/fixture' } },
    request,
    {
      connect: connectWith(push => {
        push({ sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 9_999, size: 200_000 } });
        push({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } });
      }, {
        stopReason: 'end_turn',
        usage: { inputTokens: 1_200, outputTokens: 300, cachedReadTokens: 800, thoughtTokens: 150, totalTokens: 2_300 },
      }),
    },
  ));
  assert.deepEqual(promptUsageChunks.slice(-2), [
    { type: 'usage', usage: { inputTokens: 1_200, outputTokens: 300, totalTokens: 2_300, cacheReadTokens: 800, reasoningTokens: 150 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);

  // Case 3: AcpConnection forwards _kiro.dev/metadata notifications and scales percentage by native window.
  const child = new EventEmitter();
  Object.assign(child, { exitCode: null, signalCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() { this.exitCode = 0; queueMicrotask(() => this.emit('close')); } });
  const conn = new AcpConnection('fake', {}, { spawn: () => child });
  const seen = [];
  conn.subscribe(p => seen.push(p));
  child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: '_kiro.dev/metadata', params: { sessionId: 's1', contextUsagePercentage: 25 } })}\n`);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]._notification, '_kiro.dev/metadata');
  await conn.close();

  const metaChunks = await collect(generate(
    { mode: 'local', binary: 'fake', process: { cwd: '/fixture' } },
    { ...request, nativeContextWindow: 200_000 },
    {
      connect: connectWith(push => {
        push({ sessionId: 's1', _notification: '_kiro.dev/metadata', contextUsagePercentage: 25 });
        push({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'meta' } } });
      }),
    },
  ));
  assert.deepEqual(metaChunks.slice(-2), [
    { type: 'usage', usage: { inputTokens: 50_000, outputTokens: 0 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
});

test('adapter learns contextWindow from ACP usage_update.size when CLI catalog omits it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-acp-win-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createStore({ file: join(root, 'state.json'), validate: (kind, value) => snapshotValidators[kind]?.(value) });
  const current = { mode: 'local', cliPath: '', keyRef: 'KIRO_API_KEY', disabledModels: [], enabledModels: [], modelDefaults: [] };
  const c = createController({
    root,
    store,
    settings: () => current,
    readKey: async () => undefined,
    deps: {
      resolve: async () => 'fake-binary',
      options: async () => ({ cwd: root, env: {} }),
      check: async () => {},
      version: async () => '3.5.0',
      run: async () => ({ code: 0, stdout: JSON.stringify([{ id: 'auto', name: 'Auto' }]) }),
    },
  });
  const connect = () => {
    let listener;
    return {
      async request(method) {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 's1', modes: { currentModeId: AGENT_ID }, configOptions: [{ id: 'model', currentValue: 'auto' }] };
        listener({ sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 2_500, size: 200_000 } });
        listener({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } });
        return { stopReason: 'end_turn' };
      },
      subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
      async close() {},
    };
  };
  const { adapterFor } = await import('../src/llm-adapter.mjs');
  const adapter = adapterFor(c, { get: () => undefined }, { generate: (target, opts) => generate(target, opts, { connect }) });
  await c.ready;
  await c.refresh(c.snapshot());
  assert.equal((await adapter.resolveModel('kiro-native', 'auto')).context, undefined);

  const chunks = await collect(adapter.stream({ provider: 'kiro-native', model: 'auto', messages: [msg('Hello')] }));
  assert.deepEqual(chunks.find(chunk => chunk.type === 'usage')?.usage, { inputTokens: 2_500, outputTokens: 0 });
  assert.equal((await adapter.resolveModel('kiro-native', 'auto')).context?.contextWindow, 200_000);
  assert.equal((await adapter.listModels()).find(m => m.id === 'auto')?.context?.contextWindow, 200_000);
  c.dispose();
});

test('registered ACP adapter forwards ordered system sections, replacements, and notices to session/prompt', async t => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { LlmRuntime, createMessage } = await import('@deepseek-ai/dsh-llm');
  const { adapterFor } = await import('../lib/llm-adapter.mjs');
  const { generate: libGenerate } = await import('../lib/adapter.mjs');

  const dir = await mkdtemp(join(tmpdir(), 'dsh-kiro-acp-sections-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore({ file: join(dir, 'state.json'), validate: (kind, value) => snapshotValidators[kind]?.(value) });
  t.after(() => store.dispose());
  const current = { mode: 'local', cliPath: '', keyRef: 'KIRO_API_KEY', disabledModels: [], enabledModels: [], modelDefaults: [] };
  const c = createController({
    root: dir,
    store,
    settings: () => current,
    readKey: async () => undefined,
    deps: {
      resolve: async () => 'fake-binary',
      options: async () => ({ cwd: dir, env: {} }),
      check: async () => {},
      version: async () => '3.5.0',
      run: async () => ({ code: 0, stdout: JSON.stringify([{ id: 'auto', name: 'Auto' }]) }),
    },
  });
  t.after(() => c.dispose());

  const capturedPrompts = [];
  const connect = () => {
    let listener;
    return {
      async request(method, params) {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 's1', modes: { currentModeId: AGENT_ID }, configOptions: [{ id: 'model', currentValue: 'auto' }] };
        if (method === 'session/prompt') {
          capturedPrompts.push(params.prompt[0].text);
          listener({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } });
          return { stopReason: 'end_turn' };
        }
        throw new Error(`unexpected ACP method ${method}`);
      },
      subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
      async close() {},
    };
  };

  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(LlmRuntime);
  const adapter = adapterFor(c, root, { generate: (target, opts) => libGenerate(target, opts, { connect }) });
  const unregister = root.llm.registerAdapter(['kiro-native'], adapter);
  t.after(() => unregister());
  await c.ready;
  await c.refresh(c.snapshot());

  const baseSystem = createMessage({
    role: 'system',
    content: [{ type: 'text', text: 'RED' }],
    source: { kind: 'system-prompt', sections: [{ name: 'format', state: 'active', order: 0, contentIndex: 0 }] },
  });
  const userMsg = createMessage({ role: 'user', content: [{ type: 'text', text: 'answer' }], source: { kind: 'user' } });

  // Turn 1: same-name replacement with empty replacement notice.
  await collect(root.llm.stream({
    provider: 'kiro-native',
    model: 'auto',
    messages: [
      baseSystem,
      createMessage({
        role: 'system',
        content: [{ type: 'text', text: 'BLUE' }],
        source: { kind: 'system-prompt', sections: [{ name: 'format', state: 'active', order: 0, contentIndex: 0 }] },
      }),
      userMsg,
    ],
  }));

  // Turn 2: independent section addition (must produce a different ACP prompt than same-name replacement).
  await collect(root.llm.stream({
    provider: 'kiro-native',
    model: 'auto',
    messages: [
      baseSystem,
      createMessage({
        role: 'system',
        content: [{ type: 'text', text: 'BLUE' }],
        source: { kind: 'system-prompt', sections: [{ name: 'independent-format', state: 'active', order: 1, contentIndex: 0 }] },
      }),
      userMsg,
    ],
  }));

  assert.equal(capturedPrompts.length, 2);
  assert.notEqual(capturedPrompts[0], capturedPrompts[1]);
  const [firstHistory, secondHistory] = capturedPrompts.map(text => JSON.parse(text.slice(text.indexOf('\n') + 1)));
  assert.deepEqual(firstHistory[0], { role: 'system', sections: [{ name: 'format', order: 0, state: 'active', text: 'RED' }] });
  assert.deepEqual(firstHistory[1], { role: 'system', sections: [{ name: 'format', order: 0, state: 'replaced', text: 'BLUE' }] });
  assert.deepEqual(secondHistory[1], { role: 'system', sections: [{ name: 'independent-format', order: 1, state: 'active', text: 'BLUE' }] });
});
