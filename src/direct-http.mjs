import { KiroProblem } from './cli.mjs';
import { REASONING_EFFORTS, REASONING_SUMMARIES } from './remote.mjs';
import metadata from '../package.json' with { type: 'json' };

export const regions = ['us-east-1', 'eu-central-1'];
export const CLIENT = `${metadata.name}/${metadata.version}`;
// CLI 3.14 defaults KIRO_CONVERSE_REQUEST_TIMEOUT_MS to 300s (it covers waiting for
// response headers only). Model calls may legitimately wait longer than 35s under load.
export const MODEL_REQUEST_TIMEOUT_MS = 300_000;
export const RETRY_AFTER_CAP_MS = 300_000;
export const DIRECT_ORIGIN = 'AI_EDITOR';
const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,150}$/;
const profilePattern = /^arn:aws:codewhisperer:(us-east-1|eu-central-1):\d{12}:profile\/[A-Za-z0-9_-]{1,160}$/;
const positive = n => Number.isSafeInteger(n) && n > 0;
const entries = x => Array.isArray(x) ? x : [];

// Match CLI 3.14: x-amzn-kiro-ratelimit-retry-after and retryAfterMilliseconds are
// milliseconds; retry-after is seconds or an HTTP date. Longer waits are capped at 5min.
export function retryAfterMsOf(headers, detail = '') {
  const read = name => {
    if (!headers || typeof headers.get !== 'function') return undefined;
    const value = headers.get(name);
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };
  let ms;
  const kiro = read('x-amzn-kiro-ratelimit-retry-after');
  if (kiro !== undefined) {
    const n = Number(kiro);
    if (Number.isFinite(n) && n >= 0) ms = n;
  }
  if (ms === undefined && detail) {
    try {
      const body = JSON.parse(detail);
      const raw = body && typeof body === 'object' ? body.retryAfterMilliseconds : undefined;
      if (raw !== undefined && raw !== null && raw !== '') {
        const n = Number(raw);
        if (Number.isFinite(n) && n >= 0) ms = n;
      }
    } catch { /* detail is not JSON; fall through to retry-after */ }
  }
  if (ms === undefined) {
    const raw = read('retry-after') ?? read('x-amz-retry-after');
    if (raw !== undefined) {
      if (/^\d+$/.test(raw)) ms = Number(raw) * 1000;
      else {
        const at = Date.parse(raw);
        if (Number.isFinite(at)) ms = Math.max(0, at - Date.now());
      }
    }
  }
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, RETRY_AFTER_CAP_MS) : undefined;
}

export function kiroFailure(status, detail = '', retryAfterMs) {
  const facts = {
    ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
    ...(Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? { retryAfterMs: Math.min(retryAfterMs, RETRY_AFTER_CAP_MS) } : {}),
  };
  const problem = (message, code) => new KiroProblem(message, code, facts);
  if (/no longer supported|client.upgrade|required.client.version|update to the latest version/i.test(detail)) return problem('Kiro 拒绝了当前直连客户端版本。', 'CLIENT_UPGRADE_REQUIRED');
  // Observed on generateAssistantResponse (HTTP 400): {"reason":"CONTENT_LENGTH_EXCEEDS_THRESHOLD",
  // "message":"Input content length exceeds threshold."}. The bracket class also matches the
  // underscored reason code; PromptTooLong is the Smithy error name for the same condition.
  if (/context[ _.-]?window[ _.-]?exceeded|context[ _.-]?length[ _.-]?exceeded|input[ _.-]?is[ _.-]?too[ _.-]?long|content[ _.-]?length[ _.-]?exceeds[ _.-]?threshold|prompt[ _.-]?too[ _.-]?long/i.test(detail))
    return problem('请求超过 Kiro 模型的上下文窗口。', 'CONTEXT_WINDOW_EXCEEDED');
  if (status === 402 || /usage.limit|monthly.limit|quota.exceeded|credit.*exhausted|credit[ _.-]?balance[ _.-]?exhausted|insufficient[ _.-]?quota/i.test(detail)) return problem('Kiro 账号额度已耗尽。', 'QUOTA');
  if (status === 401 || status === 403) return problem('Kiro 拒绝了凭据或账号权限。', 'AUTH');
  if (status === 429 || /throttl|rate.exceeded|rate[ _.-]?limit[ _.-]?exceeded|too[ _.-]?many[ _.-]?requests/i.test(detail)) return problem('Kiro 正在限流。', 'RATE_LIMIT');
  // Smithy 事件流内的服务端故障以错误帧到达（status=0），与 HTTP 5xx 同属瞬时失败。
  if (status >= 500 || /internalserver|serviceunavailable|server[ _.-]?is[ _.-]?overloaded|model[ _.-]?temporarily[ _.-]?unavailable/i.test(detail)) return problem('Kiro 服务暂时不可用。', 'SERVER');
  return problem(status ? `Kiro 拒绝了直连请求（HTTP ${status}）。` : 'Kiro 返回了流式错误事件。', 'INVALID_RESPONSE');
}

// Kiro publishes finite string choices as an enum, or (e.g. Ergo) an anchored
// alternation of literal identifiers. Never compile a remote regexp or infer
// choices from a model name/default. When both constraints exist, intersect them.
const choiceKeys = new Set(['type', 'enum', 'pattern', 'default', 'title', 'description', 'examples', '$comment']);
function stringChoices(schema, allowed) {
  if (!schema || typeof schema !== 'object' || (schema.type !== undefined && schema.type !== 'string')) return [];
  if (Object.keys(schema).some(key => !choiceKeys.has(key))) return []; // unknown constraints (e.g. allOf) could narrow the list
  const { enum: listed, pattern } = schema;
  if (listed === undefined && pattern === undefined) return [];
  if (listed !== undefined && !Array.isArray(listed)) return [];
  let literals;
  if (pattern !== undefined) {
    if (typeof pattern !== 'string' || pattern.length > 256 || !pattern.endsWith(')$')) return [];
    const match = /^\^\((?:\?:)?([a-z][a-z0-9_-]*(?:\|[a-z][a-z0-9_-]*)*)\)\$$/.exec(pattern);
    if (!match) return [];
    literals = match[1].split('|');
  }
  return allowed.filter(value => (!listed || listed.includes(value)) && (!literals || literals.includes(value)));
}

export function directModelCatalog(pages) {
  const records = new Map();
  for (const page of pages) for (const row of entries(page?.models)) {
    const id = row?.modelId;
    if (typeof id !== 'string' || !modelIdPattern.test(id) || records.has(id)) continue;
    const { maxInputTokens, maxOutputTokens } = row.tokenLimits ?? {};
    if (!positive(maxInputTokens) || !positive(maxOutputTokens)) continue;
    const fields = row.additionalModelRequestFieldsSchema?.properties;
    const adaptive = entries(fields?.thinking?.properties?.type?.enum).includes('adaptive');
    const outputEfforts = adaptive ? stringChoices(fields?.output_config?.properties?.effort, REASONING_EFFORTS) : [];
    const reasoning = fields?.reasoning?.properties;
    const efforts = outputEfforts.length ? outputEfforts : stringChoices(reasoning?.effort, REASONING_EFFORTS);
    const routing = !efforts.length ? undefined : outputEfforts.length ? 'output_config' : 'reasoning';
    const summaries = stringChoices(reasoning?.summary, REASONING_SUMMARIES);
    const limit = fields?.max_tokens;
    const limitMin = limit?.minimum ?? 1;
    const limitMax = Math.min(limit?.maximum, maxOutputTokens);
    const maxTokenRange = limit?.type === 'integer' && positive(limit.maximum) && positive(limitMin) && limitMin <= limitMax ? Object.freeze({ min: limitMin, max: limitMax }) : undefined;
    const name = typeof row.modelName === 'string' && row.modelName.trim() && row.modelName.length <= 120 && !/[\x00-\x1f\x7f]/.test(row.modelName) ? row.modelName.trim() : id;
    // Display only: the credits a request costs as a multiple, when Kiro publishes it in credit units.
    const creditRate = typeof row.rateMultiplier === 'number' && Number.isFinite(row.rateMultiplier) && row.rateMultiplier > 0
      && String(row.rateUnit ?? '').toLowerCase() === 'credit' ? row.rateMultiplier : undefined;
    records.set(id, Object.freeze({ id, name, contextWindow: maxInputTokens, maxTokens: maxOutputTokens,
      inputModalities: Object.freeze(entries(row.supportedInputTypes).some(v => /^image$/i.test(v)) ? ['text', 'image'] : ['text']),
      efforts: Object.freeze(efforts), effortField: routing, adaptive, maxTokenRange,
      ...(summaries.length ? { reasoningSummaries: Object.freeze(summaries) } : {}), ...(creditRate ? { creditRate } : {}),
    }));
  }
  if (!records.size) throw new KiroProblem('Kiro 没有返回包含模型参数的目录。', 'INVALID_CATALOG');
  const preferred = pages.find(p => p?.defaultModel?.modelId)?.defaultModel?.modelId;
  return Object.freeze([...records.values()].sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred)));
}

async function readLimited(response, limit, signal) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > limit) throw new KiroProblem('Kiro 返回的数据超过大小限制。', 'INVALID_RESPONSE');
      chunks.push(chunk);
    }
  } catch (error) {
    if (signal?.aborted) {
      if (error instanceof KiroProblem) throw error;
      throw new KiroProblem('Kiro 请求已取消。', 'ABORTED');
    }
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw new KiroProblem('等待 Kiro 响应超时。', 'TIMEOUT');
    throw error;
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function apiKey(value) {
  if (typeof value !== 'string' || !/^ksk_[\x21-\x7e]{8,512}$/.test(value)) throw new KiroProblem('请在 DSH 凭据中配置 Kiro API Key，再刷新模型。', 'MISSING_CREDENTIAL');
  return value;
}

export function sessionCredential(value) {
  if (typeof value !== 'string' || value.length > 32_768) throw new KiroProblem('请在 DSH 凭据中配置 Kiro 会话凭据。', 'MISSING_CREDENTIAL');
  let session;
  try { session = JSON.parse(value); } catch { throw new KiroProblem('Kiro 会话凭据格式错误。', 'INVALID_CREDENTIAL'); }
  const region = typeof session?.profileArn === 'string' ? profilePattern.exec(session.profileArn)?.[1] : undefined;
  if (!region || typeof session.accessToken !== 'string' || !/^[\x21-\x7e]{12,24576}$/.test(session.accessToken)
    || !['social', 'sso'].includes(session.method) || !Number.isSafeInteger(session.expiresAt)) {
    throw new KiroProblem('Kiro 会话凭据缺少访问令牌、账号资料、登录类型或过期时间。', 'INVALID_CREDENTIAL');
  }
  if (session.expiresAt <= Date.now() + 15_000) throw new KiroProblem('Kiro 会话凭据已过期，请更新后重试。', 'AUTH');
  return { token: session.accessToken, region, profileArn: session.profileArn, ...(session.method === 'sso' ? { tokenType: 'SSO_OIDC' } : {}) };
}

const host = (kind, region) => {
  if (!regions.includes(region)) throw new KiroProblem('Kiro 区域配置无效。', 'INVALID_CONFIG');
  return `https://${kind}.${region}.kiro.dev`;
};
const headers = token => ({ authorization: `Bearer ${token}`, tokentype: 'API_KEY', 'user-agent': CLIENT });
const bearerHeaders = auth => ({ authorization: `Bearer ${auth.token}`, 'user-agent': CLIENT, ...(auth.tokenType ? { tokentype: auth.tokenType } : {}) });

async function request(fetcher, url, signal, init, timeoutMs, headersOnly = false) {
  const deadline = headersOnly ? new AbortController() : undefined;
  const timer = deadline ? setTimeout(() => deadline.abort(), timeoutMs) : undefined;
  timer?.unref();
  const timeout = deadline?.signal ?? AbortSignal.timeout(timeoutMs);
  try {
    return await fetcher(url, { method: 'POST', ...init, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    if (error instanceof KiroProblem) throw error;
    if (timeout.aborted) throw new KiroProblem('等待 Kiro 响应超时。', 'TIMEOUT');
    throw new KiroProblem('无法连接 Kiro 服务。', 'TRANSPORT');
  } finally { if (timer) clearTimeout(timer); }
}

async function control(fetcher, token, region, operation, body, signal, service = 'KiroControlPlaneBearerService') {
  const response = await request(fetcher, `${host('management', region)}/?origin=KIRO_CLI`, signal, {
    headers: { ...headers(token), 'content-type': 'application/x-amz-json-1.0', 'x-amz-target': `${service}.${operation}` },
    body: JSON.stringify(body),
  }, 12_000);
  if (!response.ok) {
    const detail = await readLimited(response, 16_384, signal);
    throw kiroFailure(response.status, detail, retryAfterMsOf(response.headers, detail));
  }
  try { return JSON.parse(await readLimited(response, 2_000_000, signal)); } catch (error) {
    if (error instanceof KiroProblem) throw error;
    throw new KiroProblem('Kiro 模型目录不是有效 JSON。', 'INVALID_CATALOG');
  }
}

async function listSession(fetcher, auth, nextToken, signal) {
  const query = new URLSearchParams({ origin: 'KIRO_CLI', profileArn: auth.profileArn, ...(nextToken ? { nextToken } : {}) });
  const response = await request(fetcher, `${host('management', auth.region)}/List-Available-Models?${query}`, signal, {
    method: 'GET', headers: { ...bearerHeaders(auth), accept: 'application/json' },
  }, 12_000);
  if (!response.ok) {
    const detail = await readLimited(response, 16_384, signal);
    throw kiroFailure(response.status, detail, retryAfterMsOf(response.headers, detail));
  }
  try { return JSON.parse(await readLimited(response, 2_000_000, signal)); } catch (error) {
    if (error instanceof KiroProblem) throw error;
    throw new KiroProblem('Kiro 模型目录不是有效 JSON。', 'INVALID_CATALOG');
  }
}

async function paginate(nextPage) {
  const pages = [];
  const seen = new Set();
  let nextToken;
  do {
    const page = await nextPage(nextToken);
    pages.push(page);
    nextToken = page?.nextToken;
    if (nextToken && (typeof nextToken !== 'string' || nextToken.length > 4096 || seen.has(nextToken) || pages.length >= 12)) throw new KiroProblem('Kiro 返回了无效的分页目录。', 'INVALID_CATALOG');
    seen.add(nextToken);
  } while (nextToken);
  return directModelCatalog(pages);
}

export const discoverDirect = (token, region, signal, fetcher = fetch) => paginate(nextToken => control(fetcher, apiKey(token), region, 'ListAvailableModels', { origin: 'KIRO_CLI', ...(nextToken ? { nextToken } : {}) }, signal));
export const discoverSession = (auth, signal, fetcher = fetch) => paginate(nextToken => listSession(fetcher, auth, nextToken, signal));

// Usage limits: the API-key control plane names the CodeWhisperer service; sessions use the REST-style GET.
export const usageDirect = (token, region, signal, fetcher = fetch) => control(fetcher, apiKey(token), region, 'GetUsageLimits', { origin: 'KIRO_CLI' }, signal, 'AmazonCodeWhispererService');

export async function usageSession(auth, signal, fetcher = fetch) {
  const query = new URLSearchParams({ origin: 'KIRO_CLI', profileArn: auth.profileArn, resourceType: 'CREDIT', isEmailRequired: 'true' });
  const response = await request(fetcher, `${host('management', auth.region)}/Get-Usage-Limits?${query}`, signal, {
    method: 'GET', headers: { ...bearerHeaders(auth), accept: 'application/json' },
  }, 12_000);
  if (!response.ok) {
    const detail = await readLimited(response, 16_384, signal);
    throw kiroFailure(response.status, detail, retryAfterMsOf(response.headers, detail));
  }
  try { return JSON.parse(await readLimited(response, 2_000_000, signal)); } catch (error) {
    if (error instanceof KiroProblem) throw error;
    throw new KiroProblem('Kiro 额度信息不是有效 JSON。', 'INVALID_RESPONSE');
  }
}

export async function openDirectStream({ token, region, wire, signal, fetcher = fetch, auth }) {
  const response = await request(fetcher, `${host('runtime', region)}/generateAssistantResponse`, signal, {
    headers: { ...(auth ? bearerHeaders(auth) : headers(apiKey(token))), 'content-type': 'application/json', accept: 'application/vnd.amazon.eventstream', 'x-amzn-codewhisperer-optout': 'true', 'x-amzn-kiro-agent-mode': 'vibe' },
    body: JSON.stringify(auth ? { ...wire, profileArn: auth.profileArn } : wire),
  }, MODEL_REQUEST_TIMEOUT_MS, true);
  if (!response.ok) {
    const detail = await readLimited(response, 16_384, signal);
    throw kiroFailure(response.status, detail, retryAfterMsOf(response.headers, detail));
  }
  if (!response.body || !response.headers.get('content-type')?.toLowerCase().startsWith('application/vnd.amazon.eventstream')) {
    await response.body?.cancel();
    // 200 却不是事件流通常是网关/代理瞬时异常；首个内容块前可重试。
    throw new KiroProblem('Kiro 没有返回 AWS 事件流。', 'INVALID_RESPONSE');
  }
  return response.body;
}

// CLI 3.14 main-path CreateResponse endpoint: POST /v1/responses with SSE.
export async function openResponsesStream({ token, region, body, signal, fetcher = fetch, auth }) {
  const base = auth ? bearerHeaders(auth) : headers(apiKey(token));
  const response = await request(fetcher, `${host('runtime', region)}/v1/responses`, signal, {
    headers: {
      ...base, 'content-type': 'application/json', 'x-amzn-kiro-origin': DIRECT_ORIGIN,
      'x-amzn-codewhisperer-optout': 'true',
      ...(auth?.profileArn ? { 'x-amzn-kiro-profile': auth.profileArn } : {}),
    },
    body: JSON.stringify(body),
  }, MODEL_REQUEST_TIMEOUT_MS, true);
  if (!response.ok) {
    const detail = await readLimited(response, 16_384, signal);
    throw kiroFailure(response.status, detail, retryAfterMsOf(response.headers, detail));
  }
  if (!response.body) {
    // 200 但没有响应体通常是网关/代理瞬时异常；首个内容块前可重试。
    throw new KiroProblem('Kiro 没有返回响应流。', 'INVALID_RESPONSE');
  }
  return response.body;
}
