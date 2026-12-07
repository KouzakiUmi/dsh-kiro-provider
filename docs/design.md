# Kiro Provider 设计

采用 `dsh-devin-provider` / `dsh-volcengine-provider` 的 Host、Typert RPC、Web Settings slot 和可打包 Bundle 分离，客户端模块化纪律参考 `dsh-unified-router`。新路由 `kiro-native` 独立于旧插件；现有聊天配置不会隐式切换。DSH 模型设置与 Key 引用保存在插件配置中，OAuth 存储归 DSH 凭据服务。

## 分层与持久化中间件

Host 拆为组合根（`index`）、LLM 适配器（`llm-adapter`）、RPC 分派（`service`）、连接编排（`controller`）与传输层。目录与额度是两类派生资源，共用两层中间件：

- `store.mjs`（持久化）：`state.json` 只存派生快照，按 `catalog:<连接指纹>` / `usage:<连接指纹>` 键控。写入经 lock(wx) + tmp(0o600) + rename 原子落盘，锁内重读磁盘合并其他实例的写入；文档 version=1，加载与写入都按资源校验器过滤字段，损坏即弃、绝不覆盖原文件为无效内容。`invalidate` 同步清除内存条目、异步落盘删除，保证失效后的读立即看不到旧值。
- `resource.mjs`（拉取/读取分离）：`read` 只服务内存→磁盘，永不触发上游；`refresh` 是唯一拉取路径（显式刷新或后台补采），同键无信号调用去重；失败按 TTL 指数退避（上限 8 倍）；目录与直连额度仅可确认身份的 OAuth 跨重启保留。其他连接仅在当前进程保留 last-good 并附错误文案，不能据凭据引用名、CLI 路径或 home 恢复可能已换号的目录。目录支持 SWR，额度采集只由额度调度器或显式 `usage` 发起。`reset` 作废旧代际在途结果。目录 TTL 5 分钟；直连额度依据 `quotaRefreshSeconds`（默认 60 秒）。无可靠身份版本的读数不跨重启复用。

读路径：设置 `status`、LLM `listModels` 只等本地初始化。只有可验证命名空间的 OAuth 目录可在重启后先展示。API Key／手动会话及 CLI 不恢复目录：凭据引用名不标识账户，CLI 也可在插件外换号。这些目录只保留当前进程的内存副本，冷启动须先经当前凭据／CLI 成功读取；旧版按配置保存的快照不再恢复，并在连接变化时清理。CLI 的设置轮询不启动子进程，只有实际选模、显式刷新等需要目录的操作才补采。切换连接或观察到凭据变更会作废旧代际，目录刷新完成以 `llm/adapters-updated` 通知选择器。

## 直连与 CLI

直连模式只与 Kiro 的管理面和运行时 HTTPS 域名通信，禁止重定向。`direct-http` 负责认证、模型目录、额度与推理请求，响应体读取与响应头一样受超时控制；`direct-wire` 构建会话历史并映射工具名，工具调用 ID 经宿主规范化后若冲突会确定性去重，并按调用顺序配对结果，避免同 ID 覆盖；`direct-stream` 校验 AWS EventStream 的帧与 CRC 并转换增量事件。通过 `direct` 中的进程内 `fetch` 注入复用 DSH PiAiAdapter 现有的消息、图片投影与工具回放。没有本地网关和 Kiro CLI 依赖，DSH 保有工具调用审批和执行权。旧工具可能为了回放历史出现在上游声明中，但只有本轮工具可由模型调用。Host 向 DSH 优先转交明确报告的 token 统计。ACP 的 `usage_update.used/size` 与 `session_info_update` 的百分比是上下文占用，不是当前回合账单；仅有占用时不标记准确 `totalTokens`。学习的原生窗口/档位只附在当前目录行上，不跨登录、目录刷新或重启继承。直连保留分帧到达的 token 字段；若需估算上下文，用原生窗口而非用户设定的压缩预算。以上均不进入账户 credits 计算。

ACP 是代理会话接口，不是无状态模型 API；CLI 路径只转发文本、思考与终止状态，避免把 Kiro 执行的工具误当作由 DSH 执行的工具。插件不向 ACP 发送 DSH 工具声明，并拒绝 ACP 发起的权限请求；除配置快照外还检查 `current_mode_update`，离开限制模式即终止本次输出。CLI 推理采用按活动重置的空闲超时，进程清理等待有上限，不能因缺失 close 事件永久挂起。

## 功能契约

- **额度面板**：API Key 直连和会话/OAuth 各用自己的管理面；local/managed 仅在用户明确刷新且官方 V3 ACP 广告 `_kiro/account/getUsage` 时调用。CLI Key 不切换到账户登录。区分分项 `used`、`limit`、不可拆分的资源周期 `totalUsed` 以及资源单位。缺值不补零；加购、试用与超额不推断总余额或停供。来源、限制及核对步骤见 [CLI 对照记录](cli-review.md)。
- **credit 倍率**：目录行 `rateMultiplier`（`rateUnit=credit`）仅展示，表示请求消耗的倍率；实际消耗以流内 meteringEvent 为准（本版本不统计每请求消耗）。
- **每模型默认设置**：`modelDefaults` 存于插件配置（id + effort + summary + maxTokens + contextTier）。显式会话档位优先于用户默认值；没选则省略字段，使用服务端默认。直连按 `additionalModelRequestFieldsSchema` 解读 `reasoning.effort` 或 `output_config.effort`，只认 `enum` 或首尾锚定的字面选项组；两种约束共存取交集，不执行远端正则，不从型号或 `default` 推测档位。`reasoning.summary` 单独按目录校验，`maxTokens` 须在 `maxTokenRange` 内。contextTier 为 DSH 压缩预算。CLI 档位以 CLI 自身公告/协商为准，不支持直连摘要或输出上限设置。
- **Ergo 核对**：2026-12-05 通过本插件 OAuth 只读查询 Kiro 模型目录，`amazon-ergo` 的 `reasoning.effort` 声明 `pattern: ^(low|medium|high|xhigh|max)$`，默认 `medium`；`reasoning.summary.enum` 是 `auto / concise / detailed`，默认 `auto`；未声明 `max_tokens`。旧版本只读 `enum`，因此把档位缓存为空。刷新后重新解析，旧快照不会凭空补值。该结果是当时该连接的目录，不是所有账号或 CLI 版本的永久清单。真实目录核对未发送聊天，发送链路测试使用模拟上游。参见 [Kiro 思考档位说明](https://kiro.dev/docs/models/effort/) 与 [Kiro Crew 的相同现象报告](https://github.com/kirodotdev/KiroCrew/pull/46712)。
- **上下文窗口调整药丸**（参考 kxyai `modelContextTiers` 语义）：`conversation.input.right` slot，注入 `ctx.modelDirectories.directoryFor(sessionId)` 的 ModelDirectory 本体，订阅其 `store` 快照读取会话选择；仅当前 provider 为 `kiro-native` 时渲染。快捷档 `standard/extended/maximum` = 256K/500K/1M（`CONTEXT_TIERS`，真源在共享契约 `remote.mjs`），以模型原生窗口封顶（`effectiveContextWindow = min(native, tier)`），等于/超过原生的档位与「默认」同值不重复展示。档位按模型持久化在 `modelDefaults.contextTier`，药丸经 **`modelContext` 字段级合并 op** 只写 contextTier（保留已有 effort、maxTokens 及仍有效的 summary，不用药丸的陈旧快照覆盖新设置）；设置页经 `modelSettings` 合并传入字段，旧客户端未传 `summary` 不会清除仍有效的摘要设置。写入后 `llm/adapters-updated` 通知选择器目录刷新但不失效持久化快照。覆写只作用于广告给 DSH 的上下文预算（`modelInfo.context` 与直连 `directProfile` 的 contextWindow，影响压缩/计量），不改变上游请求参数。错误态提供原地重试。思考档位不再由药丸切换（会话档位走核心模型座 effort 菜单，默认档位在模型设置）。
- **额度药丸**：`conversation.input.right` slot（order 1002），仅当前 provider 为 `kiro-native` 时渲染；每 30 秒（`READ_POLL_MS`，隐藏页签暂停）静默读 `status` 快照；直连冷读可触发一次后台首采，但轮询不能缩短后续额度采集间隔。迷你条展示最多 4 个可比较、未过期窗口各自的剩余比例并按剩余高低着色；弹窗复用 `UsageSummary` 与 `quotaStatusView` 的严重度链与倒计时，提供 `usage` op 手动刷新与错误态；弹窗越界时钳制到视口内，外点击与 Esc 关闭。

## 客户端结构

`src/client/` 按依赖序拼接：styles（`--kiro-*` 令牌映射 `--dsw-alias-*`，760px 布局、12px 卡片圆角、亮/暗 `color-scheme`、容器查询、reduced-motion）→ kit（Section/Row/Switch/Notice/Chip/Meter/EmptyState/RelativeDeadline/NumberField，唯一拼元素形状的层，含 StatusBanner）→ store（快照唯一真源、分域单飞 busy、序号票丢弃过期响应、写操作乐观投影与失败回滚、登录轮询退避、可见性门控 30s 静默读）→ 面板（login/connection/models/usage/advanced，草稿本地、任务状态来自快照，列表一律 kit Row）→ pill（上下文档位药丸 + 额度药丸，共享 `registerInputSlot` 接线）→ settings 根组件 → index 入口。构建做 export 形状校验与 `vm.Script` 语法自检；`npm run check` 含 `node --check lib/client.js`。

设置页为四 tab（概览/模型/连接与登录/高级），tab 条支持方向键/Home/End 与 roving tabindex。概览含连接状态 chips 与额度面板；模型面板含名称+ID 搜索、`已启用 n/m` 计数、默认 6 条折叠展开、启用优先排序；高级面板暴露额度刷新间隔、流空闲超时、请求图片上限与登录自动开窗开关，边界真源为 `remote.mjs` 的 `ADVANCED_BOUNDS`（host 归一化与 client 校验共用）。

## 模型显示投影（Unified Router 对齐）

`model-name.mjs` 为 host/client 共享纯函数，参考 `dsh-unified-router` 的 DESIGN-STANDARDS §3 与 `lib/model-catalog.js` 模式（自实现，不导入其代码）：

- **可读显示名**：`readableModelName(id, name)` 清理 ID 格式——品牌词表（Claude/GPT/Grok/Kimi/MiniMax/GLM/DeepSeek/Qwen…）、连字符分词、版本连字符转点（`4-5`→`4.5`）、粘连品牌拆分（`qwen3`→`Qwen 3`）。请求 ID 原样保留在模型行副行与 RPC 中；DSH 选择器（`modelInfo`）与设置页共用同一投影。
- **扣费倍率徽标**：`modelRateBadge(rate)` 输出 `x{倍率}`（两位小数）标签 + 消耗色调（≤0.5 success / ≤1.5 info / >1.5 warning），设置页模型行使用；`selectorRateBadge(rate)` 输出核心原生 `LlmModelInfo.badge`（`{text:{en,zh}, tone:'neutral'}`），由 `listModels` 广告给会话选择器（Core `buildModelCatalog` 读取、`dsh-client-ui-model-selection` 原生渲染：收起态名前、下拉行名后；`resolveModel` 与请求/会话事件不携带——rc.5 类型与渲染源码已核）。倍率只由徽标表达，不拼进名称；未知倍率不挂徽标。数据来自目录 `rateMultiplier`（`rateUnit=credit`），仅展示。
- **旧版默认关闭**：`legacyModelIds(rows)` 双层判定——目录内「同家族存在更高版本」（家族=去掉尾版本段的 ID，版本连字符先转点；版本段允许单字母前缀如 `m2.5`/`k3`）+ 跨世代外部后继表（SUPERSEDED，2026-11-21 经 AA deprecated 标志核实；逐条证据见 [模型策展](model-curation.md)），外部压制**以后继在目录内实际存在为闸门**（按已核实 ID 前缀匹配）：厂商侧弃用不等于 Kiro 侧弃用，目录缩水时幸存者保持默认开启（2026-11-28 修正——实测服务端目录收缩到 7 个开放权重模型时旧逻辑会把全部幸存者压掉）。变体型号（`gpt-5.6-sol/terra/luna`）不互相压制。启停为三态：`disabledModels`（显式关）> `enabledModels`（显式开）> 推荐默认；「恢复推荐」（`recommend` op）清除两数组回到推荐列表。Host 的 `status`/`listModels`/`prepareCall` 与 client 开关共用 `controller.modelEnabled` 语义（legacy 按 rows 引用缓存）。

## opendesign 对齐（行为模式）

参考 `dsh-opendesign-corouter` 0.3.4 的设计，取其行为模式而非文件布局：

- **额度提示**：`quotaStatusView` 先隔离登录身份，再区分查询失败（有/无旧读数）、过期、数据不完整与可比读数。80% 已用是预警，90% 是插件本地的严重提示；100% 指所标注分项。不同资源不排行，同类分项不机械累加。补充额度/超额未知并不表示断供。
- **活倒计时**：`RelativeDeadline` 输出 `<time dateTime>`；额度面板对准最近的刷新/重置/到期时刻定时重渲染，隐藏页签暂停、可见时立即补一次。
- **额度自动刷新**：`usage-scheduler.mjs` 按 `quotaRefreshSeconds`（5–3600，默认 60）定时补采，连续 6 次失败暂停并在 UI 显示，手动刷新成功清零恢复；定时补采复用 resource 的退避，读路径仍不阻塞。
- **乐观写 + 回滚**：store 对 connection/model/modelSettings/advanced 写操作立即投影到视图，成功以 Host 视图替换并通知「设置已保存。」，失败回滚写前快照并通知「设置未保存，已恢复原值，请重试。」。
- **登录自动开窗**：本地发起的登录成功后经 `browser-open.mjs` 打开一次默认浏览器（Windows rundll32 / macOS open / Linux xdg-open，均无 shell），URL 白名单与 loginStart 响应校验同构；`autoOpenBrowser` 可关，失败静默、设置页链接仍可点击。不引入 playwright。授权码交换后的凭据提交也受总时限约束，不能在保存挂起时永久显示处理中或随后向浏览器谎报成功。
- **固定文案**：client 错误文案鸭子类型取 message（跨 realm 稳健），host 只出 `safeProblem` 有界文案。
  managed 模式不回传任何主机路径：状态只标记 `managedHomeConfigured`，设置页用固定文案指明 DSH 数据根目录下的 `storages/dsh-kiro-provider/managed/kiro-home`（插件自建的私有 CLI home），不解析、不下发本机绝对路径。

不可移植项（协议/产品差异）：temperature/topP（Kiro 直连不支持）、上下文档位覆写与协议选择（Kiro 无此 API）、价格目录（Kiro 为 credit 制，倍率已展示）、模型权益分组（单账号目录）、turn monitor/EOT 恢复（网关专属）。

## 接入契约

- 浏览器登录的任务状态和轮询沿用 Volcengine Provider 的模式；授权记录使用 Devin Provider 采用的 DSH `CredentialProvider.modifyRecord`，借助存储锁串行化令牌续期。与 kxyAI/Codex 一样，OAuth 客户端、临时回调和凭据独立于官方 CLI 的数据。`oauth` 管理回环监听和状态，`oauth-wire` 管理 PKCE、AWS 注册、Kiro 授权交换和续期，`oauth-grant` 管理专属凭据记录。登录页的回环回调不承载推理流量。
- [客户端接口参考](https://github.com/magpie-community/plugins/blob/e38f4f39fe92b1fe14bad14ad38e8b557fa61d44/packages/kiro/index.mjs)：API Key 与会话分别使用对应的模型目录接口，推理使用 `GenerateAssistantResponse`。Magpie 只提供公开源码参考；插件不导入其代码、配置或令牌文件。客户端标识使用 DSH 插件自身的名称和版本。
- [AWS 公共客户端注册](https://docs.aws.amazon.com/singlesignon/latest/OIDCAPIReference/API_RegisterClient.html)；[Kiro 登录方式](https://kiro.dev/docs/getting-started/authentication/)。Kiro 登录页兼容 Kiro 的回环参数和回调格式；登录授权码与 PKCE verifier 只保存在待完成登录的 Host 内存中。
- [CLI 命令](https://kiro.dev/docs/reference/cli-commands/): `chat --list-models --format json`、`login`、`acp --agent-engine=v3 --auth-method=cli`。插件最低版本门槛为 2.37；V3 能力按握手或结构化输出确认，不能由版本号推定所有操作均支持。Windows 发现回退桌面应用布局 `%LOCALAPPDATA%\kiro-cli\run\chat-cli-<version>.exe`，配置 `cliPath` 同样接受该版本化内核名。
- [ACP V3](https://kiro.dev/docs/cli/v3/acp-migration/): 模式、模型和档位的运行时确认；按会话 ID 隔离流，忽略重放分片；以 `session/prompt` 的响应终止。
- [Kiro 配置](https://kiro.dev/docs/configuration/): 独立连接使用独立 `KIRO_HOME`。自定义 Agent 和 permissions 禁用其工具；本地复用检查有无会自动加载的文件配置。此目录是 CLI 配置边界，进程仍在宿主权限下运行。
- [认证和无交互模式](https://kiro.dev/docs/getting-started/authentication/): 浏览器登录可能优先于同时存在的 Key。插件使用独立 `KIRO_HOME` 并只向子进程注入 Key；配置目录不等于跨平台系统认证隔离保证。账户额度绝不通过其他身份兜底；若 CLI 推理身份有疑问，在同一环境以 `kiro-cli whoami` 核对。Key 不进入启动参数、请求转录、设置响应或日志。

## 验收

离线测试（当前验证范围见 [CLI 对照记录](cli-review.md)）：模拟 CLI/ACP 和 Kiro HTTP/AWS 二进制响应，覆盖请求主机限制、凭据边界、模型发现、帧校验、MCP 工具别名及结果回放、CLI 权限拒绝、取消和 DSH 生命周期；新增持久化原子写/锁竞合/损坏容忍/跨实例合并、拉取读取分离/去重/退避/代际失效、额度投影与校验、RPC 新 op 契约、client store 单飞/过期响应丢弃/乐观写回滚、pill 接线、调度器暂停与恢复、开窗白名单与平台 opener、显示名/倍率徽标/旧版判定（真实 Kiro 目录 fixture + AA 核实的外部后继表）、三态启停与恢复推荐、service 写路径（model/recommend/modelSettings 的编辑回调）、ACP usage 投影与上下文窗口学习、直连用量换算（百分比/总数/字符估算）、目录上下文与输出容量字段别名、额度药丸视图投影与接线，以及展开函数组件的渲染冒烟测试（kit 原语与全部面板组件体，捕获 props 简写笔误类运行时错误）。测试状态文件一律临时目录隔离；登录测试关闭自动开窗，不产生真实浏览器副作用。

以下为上游 v0.1.5 之前的历史记录，0.1.6 的回归没有复用这些凭据或重复该在线验收：Alpha 3 的隔离 DSH Host 使用现有的短期会话凭据做真实测试：管理面返回 23 个模型，运行时返回 Claude Sonnet 5.5 的流式文本。两轮工具测试确认发送时使用合法别名，DSH 收到原工具名及参数，回传同一调用 ID 的合成结果后模型返回预期文本。测试期间网络只访问 Kiro 两个 HTTPS 域名，未修改凭据或桌面 Profile。API Key 路径尚未使用真实 Key 测试。

本版本尚未端到端验证：桌面设置页亮/暗色与窄屏渲染、pill 运行时行为、真实账号额度响应。