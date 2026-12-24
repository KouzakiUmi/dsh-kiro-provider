# Kiro Provider：CLI 对照与额度审查

**结论：账户余额、这次会话用了多少 credits、上下文用了多少 tokens，是三件不同的事。** 0.1.6 修复了会把缺值画成满额、把一个赠送分项用完报成整个账号耗尽，以及刷新模型绕过额度间隔的问题。插件是 DSH 的 Cordis Host / Web Client bundle，不是另一个 Kiro CLI，也不是 dsh-go 原生 UI 插件。

基线：[上游 v0.1.5 / 5363255](https://github.com/KouzakiUmi/dsh-kiro-provider/commit/5363255042c991f41711130ade7d0f7857f29b48)。审查提交 `87df345` 之后，主线将先前只在独立手机候选包启用的图片预算适配并入了 `0.1.6`。

## 0.1 3.14.0 运行时对照（2026-12-24，未发布）

本机已安装官方 Kiro CLI 3.14.0（`/root/.local/bin/kiro-cli`）。它的新 agent 运行时是 Node bundle（`/root/.local/share/kiro-cli/runtime/3.14.0-416638e2631f1b16/kas/node_modules/@kiro/agent/dist/server/acp-server.js`，版本 0.66.182），可直接检索。对照发现：

- **模型接口。** 主对话在服务端特征开启时走 `KiroRuntimeService.CreateResponse`（`POST /v1/responses`，Node raw HTTP，SSE 响应）；辅助调用与未开启该特征的路径仍用 `GenerateAssistantResponse`（Smithy 二进制事件流）。本机 CLI 日志中 `claude-opus-5.5` 主调用为 `CreateResponse`，`auto`/`simple-task` 辅助调用为 `GenerateAssistantResponse`。插件直连现已默认走 `CreateResponse`，路由不可用（404/405/501）时回退旧接口。
- **限流与等待提示。** CLI 解析 `x-amzn-kiro-ratelimit-retry-after`（毫秒）、错误体 `retryAfterMilliseconds`（毫秒）和 `retry-after`（秒或 HTTP 日期），封顶 300s；区分 `USER_REQUEST_RATE_EXCEEDED` / `CREDIT_CONSUMPTION_RATE_EXCEEDED`（`ClientThrottleError`）和 `INSUFFICIENT_MODEL_CAPACITY` 等模型拥堵。重试基础 3 次，按进度奖励最多 6 次；限流退避 1s 起步封顶 20s。`retryAfterHintMs` 超过 300s 时按 300s 处理。
- **超时与流恢复。** 模型请求等待响应头默认 300s（`KIRO_CONVERSE_REQUEST_TIMEOUT_MS`）、连接 30s（`KIRO_CONVERSE_CONNECTION_TIMEOUT_MS`）；流空闲告警 60s / 超时 300s。`empty_response_retry`、`truncated_response_retry`、`stream_error_retry`、`stall_reasoning_retry`、`auth_expiry_retry`、`stall_tool_continuation` 默认开启，流内最多 3 次（带进度奖励时更高）。
- **本机 DSH 证据（0.1.16 之后，`provider=kiro-native`）。** 共 43 次宿主 `llm/retry`：TIMEOUT 33（均为「等待 Kiro 响应超时。」，每次约 36s，即旧 35s headers deadline）、INVALID_RESPONSE 7（未声明工具/无效调用标识）、RATE_LIMIT 3；全部未带 `providerRetryAfterMs`。12-23 会话出现连续 3 次 TIMEOUT 后整轮失败；12-24 会话出现 429 后 1/2/4s 退避耗尽 4 次尝试失败（限流等待仅约 7s）。
- **本次插件对抗与对齐修复。** 等待响应头 35s→300s；直连 HTTP 拒绝与流错误帧/SSE 错误事件解析并封顶 Retry-After 300s，`KiroProblem` 携带 `status`/`retryAfterMs`，`dispatchDirect` 转为宿主 `LlmFailure.status`/`providerRetryAfterMs`；宿主重试策略 `maxDelayMs` 30s→300s 以接受服务端等待（`maxRetries≤5` 时本地指数退避仍为 1/2/4/8/16s）；默认流空闲超时 180s→300s、请求体积上限 16MB→31MB 并按上下文超限处理；OAuth 遇到 HTTP 401 强制刷新一次令牌并重放；默认改用 `CreateResponse` SSE 请求/响应（输入、工具、reasoning、metadata、错误分类）并保留旧事件流回退；带签名/redacted 的推理块经 `signature_delta`/`redacted_thinking`/`encrypted_content` 在 DSH replayState、GAR `reasoningContent` 与 Responses `reasoning` 项之间完整回放（未签名丢弃）；工具 schema 做根部注解清理并去除无引用 `$defs`/`definitions`。
- **仍不同（未改）。**
  - 请求标识与特征选择：CLI 主对话使用 `origin: KIRO_CLI`、会话 agent mode（如 `default-v2`）与 `KiroCLI/3.14.0` User-Agent，并按服务端 `GetFeatureConfiguration` 开关选择接口；插件保持自身客户端标识（`origin: AI_EDITOR`、`agent_mode/mode_identifier: vibe`、`dsh-kiro-provider/<ver>`），未实现特征配置查询，改为尝试 `CreateResponse` 后在 404/405/501 回退旧接口。旧事件流回退路径仍发 `x-amzn-kiro-agent-mode: vibe` 且无 origin 头。
  - 会话与历史：插件从宿主 `options.sessionId` 派生稳定的 `conversationId`/`rootConversationId`（无 sessionId 时随机），每次仍由 DSH 提供完整历史；带签名/redacted 的推理会经 pi-ai replayState 回放，未签名推理按 CLI 规则丢弃，但 CLI 的 `agentContinuationId` 与跨模型推理匹配逻辑未实现。插件会把工具调用 ID/名称规范化为 `dsh_` 前缀并截断单条工具结果到 249,900 字符；CLI 保留原始 ID 并做更完整的工具 schema 清洗（折叠根组合、重定位引用；插件仅做根部注解与无引用 `$defs` 清理）与更完整的空响应/截断/推理停滞/工具停滞流恢复。
  - 输入能力：插件直连只支持 png/jpeg/webp/gif 图片；CLI 支持文档（pdf/csv/doc(x)/xls(x)/html/txt/md 等）与图片纠偏/预算处理。
  - 控制面：模型列表与额度用同一组 `ListAvailableModels` / `GetUsageLimits` 操作且 0.1.11 已做真实账号核对；但 CLI 目录投影还包含 description/provider/status/consentStatus/refusalFallbackModels/默认思考与开关信息，插件不读取；CLI 对控制面请求内置 Smithy 重试（`ListAvailableModels` maxAttempts 3），插件依赖资源层退避。CLI 还能用 gov/iso 区域与企业 gateway/attestation，插件只支持 `us-east-1`/`eu-central-1` 和直连。另外，CreateResponse 响应中的推理 `encrypted_content`/签名不会像 CLI 那样回放，且未实现 CLI 的计量帧消费与更细的流恢复（空响应/截断/推理停滞/工具停滞独立恢复，当前依赖宿主整步重试）。
  - ACP：CLI 3.14 运行时仍注册 `_kiro/account/getUsage`，插件的 ACP 额度查询与该扩展一致；插件未覆盖 CLI 新增的其他 ACP 扩展。
  - 风险边界：上述差异中哪些会影响服务端限流桶、提示缓存或多轮推理连续性未做真实并发测试；未声明工具已改为透传给 DSH 工具层按 `UNKNOWN_TOOL` 结算（不再整轮中断）。CreateResponse 请求/SSE 解码与推理回放目前用模拟上游和 SDK 生命周期验证，尚未做真实账号实测。

## 0. 3.10.0 直连复核（0.1.11）

插件的目标形态是**直连模式**，CLI/ACP 仅作协议与字段对照。本轮下载官方 [CLI 3.10.0](https://prod.download.cli.kiro.dev/stable/latest/kirocli-aarch64-linux.zip)（2026-12-08 构建，已从早期 JS 形态改为 Rust，内嵌 `sacp` 与 Smithy `amzn-codewhisperer-client`），并用本机 DSH 凭据中的真实 Kiro 社交登录（令牌只经环境变量/内存传给子进程与插件自身模块，不读取或改写 CLI 私有令牌文件）对真实后端做只读验证。

- **模型目录（`List-Available-Models`，24 个模型）解析一致。** 思考档位两条路线都识别正确：adaptive 模型走 `thinking.type=adaptive` + `output_config.effort`，其余走 `reasoning.effort`；`creditRate`（仅 `rateUnit=credit` 时收录）、图片模态、可调 `max_tokens` 区间、Ergo 的 `reasoning.summary`、以及按模型区分的上下文窗口（实测 `qwen3-coder-next` 为 256K，旗舰为 1M）均与后端一致，未发现臆造字段。
- **额度（`Get-Usage-Limits`）投影正确。** 真实 KIRO PRO 账号：月度行 985/985 识别为 credits 单位；overage 为 `DISABLED` 时不产生超额窗口；两个 ACTIVE bonus（含 283.5、467.87 等小数读数）各自独立成窗、保留精度、带各自到期时间，不与月度值相加或相减；`freeTrialInfo=null`、账期重置时间与计划名投影正确；`parseUsage`/`validateUsage`/`currentUsage` 全链路通过。
- **推理事件流端到端可解码。** 真实请求观测到的线上 event-type 为 `assistantResponseEvent`、`reasoningContentEvent`（思考 `text` 帧与单独的 `signature` 帧；插件只取 text，签名帧安全忽略）、`toolUseEvent`（首帧 `{name,toolUseId}`、随后 `input` 字符串分片、`stop:true` 收尾）、`metadataEvent`（`stopReason` 为大写 `END_TURN`/`TOOL_USE`，经小写化匹配）、`contextUsageEvent`、`meteringEvent`（计费帧无对应分支，被安全忽略，不出现在会话或用量上报中）。无 `tokenUsage` 帧时按上下文百分比与输出字符估算，与既有设计一致。
- **本轮发现并修复一处错误分类缺口。** 超长输入时 `generateAssistantResponse` 返回 HTTP 400，体为 `{"reason":"CONTENT_LENGTH_EXCEEDS_THRESHOLD","message":"Input content length exceeds threshold."}`；旧 `kiroFailure` 正则不识别，降级为通用 `INVALID_RESPONSE`。0.1.11 纳入该 reason/message 与 Smithy `PromptTooLong`，统一归为 `CONTEXT_WINDOW_EXCEEDED`，无关 400 仍走通用拒绝。坏令牌仍正确归为 `AUTH`，429/5xx/额度分类不受影响。
- **ACP 仅记录、不作为目标。** 3.10.0 的 ACP 握手 `extensionMethods`（56 项）不再包含 `_kiro/account/getUsage`，模型控制新增独立的 `session/set_model`；这些是 CLI/ACP 路径的变化，不影响直连使用的 Smithy 控制面/运行时接口，故本轮不据此改动直连实现。
- 边界：验证使用真实账号但仅发最小只读/单轮请求，未实测图片上传、企业/加购账号、长时间多轮工具回放与并发流；模拟器之外的真实手机桌面渲染仍未覆盖。

## 1. 在哪里查，代表什么

| 连接 | 额度来源 | 读数与身份 |
|---|---|---|
| 浏览器 OAuth、API Key 直连、手动会话 | 当前连接的 Kiro 管理面 | 状态读不等待上游。无读数时可在后台首采一次；之后按设置间隔采集，刷新模型/选模型不附带额度。自动与手动查询合并，退避与取消不会重复计入连续失败数。连续 6 次实际失败后停止自动查询，手动成功可恢复。 |
| 复用本机 CLI、独立 CLI 登录 | 同一环境的 V3 ACP `_kiro/account/getUsage` | 必须手动刷新且 `initialize` 明确声明该扩展。不发送 `session/prompt`、不创建聊天、不切换身份。CLI 未提供时提示在同一 `KIRO_HOME` 的交互会话用 `/usage`。读数短时有效，换号后应重查；新查询开始、失败或读数过期，不再展示旧账号数字。 |
| CLI API Key（无交互） | 不探测浏览器或其他 CLI 登录的余额 | 显示[账户用量入口](https://app.kiro.dev/account/usage)。CLI 可能优先采用已有浏览器登录；独立配置目录不能证明系统认证隔离。需要强绑定 Key 时可选 API Key 直连；需要核对 CLI 登录时在同环境执行 `kiro-cli whoami`。 |

- **不合计不相容的口径。** 0.1.7 修正了 0.1.6 的一项误判：普通直连积分行的 `currentUsageWithPrecision` / `usageLimitWithPrecision` 是 CLI 用于显示月度套餐的两项读数（回退到各自的整数）。`freeTrialInfo` 和 `bonuses[]` 各有自己的计数，即使非零也不应单独成为隐藏套餐的原因；不从月度值中扣除跨月赠送消耗，也不把余额合计。加购、可能包含超额的混合读数或矛盾数据仍保留“未拆分”。缺值不补零，金额不充当 credits。
- **不误报警。** 套餐、超额、试用和赠送分别标名；某项用尽不是账户停供。使用 80% 对齐 Kiro 的月度预警；90% 是插件本地提醒，不是 Kiro 的扣费或断供规则。重置时间已过时只显示上期读数；试用和赠送到期不是月度重置；CLI 仅返回日历日期时不猜时区。
- **识别旧数据。** 成功读数有时间；直接连接请求失败保留同一身份的上次成功值并标明。没读到过就报查询失败，不画余额。新 OAuth 登录用独立随机缓存命名空间，令牌续期不改变它；仅此类可确认身份的额度才从磁盘恢复。API Key、手动会话、未迁移的老授权及 CLI 额度不跨进程复用。旧投影缺乏证据的零值或超额推断不再沿用。

## 2. 其他逻辑和体验修复

- **选模与出错：** ACP 在发送 prompt 前检查受限模式、选定模型与显式思考档位；CLI 返回配置变更时核对确认值。无交互模式按 JSONL 里的助手片段和终态返回内容，不把诊断、进度或模型回退警告当回答。若 CLI 静默替换模型且不报告，插件无法独立证明实际执行型号。取消、拒绝、达到长度和格式损坏与成功分开处理。
- **上下文不是账单：** 优先使用明确 token 计数。ACP 只给占用/百分比时不填精确总数，没有原生窗口不从百分比反推。直连的 SDK 兼容路径在缺明细时仍可能产生估算计数，旧 DSH 加的 `reported` 标记并不能把它变成服务商账单。DSH 的 256K / 500K / 1M 档位是压缩预算，不会扩容 Kiro，也不应把原生 1M 模型收到 300K 输入误判为超过 256K 的服务端限制。
- **直连流、工具回放与登录：** 按完整帧及校验和解码；累计不同帧报告的输入、输出、缓存而不重复计算；挂起读取时可取消。超长工具结果保留首尾并明确标出省略，不静默丢尾。OAuth 续期区分登录被拒与临时故障，取消发起请求不丢失已轮转的凭据。允许正常 EOF 的协议无法识别恰好落在完整帧边界的静默断流。
- **设置与会话：** 额度药丸与概览共用同一规则。切连接、退出登录、快速换会话/模型、取消授权时，迟到响应不会恢复先前的数据；隐藏设置页停止状态定时器。修复设置页在 React StrictMode 的重新挂载、键盘 Esc 返回焦点及表单可访问名称。倍率不是每条请求的固定价格，旧模型的替代提示只显示当前目录实际存在的型号。

## 3. 证据与边界

**一手资料：** [CLI `/usage`（含会话 credits 的版本说明）](https://kiro.dev/docs/reference/slash-commands/#usage) · [ACP V3 协商和扩展](https://kiro.dev/docs/cli/v3/acp-migration/) · [认证优先级](https://kiro.dev/docs/getting-started/authentication/#authentication-precedence) · [加购与套餐](https://kiro.dev/docs/billing/add-on-credits/) · [月度 80% 通知](https://kiro.dev/docs/billing/proactive-usage-notifications/) · [CLI headless 结构化输出](https://kiro.dev/docs/cli/headless/#structured-output) · [CLI 退出码](https://kiro.dev/docs/reference/exit-codes/) · [ACP 上下文占用语义](https://agentclientprotocol.com/rfds/session-usage) · [Smithy 事件流](https://smithy.io/2.0/aws/amazon-eventstream.html)。

**月度积分与赠送分项的核对（0.1.7）：** [官方 CLI 3.8.1 发行件](https://prod.download.cli.kiro.dev/stable/3.8.1/kirocli-x86_64-linux.zip) 中 `transformUsageLimits` 将资源行的精度字段投影为 `used` / `limit`，`extractBonuses` 单独解析试用和赠送；V3 的 `/usage` 用前者展示 `covered in plan`。[官方账户页的此版展示逻辑](https://assets.app.kiro.dev/releases/06f608916631ca53/main.js) 同样分列（门户用的是另一管理接口）。[同一 Get-Usage-Limits 路径的公开样例](https://github.com/magpie-community/plugins/blob/e38f4f39fe92b1fe14bad14ad38e8b557fa61d44/packages/kiro/usage.test.mjs) 覆盖月度、非零试用与奖励同时存在。这是分项展示的依据，不是净账单、扣款顺序或企业超额的保证；本次不改变 ACP 投影、加购和超额拆分策略。

**字段佐证，不当稳定承诺：** [公开 ACP 账户响应示例](https://github.com/cplieger/marotte/blob/v0.2.0/internal/hub/account_usage_test.go)；[AWS 同源 UsageBreakdown 模型](https://github.com/aws/amazon-q-developer-cli/blob/main/crates/amzn-codewhisperer-client/src/types/_usage_breakdown.rs)。公开计费说明不定义每个账号的响应形状，故不把第三方项目的加购字段或人读 `/usage` 输出当成稳定的机器接口。客户端直连接口也不是 Kiro 对第三方插件的兼容保证。

**本次验证不使用真实凭据，不发真实模型请求。** 覆盖构建产物、DSH 注册/卸载、模拟 CLI/ACP 子进程、合成 Kiro HTTP/事件流、模拟 OAuth 回环、资源调度及临时目录中模拟重启后的冷读。另用 React 19 严格模式 + jsdom 对设置页做挂载、刷新、切 tab、读屏名称、Esc 返回和账号信息隐藏的交互检查。DOM 测试不是截图验收。此设备没有安装官方 CLI；未实测 Windows 特有发现路径、真实 OAuth/API Key 的账户对账、实际 CLI 不同版本或桌面/手机亮暗窄屏布局。

**用户可自行做的只读验收：** 选自己的连接，点一次“刷新额度”，在同一账号的 `/usage` 或账户页对照套餐、时间和一个明确的分项；不要用某次 `/usage` 的会话 credits 与月度余额比较。对企业、加购或其它未识别分项，以账户页为准。无需生成聊天，也不要提供 Key、授权链接或令牌。

## 4. 正式版与复现

主线和手机使用**同一个** `dsh-kiro-provider` 正式包。这里记录的是 0.1.6/0.1.7 的 CLI 与额度审查；后续版本变化见[更新记录](../CHANGELOG.md)。不要再安装候选 `0.1.6-rc.1` / `0.1.6-mobile.1`，也不需要版本豁免。

| 已验证的组合 | 验证重点 |
|---|---|
| DSH `0.2.2-rc.1`、Node `24.22.1`、Cordis `4.1.0`、pi-ai `1.5.0` | 旧 SDK 要求 `requestImageMaxBytes`，插件把请求预算折算为单图上限。验证预算确实传给附件序列化，且宿主原生的 `reported` 用量字段保持不变。 |
| DSH `0.2.3-alpha.3`、Node `24.22.3`、Cordis `4.2.0-alpha.2`、pi-ai `1.7.0` | 保留新宿主上下文与图片预算接口。同一套用例验证模型、流、额度、图片、注册和卸载。 |

候选审查的基线为 87 项（86 通过，1 项 Windows 专属在非 Windows 上跳过）。正式门禁不再为手机跳过两项数据结构断言，而是逐一断言各自 SDK 的真实返回值。两边都要通过完整回归，再从相同的最终压缩包分别运行注册、附件和模拟 CLI 集成测试。两组之外的 DSH/Node 组合不能由本次实测推定。

**本地复现：** 主线在受支持的 Node 上执行 `npm ci --ignore-scripts`、`npm run check`。有上述两组依赖时，可用 `RC1_MODERN_NODE` 指定现代 Node 路径，在目标旧 Node `24.22.1` 上执行 `node scripts/pack-rc1.mjs --pack`；它使用隔离目录，不安装或修改 Profile。Web 交互可在另一个目录安装 `react@19 react-dom@19 jsdom@27`，构建后执行 `node scripts/smoke-web.mjs <该目录>`。这些开发工具不进入运行时安装包，也不需要真实 Kiro CLI 或账号。
