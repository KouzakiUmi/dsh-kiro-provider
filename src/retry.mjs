import { resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import { ADVANCED_BOUNDS } from './remote.mjs';

// 瞬时失败的自动重试由宿主 dsh-llm-retry 在 agent/request-error 扩展点整步执行：
// 每次重试都是全新尝试（新块累加器），客户端收到 llm/retry 事件即清空该步已显示内容，
// 因此思考/正文已流出后失败也能安全重试，不会吞掉 CoT，也不会重复块索引。
// 插件只负责广告策略与失败分类；INVALID_RESPONSE 覆盖断线残帧、损坏的工具参数与
// 无法确认的终止态，与超时/断网同属瞬时故障。未声明工具由宿主工具层按 UNKNOWN_TOOL
// 结算，不再整轮失败。
// 内容拒绝、凭据、额度、上下文超限等永久失败不在集合内；取消/ABORTED 由宿主直接放行。
export const RETRYABLE_CODES = Object.freeze(['TIMEOUT', 'TRANSPORT', 'RATE_LIMIT', 'SERVER', 'EMPTY_RESPONSE', 'INVALID_RESPONSE']);

const INITIAL_DELAY_MS = 1_000;
// Host dsh-llm-retry uses maxDelayMs both as the local exponential cap and as the
// providerRetryAfterMs acceptance ceiling. CLI 3.14 accepts Retry-After hints up to
// 300s (5min); with maxRetries <= 5 our local delays are 1/2/4/8/16s, so the cap
// never changes normal backoff, only how long a server-requested wait may be.
const MAX_DELAY_MS = 300_000;
const JITTER_RATIO = 0.2;

// 宿主策略真源：maxRetries 来自 advanced（缺省用同一默认 3），可重试码集合与分类共用。
// 退避沿用本插件既有节奏：1s 起步、封顶 30s、±20% 抖动；宿主按同一指数公式执行，
// 并尊重上游 providerRetryAfterMs。显式 0 关闭重试。
export function retryPolicyFor(maxRetries, path) {
  const budget = Number.isSafeInteger(maxRetries) && maxRetries >= 0 ? maxRetries : ADVANCED_BOUNDS.maxRetries.fallback;
  return resolveRetryPolicy({ mode: 'normal', maxRetries: budget, retryableCodes: [...RETRYABLE_CODES],
    backoff: { initialDelayMs: INITIAL_DELAY_MS, maxDelayMs: MAX_DELAY_MS, jitterRatio: JITTER_RATIO } }, path);
}
