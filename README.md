# Kiro Provider

在 DeepSeek Harness 的模型选择器中使用 Kiro。插件使用独立路由 `kiro-native`；直连由 DSH Host 请求 Kiro，不依赖 Magpie、网关或 Kiro CLI。

**从 0.1.6 起，手机和主线安装同一个 Cordis 包：`dsh-kiro-provider`。** 宿主最低版本为 `0.2.2-rc.1`，不设置版本上限（新 Core 仍需运行时回归验证）；主线验证基准 DSH `0.2.3-alpha.3` / Node `24.22.3`，也适配已验证的手机组合 **DSH `0.2.2-rc.1` / Node `24.22.1`**。旧宿主的单图字节预算在插件内转换，不需要单独的 `-mobile` 包或版本豁免。通过组合包管理升级同名包；无需清除登录或插件设置。

## 登录和选模型

安装 Kiro Provider 后，打开 **设置 → Kiro Provider → 连接与登录**：

- **IAM Identity Center（组织 Start URL）**：输入组织提供的 AWS Start URL 和 AWS 区域，在浏览器完成组织授权。
- **AWS Builder ID**：在 AWS 登录个人 Builder ID。
- **Kiro 登录页**：在 Kiro 官方页面选择 Google、GitHub、Builder ID 或 IAM Identity Center。使用自有外部身份提供商的组织可在官方 Kiro CLI 登录后复用其登录态。

点击生成的链接，在同一台机器的浏览器完成授权，再返回 DSH。插件保存自己的登录凭据，之后直接调用 Kiro 并按需续期。无需 Magpie 或 CLI。断开登录会删除本插件在 DSH 保存的授权。

**其他登录方式**：

| 连接方式 | 操作 | 对话 |
|---|---|---|
| Kiro API Key 直连 | 将 Kiro API Key 保存到 DSH 凭据，默认引用名 `KIRO_API_KEY`。在插件选择账号所在区域。 | 流式对话、DSH 工具调用、目录声明支持的图片 |
| Kiro 会话凭据直连 | 在 DSH 凭据中保存已取得的 Kiro 会话，默认引用名 `KIRO_SESSION`。区域从账号资料读取。 | 同 API Key 直连 |
| 复用本机 CLI 登录 | 使用 `kiro-cli login` 的现有登录。CLI 可用但 DSH 找不到时，在插件配置设原生二进制绝对路径 `cliPath`。 | ACP V3 文本与思考增量 |
| Kiro CLI 独立登录 | 在终端将 `KIRO_HOME` 指到 DSH 数据根目录下的 `storages/dsh-kiro-provider/managed/kiro-home`，再运行 `kiro-cli login`。进入官方界面选择 Builder ID、Google、GitHub、IAM Identity Center 或组织身份提供商。 | ACP V3 文本与思考增量 |
| Kiro API Key（CLI） | 在 DSH 凭据中保存 Key，只把引用名填入设置。已有浏览器登录可能被 CLI 优先采用；独立 `KIRO_HOME` 不保证隔离系统凭据。若要明确使用 Key，可选 API Key 直连。 | 校验结构化结束事件后返回内容 |

点击 **刷新模型**，按需启停模型，再从 DSH 的 **Kiro Provider** 分组选择。设置分为概览、模型、连接与登录、高级四页。刷新模型只查目录，不会顺带查询额度。目录查询失败时保留本次运行中的上次成功结果；只有带稳定登录命名空间的 OAuth 快照可跨重启恢复，API Key／手动会话／CLI 换号后不会复用旧账户目录。

### Amazon Ergo 思考深度

浏览器登录、手动会话或 API Key **直连**：升级后到 **设置 → Kiro Provider → 模型 → 刷新模型**，无需重新登录。回到会话，在模型选择器选 **Amazon Ergo** 即可切换思考深度。要设置后续请求的默认值，在模型行展开**默认设置**。

- **思考深度**：当前目录声明 `low / medium / high / xhigh / max`。没选就让 Kiro 使用其默认值 `medium`；不是“关闭思考”。如果旧会话显式选过 `off`，改选默认或一个已公布的档位。
- **推理摘要**：可独立选自动、简明或详细。未设置时不发送该参数，Kiro 的默认值是 `auto`；不保证每次都返回可见摘要。
- **输出上限**：64K 是输出容量，不是此路由允许自行调整的范围。CLI/ACP 模式只采用该 CLI 实际公布或协商的能力。

### 额度怎么看

0.1.7 修复了有赠送额度时套餐读数误报「数据不完整」的问题。普通直连积分行按 Kiro 的月度读数显示，`Trial credits` 等赠送行沿用各自的已用量和上限；即使已使用赠送额度，也无需从月度读数中扣除。升级同名组合包后点一次**刷新额度**即可。

| 当前连接 | 查询行为 |
|---|---|
| 浏览器登录 / API Key 直连 / 手动会话 | 概览与会话药丸读本地快照；后台按配置间隔补采，失败退避。连续 6 次实际失败后暂停；手动**刷新额度**成功即可恢复。只有能确认属于同一登录的快照才用于跨重启展示。 |
| 复用本机 CLI / CLI 独立登录 | **刷新额度**才启动 CLI，并在该登录环境的 V3 ACP 明确提供只读账户接口时读取；不发聊天请求，也不轮询 CLI 用量。不支持时，可在同一登录环境运行 `/usage` 或打开账户页。切换 CLI 账号后请重查。 |
| CLI API Key（无交互） | 不借用其他登录账户的数据；查看与该 Key 对应的 [Kiro 账户用量](https://app.kiro.dev/account/usage)。 |

卡片区分**已用、上限、剩余**。`—` 表示 Kiro 没有报告，不表示 0；缺少可比数据时不画进度条。套餐、试用、赠送、超额及不同资源按项展示，**某一项用尽不等于整个账户用尽**。试用显示到期，月度额度显示重置；跨过重置时间不擅自补满。查询失败会注明是否显示上次成功读数。购包字段口径无法验证时不重复累计，请以账户页为准。这是账户读数，不是当前对话消耗；[CLI 的 `/usage`](https://kiro.dev/docs/reference/slash-commands/#usage) 还可显示本次 CLI 会话的 credits（3.1.0 起）。

**模型管理**：显示名自动清理 ID 格式（如 `claude-sonnet-5.5` → Claude Sonnet 5.5，请求 ID 保留在副行）；每行以徽标标注扣费倍率（`x1.30`，按消耗高低着色），会话模型选择器同步显示核心原生倍率徽标；同家族存在更新版本、或经核实的跨世代后继同在目录中的旧版模型默认关闭并挂「旧版」标记，可手动开启；「恢复推荐」一键回到推荐列表。名称/ID 搜索、启用计数、默认 6 条折叠展开；模型行的「默认设置」可保存上下文容量、默认思考档位与输出上限（直连模式），调用时只填充未显式指定的参数。会话输入栏的**上下文窗口调整药丸**提供 256K/500K/1M 快捷档与默认档，按模型持久化、以原生窗口封顶，调整 DSH 的上下文预算（压缩节奏），不改变上游请求。有明确 token 计数时转交给 DSH。Kiro 只报告上下文占用时，插件将它用于本地上下文估计，而不当作本轮准确账单，也不换算成账户 credits。

**高级设置**：额度自动刷新间隔、流空闲超时、请求图片大小上限、登录时自动打开浏览器（默认开启，仅打开 Kiro/AWS 官方授权页）。发起登录时会尝试打开默认浏览器；若未弹出，可点击设置页的授权链接。

## 当前范围

- 直连模式通过 Kiro 的客户端接口读取账号模型目录、额度、发送对话和解码 AWS 事件流。客户端接口变动可能影响接入。直连不会回落到其他客户端或修改客户端标识。
- 本地快照（`storages/dsh-kiro-provider/state.json`，可用配置 `statePath` 改位置）只存模型目录与额度等派生数据，不含凭据；设置保存在插件配置，凭据保存在 DSH 凭据。
- 手动会话凭据为 JSON 字符串：`accessToken`（访问令牌）、`profileArn`（Kiro 账号资料 ARN）、`expiresAt`（Unix 毫秒时间戳）、`method`（`social` 或 `sso`）。仅在 DSH 凭据中填写。手动会话过期后须更新凭据。
- CLI 版本门槛为 `2.37+`（2.x）或 `3.x`，但各版本发布的 ACP 扩展、结构化无交互输出不一定齐全。环境缺少所需能力时报错，插件不自行回退到其它模型或身份。若上游无交互 CLI 完全静默换模，插件无法独立确认最终型号。每轮使用新 Kiro 会话、传入 DSH 文本转录，不支持新的 DSH 工具调用、图片、原生会话续接或可配置的输出上限。
- CLI 模式使用不含 Hooks 和全局 MCP 的 Kiro 登录配置，并关闭 Kiro Web 的 **Apply your cloud configuration to local sessions**。Kiro CLI 管理会话、日志和浏览器登录。独立登录在插件目录下保存 Kiro 状态。
- Alpha 2 的网关模式会迁移到 API Key 直连模式，需要配置 Kiro 凭据后重新刷新模型。模型 ID 从带网关前缀的 ID 改为 Kiro 原始目录 ID，使用旧目录的会话需重新选择模型。

## 开发

运行 `npm ci --ignore-scripts`、`npm run check`，再用 `npm pack --ignore-scripts` 生成 Bundle。协议差异、验证方法、账号复核步骤见 [CLI 对照记录](docs/cli-review.md)，模块职责见 [设计说明](docs/design.md)。
