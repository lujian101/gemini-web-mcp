# 通用语言表

本表登记 `gemini-web-mcp` 领域词义、别名与歧义。涉及领域概念时先读本表；代码、界面与文档对同一事物的叫法以本表为准。职责与登记方式见 `docs/agents/domain.md`，使用步骤见 [技能库与 MCP 桥接使用指南](docs/skills-and-mcp-bridge-guide.md)。

## 基础概念

| 术语 | 英文或标识 | 含义 | 别名与歧义 |
|---|---|---|---|
| 中枢 | Hub | 本应用对外提供的服务端与管理界面的合称 | 也称「桌面中枢」「管理中枢」 |
| 项目 | Project | 在「项目」页主动登记的独立工作区，独占管理项目专属提示词、仓库规范文件勾选、项目级技能扫描、项目级 MCP 桥接作用域及该目录的读取、写入、命令三级权限 | 「项目卡片」「已登记项目」「工作区」指同一对象；与「授权目录」分属不同概念 |
| 授权目录 | Directory Grant | 仅表示文件系统读取放行许可（分「本次会话」内存态与「长期记住」持久化态），用于允许 Gemini Web 访问项目外本地目录；不进入项目列表、不扫描项目级技能、不进入 MCP 桥接作用域，也不出现在 `load_project_context` 的已登记项目清单中 | 也称「普通授权目录」「已授权目录」；可一键升格为「项目」 |
| 红线 | Redline | 不可绕过的路径拦截规则，分内置与自定义 | — |
| 审批窗 | Approval Popup | 工具调用需要人工确认时弹出的置顶浮窗；展示发起方、目标范围、询问原因、各选项的影响与有效期（与审批等待倒计时分开）以及本机浮窗/本地配对页/Gemini 网页提示三者的区别 | 也称「审批浮窗」；与浏览器内输入配对码的本地配对页（建立 OAuth 连接身份）、Gemini 网页确认提示（Google 管理，本机无法观测）相区分 |
| 对话 | Conversation | Gemini Web 侧的一个聊天窗口；请求不携带对话标识 | 「会话」在授权语境中另有含义，见「会话授权」 |

## 授权与连接

| 术语 | 英文或标识 | 含义 | 别名与歧义 |
|---|---|---|---|
| 授权中心 | Authorization Center | 桌面端展示本机能确认的连接/令牌期限，以及项目策略、普通目录、配对会话读取、临时写入与桥接工具放行的作用域和失效条件，并按实际粒度撤销的页面 | 自 `0.18.0` 起提供 OAuth 连接与令牌管理，自 `0.19.0` 起补充目录、写入与桥接授权明细；本机状态不等同于 Google 账户状态，网页端管理另有外链入口 |
| 授权连接 | OAuth connection | 通过浏览器配对页输入一次性配对码建立、按配对标识分组的一组 OAuth 令牌，可包含多枚访问令牌与一枚当前刷新令牌 | 界面「本机 OAuth 连接」；不等同于 Google 账户网页侧显示的第三方连接 |
| 访问令牌 | access token | 调用 `/mcp` 的 Bearer 凭据，默认有效期为 24 小时；续期不吊销旧访问令牌，旧令牌在自身到期前仍可用 | 令牌原文不进入桌面快照或界面；仅展示派生短标识 |
| 刷新令牌 | refresh token | 用于兑换新访问令牌的一次性轮换凭据，默认有效期 30 天，每次续期从续期时刻重新计时并轮换 | 单独撤销只作废该枚；同一次授权已签发访问令牌在各自到期前仍可调用 |
| 令牌标识 | `at_…` / `rt_…` | 授权中心与撤销方法使用的非秘密短标识，由令牌存储哈希派生，仅用于区分与按枚撤销 | 不展示令牌原文或哈希 |
| 连接标识 | `conn_…` | 由配对标识派生的非秘密短标识，用于按连接撤销 | 缺少配对标识的旧令牌不使用连接标识，仅列入「无法归属到连接的令牌」 |
| 本机管理接口 | local management API | 供本机助手按能力与项目范围只读诊断（查询环境、模块、最终上下文、脱敏活动）并在授予 `drafts:propose` 后提议/查看/撤回草稿的独立管理入口；挂在独立 Express 应用并只绑定 `127.0.0.1` 独立端口（默认 48730，默认关闭），同时承载 `/management/v1` REST 与 `/management/v1/mcp` 管理 MCP | 绝不挂载到承接公网转发的 `HubService.app`，带转发头或非回环 socket 一律 404，带浏览器 `Origin` 头 403；与 OAuth 令牌库和桌面 `adminToken` 不通用 |
| 管理 MCP | management MCP | 本机助手通过 MCP 协议访问管理能力的入口（`POST /management/v1/mcp`，无状态 Streamable HTTP）：与管理 REST 共用独立回环端口、同一 `LocalManagementAuthStore` 令牌库、同一 `ManagementQueryService` 与 `PromptDraftService` 实例及能力与项目范围/配额规则 | 固定 10 个查询与草稿提议/查看/撤回工具（8 个只读标注），无发布、批准、拒绝、回滚或基线重比对工具；每请求新建 `McpServer` 不持久化会话；发布/批准/回滚只属于桌面 IPC（与桌面 UI 无发布端点的管理 REST 边界一致） |
| 管理令牌 | management token / `gwm_local_…` | 桌面「安全与权限」本机管理卡片签发的独立 Bearer 凭据；状态文件 `management-auth.json` 只保存 SHA-256 哈希，明文仅签发时显示一次 | 非秘密标识为 `mt_…`；有有效期（默认 7 天，5 分钟–90 天）与 `revokedAt`，每次请求实时检查撤销/到期，撤销立即 401 |
| 管理能力 | `ManagementCapability` | 只读四项 `environment:read`（环境摘要）、`modules:read`（模块正文）、`context:read`（最终上下文正文）、`activities:read`（脱敏活动），以及独立提议能力 `drafts:propose`（提交与查看本令牌自己的规范草稿） | `drafts:propose` 不含批准、发布或回滚能力；只给 `context:read` 时上下文响应省略含活动返回预览的 `lastActualReturn`；跨项目查询未授权 `projectId` 返回 403 且不泄露项目名称、路径或正文 |
| 规范草稿 | prompt draft | 具备 `drafts:propose` 能力的管理身份提交的规范修改建议，独立保存于 `management-drafts.json`，绑定目标模块 `baseRevision` 与目标作用范围模块指纹 `baseScopeFingerprint` 及创建时正文基线 | 草稿不写入 `hub-state.json`；创建、拒绝、撤回删除或桌面删除均不改变生效正文或权限；`freshness.fresh` 为 false 时表示基线或目标范围已过期需重新比较；桌面批准后记录 `appliedModuleId` 与 `publishVersionId` |
| 草稿基线冲突与过期 | draft base conflict / stale draft | 提交时 `expectedBaseRevision` 与目标模块当前 `revision` 不符返回 HTTP 409 `draft_base_conflict`；已落草稿因目标修改、来源确认更新（递增 `revision`）、目标删除或同范围模块增删/改配导致指纹不符时 `freshness.fresh = false` 并给出具体原因 | 草稿只允许 `title`/`content`/`enabled`/`order`/`maxChars` 字段，拒绝目录权限、审批策略、探测事实、来源路径与作用范围扩权字段；文件引用正文不可由文本草稿改写；新建模块草稿目标不能是 `global`（不能进入普通授权目录）；过期草稿批准一律拒绝（`draft_stale`） |
| 桌面批准发布 | desktop draft publish | 仅由桌面 IPC（`hub:approve-prompt-draft`）调用 `HubService.approvePromptDraftOnDesktop` 把待审且基线新鲜的草稿写入目标模块并追加版本历史的事务 | 批准者 `decidedBy` 固定为桌面维护者，绝不来自管理令牌或管理 HTTP；管理 HTTP 无发布/批准/回滚路由（请求返回 404）、管理 MCP 无发布/批准/回滚工具（调用未注册工具返回协议错误）；`existing_module` 只应用 `title`/`content`/`enabled`/`order`/`maxChars` 五个已审字段，`scope`/`projectId`/`source` 保持目标当前值；`new_module` 创建 `custom` 模块（禁止 `global`） |
| 基线重新比对（rebase） | draft baseline rebase | 桌面维护者对 `pending` 过期草稿先预览当前正文与提议正文的实时差异、经内联确认后把草稿 `baseContent`/`baseFields`/`baseRevision`/`baseScopeFingerprint` 更新为当前生效值的操作 | 只更新草稿记录并记 `rebasedAt`/`rebasedBy`/`rebaseHistory` 与脱敏备注，绝不修改生效模块正文；提议正文与展示字段保持提议者提议值不变，`scope`/`projectId` 锁死原目标范围（目标删除或范围已变时拒绝 rebase，不跟随扩权）；rebase 后 `fresh` 恢复 true 才允许再点批准 |
| 规范版本历史 | prompt version history | 持久化于 `prompt-versions.json` 的 append-only 版本记录（`pv_…` 标识、严格递增 `sequence`、`publish`/`rollback` 动作、正文前后快照与 SHA-256、`revisionBefore`/`revisionAfter`、脱敏操作者与说明） | 上限 200 条，超限仅淘汰最早条目且 `nextSequence` 持久化不回退；快照只含 `content` 文本，不含目录授权、三级权限、临时写入许可、来源路径或凭据；管理 HTTP `/context`、`/modules` 不返回版本历史快照 |
| 只恢复正文的回滚 | content-only version rollback | 仅由桌面 IPC（`hub:rollback-prompt-version`）把指定历史版本记录的 `contentAfter` 写回当前模块 `content` 的操作 | 不恢复 `enabled`（模块当前停用则回滚后仍停用并返回 `keptDisabled: true`）、不改 `scope`/`projectId`/`order`/`maxChars`/`source`，绝不恢复已撤销的目录读取或限时写入许可；目标模块已删除返回 `module_deleted` 不重建；成功后追加一条 `action: "rollback"` 历史（`rollbackOfVersionId` 指向被恢复版本），原发布历史与已发布草稿状态均保留 |
| 配对标识 | pairingId | 一次完成浏览器配对后建立、随访问与刷新令牌延续的连接身份；会话级目录读取、项目根会话读取、临时写入与桥接会话放行均按它隔离 | 页面与快照可显示短标识，桌面授权中心不展示令牌原文 |
| 临时写入 | timed write grant | 写入审批窗选择「临时允许写入」且写入成功后，按锚定目录（项目根、授权目录或普通路径）与配对签发的限时免确认写入许可 | 默认 30 分钟，可配 1–240；只免写入确认，不附带读取与命令；可在授权中心按锚定目录与配对逐条收回 |
| 配对会话读取 | pairing session read | 读取审批窗选择「本次会话允许」后按配对记录的读取放行：ask 项目根写入 `projectSessionReadGrants`，普通目录写入会话授权的目录记录 | 无时间期限；只对指定配对有效，服务重启、清空或策略变更后失效 |

## 技能库

| 术语 | 英文或标识 | 含义 | 别名与歧义 |
|---|---|---|---|
| 技能 | Skill | 扫描根直接子目录中含 `SKILL.md` 的一组文档 | — |
| 技能库 | Skills | 桌面端「技能库」页及其背后的 `SkillStore` | — |
| 技能标识 | key | 技能的唯一标识：全局 `global:<目录名>`，项目级 `project:<项目ID>:<目录名>` | 「技能名称」是 frontmatter 的 `name`，可重名 |
| 开启 / 停用 | enabled | 本工具自身的启停开关；停用时技能对模型完全不可见 | 与「模型主动调用」是两个独立属性 |
| 模型主动调用 | model invocation | 是否允许模型自主发现并调用技能；默认读取 `SKILL.md` 的 `disable-model-invocation` | 界面取值「允许主动调用」「仅手动调用」；历史版本曾称 `auto` / `manual` |
| 手动触发 | manual trigger | 由使用者把技能正文、路径或触发指令粘贴进对话 | 不等同于「停用」：停用的技能不能通过 `read_skill` 读取 |
| 技能索引 | skill index | `load_project_context` 附带的已启用技能摘要清单 | 只含名称、来源与一句话简介 |
| 聚焦项目 | focus project | 技能库页当前高亮并默认展开分组的项目 | 「当前聚焦」筛选指同一对象 |
| 扫描根 | skill root | 技能的扫描来源目录：默认全局、自定义全局、项目级三类 | — |

## MCP 桥接

| 术语 | 英文或标识 | 含义 | 别名与歧义 |
|---|---|---|---|
| 桥接 | MCP Bridge | 把本机其他 MCP 服务的工具转发给 Gemini Web 的能力 | — |
| 上游服务 | upstream server | 被桥接的本地 MCP 服务，桥接层以客户端身份连接的一方 | 早期文档与代码注释中的「下游 MCP」指同一对象；阅读旧材料时按「被桥接的本地 MCP 服务」理解 |
| 传输 | transport | 连接上游服务的方式：`stdio`、`streamable-http`、`sse` | 配置导入时的 `type` 字段 |
| 连接签名 | connection signature | 判断两条配置是否为同一连接的依据：`stdio` 取 `command`、`args` 与生效工作目录，HTTP/SSE 取传输类型与 `url` | 不含 `env` 与 `headers` |
| 作用域 | scope | 桥接配置的归属分组：全局，或带项目根目录的项目级 | 只管归属与启停分组，不等同于 `cwd` |
| 项目专属配置文件 | `.gemini-web-mcp/mcp.json` | 项目根目录下本工具自己的项目级 MCP 配置文件 | 扫描时还只读兼容其他工具的项目级配置文件 |
| 生效工作目录 | effective `cwd` | `stdio` 子进程的启动目录：显式 `cwd` 优先；项目级留空取项目根目录，全局留空继承中枢工作目录 | — |
| 网关工具 | gateway tools | 固定暴露的 `list_bridged_tools` 与 `call_bridged_tool` | — |
| 平铺暴露 | flat exposure | 把上游工具以 `mcp__<服务id>__<工具名>` 注册到工具列表顶层；配置字段 `exposeFlat` | 界面文案「同时平铺顶层工具」 |
| 只读判定 | read-only decision | 判定上游工具是否免弹窗：声明 `readOnlyHint: true` 且非破坏性，或在只读白名单内 | 未声明 annotations 的工具按写操作处理 |
| 审批策略 | approval policy | 每个桥接服务的放行策略：`read_auto_write_ask`（默认）、`ask`、`auto` | 界面文案「读自动写弹窗」「每次弹窗」「全自动」 |
| 禁用工具清单 | `disabledTools` | 桥接配置中显式屏蔽的上游工具名称列表；命中工具不向模型暴露且在调用入口硬拦截 | 用于收口上游服务自带的高危越权工具（如 Shell、PowerShell、注册表或绕过红线的文件操作），与 `readOnlyTools` 白名单分属不同职责 |
| 会话授权 | session grant | 审批窗选择「本次会话允许」后获得的免弹窗资格 | 作用范围是桌面中枢本次运行期间，由全部对话共享；不是单个对话；桌面操控的主动操控工具禁止使用无期限会话授权 |

## 桌面操控

| 术语 | 英文或标识 | 含义 | 别名与歧义 |
|---|---|---|---|
| 桌面操控 | Desktop Control | 通过受管 MCP 桥接向 Gemini Web 提供的本机桌面与浏览器通用交互能力，分为只读观察（读取 UI 控件树、窗口列表、截屏）与主动操控（点击、输入、快捷键、切窗）两层 | 业界常称「Computer Use」；与仅限目录和命令的内置工具集分属不同边界 |
| 临时操控许可 | timed desktop control grant | 为桌面操控签发的限时免重复弹窗许可，默认 10 分钟，可配 1–30 分钟，按桥接服务和配对标识（`pairingId`）隔离，全机同时最多 1 枚。许可只保存在进程内存，重启即失效，并可在授权中心撤销。同范围内也放行只读观察 | 受保护窗口门禁和审批期冻结仍生效。不得与无期限的「会话授权」或「全自动」混淆 |
| 受保护窗口 | protected window | 主动操控的目标拦截集合，通过前台进程、窗口标题、`gemini.google.com` 地址、OAuth 授权路径及窗口坐标识别本中枢窗口、本地 OAuth 配对授权页与 Gemini Web 对话页。审批窗显示时所有桌面转发均被冻结 | 自 0.36.0 起按工具焦点依赖区分：前台为 Gemini Web 仅拦截键鼠注入类；显式目标 `App` 仍拦参数目标与坐标，通知/剪贴板不定位窗口故豁免窗口匹配。窗口标题和前台信息依赖操作系统探测，不能代表完整应用白名单或桌面沙箱 |
| 紧急熔断 | kill switch | 许可生效期间显示的不抢焦点状态胶囊及全局停止热键，触发后撤销临时操控许可并中断仍在途的调用 | 优先热键为 `Ctrl+Alt+Shift+F12`，失败时尝试 `Ctrl+Alt+Shift+F11`。已由上游完成的操作无法撤销 |

## 额度与调用审计

| 术语 | 英文或标识 | 含义 | 别名与歧义 |
|---|---|---|---|
| 额度窗口 | quota window | Gemini Web 网页版账号的用量限制窗口，分为 5 小时窗口与 7 天周限额，各含剩余比例与下次重置时间 | 数据来自 `gemini.google.com/usage`；与 Gemini API 密钥配额、Antigravity 额度相互独立 |
| 活动流水 | activity log | 记录工具调用与审批结果的滚动缓存，持久化于状态目录 `activity-log.json`，最多保留最近 100 条；每个到达本机的工具请求恰好一条，含被服务端拒绝的未知工具与不合法参数 | 界面卡片称「最近调用与审批动态」；重启与覆盖重装后保留 |
| 审批来源 | `approvalSource` | 裁决本次请求的规则代号。读取缓存命中细分为项目读取策略自动允许、项目会话放行、长期授权目录、会话授权目录；请求在进入权限判定前结束时记为 `not_decided` | 桥接调用失败时保留判定来源，失败原因看说明与执行结果；弹窗交回非本次提供的选项、脚本故障或异常退出记为 `prompt_error`（显示「未获有效审批决定」，按拒绝处理但不冒充人工点拒绝）；返回给模型的 `approval` 字段仍是 `cached` 或浮窗选项，不随细分变化 |
| 判定依据 | `decision` | 活动记录中裁决本次请求的依据：判定结论、本次调用凭哪份授权放行及其覆盖的目录、服务或工具与失效条件、浮窗等待上限与浮窗选项快照（`prompt`），以及本次放行新签发的授权 | 按裁决当时的状况记录，之后的授权变化不改写旧记录；不含配对标识（浮窗现场配对短标识也不落盘）；自 0.19.0 起 `prompt` 含当时选项说明，更早记录只有 `timeoutSeconds` 或没有 `decision` |
| 执行结果 | `execution` | 判定之后工具是否真的执行：`succeeded` 已执行且成功，`failed` 已尝试执行但未成功（含上游返回 `isError` 或非零退出），`not_run` 未执行（未放行跳过、未进入权限判定、队列满未转发或发送前取消），`unknown` 结果未知（已转发上游超时/连接中断/被中断或处理器异常退出，无法确定最终是否完成） | 与状态标签相互独立：命令非零退出仍显示「放行」而执行结果为 `failed`；`not_run` 不等于 `failed`，`unknown` 既不能当成功也不能当未执行；记录未保存 `execution`（旧记录）时更不能从 `status: allowed` 推断成功 |
| 参数预览 | args preview | 工具调用入参经密钥脱敏与长度截断后的预览文本 | 审批浮窗与动态展开详情共用同一脱敏规则 |
| 返回预览 | response preview | 工具返回给 Gemini Web 的内容截取（至多 4 KB）、总长度与截断标记，以及退出码、行数、命中数等关键指标 | 不保存完整大文件或超长命令输出；可在「安全与令牌」关闭 |

## 上下文与执行环境

| 术语 | 英文或标识 | 含义 | 别名与歧义 |
|---|---|---|---|
| 执行环境摘要 | runtime environment summary | `load_project_context` 按桌面勾选附带的本机命令环境探测事实：系统、架构、实际解释器及版本、编码与执行限制，返回于 `mergedText` 与结构化 `runtimeEnvironment` | 不包含账号、主机名、网络地址、路径清单和环境变量；探测失败或未完成时保留未知状态 |
| 环境字段选择 | `runtimeEnvironmentFields` | `config.json` 中保存的执行环境摘要字段启用列表，默认五项全部启用 | 在桌面「安全与权限」页切换，关闭后下一次上下文返回立即省略 |
| 开发工具版本 | dev toolchain | 按需启用的固定白名单工具（Git、Python、Node.js、pnpm、uv）版本探测结果，展示来源（探测事实）、刷新时间与状态，返回于 `mergedText` 与结构化 `toolchain` | 仅以固定 `--version` 调用白名单程序，不执行项目提供的探测指令；默认不启用 |
| 开发工具选择 | `toolchainTools` | `config.json` 中保存的开发工具启用列表，默认空 | 在桌面「安全与权限」页按工具勾选，取消勾选后旧缓存不再进入返回 |
| 工具人工建议 | `toolchainSuggestions` | 维护者为开发工具补充的文字建议，含更新时间，与探测事实分开展示和返回 | 不覆盖探测版本或失败状态；文本为空的建议不保存 |
| 最终上下文预览 | context preview | 桌面「上下文预览」页按当前配置与所选范围（全局、项目或普通授权目录）生成的待发送正文、章节顺序与来源、章节性质、截断/重复影响位置、潜在冲突定位及估算用量；由 `context-assembly.ts` 与工具共用组装规则 | 与 `load_project_context` 同配置同输入时 `mergedText` 一致；纯读取，不调用工具、不签发项目会话或桥接上下文、不写活动记录 |
| 规范模块 | prompt module | `hub-state.json` v3 `promptModules` 中的上下文文本单元，含标题、正文、启停、作用范围、排序值、字符上限（`maxChars`，空为不限长）与 `revision` 版本号，可携带 `source` 文件来源绑定；原全局提示词和原项目专属提示词在加载时自动迁移为对应模块并保持正文与旧字段同步 | 模块来源内容只作为文本发送，不改变目录访问或工具审批策略；旧全局/项目模块不可删除但可停用，自定义与文件来源模块可删除 |
| 独立规范副本 | file copy | 从本机 `.md` 文件复制正文到模块 `content` 中独立维护的模块（`sourceKind: "file_copy"`），源文件后续变化不影响副本正文 | 副本可手工编辑；显式点击「确认用源文件覆盖副本」后才采用源新版本 |
| 受控文件引用 | file reference | 正文 `content` 固定保存「最近一次获批快照」的文件引用模块（`sourceKind: "file_reference"`），组装器只读该快照，从不按源路径实时读文件 | 源变更须经差异审阅并确认后才替换获批正文；拒绝保留原批准版本；引用正文不可绕过审阅手工改写 |
| 来源绑定与快照确认 | source binding / hash-bound confirm | 模块 `source` 记录 `selectedPath`、`approvedRealPath`、`selectedWasSymlink` 与获批哈希；导入与确认更新均要求携带刚才预览/审阅的 `expectedSha256`/`expectedCandidateHash` 与 `realPath`，落盘前重读比对 | 审阅后源文件再次变化或路径改指时拒绝写入未审正文；链接改指、文件丢失或红线命中时先门禁拦截，不读取异常源正文 |
| 章节选择器 | `SectionSelector` / `sectionSelection` | 按祖先链「层级 + 标题文本」序列标识一个 Markdown 章节（选中章节包含其下属子节），存入模块 `sectionSelection.selectors`；`content` 保存所选章节的已获批提取正文 | 不使用行号或同名兄弟序号定位；父子重叠选择被拒绝；`selectors` 绝不接受模糊匹配 |
| 章节失配与同名歧义 | `section_missing` / `section_ambiguous` | 源文件中所选标题被删除/改名（0 处匹配）或同一祖先路径下出现多个同名同级标题（>1 处匹配）的状态 | 不返回全文候选、不显示确认采用按钮、确认更新与提取均抛错拒绝；仅提示重新选择，显式选 `null` 恢复整文件也必须经差异预览确认 |
| 模块作用范围 | `PromptModuleScope` | 规范模块的适用范围：`global` 作用于全局调用、全部项目与普通授权目录（与旧全局提示词一致）；`projects` 只作用于各已登记项目上下文；`project` 只作用于 `projectId` 指定的一个已登记项目 | 普通授权目录不获得 `projects` 或 `project` 范围模块，不因此升格为项目 |
| 模块排序锚点 | context anchor order | 非模块章节在统一组装序列中的固定排序值：当前项目/目录标识 200、仓库规范文件 400、技能索引 500、桥接摘要 600、执行环境 700、开发工具 800；模块按 `order` 值插入（旧全局默认 100、旧项目默认 300） | 相同排序值按列表先后稳定排列；「上移/下移」只交换相邻两模块相对次序 |
| 章节性质 | `ContextSectionNature` | 预览章节的内容性质标签：`human_rule`（人工规范/建议：提示词模块与仓库规范文件）、`system_fact`（系统事实/本机状态：技能索引、桥接摘要、执行环境与工具探测）、`context_target`（当前项目/目录范围标识） | 冲突定位只对「已实际进入预览正文的」系统事实与人工规范做确定性比对 |
| 模型采用 | model adoption | 模型是否阅读、理解或遵循返回的上下文；本机无法观测，统一标为未知 | 与「预览」「实际返回」区分；未请求上下文的会话不会获得正文 |

## 通信说明与确认渠道

| 术语 | 英文或标识 | 含义 | 别名与歧义 |
|---|---|---|---|
| 通信说明图 | communication guide / `CommunicationGuidePanel.tsx` | 「学习与指南」中的通信原理与授权实验仅模拟操作。「当前状态」展示实际观测，由纯映射 `src/core/communication-guide.ts` 生成 8 个节点、两套公网方案对比与三类确认界面模型 | 展示一般流程与当前状态，不等于历史回放，也不替代活动详情的判定说明 |
| 说明图三态 | `GuideStatusKind`（`current` / `schematic` / `unknown`） | 节点与渠道的状态性质标签：「当前状态」基于当前快照或带观测时间的探测结果；「示意」为一般流程或按需分支说明，不代表每次实际路径；「未知」表示尚未探测或本机不可观测 | 与配色基调 `GuideTone`（`ok`/`warn`/`danger`/`muted`/`unknown`）配合但绝不只靠颜色区分：当前探测未通过为 `current` + `danger`，状态徽标文字写明「当前状态 · 公网探测未通过」 |
| 观测时间 | `observedAt` / `HubSnapshot.generatedAt` | `observedAt` 是该条状态结论对应的实际观测时刻（公网探测取 `lastPublicProbe.observedAt`，快照配置/运行计数取快照生成时间）；`generatedAt` 由 `HubService.getSnapshot` 写入快照 | `observedAt` 为 `null` 时不显示伪造时间（显示「尚无观测记录」或「一般流程示意」）；纯函数内部不调用系统时钟，界面倒计时跳动不刷新节点观测时间 |
| 最近公网探测 | `lastPublicProbe` | `HubService.probePublicUrl()` 最近一次在本进程内对 `<publicBaseUrl>/health` 发起的探测结果（含 `observedAt`），仅保存在进程内存并随快照下发 | 不落盘、不写入 `hub-state.json` 或任何新状态文件，应用重启后重置为 `null`（未探测未知）；本机经公网域名探测通过不等于 Google 云端已完成 MCP 会话调用，也不保证此后持续可达 |
| 历史证据 | historical evidence | 单条活动记录落盘或内存中当时已保存的字段（`timestamp`、`status`、`approvalSource`、`waitMs`、`decision`、`execution`、`durationMs`、`summary`、参数/返回预览等） | 历史证据只描述该次记录时刻的状态：之后收回授权、修改项目策略或重启服务都不会改写历史证据本身；字段缺失（旧记录未存 `decision`/`execution`/浮窗选项快照）属证据不足，按规则标有限结论或未知，绝不拿当前权限补齐 |
| 三类确认界面 | 本地配对页 / Gemini 网页提示 / 本机桌面浮窗 | 三种容易混淆的确认或授权入口：浏览器本地配对页由本机中枢 OAuth 服务管理（只建立 OAuth 连接身份）；Gemini 网页确认提示由 Google 管理（状态恒为未知、本机不可观测且不能在本机收回）；本机桌面浮窗由本机桌面应用弹出（决定本次本机操作放行与明示授权选项） | 复用 `approval-explanation.ts` 的 `APPROVAL_CHANNEL_NOTE`/`APPROVAL_CHANNEL_POINTS` 结论：三者管理方不同、互不替代，本机放行不代表网页已确认，网页确认也不代表本机已放行 |
| 只读活动回放 | activity replay / `buildActivityReplay` / `ActivityReplayPanel.tsx` | 从活动详情或「学习与指南 → 调用回放」进入的单次调用判定回放：纯函数 `src/core/activity-replay.ts` 只按该条历史记录 `entry` 的已存字段把「网页发起 → 到达本机 → 入口门禁 → 权限裁决 → 桌面浮窗 → 工具/桥接执行 → 结果返回」固定七步标为经过、跳过、拒绝/拦截、失败点或未知，并展示与「判定说明」同源的放行依据和历史脱敏预览 | 别名「单次只读回放」「只读回放」；回放不执行工具、不读盘补预览、不改授权、不写日志、不读当前权限倒推；与通信说明图（一般流程）、运行状态（快照观测与带时间探测）三者不能相互替代；见 [ADR 0007](docs/adr/0007-read-only-activity-replay-historical-evidence.md) |

## 状态文件

| 文件 | 内容 | 备注 |
|---|---|---|
| `hub-state.json` | 正式项目与普通授权目录（长期）、原全局提示词镜像、规范模块 `promptModules`、自定义红线 | `version: 3`；自动兼容加载 v1/v2 并映射为规范模块，旧 `globalPrompt`/`projectPrompt` 字段保留为模块镜像；严禁入库 |
| `skills-state.json` | 技能自定义扫描根、已开启技能、模型主动调用覆写 | `version: 3`，自动迁移 v1、v2 |
| `mcp-bridges.json` | 桥接上游 MCP 配置清单 | `version: 1`；环境变量与请求头可能包含密钥，严禁入库 |
| `activity-log.json` | 最近 100 条工具调用与审批动态（含审批来源、判定依据、执行结果与可选的参数预览、返回预览） | `version: 1`；独立于 `hub-state.json`，避免高频调用改写项目配置；旧版本写入的条目缺少判定依据与执行结果 |
| `gemini-web-cookie.json` | 从系统浏览器复制的 Gemini Web 登录 Cookie | `version: 1`；`mode: 0600`，用于拉取额度窗口，严禁入库 |
| `management-auth.json` | 本机管理令牌的 SHA-256 哈希、能力列表、项目范围、到期与撤销时间 | `version: 1`；`mode: 0600`，永不保存明文令牌；与 `auth-state.json` 完全分离，严禁入库 |
| `management-drafts.json` | 助手提交的规范草稿（提议者令牌标识、脱敏依据、目标、基线正文与范围指纹、提议修改、差异、状态与决定备注，以及 `appliedModuleId`/`publishVersionId`/`rebasedAt`/`rebaseHistory` 发布与重比对审计字段） | `version: 1`；独立于 `hub-state.json`，草稿增删改拒绝与基线重比对都不改写生效规范；桌面批准发布时与 `hub-state.json`、`prompt-versions.json` 同事务写入并补偿；严禁入库 |
| `prompt-versions.json` | 规范模块发布与回滚的 append-only 版本历史（`versionId`、`sequence`、`action`、模块与归属展示字段、`draftId`/`rollbackOfVersionId`、脱敏 `actorLabel`/`note`、前后 `revision` 与正文快照及 SHA-256） | `version: 1`；`mode: 0600` 原子写入；持久化 `nextSequence` 单调递增，上限 200 条只淘汰最早条目；仅保存正文快照不保存任何权限/授权/凭据，回滚不删除历史；哈希不符坏条目加载时跳过；严禁入库 |
