# Kiro Provider：CLI 对照与额度审查

**结论：账户余额、这次会话用了多少 credits、上下文用了多少 tokens，是三件不同的事。** 本地候选修复了会把缺值画成满额、把一个赠送分项用完报成整个账号耗尽，以及刷新模型绕过额度间隔的问题。插件是 DSH 的 Cordis Host / Web Client bundle，不是另一个 Kiro CLI，也不是 dsh-go 原生 UI 插件。

基线：[上游 v0.1.5 / 5363255](https://github.com/KouzakiUmi/dsh-kiro-provider/commit/5363255042c991f41711130ade7d0f7857f29b48)。工作分支 `fix/cli-usage-ux`；未推送、未发版、未更改现有 Profile 或旧工作副本。

## 1. 在哪里查，代表什么

| 连接 | 额度来源 | 读数与身份 |
|---|---|---|
| 浏览器 OAuth、API Key 直连、手动会话 | 当前连接的 Kiro 管理面 | 状态读不等待上游。无读数时可在后台首采一次；之后按设置间隔采集，刷新模型/选模型不附带额度。自动与手动查询合并，退避与取消不会重复计入连续失败数。连续 6 次实际失败后停止自动查询，手动成功可恢复。 |
| 复用本机 CLI、独立 CLI 登录 | 同一环境的 V3 ACP `_kiro/account/getUsage` | 必须手动刷新且 `initialize` 明确声明该扩展。不发送 `session/prompt`、不创建聊天、不切换身份。CLI 未提供时提示在同一 `KIRO_HOME` 的交互会话用 `/usage`。读数短时有效，换号后应重查；新查询开始、失败或读数过期，不再展示旧账号数字。 |
| CLI API Key（无交互） | 不探测浏览器或其他 CLI 登录的余额 | 显示[账户用量入口](https://app.kiro.dev/account/usage)。CLI 可能优先采用已有浏览器登录；独立配置目录不能证明系统认证隔离。需要强绑定 Key 时可选 API Key 直连；需要核对 CLI 登录时在同环境执行 `kiro-cli whoami`。 |

- **不合计不相容的口径。** 正常的 0 保留；未报告显示 `—`，不生成进度条。只按同一资源、同一单位算比例。总消费混有赠送、加购、试用或超额而无法拆分时，保留“该资源周期总用量（未拆分）”，不拿它除以套餐上限。金额不充当 credits。
- **不误报警。** 套餐、超额、试用和赠送分别标名；某项用尽不是账户停供。使用 80% 对齐 Kiro 的月度预警；90% 是插件本地提醒，不是 Kiro 的扣费或断供规则。重置时间已过时只显示上期读数；试用和赠送到期不是月度重置；CLI 仅返回日历日期时不猜时区。
- **识别旧数据。** 成功读数有时间；直接连接请求失败保留同一身份的上次成功值并标明。没读到过就报查询失败，不画余额。新 OAuth 登录用独立随机缓存命名空间，令牌续期不改变它；仅此类可确认身份的额度才从磁盘恢复。API Key、手动会话、未迁移的老授权及 CLI 额度不跨进程复用。旧投影缺乏证据的零值或超额推断不再沿用。

## 2. 其他逻辑和体验修复

- **选模与出错：** ACP 在发送 prompt 前检查受限模式、选定模型与显式思考档位；CLI 返回配置变更时核对确认值。无交互模式按 JSONL 里的助手片段和终态返回内容，不把诊断、进度或模型回退警告当回答。若 CLI 静默替换模型且不报告，插件无法独立证明实际执行型号。取消、拒绝、达到长度和格式损坏与成功分开处理。
- **上下文不是账单：** 优先使用明确 token 计数。ACP 只给占用/百分比时不填精确总数，没有原生窗口不从百分比反推。直连的 SDK 兼容路径在缺明细时仍可能产生估算计数，旧 DSH 加的 `reported` 标记并不能把它变成服务商账单。DSH 的 256K / 500K / 1M 档位是压缩预算，不会扩容 Kiro，也不应把原生 1M 模型收到 300K 输入误判为超过 256K 的服务端限制。
- **直连流、工具回放与登录：** 按完整帧及校验和解码；累计不同帧报告的输入、输出、缓存而不重复计算；挂起读取时可取消。超长工具结果保留首尾并明确标出省略，不静默丢尾。OAuth 续期区分登录被拒与临时故障，取消发起请求不丢失已轮转的凭据。允许正常 EOF 的协议无法识别恰好落在完整帧边界的静默断流。
- **设置与会话：** 额度药丸与概览共用同一规则。切连接、退出登录、快速换会话/模型、取消授权时，迟到响应不会恢复先前的数据；隐藏设置页停止状态定时器。修复设置页在 React StrictMode 的重新挂载、键盘 Esc 返回焦点及表单可访问名称。倍率不是每条请求的固定价格，旧模型的替代提示只显示当前目录实际存在的型号。

## 3. 证据与边界

**一手资料：** [CLI `/usage`（含会话 credits 的版本说明）](https://kiro.dev/docs/reference/slash-commands/#usage) · [ACP V3 协商和扩展](https://kiro.dev/docs/cli/v3/acp-migration/) · [认证优先级](https://kiro.dev/docs/getting-started/authentication/#authentication-precedence) · [加购与套餐](https://kiro.dev/docs/billing/add-on-credits/) · [月度 80% 通知](https://kiro.dev/docs/billing/proactive-usage-notifications/) · [CLI headless 结构化输出](https://kiro.dev/docs/cli/headless/#structured-output) · [CLI 退出码](https://kiro.dev/docs/reference/exit-codes/) · [ACP 上下文占用语义](https://agentclientprotocol.com/rfds/session-usage) · [Smithy 事件流](https://smithy.io/2.0/aws/amazon-eventstream.html)。

**字段佐证，不当稳定承诺：** [公开 ACP 账户响应示例](https://github.com/cplieger/marotte/blob/v0.2.0/internal/hub/account_usage_test.go)；[AWS 同源 UsageBreakdown 模型](https://github.com/aws/amazon-q-developer-cli/blob/main/crates/amzn-codewhisperer-client/src/types/_usage_breakdown.rs)。公开计费说明不定义每个账号的响应形状，故不把第三方项目的加购字段或人读 `/usage` 输出当成稳定的机器接口。客户端直连接口也不是 Kiro 对第三方插件的兼容保证。

**本次验证不使用真实凭据，不发真实模型请求。** 覆盖构建产物、DSH 注册/卸载、模拟 CLI/ACP 子进程、合成 Kiro HTTP/事件流、模拟 OAuth 回环、资源调度及临时目录中模拟重启后的冷读。另用 React 19 严格模式 + jsdom 对设置页做挂载、刷新、切 tab、读屏名称、Esc 返回和账号信息隐藏的交互检查。DOM 测试不是截图验收。此设备没有安装官方 CLI；未实测 Windows 特有发现路径、真实 OAuth/API Key 的账户对账、实际 CLI 不同版本或桌面/手机亮暗窄屏布局。

**用户可自行做的只读验收：** 选自己的连接，点一次“刷新额度”，在同一账号的 `/usage` 或账户页对照套餐、时间和一个明确的分项；不要用某次 `/usage` 的会话 credits 与月度余额比较。对企业、加购或其它未识别分项，以账户页为准。无需生成聊天，也不要提供 Key、授权链接或令牌。

## 4. 两种安装包与复现

| 候选包 | 匹配的宿主 | 验证重点 |
|---|---|---|
| `0.1.6-mobile.1` | 本机 DSH `0.2.2-rc.1`，Node `24.22.1` | 单独构建，将请求图片预算映射为旧版单图上限。检查实际附件序列化和旧宿主 `reported` 用量结构，以及注册、卸载、账户读取与推理的协议分离。不是放宽主线 engines。 |
| `0.1.6-rc.1` | 主线 DSH `^0.2.3-alpha.3`，Node `^24.22.3` 或 `>=26.13.1` | 保留主线版本要求和图片预算接口；本次用 `24.22.3` 与锁定的依赖运行全量测试。 |

**自动化结果：** 基线 87 项（86 通过，1 项 Windows 专属跳过）。本轮主线 131 项（130 通过，0 失败，1 跳过）；本机宿主 129 项（128 通过，0 失败，1 跳过，另有 2 条仅适用主线的数据结构断言由旧宿主等价用例覆盖）。上述两套同样跳过 Windows 专属的可执行文件发现路径。另有独立的 React 19.3.1 / jsdom 27.4.0 交互验证。

**不要同时安装或给不匹配的包做豁免。** 这里的“手机”指这一组宿主依赖，而不是所有 Android 版本。

现代版：在源码目录按上表准备环境，依次执行 `npm ci --ignore-scripts`、`npm run check`、`npm pack --ignore-scripts`。手机版：备好这两组依赖（`RC1_MODERN_NODE` 可指定现代 Node 的绝对路径），用本机 `24.22.1` 执行 `node scripts/pack-rc1.mjs --pack`；脚本在独立目录跑两套回归，再解包验证，不安装或写入 Profile。旧宿主不运行两条仅定义新版形状的断言，改用相同输入验证旧宿主真实返回值及图片字节预算。

Web 交互检查：构建后可在另一个临时目录装 `react@19 react-dom@19 jsdom@27`，运行 `node scripts/smoke-web.mjs <该临时目录>`。这些开发工具不进入运行时 bundle，不需要真实 Kiro CLI 或账号。
