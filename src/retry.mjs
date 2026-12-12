import { LlmError } from '@deepseek-ai/dsh-llm';
import { ADVANCED_BOUNDS } from './remote.mjs';

// 瞬时失败的自动重试：只在本次尝试尚未产出任何可见内容（正文/推理/工具输出）时重试，
// 保证消费者至多看到一条完整的尝试流。内容拒绝、凭据、额度、上下文超限等永久失败不重试。
// INVALID_RESPONSE 覆盖断线残帧、损坏的工具参数、未声明工具与无法确认的终止态：
// 在首个内容块前它们与超时/断网同属瞬时故障，整批丢弃重发即可。
export const RETRYABLE_CODES = Object.freeze(['TIMEOUT', 'TRANSPORT', 'RATE_LIMIT', 'SERVER', 'EMPTY_RESPONSE', 'INVALID_RESPONSE']);

const INITIAL_DELAY_MS = 1_000;
const RATE_LIMIT_INITIAL_DELAY_MS = 5_000;
const MAX_DELAY_MS = 30_000;
const JITTER_RATIO = 0.2;

// 指数退避 + 抖动；限流从更长档位起步。上游给出 Retry-After 时尊重它（封顶）。
export function retryDelayMs(attempt, failure, random = Math.random) {
  const after = failure?.providerRetryAfterMs;
  if (Number.isFinite(after) && after > 0) return Math.min(Math.round(after), MAX_DELAY_MS);
  const initial = failure?.code === 'RATE_LIMIT' ? RATE_LIMIT_INITIAL_DELAY_MS : INITIAL_DELAY_MS;
  const exponential = Math.min(initial * 2 ** Math.max(0, attempt - 1), MAX_DELAY_MS);
  return Math.round(Math.min(exponential * (1 - JITTER_RATIO + 2 * JITTER_RATIO * random()), MAX_DELAY_MS));
}

function cancellableDelay(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(true); }, ms);
    timer.unref?.();
    function onAbort() { clearTimeout(timer); resolve(false); }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const failureOf = error => error?.failure ?? error;

// 比宿主 isVisibleChunk 更严格：工具调用块对读者不算“可见内容”，但消费者的块累加器
// 不会因插件内重试而重置，丢弃已发出的 block-start/delta 再重发会造成重复块索引。
// 因此任何内容块（含空文本块与工具调用）一旦发出，本次尝试就不再重试。
const producedOutput = chunk => chunk?.type === 'block-start' || chunk?.type === 'block-end'
  || chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta' || chunk?.type === 'tool-call-delta';

// run() 必须是可重入的流工厂：每次尝试构造全新的上游请求。首个可见 chunk 之前缓冲
// 不可见 chunk，可重试失败时整批丢弃重发，消费者无感知；可见内容出现后直接透传，
// 其后的失败原样保留（已显示的部分输出不能收回）。maxRetries=0 时完全透传。
// 缺省与配置真源一致：调用方漏传 advanced.maxRetries 时兜底仍生效，显式 0 才关闭。
export async function* withAutoRetry(run, { signal, maxRetries = ADVANCED_BOUNDS.maxRetries.fallback, random = Math.random, delay = cancellableDelay } = {}) {
  if (!Number.isSafeInteger(maxRetries) || maxRetries <= 0) { yield* run(); return; }
  for (let attempt = 1; ; attempt++) {
    const buffered = [];
    let emitted = false;
    let failed;
    let thrown;
    try {
      for await (const chunk of run()) {
        if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') { failed = chunk; break; }
        if (emitted) { yield chunk; continue; }
        buffered.push(chunk);
        if (producedOutput(chunk)) {
          emitted = true;
          for (const held of buffered) yield held;
          buffered.length = 0;
        }
      }
    } catch (error) { thrown = error; }
    if (!failed && !thrown) { for (const held of buffered) yield held; return; }
    const failure = failed ? failed.reason.failure : failureOf(thrown);
    const retryable = !emitted && attempt <= maxRetries && !signal?.aborted
      && failure?.code !== 'ABORTED' && RETRYABLE_CODES.includes(failure?.code);
    if (!retryable) {
      for (const held of buffered) yield held;
      if (failed) yield failed; else throw thrown;
      return;
    }
    if (!await delay(retryDelayMs(attempt, failure, random), signal)) throw new LlmError('Kiro 请求已取消。', 'ABORTED');
  }
}
