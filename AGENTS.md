# Kiro Provider

- 目标：DSH Host 直接请求 Kiro。默认浏览器 OAuth；API Key、手动短期会话和官方 CLI 为可选方式。Magpie 是协议参考，旧 `dsh-kiro` 不作为依赖。
- 使用独立的 `kiro-native` 模型路由；允许与旧 `kiro` 路由并存。测试只用临时目录、假凭据和模拟二进制，执行 `npm run check`（构建 + 产物语法自检 + 测试）后打包。

## 目录拓扑与依赖方向

Host（Node ESM，`src/*.mjs`，构建原样复制到 `lib/`）：

```
index.mjs（组合根：Config + apply + 生命周期）
├── llm-adapter.mjs（LlmAdapter：listModels/prepareCall/stream，直连与 ACP 分派）
│   └── retry.mjs（重试策略真源：retryPolicyFor 广告给宿主 dsh-llm-retry 整步重试）
├── service.mjs（kiroProvider RPC：op 白名单分派）
├── controller.mjs（连接编排：snapshot/target/凭据解析/status 视图）
│   ├── catalog.mjs + usage.mjs（两类资源：解析、校验、TTL 配置）
│   │   └── resource.mjs（拉取/读取分离中间件：read/refresh/revalidate/reset）
│   │       └── store.mjs（持久化中间件：原子写、锁、指纹键、失效）
│   ├── usage-scheduler.mjs（额度定时补采：6 次失败暂停，手动刷新恢复）
│   └── 传输层：cli.mjs / direct-http.mjs / direct-wire.mjs / direct-stream.mjs / direct.mjs / acp.mjs / adapter.mjs
├── browser-open.mjs（登录自动开窗：URL 白名单 + 平台 opener，无 shell）
└── oauth.mjs / oauth-wire.mjs / oauth-grant.mjs（登录任务、PKCE 交换、凭据记录）
```

Client（浏览器 React，`src/client/*.js`）：`styles → kit → store → login/connection/models/usage/advanced → pill → settings → index`。构建按 `scripts/build.mjs` 的依赖序表拼接进单一 `window.__ModuleLoader__.load` 工厂作用域；**模块不写 import**，跨模块用裸标识符，新模块必须登记进顺序表。`remote.mjs` 是 host/client 共享契约（含 ADVANCED_BOUNDS 边界真源），拼接在首位。

依赖单向：组合根 → 编排 → 中间件 → 传输；client 只经 `kiroProvider` RPC 消费 host 投影，不 import 宿主包。`model-name.mjs` 是 host/client 共享显示投影（可读名/倍率徽标/旧版判定），拼接在 remote.mjs 之后。

## 职责唯一落位表

| 职责 | 唯一落位 |
|---|---|
| 插件配置（mode/region/cliPath/keyRef/disabledModels/modelDefaults/statePath） | Config Editor + `index.mjs` Config，volatile 原地更新 |
| 派生快照持久化（目录/额度，零凭据） | `store.mjs` → `<statePath 或 storages/dsh-kiro-provider>/state.json` |
| 拉取/读取分离、TTL、退避、SWR | `resource.mjs`（目录 5min / 直连额度按 quotaRefreshSeconds；CLI 登录额度只手动） |
| 额度定时补采与暂停 | `usage-scheduler.mjs`（间隔 quotaRefreshSeconds，6 次失败暂停） |
| 登录自动开窗 | `browser-open.mjs`（白名单校验，autoOpenBrowser 开关） |
| 高级设置边界 | `remote.mjs` ADVANCED_BOUNDS（host 归一化与 client 校验共用） |
| 模型目录解析与校验 | `catalog.mjs`（CLI JSON 与派生快照）+ `direct-http.mjs`（直连分页与 string enum/锚定字面 pattern，思考档位与推理摘要独立），`remote.mjs` 共享可表达值白名单 |
| 显示名/倍率徽标/旧版判定 | `model-name.mjs`（共享纯函数；请求 ID 原样保留，倍率只走徽标不进名称；选择器徽标走核心 LlmModelInfo.badge，仅 listModels 广告） |
| 模型三态启停 | `disabledModels`（显式关）> `enabledModels`（显式开）> 推荐默认（旧版关）；`recommend` op 清除手动开关 |
| 额度解析与校验 | `usage.mjs`（GetUsageLimits / Get-Usage-Limits + 已声明的 ACP 账户查询；未知不造数，按资源分项） |
| 凭据 | DSH credentials：API Key/会话按引用解析；OAuth 归 `oauth-grant.mjs` 记录 |
| RPC 契约（op 与响应校验） | `remote.mjs`（双端共用） |
| UI 形状原语 | `client/kit.js`；样式令牌唯一来源 `client/styles.js`（`--kiro-*` → `--dsw-alias-*`） |
| Client 状态 | `client/store.js`（快照 + 分域 busy + 序号票 + 写操作乐观投影/失败回滚） |
| 设置页布局 | `client/settings.js` 四 tab（概览/模型/连接与登录/高级）+ 键盘导航 |
| 额度视图投影 | `client/usage.js` quotaStatusView 纯函数（身份优先、错误与缓存分流、未报不是零；只对可比的窗口作分项提示） |
| 会话输入栏药丸 | `client/pill.js`：上下文档位药丸（256K/500K/1M 快捷档+默认，按模型持久化 contextTier，原生窗口封顶；注入 ModelDirectory 本体读会话选择，写入走 modelContext 字段级合并 op）+ 额度药丸（30s 静默 `status` 轮询、迷你条与弹窗详情、手动 `usage` 刷新，仅 kiro-native 会话渲染） |
| token 用量上报与窗口学习 | `adapter.mjs` 解析 ACP `usage_update` / `_kiro.dev/metadata` / `PromptResponse.usage`，在 `usage_update.size` 时学习窗口；`llm-adapter.mjs` 以 observedWindows 覆盖目录缺失容量；`direct-stream.mjs` 用 contextUsagePercentage / totalTokens 补全计数 |
| 直连推理与历史回放 | `direct.mjs` 的进程内 Messages 模型允许空签名，避免 pi-ai 将无签名推理转成正文；`direct-stream.mjs` 将推理 `signature`/redacted 以 `signature_delta`/`redacted_thinking` 写入流供 pi-ai replayState；`direct-wire.mjs` 把带签名/redacted 的 thinking 历史回放到 GAR `reasoningContent` 与 CreateResponse `reasoning` 项，未签名推理丢弃 |
| 直连请求协议 | `direct-wire.mjs` 生成 legacy conversationState 与 Responses 请求体（`responsesBodyFromWire`）；`direct-http.mjs` 的 `openResponsesStream`（默认 `/v1/responses` SSE）与 `openDirectStream`（404/405/501 回退 `/generateAssistantResponse`）；`direct-stream.mjs` 的 `decodeResponsesEvents`/`decodeFrames`；`direct.mjs` OAuth 401 一次刷新重放 |
| 模型调用自动重试 | 宿主 `dsh-llm-retry`（dsh-base 默认启用）在 `agent/request-error` 整步重试：新尝试新块累加器，客户端 `llm/retry` 事件清空该步投影，内容已流出后失败也安全重试。插件只广告策略与分类失败：`retry.mjs` retryPolicyFor（normal 模式，TIMEOUT/TRANSPORT/RATE_LIMIT/SERVER/EMPTY_RESPONSE/INVALID_RESPONSE 六码；INVALID_RESPONSE 覆盖断线残帧、损坏工具参数与未知终止态；未声明工具透传给宿主工具层按 `UNKNOWN_TOOL` 结算，不再整轮失败；退避 1s 起步、±20% 抖动，`maxDelayMs` 300s 既接受服务端 Retry-After（CLI 3.14 上限 300s）也是本地指数上限；`maxRetries` 0–5 时本地退避实际为 1/2/4/8/16s；宿主尊重 `providerRetryAfterMs`；取消/ABORTED 不重试）；`advanced.maxRetries`（0–5 默认 3，显式 0 关闭）经 ADVANCED_BOUNDS 贯穿 host/client，advanced 保存透传 maxRetries 并触发 `registration.replace([ROUTE])` 重注册刷新宿主注册时捕获的策略；插件内不做流包装重试。直连失败保留 `status`/`providerRetryAfterMs`：解析 `x-amzn-kiro-ratelimit-retry-after`、错误体 `retryAfterMilliseconds` 与 `retry-after`（秒/日期），上限 300s；模型请求等待响应头 300s（对齐 CLI 3.14 默认 `KIRO_CONVERSE_REQUEST_TIMEOUT_MS`）；`direct-wire` 由 `options.sessionId` 派生稳定的 `conversationId`/`rootConversationId` |

## 技术范式锁

- 持久化只用 `store.mjs`：lock(wx) + tmp(0o600) + rename 原子写，锁内重读合并，version=1 文档，加载/写入双向校验，损坏即弃。
- 读路径（`read`/`status`/`listModels`）永不等待上游：内存 → 磁盘 → 空；陈旧由 `revalidate` 后台补采，失败指数退避且保留上次成功快照。写操作只失效缓存，不直接拉取。
- 设置保存走 Config Editor；凭据走 DSH credentials；状态文件只存派生快照与引用名。
- UI 走 `client/styles.js` 的 `--kiro-*` 令牌（映射 `--dsw-alias-*` 宿主令牌，缺失时 `currentColor` 混色回退）+ `.kiro-*` scoped 样式（760px、12px 卡片圆角、亮/暗 color-scheme）；状态色只经 `data-tone` 映射，JS 不硬编码色值；列表条目一律 kit Row；面板消费快照与动作，RPC 只经 store；写操作乐观投影、失败回滚原值并统一通知。
- 错误只输出本插件撰写的有界文案（`safeProblem`），不回显上游原文、路径或凭据。

## 反模式禁令

- 不新建第二套缓存/持久化/HTTP 客户端；不在 resource 之外私设 TTL 缓存。
- 不能把凭据、授权码、verifier、上游原始错误写入状态文件、设置响应或日志。
- 读操作不得触发阻塞式上游拉取；登录轮询不得返回令牌类字段。
- client 模块不写 import、不 require 宿主 Client 包；样式不写魔法色值。
- 不读取 IDE、CLI 或 Magpie 的私有令牌文件，不改第三方客户端标识。

## 交接快照

- 0.1.18（CLI 3.14.0 对齐，2026-12-24）：本机安装 Kiro CLI 3.14.0（`/root/.local/bin/kiro-cli`，运行时 `/root/.local/share/kiro-cli/runtime/3.14.0-416638e2631f1b16/kas/node_modules/@kiro/agent/dist/server/acp-server.js` 为可检索 JS bundle）。**CLI 对照要点**：主对话在服务端特征开启时走 `CreateResponse`（`POST /v1/responses`，SSE；日志里 claude-opus-5.5），辅助/旧路径仍走 `GenerateAssistantResponse`（Smithy 事件流）；CLI 读取 `x-amzn-kiro-ratelimit-retry-after`（ms）/错误体 `retryAfterMilliseconds`/`retry-after`（秒或 HTTP 日期），限流退避 1s 起步封顶 20s，等待提示封顶 300s，基础 3 次加重试进度奖励最多 6 次；模型请求等待响应头 300s、连接 30s、流空闲告警 60s/超时 300s；流错误/空响应/截断/推理停滞/鉴权到期恢复默认开启。**本机实证**：DSH 会话（0.1.16 之后，`provider=kiro-native`）`llm/retry` 共 43 次（TIMEOUT 33、INVALID_RESPONSE 7、RATE_LIMIT 3），`providerRetryAfterMs` 出现 0 次；TIMEOUT 每次约 36s（旧 35s headers deadline），RATE_LIMIT 在 1/2/4s 退避内耗尽 4 次尝试。**本次修复**：`openDirectStream` 等待响应头 35s→300s；`kiroFailure`/`retryAfterMsOf` 解析并封顶 300s，`KiroProblem` 带 `status`/`retryAfterMs`，`dispatchDirect` 映射为宿主 `LlmFailure.status`/`providerRetryAfterMs`（含流错误帧 `retryAfterMilliseconds`）；`retry.mjs` `maxDelayMs` 30s→300s 使宿主 normal 模式接受服务端长等待（`maxRetries≤5` 时本地退避仍 1/2/4/8/16s）；未声明工具由流层透传给 DSH 工具层按 `UNKNOWN_TOOL` 结算，历史工具名也参与反向别名，仅名字/标识非法才判 `INVALID_RESPONSE`；`direct-wire` 由宿主 `options.sessionId` 派生稳定 `conversationId`/`rootConversationId`（无 sessionId 仍随机）。**本轮追加（CLI 对齐）**：直连默认改为 `CreateResponse`（`POST /v1/responses`，SSE；`direct-wire.mjs` 新增 `responsesBodyFromWire`，`direct-http.mjs` 新增 `openResponsesStream`，`direct-stream.mjs` 新增 `decodeResponsesEvents`，404/405/501 回退旧 `GenerateAssistantResponse`），请求头含 `x-amzn-kiro-origin: AI_EDITOR`/`x-amzn-kiro-profile`，请求体带 Responses `input`/`tools`/`reasoning`/`metadata`；流空闲默认 180s→300s，请求体积 16MB→31MB 并按 `CONTEXT_WINDOW_EXCEEDED`；OAuth 遇 HTTP 401 强制刷新一次并重放同一请求（`oauth-grant.mjs` `refreshNow` + controller `refreshSession`）。**本轮再追加**：推理历史回放——GAR `reasoningContent` 与 CreateResponse `reasoning`/`encrypted_content` 项；SSE 产出 `signature_delta`/`redacted_thinking` 经 pi-ai replayState 持久化，未签名按 CLI 丢弃（实测 DSH 下一轮请求带回 `encrypted_content`）；工具 schema 根部清除 `title/default/examples/$id/$schema` 与无引用 `$defs/definitions`。**仍存差异（未改）**：插件保持自身客户端标识（origin `AI_EDITOR`、agent mode `vibe`、User-Agent `dsh-kiro-provider/<ver>`）而非 CLI 的 `KIRO_CLI`/`default-v2`/`KiroCLI`；未实现 `GetFeatureConfiguration` 开关（改用 CreateResponse 失败回退）；缺完整工具 schema 组合折叠/引用重定位、目录投影扩展字段、控制面 Smithy 重试、gov/iso/gateway/attestation、CLI 计量帧消费；DSH FileBlock 投影为文本，无原始文档上传；未实现 CLI 的 `agentContinuationId` 与流内独立恢复。门禁 187 项（186 通过 + 1 Windows 跳过）；新增推理签名/redacted 回放与 schema 清理回归。已打包为 `dsh-kiro-provider-0.1.18.tgz` 并复制到 `/sdcard/Download/DSH-Go/`，通过 `dsh plugin --profile web add` 安装为 web profile 的本地 `file:` 依赖（原 npm 0.1.17 已替换）；原 `package.json`/`pnpm-lock.yaml` 备份在 profile 目录的 `.bak-kiro-0.1.18-20261224`。
- 0.1.16：修复思考后报错吞 CoT，重试架构改为宿主整步重试。实证 12-13 turn82（claude-opus-5.5）：推理+正文完整流出后 toolUseEvent 未声明工具 → INVALID_RESPONSE 硬终止，失败尝试 log-only 不显示。关键发现：宿主 dsh-llm-retry 由 dsh-base 默认启用（本轮经 cordis_inspect liveConfig 实证 web profile 激活，status=schema 即 fiber 活跃），整步重试时客户端 resetForRetry 清空该步投影——0.1.12「内容发出后不可重试」前提错误，0.1.12 交接中「web profile 未启用 llm-retry」的说法有误。撤销 withAutoRetry，retry.mjs 改为 retryPolicyFor 策略真源；宿主 prepareCall 用注册时捕获的 registration.retryPolicy，改配置须 registration.replace([ROUTE])（index.mjs registeredRetries 缓存 + modelsChanged 触发）；修复 advanced op 不透传 maxRetries（0.1.14 遗漏）。注意宿主语义：providerRetryAfterMs 超过 maxDelayMs 时 normal 模式放弃重试（本插件从不设置该字段，无影响）。门禁 172 项（171 通过 + 1 Windows 跳过），retry 测试重写 10 项。离线测试注意：cordis 不 await dispose 监听器的 Promise，删临时目录用 rm maxRetries；volatile config 测试需补 fiber.entry 占位。
- 0.1.15：补齐重试兜底五缺口。实证报障会话（--sdcard-Pictures--/session-fc88dce1）的 kiro-native TIMEOUT/TRANSPORT 全部发生在 12-02～12-05，早于 0.1.12（12-11 发布），当时无重试属预期；但复核发现引入重试后仍有瞬时故障被误判永久：①断流/坏帧/工具参数损坏/未声明工具/未知终止态原码 MALFORMED_RESPONSE 或 INVALID_RESPONSE 不在 RETRYABLE_CODES → 统一 INVALID_RESPONSE 并加入集合；②kiroFailure 不识别 Smithy internalServerException/serviceUnavailable 错误帧（status=0）→ 归 SERVER；③dispatchDirect 在传输层无捕获时丢弃 SDK 自身可重试码（pi-ai 空闲超时 TIMEOUT）→ 保留原 failure；④withAutoRetry 默认 maxRetries=0 静默关闭 → 默认取 ADVANCED_BOUNDS.maxRetries.fallback=3。MALFORMED_RESPONSE 码已退役。门禁 182 项（181 通过 + 1 Windows 跳过），新增 7 项回归详见 CHANGELOG。
- 0.1.12：新增模型调用自动重试。用户报障 kiro-native 直连频繁「等待 Kiro 响应超时。」（TIMEOUT，openDirectStream 35s headers deadline）与「无法连接 Kiro 服务。」（TRANSPORT）；会话记录实证 TIMEOUT×25、TRANSPORT×4、RATE_LIMIT×5、pi-ai 流空闲超时×5（高频会话 --sdcard-Pictures--/session-fc88dce1，模型 claude-sonnet-5.5/opus-5.5）。宿主 dsh-llm-retry 存在于运行时但 web profile 未启用，且插件 providerRetryPolicy maxRetries:0，此前无任何重试。新 `retry.mjs` withAutoRetry 包装 prepareCall 的直连与 ACP 两条流路径：首个内容块前缓冲不可见 chunk，可重试失败整批丢弃重发（消费者至多看到一条完整尝试流）；任何内容块（含工具调用，严格于宿主 isVisibleChunk）发出后透传不再重试，避免块累加器重复索引。advanced.maxRetries（0–5 默认 3）贯穿 remote.mjs ADVANCED_BOUNDS、index.mjs Config、client/advanced.js 与 store.js 乐观投影。门禁 174 项（173 通过 + 1 Windows 跳过），含 13 项新重试回归（纯逻辑 + ACP/direct 双路径集成）；修正一处 /tmp 符号链接（→ boot 目录）导致的既有 resolveCli 测试期望（realpath 基准）。
- 0.1.11：基于官方 CLI 3.10.0（2026-12-08，已从 JS 改为 Rust，内嵌 sacp 与 Smithy codewhisperer client）发行件 + 真实账号后端的**直连模式**复核（CLI/ACP 仅作对照，非实现目标）。真实验证：`List-Available-Models` 24 个模型的思考档位（adaptive `output_config` 与 `reasoning` 两路）、creditRate、图片模态、max_tokens 区间、Ergo summary、按模型窗口（qwen3 256K / 旗舰 1M）解析一致；`Get-Usage-Limits` precision 读数、bonus/trial 独立分项（小数保留不合计）、overage DISABLED 不造超额窗、账期重置投影正确；Smithy 事件流 `assistantResponseEvent`/`reasoningContentEvent`（签名帧安全忽略）/`toolUseEvent`（id+input 分片+stop）/`metadataEvent`（大写 END_TURN/TOOL_USE）/`contextUsageEvent` 端到端可解码，`meteringEvent` 计费帧不进会话与上报。修复 1 处真实缺陷：超长输入时 `generateAssistantResponse` 返回 HTTP 400 `CONTENT_LENGTH_EXCEEDS_THRESHOLD`/`Input content length exceeds threshold`（及 Smithy `PromptTooLong`），旧 `kiroFailure` 正则不识别而降级为通用 INVALID_RESPONSE，现归 `CONTEXT_WINDOW_EXCEEDED`，无关 400 仍通用拒绝。门禁 161 项（160 通过 + 1 Windows 跳过）。ACP 参考变化（不影响直连）：3.10.0 `extensionMethods`（56 项）移除 `_kiro/account/getUsage`、新增 `session/set_model`。详见 [cli-review 第 0 节](docs/cli-review.md)。
- 0.1.6：基于 0.1.5 的 CLI 对照与额度审查；主线与经过验证的旧手机宿主共用同一正式包，双端从同一压缩包加载验收。与官方 CLI 的差异、验证范围和未实测项见 [本轮报告](docs/cli-review.md)。下列为上游历史记录，不代替本轮验收。
- 已完成：host 模块化拆分、持久化中间件、目录/额度拉取读取分离、modelDefaults（effort/maxTokens/contextTier）、creditRate、RPC 扩展（usage/modelSettings/modelContext/advanced/recommend）、client kit 化 UI、上下文窗口调整药丸（kxyai 档位语义）、额度药丸（迷你条 + 弹窗 + 手动刷新）、ACP/直连 token 用量上报与上下文窗口学习、目录容量字段别名（contextWindow/maxTokens）、87 项离线测试（含中间件/额度/契约/client store/药丸接线/组件渲染冒烟/调度器/开窗白名单/显示投影/三态启停/service 写路径/选择器 badge/上下文档位/直连覆写/ACP usage/ACP 系统章节更新/直连用量换算/CLI 版本门禁与发现回退/真实 CLI JSON 形状）。opendesign 对齐（A–H+I）与 Unified Router 对齐（可读显示名、x倍率徽标+消耗色调、旧版默认关闭+恢复推荐、选择器原生 badge）均已落地。独立交叉核验发现的 pill 写路径缺陷、Switch props 笔误与药丸陈旧默认覆盖竞态均已修复并加回归测试。
- 0.1.5（2026-11-30）：适配 DSH `0.2.3-alpha.3`（`engines.dsh` `^0.2.3-alpha.3`，Node `^24.22.3 || >=26.13.1`，`@deepseek-ai/dsh-*` peer 对齐 `^0.2.3-alpha.3`，`cordis`/`schemastery` 对齐 `~4.2.0-alpha.2`/`~3.20.0-alpha.2`，`publish.yml` 固定 `^24.22.3`）。`dsh-llm-pi-ai` 的 `ResolvedPiAiProviderProfile` 变更：resolved 单图字节硬上限从 `requestImageMaxBytes` 改名为 `maxImageBytes`（外部配置键不变），新增必需 `requestImageBudgetCount`（20，缺省导致单图预算算出 NaN），并补齐原先漏填的 `maxRequestImages`（50）与 `imageOffloadCountQuantum`（10）；`direct.mjs` 的 `directProfile()` 已更新。ACP/CLI 的 `adapter.mjs` `promptOf()` 已适配 DSH `system-prompt` 章节更新语义（累计章节、区分同名替换/独立新增/退役/reset 与归属/整段通知，兼容空 `replacement`）。已对照桌面 `0.2.3-alpha.3` 安装件核对 React 19、list slot 行根与标准 props 兼容；离线回归覆盖 profile 形状、经 `LlmRuntime` 的 `imageRequestTarget` 与经注册链路的 ACP `session/prompt`。
- 0.1.4（2026-11-28）：旧版外部后继表改为「后继在目录内实际存在」才压制（实测服务端目录缩水到 7 个开放权重模型时旧逻辑把 6/7 幸存者全压掉；厂商侧弃用 ≠ Kiro 侧弃用）；CLI 版本门禁放宽到 2.37+（V3 引擎自 2.37 可用，实测 2.37.0 chat --v3/acp/list-models 链路全通）；Windows 发现回退桌面应用布局 `%LOCALAPPDATA%\kiro-cli\run\chat-cli-<ver>.exe`（PATH 无 shim，多版本取最高）。注意：服务端目录可能动态缩水（实测 2026-11-27 19:03 收缩到 7 个开放权重模型、19:44 恢复 23 个全量，期间 credits 状态未变；缩水诱因未确定，但确定与额度无关、属服务端行为而非客户端故障）。
- 未端到端验证：桌面设置页亮/暗色与窄屏渲染、pill 运行时行为、真实账号额度接口（协议取自 Magpie 公开参考，离线测试用模拟响应）。验证入口：安装 bundle 后打开设置 → Kiro Provider；pill 需会话选中 kiro-native 模型。
- 协议参考与设计取舍见 [设计说明](docs/design.md)；公开仓库 github.com/KouzakiUmi/dsh-kiro-provider。
