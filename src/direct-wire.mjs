import { createHash, randomUUID } from 'node:crypto';
import { KiroProblem } from './cli.mjs';

export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const validName = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const validCall = /^[A-Za-z0-9_-]{1,100}$/;
const asId = id => typeof id === 'string' && validCall.test(id) ? id : `dsh_${hash(String(id)).slice(0, 48)}`;
// Reuse one stable conversation identity per DSH session, matching CLI's
// conversationId/rootConversationId instead of minting a new conversation per step.
export function conversationIdFor(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return randomUUID();
  const digest = hash(`kiro-session:${sessionId}`);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

// The Messages SDK sanitizes call IDs before directWire sees the projected request:
// distinct DSH calls can collapse onto the same wire value, and call/result order is
// not a reliable pairing signal. Rewrite call IDs *before* the SDK projection so each
// call and its result (matched by the original callId) keep one unique shared ID.
// A result may only pair with the calls of the assistant message directly preceding
// its user message; a later turn must never consume an earlier turn's same-name call.
export function canonicalToolIds(messages) {
  if (!Array.isArray(messages)) return messages;
  const used = new Set();
  const uniqueId = (raw, salt) => {
    let id = `dsh_${hash(JSON.stringify([String(raw), salt])).slice(0, 48)}`;
    let i = 0;
    while (used.has(id)) id = `dsh_${hash(JSON.stringify([String(raw), salt, i++])).slice(0, 48)}`;
    used.add(id);
    return id;
  };
  let pending;
  return messages.map((message, index) => {
    const content = Array.isArray(message?.content) ? message.content : null;
    if (!content) return message;
    if (message.role === 'assistant') {
      if (!content.some(part => part?.type === 'tool-call')) { pending = undefined; return message; }
      const group = { byId: new Map() };
      pending = group;
      return { ...message, content: content.map(part => {
        if (part?.type !== 'tool-call') return part;
        const id = uniqueId(part.id, [index, group.byId.size]);
        const raw = String(part.id);
        if (!group.byId.has(raw)) group.byId.set(raw, []);
        group.byId.get(raw).push(id);
        return { ...part, id };
      }) };
    }
    if (message.role === 'tool') {
      // DSH tool results live on a role:'tool' message with a top-level toolCallId.
      // They may arrive one per message, so keep consuming the pending assistant
      // group; a later assistant message replaces it before its results can leak.
      const group = pending;
      if (!group || typeof message.toolCallId !== 'string') return message;
      const id = group.byId.get(String(message.toolCallId))?.shift();
      if (!id) return message;
      const source = message.source?.kind === 'tool' ? { ...message.source, callId: id } : message.source;
      return { ...message, toolCallId: id, source };
    }
    if (message.role === 'user') pending = undefined;
    return message;
  });
}

// The Messages SDK sanitizes call IDs before this adapter sees them. Distinct DSH
// calls can therefore have the same wire candidate; never let a Map swap their results.
function callIds(calls) {
  const used = new Set(), byCall = new WeakMap(), pending = new Map();
  for (const call of calls) {
    const original = asId(call.id);
    let id = original, i = 0;
    while (used.has(id)) id = `${original.slice(0, 39)}_${hash(JSON.stringify([call.name, call.id, i++])).slice(0, 24)}`;
    used.add(id); byCall.set(call, id);
    if (!pending.has(call.id)) pending.set(call.id, []);
    pending.get(call.id).push(id);
  }
  return {
    forCall: call => byCall.get(call) ?? asId(call.id),
    forResult: id => pending.get(id)?.shift() ?? asId(id),
  };
}
const invalid = message => { throw new KiroProblem(message, 'INVALID_REQUEST'); };
const parts = content => typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
const textOf = content => parts(content).filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n\n');
const join = (...s) => s.filter(Boolean).join('\n\n');

// The same mapping applies to declarations, history, and reverse streaming lookup.
export function nameMap(declared, historical) {
  const names = [...new Set([...declared, ...historical])].sort();
  const used = new Set(names.filter(n => validName.test(n)));
  const forward = new Map();
  const reverse = new Map();
  for (const name of names) {
    if (validName.test(name)) continue;
    const text = name.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 27);
    let i = 0, alias;
    do { alias = `dsh_${text}_${hash(JSON.stringify([name, i++])).slice(0, 28)}`; } while (used.has(alias));
    used.add(alias); forward.set(name, alias);
  }
  // Include historical names too: a model may still reference a tool that was
  // declared in an earlier turn. Unknown names pass through and are rejected by
  // the host tool layer as UNKNOWN_TOOL instead of failing the whole stream.
  for (const name of [...new Set([...declared, ...historical])]) reverse.set(forward.get(name) ?? name, name);
  return { toWire: name => forward.get(name) ?? name, reverse };
}

function addImage(message, part, row) {
  const type = /^(?:image\/)(png|jpeg|webp|gif)$/.exec(part.source?.media_type)?.[1];
  const bytes = part.source?.data;
  if (!row.inputModalities.includes('image') || !type || part.source?.type !== 'base64' || typeof bytes !== 'string' || bytes.length > 5_000_000) invalid('Kiro 无法发送此图片。');
  (message.images ??= []).push({ format: type, source: { bytes } });
}

function assistantMessage(blocks, names, ids) {
  const toolUses = [];
  for (const p of blocks) if (p?.type === 'tool_use') {
    if (typeof p.name !== 'string' || typeof p.id !== 'string') invalid('Kiro 工具历史缺少调用标识。');
    toolUses.push({ name: names.toWire(p.name), toolUseId: ids.forCall(p), input: object(p.input) ? p.input : {} });
  }
  const reasoningContent = reasoningContentOf(blocks);
  return { content: textOf(blocks), ...(toolUses.length ? { toolUses } : {}), ...(reasoningContent ? { reasoningContent } : {}) };
}

// CLI 3.14 replays only signed/redacted reasoning for the matching model; unsigned
// thinking is dropped. Anthropic Messages history carries thinking+signature or
// redacted_thinking blocks after pi-ai replay projection.
function reasoningContentOf(blocks) {
  for (const p of blocks) {
    if (p?.type === 'thinking' && typeof p.thinking === 'string' && typeof p.signature === 'string' && p.signature.trim()) {
      return { reasoningText: { text: p.thinking, signature: p.signature } };
    }
    if (p?.type === 'redacted_thinking' && typeof p.data === 'string' && p.data) {
      return { redactedContent: p.data };
    }
  }
  return undefined;
}

// Keep the original history intact. For a single result too large for the wire,
// identify the omission rather than presenting a cut-off log as a complete result.
const RESULT_LIMIT = 249_900;
function resultText(text) {
  if (text.length <= RESULT_LIMIT) return text || '(no text output)';
  const note = '\n[… middle of tool output omitted: Kiro per-result length limit …]\n';
  const head = Math.floor((RESULT_LIMIT - note.length) / 2);
  const tail = RESULT_LIMIT - note.length - head;
  return text.slice(0, head).replace(/[\uD800-\uDBFF]$/, '') + note + text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '');
}

function userMessage(blocks, row, ids) {
  const u = { content: textOf(blocks), modelId: row.id, origin: 'AI_EDITOR' };
  const results = [];
  for (const p of blocks) {
    if (p?.type === 'image') addImage(u, p, row);
    if (p?.type !== 'tool_result') continue;
    if (typeof p.tool_use_id !== 'string') invalid('Kiro 工具结果缺少调用标识。');
    for (const c of parts(p.content)) if (c?.type === 'image') addImage(u, c, row);
    const text = textOf(p.content);
    results.push({ toolUseId: ids.forResult(p.tool_use_id), status: p.is_error ? 'error' : 'success', content: [{ text: resultText(text) }] });
  }
  if (results.length) u.userInputMessageContext = { toolResults: results };
  return u;
}

function historyOf(messages, row, names) {
  const history = [];
  const calls = messages.flatMap(m => parts(m?.content).filter(b => b?.type === 'tool_use'));
  const ids = callIds(calls);

  for (const m of messages) {
    const blocks = parts(m?.content);
    if (m?.role !== 'assistant' && m?.role !== 'user') invalid('Kiro 消息角色无效。');
    const role = m.role === 'assistant' ? 'assistantResponseMessage' : 'userInputMessage';
    const data = m.role === 'assistant' ? assistantMessage(blocks, names, ids) : userMessage(blocks, row, ids);
    if (m.role === 'assistant' && !data.content && !data.toolUses?.length) continue;
    const previous = history.at(-1)?.[role];
    if (!previous) { history.push({ [role]: data }); continue; }
    previous.content = join(previous.content, data.content);
    if (data.toolUses) previous.toolUses = [...(previous.toolUses ?? []), ...data.toolUses];
    if (data.reasoningContent && !previous.reasoningContent) previous.reasoningContent = data.reasoningContent;
    if (data.images) previous.images = [...(previous.images ?? []), ...data.images];
    if (data.userInputMessageContext) previous.userInputMessageContext = { toolResults: [...(previous.userInputMessageContext?.toolResults ?? []), ...data.userInputMessageContext.toolResults] };
  }
  if (!history[0]?.userInputMessage || !history.at(-1)?.userInputMessage) invalid('Kiro 会话须以用户消息开始，并以用户消息或工具结果结束。');
  let previousCalls = [];
  for (const entry of history) {
    if (entry.assistantResponseMessage) { previousCalls = entry.assistantResponseMessage.toolUses ?? []; continue; }
    const u = entry.userInputMessage;
    const prior = new Map((u.userInputMessageContext?.toolResults ?? []).map(r => [r.toolUseId, r]));
    const results = previousCalls.map(c => prior.get(c.toolUseId) ?? { toolUseId: c.toolUseId, status: 'error', content: [{ text: 'No result was recorded for this tool call.' }] });
    if (results.length) u.userInputMessageContext = { toolResults: results }; else delete u.userInputMessageContext;
    if (!u.content && !results.length && !u.images?.length) u.content = 'Continue.';
    previousCalls = [];
  }
  return history;
}

function toolSpecification(name, t) {
  const source = object(t?.input_schema) ? t.input_schema : {};
  // Basic CLI schema cleanup for DSH's restricted JSON-schema subset: drop root
  // annotations the runtime rejects and keep an object-rooted schema.
  const schema = {};
  for (const [key, value] of Object.entries(source)) {
    if (['title', 'default', 'examples', '$id', '$schema'].includes(key)) continue;
    schema[key] = value;
  }
  if (!schema.type) schema.type = 'object';
  if (!object(schema.properties)) schema.properties = {};
  if (schema.required === null || schema.required === undefined) delete schema.required;
  else if (!Array.isArray(schema.required)) delete schema.required;
  if (!('$ref' in schema) && !JSON.stringify(source).includes('"$ref"')) { delete schema.$defs; delete schema.definitions; }
  return { toolSpecification: { name, description: t?.description || name, inputSchema: { json: schema } } };
}

export function directWire(req, row, { effort, maxTokens, summary, sessionId } = {}) {
  if (!object(req) || req.model !== row.id || !Array.isArray(req.messages)) invalid('Kiro 收到无效的模型请求。');
  const tools = new Map((Array.isArray(req.tools) ? req.tools : []).filter(t => typeof t?.name === 'string' && t.name && (!t.type || t.type === 'custom')).map(t => [t.name, t]));
  const historyNames = req.messages.flatMap(m => parts(m?.content).filter(b => b?.type === 'tool_use' && typeof b.name === 'string').map(b => b.name));
  const names = nameMap([...tools.keys()], historyNames);
  const turns = historyOf(req.messages, row, names);
  turns[0].userInputMessage.content = join(textOf(req.system), turns[0].userInputMessage.content);
  const currentMessage = turns.pop();
  const specifications = [...new Set([...tools.keys(), ...historyNames])].map(n => toolSpecification(names.toWire(n), tools.get(n)));
  if (specifications.length) (currentMessage.userInputMessage.userInputMessageContext ??= {}).tools = specifications;
  const conversationId = conversationIdFor(sessionId);
  const wire = { conversationState: { chatTriggerType: 'MANUAL', agentTaskType: 'vibe', conversationId, rootConversationId: conversationId,
    currentMessage, ...(turns.length ? { history: turns } : {}) } };
  if (effort !== undefined) {
    const adaptiveOutput = row.effortField === 'output_config' && row.adaptive === true;
    if (!(adaptiveOutput || row.effortField === 'reasoning') || !row.efforts.includes(effort)) invalid('Kiro 未发布这个模型的所选思考档位。');
    wire.additionalModelRequestFields = { ...(adaptiveOutput ? { thinking: { type: 'adaptive' } } : {}), [row.effortField]: { effort } };
  }
  if (summary !== undefined) {
    if (!row.reasoningSummaries?.includes(summary)) throw new KiroProblem('该 Kiro 模型未公开所选推理摘要选项。', 'UNSUPPORTED_OPTION');
    const fields = wire.additionalModelRequestFields ??= {};
    (fields.reasoning ??= {}).summary = summary;
  }
  if (maxTokens !== undefined) {
    const range = row.maxTokenRange;
    if (!range) throw new KiroProblem('该 Kiro 模型未公开可调的输出长度上限。', 'UNSUPPORTED_OPTION');
    if (!Number.isSafeInteger(maxTokens) || maxTokens < range.min || maxTokens > range.max) invalid(`Kiro 输出长度上限须在 ${range.min}–${range.max} 之间。`);
    (wire.additionalModelRequestFields ??= {}).max_tokens = maxTokens;
  }
  // CLI 3.14 estimates request bytes against a 31MB threshold and treats an
  // oversized conversation as context overflow (allowing compaction).
  if (Buffer.byteLength(JSON.stringify(wire)) > 31_000_000) throw new KiroProblem('Kiro 请求超过 31 MB。', 'CONTEXT_WINDOW_EXCEEDED');
  return { wire, names };
}

function responsesInputItems(entry) {
  const items = [];
  if (entry?.userInputMessage) {
    const u = entry.userInputMessage;
    for (const result of u.userInputMessageContext?.toolResults ?? []) {
      items.push({ type: 'function_call_output', call_id: result.toolUseId,
        output: (result.content ?? []).map(part => typeof part?.text === 'string' ? part.text : '').join('\n') });
    }
    const parts = [];
    if (typeof u.content === 'string' && u.content) parts.push({ type: 'input_text', text: u.content });
    for (const image of u.images ?? []) {
      if (image?.source?.bytes) parts.push({ type: 'input_image', image_url: `data:image/${String(image.format).toLowerCase()};base64,${image.source.bytes}` });
    }
    if (parts.length === 1 && parts[0].type === 'input_text') items.push({ role: 'user', content: parts[0].text });
    else if (parts.length) items.push({ role: 'user', content: parts });
  }
  if (entry?.assistantResponseMessage) {
    const a = entry.assistantResponseMessage;
    if (a.reasoningContent) {
      const content = a.reasoningContent;
      let encrypted;
      if (content.reasoningText && typeof content.reasoningText.text === 'string' && typeof content.reasoningText.signature === 'string'
        && content.reasoningText.signature.trim()) {
        encrypted = JSON.stringify({ reasoningText: { text: content.reasoningText.text, signature: content.reasoningText.signature } });
      } else if (typeof content.redactedContent === 'string' && content.redactedContent) {
        encrypted = JSON.stringify({ redactedContent: content.redactedContent });
      }
      if (encrypted) items.push({ type: 'reasoning', summary: [], encrypted_content: encrypted });
    }
    if (typeof a.content === 'string' && a.content) items.push({ role: 'assistant', content: a.content });
    for (const call of a.toolUses ?? []) {
      items.push({ type: 'function_call', call_id: call.toolUseId, name: call.name,
        arguments: typeof call.input === 'string' ? call.input : JSON.stringify(call.input ?? {}) });
    }
  }
  return items;
}

// Kiro CLI 3.14 CreateResponse request: legacy conversationState converted to
// Responses-style input/tools/reasoning/metadata by the same mapping as CLI.
export function responsesBodyFromWire(wire, rowId, { profileArn, agentMode = 'vibe', origin = 'AI_EDITOR' } = {}) {
  const state = wire?.conversationState;
  if (!object(state) || typeof rowId !== 'string') invalid('Kiro 收到无效的模型请求。');
  const input = [];
  for (const entry of state.history ?? []) input.push(...responsesInputItems(entry));
  if (state.currentMessage) input.push(...responsesInputItems(state.currentMessage));
  if (!input.length) invalid('Kiro 收到无效的模型请求。');
  const specs = state.currentMessage?.userInputMessage?.userInputMessageContext?.tools;
  const tools = (Array.isArray(specs) ? specs : []).flatMap(row => {
    const spec = row?.toolSpecification;
    if (!object(spec) || typeof spec.name !== 'string' || !spec.name) return [];
    return [{ type: 'function', name: spec.name, description: typeof spec.description === 'string' ? spec.description : spec.name,
      parameters: spec.inputSchema?.json ?? { type: 'object', properties: {} } }];
  });
  const fields = wire.additionalModelRequestFields ?? {};
  const reasoning = {};
  if (typeof fields.thinking?.type === 'string') reasoning.type = fields.thinking.type;
  const effort = fields.output_config?.effort ?? fields.reasoning?.effort;
  if (typeof effort === 'string') reasoning.effort = effort;
  const summary = fields.reasoning?.summary;
  if (typeof summary === 'string') reasoning.summary = summary;
  const metadata = { 'kiro:agent_mode': agentMode, 'kiro:mode_identifier': agentMode };
  if (typeof state.conversationId === 'string') metadata['kiro:conversation_id'] = state.conversationId;
  if (typeof state.rootConversationId === 'string') metadata['kiro:root_conversation_id'] = state.rootConversationId;
  return {
    model: rowId, input, stream: true, origin,
    ...(profileArn ? { profileArn } : {}),
    ...(tools.length ? { tools } : {}),
    metadata,
    ...(Object.keys(reasoning).length ? { reasoning } : {}),
    ...(fields.max_tokens !== undefined ? { max_output_tokens: fields.max_tokens } : {}),
  };
}
