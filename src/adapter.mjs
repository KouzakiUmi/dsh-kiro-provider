import { AcpConnection, initializeAcp, isRecord } from './acp.mjs';
import { AGENT_ID, classifyCliFailure, KiroProblem, runKiro } from './cli.mjs';
import { effortIds } from './catalog.mjs';

const MAX_PROMPT = 1_000_000;
const MAX_OUTPUT = 2_000_000;

function formatSystemSections(message, committed) {
  const source = message.source;
  if (source?.kind !== 'system-prompt' || !Array.isArray(source.sections)) {
    committed.clear();
    return null;
  }
  const blocks = Array.isArray(message.content) ? message.content : [];
  if (blocks.some(block => block?.type === 'image')) {
    throw new KiroProblem('此 Kiro 路由当前仅支持文本输入。', 'UNSUPPORTED_CONTENT');
  }
  if (source.reset) committed.clear();
  const textAt = index => (Number.isInteger(index) && blocks[index]?.type === 'text' ? blocks[index].text : undefined);
  const attributed = new Set();
  const sections = [];
  for (const section of source.sections) {
    if (!section || typeof section.name !== 'string' || !section.name) continue;
    const notices = [];
    if (Array.isArray(section.noticeIndex)) {
      for (const index of section.noticeIndex) {
        const text = textAt(index);
        if (text !== undefined) {
          attributed.add(index);
          if (text) notices.push(text);
        }
      }
    }
    if (section.state === 'retired') {
      committed.delete(section.name);
      sections.push({ name: section.name, state: 'retired', ...(notices.length ? { notices } : {}) });
      continue;
    }
    if (section.state === 'active') {
      const text = textAt(section.contentIndex);
      if (text !== undefined) attributed.add(section.contentIndex);
      const replaced = committed.has(section.name);
      committed.set(section.name, { order: section.order, text: text ?? '' });
      sections.push({
        name: section.name,
        ...(Number.isFinite(section.order) ? { order: section.order } : {}),
        state: replaced ? 'replaced' : 'active',
        ...(notices.length ? { notices } : {}),
        text: text ?? '',
      });
    }
  }
  const notices = blocks.flatMap((block, index) => (
    !attributed.has(index) && block?.type === 'text' && block.text ? [block.text] : []
  ));
  if (!source.reset && !sections.length && !notices.length) return undefined;
  return {
    role: 'system',
    ...(source.reset ? { reset: true } : {}),
    ...(source.complete ? { complete: true } : {}),
    ...(notices.length ? { notices } : {}),
    sections,
  };
}

export function promptOf({ system, messages }) {
  if (!Array.isArray(messages) || !messages.length) throw new KiroProblem('Kiro 请求没有消息。');
  const parts = system ? [{ role: 'system', content: [{ type: 'text', text: system }] }] : [];
  const committed = new Map();
  const history = [];
  for (const message of [...parts, ...messages]) {
    if (message.role === 'system') {
      const sectioned = formatSystemSections(message, committed);
      if (sectioned !== null) {
        if (sectioned) history.push(sectioned);
        continue;
      }
    }
    const content = message.content.flatMap(block => {
      if (block.type === 'text') return [block.text];
      if (block.type === 'tool-call') return [`Tool call ${block.name} (${block.id}): ${block.arguments}`];
      if (block.type === 'image') throw new KiroProblem('此 Kiro 路由当前仅支持文本输入。', 'UNSUPPORTED_CONTENT');
      return [];
    });
    if (content.length) history.push({ role: message.role, ...(message.role === 'tool' ? { callId: message.toolCallId } : {}), content });
  }
  const prompt = `Continue the following DSH conversation and answer its latest request. The JSON entries are ordered transcript messages; for system entries with sections, later same-name, retired, or reset entries supersede earlier ones. Tool-call history is context only; answer with text.\n${JSON.stringify(history)}`;
  if (!history.length || Buffer.byteLength(prompt) > MAX_PROMPT) throw new KiroProblem('Kiro 文本请求为空或超过 1 MB。');
  return prompt;
}

const configOption = (state, id) => Array.isArray(state?.configOptions) && state.configOptions.find(o => o?.id === id);
function valuesOf(option) {
  if (!Array.isArray(option?.options) || (option.type && option.type !== 'select')) return [];
  return option.options.flatMap(o => Array.isArray(o?.options) ? o.options : [o]).map(o => o?.value);
}
function requireMode(session) {
  const mode = configOption(session, 'mode');
  if ((mode ? mode.currentValue : session.modes?.currentModeId) !== AGENT_ID ||
      (session.modes?.currentModeId !== undefined && session.modes.currentModeId !== AGENT_ID)) {
    throw new KiroProblem('Kiro 没有启用 DSH 限制模式；请求未发送。', 'AGENT_UNAVAILABLE');
  }
}
const selectionProblem = id => id === 'model'
  ? new KiroProblem('Kiro 未确认所选模型；请求未发送。', 'MODEL_UNSUPPORTED')
  : new KiroProblem('Kiro 未确认所选思考档位；请求未发送。', 'UNSUPPORTED_OPTION');

export async function openSession(connection, cwd, model, effort) {
  await initializeAcp(connection);
  const session = await connection.request('session/new', { cwd, mcpServers: [], _meta: { kiro: { modeId: AGENT_ID, modelId: model, ...(effort ? { effortLevel: effort } : {}) } } });
  if (typeof session?.sessionId !== 'string' || !session.sessionId) throw new KiroProblem('Kiro 没有返回会话 ID。', 'INVALID_RESPONSE');
  requireMode(session);
  let state = session;
  for (const [id, value] of [['model', model], ...(effort ? [['effortLevel', effort]] : [])]) {
    const option = configOption(state, id);
    if (option?.currentValue === value) continue;
    // The V3 set_config_option reply is a complete snapshot. The model can change the effort choices.
    if (!valuesOf(option).includes(value)) throw selectionProblem(id);
    const reply = await connection.request('session/set_config_option', { sessionId: session.sessionId, configId: id, value });
    state = { ...session, configOptions: reply?.configOptions };
    requireMode(state);
    if (configOption(state, 'model')?.currentValue !== model) throw selectionProblem('model');
    if (configOption(state, id)?.currentValue !== value) throw selectionProblem(id);
  }
  return state;
}

const nonNeg = n => Number.isSafeInteger(n) && n >= 0 ? n : undefined;
const positiveInt = n => Number.isSafeInteger(n) && n > 0 ? n : undefined;
const finitePct = n => Number.isFinite(n) && n >= 0 && n <= 100 ? n : undefined;

function parseTokenUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const outputTokens = nonNeg(raw.outputTokens ?? raw.output_tokens);
  const cacheReadTokens = nonNeg(raw.cachedReadTokens ?? raw.cacheReadTokens ?? raw.cacheReadInputTokens ?? raw.cache_read_input_tokens);
  const cacheWriteTokens = nonNeg(raw.cachedWriteTokens ?? raw.cacheWriteTokens ?? raw.cacheWriteInputTokens ?? raw.cache_write_input_tokens);
  const reasoningTokens = nonNeg(raw.thoughtTokens ?? raw.reasoningTokens ?? raw.reasoning_tokens);
  const uncached = nonNeg(raw.uncachedInputTokens);
  const directInput = uncached ?? nonNeg(raw.inputTokens ?? raw.input_tokens);
  const totalTokens = nonNeg(raw.totalTokens ?? raw.total_tokens);
  if ([directInput, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens].every(v => v === undefined)) return undefined;
  const out = outputTokens ?? 0;
  const cacheRead = cacheReadTokens ?? 0;
  const cacheWrite = cacheWriteTokens ?? 0;
  const cached = cacheRead + cacheWrite;
  // Some senders count cached input inside inputTokens. Only subtract it when the
  // provider's own total proves that interpretation, never from explicit uncached input.
  const inclusive = uncached === undefined && cached > 0 && directInput >= cached && outputTokens !== undefined && totalTokens === directInput + out;
  const input = inclusive ? directInput - cached : directInput ?? (totalTokens !== undefined && outputTokens !== undefined ? Math.max(0, totalTokens - out - cached) : 0);
  const computed = input + out + cached;
  const total = totalTokens !== undefined && totalTokens >= computed ? totalTokens :
    totalTokens === undefined && directInput !== undefined && outputTokens !== undefined && Number.isSafeInteger(computed) ? computed : undefined;
  return {
    inputTokens: input,
    outputTokens: out,
    ...(total !== undefined ? { totalTokens: total } : {}),
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens } : {}),
  };
}

// A session's used context (or a percentage of its native window) is a DSH input-budget
// proxy, not an exact full-call total and never an account credit balance.
function usageTracker(options) {
  let used, percentage, metadata, size = positiveInt(options.nativeContextWindow);
  return {
    record(event) {
      const data = event.data;
      if (event.kind === 'usage_update') {
        const next = positiveInt(data.size);
        if (next) { size = next; options.onContextWindow?.(next); }
        used = nonNeg(data.used) ?? used;
      } else if (event.kind === 'metadata') {
        metadata = parseTokenUsage(data?.tokenUsage) ?? metadata;
        percentage = finitePct(data?.contextUsagePercentage) ?? finitePct(data?.tokenUsage?.contextUsagePercentage) ?? percentage;
      }
    },
    finish(result) {
      this.record({ kind: 'metadata', data: result?._meta?.kiro ?? result?._meta });
      const actual = parseTokenUsage(result?.usage ?? result?._meta?.usage) ?? metadata;
      if (actual) return actual;
      const inputTokens = used ?? (percentage !== undefined && size ? Math.round(percentage / 100 * size) : undefined);
      return inputTokens === undefined ? undefined : { inputTokens, outputTokens: 0 };
    },
  };
}

function updateFor(params, id) {
  if (params?.sessionId !== id || params.update?._meta?.kiro?.replay === true) return;
  if (params._notification === '_kiro.dev/metadata') return { kind: 'metadata', data: params };
  const update = params.update;
  if (!update || typeof update !== 'object') return;
  if (update.sessionUpdate === 'usage_update') return { kind: 'usage_update', data: update };
  if (update.sessionUpdate === 'session_info_update' && update._meta?.kiro?.kind === 'context_usage') {
    const kiro = update._meta.kiro;
    return { kind: 'metadata', data: { contextUsagePercentage: kiro.usagePercentage ?? kiro.contextUsage?.usagePercentage } };
  }
  if (update.sessionUpdate === 'current_mode_update') return { kind: 'mode', data: update };
  if (update.sessionUpdate === 'config_option_update') return { kind: 'config', data: update };
  if (update.sessionUpdate === '_kiro.dev/metadata') return { kind: 'metadata', data: update };
  if (update.content?.type !== 'text' || typeof update.content.text !== 'string') return;
  if (update.sessionUpdate === 'agent_message_chunk') return { kind: 'chunk', channel: 'text', text: update.content.text };
  if (update.sessionUpdate === 'agent_thought_chunk') return { kind: 'chunk', channel: 'reasoning', text: update.content.text };
}

function modeChange(state) {
  if (typeof state?.currentModeId === 'string' && state.currentModeId !== AGENT_ID) {
    return new KiroProblem('Kiro 会话已离开 DSH 限制模式，本次请求已停止。', 'AGENT_UNAVAILABLE');
  }
}

function configChange(state, options) {
  const mode = configOption(state, 'mode')?.currentValue;
  if (mode !== undefined && mode !== AGENT_ID) return new KiroProblem('Kiro 会话已离开 DSH 限制模式，本次请求已停止。', 'AGENT_UNAVAILABLE');
  const modelOption = configOption(state, 'model');
  const model = modelOption?.currentValue;
  if (modelOption && model !== options.model) return new KiroProblem('Kiro 会话未保持或未确认所选模型，本次请求已停止。', 'MODEL_UNSUPPORTED');
  const effort = configOption(state, 'effortLevel');
  if (options.reasoningEffort && effort && effort.currentValue !== options.reasoningEffort) {
    return new KiroProblem('Kiro 会话未保持所选思考档位。', 'UNSUPPORTED_OPTION');
  }
  if (model === options.model && Array.isArray(effort?.options)) {
    options.onEfforts?.([...new Set(valuesOf(effort).filter(v => effortIds.has(v)))]);
  }
}

function finishReason(stop, hasText) {
  if (stop === 'end_turn' && hasText) return { kind: 'stop' };
  if (stop === 'max_tokens') return { kind: 'max-tokens' };
  if (stop === 'cancelled') return { kind: 'aborted', failure: { code: 'ABORTED', message: 'Kiro 请求已取消。' } };
  if (stop === 'refusal') return { kind: 'error', failure: { code: 'CONTENT_REFUSED', message: 'Kiro 拒绝回答此请求。' } };
  if (stop === 'max_turn_requests') return { kind: 'error', failure: { code: 'TURN_LIMIT', message: 'Kiro 已达到本轮请求次数上限。' } };
  throw new KiroProblem('Kiro 没有返回有效的回答或结束状态。', 'INVALID_RESPONSE');
}

async function* streamAcp(target, options, prompt, connect) {
  const connection = connect(target.binary, target.process, { signal: options.signal });
  let id;
  let unsubscribe;
  // Subscribe before the negotiation starts: a current_mode_update can arrive after
  // session/new replies and before the prompt is sent. Missing it would send the user's
  // prompt to an agent that already left the restricted mode, so fail closed.
  // Track mode state per session. Only the target session's state may gate the prompt:
  // an update for another session, or replayed history, must not clear or set it.
  const modeFailures = new Map();
  const stopModeTracking = connection.subscribe(params => {
    if (params?.update?.sessionUpdate !== 'current_mode_update') return;
    if (params.update._meta?.kiro?.replay === true) return;
    const failure = modeChange(params.update);
    if (failure) modeFailures.set(params.sessionId, failure);
    else modeFailures.delete(params.sessionId);
  });
  try {
    const session = await openSession(connection, target.process.cwd, options.model, options.reasoningEffort);
    id = session.sessionId;
    const initialProblem = configChange(session, options); // Learn effort choices only for the confirmed model.
    if (initialProblem) throw initialProblem;
    const queue = [], tracker = usageTracker(options);
    let count = 0, size = 0, wake, done = false, result, failure;
    const notify = () => { wake?.(); wake = undefined; };
    unsubscribe = connection.subscribe(params => {
      const event = updateFor(params, id);
      if (!event || failure) return;
      if (event.kind === 'config') { failure = configChange(event.data, options); if (failure) notify(); return; }
      if (event.kind === 'mode') { failure = modeChange(event.data); if (failure) notify(); return; }
      if (event.kind !== 'chunk') { tracker.record(event); return; }
      if (!event.text) return;
      size += Buffer.byteLength(event.text);
      if (size > MAX_OUTPUT || ++count > 20_000) failure = new KiroProblem('Kiro 响应超过 2 MB 或分片上限。', 'INVALID_RESPONSE');
      else queue.push([event.channel, event.text]);
      notify();
    });
    if (modeFailures.get(id)) throw modeFailures.get(id);
    const terminal = connection.request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: prompt }] },
      options.streamIdleTimeoutMs ?? 180_000, { idle: true }).then(
      value => { result = value; }, error => { failure ??= error; },
    ).finally(() => { done = true; notify(); });
    let block, index = 0, hasText = false;
    const endBlock = () => ({ type: 'block-end', index: block.index, block: { type: block.type, text: block.chunks.join('') } });
    while (!done || queue.length) {
      if (failure) throw failure;
      if (!queue.length) { await new Promise(resolve => { wake = resolve; }); continue; }
      const batch = queue.splice(0);
      for (const [type, delta] of batch) {
        if (options.signal?.aborted) throw new KiroProblem('Kiro 请求已取消。', 'ABORTED');
        if (failure) throw failure;
        if (block?.type !== type) {
          if (block) yield endBlock();
          block = { index: index++, type, chunks: [] };
          yield { type: 'block-start', index: block.index, blockType: type };
        }
        hasText ||= type === 'text';
        block.chunks.push(delta);
        yield { type: `${type}-delta`, index: block.index, text: delta };
      }
    }
    await terminal;
    if (failure) throw failure;
    if (options.signal?.aborted) throw new KiroProblem('Kiro 请求已取消。', 'ABORTED');
    if (block) yield endBlock();
    const reason = finishReason(result?.stopReason, hasText);
    const usage = tracker.finish(result);
    if (usage) yield { type: 'usage', usage };
    yield { type: 'finish', reason };
  } finally {
    stopModeTracking();
    unsubscribe?.();
    await connection.close(id);
  }
}

// V3 may warn on stderr that --model failed yet exit 0. Validate the complete run before
// releasing any headless output. Never expose CLI progress/diagnostics as assistant text.
async function* streamHeadless(target, options, prompt, run) {
  const { code, stdout, failure } = await run(target.binary, ['chat', '--v3', '--no-interactive', '--output-format', 'stream-json', '--agent', AGENT_ID, '--model', options.model,
    ...(options.reasoningEffort ? ['--effort', options.reasoningEffort] : [])], target.process, { input: prompt, signal: options.signal, timeout: options.streamIdleTimeoutMs ?? 180_000, idle: true, limit: 4 * MAX_OUTPUT });
  const invalid = () => new KiroProblem('Kiro headless 未返回完整、可识别的 JSONL 结果。', 'INVALID_RESPONSE');
  if (failure && failure.code !== 'TRANSPORT') throw failure;
  const blocks = [], tracker = usageTracker(options);
  let terminal, sessionId, chars = 0, count = 0;
  const append = (type, text) => {
    if (!text) return;
    chars += Buffer.byteLength(text);
    if (chars > MAX_OUTPUT) throw invalid();
    if (blocks.at(-1)?.type !== type) blocks.push({ type, parts: [] });
    blocks.at(-1).parts.push(text);
  };
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let frame;
    try { frame = JSON.parse(line); } catch { throw failure ?? invalid(); }
    if (!isRecord(frame) || typeof frame.type !== 'string' || terminal || ++count > 40_000) throw invalid();
    const data = frame.data;
    if (frame.type === 'runError') {
      const problem = [data?.errorType, data?.retryErrorType, data?.message].filter(s => typeof s === 'string')
        .map(classifyCliFailure).find(p => p.code !== 'TRANSPORT');
      throw problem ?? failure ?? new KiroProblem('Kiro headless 运行失败。', 'TRANSPORT');
    }
    if (typeof data?.sessionId === 'string') {
      sessionId ??= data.sessionId;
      if (sessionId !== data.sessionId) continue;
    }
    if (frame.type === 'runFinished') {
      if (!isRecord(data) || !sessionId || data.sessionId !== sessionId) throw invalid();
      terminal = data; continue;
    }
    if (frame.type === 'metadata' && sessionId && data?.sessionId === sessionId) {
      tracker.record({ kind: 'metadata', data }); continue;
    }
    if (frame.type !== 'sessionUpdate' || !sessionId) continue;
    const event = updateFor(data, sessionId);
    if (event?.kind === 'config') {
      const problem = configChange(event.data, options);
      if (problem) throw problem;
    } else if (event?.kind === 'mode') {
      const problem = modeChange(event.data);
      if (problem) throw problem;
    } else if (event?.kind === 'chunk') append(event.channel, event.text);
    else if (event) tracker.record(event);
  }
  if (failure) throw failure;
  if (code !== 0 || !isRecord(terminal) || !sessionId || terminal.sessionId !== sessionId) throw invalid();
  if (terminal.status !== 'success' && terminal.stopReason !== 'cancelled') throw invalid();
  if (!blocks.some(b => b.type === 'text') && terminal.finalTextTruncated === false && typeof terminal.finalText === 'string') append('text', terminal.finalText);
  const reason = finishReason(terminal.stopReason, blocks.some(b => b.type === 'text'));
  for (const [index, { type, parts }] of blocks.entries()) {
    yield { type: 'block-start', index, blockType: type };
    for (const text of parts) yield { type: `${type}-delta`, index, text };
    yield { type: 'block-end', index, block: { type, text: parts.join('') } };
  }
  const usage = tracker.finish(terminal);
  if (usage) yield { type: 'usage', usage };
  yield { type: 'finish', reason };
}

export function generate(target, options, { connect = (...args) => new AcpConnection(...args), run = runKiro } = {}) {
  const prompt = promptOf(options);
  if (options.stop?.length || options.temperature !== undefined || options.maxTokens !== undefined) throw new KiroProblem('Kiro CLI 路由不支持 stop、temperature 或 maxTokens 参数。', 'UNSUPPORTED_OPTION');
  if (options.reasoningEffort != null && !effortIds.has(options.reasoningEffort)) throw new KiroProblem('Kiro 不支持此思考档位。', 'UNSUPPORTED_OPTION');
  return target.mode === 'key' ? streamHeadless(target, options, prompt, run) : streamAcp(target, options, prompt, connect);
}
