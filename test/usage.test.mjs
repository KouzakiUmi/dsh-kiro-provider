import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../src/store.mjs';
import creditGrants from './fixtures/credit-grants.json' with { type: 'json' };
import { createUsage, currentUsage, parseAcpUsage, parseUsage, validateUsage } from '../src/usage.mjs';

// Synthetic only. Direct shapes: AWS's public UsageBreakdown/FreeTrialInfo model and Magpie's
// packages/kiro/usage.test.mjs. KAS `data`: cplieger/marotte v0.2.0 internal/hub/account_usage_test.go.
const NOW = Date.UTC(2028, 3, 3), NEXT = Date.UTC(2028, 4, 1) / 1000;
const stamp = seconds => new Date(seconds * 1000).toISOString();
const find = (snapshot, kind) => snapshot.windows.find(w => w.kind === kind);
const disabled = { overageStatus: 'DISABLED' }, enabled = { overageStatus: 'ENABLED' };
const resource = { resourceType: 'CREDIT', displayName: 'Credit', displayNamePlural: 'Credits', unit: 'INVOCATIONS' };
function stable(value) {
  assert.deepEqual(validateUsage(JSON.parse(JSON.stringify(value))), value, 'disk and fresh projections agree');
  return value;
}
const api = (row, config = disabled, extras = {}) => stable(parseUsage({ usageBreakdownList: [{ ...resource, ...row }],
  overageConfiguration: config, ...extras }, NOW));
const cli = (row, extras = {}) => stable(parseAcpUsage({ usageBreakdowns: [{ ...resource, ...row }], ...extras }));

// A missing component is an absent property (not null, NaN or 0). Assert the derived ratio
// separately so no finite-looking percentage can survive a missing/zero denominator.
const readings = w => [w.used, w.limit, w.percent];

test('precision wins, including zero; the billing unit is not currency and expirations are not resets', () => {
  const out = api({ currentUsage: 14, currentUsageWithPrecision: 14.25, usageLimit: 100, usageLimitWithPrecision: 100.5,
    nextDateReset: NEXT + 0.25, currency: 'USD', overageCharges: 90,
    freeTrialInfo: { freeTrialStatus: 'ACTIVE', currentUsage: 6, currentUsageWithPrecision: 0, usageLimit: 12, freeTrialExpiry: NEXT + 0.125 },
    bonuses: [{ status: 'ACTIVE', displayName: 'Welcome credit', currentUsage: 0, usageLimit: 7.25, expiresAt: NEXT + 0.5 }],
  }, disabled, { nextDateReset: NEXT + 800, subscriptionInfo: { subscriptionTitle: 'KIRO PRO+' }, userInfo: { email: 'dev@example.test' } });
  assert.equal(out.plan, 'Kiro Pro+'); assert.equal(out.user, 'dev@example.test');
  assert.equal(out.partial, undefined); assert.equal(out.overageStatus, 'disabled');
  assert.equal(out.windows.length, 3);
  for (const w of out.windows) { assert.equal(w.resourceType, 'CREDIT'); assert.equal(w.unit, 'credits'); }
  const plan = find(out, 'plan'), trial = find(out, 'trial'), bonus = find(out, 'bonus');
  assert.deepEqual(readings(plan), [14.25, 100.5, 100 * (14.25 / 100.5)]); assert.equal(plan.resetsAt, stamp(NEXT + 0.25));
  assert.deepEqual(readings(trial), [0, 12, 0]); assert.equal(trial.expiresAt, stamp(NEXT + 0.125)); assert.equal(trial.resetsAt, undefined);
  assert.deepEqual(readings(bonus), [0, 7.25, 0]); assert.equal(bonus.name, 'Welcome credit'); assert.equal(bonus.expiresAt, stamp(NEXT + 0.5));
  assert.doesNotMatch(JSON.stringify(out), /USD|overageCharges/);
});

test('numeric fallbacks are type checked per field; unknown/missing/zero and percentage-only never alias', () => {
  const p = row => find(api(row), 'plan');
  assert.deepEqual(readings(p({ currentUsage: 3, currentUsageWithPrecision: NaN, usageLimit: 20 })), [3, 20, 15]);
  assert.deepEqual(readings(p({ currentUsageWithPrecision: 0, currentUsage: 3, usageLimitWithPrecision: 0, usageLimit: 20 })), [0, 0, undefined]);
  assert.deepEqual(readings(p({ currentUsage: 2 })), [2, undefined, undefined]);
  for (const bad of [undefined, null, false, '0', NaN, Infinity, -1, 2 ** 53]) {
    const out = api({ currentUsageWithPrecision: bad, usageLimit: 20 });
    assert.deepEqual(readings(find(out, 'plan')), [undefined, 20, undefined]); assert.equal(out.partial, true);
  }
  assert.equal(p({ currentUsage: 1.75, usageLimit: 3 }).used, undefined, 'the non-precision plan field is an integer');
  const percentOnly = stable(parseUsage({ limits: [{ type: 'PERCENTAGE', percentUsed: 70 }] }, NOW));
  assert.deepEqual(percentOnly.windows, []); assert.equal(percentOnly.partial, true);
  assert.deepEqual(api({ percentUsed: 70 }).windows, []);
  const zero = api({ currentUsage: 0, usageLimit: 8 });
  assert.deepEqual(readings(find(zero, 'plan')), [0, 8, 0]); assert.equal(zero.partial, undefined);
});

test('explicit overage counts split aggregate usage once and never mix money, including fractional totals', () => {
  const out = api({ currentUsage: 8, currentUsageWithPrecision: 8.3, currentOverages: 1, currentOveragesWithPrecision: 1.2,
    usageLimit: 10, overageCap: 2, overageCapWithPrecision: 2.4, currency: 'USD', overageCharges: 555, overageRate: 99 }, enabled);
  assert.equal(out.windows.length, 2); assert.equal(out.partial, undefined); assert.equal(out.overageStatus, 'enabled');
  const plan = find(out, 'plan'), over = find(out, 'overage');
  assert.equal(plan.used, 7.1); assert.equal(plan.limit, 10); assert.equal(plan.aside, true);
  assert.deepEqual(readings(over), [1.2, 2.4, 50]); assert.equal(over.aside, undefined);
  const zero = api({ currentUsage: 1, usageLimit: 5, currentOverages: 2, currentOveragesWithPrecision: 0,
    overageCap: 8, overageCapWithPrecision: 0 }, enabled);
  assert.deepEqual(readings(find(zero, 'overage')), [0, 0, undefined]); assert.equal(find(zero, 'plan').aside, undefined);
  const integers = api({ currentUsage: 13, usageLimit: 10, currentOverages: 3, overageCap: 6 }, enabled);
  assert.deepEqual(readings(find(integers, 'plan')), [10, 10, 100]); assert.deepEqual(readings(find(integers, 'overage')), [3, 6, 50]);
});

test('an absent or inconsistent overage counter is not total minus limit, zero, or charges divided by rate', () => {
  const row = { currentUsage: 14, usageLimit: 10, overageCap: 30, overageCharges: 0.2, overageRate: 0.04, currency: 'USD' };
  for (const counters of [{}, { currentOverages: -1 }, { currentOveragesWithPrecision: 15 }]) {
    const out = api({ ...row, ...counters }, enabled), plan = find(out, 'plan');
    assert.equal(out.partial, true); assert.deepEqual(readings(plan), [undefined, 10, undefined]); assert.equal(plan.totalUsed, 14);
    assert.deepEqual(readings(find(out, 'overage')), [undefined, 30, undefined]);
  }
  const noCap = api({ ...row, currentOverages: 4, overageCap: undefined }, enabled);
  assert.deepEqual(readings(find(noCap, 'overage')), [4, undefined, undefined]); assert.equal(noCap.overageStatus, 'enabled');
  const noNumbers = api({ overageCharges: 10, currency: 'USD', overageRate: 1 }, enabled);
  assert.deepEqual(noNumbers.windows, []); assert.equal(noNumbers.partial, true);
});

test('enabled, disabled, legacy boolean and unknown/conflicting overage status are distinguished', () => {
  const row = { currentUsage: 2, usageLimit: 10, currentOverages: 0, overageCap: 5 };
  assert.equal(find(api(row), 'overage'), undefined, 'a disabled account can still report a configured cap');
  assert.equal(api(row, { overageEnabled: false }).overageStatus, 'disabled');
  assert.equal(api(row, { overageEnabled: true }).overageStatus, 'enabled');
  for (const config of [{ overageStatus: 'FUTURE', overageEnabled: true }, null, { overageEnabled: 'true' }]) {
    const out = api(row, config, { subscriptionInfo: { overageCapability: 'OVERAGE_CAPABLE' } });
    assert.equal(out.overageStatus, undefined); assert.equal(find(out, 'overage'), undefined); assert.equal(out.partial, true);
  }
  const unknownSplit = api({ ...row, currentOverages: undefined }, { overageStatus: 'FUTURE' });
  assert.equal(find(unknownSplit, 'plan').totalUsed, 2); assert.equal(find(unknownSplit, 'plan').percent, undefined);
  const conflict = api(row, { ...disabled, overageEnabled: true });
  assert.equal(conflict.overageStatus, 'disabled'); assert.equal(conflict.partial, true);
  const historic = api({ ...row, currentOverages: 1 }, disabled);
  assert.deepEqual(readings(find(historic, 'overage')), [1, undefined, undefined]); assert.equal(find(historic, 'plan').used, 1);
});

test('direct monthly credits stay visible alongside spent promotion and upgrade-trial credits', () => {
  const out = stable(parseUsage(creditGrants, NOW));
  assert.equal(out.partial, undefined);
  assert.deepEqual(out.windows.map(w => [w.kind, w.name, w.used, w.limit]), [
    ['plan', 'Credits', 42.25, 200], ['bonus', 'Promotion credits', 0, 1200], ['bonus', 'Trial credits', 93.75, 100],
  ]);
  const plan = find(out, 'plan');
  assert.equal(plan.totalUsed, undefined); assert.equal(plan.limit - plan.used, 157.75);
  assert.equal(Math.round(100 - plan.percent), 79);
});

test('trial and bonus counters belong to their own windows; missing data stays unknown', () => {
  const row = { currentUsage: 7, usageLimit: 10, bonuses: [
    { displayName: 'One', status: 'ACTIVE', currentUsage: 0.75, usageLimit: 2.5 },
    { displayName: 'Two', status: 'ACTIVE', usageLimitWithPrecision: 2.4, usageLimit: 2 },
  ] };
  const out = api(row), plan = find(out, 'plan');
  assert.equal(out.partial, true); assert.deepEqual(readings(plan), [7, 10, 70]);
  assert.deepEqual(out.windows.filter(w => w.kind === 'bonus').map(readings), [[0.75, 2.5, 30], [undefined, 2.4, undefined]]);
  assert.equal(find(api({ ...row, currentUsage: undefined }), 'plan').used, undefined);
  const trialRow = { currentUsageWithPrecision: 4.5, usageLimit: 15, freeTrialInfo: {
    freeTrialStatus: 'ACTIVE', currentUsageWithPrecision: 1.25, usageLimit: 4, freeTrialExpiry: NEXT } };
  const trial = api(trialRow);
  assert.deepEqual(readings(find(trial, 'plan')), [4.5, 15, 30]);
  assert.deepEqual(readings(find(trial, 'trial')), [1.25, 4, 31.25]); assert.equal(trial.partial, undefined);
  const expired = api({ ...trialRow, freeTrialInfo: { ...trialRow.freeTrialInfo, freeTrialStatus: 'EXPIRED' } });
  assert.deepEqual(expired.windows, [find(trial, 'plan')]); assert.equal(expired.partial, undefined);
});

test('purchases and ambiguous counters are not silently promoted to a plan balance', () => {
  const b = { status: 'ACTIVE', currentUsage: 2.5, usageLimit: 5 };
  for (const extra of [{ currentUsage: 15 }, { currentOverages: 1 }, { resourceType: 'VIBE' }, { bonuses: {} }]) {
    const out = api({ currentUsage: 7, usageLimit: 10, bonuses: [b], ...extra });
    assert.equal(out.partial, true); assert.equal(find(out, 'plan').used, undefined);
    assert.equal(find(out, 'plan').totalUsed, extra.currentUsage ?? 7);
  }
  const pack = { currentUsageWithPrecision: 1.5, usageLimitWithPrecision: 10, expiresAt: NEXT };
  const combined = api({ currentUsage: 11, usageLimit: 10, addOnMetadata: { addOns: [pack], addOnTotalLimit: 10 }, overageCredits: [pack] });
  assert.deepEqual(combined.windows.map(w => w.kind), ['plan']); assert.equal(find(combined, 'plan').totalUsed, 11); assert.equal(combined.partial, true);
  const totalsOnly = api({ currentUsage: 11, overageCredits: [pack] });
  assert.deepEqual(readings(find(totalsOnly, 'plan')), [undefined, undefined, undefined]); assert.equal(find(totalsOnly, 'plan').totalUsed, 11);
});

test('only explicitly active and not-yet-expired grants are projected; timestamp bounds do not throw', () => {
  const b = { status: 'ACTIVE', currentUsage: 0, usageLimit: 9 };
  const t = { freeTrialStatus: 'ACTIVE', currentUsage: 0, usageLimit: 9 };
  for (const date of [NOW / 1000 - 1, NOW / 1000, 0, -1, '2030-05-01', NOW, Infinity, 1e300]) {
    const out = api({ currentUsage: 0, usageLimit: 10, bonuses: [{ ...b, expiresAt: date }], freeTrialInfo: { ...t, freeTrialExpiry: date } });
    assert.deepEqual(out.windows.map(w => w.kind), ['plan']);
  }
  const phases = api({ currentUsage: 2, usageLimit: 10, bonuses: ['EXPIRED', 'EXHAUSTED', 'FUTURE', null].map(status => ({ ...b, status })),
    freeTrialInfo: { ...t, freeTrialStatus: 'FUTURE' }, nextDateReset: 1e300 });
  assert.deepEqual(phases.windows.map(w => w.kind), ['plan']); assert.equal(phases.partial, true); assert.equal(phases.windows[0].resetsAt, undefined);
  const open = api({ bonuses: [b], freeTrialInfo: t }, disabled, { nextDateReset: NEXT, daysUntilReset: 2 });
  for (const w of open.windows) { assert.equal(w.expiresAt, undefined); assert.equal(w.resetsAt, undefined); }
  const resetFallback = api({ currentUsage: 1, usageLimit: 10, nextDateReset: 0 }, disabled, { nextDateReset: NEXT });
  assert.equal(find(resetFallback, 'plan').resetsAt, stamp(NEXT));
});

test('separate dimensions remain separate; names, currencies and unrelated counters never identify a credit pool', () => {
  const out = stable(parseUsage({ usageBreakdownList: [
    resource, { resourceType: 'VIBE', unit: 'INVOCATIONS', displayName: 'Vibe' },
    { resourceType: 'NEW_RESOURCE', unit: 'SECONDS' }, { resourceType: 'AGENTIC_REQUEST' },
    { resourceType: 'SPEC', displayNamePlural: 'Credits', currency: 'USD' }, {},
  ].map((row, i) => ({ ...row, currentUsage: i, usageLimit: 10, nextDateReset: NEXT })) }, NOW));
  assert.deepEqual(out.windows.map(w => [w.resourceType, w.unit]), [['CREDIT', 'credits'], ['VIBE', 'INVOCATIONS'],
    ['NEW_RESOURCE', 'SECONDS'], ['AGENTIC_REQUEST', undefined], ['SPEC', undefined], [undefined, undefined]]);
  const singular = { ...resource, currentUsage: 3, usageLimit: 4 };
  assert.equal(parseUsage({ usageBreakdown: singular }).windows.length, 1);
  assert.equal(parseUsage({ usageBreakdown: singular, usageBreakdownList: [singular] }).windows.length, 1);
});

test('empty/plan-only data is not an exhausted balance; a wrong envelope cannot clear a last good snapshot', () => {
  for (const input of [null, 'x', [], {}, { usageBreakdowns: [] }, { error: 'do-not-echo' }, { usageBreakdownList: {} }]) {
    assert.throws(() => parseUsage(input), err => err.code === 'INVALID_RESPONSE' && !err.message.includes('do-not-echo'));
  }
  assert.deepEqual(parseUsage({ usageBreakdownList: [] }).windows, []);
  assert.deepEqual(parseUsage({ limits: [] }).windows, []);
  const out = stable(parseUsage({ subscriptionInfo: { subscriptionTitle: 'KIRO FREE' } }));
  assert.equal(out.plan, 'Kiro Free'); assert.deepEqual(out.windows, []);
});

test('ACP account data separates counted overage, preserves the reported calendar date, and does not echo messages', () => {
  const out = cli({ used: 10.4, currentOverages: 0.4, limit: 10, hasLimit: true, percentage: 104, currency: 'USD', overageCharges: 123 },
    { planName: 'KIRO POWER', billingCycleReset: '2028-02-29', overagesEnabled: true, message: 'do-not-echo' });
  assert.equal(out.plan, 'Kiro Power'); assert.equal(out.resetDate, '2028-02-29'); assert.equal(out.overageStatus, 'enabled');
  assert.deepEqual(readings(find(out, 'plan')), [10, 10, 100]); assert.equal(find(out, 'plan').resetsAt, undefined);
  assert.deepEqual(readings(find(out, 'overage')), [0.4, undefined, undefined]); assert.equal(out.partial, true);
  assert.doesNotMatch(JSON.stringify(out), /USD|123|do-not-echo|104|T00:00/);
  assert.deepEqual(stable(parseAcpUsage(null)), { windows: [] });
  for (const bad of [undefined, [], {}, { success: false, message: 'do-not-echo' }, { planName: 'Kiro', usageBreakdowns: {} }])
    assert.throws(() => parseAcpUsage(bad), { code: 'INVALID_RESPONSE' });
});

test('ACP hasLimit governs the denominator; date-only/percentage inputs cannot fabricate exact facts', () => {
  for (const hasLimit of [false, undefined, 'true']) {
    const out = cli({ used: 0, limit: 100, percentage: 98, hasLimit }, { billingCycleReset: '2026-02-29', overagesEnabled: false });
    assert.deepEqual(readings(find(out, 'plan')), [0, undefined, undefined]); assert.equal(out.partial, true); assert.equal(out.resetDate, undefined);
  }
  const noGrant = cli({ used: 0, limit: 0, hasLimit: true }, { overagesEnabled: false });
  assert.deepEqual(readings(find(noGrant, 'plan')), [0, 0, undefined]);
  const onlyPct = cli({ percentage: 77, hasLimit: true, limit: 20 });
  assert.deepEqual(readings(find(onlyPct, 'plan')), [undefined, 20, undefined]);
  const extras = cli({ used: 5, limit: 10, hasLimit: true }, { bonusCredits: [{ used: 1, total: 3 }], addOnCredits: [{ used: 1, total: 3 }] });
  assert.equal(find(extras, 'plan').totalUsed, 5); assert.equal(find(extras, 'plan').used, undefined); assert.equal(extras.partial, true);
});

test('projection caps match RPC/storage bounds; whitelist includes no arbitrary account data', () => {
  const marker = 'do-not-persist';
  const bonus = { status: 'ACTIVE', currentUsage: 0, usageLimit: 9, description: marker, bonusCode: marker };
  const row = { ...resource, displayNamePlural: 'x'.repeat(100), unit: 'a'.repeat(100), currentUsage: 1, usageLimit: 20,
    bonuses: Array(40).fill(bonus), secret: marker };
  const result = stable(parseUsage({ usageBreakdownList: Array(40).fill(row), credentials: marker,
    subscriptionInfo: { subscriptionTitle: 'x'.repeat(200) }, userInfo: { userId: marker, email: 'bad\n@example.test' } }));
  assert.equal(result.windows.length, 48); assert.equal(result.partial, true); assert.equal(result.user, undefined); assert.equal(result.plan, undefined);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(marker));
  assert.ok(result.windows.every(w => w.name.length <= 80 && w.unit === undefined));
  assert.equal(validateUsage({ windows: Array(49).fill({}) }), undefined); assert.equal(validateUsage({ projectionVersion: 99, windows: [] }), undefined);
  const saved = validateUsage({ projectionVersion: 2, secret: marker, windows: [
    { kind: 'future', name: 'x', used: 1, limit: 10 }, { kind: 'plan', name: 'x', used: -1, limit: 10 },
    { kind: 'bonus', name: 'x', used: 1, limit: 10, expiresAt: marker }, { kind: 'plan', name: 'a', used: 1, limit: 8, percent: 44, secret: marker },
  ] });
  assert.equal(saved.windows.length, 1); assert.deepEqual(readings(saved.windows[0]), [1, 8, 12.5]); assert.equal(saved.partial, true);
  assert.doesNotMatch(JSON.stringify(saved), new RegExp(marker));
});

test('cold loading v1 snapshots never revives fake zero/overage; cached grants disappear at their deadline without I/O', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kiro-quota-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const expiry = stamp(NOW / 1000 + 0.5), file = join(root, 'state.json');
  const value = { plan: 'Kiro Pro', windows: [
    { kind: 'plan', name: 'Credits', used: 0, limit: 10, percent: 0, resetsAt: expiry },
    { kind: 'trial', name: 'Trial', used: 0, limit: 7, percent: 0, resetsAt: expiry },
    { kind: 'overage', name: 'Overage', used: 0, limit: 40, percent: 0 },
  ] };
  await writeFile(file, JSON.stringify({ version: 1, entries: { 'usage:old': { at: NOW, value } } }));
  const store = createStore({ file, validate: (_kind, v) => validateUsage(v) }); await store.load();
  const cached = store.get('usage', 'old').value, plan = find(cached, 'plan'), trial = find(cached, 'trial');
  assert.equal(cached.partial, true); assert.equal(cached.plan, 'Kiro Pro'); assert.deepEqual(readings(plan), [undefined, 10, undefined]);
  assert.equal(trial.expiresAt, expiry); assert.equal(trial.resetsAt, undefined); assert.equal(find(cached, 'overage'), undefined);
  assert.equal(currentUsage(cached, NOW + 499), cached);
  assert.deepEqual(currentUsage(cached, NOW + 500).windows, [plan], 'past plan reset does not mean renewed or spent');
  assert.deepEqual(currentUsage(value, NOW + 500).windows.map(w => w.kind), ['plan', 'overage']);
  assert.equal(currentUsage(undefined, NOW), undefined); assert.equal(cached.windows.length, 2, 'read filtering never mutates stored readings');
  const fresh = api({ bonuses: [{ status: 'ACTIVE', currentUsage: 1, usageLimit: 15, expiresAt: NOW / 1000 + 0.5 }] });
  assert.deepEqual(currentUsage(fresh, NOW + 500).windows, []);
});

test('refresh replaces a cached unsplit v2 reading without guessing what its total meant', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kiro-credit-grants-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'state.json'), options = { file, validate: (_kind, v) => validateUsage(v) };
  const old = { projectionVersion: 2, partial: true, windows: [
    { kind: 'plan', name: 'Credits', resourceType: 'CREDIT', unit: 'credits', totalUsed: 42.25, limit: 200 },
  ] };
  const store = createStore(options);
  await store.set('usage', 'fixture', old, NOW);
  const usage = createUsage({ store, keyOf: s => s, fetch: async () => parseUsage(creditGrants, NOW) });
  assert.deepEqual(usage.read('fixture').value, old);
  const fresh = await usage.refresh('fixture', { force: true });
  assert.equal(find(fresh, 'plan').used, 42.25); assert.equal(fresh.partial, undefined);
  const reopened = createStore(options); await reopened.load();
  assert.deepEqual(reopened.get('usage', 'fixture').value, fresh);
});

test('invalid refresh preserves prior direct data and the caller can choose the resource TTL', async () => {
  const store = { get: () => undefined, set: async () => {} };
  let raw = { usageBreakdownList: [{ ...resource, currentUsage: 0, usageLimit: 10 }] };
  const usage = createUsage({ store, keyOf: () => 'synthetic', fetch: async () => parseUsage(raw), ttl: 0 });
  const prior = await usage.refresh('subject'); assert.equal(usage.read('subject').stale, true);
  raw = { typo: [] };
  await assert.rejects(usage.refresh('subject', { force: true }), { code: 'INVALID_RESPONSE' });
  assert.deepEqual(usage.read('subject').value, prior); assert.equal(usage.read('subject').error, 'Kiro 没有返回有效额度信息。');
});
