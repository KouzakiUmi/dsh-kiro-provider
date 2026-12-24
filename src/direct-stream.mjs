import { randomUUID } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { KiroProblem } from './cli.mjs';
import { kiroFailure } from './direct-http.mjs';
import { object } from './direct-wire.mjs';

const utf8 = new TextDecoder('utf8', { fatal: true });
// 断线残帧、非法 JSON 与损坏的工具参数在首个内容块前可整批重试（见 retry.mjs）。
const malformed = () => new KiroProblem('Kiro 的事件流不完整或格式错误。', 'INVALID_RESPONSE');
const eventErrors = new Set(['error', 'throttlingError', 'validationError', 'serviceUnavailableError', 'internalServerException']);

function headersOf(buf) {
  const values = new Map();
  for (let i = 0; i < buf.length;) {
    const nameLen = buf[i++];
    if (!nameLen || i + nameLen >= buf.length) throw malformed();
    const name = utf8.decode(buf.subarray(i, i + nameLen));
    i += nameLen;
    const type = buf[i++];
    if (type === 6 || type === 7) {
      if (i + 2 > buf.length) throw malformed();
      const len = buf.readUInt16BE(i); i += 2;
      if (i + len > buf.length) throw malformed();
      if (type === 7) values.set(name, utf8.decode(buf.subarray(i, i + len)));
      i += len;
    } else {
      const size = [0, 0, 1, 2, 4, 8, undefined, undefined, 8, 16][type];
      if (size === undefined || i + size > buf.length) throw malformed();
      i += size;
    }
  }
  return values;
}

function frame(buf, headersLength) {
  if (crc32(buf.subarray(0, -4)) !== buf.readUInt32BE(buf.length - 4)) throw malformed();
  const headers = headersOf(buf.subarray(12, 12 + headersLength));
  const payload = buf.subarray(12 + headersLength, -4);
  const type = headers.get(':message-type'), kind = headers.get(':event-type');
  if (type === 'error' || type === 'exception' || (type === 'event' && eventErrors.has(kind))) {
    // Smithy unmodeled errors carry their diagnostic in headers, not a JSON event.
    let detail, retryAfterMs;
    try {
      detail = JSON.parse(utf8.decode(payload));
      const n = Number(detail?.retryAfterMilliseconds);
      if (detail?.retryAfterMilliseconds !== undefined && Number.isFinite(n) && n > 0) retryAfterMs = n;
    } catch { /* the error envelope is sufficient */ }
    throw kiroFailure(0, [headers.get(':exception-type'), headers.get(':error-code'), headers.get(':error-message'),
      kind, detail?.reason, detail?.message].filter(s => typeof s === 'string').join(' '), retryAfterMs);
  }
  if (type !== 'event' || !kind) throw malformed();
  let value;
  try { value = payload.length ? JSON.parse(utf8.decode(payload)) : {}; } catch { throw malformed(); }
  if (!object(value)) throw malformed();
  return { type, event: kind, value };
}

export async function* decodeFrames(body) {
  let remaining = Buffer.alloc(0);
  for await (const piece of body) {
    remaining = remaining.length ? Buffer.concat([remaining, piece]) : Buffer.from(piece);
    while (remaining.length >= 12) {
      const total = remaining.readUInt32BE(0);
      const h = remaining.readUInt32BE(4);
      if (total < 16 || total > 16_000_000 || h > total - 16 || h > 131_072 || crc32(remaining.subarray(0, 8)) !== remaining.readUInt32BE(8)) throw malformed();
      if (remaining.length < total) break;
      yield frame(remaining.subarray(0, total), h);
      remaining = remaining.subarray(total);
    }
  }
  if (remaining.length) throw malformed();
}

function responsesFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : undefined;
  const type = typeof error?.type === 'string' ? error.type : undefined;
  const message = typeof error?.message === 'string' ? error.message : '';
  const detail = [type, code, message].filter(Boolean).join(' ');
  let status = 500;
  if (code === 'context_length_exceeded') status = 413;
  else if (code === 'model_not_found' || type === 'not_found') status = 404;
  else if (type === 'too_many_requests' || code === 'rate_limit_exceeded') status = 429;
  else if (type === 'insufficient_quota' || code === 'credit_balance_exhausted') status = 402;
  else if (code === 'access_denied' || type === 'access_denied' || code === 'kiro:model_requires_user_opt_in') status = 403;
  else if (type === 'invalid_request') status = 400;
  else if (code === 'server_is_overloaded') status = 503;
  const retry = Number(error?.retryAfterMilliseconds);
  return kiroFailure(status, detail, Number.isFinite(retry) && retry > 0 ? retry : undefined);
}

// CLI 3.14 CreateResponse SSE stream, mapped to the same internal event names
// the legacy Smithy event stream uses. Tool calls are emitted once complete at
// the terminal event, so parallel or interleaved argument deltas cannot cross.
export async function* decodeResponsesEvents(body) {
  const decoder = new TextDecoder('utf8', { fatal: true });
  let buffer = '';
  let terminated = false;
  let activeTool;
  let refusalSeen = false;
  const calls = new Map();
  const order = [];

  function remember(id, name, args = '') {
    let call = calls.get(id);
    if (!call) {
      call = { name: typeof name === 'string' ? name : '', args: '' };
      calls.set(id, call);
      order.push(id);
    } else if (!call.name && typeof name === 'string') call.name = name;
    if (typeof args === 'string' && args) call.args += args;
    return call;
  }

  function* handleData(line) {
    if (terminated || !line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let obj;
    try { obj = JSON.parse(data); } catch { return; } // CLI ignores undecodable SSE data
    if (!object(obj)) return;
    const type = typeof obj.type === 'string' ? obj.type : '';
    if (type === 'response.output_text.delta' && typeof obj.delta === 'string') {
      yield { event: 'assistantResponseEvent', value: { content: obj.delta } };
      return;
    }
    if ((type === 'response.reasoning_text.delta' || type === 'response.reasoning.delta') && typeof obj.delta === 'string') {
      yield { event: 'reasoningContentEvent', value: { text: obj.delta } };
      return;
    }
    if (type === 'response.refusal.delta' && typeof obj.delta === 'string') {
      refusalSeen = true;
      yield { event: 'assistantResponseEvent', value: { content: obj.delta } };
      return;
    }
    if (type === 'response.refusal.done' && !refusalSeen && typeof obj.refusal === 'string') {
      yield { event: 'assistantResponseEvent', value: { content: obj.refusal } };
      return;
    }
    if (type === 'response.output_item.done' && obj.item?.type === 'reasoning') {
      const encrypted = obj.item.encrypted_content;
      if (typeof encrypted === 'string' && encrypted) {
        let envelope;
        try { envelope = JSON.parse(encrypted); } catch { envelope = undefined; }
        if (object(envelope)) {
          if (typeof envelope.redactedContent === 'string' && envelope.redactedContent) {
            yield { event: 'reasoningContentEvent', value: { redactedContent: envelope.redactedContent } };
          } else if (typeof envelope.reasoningText?.signature === 'string' && envelope.reasoningText.signature) {
            // The text was already streamed via reasoning_text.delta; replay carries the signature only.
            yield { event: 'reasoningContentEvent', value: { signature: envelope.reasoningText.signature } };
          }
        }
      }
      return;
    }
    if (type === 'response.output_item.added' && obj.item?.type === 'function_call') {
      const id = typeof obj.item.call_id === 'string' ? obj.item.call_id
        : typeof obj.item.id === 'string' ? obj.item.id : '';
      if (!id) return;
      activeTool = id;
      remember(id, obj.item.name, typeof obj.item.arguments === 'string' ? obj.item.arguments : '');
      return;
    }
    if (type === 'response.function_call_arguments.delta' && typeof obj.delta === 'string') {
      if (activeTool && calls.has(activeTool)) calls.get(activeTool).args += obj.delta;
      return;
    }
    if (type === 'response.function_call_arguments.done') {
      activeTool = undefined;
      return;
    }
    if (type === 'response.output_item.done' && obj.item?.type === 'function_call') {
      const id = typeof obj.item.call_id === 'string' ? obj.item.call_id
        : typeof obj.item.id === 'string' ? obj.item.id : '';
      if (!id) return;
      const args = typeof obj.item.arguments === 'string' ? obj.item.arguments : '';
      const call = calls.get(id) ?? remember(id, obj.item.name);
      if (!call.name && typeof obj.item.name === 'string') call.name = obj.item.name;
      if (!call.args && args) call.args = args;
      if (activeTool === id) activeTool = undefined;
      return;
    }
    if (type === 'response.completed' || type === 'response.incomplete') {
      terminated = true;
      const response = object(obj.response) ? obj.response : {};
      for (const item of Array.isArray(response.output) ? response.output : []) {
        if (!object(item) || item.type !== 'function_call') continue;
        const id = typeof item.call_id === 'string' ? item.call_id
          : typeof item.id === 'string' ? item.id : '';
        if (!id) continue;
        const call = calls.get(id) ?? remember(id, item.name);
        if (!call.name && typeof item.name === 'string') call.name = item.name;
        if (!call.args && typeof item.arguments === 'string') call.args = item.arguments;
      }
      for (const id of order) {
        const call = calls.get(id);
        yield { event: 'toolUseEvent', value: { toolUseId: id, name: call.name, input: call.args, stop: true } };
      }
      const incomplete = type === 'response.incomplete' || response.status === 'incomplete';
      const why = response.incomplete_details?.reason;
      const stopReason = incomplete && why === 'max_output_tokens' ? 'MAX_TOKENS'
        : incomplete && why === 'content_filter' ? 'CONTENT_FILTERED' : 'END_TURN';
      yield { event: 'metadataEvent', value: { stopReason } };
      const percent = response.usage?.['kiro:context_usage_percentage'];
      if (typeof percent === 'number' && Number.isFinite(percent)) {
        yield { event: 'contextUsageEvent', value: { contextUsagePercentage: percent } };
      }
      return;
    }
    if (type === 'error' || type === 'response.failed') {
      const error = type === 'error' ? obj.error : (object(obj.response) ? obj.response.error : obj.error);
      throw responsesFailure(error);
    }
  }

  for await (const piece of body) {
    buffer += decoder.decode(piece, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      let line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.length > 4 * 1024 * 1024) throw malformed();
      yield* handleData(line);
      if (terminated) return;
    }
    if (buffer.length > 4 * 1024 * 1024) throw malformed();
  }
  buffer += decoder.decode();
  if (buffer.length) yield* handleData(buffer.replace(/\r$/, ''));
  if (!terminated) throw malformed();
}

const event = (type, data = {}) => ({ type, ...data });
const count = x => Number.isSafeInteger(x) && x >= 0 ? x : undefined;
const finishReason = (stop, tools) => {
  switch (stop?.toLowerCase()) {
    // Clean EOF without metadata is normal for generateAssistantResponse.
    case undefined: case 'end_turn': return tools ? 'tool_use' : 'end_turn';
    case 'tool_use': if (tools) return 'tool_use'; break;
    case 'stop_sequence': return 'stop_sequence';
    case 'max_tokens': return 'max_tokens';
    case 'model_context_window_exceeded': throw new KiroProblem('请求超过 Kiro 模型的上下文窗口。', 'CONTEXT_WINDOW_EXCEEDED');
    case 'content_filtered': case 'refusal': throw new KiroProblem('Kiro 拒绝回答此请求。', 'CONTENT_REFUSED');
    case 'cancelled': case 'canceled': throw new KiroProblem('Kiro 请求已取消。', 'ABORTED');
  }
  throw new KiroProblem('Kiro 返回了无法确认的终止状态。', 'INVALID_RESPONSE');
};

class MessagesEvents {
  index = -1;
  current;
  tools = 0;
  usage = {};
  contextPercentage = 0;
  outputChars = 0;
  stop;

  *close(allowPartialTool = false) {
    if (!this.current) return;
    if (this.current.type === 'tool' && !allowPartialTool) {
      const args = this.current.args;
      if (args) { try { if (!object(JSON.parse(args))) throw malformed(); } catch { throw malformed(); } }
    }
    this.current = undefined;
    yield event('content_block_stop', { index: this.index });
  }

  *start(type, id, content) {
    yield* this.close();
    this.current = { type, id, args: '' };
    yield event('content_block_start', { index: ++this.index, content_block: content });
  }

  delta(type, value) { return event('content_block_delta', { index: this.index, delta: { type, ...value } }); }

  recordPercentage(value) {
    if (typeof value === 'number' && value > 0 && value <= 100) this.contextPercentage = value;
  }

  recordUsage(tu) {
    // Fields can arrive in different metadata frames. Retain observations, not
    // derived counts: a later output/cache field must also change the residual.
    for (const [key, n] of Object.entries({ input: count(tu.uncachedInputTokens) ?? count(tu.inputTokens),
      output: count(tu.outputTokens), cacheRead: count(tu.cacheReadInputTokens), cacheWrite: count(tu.cacheWriteInputTokens), total: count(tu.totalTokens) })) {
      if (n !== undefined) this.usage[key] = n;
    }
    this.recordPercentage(tu.contextUsagePercentage);
  }

  resolveUsage(nativeWindow) {
    const { input, output, total, cacheRead = 0, cacheWrite = 0 } = this.usage;
    const cached = cacheRead + cacheWrite;
    const prompt = (input ?? 0) + cached;
    const windowPrompt = Math.round((this.contextPercentage / 100) * nativeWindow);
    const exactPrompt = input !== undefined && prompt > 0; // uncached zero is meaningful with a cache hit
    const residualOutput = exactPrompt && total >= prompt ? total - prompt : undefined;
    const estimate = (prompt || windowPrompt || total) && this.outputChars ? Math.max(1, Math.round(this.outputChars / 4)) : 0;
    // A reported zero alongside nonzero counts is a measurement. Only an
    // all-zero/absent tokenUsage can use the legacy window/character estimate.
    const measuredOutput = output !== undefined && (output > 0 || prompt > 0 || total > 0) ? output : undefined;
    const usedOutput = measuredOutput ?? residualOutput ?? (total > 0 ? Math.min(estimate, Math.max(0, total - cached)) : estimate);
    const inferredPrompt = total > 0 ? total - usedOutput : windowPrompt;
    return {
      input_tokens: exactPrompt ? input : Math.max(0, inferredPrompt - cached),
      output_tokens: usedOutput,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheWrite,
    };
  }

  *push(kind, m, names) {
    if (kind === 'assistantResponseEvent' && typeof m.content === 'string' && m.content) {
      this.outputChars += m.content.length;
      if (this.current?.type !== 'text') yield* this.start('text', undefined, { type: 'text', text: '' });
      yield this.delta('text_delta', { text: m.content });
    } else if (kind === 'reasoningContentEvent') {
      if (typeof m.redactedContent === 'string' && m.redactedContent) {
        yield* this.start('redacted', undefined, { type: 'redacted_thinking', data: m.redactedContent });
        return;
      }
      if (typeof m.text === 'string' && m.text) {
        this.outputChars += m.text.length;
        if (this.current?.type !== 'thinking') yield* this.start('thinking', undefined, { type: 'thinking', thinking: '' });
        yield this.delta('thinking_delta', { thinking: m.text });
      }
      if (typeof m.signature === 'string' && m.signature) {
        if (this.current?.type !== 'thinking') yield* this.start('thinking', undefined, { type: 'thinking', thinking: '' });
        yield this.delta('signature_delta', { signature: m.signature });
      }
    } else if (kind === 'toolUseEvent') {
      if (m.toolUseId && m.toolUseId !== this.current?.id) {
        const raw = typeof m.name === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(m.name) ? m.name : undefined;
        // A tool not declared in this request is forwarded as-is so the host
        // tool layer can settle that call as UNKNOWN_TOOL (matching CLI).
        const name = names.get(m.name) ?? raw;
        if (!name || typeof m.toolUseId !== 'string' || m.toolUseId.length > 160) throw new KiroProblem('Kiro 返回了无效的工具调用。', 'INVALID_RESPONSE');
        ++this.tools;
        yield* this.start('tool', m.toolUseId, { type: 'tool_use', id: m.toolUseId, name, input: {} });
      }
      if (this.current?.type !== 'tool') throw malformed();
      const fragment = typeof m.input === 'string' ? m.input : object(m.input) && Object.keys(m.input).length ? JSON.stringify(m.input) : '';
      if (fragment) {
        this.outputChars += fragment.length;
        this.current.args += fragment;
        if (this.current.args.length > 1_000_000) throw malformed();
        yield this.delta('input_json_delta', { partial_json: fragment });
      }
    } else if (kind === 'metadataEvent' || kind === 'messageMetadataEvent') {
      if (m.stopReason != null) {
        if (typeof m.stopReason !== 'string') throw malformed();
        this.stop = m.stopReason;
      }
      this.recordPercentage(m.contextUsagePercentage);
      if (object(m.tokenUsage)) this.recordUsage(m.tokenUsage);
    } else if (kind === 'contextUsageEvent') {
      this.recordPercentage(m.contextUsagePercentage);
    }
  }
}

async function* transform(body, row, names, decode = decodeFrames) {
  const blocks = new MessagesEvents();
  const nativeWindow = count(row.contextWindow) ?? 0;
  yield event('message_start', { message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: row.id,
    content: [], stop_reason: null, stop_sequence: null, usage: blocks.resolveUsage(nativeWindow) } });
  for await (const { event: kind, value } of decode(body)) yield* blocks.push(kind, value, names);
  const stop = finishReason(blocks.stop, blocks.tools);
  // Length-limited replies can end mid-argument. Pi/DSH discards incomplete tool
  // calls on this stop; malformed JSON must still fail an ordinary completion.
  yield* blocks.close(stop === 'max_tokens');
  if (blocks.index < 0 && stop !== 'max_tokens') throw new KiroProblem('Kiro 返回空响应。', 'EMPTY_RESPONSE');
  yield event('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: blocks.resolveUsage(nativeWindow) });
  yield event('message_stop');
}

// In-memory Messages compatibility layer for the existing DSH PiAiAdapter.
export function messagesResponse(body, row, names, { onFailure, signal, cancel, decode = decodeFrames } = {}) {
  const reader = body.getReader();
  const pieces = { async *[Symbol.asyncIterator]() {
    for (;;) { const chunk = await reader.read(); if (chunk.done) return; yield chunk.value; }
  } };
  const stream = transform(pieces, row, names, decode);
  const encoder = new TextEncoder();
  let terminal = false;
  function release() {
    signal?.removeEventListener('abort', abort);
    reader.releaseLock();
  }
  async function stop(reason) {
    // ReadableStream.cancel() is illegal on a locked body. Cancel via its reader
    // *before* returning the generator: return() queues behind a pending read.
    await reader.cancel(reason).catch(() => {});
    await stream.return();
    release();
  }
  let destination;
  function fail(failure) {
    if (terminal) return;
    terminal = true;
    onFailure?.(failure);
    destination.error(failure);
    return stop(failure);
  }
  const abort = () => fail(new KiroProblem('Kiro 请求已取消。', 'ABORTED'));
  return new Response(new ReadableStream({
    start(controller) {
      destination = controller;
      if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
    },
    async pull(controller) {
      try {
        const { done, value } = await stream.next();
        if (terminal) return;
        if (done) { terminal = true; release(); controller.close(); }
        else controller.enqueue(encoder.encode(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`));
      } catch (error) {
        if (error?.name === 'AbortError') await abort();
        else await fail(error instanceof KiroProblem ? error : malformed());
      }
    },
    async cancel(reason) {
      if (terminal) return;
      terminal = true;
      cancel?.();
      await stop(reason);
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}
