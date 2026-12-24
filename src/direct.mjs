import piCore from '@deepseek-ai/dsh-llm-pi-ai/package.json' with { type: 'json' };
import { KiroProblem } from './cli.mjs';
import { openDirectStream, openResponsesStream } from './direct-http.mjs';
import { directWire, responsesBodyFromWire } from './direct-wire.mjs';
import { decodeResponsesEvents, messagesResponse } from './direct-stream.mjs';
import { REASONING_EFFORTS } from './remote.mjs';

const sdkOrigin = 'https://dsh-kiro-adapter.invalid';
const levels = ['off', 'minimal', ...REASONING_EFFORTS];

export function directFetch({ row, credential, refreshCredential, tuning, fetcher, onFailure }) {
  return async (input, init) => {
    try {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin !== sdkOrigin || url.pathname !== '/v1/messages' || request.method !== 'POST') throw new KiroProblem('Kiro SDK 请求格式错误。', 'INVALID_REQUEST');
      const { wire, names } = directWire(await request.json(), row, tuning);
      const cancel = new AbortController();
      const signal = AbortSignal.any([request.signal, cancel.signal]);
      async function open(resolved) {
        try {
          const responsesBody = responsesBodyFromWire(wire, row.id, { profileArn: resolved.auth?.profileArn });
          const body = await openResponsesStream({ ...resolved, body: responsesBody, signal, fetcher });
          return messagesResponse(body, row, names.reverse, { onFailure, signal, cancel: () => cancel.abort(), decode: decodeResponsesEvents });
        } catch (error) {
          // Accounts without the CreateResponse route keep working through the legacy event stream.
          if (!(error instanceof KiroProblem && [404, 405, 501].includes(error.status))) throw error;
          const body = await openDirectStream({ ...resolved, wire, signal, fetcher });
          return messagesResponse(body, row, names.reverse, { onFailure, signal, cancel: () => cancel.abort() });
        }
      }
      let resolved = await credential(signal);
      try {
        return await open(resolved);
      } catch (error) {
        // CLI refreshes an expired OAuth token and retries the same request once on HTTP 401.
        if (!(error instanceof KiroProblem && error.code === 'AUTH' && error.status === 401 && refreshCredential && !signal.aborted)) throw error;
        resolved = await refreshCredential(signal);
        return await open(resolved);
      }
    } catch (error) {
      if (error instanceof KiroProblem) onFailure?.(error);
      throw error;
    }
  };
}

export function directProfile(row, route, retryPolicy, tuning = {}) {
  const model = { id: row.id, name: row.name, api: 'anthropic-messages', provider: route, baseUrl: sdkOrigin,
    input: row.inputModalities, output: ['text'], contextWindow: tuning.contextWindow ?? row.contextWindow, maxTokens: row.maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: row.efforts.length > 0,
    // In pi-ai an absent/undefined 'off' is selectable; omitting Kiro fields means provider default, not off.
    thinkingLevelMap: Object.fromEntries(levels.map(level => [level, row.efforts.includes(level) ? level : null])),
    // Kiro's bridge emits unsigned thinking. Keep it typed in the local Messages
    // request so directWire drops it rather than forwarding it as assistant text.
    compat: { allowEmptySignature: true, ...(row.efforts.length ? { forceAdaptiveThinking: true } : {}) },
  };
  const profile = { baseURL: sdkOrigin, provider: route, displayName: 'Kiro Provider', models: [model], modelErrors: new Map(), configuredMaxTokens: new Map(),
    streamIdleTimeoutMs: tuning.streamIdleTimeoutMs ?? 300_000, maxRequestImageBytes: tuning.maxRequestImageBytes ?? 10_000_000,
    requestImagePixelBudget: 4_000_000, maxImageBytes: 3_750_000,
    maxRequestImages: 50, imageOffloadCountQuantum: 10, requestImageBudgetCount: 20, retryPolicy };
  if (piCore.version === '0.2.2-rc.1') {
    // rc.1 takes a static raw-byte cap. Reserve the same base64 share modern pi-ai computes itself.
    const requestImageMaxBytes = Math.min(profile.maxImageBytes, Math.floor(profile.maxRequestImageBytes / profile.requestImageBudgetCount / 4) * 3);
    if (!Number.isSafeInteger(requestImageMaxBytes) || requestImageMaxBytes < 1) throw new KiroProblem('Kiro 图片预算无效。', 'INVALID_CONFIG');
    profile.requestImageMaxBytes = requestImageMaxBytes;
  }
  return profile;
}
