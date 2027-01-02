---
title: 架构与模块设计
created: 2026-12-16
updated: 2026-12-29
type: reference
tags: [architecture, mcp, oauth, electron, skills, mcp-bridge]
tier: 2
status: active
sources: [internal]
confidence: high
module: meta
lifecycle: current
aliases: [项目架构, 技术栈说明, 模块职责]
---

# 架构与模块设计

[English](architecture.en.md) | **简体中文**

`gemini-web-mcp` 采用「本地回环服务端 + Electron 桌面管理中枢 + 公网 HTTPS 隧道」的三层分离架构，确保本地文件系统操作仅在显式授权与实时审批下暴露给 Google Gemini Web。

## 整体链路

```text
Google Gemini Web (Cloud)
   │  1. OAuth 2.1 (PKCE S256 + RFC 7591 DCR)
   │  2. Stateless Streamable HTTP POST /mcp (Bearer Token)
   ▼
Public HTTPS Entry (443)
   ├── Option A: Tailscale Funnel (--https=443 -> http://127.0.0.1:48800)
   └── Option B: Custom Reverse Proxy (Cloudflare Tunnel / Caddy / Nginx)
   ▼
Loopback HTTP Server (127.0.0.1:48800, Express 5)
   ├── /health                        公网连通自检与状态探针
   ├── /.well-known/* & /oauth/*      RFC 9728 / OAuth 2.1 授权与令牌轮换
   ├── /mcp                           无状态 MCP 路由（暂停开关可立即返回 503）
   └── /admin/*                       仅限本机回环 + adminToken 的控制接口
   ▼
HubService & Security Gates
   ├── Built-in & Custom Redlines     磁盘根、系统目录、敏感凭证路径硬拦截
   ├── ProjectStore                   项目工作区与普通授权目录双实体：Read / Write / Command 策略、目录授权与规范文件附带
   ├── SkillStore                     本地技能多源扫描、启停开关与「模型主动调用」白名单
   ├── McpBridgeManager               常驻上游 MCP 客户端连接池、工具缓存、并发排队与超时
   └── ApprovalPrompter               未命中放行缓存时阻塞当前工具调用，弹出置顶审批窗
```

## 技术栈选型

| 层级 | 核心技术 | 职责说明 |
|---|---|---|
| 运行时与语言 | Node.js >= 20、TypeScript 5.9（ESM） | 主进程与无头服务使用原生 ES 模块，统一通过 `tsc` 编译 |
| HTTP 与协议层 | Express 5、`@modelcontextprotocol/sdk`、Zod 3 | 承载 `/oauth/*`、`/health` 与无状态 `StreamableHTTPServerTransport` `/mcp` |
| 桌面容器 | Electron 35（`contextIsolation: true`） | 托管系统托盘、管理主窗、预热无边框置顶审批窗与安全 IPC 桥 |
| 渲染界面 | React 19、Vite 6、`lucide-react` | 构建主管理中枢（`index.html`）与独立审批浮窗（`approval.html`） |
| 测试与打包 | Vitest 3、`tsx`、`electron-builder` 26 | 集成测试、无头 CLI 调试入口与 Windows NSIS/便携版打包 |

## 目录结构

```text
gemini-web-mcp/
├── src/
│   ├── version.ts               # 应用版本单一常量 HUB_VERSION（package.json 同步维护，McpServer 与管理 API 共用）
│   ├── config.ts                 # 状态目录解析、Tailscale CLI 检测、Funnel 443 开关与 /health 自检
│   ├── index.ts                  # 无头服务入口（pnpm probe）与集成测试辅助导出
│   ├── auth/
│   │   ├── oauth.ts              # RFC 9728 元数据、RFC 7591 DCR、PKCE S256 与令牌签发/刷新路由
│   │   └── store.ts              # AuthStore（SHA-256 哈希令牌持久化、连接与令牌摘要、按令牌/连接撤销）与 PairingManager（一次性配对码）
│   ├── approval/
│   │   ├── popup.ts              # ApprovalPrompter 接口及无头模式 PowerShell TopMost 降级弹窗
│   │   └── store.ts              # 路径规范化（realpath 防逃逸）与不可绕过内置红线校验
│   ├── core/
│   │   ├── user-config.ts        # 外部 config.json 读取、v1->v2 迁移、locale 偏好、内容预览、执行环境字段与开发工具选择开关、回环地址校验
│   │   ├── i18n.ts               # 主进程、渲染层与 OAuth 授权页共用的强类型中英文词典、语言偏好解析与插值工具
│   │   ├── projects.ts           # 项目工作区与普通授权目录双实体存储/裁决：三级权限、目录授权（session/forever）与升格/降级、配对会话读取与限时写入明细及逐条收回、规范文件扫描、全局提示词默认模板与旧版模板自动升级、活动流水滚动持久化（activity-log.json）
│   │   ├── activity-preview.ts   # 工具出口返回预览截取（4 KB）、内联二进制折叠、关键指标提取与凭据脱敏
│   │   ├── gemini-quota.ts       # Gemini Web 额度模型、jSf9Qc / getUsageInfo 解析器与轮询状态机
│   │   ├── skills.ts             # 本地技能多源扫描（兼容 Junction/Symlink）、启停与模型主动调用双属性、状态迁移与防逃逸读取
│   │   ├── mcp-bridge.ts         # 本地 MCP 转发桥接管理器（stdio/HTTP/SSE、作用域、多源只读发现、容错导入、并发排队、脱敏与按配对/项目作用域列出和收回会话放行）
│   │   ├── tools.ts              # 本地文件与 Git 安全操作实现：目录遍历、带行号的分页文本读取、glob 与 grep_search 双引擎搜索、整文件写入与局部编辑的准备及原子落盘、Git 只读
│   │   ├── command-output.ts     # 命令流式执行（PowerShell -EncodedCommand 与 UTF-8 编码前置）、共享解释器启动规格、尾部截断与隔离输出日志、超时或中止后的进程树清理
│   │   ├── runtime-environment.ts # 按 run_command 实际解释器探测系统、架构、版本、编码与执行限制，按桌面勾选字段组装上下文摘要
│   │   ├── toolchain.ts          # 固定白名单开发工具（Git/Python/Node.js/pnpm/uv）版本探测、缺失/超时状态、按选择缓存与人工建议组装
│   │   ├── context-assembly.ts   # load_project_context 与桌面预览共用的上下文分节组装（规范模块 + 固定锚点排序、来源、性质与截断说明单一来源）
│   │   ├── prompt-modules.ts     # 规范模块模型、作用范围过滤、输入校验、落盘归一化与 Unicode 码点限长截断
│   │   ├── prompt-source-files.ts # 受控 Markdown 来源读取：绝对路径/扩展名/红线前置门禁、realpath 与符号链接身份核验、大小与 NUL 限制、读后再核链接
│   │   ├── markdown-sections.ts  # Markdown 标题树解析（ATX/Setext、围栏与缩进代码排除）与基于祖先链 (level,title) 选择器的提取、重叠/缺失/歧义判定
│   │   ├── text-diff.ts          # 有界行级差异（前后缀收敛 + 预算内 LCS，超预算安全回退，长未变段折叠）供来源/章节/草稿/发布共用
│   │   ├── context-conflicts.ts  # 人工规范写死版本与系统探测事实不一致、跨规范相反指令的确定性定位
│   │   ├── context-preview.ts    # 只读最终上下文预览：目标解析、章节来源与性质、截断位置、重复文本与潜在冲突定位、非精确估算与实际返回记录
│   │   ├── approval-explanation.ts # 审批浮窗/降级弹窗/活动详情共用的选项集合、选项归一化、影响与有效期说明及快照构造
│   │   ├── file-write-queue.ts   # 跨无状态请求的模块级同文件写入与编辑串行队列，排队期间响应请求中止
│   │   ├── bridge-import.ts      # 生成导入预览、复核来源与修复内容、逐项持久化
│   │   ├── management-query.ts   # 本机管理只读查询服务：能力裁剪、项目范围隔离、活动二次脱敏与命令失败环境缺项分析（HTTP 与管理 MCP 共用）
│   │   ├── prompt-drafts.ts      # 规范草稿服务：白名单字段校验与凭据脱敏、基线 revision 与范围指纹绑定、过期检测、桌面拒绝/删除、发布前状态校验与标记、rebase 基线重比对与事务补偿快照（management-drafts.json）
│   │   ├── prompt-versions.ts    # append-only 规范版本历史存储（prompt-versions.json，mode 0600）：正文前后快照与 SHA-256 核验、nextSequence 单调递增、200 条上限淘汰与轻量摘要
│   │   ├── local-management-auth.ts # 管理令牌哈希存储（management-auth.json，mode 0600，仅存 SHA-256）与按能力/项目范围/到期/撤销实时鉴权
│   │   ├── management-server.ts  # 独立管理 Express 应用与 127.0.0.1 监听（仅 /management/v1，承载 REST 与 /management/v1/mcp 管理 MCP；转发头与非回环 404、Origin 403、停用 503；未匹配路径统一 404，无发布/回滚路由）
│   │   ├── management-mcp.ts     # 本机管理 MCP 无状态工具服务：createManagementMcpServer 固定注册 10 个查询与草稿提议/查看/撤回工具，复用 ManagementQueryService 与 PromptDraftService（无发布/批准/回滚/重比对工具）
│   │   ├── mcp-server.ts         # 注册 13 个 MCP 工具（9 个内置、2 个技能、2 个桥接网关）并通过 AsyncLocalStorage 在出口统一捕获审计预览
│   │   └── hub-service.ts        # 组合 Express、OAuth、MCP、ProjectStore、McpBridgeManager 与 GeminiQuotaService，推送连接摘要、定时通知令牌到期，并在快照中输出各类授权明细
│   └── electron/
│       ├── main.ts               # Electron 主进程、托盘菜单（含剩余额度展示与手动刷新）、前台感知调度、预热审批浮窗与执行环境/开发工具探测、IPC
│       ├── tray-content.ts       # 不依赖 Electron 的托盘菜单标签、额度摘要与悬停提示纯构造函数（便于双语单测）
│       ├── gemini-quota-session.ts # 浏览器 Cookie 同步、直连 RPC 快路径与隐藏窗口渲染官方用量页兜底
│       ├── preload.cts           # 向渲染层暴露受控 window.geminiHub API
│       └── tray-icon.ts          # 运行中 / 已暂停 / 等待审批 三态托盘图标绘制
├── renderer/
│   ├── index.html                # 主管理界面入口
│   ├── approval.html             # 无边框审批弹窗入口
│   └── src/
│       ├── App.tsx               # 导航壳层、居中品牌区、侧边栏额度卡片、界面语言热切换与实时快照订阅
│       ├── i18n.tsx              # 渲染层语言上下文 Provider 与 useI18n 钩子
│       ├── QuotaCard.tsx         # 5 小时窗口与 7 天周限额剩余比例进度条、重置倒计时及登录入口
│       ├── ApprovalApp.tsx       # 审批浮窗：发起方/目标范围/询问原因、逐项影响与有效期选项卡、倒计时与本机浮窗/配对页/网页提示区分
│       ├── ActivityList.tsx      # 可展开的工具调用与审批审计明细（关键指标、参数预览、返回预览与复制）
│       ├── PromptDraftsPanel.tsx # 规范草稿审阅面板：提议者/依据/范围/差异展示、桌面拒绝/删除、批准发布（带 expectedCurrentRevision）与过期实时差异重比对确认
│       ├── PromptVersionHistoryPanel.tsx # 版本历史与回滚面板：按模块筛选、序号/动作/哈希摘要、按需详情差异、只恢复正文的内联确认回滚与已删除模块禁回滚提示
│       ├── types.ts              # 渲染层与 preload 共享 TypeScript 契约
│       ├── styles/theme.css      # 深色主题样式与响应式布局规则
│       └── views/
│           ├── DashboardView.tsx # 连接总控、4 步上手检查条、Tailscale 诊断与配对窗口
│           ├── GuideView.tsx     # 应用内网络条件、公网通道与首次绑定引导页
│           ├── ProjectsView.tsx  # 纯工作区视角的项目列表、读写命令三级开关、规范文件与项目技能快捷开关及「移除项目」内联确认
│           ├── PromptsView.tsx   # 规范模块管理页：排序/上移下移、启停、字符上限、作用范围、来源说明、新增/删除自定义模块，以及草稿审阅/批准发布/重比对与版本历史回滚入口
│           ├── ContextPreviewView.tsx # 全局/项目/普通授权目录切换的最终上下文预览、内容顺序与来源、章节性质、截断/重复定位、冲突跳转、非精确估算及预览/实际返回/模型采用区分
│           ├── SkillsView.tsx    # 本地技能库可滚动分组树、双独立属性管理与全文/路径/指令一键复制
│           ├── McpBridgeView.tsx # MCP 桥接服务管理、导入中心入口与工具只读白名单
│           ├── AuthorizationCenterView.tsx # 授权中心：连接与访问/刷新令牌期限、四档影响范围撤销、旧令牌归属标记、Google 账户外链与授权明细面板
│           ├── AuthorizationGrantsPanel.tsx # 授权中心授权明细：项目策略、普通目录、配对会话读取、临时写入与桥接工具放行的作用域、失效条件和逐条撤销
│           └── SecurityView.tsx  # config.json 偏好设置、本机管理入口卡片（`ManagementAccessCard.tsx`）、执行环境字段勾选、开发工具版本勾选/刷新/人工建议展示、内置/自定义红线与已授权目录（非项目）管理
├── scripts/
│   └── approval-dialog.ps1       # 无头服务模式下使用的 WinForms TopMost 弹窗脚本
├── tests/
│   ├── core.test.ts              # OAuth、MCP 工具、项目策略、红线拦截与配置迁移集成测试
│   ├── directory-grants.test.ts  # 项目/授权目录双实体隔离、跨双表最深路径优先裁决、配对隔离、父目录合并、降级/升格与 v1→v2 迁移测试
│   ├── context-preview.test.ts   # 最终上下文预览与真实工具返回一致、普通目录隔离、截断/重复定位、估算标注与未请求上下文验证
│   ├── connection-center.test.ts # 授权中心连接/令牌摘要、单令牌与单连接撤销、轮换/到期同步与旧令牌归属标记
│   ├── grant-center.test.ts      # 授权中心目录、会话读取、临时写入与桥接放行明细、配对隔离、逐条撤销、清空边界与重启前后显示
│   ├── skills.test.ts            # 本地技能扫描、Junction 兼容、白名单隔离与防逃逸集成测试
│   └── mcp-bridge.test.ts        # 本地 MCP 桥接生命周期、平铺 Schema、审批门控与并发队列测试
├── docs/                         # 架构设计、网络配置指南、技能库与 MCP 桥接使用指南；docs/adr/ 存放架构决策记录
└── config.example.json           # v2 外部配置文件结构范例
```

## 关键机制说明

### 1. 无状态 Streamable HTTP MCP

Gemini Web 客户端以无状态短请求为主，`createMcpHttpHandler` 在每次 `POST /mcp` 时构建轻量 `McpServer` 实例并挂载 `StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })`，响应结束即关闭传输与服务实例，避免长连接状态漂移或重启失联。

### 2. 预热审批窗与串行队列

`ElectronPopupPrompter` 在应用启动时即创建隐藏的 `approval.html` 无边框窗口（`alwaysOnTop: true`）。真实调用需要人工确认时，请求进入单队列串行弹出，避免并发弹窗互相覆盖；同时在 `timeoutSeconds`（默认 15 秒，可配 15–120 秒，低于 Gemini Web 约 20 秒的客户端调用上限）到期前自动回落为拒绝并关闭浮窗。浮窗的选项集合与说明统一由 `src/core/approval-explanation.ts` 计算：读取提供「仅本次允许」「记住此目录（免弹窗读取）」（受 `allowForever` 控制）「本次会话允许」「拒绝」，写入提供「仅本次允许写入」与按 `writeGrantMinutes` 动态命名的限时写入选项（加「拒绝」），命令只提供「仅本次允许执行」「拒绝」，桥接提供「仅本次允许」「本次会话允许此工具」「拒绝」。浮窗逐项标明每个选项的影响和有效期（与审批等待倒计时分开），并展示发起方、目标范围、询问原因及「本机浮窗 / 本地配对页 / Gemini 网页提示」三者区别。Electron 主进程 `approval:decision` IPC 只接受该次请求实际提供的选项（或 `timeout`），非法值直接忽略不结算；无头模式 WinForms 降级弹窗（`scripts/approval-dialog.ps1`）同样按 `buttons` 列表动态渲染按钮，并在 `WindowsPopupPrompter` 与 `mcp-server.ts` 的 `askForApproval` 经 `normalizeApprovalDecision` 把越权选项、脚本故障或无法识别的输出归为 `prompt_error`（活动详情显示「未获有效审批决定」、未执行、不留授权，不冒充人工主动拒绝），人工点击拒绝仍记为 `deny`、倒计时结束仍记为 `timeout`，保证 `approvalSource`、`decision.verdict` 与界面结论一致。各门禁以 `isApprovalAllowedForOperation` 正向判定是否放行，拒绝类结果统一经 `describePromptRefusalSummary` 表述。

### 3. 个人数据与仓库隔离

所有运行期数据保存在仓库外状态目录（Windows 默认 `%LOCALAPPDATA%\gemini-web-mcp\`，可用 `GEMINI_MCP_STATE_DIR` 覆盖）：

- `config.json`：端口、域名模式、超时、开机自启、「记录调用参数与返回预览」开关（`recordPayloadPreview`，默认开启）、界面语言偏好 `locale`（`system` / `zh-CN` / `en-US`，默认 `system`，非法值回退 `system`）、提供给模型的本机执行环境字段选择（`runtimeEnvironmentFields`，默认全部启用）以及按需启用的开发工具选择与人工建议（`toolchainTools` 与 `toolchainSuggestions`，默认均为空）、本机管理入口开关与回环端口（`managementEnabled` 默认 false、`managementPort` 默认 48730）。
- `management-auth.json`：本机管理令牌哈希库（`version: 1`，`mode: 0600`），只保存 `gwm_local_…` 令牌的 SHA-256 哈希与非秘密标识 `mt_…`、能力子集（含独立提议能力 `drafts:propose`）、项目范围、到期与撤销时间，不保存明文令牌；与 `auth-state.json` 及内存态 `adminToken` 完全隔离，已加入 `.gitignore`。
- `management-drafts.json`：规范草稿独立存储（`version: 1`，`mode: 0600` 原子写入），保存提议者非秘密令牌标识与脱敏标签/依据、目标与锁定的作用范围、基线正文/字段/版本/范围指纹、`proposedChanges`/`resultingPreview`/`diff`/`fieldChanges`、`status`（`pending`/`rejected`/`published`）、决定信息与 `appliedModuleId`/`publishVersionId`/`rebasedAt`/`rebaseHistory` 审计字段；加载时严格复核白名单字段并兼容默认新字段，不存令牌或 Cookie，已加入 `.gitignore`。
- `prompt-versions.json`：append-only 规范版本历史（`version: 1`，`mode: 0600` 原子写入），保存 `versions`（每条含 `versionId`、`sequence`、`action`、模块与展示归属、`draftId`/`rollbackOfVersionId`、脱敏 `actorLabel`/`note`、`revisionBefore`/`revisionAfter`、`contentBefore`/`contentAfter` 及 SHA-256 哈希）与持久化单调递增计数器 `nextSequence`；最多保留 200 条（超限只淘汰最早条目、不重置序号），加载时校验哈希、跳过损坏或被篡改条目。只保存模块正文快照，绝不保存目录授权、项目三级权限、临时写入许可、来源路径或凭据；已加入 `.gitignore` 与严禁入库清单。
- `auth-state.json`：已注册 OAuth 客户端与 SHA-256 哈希后的访问/刷新令牌。
- `hub-state.json`：正式项目工作区（提示词、仓库规范勾选、三级权限）与普通授权目录、规范模块 `promptModules` 与自定义屏蔽规则（`version: 3`；`directoryGrants` 数组持久化「长期记住」的读取放行，「本次会话」为内存态）；v1/v2 存档加载时自动迁移到 v3，既有 `projects` 全量保留为正式项目，原 `globalPrompt`/`globalPromptEnabled` 与项目 `projectPrompt` 映射为 `promptModules` 中的旧全局/项目模块（默认排序 100 与 300、作用范围 `global` 与对应项目、`maxChars` 为不限长），旧字段保留为模块内容镜像并随模块编辑同步回写；v1 升级时旧版 `approvals.json` 的 `readRoots` 仍迁移为长期授权目录而非项目记录。
- `activity-log.json`：最近 100 条工具调用与审批动态（`version: 1`），独立于 `hub-state.json` 原子写入，300ms 防抖合并高频调用并在退出前冲刷；包含脱敏参数、至多 4 KB 返回预览、完整执行耗时与关键指标，超长内联 base64 自动折叠，`projectContext` 与配对凭据强制脱敏。每个到达本机的 `tools/call` 恰好一条记录（含被服务端拒绝的未知工具与不合法参数）；每条带 `approvalSource`（裁决规则）、`decision`（判定依据：本次调用凭哪份授权放行、覆盖范围与失效条件、浮窗等待上限与新签发的授权；自 0.19.0 起弹窗判定还在 `decision.prompt` 保存浮窗快照 `origin`、`reason`、`targetScope`、`options`（当时各选项的 label/impact/validity）及 `timeoutSeconds`，不含配对标识，浮窗上的配对短标识只在窗口现场显示）与 `execution`（已执行成功、已尝试未成功、未执行或结果未知），依据在裁决当时采集。桌面「最近调用与审批动态」的展开详情据此给出判定来源、发起方、询问原因、作用范围、当时浮窗选项与所选影响、交互渠道区分、时间与结果的文字说明；只有 `timeoutSeconds` 的较早弹窗记录不编造当时选项并明示未保存选项快照，更旧没有这两组字段的条目显示信息不足。
- `skills-state.json`：额外技能扫描目录列表、已开启技能集合与「模型主动调用」本地覆写映射（`version: 3`，将工具启停与源自 `SKILL.md` `disable-model-invocation` 元数据的主动调用属性正交拆分，兼容迁移 v1/v2）。
- `mcp-bridges.json`：桥接上游 MCP 配置清单（`version: 1`），记录 `stdio` 启动参数/环境变量、HTTP/SSE 地址与请求头、启停开关、审批策略、并发模式、只读工具白名单与作用域 `scope`（缺省为全局）。环境变量与请求头可能包含密钥，该文件与 `skills-state.json` 均不入库。
- Gemini Web 登录态（`gemini-web-cookie.json`）：因 Google 风控禁止 Electron 等嵌入式 WebView 登录且未签名 Electron 不支持 Windows Hello 通行密钥代理，采用「系统默认浏览器登录 + 粘贴 cURL / Cookie」接入，界面推荐在无痕窗口登录并复制后直接关闭窗口（不点退出登录），以免日常浏览器轮换令牌顶掉会话。支持直接粘贴 Cookie 值、`Cookie:` 请求头或 DevTools「以 cURL 格式复制」整段命令，校验 `__Secure-1PSID` 后以 `mode: 0600` 保存在状态目录（严禁入库）。`ElectronGeminiQuotaAdapter` 按 `.google.com` 根域与主机域（`__Host-*` / `OSID` / `__Secure-OSID`）分类写入持久化 `persist:gemini-web` 分区（带过期时间），重启同会话时保留较新 Cookie 而不用旧快照覆盖，并通过 `accounts.google.com/RotateCookies` 定期续签及捕获 `Set-Cookie` / 分区变更自动回写 `gemini-web-cookie.json`。主进程 `GeminiQuotaService` 每 60 秒检查一次：后台仅在间隔到期时执行 Cookie 续签保活，不自动拉取额度页面；额度拉取仅在窗口前台且距上次成功更新超过 3 分钟时触发，先经 `session.fetch`（自动遵循系统代理）尝试 `jSf9Qc` RPC 或 SSR `getUsageInfo`（失败时强制续签一次后重试），当 Google 轮换内部 RPC 编号（返回 `[7]`）或解析失败时，再在隐藏 `BrowserWindow` 中加载官方 `/usage` 单页应用，读取 `data-testid="current-usage"` 与 `data-testid="weekly-usage"` 卡片的中英文已用百分比与重置时间，读取后立即销毁窗口。每次额度刷新最多连续尝试 3 次（间隔 1 秒），全部失败后保留旧值并标记 `stale`/`logged_out` 且停止自动刷新；手动刷新、更新 Cookie 或重启应用后才重新尝试。托盘右键菜单与悬停提示直接展示两个窗口的剩余比例及重置时间，并支持不打开主窗口手动刷新。侧边栏失败时保留旧值并标记 `stale`。

### 4. 本地 MCP 转发桥接层（外层无状态 + 内层常驻管理器）

针对 `POST /mcp` 的无状态请求特征，上游 MCP 客户连接托管于随 `HubService` 生命周期存活的单例 `McpBridgeManager`：

- **传输分类治理**：`stdio` 型上游由应用按开关状态按需 `spawn` 子进程保活，停用或应用退出（含 `before-quit` 3 秒清理兜底）时终止进程并捕获最近 30 行 `stderr` 供诊断；`streamable-http` 与 `sse` 型上游作为客户端连接已有独立服务，不干预原服务进程生命周期。
- **热插拔混合暴露**：固定暴露 `list_bridged_tools` 与 `call_bridged_tool`（并在 `load_project_context` 附带摘要），配置启停后 Gemini Web 无需重连即生效；支持按服务可选开启 `exposeFlat`，通过公共 `setRequestHandler` 包装将上游工具以 `mcp__<id>__<tool>` 暴露到顶层且原样保留原始 JSON Schema。
- **并发与保守审批**：`stdio` 默认按服务串行排队（超限快速返回忙碌错误，避免撞上 Gemini Web 约 20 秒调用上限），HTTP/SSE 默认并行；默认「读自动写弹窗」仅对显式标注 `readOnlyHint: true` 且非破坏性或列入只读白名单的工具免弹窗，其余调用弹出脱敏参数预览窗，会话级授权仅驻留内存并在停用或清空审批时撤销。
- **作用域与只读发现**：每条配置带 `scope`（全局，或带项目根目录的项目级）。全局服务支持平铺，项目服务仅通过网关访问。`load_project_context` 在已登记项目具备持续读取权限时签发随机 `projectContext`，保存在内存中，绑定配对和项目 ID，30 分钟后失效，最多保留 2048 个，超限淘汰最早签发的凭据。每个请求独立解析凭据，项目根目录必须精确匹配，父子项目互不继承桥接服务。过期或跨配对凭据直接拒绝。审批与排队后、上游调用前复核访问权限。只读发现覆盖 8 个全局位置（Gemini、Antigravity、Claude Code、Claude Desktop、Codex、ZCode、Cursor、OpenCode）与项目根下的 8 个文件，其中 `.gemini-web-mcp/mcp.json` 是本工具的专属配置文件。导入副本由本工具独立维护，永不回写来源文件；粘贴导入兼容单条对象、键值片段、JSONC 与 Codex TOML。连接判重使用内存摘要，本地命令纳入生效工作目录、参数和环境变量，网络连接纳入传输类型、地址与请求头。
- **生效工作目录**：项目级 `stdio` 服务未显式填写 `cwd` 时，以所属项目根目录为生效工作目录（`resolveEffectiveBridgeCwd`），显式 `cwd` 优先。

#### 受管桌面操控预设

桌面操控通过 `Windows-MCP` 受管预设接入既有桥接层，启动命令为 `uvx windows-mcp serve`。公网 `/mcp` 的 13 个非桥接工具保持不变。预设默认屏蔽 `PowerShell`、`FileSystem`、`Registry` 与 `Process`，被屏蔽工具从桥接列表和平铺工具中移除，并在调用入口再次拒绝。`Snapshot`、`Screenshot`、`DisplayInventory`、`Wait`、`WaitFor` 与 `Scrape` 归为只读观察，其余工具（含新出现的未知工具）归为主动操控。桌面操控服务固定使用逐次审批和单并发串行。

只读观察默认逐次请求审批，也可按桥接服务和 OAuth 配对开启本次会话观察。主动操控只支持单次批准或限时临时操控许可。许可默认 10 分钟，可设为 1–30 分钟，绑定服务和配对，全机最多一枚，状态只保存在进程内存。许可到期、撤销、服务配置变更、停用或配对失效时会失效，并可在授权中心撤回。许可同时覆盖同范围的只读观察。

审批窗可见期间，桌面操控调用在排队和转发前均被冻结。主动操控门禁按工具的窗口焦点依赖方式区分：键鼠注入类工具（含未指定窗口名的 `App` `resize` 与未识别工具）检查参数目标（本中枢窗口、`gemini.google.com`、OAuth 授权路径或 Gemini 标题）、可见中枢窗口坐标以及前台进程与标题，前台为 Gemini Web 对话页或本中枢窗口时拦截，窗口探测不可用时失败关闭，人工批准不能覆盖；`App` 显式目标模式（`launch`、`launch_executable`、`switch`、指定窗口名的 `resize`）跳过前台限制但仍检查参数目标与坐标；`Notification` 与 `Clipboard` 不定位窗口，跳过前台与参数窗口目标匹配。非工具禁用类门禁拦截返回 `status: "blocked"`、`retryable: false` 与具体拦截指引（工具被禁用保持 `disabled`）。许可生效后显示不抢焦点的状态胶囊，并注册全局停止组合键 `Ctrl+Alt+Shift+F12`，不可用时尝试 `Ctrl+Alt+Shift+F11`。停止会撤销许可并中断仍在途的调用，已由上游完成的外部操作无法回滚。

桌面图片块仅接受 PNG/JPEG 解码，单次响应图片数据字符串输入总量上限为 20 MiB，压缩输出总量上限为 1 MiB，图像像素数上限为 6400 万，最长边依次尝试 1600、1200、800 像素。无法解码或无法压缩到预算内的图片会省略并返回提示文本。压缩不能保证 Gemini Web 当前版本能读取图片块。受管预设依赖 Windows 与本机 `uvx`，窗口识别也受系统标题和进程信息限制。Gemini 图片块消费和真实键鼠操控尚未实测。

### 5. 本地技能库的渐进式加载

`SkillStore` 扫描默认全局目录 `~/.agents/skills`、桌面端追加的自定义目录与已登记项目根下的 `.agents/skills`。目录项经 `lstatSync` + `statSync` + `realpathSync` 兼容 Windows Directory Junction 与符号链接，并拦截循环引用、失效链接与红线路径。

- **两个正交属性**：「是否开启」是本工具开关，新技能默认停用；「模型主动调用」默认读取 `SKILL.md` 的 `disable-model-invocation`，可在桌面端覆写。仅两者同时成立时，技能摘要才进入上下文。
- **三条到达通道**：`load_project_context` 附带技能索引（仅名称、来源与一句话简介）；`list_skills` 与 `read_skill` 的工具描述附带全局可主动调用技能的摘要（至多 12 条、1200 字符）；模型按需调用 `read_skill` 读取正文或附属文件（单次至多 400 行，免弹窗并记审计）。
- **读取边界**：仅放行已开启技能目录内的相对路径，拒绝 `../`、绝对路径、外跳软链、敏感文件，以及超过 2 MiB 或含 NUL 字节的文件。

### 6. 多会话下的状态共享

每次新授权生成独立配对标识，刷新令牌沿用同一标识。旧版令牌缺少配对标识时仅在该令牌内复用临时授权。读取临时授权、限时写入和桥接持续授权按配对隔离。携带项目上下文的桥接授权同时按项目隔离。同配对同项目的聊天仍共享项目桥接授权。未携带凭据的请求只能路由到全局服务。项目永久策略与上游进程状态仍由中枢统一管理。

桥接请求在等待审批前捕获授权版本，在连接、审批和排队完成后复核。修改目标、凭据或策略、清除授权或停用服务时使旧版本失效。上游连接另有独立代次，过期连接的回调不得覆盖新连接状态。有状态 HTTP 会话关闭时尝试发送 DELETE，清理等待有上限。

### 7. 本地基础工具层

`mcp-server.ts` 注册 13 个工具：9 个内置工具（`load_project_context`、`list_directory`、`read_file`、`glob`、`grep_search`、`git_info`、`write_file`、`edit_file`、`run_command`）、`list_skills` 与 `read_skill` 技能工具，以及 `list_bridged_tools` 与 `call_bridged_tool` 桥接网关。内置工具名作为保留名参与桥接平铺命名，平铺的桥接工具不会与之重名；只读工具标记 `readOnlyHint: true`，写入与命令工具标记 `destructiveHint: true`。

- **写入与编辑**：`write_file` 只负责整文件新建或覆盖，`edit_file` 只负责局部精确替换，不保留原多态 `mode` 参数。两者统一按「红线 → 项目写入策略 → 准备 → 桌面审批 → 落盘」执行：准备阶段回溯最深已存在祖先并记录待建目录，期间不创建任何目录，审批窗列出待建目录；落盘前逐级建目录并复核父目录 `realpath`、红线、项目策略与内容哈希，随后写临时文件并原子重命名，失败时清理 `.tmp` 残余。限时免确认写入缓存（默认 30 分钟，由 `writeGrantMinutes` 配置 1–240 分钟，自写入成功时刻起算）仅在落盘成功后发放，仅对当前配对生效且不附带读取或命令许可；分钟数与锚定目录在弹窗打开前一次确定（锚定按 `ProjectStore.resolveWriteGrantAnchor` 取已登记项目根目录、覆盖该配对的已有授权目录根，或目标父目录本身），写入落盘后按浮窗承诺的 `approvedWriteGrant` 钉死值调用 `grantWrite30m` 签发，等待期间修改配置、增删授权目录或新增项目都不会让签发结果偏离浮窗告知的范围。`edit_file` 保留原文件的 UTF-8 BOM 与换行符，精确匹配失败时仅在忽略行尾空白后唯一命中的情况下按行号区间替换。`file-write-queue.ts` 以模块级队列让同一文件的写入与编辑跨无状态请求串行执行，排队期间响应请求中止信号。
- **查找与搜索**：`glob` 与 `grep_search` 优先经 `spawn` 流式调用 `rg`，达到结果上限即终止进程，并把退出码 `1` 视为零命中；本机缺失 `rg` 时降级到零依赖的纯 Node 实现，两套引擎在 glob 过滤、大小写规则、红线过滤与结果截断上保持一致。用户模式经 `--glob=<pattern>` 传递，强制排除规则（`!.git`、`!node_modules`、`!.env*`）置于用户模式之后，含 `..`、绝对路径或以 `-` 开头的模式被拒绝。
- **分页读取**：`readTextFileSafe` 的 `includeLineNumbers` 默认关闭，`read_file` 开启行号前缀，`read_skill` 保持无行号原文。读取按行数（单次 400 行）与字节（单页 32 KiB）双维截断并返回 `nextPage` 续读参数，超长单行按字符位置续读；展示层剥离文件头 BOM，`sha256` 仍按原始字节计算。
- **命令执行**：`command-output.ts` 以 `spawn` 流式收集输出并接入请求 `AbortSignal`；Windows 下经 PowerShell `-EncodedCommand`（UTF-16LE Base64）传递命令，并前置无 BOM UTF-8 编码设置与 Python UTF-8 环境变量。`stdout` 与 `stderr` 各自保留末尾 32 KiB，超限的完整输出写入系统临时目录下的 `gemini-web-mcp-output` 专用子目录（每路至多 8 MiB，保留最近 32 份，24 小时过期），仅当前中枢生成且文件身份仍匹配的日志可免审批经 `read_file` 分页读取。超时或中止时在 Windows 执行 `taskkill /T /F`，POSIX 终止独立进程组。`buildShellInvocation` 统一决定实际启动的命令程序与参数，供执行入口与环境探测共用。
- **执行环境摘要**：`runtime-environment.ts` 按上述共享启动规格询问实际解释器自报版本（Windows 为 `powershell.exe`，其他系统为 `sh`；无法确定版本时保留未知状态）。桌面「安全与权限」页可勾选系统、架构、解释器及版本、编码、执行限制五个字段，字段选择持久化于 `config.json` 的 `runtimeEnvironmentFields`（默认全部启用）。`load_project_context` 按当前选择在 `mergedText` 末尾附加探测摘要并返回结构化 `runtimeEnvironment`，关闭字段后下一次返回立即省略；探测在后台执行，尚未完成或失败时不阻断上下文，且不采集账号、主机名、网络地址、路径清单与环境变量。
- **开发工具版本**：`toolchain.ts` 仅对固定白名单 Git、Python、Node.js、pnpm、uv 构建 `--version` 探测，不读取项目提供的探测指令，工作目录固定为系统临时目录；Windows 按 PATH/PATHEXT 解析可执行文件，`.cmd`/`.bat` 经 `cmd.exe` 传入固定参数。各工具并发探测并设独立 5 秒超时（外层另有兜底），状态区分 `ok`、`missing`、`timeout`、`error` 与 `unknown`，单个缺失或超时不阻塞其他工具。结果按工具缓存（成功 5 分钟、失败 30 秒），过期后下一次读取触发后台刷新且不阻塞本次返回，显式刷新绕过缓存。桌面「安全与权限」页可按工具勾选、刷新并填写带更新时间的人工建议，配置持久化于 `config.json` 的 `toolchainTools` 与 `toolchainSuggestions`（默认均为空）。`load_project_context` 每次按当前勾选过滤并返回结构化 `toolchain` 与摘要章节，取消勾选后旧缓存不再进入返回；人工建议单独标注、不覆盖探测事实，结果不包含可执行路径、账号、主机名或环境变量。
- **最终上下文组装与预览**：`context-assembly.ts` 是 `load_project_context` 与桌面「上下文预览」页的共用组装实现，统一消费 `ProjectStore.listPromptModules()` 返回的规范模块列表与固定锚点序列：启停且非空、作用范围匹配的模块按 `(order, 列表次序)` 排序插入，固定锚点为当前项目/目录标识 200、仓库规范文件 400（仍按项目 `enabledRepoGuides` 勾选与单文件 6 KiB 字节上限读取）、技能索引 500、桥接摘要 600、执行环境摘要 700、开发工具版本 800；模块作用范围为 `global`（同旧全局提示词，含普通授权目录）、`projects`（仅各已登记项目上下文，不含无参全局调用与普通授权目录）或 `project`（仅指定项目），因此普通授权目录不会获得项目规范也不被升格。`maxChars` 按 Unicode 码点限长并写入带 `unit: "chars"` 的截断元数据（仓库规范仍为 `unit: "bytes"`），两端共用同一函数故停用、重排和限长在预览与实际返回中逐字一致。`context-preview.ts` 只读计算章节来源、`nature` 性质（`human_rule` 人工规范/建议、`system_fact` 系统事实/状态、`context_target` 范围标识）、合并文本偏移、截断影响位置、重复行位置、冲突定位（`context-conflicts.ts` 对已发送工具/解释器版本与人工写死版本不一致、以及相反极性指令做确定性匹配并给出模块/章节/行号/合并文本行号）和非精确 token 估算。预览不调用工具、不弹审批、不写活动记录、不签发项目上下文或桥接会话，也不更新最近访问时间；读取前检查红线与项目读取禁止策略，命中时返回 `blocked` 且不读取正文；需桌面确认或对应配对会话放行的范围保留候选正文并标明允许后与工具返回一致；界面区分「预览」「最近一次实际调用记录」与「模型采用（未知）」。
- **默认全局提示词**：`ProjectStore` 的默认全局提示词引导 Gemini Web 使用当前工具集；`hub-state.json` 中与任一旧版默认模板完全一致的全局提示词在加载时自动升级，其余内容视为用户自定义并原样保留。
- **本机 Markdown 副本与受控引用**：`prompt-source-files.ts` 仅在桌面显式「检查来源/预览来源」与「确认更新」路径被调用，`assembleContext` 从不按来源路径读文件。读取顺序固定为：绝对路径校验 → `.md`/`.markdown` 扩展名校验 → `checkCombinedRedline` 字符串红线门禁（在打开文件前拦截） → `lstatSync`/`realpathSync` 与红线复核 → `statSync` 大小不超过 512 KiB（超限绝不 `readFileSync`） → 读取缓冲并拒绝 NUL 字节、去 BOM 后计算 UTF-8 SHA-256 → 读取后再核 `realpath` 未在读取期间改指。导入前由 `previewExternalSourceFile` 返回摘要、摘录、`sha256` 与 `realPath`（不把完整正文交给渲染层），`importPromptModuleFromFile` 凭这两个指纹重新读盘核对一致才创建模块。`file_reference` 模块的 `content` 恒等于最近一次获批正文且拒绝 `updatePromptModule` 直接改写 `content`；源文件修改后，`inspectPromptModuleSource` 先运行只查元数据的 `checkBoundSourceHealth`（比对 `realpath`、选中路径符号链接标志、红线与存在性），异常状态（`missing`/`link_changed`/`blocked` 等）不返回候选正文并给出告警，健康时才读取源并计算 `diffLines`；`confirmPromptModuleSourceUpdate` 要求传入审阅时的 `expectedCandidateHash` 与 `expectedCandidateRealPath` 并重新读盘核对，源在审阅后二次变化即拒绝，成功后替换 `content` 并递增 `revision`；`rejectPromptModuleSourceUpdate` 仅记录 `lastRejectedHash` 不改正文或 `revision`。`getPromptModuleSourceHealth` 以纯元数据检查为快照与预览 `warnings` 提供告警而不读源正文；删除（撤销引用）或停用模块立即阻断后续发送，全程不写入 `projects` 或 `directoryGrants`，也不改变任何文件访问许可。
- **按章节复用与失配重选**：`markdown-sections.ts` 解析 ATX（`#{1,6}`，剥离闭合 `#`）与 Setext 标题并严格跳过围栏代码块（反引号或波浪号围栏按开启字符与长度配对闭合，含反引号信息串不开启反引号围栏）及 ≥4 空格缩进代码行，输出只含标题元数据（不含正文）的 `MarkdownSectionInfo`。选择器 `SectionSelector` 是 `{ path: [{ level, title }] }` 祖先链：同名不同父标题靠完整祖先链唯一区分；同一祖先路径下出现多个同名同级标题即判 `ambiguous`（UI 禁选并标「同父同名标题不唯一」）；父子重叠选择被拒绝（父章节天然包含子节）。导入时可传 `selectors` 只导入所选章节（默认导入表单也是「只复用指定章节」且默认不预选任何章节，避免把「人设」或私有协议带入）；模块保存 `sectionSelection` 而 `content` 只存所选章节的已获批正文。`inspectPromptModuleSource` 对带章节选择的模块先跑文件健康门禁，再对候选源做 `extractSectionsBySelectors`：所选章节无变化但源其他部分变化时返回 `ok` 与 `sourceChangedOutsideSelection: true`（不提示更新、不带入未选改动）；所选章节变化时 `candidateContent` 与 `diff` 都只针对所选提取正文（不含未选行）；任一选择器缺失或歧义时返回 `section_missing` / `section_ambiguous` 及 `sectionIssues`，省略 `candidateContent` 与全文 diff，`confirmPromptModuleSourceUpdate` 直接抛错拒绝。重选通过 `previewPromptModuleSectionChange`（返回差异与源哈希+目标正文哈希，失配时返回 `selection_issue` 与当前标题树）和 `applyPromptModuleSectionChange`（重读核对源哈希与正文哈希双指纹后写入）完成；显式 `selectors: null` 恢复整文件也必须经预览确认，绝不自动回退。桌面预览 `collectSourceWarnings` 对章节失配模块输出章节告警，工具端 `/mcp` 组装始终只消费模块内已获批正文且不做任何来源磁盘读取。

### 8. 项目工作区与普通授权目录的双实体分离

「项目（Project）」与「授权目录（Directory Grant）」是 `ProjectStore` 中两张互斥的表，同一规范化路径不会同时存在于两表（对应 [ADR 0004](adr/0004-separate-projects-and-directory-grants.md)）：

- **项目**：用户主动登记的独立工作区，独占项目提示词、仓库规范文件勾选、项目级技能（`.agents/skills`）扫描、项目级 MCP 桥接作用域与 `projectContext` 签发，以及读取（auto/ask/deny）、写入（ask/auto/deny）、命令（ask/deny）三级权限；`load_project_context` 的 `registeredProjects` 仅列出正式项目。
- **授权目录**：轻量读取放行许可，仅区分「本次会话」（内存态，按 `pairingId` 隔离，重启清零）与「长期记住」（`hub-state.json` v2 的 `directoryGrants` 持久化）；可展示并收回挂在该目录上的 30 分钟临时写入余量，但不提供项目提示词、规范勾选、技能扫描与桥接作用域，也不进入 `load_project_context`。
- **跨双表最深路径优先裁决**：读取权限在红线与项目 `deny` 检查之外，综合两表取覆盖目标路径的最深匹配项；升格或手动添加项目命中已有授权目录时自动转为 `readMode: "auto"` 的正式项目并回收对应授权记录，长期记住父目录时自动合并被覆盖的普通子授权目录（绝不删除正式项目）。
- **项目页长路径防撑宽约束**：项目页双栏网格 `.projects-split` 采用 `300px minmax(0, 1fr)` 列宽且子卡片设 `min-width: 0`，防止长路径把右侧卡片撑出视口或引发横向滚动条。
- **界面归位**：侧边栏「项目」页仅承载工作区管理，「移除项目」内联确认提供「同时收回目录访问授权」与「仅移出项目，保留为只读授权目录」（`keepReadGrant`）两条路径；普通授权目录统一在「安全与权限」页的「已授权目录（非项目）」卡片管理（手动添加、清空会话授权、清理失效目录、收回临时写入、一键升格并跳转选中），紧急重置收敛为「清空所有普通目录授权」，保留全部正式项目及提示词；读取审批浮窗中「本次会话允许」为蓝色主色高亮卡片，「仅本次允许」与「记住此目录（免弹窗读取）」为次级卡片，每个选项卡片直接写明覆盖范围、是否改变项目读取策略或新建普通授权目录、对哪些配对生效与失效方式。

### 9. 授权中心的连接与令牌期限

`AuthStore.getConnectionsSnapshot()` 按配对标识汇总有效令牌，返回连接标识（`conn_…`）、客户端标识与名称、权限范围、建立与最近签发时间，以及每枚访问/刷新令牌的非秘密标识（`at_…` / `rt_…`）、签发与到期时刻；令牌原文、存储哈希与配对标识原文不进入快照。缺少配对标识的旧令牌单独列于 `unattributedTokens`，只提供逐枚撤销。桌面「授权中心」提供四档撤销范围：仅撤销一枚访问令牌、仅撤销一枚刷新令牌、撤销此连接（按配对标识作废该连接全部访问与刷新令牌）与吊销全部凭证；按钮旁与二次确认均标注实际影响范围，并明确本机状态不等同于 Google 账户状态，附带 Google 账户连接管理外链。公开接口 `POST /oauth/revoke` 维持 RFC 7009 单令牌语义，不级联作废同次授权的其他令牌。`HubService` 在签发、续期、撤销及最近到期时间触发时推送快照（长于 Node 32 位定时器上限的刷新令牌先早醒再重排），读取快照时按当前时间清理到期令牌；验证见 [连接与撤销测试](../tests/connection-center.test.ts)。

### 10. 授权中心的目录、写入与桥接授权

桌面「授权中心」通过 `AuthorizationGrantsPanel` 分开展示项目策略、普通目录、配对会话读取、临时写入与桥接工具放行。`HubSnapshot` 新增 `projectSessionReadGrants`（`ProjectStore.listProjectSessionReadGrants`）与 `timedWriteGrants`（`ProjectStore.listTimedWriteGrants`），后者按锚定目录与配对列出全部有效临时写入，包含没有项目或授权目录可锚定的普通路径，并给出分钟数、到期时刻、剩余时间、锚定来源及被红线或写入策略拦截的状态；`McpBridgeSnapshot` 新增 `sessionGrantDetails`，按服务、工具、配对与可选项目作用域列出会话放行（旧去重 `sessionGrants` 字段保留），`sessionGrantsCount` 按实际条目计数。撤销入口按实际粒度提供：`revokeDirectoryGrant` / `revokeWriteForDirectoryGrant` 对会话授权只作用于该配对；`revokeProjectSessionReadGrant` 按项目与配对收回；`revokeTimedWriteGrant` 按锚定目录与配对收回；`revokeToolSessionGrant` 按服务、工具与所有者键收回并更新该服务审批版本。`clearSessionDirectoryGrants` 清理会话授权目录时同步收回挂在这些目录上且属于对应会话配对的临时写入，不牵连其他配对的无锚定写入，状态文件不写盘；清空所有普通目录授权保留项目与提示词。撤销后发起新请求时，若仍被父目录长期授权、项目策略或桥接审批策略放行，活动记录的判定说明会写入实际来源与作用域。验证见 [授权查看与撤销测试](../tests/grant-center.test.ts)。

### 12. 规范草稿隔离与基线绑定

自 0.25.0 起，管理能力新增独立的 `drafts:propose`（已有管理令牌不会自动获得新能力，需桌面另行勾选授予）：

- **草稿与管理入口**：`management-server.ts` 提供 `POST /management/v1/drafts`（JSON 上限 512 KB，返回 201）、`GET /management/v1/drafts`、`GET /management/v1/drafts/:id` 与 `DELETE /management/v1/drafts/:id`（提议者撤回/删除自己的草稿）。这些端点都要求 `drafts:propose` 能力，且只返回或删除 `proposerTokenId` 等于当前令牌的草稿（其他令牌返回 404，不泄露草稿存在）。管理入口停用时草稿 HTTP 端点与其他管理路径一样返回 503。
- **严格字段白名单与目标边界**：顶层只接受 `rationale`（必填 1–2000 字符）、`evidenceActivityIds`（可选 ≤20 个）、`target`、`changes` 和 `expectedBaseRevision`（可选正整数）；`target` 只接受 `existing_module`（`moduleId`）或 `new_module`（`scope` 限 `project`/`projects` 与 `projectId`），`changes` 只接受 `title`、`content`、`enabled`、`order`、`maxChars` 并复用模块字段校验。出现任何权限、审批策略、红线、探测事实、来源路径或 `scope`/`projectId` 扩权字段立即以 400 `forbidden_draft_field` 整单拒绝（只报字段名不回显值）。目标模块在项目范围外返回 403（不含项目信息）；新建模块草稿不允许 `global`（避免进入普通授权目录），`scope: "projects"` 要求令牌 `allowedProjectIds` 为 `null`。文件引用模块（`file_reference`）正文由获批来源快照决定，拒绝文本草稿覆盖；无字段实际变化或无 `rationale` 拒绝为 400。引用活动依据要求同时具备 `activities:read` 且每个活动 ID 都在该身份可见范围内（`ManagementQueryService.getVisibleActivitiesForIds`），否则拒绝引用且不泄露活动文本，通过后只把脱敏摘要快照存入草稿的 `evidenceSummaries` 供桌面回查。
- **基线版本与目标范围指纹**：每条草稿记录创建时目标 `baseRevision`、目标上下文可见模块集合的 SHA-256 指纹 `baseScopeFingerprint`（按模块 `id/revision/order/enabled/maxChars/scope/projectId` 计算，不含时间戳）、基线正文快照 `baseContent` 和 `diffLines` 差异与 `fieldChanges` 摘要。读取时动态计算 `freshness`：目标版本变化、目标删除、作用范围改变或同范围其他模块增删改配使指纹不一致时 `fresh` 为 false 并给出中文 `conflictReasons` 与 `liveDiff`（当前正文 vs 提议正文）。提交时显式传入 `expectedBaseRevision` 且与当前不符直接返回 HTTP 409 `draft_base_conflict` 不落草稿。
- **配额与历史保留上限**：每令牌最多 20 份 `pending` 草稿（超出返回 429 `draft_quota_exceeded`）；草稿总记录上限 100 条，超限时优先淘汰最早已审结（非 `pending`）草稿，仍超限则返回 429 要求桌面清理。草稿全部持久化于状态目录 `management-drafts.json`（`version: 1`、原子写入 `0600`、独立加载坏条目跳过，已加入 `.gitignore` 与严禁入库清单），与 `hub-state.json` 物理分离。
- **桌面审阅与三权分离**：「规范模块」页顶部渲染 `PromptDraftsPanel.tsx`，侧边栏在有待审草稿时显示数量角标；卡片展示提议者名称与令牌标识、依据与引用活动摘要、目标范围、基线/当前版本、字段前后对照、发布前后行差异与提议完整正文，过期时标红原因与实时参考差异。桌面拒绝（`hub:reject-prompt-draft`）把状态置 `rejected` 并记录固定 `decidedBy: "桌面维护者"` 与可选备注（重复拒绝幂等），删除（`hub:delete-prompt-draft`）仅移除草稿记录；提议者撤回通过管理 `DELETE` 删除自己的草稿。三条路径都只写 `management-drafts.json`，不修改任何 `PromptModule` 正文、`revision` 或权限，因此预览与实际 `load_project_context` 返回完全不变。自 0.26.0 起，桌面批准发布、过期基线重比对与版本历史回滚一并接入同一面板与下方「版本历史与回滚」面板（见第 13 节）。此外，0.25.0 的草稿重载归一化曾误检查 `raw.changes`（实际持久化字段为 `proposedChanges`）导致草稿跨重启被跳过，0.26.0 已修正并补充跨重启测试。`rationale`、桌面拒绝备注、发布说明与回滚理由在落盘前统一经 `redactManagementText` 脱敏并限长。

操作步骤、扫描位置清单与常见问题排查见 [技能库与 MCP 桥接使用指南](skills-and-mcp-bridge-guide.md)，设计取舍见 [架构决策记录](adr/)。

### 11. 本机管理只读接口与独立鉴权

本机管理接口供获准的本机助手在最小授权范围内诊断「模型写错命令语法」等上下文问题，不扩大公网攻击面，也不授予任何写操作、审批变更或目录扩权：

- **路由与监听物理隔离**：`management-server.ts` 创建独立 Express 应用，只注册 `/management/v1/*` 路由，挂在 `http.createServer` 上并硬编码绑定 `127.0.0.1`（默认端口 `config.json` `managementPort` = 48730，测试可传 0 取临时端口）。`HubService.app`（被 Tailscale Funnel 或自备反代转发访问的那一层）完全不挂载这些路由，因此从公网转发地址请求 `/management/v1/*` 得到的是路由不存在的 404。默认 `managementEnabled: false` 时不启动监听器；桌面开启后持久化开关，重启自动在回环端口启动；停用后管理端口所有请求统一返回 503 `management_disabled`（不进入鉴权或业务处理），`HubService.close()` 时关闭管理监听。
- **启停顺序不变量与并发保护（自 0.29.1 起加固）**：交互式 `setManagementEnabled(true)` 先完成 `127.0.0.1` 监听绑定（绑定期间 `managementEnabled` 仍为 `false`，门禁 fail-closed 返回 503）再写入 `config.json` `managementEnabled: true`，绑定失败保持内存与磁盘均为 `false` 并在 `finally` 恰好推送一次 `state-changed` 最终真实快照；停用先落 `managementEnabled: false` 立即返回 503，同时保留已绑定回环套接字供下次开启幂等复用（与主服务 `/mcp` 暂停模型一致），仅在 `close()` 时真正关闭管理监听。所有 `setManagementEnabled` 经 `managementToggleChain` 按提交顺序串行执行，`ensureManagementServerStarted` 用 `managementServerStarting` 单飞 Promise 防重复 `http.Server` 创建与端口 0 句柄泄漏，`close()` 以 `closing` 标志拦截晚到赋值并等待进行中启动落定后关闭套接字，关闭后拒绝新的开启。开机自启按已持久化 `managementEnabled: true` 意图尝试绑定，失败记 `management.http.start_failed` 日志并保留配置意图（与交互式开启失败不落 `true` 区分）；界面 `ManagementAccessCard.tsx` 补齐开关 IPC 异常 `catch` 并按 `enabled`/`listening` 组合说明端口状态（隔离回归见 `tests/management-lifecycle.test.ts`）。
- **多层防转发/防浏览器调用门禁**：进入路由前先校验 socket `remoteAddress` 属于回环地址（否则 404）、不存在任何代理转发头（`x-forwarded-for`、`forwarded`、`x-real-ip`、`cf-connecting-ip`、`tailscale-user-login` 等，存在即 404，防本机端口被反代暴露后冒充回环）、不存在浏览器 `Origin` 头（存在即 403，阻断跨站请求与 DNS rebinding）。
- **独立凭据与实时撤销**：管理令牌以 `gwm_local_` 开头，仅 SHA-256 哈希存入 `management-auth.json`；OAuth `/mcp` 只查 `AuthStore`（管理令牌在 `/mcp` 401），管理接口只查 `LocalManagementAuthStore`（OAuth access token、桌面 `adminToken` 在管理接口均 401）。每次请求 `authenticate` 实时检查 `revokedAt` 与 `expiresAt` 并生成不可变 `ManagementIdentity`（不含哈希），不缓存会话身份；令牌到期（默认 7 天，可配 5 分钟–90 天）或撤销后下一次请求立即 401。明文仅在 `createManagementToken` 的当次返回值中给出，快照与日志均不含明文。
- **四项独立能力与项目范围**：能力为 `environment:read`（按桌面勾选过滤的执行环境摘要、开发工具探测结果与分开标注的人工建议）、`modules:read`（作用范围可见模块正文与 `revision`）、`context:read`（复用 `previewContext` 的最终上下文正文与章节分析；若未同时授予 `activities:read` 则剔除含活动返回预览的 `lastActualReturn`）、`activities:read`（按项目裁剪的活动白名单 DTO 与二次凭据脱敏）。项目范围 `allowedProjectIds` 为 `null`（全部已登记项目）或固定项目 ID 列表；越权 `projectId` 返回 403 且不泄露项目名称、路径或正文。活动归属先按 `target` 绝对路径在已登记项目根内最深匹配，再按全局唯一 `projectName` 归属，归属不明的记录只有显式开启 `includeGlobalActivities` 且不提及未授权项目路径/名称时才返回。查询逻辑集中在 `ManagementQueryService`，HTTP REST 与管理 MCP 都是复用同一服务实例的薄协议映射层。
- **端点与版本标识**：`GET /management/v1/overview`、`/environment`、`/modules`、`/context`、`/activities`、`/diagnostics/command-failures`，所有响应带 `version: { apiVersion: "1", hubVersion, ... }`。`command-failures` 要求 `activities:read`，仅当同时具备 `environment:read` 时才附带 `environmentAnalysis.gaps`（指出解释器/编码/限制字段未勾选启用、版本探测未知、工具探测异常或失败文本含语法错误特征），否则 `environmentAnalysis` 为 `null`。

#### 本机管理 MCP 子入口（自 0.27.0 起，`/management/v1/mcp`）

本机助手除调用管理 REST 外，也可通过标准 MCP Streamable HTTP 客户端访问同一套查询与草稿提议能力（实现于 `management-mcp.ts`，协议入口复用 `mcp-server.ts` 导出的 `createMcpHttpHandler`）：

- **挂载与门禁原样继承**：`management-server.ts` 在全局 Bearer 鉴权之后、未匹配路径统一 JSON 404 兜底之前，以 `app.all("/management/v1/mcp", express.json({ limit: "512kb" }), mcpHttpHandler)` 注册。因路径位于 `/management/v1` 前缀下，无需放宽任何门禁即自动获得：非回环 socket 或前缀不符 404、任何代理转发头 404、浏览器 `Origin` 403 `origin_header_not_allowed`、桌面停用管理入口 503 `management_disabled`（对 initialize、`tools/list`、`tools/call` 以及先前已 `connect` 客户端的后续调用全部生效），以及每次 POST 实时调用 `managementAuthStore.authenticate`（无令牌/伪造令牌/OAuth 令牌/`adminToken` 均 401 `invalid_management_token` 并带 `WWW-Authenticate`）。`express.json` 放在路由级且在鉴权之后，未通过鉴权的请求不解析正文；非法 JSON 返回 400 `{ error: "invalid_request" }`、超过 512 KB 返回 413 `{ error: "invalid_request" }`。`HubService.app`（公网转发入口）不挂载该路径，公网请求一律 404。`GET`/`DELETE` 由 `createMcpHttpHandler` 返回 405 JSON-RPC 错误。
- **无状态每请求实例与请求级身份闭包**：复用 `createMcpHttpHandler` 的 `StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })`，每个 HTTP POST 新建独立 `McpServer({ name: "gemini-web-mcp-management", version: HUB_VERSION })` 与 transport，`res` close 时关闭二者。`createManagementMcpServer` 接收闭包 `getIdentity: () => getIdentity(req)`，只取本次请求刚刚通过 `authenticate` 实时校验写入的 `ManagementIdentity`，不缓存或跨请求复用身份。管理 MCP 不持久化任何会话状态、不新增状态文件，只沿用 `management-auth.json` 与 `management-drafts.json`。日志统一走 `management.mcp.*` 事件前缀（传输层 `mcp.http.*` 事件映射前缀，工具层记录 `management.mcp.tool.succeeded/rejected/error`），日志参数只含方法名、状态码、错误码等脱敏元数据，绝不记录令牌明文、草稿正文或 rationale 全文。
- **固定 10 个工具与能力映射**（所有业务逻辑直接调用 `ManagementQueryService` 与 `PromptDraftService` 同一实例，不重写 `requireCap`/`requireProposeCapability`/`allowedProjectIds`/配额/脱敏逻辑）：

| 工具名 | 复用方法 | 所需能力 | 与 HTTP 对照 | annotations |
|---|---|---|---|---|
| `management_get_overview` | `query.getOverview(identity)` | 有效管理令牌即可 | `GET /overview` 响应体原样 | 只读 |
| `management_get_environment` | `query.getEnvironment(identity, projectId)` | `environment:read` | `GET /environment` | 只读 |
| `management_list_modules` | `query.listModules(identity, projectId)` | `modules:read` | `GET /modules` | 只读 |
| `management_get_context` | `query.getContext(identity, projectId)` | `context:read`（未授 `activities:read` 时同样剔除 `lastActualReturn`） | `GET /context` | 只读 |
| `management_list_activities` | `query.listActivities(identity, filter)` | `activities:read` | `GET /activities` | 只读 |
| `management_get_command_failures` | `query.getCommandFailureDiagnostics(identity, filter)` | `activities:read`（`environment:read` 控制环境缺项） | `GET /diagnostics/command-failures` | 只读 |
| `management_submit_draft` | `drafts.submitDraft(identity, rawArgs)` | `drafts:propose` | `POST /drafts`（正文 `{ version, draft }`，HTTP 201 仅为传输层状态码） | 非只读、非破坏、非幂等 |
| `management_list_drafts` | `drafts.listDraftsForIdentity(identity, status)` | `drafts:propose`（仅本人） | `GET /drafts`（`{ version, drafts }`） | 只读 |
| `management_get_draft` | `drafts.getDraftForIdentity(identity, draftId)` | `drafts:propose`（非本人 404 `draft_not_found`） | `GET /drafts/:id`（`{ version, draft }`） | 只读 |
| `management_withdraw_draft` | `drafts.deleteOwnDraft(identity, draftId)` | `drafts:propose`（已发布 409 `draft_already_published`） | `DELETE /drafts/:id`（`{ version, removed, id }`） | 非只读、破坏性、非幂等 |

  只读 `annotations` 统一为 `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true }`。管理 MCP 与管理 REST 调用同一 `PromptDraftService`，因此每令牌 20 份待审配额、100 条总上限与本人可见性跨入口共享；绝不在管理端注册发布、批准、拒绝、回滚或基线重比对工具（`drafts:propose` 描述中明确「只提交草稿供桌面维护者审阅，不能在管理端批准发布」）。`drafts` 未配置时草稿类工具抛 503 `draft_service_unavailable`（与 HTTP 一致），工具 handler 开头另有防御性 `isEnabled()` 503 检查。
- **Zod 防剥离与参数语义**：读取/查询工具与草稿查询工具用 `z.object({ ... }).passthrough()`，`limit` 与 `draftId` 等字段在 Zod 层用 `z.unknown().optional()` 保留原始类型再交服务层判定。`limit` 由 `parseManagementLimit` 对齐 HTTP `getQueryLimit` 语义：未传为 `undefined`、非负整数数字或 `/^\d+$/` 十进制字符串转为 `Number`、其余抛 `ManagementQueryError(400, "invalid_limit", "limit 必须是正整数")`，上下界收敛仍由 `ManagementQueryService` 完成（因此 `"0"`/`0` 与 HTTP 一样收敛为 1 条，`"abc"` 两入口同样 400）。`management_submit_draft` 使用 `z.object({}).passthrough()` 且**不使用嵌套 Zod shape**，回调收到的原始入参对象连同嵌套 `target`/`changes` 里的未知或越权字段原样传给 `submitDraft(identity, rawArgs)`，避免 Zod 默认 `strip` 把 `changes.readMode`、`target.readScope`、`scope` 等字段静默吞掉后误建草稿——这些请求与 HTTP 一样整单返回 400 `forbidden_draft_field`。`draftId` 非字符串时传空字符串 `""` 给服务层，自然返回 404 `draft_not_found`。
- **统一结果与错误映射**：私有 `runTool` 包装器成功返回 `{ content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload }`；捕获 `ManagementQueryError` 返回 `isError: true` 且文本 JSON 为 `{ error: err.code, message: err.message, status: err.status, ...err.extra }`（比 HTTP 错误 JSON 多出数值 `status` 字段，`error`/`message`/extra 字段与 HTTP 完全一致）；捕获未知异常时日志只记经 `redactManagementText` 处理的截断摘要，返回固定 `{ error: "internal_management_error", message: "管理工具执行失败", status: 500 }`，不抛未处理异常、不泄漏堆栈或内部路径。
- **桌面签发与管理地址展示**：`ManagementAccessCard.tsx` 的 `CAPABILITY_OPTIONS` 补齐第五项 `drafts:propose`（标签「草稿提议」，同时供令牌列表能力胶囊显示中文标签），已签发令牌列表可直接识别该能力。地址区并列展示「管理 MCP 地址（本机 Streamable HTTP）」`http://127.0.0.1:<port>/management/v1/mcp` 与「复制地址」按钮、`mcpServers` 配置 JSON 示例（`Authorization: "Bearer <管理令牌>"` 通用占位符）；复制成功提示仅手动关闭前按 2.6 秒定时消退并清理旧计时器，不被 `state-changed` 快照刷新提前清空。

操作步骤、扫描位置清单与常见问题排查见 [技能库与 MCP 桥接使用指南](skills-and-mcp-bridge-guide.md)，设计取舍见 [架构决策记录](adr/)。

### 13. 桌面批准发布、版本历史与回滚

自 0.26.0 起（实施票 `15-publish`，决策见 [ADR 0006](adr/0006-desktop-publish-and-non-authorizing-rollback.md)），规范草稿的生效闭环在本机桌面完成，管理侧与公网入口均不能自行批准或回滚：

- **物理分权与入口边界**：批准发布（`hub:approve-prompt-draft`）、重新比对基线（`hub:rebase-prompt-draft`、`hub:preview-prompt-draft-rebase`）、回滚版本（`hub:rollback-prompt-version`）与版本详情（`hub:get-prompt-version-detail`）只注册在 Electron 主进程 `ipcMain.handle`（或桌面本地控制面），绝不挂载到独立管理 Express 应用 `management-server.ts`，也不注册为公网 `/mcp` 工具（`/mcp` 非桥接内置/技能/网关工具仍为原 13 个，工具名不含 publish/approve/rollback/draft）。管理 HTTP 对 `/management/v1/drafts/:id/publish`、`/approve`、`/publish`、`/rollback`、`/management/v1/versions/:id/rollback` 等一切发布/批准/回滚路径（含 POST/PUT/PATCH）统一返回 404（未匹配路径输出 JSON `{ error: "not_found" }`）。`actorLabel`/`decidedBy` 由主进程固定注入 `"桌面维护者"`，并经控制字符清理、`redactManagementText` 与长度限制（≤40 字符），绝不取管理令牌身份或渲染层传入身份。
- **原子同步临界区与过期门禁**：`HubService.approvePromptDraftOnDesktop` 全程同步无 `await`，从校验到三次落盘在同一 JS 临界区完成：先检查 `draft.status === "pending"`（已发布返回 `draft_already_published`、已拒绝返回 `draft_not_pending`）并实时重算 `freshness`（不新鲜直接返回 `{ ok: false, code: "draft_stale", error: 具体冲突原因 }`，草稿保持 `pending` 且不写模块）；若调用方传入 `expectedCurrentRevision`（界面点击批准时传界面看到的 `currentRevision`），必须与当前目标 `revision` 一致，否则同样按 `draft_stale` 拒绝。模块字段与目标存在性/作用范围/文件引用禁改/`no_effective_change` 校验全部在任何文件写入前完成。同基线两份草稿批准其中一份后，另一份因 `revision` 与范围指纹变化自动变 `fresh: false` 且无法直接批准，不会静默覆盖先发布内容。
- **应用到模块的不变量**：`existing_module` 只把已审阅的 `title`、`content`、`enabled`、`order`、`maxChars` 传给 `ProjectStore.updatePromptModule`，`scope`、`projectId`、`source`、`sourceKind`、`sectionSelection` 保持目标当前值不动，由 `ProjectStore` 递增 `revision`、写 `hub-state.json` 并同步 `globalPrompt`/`projectPrompt` 旧镜像；`new_module` 通过 `ProjectStore.addPromptModule` 创建 `sourceKind: "custom"` 模块，`scope`/`projectId` 取草稿锁定目标（仅限 `project`/`projects`，禁止 `global`），返回的新模块 ID 记入草稿 `appliedModuleId` 与版本历史。发布后新发起的 `/mcp` `load_project_context` 与桌面 `previewContext` 立即命中新正文，不相关项目与普通目录上下文不含该项目专属正文。
- **过期重新比对基线（rebase）**：`rebaseDraftOnDesktop` 仅允许 `pending` 草稿执行，把 `baseContent`/`baseFields`/`baseRevision`/`baseScopeFingerprint` 更新为当前生效值，按新基线重算 `diff` 与 `fieldChanges`；`resultingPreview` 的提议正文与展示字段保持提议者提议值不变，`scope`/`projectId` 强制锁死原目标值。若目标模块已删除（`module_deleted`）、目标作用范围已改变（`scope_changed`，防跟随目标扩权）、目标为 `file_reference` 或传入过期 `expectedCurrentRevision`（`draft_stale`），一律拒绝且不改草稿。rebase 只写 `management-drafts.json`（写盘失败先恢复内存原记录再回写），绝不修改生效模块正文；审计上记录 `rebasedAt`、`rebasedBy`、`rebaseHistory`（上限 20 条）与 `note` 中的「基线重比对」标记。界面过期卡片须先点击「重新比对当前差异并更新基线」展开实时差异与「提议正文不变、不修改生效正文」确认区，确认后才执行；执行成功后 `fresh` 恢复 true，批准按钮才可用。并发冲突导致 rebase 返回 `draft_stale` 时界面自动重取最新实时差异预览。
- **append-only 版本历史与轻量快照**：每次成功发布与成功回滚各追加一条 `PromptVersionRecord`（`versionId: pv_…`、`sequence` 取 `nextSequence` 严格递增、`createdAt`、`moduleId`/`moduleTitle`/`targetKind`/`scope`/`projectId`（仅展示归属）、`draftId`/`rollbackOfVersionId`、`actorLabel`/`note`（脱敏 ≤500 字符）、`revisionBefore`/`revisionAfter`（新建模块 `revisionBefore` 为 null）、`contentBefore`/`contentAfter` 与 SHA-256）。上限 200 条，超限仅淘汰最早条目，`nextSequence` 持久化不回退；加载时校验哈希，哈希不符或字段类型异常条目跳过。`HubSnapshot.promptVersionSummaries` 只携带摘要（不含 `contentBefore`/`contentAfter` 全文，含 `contentAfterChars`、120 字符 `excerpt` 与短哈希/全哈希标识），正文与 `diff`（版本前→版本后）及 `rollbackDiff`（当前正文→恢复后正文）经 `getPromptVersionDetail` 按需读取；管理 `/context`、`/modules` 不含版本快照字段与旧版本正文快照。
- **只恢复正文的回滚规则**：`rollbackPromptVersionOnDesktop` 取目标版本记录的 `contentAfter` 经哈希复核后，仅调用 `ProjectStore.updatePromptModule(moduleId, { content })` 写入当前模块，故只恢复正文并递增 `revision`、同步旧镜像：`enabled` 保持当前状态（若模块当前停用，回滚后仍停用且响应 `keptDisabled: true`、`message` 为「模块当前处于停用状态，正文已回滚但未自动重新启用」）、`scope`/`projectId`/`order`/`maxChars`/`source` 均不变，目录读取授权、配对会话读取、限时写入授权、项目三级权限与桥接放行完全不被触碰。目标模块已被删除时返回 `{ ok: false, code: "module_deleted" }`，绝不重建模块或恢复范围；正文与目标版本已一致时返回 `no_content_change` 不产生空回滚记录。回滚成功后追加 `action: "rollback"` 新记录（`rollbackOfVersionId` 指向被恢复版本），原发布记录不删除不改写，已发布草稿保持 `published` 不重置回 `pending`，再次批准仍被拒。
- **三文件一致性补偿**：发布与回滚涉及 `hub-state.json`、`prompt-versions.json`、`management-drafts.json`（回滚只涉前两份）。写前统一捕获 `ProjectStore.capturePromptModulesSnapshot()`、`PromptVersionStore.captureSnapshot()`（含 `nextSequence`）与 `PromptDraftService.captureRecordsSnapshot()` 深拷贝快照；按「模块写入 → 版本历史追加落盘 → 草稿标记 published 并保存」顺序同步执行，任一步抛错进入同步补偿：依次对草稿 Map（先恢复内存再 `save()`）、版本存储（先恢复 `records` 与 `nextSequence` 再 `save()`）与模块快照（`restorePromptModulesSnapshot` 恢复内存并调用 `save()` 同步旧镜像回写 `hub-state.json`）做原子补偿，各步独立 `try/catch` 防止单点补偿异常阻断其余恢复，最后广播一次 `state-changed`。补偿后模块正文与 `revision`、草稿 `pending`、版本历史与序号完全回到事务前状态，可立即重试发布。界面版本面板在回滚前内联展示「只恢复正文内容，不恢复任何已撤销的文件访问/写入许可，也不会重新启用当前已停用模块」警告与当前停用提示；模块已删除的版本行禁用回滚按钮并显示「模块已删除，不能自动重建」。
- **验证**：新增 `tests/prompt-publish.test.ts`（8 项）覆盖真实管理 HTTP 提交与桌面批准后真实 OAuth `/mcp` `load_project_context` 生效与项目 B/C 隔离、同基线双草稿竞争过期与 rebase 边界、管理端与公网 404/401 与 13 工具清单、回滚恢复正文与历史保留及撤销写入/读取许可不恢复与停用保持、凭据脱敏与字段白名单、`management-drafts.json`/`prompt-versions.json` 写盘故障注入补偿与重试、跨重启持久化与损坏条目容错、200 条淘汰与 `nextSequence` 单调不回退；另经离屏 Electron（真实编译 `preload.cjs` 与 `index.html`、真实管理 HTTP 与 `/mcp`）完成点选批准、过期重比对确认、详情展开与回滚确认截图验证。

### 14. 通信流程说明图与公网探测状态快照（自 0.28.0 起）

自 0.28.0 起，桌面端提供通信流程说明图，把一般流程示意、当前快照/探测状态与未知边界分开表达，严格遵循「说明图展示一般流程，运行状态标注观测时间，回放只使用历史证据，三者不能相互替代」的设计边界：

- **纯映射模块 `src/core/communication-guide.ts`**：无 Node、Express 或 Electron 运行时依赖（仅引用同目录纯模块 `approval-explanation.ts` 的常量并本地声明 `PublicProbeResultLike` 窄类型），主进程、渲染进程（Vite 浏览器 bundle）与 Vitest 共用同一份映射逻辑。`buildCommunicationGuide(input: CommunicationGuideInput)` 内部绝不调用 `Date.now()` 等系统时钟，全部状态判断与 `observedAt` 均来自 `input.generatedAt` 或 `input.lastPublicProbe.observedAt`（可选 `input.now` 只用于配对码剩余秒数倒计时文案，不影响任何节点 `statusKind`/`tone`/`observedAt`），保证同一输入多次调用结果完全相等（测试同时用 `Date.now` 间谍断言零调用）。`formatGuideTimestamp` 用本地年月日时分秒补零输出确定性的 `YYYY-MM-DD HH:MM:SS`，不依赖 locale。
- **固定 8 个节点与三态**：节点顺序固定为 `web` → `https` → `loopback` → `auth` → `policy` → `approval` → `execute` → `respond`（对应网页与模型决策 → 公网 HTTPS 转发 → 本机回环服务 → 身份检查 → 权限裁决 → 桌面审批 → 执行或桥接 → 结果返回与留痕）。`loopback` 独立成节点用于展示「本机在线而公网可达性未知」；`approval` 明确标为按需分支（`schematic`、非每次必弹）；`web` 与 `respond` 标 `schematic`（`observedAt` 为 `null`）并在 `unknownNotes` 写明 Google/网页内部不可观测。每个节点均包含 `statusKind`、`tone`、`statusBadge`（文字带「当前状态/示意/未知」前缀，绝不只靠颜色传达）、`plainExplanation`、`currentFacts`、`schematicNotes`、`unknownNotes` 与非空 `settingsActions`（tab 白名单限定 9 个既有 `AppTabId` 字面量、external 仅 `https://`、command 为 `probe_public`/`test_popup`/`create_pairing`）。项目策略分布按 `listProjectsWithStatus()` 真实字段 `readMode`/`writeMode`/`commandMode` 统计，缺省值与 `projects.ts` 归一化规则一致（读 `auto`、写 `ask`、命令 `ask`）。
- **公网 HTTPS 节点（`https`）判定矩阵**：未配置 `publicBaseUrl` → `unknown`/`muted`「未知 · 未配置公网入口」、`observedAt: null`；已配置但 `lastPublicProbe` 为 `null` → 无论本机是否在线、本地 `funnel.funnelOn443` 或 `tailscale` 在线与否一律 `unknown`/`unknown`「未知 · 尚未做公网探测」、`observedAt: null`，本地 Funnel 开关只作为标注「非端到端证据」的配置事实列出；探测 URL 与当前 `publicBaseUrl` 的 `origin` 不一致（经 `new URL().origin` 比较并对非法字符串安全回退前缀匹配、不抛异常）→ `unknown`/`warn`「公网地址已变更，需重新探测」、`observedAt` 取上次探测时间并标明针对旧地址；同 origin 且 `ok: true` → `current`/`ok`「公网探测通过」并写明非实时保证与不等同 Google 云端 MCP 会话，超过 5 分钟追加「该探测距今已较久」提示（暂停时另提示 `/health` 仍 200 而 `/mcp` 503 `service_paused`）；同 origin 且 `ok: false` → `current`/`danger`「公网探测未通过」，错误摘要剔除 URL userinfo、查询参数令牌、Bearer 与常见令牌前缀并截断至 200 字符以内。
- **HubService 内存探测快照与并发防旧覆盖**：`HubService` 新增私有字段 `lastPublicProbe`（初始 `null`）与 `publicProbeSeq`（初始 `0`）。`probePublicUrl()` 发起时递增序号并固定当时的 `this.publicBaseUrl` 传给 `probePublicHealth`，`await` 完成后只有 `seq === this.publicProbeSeq`（最新一次发起的探测）才写入 `this.lastPublicProbe`、记录日志并 `emit("state-changed")`；过期晚到的响应仍把本次真实探测结果返回给当次调用者，但不覆盖快照也不推送旧状态（取舍：调用者拿到自己发起那次探测的真实响应，而快照始终代表最新一次发起的探测）。`getSnapshot` 返回新增可选字段 `generatedAt` 与 `lastPublicProbe`（浅拷贝），`renderer/src/types.ts` 同步声明可选字段。`lastPublicProbe` 只存进程内存，不写 `hub-state.json` 也不新增状态文件——探测属时效观测，跨重启保留旧结果容易被误当当前连通事实，重启回到未探测 `unknown` 更诚实。IPC 沿用已有 `hub:probe-public-health`，`main.ts` 的 `state-changed` → `"hub:snapshot"` 推送自动把新快照推给渲染层；不新增公网 `/mcp` 工具（非桥接工具仍为 13 个）、不挂公网管理路由、不新增管理 HTTP/MCP 端点。
- **方案对比与三类确认管理方模型**：`schemes` 输出 `tailscale-auto` 与 `custom` 两套方案（`isActive` 按 `domainMode` 互斥），分别列出 TLS/域名归属方、转发链路（均落到本机回环 `127.0.0.1:<port>`）、本机前提、优势、限制（含仅 `--https=443`、严禁 `tailscale funnel reset`、Funnel 本地开关不等于公网可达；反代域名/证书/超时由用户侧管理）与排障要点。`channels` 输出三类确认界面：`pairing_page`（`managedByKind: "local_service"`，本机中枢 OAuth 服务管理，状态 `current` 并动态计算剩余秒数）、`gemini_web`（`managedByKind: "google"`，Google 管理，状态恒为 `unknown`）、`desktop_popup`（`managedByKind: "local_desktop"`，本机桌面应用管理，状态 `current` 说明当前配置参数且不伪造此刻正开窗）；`channelSummary` 直接拼接 `approval-explanation.ts` 的 `APPROVAL_CHANNEL_NOTE`，确保与浮窗、降级弹窗和活动详情文案同源不漂移。
- **学习与指南** 从 0.30.0 起按用途拆分。「通信原理」「授权实验」使用 `renderer/src/learning/lessons.ts` 生成模拟步骤，全景图、单步讲解和时间线共享同一进度。未决定前，写入路径只生成到审批步骤。选择拒绝后不生成执行步骤。演示不接收真实快照或操作回调。
- **当前状态** 由 `CommunicationGuidePanel.tsx` 读取快照，默认选中公网节点，展示八个环节的观测情况。技术说明、两种转发方案对比和三种确认界面按需展开。公网探测只有明确点击时才执行。「网络配置」保留原有接入步骤，连接总控的配置链接直达此页。

验证见 [通信说明图测试](../tests/communication-guide.test.ts)（8 项：纯函数与状态矩阵 6 项、真实隔离 HubService 探测/防旧覆盖/不落盘/重启归零 1 项、公网 `/mcp` 13 工具与管理路由无回归 1 项）及离屏 Electron 真实 `preload.cjs`/`index.html` 点选与新鲜帧截图核对。

### 15. 按真实活动回放一次操作的判定过程（自 0.29.0 起）

自 0.29.0 起（架构决策见 [ADR 0007](adr/0007-read-only-activity-replay-historical-evidence.md)），「连接总控 → 最近调用与审批动态」提供单次调用的只读回放。自 0.30.0 起，回放移至「学习与指南 → 调用回放」，与教学演示和当前状态分开。

- **纯函数模块 `src/core/activity-replay.ts` 与签名物理隔离**：模块内仅有 `import type { ActivityEntry } from "./projects.js"`，编译后零 `import`/`require`、无 `fs`/`http`/Electron 依赖、零 `Date.now()` 调用，可直接打入渲染层 Vite bundle。导出 `buildActivityReplay(entry: ActivityEntry): ActivityReplay`（形式参数个数恒为 1，只读不修改入参，可对深冻结对象执行）与 `redactReplayText(text: string): string`。函数签名不接收 `ProjectStore`、当前权限/授权列表、配置或回调，从接口上杜绝「按当前权限倒推历史」。不新增任何回放专用 IPC、公网路由或管理端点，公网 `/mcp` 非桥接工具保持 13 个。
- **五态语义与固定七步判定表**。时间线同时显示图标和状态文字，选中环节展示具体结论与可展开的证据。

| 步骤 `id`（顺序 1–7） | 标题 | `passed`（经过/完成） | `skipped`（跳过） | `rejected`（拒绝/拦截） | `failed`（失败点） | `unknown`（未知） |
|---|---|---|---|---|---|---|
| `web_request`（1） | Gemini 网页内部发起与网页侧确认 | —（恒不取） | —（恒不取） | —（恒不取） | —（恒不取） | **恒为 `unknown`**：网页内部调用决策与网页确认属 Google 侧黑盒，本机不可观测 |
| `reach_hub`（2） | 请求经 HTTPS 到达本机服务 | **恒为 `passed`**：本机存在该条活动记录即证明请求到达 HTTP 处理链；Funnel/反代/直连区分、传输耗时与 Google 是否收到响应记入 `unknownNotes` | — | — | — | — |
| `entry_check`（3） | 入口参数校验与红线前置门禁 | `approvalSource` 为非空普通来源代号（未被 `not_decided` 或红线终止） | — | `approvalSource` 为 `redline` / `redline_custom`（拦截点 · 命中内置/自定义红线） | `approvalSource === "not_decided"`（失败点 · 未进入权限裁决） | `approvalSource` 缺失、非字符串或空字符串 |
| `permission_decision`（4） | 权限裁决（策略与授权匹配） | `decision.verdict === "allowed"`；无 `decision` 且旧 `status === "allowed"` 时标「已放行（旧记录无范围详情）」 | `approvalSource === "not_decided"`（无矛盾 `decision`）或红线来源（`decision.verdict: denied` 属前置红线已否决兜底） | 非红线来源的 `decision.verdict === "denied"`（人工拒绝/超时/`prompt_error`/项目策略/服务或技能停用），或无 `decision` 的旧 `status: "blocked"`/`"denied"` | —（`not_decided` 无 `decision` 时未进入裁决标跳过） | 无 `decision` 且旧 `status === "error"`（不猜权限放行或拒绝）、`not_decided` 与 `decision` 同时存在等矛盾、`approvalSource` 为空 |
| `desktop_prompt`（5） | 桌面审批浮窗（`status: passed` 仅表示浮窗环节发生，不表示审批通过） | 证据 A：`waitMs > 0` 或有 `decision.prompt` 快照；`statusLabel` 按来源写明「人工允许 / 人工拒绝 / 等待超时 / 弹窗异常 / 浮窗结果未明确记录」，附 `waitMs` 与 `timeoutSeconds`、当时选项标签，不补不存在的选项 | 证据 B：`waitMs === 0` 且来源在免审/缓存/会话命中集合（含 `project_write_auto`、`write_30m_cached`、四个读取缓存源、`mcp_bridge_auto`/`mcp_bridge_session`、技能/上下文/日志/桥接目录免审、`cached` 旧代号等）→「跳过 · 未弹浮窗」；前置拒绝集合（`redline`/`redline_custom`/`project_policy`/`mcp_bridge_disabled`/`skill_disabled`）且 `waitMs === 0` → 跳过未弹窗；`not_decided` 且 `waitMs === 0` →「跳过 · 未进入审批」 | — | — | **证据不足一律 `unknown`，绝不默认 `skipped`**：人工裁决来源却 `waitMs === 0` 且无快照、来源为空/未知、`waitMs` 缺失/负数/NaN 且无快照（非法 `waitMs` 不当 0） |
| `tool_execution`（6） | 本机工具执行 / 桥接上游执行 | `execution === "succeeded"`（附白名单键名指标如 `exitCode`） | `execution === "not_run"`（区分权限/策略未放行未执行、`not_decided` 未进入判定、放行后队列满或取消未发出） | —（权限拒绝体现在第 4 步，执行未发生如实标跳过而非拒绝/失败） | `execution === "failed"`（若权限已放行明确写失败不在权限环节，桥接写上游返回错误或异常；字段矛盾另记 `unknownNotes`） | `execution === "unknown"`（不能当成功也不能当未执行）或 **`execution === undefined`（一律 `unknown`，绝不从 `status: allowed` 推断成功）** |
| `response_return`（7） | 结果返回与本机留痕 | `responsePreview !== undefined` 或有有效 `totalDurationMs` → 徽标「本机已产出返回（网页接收未知）」，附截断/字符数与总耗时（未拆分说明） | — | — | — | 预览与有效 `durationMs` 皆无 →「未知 · 未记录返回信息」；无论哪态 `unknownNotes` 均固定包含 Google 是否收到返回、模型是否阅读/遵循不可观测 |

- **顶层 `ActivityReplay` 契约**：`legacySimplified`（`decision === undefined && execution === undefined`）与 `hasDecision`、`hasExecutionField` 分开表达，界面在 `legacySimplified` 时显示中性旧版本提示条「该记录由较早版本写入（缺少完整 decision/execution 字段）：缺失的环节已按未知标出，未按当前权限补写」。`totalDurationMs` 与 `promptWaitMs` 仅在 `typeof === "number"` 且有限非负时取值，否则 `null`；`ReplayStep` 类型**不含 `durationMs` 字段**，`promptWaitMs?: number` 只挂在 `desktop_prompt` 一步。`hasAnyPreview` 在脱敏拷贝上判断 `argsPreview !== undefined || responsePreview !== undefined`；为 `false` 时模型与界面均给出明确提示「该条记录没有保存参数或返回内容预览（可能因记录时关闭了内容预览开关、预览为空或请求在返回前结束），回放不会读取磁盘或重新执行来补内容」——不武断归因单一原因，也不读盘补内容。
- **二次凭据脱敏 `redactReplayText`**：纯字符串正则处理、零外部依赖，按「JSON/键值敏感字段值（保留键名结构替换为 `••••••••`）→ URL 查询参数 `access_token`/`refresh_token`/`token`/`code`/`key`（值长 ≥4）→ `Bearer` 令牌 → `gwm_local_` 管理令牌 → `sk-` 前缀密钥 → JWT 三段形态」顺序遮罩，单段超过 8192 字符截断并标注（避开半个 UTF-16 代理对）。模型内 `target`/`projectName`/`summary`/`argsPreview`/`responsePreview`/`detail`/`promptOptionLabels`/`metrics` 值等展示文本全部过脱敏；面板渲染 `explainActivity(entry)` 的 `line.text` 也过同一 `redactReplayText`。
- **展示同源判定依据**。`ActivityReplayPanel.tsx` 复用 `explainActivity(entry)` 和 `buildActivityReplay(entry)`，优先定位拒绝或失败环节。耗时、缺失字段、已有脱敏预览按需展开。关闭后续预览记录不删除已有历史证据。
- **定位历史记录**。`ActivityList` 通过 `DashboardView` 将所选活动标识交给应用，`ReplayBrowser` 从快照选取对应记录。新增活动不改变已选记录，目标过期时提示重新选择。
  - 离屏 Electron 几何诊断发现并修复 `.activity-explain` 缺少 `.activity-explain-row { display: contents; }` 的既有网格缺陷（0.19.0 引入 `浮窗选项`/`交互渠道` 长文本行后，包装 `<div>` 作为 `max-content` 网格项把首列撑至 2195px、第二列压成 0px 并产生 3300px 空白框与横向滚动）；修复后首列约 48px，各 `<dt>/<dd>` 成对对齐。
  - 同页修复旧记录 `waitMs` 缺失时行徽标与耗时行显示 `undefinedms` 的瑕疵（仅对有限 `waitMs` 拼接毫秒，缺失时显示「未记录」）。

验证见 [只读回放测试](../tests/activity-replay.test.ts)（6 项，含真实 OAuth `/mcp` 三路径、权限反转后回放 `toEqual` 不变、上游调用计数不变、旧记录矩阵与 `readFileSync` 零次间谍断言）及离屏 Electron（`offscreen: true`、`show: false`、`backgroundThrottling: false`、真实编译 `preload.cjs` 与 `index.html`）点选四路径、同源放行依据逐字对照与 4 张新鲜帧截图核对。

### 16. 中英文共享词典与语言热切换

自 0.32.0 起，应用完整提供简体中文（`zh-CN`）与英文（`en-US`）热切换能力，覆盖全部 9 个导航页面、审批浮窗、托盘菜单与 OAuth 授权页，默认跟随操作系统语言：

- **共享词典与类型约束**：`src/core/i18n.ts` 以简体中文为键源导出 `zhCN`，英文 `enUS` 声明为 `Record<TranslationKey, string>`，新增或缺失词条会在主进程与渲染层类型检查阶段直接报错；`extractTranslationPlaceholders` / `interpolate` 处理 `{name}` 参数插值。词典完整性测试断言中英文键集合完全对称、占位符一致、无空值且英文词条无中文残留。
- **语言偏好与解析**：`UserConfig.locale`（`system` / `zh-CN` / `en-US`，默认 `system`）持久化在外部 `config.json` 并同步输出到 `config.example.json`；加载与更新时非法值均回退 `system`。`resolveLocale(preference, systemLocale)` 将 `zh` 开头系统语言解析为 `zh-CN`，其余解析为 `en-US`；Electron 主进程传入 `app.getLocale()`，无头模式与测试默认读取运行环境 `Intl` 语言并支持 `HubServiceOptions.systemLocale` 覆盖。`HubSnapshot.resolvedLocale` 随快照推送到渲染层。
- **渲染层热切换**：`renderer/src/i18n.tsx` 提供 `I18nProvider` 与 `useI18n`；侧边栏底部语言选择器通过既有 `hub:update-config` 写入偏好，`HubService.updateConfig` 触发 `state-changed` 推送新快照，主窗口品牌副标、分组导航、操作提示、暂停提示与 `document.title` 立即刷新，无需重启，重启后从 `config.json` 恢复。
- **主进程与 OAuth 同步**：`src/electron/tray-content.ts` 以纯函数生成托盘菜单标签、额度剩余摘要、悬停提示与调试提示（`main.ts` 仅在 `refreshTray` 中组装 Electron 菜单并绑定动作）；`state-changed` 时同步重建托盘并刷新主窗口与预热审批浮窗标题、广播 `hub:locale`（预热审批浮窗另可通过 `hub:get-locale` 拉取当前语言）。`src/auth/oauth.ts` 的 `/oauth/authorize` GET/POST 每次请求通过 `getLocale` 读取当前生效语言渲染配对页、错误提示与暂停/过期响应。
- **协议与用户数据隔离**：MCP 工具名、参数结构、OAuth 端点、管理 API 与状态文件既有键名均不随语言变化；用户填写的项目名、规范正文与第三方返回内容保持原样。
