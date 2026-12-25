# Changelog

## 0.1.19 · 2026-12-25

- 宿主兼容声明改为最低 DSH `0.2.2-rc.1`、无版本上限；同步锁文件及 Core peer 已发行的预发行版本组，补齐 0.4.0-alpha.1 的 Cordis/Schemastery peer。回归验证以宿主的图片尺寸与预算契约为准。

## 0.1.18 · 2026-12-24

- 并入 0.1.17 的 DSH `0.3.0-rc.1`/`0.3.0-rc.2` peer 声明。

- 对齐本机 Kiro CLI 3.14.0 的等待与限流行为：直连模型请求等待响应头超时从 35s 改为 300s（CLI 的 `KIRO_CONVERSE_REQUEST_TIMEOUT_MS` 默认 5 分钟）；不再在服务端稍慢时于 35s 中止并反复重试。
- 直连 HTTP 拒绝与流错误帧保留服务端等待提示：解析 `x-amzn-kiro-ratelimit-retry-after`（毫秒）、错误体 `retryAfterMilliseconds`（毫秒）、`retry-after`（秒或 HTTP 日期），封顶 300s（CLI 同等上限）；`KiroProblem` 附加 `status` / `retryAfterMs`，直连失败块向宿主携带 `status` / `providerRetryAfterMs`，不再在约 7 秒内以 1/2/4s 退避耗尽限流重试。
- 宿主重试策略 `maxDelayMs` 从 30s 提升到 300s：`dsh-llm-retry` 在 normal 模式下对超过 `maxDelayMs` 的 `providerRetryAfterMs` 放弃重试；`maxRetries` 上限 5 时本地指数退避仍为 1/2/4/8/16s，不改变普通故障的重试节奏；缺省 `maxRetries` 仍为 3。
- 未声明工具不再中断整轮：流里出现当前请求未声明的 toolUse 时按名称透传给宿主工具层，由 DSH 按 `UNKNOWN_TOOL` 结算该次调用（CLI 也由工具层处理）；历史工具名也加入反向别名表，避免旧工具在后续回合失效。仅无效/缺失工具名或调用标识仍判 `INVALID_RESPONSE`。
- 复用 DSH 会话身份：直连请求从宿主 `options.sessionId` 派生稳定的 `conversationId` 与 `rootConversationId`（无会话标识时仍随机），不再每个步骤/重试生成全新会话 ID。
- 直连模型调用对齐 CLI 3.14.0 主路径：默认改用 `CreateResponse`（`POST /v1/responses`，SSE），请求将消息历史转换为 Responses 风格 `input`（含 `function_call`/`function_call_output`/`input_image`）、`tools`、`reasoning`、`max_output_tokens` 与 `metadata`（agent mode、conversation/root id），并携带 `x-amzn-kiro-origin: AI_EDITOR`、`x-amzn-kiro-profile`、`x-amzn-codewhisperer-optout` 等头；路由不存在（404/405/501）时回退旧 `GenerateAssistantResponse` 事件流。
- 新增 CreateResponse SSE 解码：文本/推理增量、拒绝增量、函数调用参数累积与终止事件、`response.incomplete`（`MAX_TOKENS`/`CONTENT_FILTERED`）、`kiro:context_usage_percentage` 用量、keepalive 忽略与 `error`/`response.failed` 错误分类（429/413/402/403/503 等，保留 retryAfterMilliseconds），并统一映射到现有 Messages 流。
- 对齐 CLI 超时与鉴权/体积策略：默认 `streamIdleTimeoutMs` 180s→300s；直连请求体积上限 16MB→31MB，超限按 `CONTEXT_WINDOW_EXCEEDED` 交给宿主压缩；OAuth 运行调用遇到 HTTP 401 时强制刷新一次令牌并重放同一请求（对应 CLI `auth_expiry_retry`）。
- 对齐推理历史回放：GAR 的 `reasoningContentEvent` 支持 `signature` 与 `redactedContent`，SSE 输出 `signature_delta` / `redacted_thinking` 进入 pi-ai replayState；CreateResponse 解码 `response.output_item.done` 的 `encrypted_content` 回放信封（`reasoningText` 签名或 `redactedContent`）；请求侧把带签名/redacted 的 thinking 块回放到 GAR `reasoningContent` 与 CreateResponse `reasoning`/`encrypted_content` 项，未签名推理按 CLI 规则丢弃。
- 工具 schema 对齐 CLI 的基础清洗：去掉 DSH schema 根部的 `title/default/examples/$id/$schema`，无 `$ref` 时去掉 `$defs/definitions`，保持 object 根与 `required` 类型有效。
- 依据：CLI 3.14.0 运行时读取相同限流头/字段并按 300s 封顶等待，重试基础 3 次（进度奖励最多到 6 次），响应头等待 300s、连接 30000ms、流空闲 300s；本机 DSH 会话（0.1.16 之后）共记录 43 次 kiro-native 重试，全部未带 `providerRetryAfterMs`（33 次 TIMEOUT、7 次 INVALID_RESPONSE、3 次 RATE_LIMIT）。尚未对齐：`GetFeatureConfiguration` 特征开关（改用路由尝试回退）、完整工具 schema 组合折叠/引用重定位、目录投影扩展字段、控制面 Smithy 重试、gov/iso 区域与企业 gateway/attestation、CLI 计量帧消费；请求 origin/User-Agent 保持插件自身标识（`AI_EDITOR`、`dsh-kiro-provider/<ver>`）；DSH 文件附件投影为文本，无原始文档上传。门禁 187 项（186 通过 + 1 Windows 跳过）。

## 0.1.17 · 2026-12-14

- 为 DSH Core peer 显式增加 `0.3.0-rc.2`，保留 RC1 及既有版本支持；不改动登录、凭据或模型请求。


## 0.1.16

- 修复「思考结束后报错、CoT 整段被吞」：实证会话（12-13 turn82）推理与正文已完整流出后出现未声明工具调用，插件内重试因「任何内容块发出后不再重试」而放弃，整轮以硬错误终止；宿主把失败尝试记为 log-only，UI 不显示任何已生成内容。
- 架构修正：撤销 0.1.12 引入的插件内 withAutoRetry，改为广告真实 `providerRetryPolicy`，由宿主 `dsh-llm-retry`（dsh-base 默认启用，本轮已在运行 profile 实证激活）在 `agent/request-error` 扩展点**整步重试**。每次重试都是全新尝试（新块累加器），客户端收到 `llm/retry` 事件即清空该步投影后重新生成——内容已流出后重试是宿主官方支持路径，0.1.12「发出内容后不可重试」的前提不成立。
- `retry.mjs` 重写为策略真源 `retryPolicyFor`：normal 模式、六码集合（TIMEOUT/TRANSPORT/RATE_LIMIT/SERVER/EMPTY_RESPONSE/INVALID_RESPONSE）、退避 1s 起步/封顶 30s/±20% 抖动，尊重上游 providerRetryAfterMs；缺省 maxRetries 3，显式 0 关闭。
- 修复高级设置保存不透传 `maxRetries` 的缺口（0.1.14 起遗漏）；maxRetries 变化时经 `registration.replace([kiro-native])` 重注册，宿主注册时捕获的策略即时刷新（宿主不读取 adapter 返回对象上的 retryPolicy 字段）。
- 0.1.15 的失败分类修复全部保留：INVALID_RESPONSE 统一覆盖残帧/坏工具参数/未声明工具/未知终止态，Smithy internalServerException/serviceUnavailable 归 SERVER，pi-ai SDK 自身 TIMEOUT 分类不再丢失。
- 门禁 172 项（171 通过 + 1 Windows 跳过）；retry 测试重写为 10 项（策略真源、失败单次面出交宿主重发、推理已流出+未声明工具→前缀完整+可重试 finish、注册链路 maxRetries 5→0 即时刷新等）。

## 0.1.15

- 补齐自动重试兜底的五个缺口，覆盖「无效工具调用 / 超时 / 断线」直接终止本轮的场景：
  - 断线残帧、非法 JSON、损坏的工具参数、未声明的工具调用与无法确认的终止态，原先归为不可重试的 `MALFORMED_RESPONSE`/`INVALID_RESPONSE`；现统一归 `INVALID_RESPONSE` 并纳入可重试集合（仍只在首个内容块发出前重试，已显示内容后不重试）。
  - Smithy 事件流内的 `internalServerException`/`serviceUnavailableError` 服务端错误帧原先降级为通用拒绝；现与 HTTP 5xx 一样归 `SERVER` 可重试。
  - 直连传输层未捕获到失败时，保留 pi-ai SDK 自身的错误分类（如流空闲超时已是 `TIMEOUT`），不再丢失可重试码。
  - `withAutoRetry` 缺省 `maxRetries` 从 0（静默关闭）改为与 `ADVANCED_BOUNDS` 一致的默认 3；显式 0 才关闭。
- 说明：报障会话中 12-02～12-05 的 kiro-native 超时/断线均发生在 0.1.12（12-11 引入重试）之前，当时确无重试；本版本进一步保证引入重试后仍会漏掉的瞬时故障也被兜底。新增 7 项回归（残帧/坏工具参数可重试、Smithy 服务端帧分类、缺省预算、直连断流与未声明工具集成重试、SDK 自分类保留）。

## 0.1.14

- 为 DSH `0.3.0-alpha.1` 补全宿主包的 peer 范围，保留 0.2.x 原有支持与开发依赖锁定；宿主通过版本检查后，包解析器仍须独立满足这些 peer 声明。尚未在实机宿主验证。

## 0.1.13

- 声明支持 DSH `0.3.0-alpha.1`：`engines.dsh` 追加 `>=0.3.0-alpha.1 <0.3.1-0`，原有 `0.2.2-rc.1` 与 `^0.2.3-alpha.3` 声明不变。插件只使用 `ctx.llm`、`ctx.credentials`、`dsh-home-paths`、`dsh-typert-protocol` 等未在 `0.2.3-alpha.4 → 0.3.0-alpha.1` 指南中改名的接口。

## 0.1.12

- 新增模型调用自动重试：超时、网络错误、限流、服务端错误与空响应等瞬时失败，在本次尝试尚未产出任何内容块（正文/推理/工具调用）时自动指数退避重试，默认最多 3 次，可在「高级设置」调整 0–5 次（0 关闭）。内容拒绝、凭据错误、额度耗尽、上下文超限等永久失败不重试；取消立即生效。重试在插件内执行，不依赖宿主可选的 llm-retry 插件；宿主 step 级重试策略保持关闭以避免叠加。
- 重试判定比宿主 `isVisibleChunk` 更严格：工具调用块对读者不算「可见内容」，但消费者的块累加器不会因插件内重试而重置，因此任何内容块一旦发出，本次尝试不再重试，避免重复块索引。限流退避从 5 秒起步并尊重上游 `providerRetryAfterMs`（封顶 30 秒），其余瞬时失败从 1 秒起步、±20% 抖动。

## 0.1.11

- 直连模式现在把服务端的上下文超限拒绝正确识别为「请求超过 Kiro 模型的上下文窗口」。实测 `generateAssistantResponse` 在超长输入时返回 HTTP 400，响应体为 `{"reason":"CONTENT_LENGTH_EXCEEDS_THRESHOLD","message":"Input content length exceeds threshold."}`，旧版正则只识别 `context window exceeded`/`input is too long`，会把它降级成通用「直连请求被拒绝（HTTP 400）」；现同时覆盖该 reason/message 与 Smithy `PromptTooLong`，无关 400 仍按通用拒绝处理。
- 基于官方 CLI 3.10.0 发行件与真实账号后端做了一轮直连对照（无模拟凭据）：目录接口返回的 24 个模型在思考档位（adaptive `output_config` 与 `reasoning` 两路）、`creditRate`、图片模态、可调输出上限、Ergo 推理摘要与按模型区分的上下文窗口（256K/1M）上解析一致；`Get-Usage-Limits` 的 precision 读数、独立 bonus/trial 分项、overage 开关与账期重置投影正确；Smithy 事件流的 `assistantResponseEvent`、`reasoningContentEvent`（含被忽略的签名帧）、`toolUseEvent`（id 与 input 分片）、`metadataEvent`（大写 `END_TURN`/`TOOL_USE`）、`contextUsageEvent` 端到端可解码，`meteringEvent` 计费帧不进入会话或上报。

## 0.1.10

- 修复缓存的账户隔离：无稳定登录命名空间的 API Key、手动会话和 CLI 目录不再跨重启复用；旧版按配置保存的此类快照在启动迁移时删除，仅保留 OAuth 登录命名空间快照；无法识别的状态文件版本一律不覆盖。
- 修复工具调用 ID 经宿主规范化后冲突时结果错配的问题。在 SDK 规范化前按原始 ID 成对改写 DSH 的调用与结果，相同或截断后相同的 ID 确定性去重，跨回合结果不会误配；真实 SDK 链路下结果顺序颠倒也能正确配对。
- CLI/ACP 现在识别 `current_mode_update`，按会话跟踪（replay 不计入）；离开 DSH 限制模式会在发送提示词前终止。推理超时改为随流活动重置，进程关闭等待有上限。OAuth 凭据提交挂起也受登录总时限约束，不再向浏览器误报成功；保存失败（包括 falsy 错误值）会正确返回失败。
- 修复检测连接与额度刷新交错时丢弃后者结果的问题；上下文药丸随模型目录通知重读设置，保存与重读并发时不再永久禁用或闪烁，并将等于原生窗口的已存档位显示为默认档。控制面响应体超时不再误报为无效目录，读取中取消正确报告 ABORTED。
- managed 模式状态不再返回本机绝对登录目录路径，改用 `managedHomeConfigured` 标记；设置页以固定相对路径指引配置 `KIRO_HOME`。

## 0.1.9

- 修复 Amazon Ergo 在 Kiro 直连的思考深度选择：除 `enum` 外，也识别目录声明的锚定字面选项（`pattern`），不按型号猜档位。会话选择和每模型默认都按原协议发送 `reasoning.effort`，不再把「不发送」当成「不思考」。
- 对明确声明 `reasoning.summary` 的直连模型，可在「默认设置」选择推理摘要偏好。未指定则交给 Kiro；不增加未公布的输出上限，不改变 CLI/ACP 档位协商。升级后点一次「刷新模型」即可更新旧目录，无需清数据或重新登录。

## 0.1.8

- 修正重启后浏览器登录看起来已失效的问题。凭据服务尚未加载完成时被误判为已登出，且凭据首次加载不发更新事件，导致假登出一直持续、需要重新登录。现在区分「凭据服务未就绪」与「确实没有登录」：读不到凭据时不再当作登出，也不失效已保存的额度快照，并在凭据服务就绪后自动重新解析登录命名空间。
- 登录数据本身一直保存在 DSH 凭据中，无需重新登录；冷启动在首次读到凭据前可能短暂显示未连接，随后自动恢复。

## 0.1.7

- 修正普通直连积分行的套餐读数：试用或赠送已使用、甚至已过期，不再让正常的月度已用量变成 `—`。各项分别展示，不相加、不相减。
- 保留缺值、不可拆分的加购和超额提示；不从旧缓存反推余额。升级后刷新额度即可，无需重新登录。

## 0.1.6

- 主线与 DSH `0.2.2-rc.1` 手机宿主使用同一个 npm 包。按宿主接口转换图片预算，保留各自原生的用量字段；发布前用两套依赖分别加载相同的压缩包验证。不再另发 `-mobile` 构建。
- 额度读取保留未知值、明确零与未拆分的周期总额；不把多个资源、赠送、加购与超额相加，不把试用到期当成账期重置。设置页和会话药丸共用同一状态，缓存/失败标记分开。
- 目录读取与额度采集解耦。直连手动/定时采集合并，实际失败退避；CLI 登录连接只在明确操作且 ACP 声明能力时查账户用量。无交互 Key 不会换身份查余额。
- 切换连接、退出登录或切换会话后丢弃旧读数和迟到响应。修复设置页生命周期、手动查询反馈及模型后继提示。
- 对齐官方 CLI V3 选模和用量语义；直连拆分原生窗口与 DSH 预算，修复流终止与 token 计数。验证范围及已知差异见 [审查说明](docs/cli-review.md)。

## 0.1.5

- Adapted to DSH Core `0.2.3-alpha.3`: `engines.dsh` now requires `^0.2.3-alpha.3`, Node engine moved to `^24.22.3 || >=26.13.1`, `@deepseek-ai/dsh-*` peer dependencies track `^0.2.3-alpha.3`, and `@deepseek-ai/cordis` / `@deepseek-ai/schemastery` align with `~4.2.0-alpha.2` / `~3.20.0-alpha.2`.
- Updated the direct-mode `ResolvedPiAiProviderProfile` image budget fields: migrated the resolved per-image encoded cap from `requestImageMaxBytes` to `maxImageBytes`, added the new `requestImageBudgetCount` (20), and filled the missing `maxRequestImages` (50) and `imageOffloadCountQuantum` (10) defaults so `imageRequestTarget` computes finite byte budgets.
- Updated ACP/CLI transcript serialization (`promptOf`) to accumulate DSH `system-prompt` section updates, preserving section identity, replacement/retirement/reset state, and attributed/whole-prompt notices even when `replacement` is empty. Regression tests cover the direct profile, runtime `imageRequestTarget`, and registered ACP `session/prompt` dispatch.

## 0.1.4

- Fixed legacy curation hiding every surviving model when the server-side catalog shrinks. External cross-generation succession (GPT-5.6→6.x, DeepSeek 3.2→V4.x, etc.) now applies only when the successor is actually present in the account's catalog; vendor-side deprecation no longer suppresses models Kiro still serves. Same-family suppression within the catalog is unchanged.
- Widened CLI compatibility to the 2.x final line: Kiro CLI 2.37+ is accepted alongside 3.x (the V3 engine the plugin uses shipped in 2.37). Older 2.x and 1.x remain rejected.
- CLI discovery now falls back to the Windows desktop-app layout `%LOCALAPPDATA%\kiro-cli\run\chat-cli-<version>.exe` when no `kiro-cli` is on PATH, accepting the versioned kernel name in configured `cliPath` as well.
- Catalog parsing regression-covered against the observed CLI JSON shape (`model_id`/`model_name`/`rate_multiplier`).

## 0.1.3

- Fixed Kiro direct connections replaying unsigned thinking as assistant text on later turns. The current turn still displays thinking separately, and tool-result replay is unchanged.
