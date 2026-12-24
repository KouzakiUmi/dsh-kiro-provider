import { LlmAdapter, LlmError, ReasoningEffortId, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm';
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { KiroProblem, safeProblem } from './cli.mjs';
import { generate } from './adapter.mjs';
import { directFetch, directProfile } from './direct.mjs';
import { canonicalToolIds } from './direct-wire.mjs';
import { ROUTE, directMode } from './controller.mjs';
import { readableModelName, selectorRateBadge } from './model-name.mjs';
import { effectiveContextWindow } from './remote.mjs';
import { retryPolicyFor } from './retry.mjs';

function modelInfo(row, contextTier) {
  const contextWindow = effectiveContextWindow(row.contextWindow, contextTier);
  return { provider: ROUTE, id: row.id, name: readableModelName(row.id, row.name), inputModalities: row.inputModalities ?? ['text'],
    ...(contextWindow ? { context: { contextWindow } } : {}),
    ...(row.efforts.length ? { reasoning: { efforts: row.efforts.map(id => ({ id: ReasoningEffortId(id), name: id })) } } : {}) };
}

export function adapterFor(controller, ctx, { generate: streamGenerate = generate } = {}) {
  // 重试交给宿主 dsh-llm-retry 在 agent/request-error 扩展点整步执行：每次重试都是
  // 全新尝试（新累加器），客户端收到 llm/retry 事件即清空已显示内容，因此思考/正文
  // 已流出后失败也能安全重试，不会吞掉 CoT 或重复块索引。插件内不再自行重试。
  const sdk = anthropicMessagesApi();
  const credentials = new InMemoryCredentialStore();
  // Scope optional ACP observations to the actual catalog row (and hence its login and
  // refresh generation). A later connection with the same model ID must not inherit them.
  const observed = new WeakMap();
  const withObserved = row => ({ ...row, ...observed.get(row) });
  function observe(row, field, value) {
    const previous = observed.get(row) ?? {};
    if (previous[field] === value || (Array.isArray(value) && JSON.stringify(previous[field]) === JSON.stringify(value))) return;
    observed.set(row, { ...previous, [field]: value });
    ctx.emit?.('llm/models-updated', ROUTE);
  }
  function nativeAdapter(s, row, tuning, onFailure) {
    const contextTier = s.modelDefaults.find(d => d.id === row.id)?.contextTier;
    // The user's tier is a planning budget, not the serving model's overflow threshold.
    const contextWindow = tuning ? row.contextWindow : effectiveContextWindow(row.contextWindow, contextTier);
    const profile = directProfile(row, ROUTE, retryPolicyFor(s.advanced?.maxRetries, ROUTE), { ...s.advanced, contextWindow });
      const fetch = directFetch({ row, tuning, onFailure, credential: async signal => {
        if (s.mode === 'direct') return { region: s.region, token: await controller.keyFor(s) };
        const auth = await controller.sessionFor(s, signal);
        return { region: auth.region, auth };
      }, refreshCredential: s.mode === 'oauth' && typeof controller.refreshSession === 'function'
        ? async signal => { const auth = await controller.refreshSession(s, signal); return { region: auth.region, auth }; }
        : undefined });
    // The Messages SDK only talks to the in-memory transport; the real key never enters its model or headers.
    const sdkKey = 'dsh-kiro-internal';
    profile.piProvider = {
      id: ROUTE, name: profile.displayName, baseUrl: profile.baseURL,
      auth: { apiKey: { name: 'KIRO_DIRECT_TRANSPORT', resolve: async () => ({ auth: { apiKey: sdkKey }, source: 'kiro-direct' }) } },
      getModels: () => profile.models,
      stream: (model, context, options) => sdk.stream(model, context, { ...options, maxRetries: 0, fetch }),
      streamSimple: (model, context, options) => sdk.streamSimple(model, context, { ...options, maxRetries: 0, fetch }),
    };
    const profiles = new Map([[ROUTE, profile]]);
    return new PiAiAdapter({ profiles: () => profiles,
      auth: { credentials, authContext: { env: async () => undefined, fileExists: async () => false } },
      resolveApiKey: async () => sdkKey,
      resolveAttachments: () => ctx.get('attachments', false),
      resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(attachments, path => ctx.get('fs', false)?.processPathFromHostPath(path), ref),
    });
  }
  async function* dispatchDirect(s, row, options, tuning) {
    const signal = controller.signalFor(options.signal);
    if (options.temperature !== undefined) throw new LlmError('Kiro 直连不支持 temperature 参数。', 'UNSUPPORTED_OPTION');
    let failure;
    const adapter = nativeAdapter(s, row, { ...tuning, sessionId: options.sessionId }, error => { failure = error; });
    for await (const chunk of adapter.stream({
      ...options,
      // Pair tool calls/results by their original IDs before the SDK sanitizes them.
      messages: canonicalToolIds(options.messages),
      reasoningEffort: tuning.effort,
      maxTokens: tuning.maxTokens,
      signal,
    })) {
      if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
        if (failure && !signal.aborted) yield { ...chunk, reason: { kind: 'error', failure: {
          code: failure.code, message: failure.message,
          ...(failure.status !== undefined ? { status: failure.status } : {}),
          ...(failure.retryAfterMs !== undefined ? { providerRetryAfterMs: failure.retryAfterMs } : {}),
        } } };
        // 传输层没有捕获到失败时保留 SDK 自身的分类（如 pi-ai 空闲超时已是 TIMEOUT），
        // 否则重试层看不到可重试码，瞬时失败会被当成永久错误直接终止本轮。
        else yield chunk;
      } else yield chunk;
    }
  }
  async function exact(s, id, signal) {
    if (s.disabledModels.includes(id)) throw new LlmError('该 Kiro 模型已关闭。', 'MODEL_UNSUPPORTED');
    const row = (await controller.ensure(s, signal)).find(row => row.id === id);
    if (!row) throw new LlmError('该 Kiro 账号未发布所选模型。', 'UNKNOWN_MODEL');
    if (!controller.modelEnabled(s, id)) throw new LlmError('该 Kiro 模型已关闭。', 'MODEL_UNSUPPORTED');
    return row;
  }
  // Per-model defaults fill only unset options; explicit request options always win.
  function withDefaults(s, row, options) {
    const defaults = s.modelDefaults.find(d => d.id === row.id);
    const effort = options.reasoningEffort ?? (defaults?.effort && row.efforts.includes(defaults.effort) ? defaults.effort : undefined);
    const range = row.maxTokenRange;
    const maxTokens = options.maxTokens ?? (directMode(s.mode) && defaults?.maxTokens && range
      && defaults.maxTokens >= range.min && defaults.maxTokens <= range.max ? defaults.maxTokens : undefined);
    const summary = defaults?.summary;
    return { effort, maxTokens, summary: directMode(s.mode) && row.reasoningSummaries?.includes(summary) ? summary : undefined };
  }
  async function* dispatch(s, row, opts) {
    const signal = controller.signalFor(opts.signal);
    // Some CLI catalogs omit effort choices. ACP can negotiate an explicit choice
    // before sending a prompt; headless has no equivalent acknowledgement.
    if (opts.reasoningEffort != null && (row.reasoning || s.mode === 'key') && !row.reasoning?.efforts.some(e => e.id === opts.reasoningEffort)) {
      throw new LlmError('所选 Kiro 模型未发布此思考档位。', 'INVALID_REQUEST');
    }
    try {
      const target = await controller.target(s, signal);
      yield* streamGenerate(target, { ...opts, signal });
    } catch (error) {
      if (signal.aborted) throw new LlmError('Kiro 请求已取消。', 'ABORTED');
      if (error instanceof KiroProblem) throw new LlmError(error.message, error.code);
      throw new LlmError(safeProblem(error), 'TRANSPORT');
    }
  }
  return new class extends LlmAdapter {
    providerInfo() { return { id: ROUTE, name: 'Kiro Provider' }; }
    providerRetryPolicy() {
      // 注册时宿主捕获一次；组合根在 advanced.maxRetries 变化时 replace 重注册刷新。
      const s = controller.snapshot();
      return retryPolicyFor(s.advanced?.maxRetries, ROUTE);
    }
    async listModels() {
      await controller.ready;
      const s = controller.snapshot();
      const view = controller.read(s);
      controller.revalidate(s);
      return view.rows.filter(row => controller.modelEnabled(s, row.id)).map(row => {
        const badge = selectorRateBadge(row.creditRate);
        return { ...modelInfo(withObserved(row), s.modelDefaults.find(d => d.id === row.id)?.contextTier), ...(badge ? { badge } : {}) };
      });
    }
    async resolveModel(provider, id, signal) {
      await controller.ready;
      const s = controller.snapshot();
      const row = await exact(s, id, signal);
      return directMode(s.mode) ? nativeAdapter(s, row).resolveModel(provider, id, signal)
        : modelInfo(withObserved(row), s.modelDefaults.find(d => d.id === id)?.contextTier);
    }
    imageRequestPricing(provider, id) {
      const s = controller.snapshot();
      const row = directMode(s.mode) && controller.read(s).rows.find(row => row.id === id && controller.modelEnabled(s, row.id));
      return row ? nativeAdapter(s, row).imageRequestPricing(provider, id) : undefined;
    }
    imageRequestTarget(provider, id, image) {
      const s = controller.snapshot();
      const row = directMode(s.mode) && controller.read(s).rows.find(row => row.id === id && controller.modelEnabled(s, row.id));
      return row ? nativeAdapter(s, row).imageRequestTarget(provider, id, image) : super.imageRequestTarget(provider, id, image);
    }
    async prepareCall(_provider, id, signal) {
      await controller.ready;
      const s = controller.snapshot();
      const row = await exact(s, id, signal);
      if (directMode(s.mode)) {
        const model = await nativeAdapter(s, row).resolveModel(ROUTE, id, signal);
        return { model, stream: options => dispatchDirect(s, row, { ...options, model: id }, withDefaults(s, row, options)) };
      }
      const effectiveRow = withObserved(row);
      const model = modelInfo(effectiveRow, s.modelDefaults.find(d => d.id === id)?.contextTier);
      const onContextWindow = size => { if (!row.contextWindow && Number.isSafeInteger(size) && size > 0) observe(row, 'contextWindow', size); };
      const onEfforts = values => observe(row, 'efforts', values);
      return { model, stream: options => {
        const { effort } = withDefaults(s, effectiveRow, options);
        return dispatch(s, model, { ...options, model: id, reasoningEffort: effort, nativeContextWindow: effectiveRow.contextWindow,
          streamIdleTimeoutMs: s.advanced?.streamIdleTimeoutMs, onContextWindow, onEfforts });
      } };
    }
    async *stream(options) { yield* (await this.prepareCall(options.provider, options.model, options.signal)).stream(options); }
  }();
}
