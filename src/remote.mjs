export const pluginId = 'dsh-kiro-provider';
export const CLI_USAGE_TTL_MS = 60_000;
const remoteService = 'kiroProvider';
const modes = ['oauth', 'direct', 'session', 'local', 'managed', 'key'];
const phases = ['idle', 'starting', 'waiting', 'authorizing', 'succeeded', 'cancelled', 'failed'];
const idPattern = /^[a-z0-9][a-z0-9._:/-]{0,159}$/i;
const refPattern = /^[A-Za-z_][A-Za-z0-9_]{0,95}$/;
export const REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const effortSet = new Set(REASONING_EFFORTS);
export const REASONING_SUMMARIES = Object.freeze(['auto', 'concise', 'detailed']);
const regions = ['us-east-1', 'eu-central-1'];
const positive = n => Number.isSafeInteger(n) && n > 0;
const finite = x => typeof x === 'number' && Number.isFinite(x);
function record(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

// 高级设置边界：host 归一化与 client 校验共用同一真源。
export const ADVANCED_BOUNDS = {
  quotaRefreshSeconds: { min: 5, max: 3600, fallback: 60 },
  streamIdleTimeoutMs: { min: 1000, max: 1_800_000, fallback: 180_000 },
  maxRequestImageBytes: { min: 1_000_000, max: 50_000_000, fallback: 10_000_000 },
  maxRetries: { min: 0, max: 5, fallback: 3 },
};

export function normalizeAdvanced(value) {
  const out = {};
  for (const [key, bounds] of Object.entries(ADVANCED_BOUNDS)) {
    const raw = record(value) ? value[key] : undefined;
    out[key] = Number.isSafeInteger(raw) && raw >= bounds.min && raw <= bounds.max ? raw : bounds.fallback;
  }
  out.autoOpenBrowser = !(record(value) && value.autoOpenBrowser === false);
  return out;
}

// 上下文容量档位（参考 kxyai modelContextTiers 语义）：固定快捷档，按模型原生窗口封顶。
// 只影响广告给 DSH 的上下文预算（压缩/计量），不改变上游请求参数。双端共用单一真源。
export const CONTEXT_TIERS = { standard: 256_000, extended: 500_000, maximum: 1_000_000 };
export const contextTierIds = Object.keys(CONTEXT_TIERS);

export function effectiveContextWindow(native, tier) {
  if (!Number.isSafeInteger(native) || native <= 0) return undefined;
  const size = CONTEXT_TIERS[tier];
  return size ? Math.min(native, size) : native;
}

// 低于原生窗口的快捷档才可选；等于/超过原生的档位与「默认」同值，不重复展示。
export const contextTierOptions = native => contextTierIds.filter(id => CONTEXT_TIERS[id] < native);

export const directMode = mode => mode === 'direct' || mode === 'session' || mode === 'oauth';
export function reasoningSummaryOptions(mode, model) {
  return directMode(mode) && Array.isArray(model?.reasoningSummaries)
    ? REASONING_SUMMARIES.filter(id => model.reasoningSummaries.includes(id)) : [];
}

// 配置快照先按类型归一化；有目录时再收窄摘要。冷启动拿到目录前不能丢掉用户的合法偏好。
export function normalizeModelDefault(row, summaries = REASONING_SUMMARIES) {
  if (!record(row) || typeof row.id !== 'string' || !idPattern.test(row.id)) return undefined;
  const next = { id: row.id };
  if (effortSet.has(row.effort)) next.effort = row.effort;
  if (positive(row.maxTokens)) next.maxTokens = row.maxTokens;
  if (contextTierIds.includes(row.contextTier)) next.contextTier = row.contextTier;
  if (summaries.includes(row.summary)) next.summary = row.summary;
  return Object.keys(next).length > 1 ? next : undefined;
}

export function catalogModelDefaults(defaults, mode, models) {
  const byId = new Map(models.map(row => [row.id, row]));
  return defaults.map(d => normalizeModelDefault(d, reasoningSummaryOptions(mode, byId.get(d.id)))).filter(Boolean);
}

// Host 在 Config Editor 回调中用最新配置合并；Client 乐观投影使用相同的字段/清空规则。
export function patchModelDefaults(defaults, request, mode, model) {
  const rows = Array.isArray(defaults) ? defaults : [];
  const previous = rows.find(d => d?.id === request.id);
  const next = normalizeModelDefault({ ...previous, ...request }, reasoningSummaryOptions(mode, model));
  const rest = rows.filter(d => d?.id !== request.id);
  return next ? [...rest, next] : rest;
}

export function organizationInput(startUrl, awsRegion) {
  const region = typeof awsRegion === 'string' ? awsRegion.trim() : '';
  const invalid = '请输入组织提供的 AWS HTTPS Start URL 和商业区 Region，例如 us-east-1。';
  const candidate = typeof startUrl === 'string' && startUrl.length <= 700 ? startUrl.trim() : '';
  let url;
  try { url = new URL(candidate); } catch { return { error: invalid }; }
  const awsApps = /^[a-z0-9-]+\.awsapps\.com$/.test(url.hostname) && /^\/start\/?$/.test(url.pathname);
  const awsIssuer = url.hostname === 'identitycenter.amazonaws.com' && /^\/ssoins-[a-z0-9]+\/?$/i.test(url.pathname);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || !(awsApps || awsIssuer)
    || !/^(?!cn-|us-gov-|us-iso|eusc-)[a-z]{2}-[a-z]+(?:-[a-z]+)*-[1-9]\d?$/.test(region)) return { error: invalid };
  return { startUrl: url.href, awsRegion: region };
}

export function parseRequest(value) {
  if (!record(value) || typeof value.op !== 'string') throw new Error('Kiro 设置请求无效。');
  if (['status', 'detect', 'refresh', 'usage', 'recommend', 'loginStatus', 'loginCancel', 'logout'].includes(value.op)) return { op: value.op };
  if (value.op === 'loginStart') {
    const { method, startUrl, awsRegion } = value;
    if (method === 'builder' || method === 'portal') return { op: value.op, method };
    if (method === 'organization' && typeof startUrl === 'string' && startUrl.length <= 700 && typeof awsRegion === 'string' && awsRegion.length <= 40) {
      return { op: value.op, method, startUrl: startUrl.trim(), awsRegion: awsRegion.trim() };
    }
  }
  if (value.op === 'connection' && modes.includes(value.mode)) {
    const valid = typeof value.keyRef === 'string' && refPattern.test(value.keyRef);
    const direct = value.mode === 'direct';
    const region = value.region;
    if (direct && !regions.includes(region)) throw new Error('Kiro 区域无效。');
    if (valid || (!direct && !['session', 'key'].includes(value.mode))) return { op: value.op, mode: value.mode, keyRef: valid ? value.keyRef : 'KIRO_API_KEY', ...(direct ? { region } : {}) };
  }
  if (value.op === 'model' && typeof value.id === 'string' && idPattern.test(value.id) && typeof value.enabled === 'boolean') {
    return { op: value.op, id: value.id, enabled: value.enabled };
  }
  if (value.op === 'modelSettings' && typeof value.id === 'string' && idPattern.test(value.id)) {
    const { effort, maxTokens, contextTier, summary } = value;
    if ((effort == null || effort === '' || effortSet.has(effort)) && (maxTokens == null || maxTokens === 0 || (positive(maxTokens) && maxTokens <= 1_000_000))
      && (contextTier == null || contextTier === '' || contextTierIds.includes(contextTier))
      && (summary === undefined || summary === '' || REASONING_SUMMARIES.includes(summary))) {
      // 未传字段留给 Config Editor 合并；旧客户端不认识 summary，不能因此删除新偏好。
      return { op: value.op, id: value.id, ...(effort !== undefined ? { effort: effort ?? '' } : {}),
        ...(maxTokens !== undefined ? { maxTokens: maxTokens ?? 0 } : {}), ...(contextTier !== undefined ? { contextTier: contextTier ?? '' } : {}),
        ...(summary !== undefined ? { summary } : {}) };
    }
  }
  // 药丸专用：只写上下文档位，不从旧快照回填其他默认。
  if (value.op === 'modelContext' && typeof value.id === 'string' && idPattern.test(value.id)
    && (value.contextTier === '' || contextTierIds.includes(value.contextTier))) {
    return { op: value.op, id: value.id, contextTier: value.contextTier };
  }
  if (value.op === 'advanced') {
    const entries = Object.entries(ADVANCED_BOUNDS);
    if (typeof value.autoOpenBrowser === 'boolean' && entries.every(([key, bounds]) => Number.isSafeInteger(value[key]) && value[key] >= bounds.min && value[key] <= bounds.max)) {
      return { op: value.op, autoOpenBrowser: value.autoOpenBrowser, ...Object.fromEntries(entries.map(([key]) => [key, value[key]])) };
    }
  }
  throw new Error('Kiro 设置请求无效。');
}

function codec(type, parse) {
  return { mode: 'strict', typeSymbol: `${pluginId}#${type}`, schema: { parse }, create: () => ({ parse }) };
}

function modelRow(value, mode) {
  if (!record(value) || typeof value.id !== 'string' || !idPattern.test(value.id) || typeof value.name !== 'string' || typeof value.enabled !== 'boolean') return false;
  if (value.contextWindow !== undefined && !positive(value.contextWindow)) return false;
  if (value.maxTokens !== undefined && !positive(value.maxTokens)) return false;
  if (value.efforts !== undefined && (!Array.isArray(value.efforts) || value.efforts.some(e => !effortSet.has(e)))) return false;
  if (value.reasoningSummaries !== undefined && (!directMode(mode) || !Array.isArray(value.reasoningSummaries)
    || value.reasoningSummaries.some(s => !REASONING_SUMMARIES.includes(s)))) return false;
  if (value.inputModalities !== undefined && (!Array.isArray(value.inputModalities) || value.inputModalities.some(m => m !== 'text' && m !== 'image'))) return false;
  if (value.creditRate !== undefined && (!finite(value.creditRate) || value.creditRate <= 0)) return false;
  if (value.legacy !== undefined && typeof value.legacy !== 'boolean') return false;
  if (value.maxTokenRange !== undefined && (!record(value.maxTokenRange) || !positive(value.maxTokenRange.min) || !positive(value.maxTokenRange.max) || value.maxTokenRange.min > value.maxTokenRange.max)) return false;
  return true;
}

function usageView(value) {
  if (!record(value) || typeof value.supported !== 'boolean') return false;
  if (!value.supported) return true;
  if (value.plan !== undefined && typeof value.plan !== 'string') return false;
  if (value.user !== undefined && typeof value.user !== 'string') return false;
  if (value.at !== undefined && value.at !== null && !Number.isSafeInteger(value.at)) return false;
  if (value.error !== undefined && typeof value.error !== 'string') return false;
  for (const key of ['stale', 'manualOnly', 'partial', 'autoRefreshPaused']) if (value[key] !== undefined && typeof value[key] !== 'boolean') return false;
  if (value.overageStatus !== undefined && !['enabled', 'disabled'].includes(value.overageStatus)) return false;
  if (value.resetDate !== undefined && !(typeof value.resetDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.resetDate))) return false;
  if (value.nextRefreshAt !== undefined && value.nextRefreshAt !== null && !Number.isSafeInteger(value.nextRefreshAt)) return false;
  if (value.refreshFailures !== undefined && (!Number.isSafeInteger(value.refreshFailures) || value.refreshFailures < 0)) return false;
  if (value.windows === undefined) return true;
  if (!Array.isArray(value.windows) || value.windows.length > 48) return false;
  return value.windows.every(w => record(w) && ['plan', 'overage', 'bonus', 'trial'].includes(w.kind)
    && typeof w.name === 'string' && w.name.length > 0 && w.name.length <= 80
    && ['used', 'totalUsed', 'limit', 'percent'].every(k => w[k] === undefined || (finite(w[k]) && w[k] >= 0))
    && (w.totalUsed === undefined || (w.kind === 'plan' && w.used === undefined))
    && (w.percent === undefined || (w.used !== undefined && w.limit > 0))
    && ['unit', 'resourceType'].every(k => w[k] === undefined || (typeof w[k] === 'string' && w[k].length <= 80))
    && (w.aside === undefined || typeof w.aside === 'boolean')
    && ['resetsAt', 'expiresAt'].every(k => w[k] === undefined || (typeof w[k] === 'string' && w[k].length <= 40 && Number.isFinite(Date.parse(w[k])))));
}

function advancedView(value) {
  return record(value) && typeof value.autoOpenBrowser === 'boolean' && Object.entries(ADVANCED_BOUNDS).every(([key, bounds]) =>
    Number.isSafeInteger(value[key]) && value[key] >= bounds.min && value[key] <= bounds.max);
}

function defaultsView(value, mode, models) {
  const byId = new Map(models.map(row => [row.id, row]));
  return Array.isArray(value) && value.length <= 500 && value.every(d => record(d) && typeof d.id === 'string' && idPattern.test(d.id)
    && (d.effort === undefined || effortSet.has(d.effort)) && (d.maxTokens === undefined || positive(d.maxTokens))
    && (d.contextTier === undefined || contextTierIds.includes(d.contextTier))
    && (d.summary === undefined || reasoningSummaryOptions(mode, byId.get(d.id)).includes(d.summary)));
}

export function readSettingsReply(reply, op) {
  const malformed = () => new Error('收到的 Kiro 设置数据不完整，请重试。');
  if (!record(reply) || typeof reply.ok !== 'boolean') throw malformed();
  if (!reply.ok) throw new Error('无法连接 Kiro 设置服务，请重试。');

  // Typert wraps the Host method's own outcome in a transport RemoteResult.
  const outcome = reply.value;
  if (!record(outcome) || typeof outcome.ok !== 'boolean') throw malformed();
  if (!outcome.ok) {
    const message = outcome.error?.message;
    throw new Error(typeof message === 'string' && message.length > 0 && message.length <= 300 && !/[\x00-\x1f\x7f]/.test(message) ? message : 'Kiro 设置请求失败。');
  }
  const data = outcome.value;
  if (['loginStart', 'loginStatus', 'loginCancel', 'logout'].includes(op)) {
    if (!record(data) || !phases.includes(data.phase) || (data.message !== undefined && typeof data.message !== 'string')) throw malformed();
    if (op === 'loginStart') {
      if (data.phase !== 'waiting' || typeof data.url !== 'string' || data.url.length > 4096) throw malformed();
      let url;
      try { url = new URL(data.url); } catch { throw malformed(); }
      const fromPortal = url.hostname === 'app.kiro.dev' && url.pathname === '/signin';
      const fromAws = /^oidc\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname) && url.pathname === '/authorize';
      if (url.protocol !== 'https:' || url.username || url.password || url.port || !(fromPortal || fromAws)) throw malformed();
      return { phase: data.phase, url: url.href };
    }
    return { phase: data.phase, ...(data.message ? { message: data.message } : {}) };
  }
  if (!record(data) || !modes.includes(data.mode)) throw malformed();
  if (op === 'detect') {
    if (!Number.isSafeInteger(data.modelCount) || data.modelCount < 0 || !(data.cliVersion === null || typeof data.cliVersion === 'string')) throw malformed();
    return data;
  }
  if (typeof data.oauthConnected !== 'boolean' || typeof data.keyRef !== 'string' || !regions.includes(data.region) || !Array.isArray(data.models) || !data.models.every(row => modelRow(row, data.mode))) throw malformed();
  if (!(data.catalogAt === null || Number.isSafeInteger(data.catalogAt)) || !['memory', 'disk', 'none'].includes(data.catalogSource)) throw malformed();
  if (data.modelError !== undefined && typeof data.modelError !== 'string') throw malformed();
  if (!usageView(data.usage) || !defaultsView(data.modelDefaults, data.mode, data.models) || !advancedView(data.advanced)) throw malformed();
  return data;
}

export const kiroRemote = {
  package: pluginId,
  descriptors: [{
    id: `${pluginId}#${remoteService}/invoke`, service: remoteService, namespace: remoteService,
    method: 'invoke', invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('Request', parseRequest) }],
    result: codec('Response', value => {
      if (!record(value) || typeof value.ok !== 'boolean') throw new Error('Kiro 设置响应无效。');
      return value;
    }),
  }],
};
