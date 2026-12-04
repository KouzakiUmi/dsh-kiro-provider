// Optional offline interaction smoke; resolve React 19, react-dom 19 and jsdom 27 from a separate dev directory.
// After building: node scripts/smoke-web.mjs <directory containing node_modules>
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { parseUsage } from '../lib/usage.mjs';
import creditGrants from '../test/fixtures/credit-grants.json' with { type: 'json' };

const deps = createRequire(resolve(process.argv[2] ?? '.', 'package.json'));
const { JSDOM } = deps('jsdom');
const dom = new JSDOM('<!doctype html><html lang="zh"><body><main></main></body></html>', { pretendToBeVisual: true });
const { window } = dom;
const { document } = window;
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const React = deps('react');
const { createRoot } = deps('react-dom/client');
assert.match(React.version, /^19\./);
let plugin;
window.__ModuleLoader__ = { load: entry => { plugin = entry.factory(name => { assert.equal(name, 'react'); return React; }); } };
const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
vm.runInNewContext(source, { document, window, setTimeout, clearTimeout, setInterval, clearInterval, URL, console });
const directoryState = { current: { provider: 'kiro-native', model: 'demo-model' } };
const directory = { store: { subscribe: () => () => {}, getSnapshot: () => directoryState } };
let snapshot = {
  mode: 'oauth', cliVersion: null, keyRef: 'DEMO_KEY', region: 'us-east-1', oauthConnected: true,
  models: [], modelDefaults: [], catalogAt: null, catalogSource: 'none',
  advanced: { quotaRefreshSeconds: 60, streamIdleTimeoutMs: 180000, maxRequestImageBytes: 10000000, autoOpenBrowser: false },
  usage: { supported: true, user: 'fixture@example.invalid', at: Date.now(), windows: [{ kind: 'plan', name: 'Credits', unit: 'credits', used: 99.8, limit: 100, percent: 99.8 }] },
};
const ops = [];
const effortIds = ['low', 'medium', 'high', 'xhigh', 'max'];
const summaries = ['auto', 'concise', 'detailed'];
const client = { async invoke(request) {
  const { op } = request;
  ops.push(op);
  if (op === 'refresh') {
    snapshot = { ...snapshot, models: [{ id: 'amazon-ergo', name: 'Amazon Ergo', enabled: true, efforts: effortIds, reasoningSummaries: summaries,
      contextWindow: 1_000_000, maxTokens: 64000, inputModalities: ['text'] }], catalogAt: Date.now(), catalogSource: 'memory' };
    return snapshot;
  }
  if (op === 'modelSettings') {
    const { id, effort, summary } = request;
    assert.equal(id, 'amazon-ergo'); assert.equal(effort, 'xhigh'); assert.equal(summary, 'concise');
    snapshot = { ...snapshot, modelDefaults: [{ id, effort, summary }] };
    return snapshot;
  }
  if (op === 'loginStatus') return { phase: 'idle' };
  if (op === 'usage') {
    const value = ops.filter(x => x === 'usage').length === 1 ? parseUsage(creditGrants)
      : { partial: true, windows: [{ kind: 'plan', name: 'Credits', limit: 100, totalUsed: 3, unit: 'credits' }] };
    snapshot = { ...snapshot, usage: { supported: true, at: Date.now(), user: 'fixture@example.invalid', ...value } };
  }
  assert.ok(op === 'status' || op === 'usage');
  return snapshot;
} };
const root = createRoot(document.querySelector('main'));
const click = selector => React.act(async () => { assert.ok(selector); selector.click(); });
const button = name => [...document.querySelectorAll('button')].find(b => b.textContent === name);
let passed = false;
try {
  const h = React.createElement;
  await React.act(async () => root.render(h(React.StrictMode, null, h(plugin.Settings, { client }), h(plugin.KiroUsagePill, { call: client.invoke, directory, sessionId: 's-test' }))));
  assert.equal(document.querySelector('[role="tab"][aria-selected="true"]').textContent, '概览');
  assert.match(document.querySelector('[role="progressbar"]').getAttribute('aria-label'), /<1%/);
  assert.match(document.body.textContent, /fixture@example\.invalid/);
  assert.ok(!ops.includes('usage'));
  await click(button('刷新额度'));
  const readings = node => {
    assert.match(node.textContent, /套餐额度有剩余/);
    assert.doesNotMatch(node.textContent, /数据不完整|未拆分|剩余比例未知/);
    const cards = [...node.querySelectorAll('.kiro-card')].map(el => el.textContent);
    assert.ok(cards.some(s => s.includes('已用 42.25 / 上限 200 credits') && s.includes('剩余 157.75 credits')));
    assert.ok(cards.some(s => s.includes('Promotion credits') && s.includes('剩余 1200 credits')));
    assert.ok(cards.some(s => s.includes('Trial credits') && s.includes('剩余 6.25 credits')));
    assert.deepEqual([...node.querySelectorAll('[role="progressbar"]')].map(el => el.getAttribute('aria-label')),
      ['套餐额度 剩余 79%', 'Promotion credits 剩余 100%', 'Trial credits 剩余 6%']);
  };
  readings(document.querySelector('.kiro-window-list').closest('section'));
  const quotaButton = document.querySelector('.kiro-quota-trigger');
  await click(quotaButton);
  readings(document.querySelector('[role="dialog"]'));
  await click(document.querySelector('.kiro-quota-close'));
  await click(button('刷新额度'));
  assert.match(document.body.textContent, /周期总用量 3 credits（未拆分）/);
  assert.equal(document.querySelector('[role="progressbar"]'), null);
  assert.equal(ops.filter(x => x === 'usage').length, 2);
  // Exercise the built settings UI, not just the controller: refresh → expand → select → save → reopen.
  await click(button('模型'));
  await click(button('刷新模型'));
  await click(button('默认设置'));
  const selectFor = text => [...document.querySelectorAll('.kiro-row-detail label')].find(l => l.textContent.includes(text))?.querySelector('select');
  const choose = (el, value) => React.act(async () => { el.value = value; el.dispatchEvent(new window.Event('change', { bubbles: true })); });
  const effort = selectFor('思考'), summary = selectFor('摘要');
  assert.deepEqual([...effort.options].map(o => o.value), ['', ...effortIds]);
  assert.deepEqual([...summary.options].map(o => o.value), ['', ...summaries]);
  assert.equal(effort.value, ''); assert.equal(summary.value, '');
  assert.ok(document.querySelector('.kiro-row-detail input[type="number"]').disabled);
  await choose(effort, 'xhigh'); await choose(summary, 'concise');
  await click(button('保存默认设置'));
  assert.deepEqual(snapshot.modelDefaults, [{ id: 'amazon-ergo', effort: 'xhigh', summary: 'concise' }]);
  await click(button('概览')); await click(button('模型')); await click(button('默认设置'));
  assert.equal(selectFor('思考').value, 'xhigh'); assert.equal(selectFor('摘要').value, 'concise');
  const firstTab = document.querySelector('[role="tab"]'); firstTab.focus();
  await React.act(async () => firstTab.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'End' })));
  assert.equal(document.activeElement.textContent, '高级');
  assert.equal(document.activeElement.getAttribute('aria-selected'), 'true');
  assert.equal(document.querySelectorAll('input[type="number"][aria-label]').length, 3);
  const trigger = document.querySelector('.kiro-quota-trigger');
  await click(trigger);
  assert.match(document.querySelector('[role="dialog"]').textContent, /未拆分/);
  await React.act(async () => document.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'Escape' })));
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(document.activeElement, trigger);
  // Simulate a host confirming logout, even if a misbehaving reply retained other account fields.
  snapshot = { ...snapshot, oauthConnected: false };
  await React.act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
  await click(button('概览'));
  await click(trigger);
  assert.match(document.body.textContent, /需要登录/);
  assert.doesNotMatch(document.body.textContent, /fixture@example\.invalid|总用量 3/);
  assert.equal(document.querySelector('[role="dialog"] a[href]'), null);
  assert.doesNotMatch(document.querySelector('.kiro-quota-foot').textContent, /上次读取/);
  // Assume a stale host still returns identity fields. Neither surface may render them.
  snapshot = { ...snapshot, mode: 'local', usage: { ...snapshot.usage, manualOnly: true, at: Date.now() - 60_000, plan: 'Expired Plan', user: 'expired@example.invalid' } };
  await React.act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
  assert.match(document.querySelector('.kiro-quota-trigger').textContent, /需重查/);
  assert.match(document.querySelector('[role="dialog"]').textContent, /CLI 读数已过期/);
  assert.doesNotMatch(document.body.textContent, /Expired Plan|expired@example\.invalid|总用量 3/);
  passed = true;
} finally {
  await React.act(async () => root.unmount());
  window.close();
}
if (passed) console.log(`Web DOM smoke OK (React ${React.version}, jsdom ${deps('jsdom/package.json').version}): StrictMode, Ergo settings refresh/select/save/reopen, monthly/bonus/trial credit cards in settings and popover, unknown vs fractional usage, identity, tabs, Esc/focus, and cleanup. No real account or visual-layout test.`);
