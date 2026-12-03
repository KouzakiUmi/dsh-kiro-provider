import { KiroProblem } from './cli.mjs';
import { createResource } from './resource.mjs';

const VERSION = 2, MAX_ROWS = 24, MAX_WINDOWS = 48;
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const count = x => Number.isFinite(x) && x >= 0 && x <= Number.MAX_SAFE_INTEGER ? x : undefined;
const label = (x, max = 80) => typeof x === 'string' && x.length <= max && !/[\x00-\x1f\x7f]/.test(x) ? x.trim() || undefined : undefined;
const tag = x => typeof x === 'string' && x.length <= 80 && /^[a-z]/i.test(x) && !/[^a-z0-9_-]/i.test(x) ? x.toUpperCase() : undefined;
const flag = x => x === true ? 'enabled' : x === false ? 'disabled' : undefined;
const email = x => label(x, 320) && /^[^\s@]+@[^\s@]+$/.test(x) ? x : undefined;
const invalid = () => new KiroProblem('Kiro 没有返回有效额度信息。', 'INVALID_RESPONSE');
const optional = (key, value) => value === undefined ? {} : { [key]: value };
const grants = kind => kind === 'trial' || kind === 'bonus';

// Smithy JSON timestamps are epoch SECONDS, including fractions. Reject milliseconds/overflows
// rather than rolling a deadline forward or treating an invalid expiration as open-ended.
const YEAR_10000_SECONDS = Date.UTC(10000, 0, 1) / 1000;
const iso = sec => Number.isFinite(sec) && sec > 0 && sec < YEAR_10000_SECONDS ? new Date(sec * 1000).toISOString() : undefined;
function dateOnly(x) {
  if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x)) return undefined;
  const t = Date.parse(`${x}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().startsWith(x) ? x : undefined;
}
function instant(x) {
  if (typeof x !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x)) return undefined;
  const t = Date.parse(x);
  return Number.isFinite(t) && new Date(t).toISOString() === x ? x : undefined;
}

function snapshot(title, overageStatus) {
  const plan = label(title)?.toLowerCase().split(/\s+/).map(w => w === 'kiro' ? 'Kiro' : w[0].toUpperCase() + w.slice(1)).join(' ').slice(0, 80);
  return { projectionVersion: VERSION, ...optional('plan', plan), ...optional('overageStatus', overageStatus), windows: [] };
}

function bounded(out, list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw invalid();
  if (list.length > MAX_ROWS) out.partial = true;
  return list.slice(0, MAX_ROWS);
}

function dimension(row) {
  const resourceType = tag(row.resourceType);
  let unit = tag(row.unit);
  // The CLI reports CREDIT + INVOCATIONS as credits. INVOCATIONS by itself (e.g. VIBE) isn't credits.
  if (unit === 'CREDIT' || unit === 'CREDITS' || (resourceType === 'CREDIT' && (row.unit == null || unit === 'INVOCATIONS'))
    || (row.unit == null && row.resourceType == null && [row.displayName, row.displayNamePlural].some(n => /^credits?$/i.test(label(n) ?? '')))) unit = 'credits';
  return { ...optional('resourceType', resourceType), ...optional('unit', unit) };
}

// Plan/trial integers and *WithPrecision refer to the SAME measure, not additive balances.
// Bonus currentUsage/usageLimit may themselves be fractional. Never coerce null, text or missing to 0.
function metric(row, key, fractionalBase = false) {
  const fallback = row?.[key];
  return count(row?.[`${key}WithPrecision`]) ?? (fractionalBase || Number.isSafeInteger(fallback) ? count(fallback) : undefined);
}
function add(out, kind, name, used, limit, details) {
  if (out.windows.length >= MAX_WINDOWS || (used === undefined && limit === undefined && details.totalUsed === undefined)) { out.partial = true; return; }
  const percent = used !== undefined && limit > 0 ? 100 * (used / limit) : undefined;
  if (used === undefined || limit === undefined || (limit > 0 && !Number.isFinite(percent))) out.partial = true;
  out.windows.push({ kind, name, ...optional('used', used), ...optional('limit', limit),
    ...optional('percent', Number.isFinite(percent) ? percent : undefined), ...details });
}

// Both protocols can report total cycle consumption including overage. Subtract only an explicit
// count, never charges, a fee or max(0, total-limit). Round the difference only to the input scale.
function difference(total, over) {
  if (!over) return total;
  const places = n => { const [s, e = 0] = String(n).split('e'); return (s.split('.')[1]?.length ?? 0) - Number(e); };
  const scale = Math.max(0, places(total), places(over));
  return scale <= 100 ? Number((total - over).toFixed(scale)) : total - over;
}
function allocation(out, row, total, limit, over, cap, mixed, reset) {
  const enabled = out.overageStatus === 'enabled';
  const details = { ...dimension(row), ...optional('resetsAt', reset) };
  const name = label(row.displayNamePlural) ?? label(row.displayName) ?? details.resourceType ?? '额度';
  // Grants can span cycles. Without a reliable separation, keep totalUsed but don't divide it
  // by a plan-only denominator or subtract lifetime grant usage from this cycle.
  const missingSplit = over === undefined && (enabled || (!out.overageStatus && cap !== undefined)
    || row.currentOverages != null || row.currentOveragesWithPrecision != null);
  let used = total;
  if (mixed || missingSplit || (total !== undefined && over > total)) used = undefined;
  else if (total !== undefined && over !== undefined) used = difference(total, over);
  if (limit !== undefined && used > limit) used = undefined; // unseparated/contradictory, not proof of overage
  add(out, 'plan', name, used, limit, { ...details, ...optional('totalUsed', used === undefined ? total : undefined),
    ...(enabled && cap > 0 ? { aside: true } : {}) });
  if (enabled || over > 0) {
    // A configured cap on a disabled/unknown account is not spendable headroom. An explicit
    // nonzero amount may still be the spend incurred before the setting changed.
    add(out, 'overage', '超额用量', total !== undefined && over > total ? undefined : over,
      enabled ? cap : undefined, { ...details, ...(!enabled ? { aside: true } : {}) });
  } else if (cap !== undefined && !out.overageStatus) out.partial = true;
}

function grant(out, kind, row, dim, now) {
  if (!record(row)) { out.partial = true; return; }
  const trial = kind === 'trial', status = tag(trial ? row.freeTrialStatus : row.status);
  if (status === 'EXPIRED' || (!trial && status === 'EXHAUSTED')) return;
  if (status !== 'ACTIVE') { out.partial = true; return; }
  const deadline = trial ? row.freeTrialExpiry : row.expiresAt, expiresAt = iso(deadline);
  if (deadline != null && (!expiresAt || !Number.isFinite(now))) { out.partial = true; return; }
  if (expiresAt && Date.parse(expiresAt) <= now) return;
  add(out, kind, trial ? '免费试用' : label(row.displayName) ?? '赠送额度', metric(row, 'currentUsage', !trial),
    metric(row, 'usageLimit', !trial), { ...dim, ...optional('expiresAt', expiresAt) });
}
const nonempty = x => x != null && (!Array.isArray(x) || x.length > 0);

// GetUsageLimits / Get-Usage-Limits. partial means the projection omitted or could not split a
// reported balance, not that any particular counter is zero. No windows is NOT an exhausted account.
export function parseUsage(response, now = Date.now()) {
  if (!record(response)) throw invalid();
  const config = response.overageConfiguration, status = tag(config?.overageStatus), explicit = flag(config?.overageEnabled);
  const reported = status === 'ENABLED' ? 'enabled' : status === 'DISABLED' ? 'disabled' : undefined;
  const out = snapshot(response.subscriptionInfo?.subscriptionTitle, config?.overageStatus == null ? explicit : reported);
  const user = email(response.userInfo?.email);
  if (user) out.user = user;
  if (config != null && (!out.overageStatus || (reported && explicit && reported !== explicit))) out.partial = true;
  // Older Smithy also defines a singular usageBreakdown; don't add both projections together.
  if (response.usageBreakdownList != null && !Array.isArray(response.usageBreakdownList)) throw invalid();
  if (!Array.isArray(response.usageBreakdownList) && !record(response.usageBreakdown) && !Array.isArray(response.limits) && !out.plan) throw invalid();
  const list = response.usageBreakdownList ?? (record(response.usageBreakdown) ? [response.usageBreakdown] : []);
  if (!list.length && nonempty(response.limits)) out.partial = true; // legacy percentage limits are not credits
  for (const row of bounded(out, list)) {
    if (!record(row)) { out.partial = true; continue; }
    const bonuses = Array.isArray(row.bonuses) ? bounded(out, row.bonuses) : [];
    const meta = row.addOnMetadata;
    // Purchases can be duplicated in addOnMetadata and overageCredits. Don't count them as
    // bonuses, paid overage, or pretend an inclusive allowance can be split here.
    const purchases = nonempty(row.overageCredits) || (meta != null && (!record(meta) || nonempty(meta.addOns)
      || [meta.addOnTotalLimit, meta.addOnTotalUsage].some(n => n != null && n !== 0)));
    const dim = dimension(row), over = metric(row, 'currentOverages');
    // Kiro displays the CREDIT row as monthly usage alongside independent trial/bonus
    // counters. A grant can outlive the month: its spend is neither added nor subtracted.
    // Do not generalize this to other resources or a row also carrying paid overage.
    const separateGrants = dim.unit === 'credits' && (dim.resourceType === 'CREDIT' || row.resourceType == null) && !(over > 0);
    const mixed = purchases || (row.bonuses != null && (!Array.isArray(row.bonuses) || row.bonuses.length > MAX_ROWS))
      || (!separateGrants && ((row.freeTrialInfo != null && metric(row.freeTrialInfo, 'currentUsage') !== 0)
        || bonuses.some(b => metric(b, 'currentUsage', true) !== 0)));
    const reset = iso(row.nextDateReset) ?? iso(response.nextDateReset);
    allocation(out, row, metric(row, 'currentUsage'), metric(row, 'usageLimit'), over, metric(row, 'overageCap'), mixed, reset);
    if (row.freeTrialInfo != null) grant(out, 'trial', row.freeTrialInfo, dim, now);
    for (const b of bonuses) grant(out, 'bonus', b, dim, now);
  }
  return out;
}

// KAS _kiro/account/getUsage's successful `data` (not its RPC envelope or free-form message).
// A date-only reset is for display, never a timezone-qualified countdown. CLI percentages can
// include overage and are rounded; `hasLimit:false` makes even a numeric `limit` a placeholder.
export function parseAcpUsage(data) {
  if (data === null) return { windows: [] }; // admin-managed success without counters
  if (!record(data) || (!Array.isArray(data.usageBreakdowns) && !label(data.planName))) throw invalid();
  const out = snapshot(data.planName, flag(data.overagesEnabled));
  if (data.overagesEnabled != null && !out.overageStatus) out.partial = true;
  const resetDate = dateOnly(data.billingCycleReset);
  if (resetDate) out.resetDate = resetDate;
  const extras = nonempty(data.bonusCredits) || nonempty(data.addOnCredits);
  if (extras) out.partial = true;
  for (const row of bounded(out, data.usageBreakdowns)) {
    if (!record(row)) { out.partial = true; continue; }
    allocation(out, row, count(row.used), row.hasLimit === true ? count(row.limit) : undefined,
      count(row.currentOverages), undefined, extras, undefined);
  }
  return out;
}

// Filtering at fetch time alone revives expired grants from the in-memory or persisted snapshot.
// Old trial windows stored their one-off expiration in resetsAt. Never synthesize the next cycle.
export function currentUsage(value, now = Date.now()) {
  if (!value?.windows) return value;
  const windows = value.windows.filter(w => {
    if (!grants(w.kind)) return true;
    const deadline = w.expiresAt ?? (w.kind === 'trial' ? w.resetsAt : undefined);
    return deadline === undefined || (Number.isFinite(now) && Date.parse(deadline) > now);
  });
  return windows.length === value.windows.length ? value : { ...value, windows };
}

export function validateUsage(value) {
  if (!record(value) || !Array.isArray(value.windows) || value.windows.length > MAX_WINDOWS) return undefined;
  const old = value.projectionVersion === undefined;
  if (!old && value.projectionVersion !== VERSION) return undefined;
  if ((value.plan !== undefined && !label(value.plan)) || (value.user !== undefined && !email(value.user))) return undefined;
  if ((!old && value.partial !== undefined && value.partial !== true)
    || (value.overageStatus !== undefined && !['enabled', 'disabled'].includes(value.overageStatus))
    || (value.resetDate !== undefined && !dateOnly(value.resetDate))) return undefined;
  const out = { ...(!old || value.windows.length ? { projectionVersion: VERSION } : {}), ...optional('plan', value.plan),
    ...optional('user', value.user), ...optional('resetDate', value.resetDate), ...optional('overageStatus', value.overageStatus), windows: [] };
  if (value.partial || (old && value.windows.length)) out.partial = true;
  for (const w of value.windows) {
    if (!record(w) || !['plan', 'overage', 'bonus', 'trial'].includes(w.kind) || !label(w.name)
      || ['used', 'limit', 'totalUsed'].some(k => w[k] !== undefined && count(w[k]) === undefined)
      || (w.percent !== undefined && !(Number.isFinite(w.percent) && w.percent >= 0))
      || (w.totalUsed !== undefined && (w.kind !== 'plan' || w.used !== undefined))) { out.partial = true; continue; }
    // v1 defaulted absent usage to zero and estimated/clamped the split. Keep real allowances,
    // not those untraceable numerators or an overage cap selected via `precise || integer`.
    if (old && w.kind === 'overage') continue;
    const isGrant = grants(w.kind), expiry = w.expiresAt ?? (old && w.kind === 'trial' ? w.resetsAt : undefined);
    if (isGrant && expiry !== undefined && !instant(expiry)) { out.partial = true; continue; }
    add(out, w.kind, w.name, old ? undefined : w.used, w.limit, {
      ...optional('totalUsed', old ? undefined : w.totalUsed),
      ...(!old && tag(w.resourceType) ? { resourceType: tag(w.resourceType) } : {}),
      ...(!old && tag(w.unit) ? { unit: w.unit === 'credits' ? 'credits' : tag(w.unit) } : {}),
      ...optional(isGrant ? 'expiresAt' : 'resetsAt', instant(isGrant ? expiry : w.resetsAt)),
      ...(!old && w.aside === true ? { aside: true } : {}),
    });
  }
  return out;
}

export function createUsage({ ttl = 60_000, ...options }) {
  return createResource({ ...options, kind: 'usage', ttl, maxBackoff: 8 });
}
