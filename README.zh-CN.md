# Gemini Web MCP Hub

[English](README.md) | **简体中文**

[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Electron](https://img.shields.io/badge/Electron-35-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-6366F1)](https://modelcontextprotocol.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **像使用本地 Agent Harness 一样使用 Google Gemini Web** —— 直连本机代码库、复用本地**技能库（Skills）**、一键桥接本机已有 **MCP 服务**，每次敏感操作均经桌面置顶浮窗实时审批。

一个开源的、本地优先的远程 **MCP（Model Context Protocol）** 桌面管理中枢，面向 **Google Gemini Web**（`gemini.google.com`）提供 **OAuth 2.1 配对认证**、**桌面置顶审批浮窗**、**中英文双语界面热切换** 与 **Tailscale Funnel 一键诊断**。

<p align="center">
  <img src="docs/images/dashboard-zh.png" alt="Gemini Web MCP 管理中枢 — 连接总控" width="880" />
</p>

## 核心特色一览

### 1. 本地技能库（复用 `~/.agents/skills` 与项目 `.agents/skills`）

把你本机已为其他编程 Agent 维护的 `SKILL.md` 技能直接接入 Gemini Web，告别反复复制粘贴。每个技能以「**是否开启**」和「**模型主动调用 / 仅手动调用**」两个独立属性管理，新发现默认停用，模型按需通过 `read_skill` 加载完整说明与附属文件。

<p align="center">
  <img src="docs/images/skills-zh.png" alt="本地技能库：全局与项目技能分组、双属性开关与正文预览" width="880" />
</p>

### 2. 常驻 MCP 桥接（把本机其他 Agent 的 MCP 服务无缝转给 Gemini Web）

已经在 Claude Code、Codex、Cursor、VS Code 或 OpenCode 里配好了一堆 `stdio` / Streamable HTTP / SSE MCP 服务？通过**导入中心**只读扫描一键导入、按全局或项目作用域分组、自动脱敏环境变量与请求头密钥，按需把全局工具平铺到顶层，写操作自动经桌面审批浮窗把关。

<p align="center">
  <img src="docs/images/mcp-bridge-zh.png" alt="MCP 桥接：统一管理 stdio 与 HTTP 上游服务、工具清单与只读白名单" width="880" />
</p>

### 3. 实时桌面审批与透明通信链路

| 桌面置顶审批浮窗（带 Diff 预览与影响/有效期说明） | 八节点交互式通信流程图与本机运行状态 |
| :---: | :---: |
| <img src="docs/images/approval-popup-zh.png" alt="桌面置顶审批浮窗" width="420" /> | <img src="docs/images/communication-guide-zh.png" alt="八节点通信流程图与本机运行状态" width="460" /> |

## 典型使用场景

- **在 Gemini 网页端直接阅读与编辑本机代码库**：让 Gemini 检索文件（`glob` / `grep_search`）、查看 `git_info` 并提出精准改动，任何落盘修改前都在桌面弹出带 Diff 预览的置顶审批浮窗。
- **复用已有的本地技能库与 MCP 服务**：直接把本机 `~/.agents/skills`、项目 `.agents/skills` 以及已在 Claude Code、Codex、Cursor、VS Code、OpenCode 中配置好的 MCP 服务安全接入 Gemini Web，无需重复维护。
- **精细掌控送给模型的上下文**：组合全局/项目规范模块、受控本机 Markdown 章节引用、仓库文档、本机解释器与开发工具版本事实，并在「上下文预览」页提前核对截断、重复与潜在冲突。
- **看懂并审计每一次远程调用**：在「活动记录」查看脱敏预览与放行依据，在「学习与指南 → 调用回放」逐步复盘单次历史判定，或在「授权实验」无副作用演练审批边界。

## 安全心智模型

把本机工具暴露给云端网页应用需要清晰的权限边界。Gemini Web MCP Hub 把控制权严格拆成三个互不替代的层次：

1. **三类确认界面各司其职、互不替代**：
   - **本地配对页**（由本机中枢提供）：仅通过一次性配对码建立 OAuth 2.1 连接身份，不代表同意任何文件读写或命令执行。
   - **Gemini 网页提示**（由 Google 管理）：网页内的连接或调用确认，本机无法观测其点击状态或复用时长，也不能替代本机审批。
   - **本机桌面浮窗**（由本桌面应用管理）：公网无法触达的置顶门禁，专门裁决单次工具调用是否允许在本机读取、写入、执行命令或调用桥接服务。
2. **分层稳妥权限与不可绕过红线**：
   - **只读工具**（`load_project_context`、`list_directory`、`read_file`、`glob`、`grep_search`、`git_info`）：支持仅本次、本次会话放行，或按项目设为「免弹窗读取 / 每次询问 / 禁止读取」。未登记的普通目录读取默认仅本次会话放行，长期记住后以「授权目录（非项目）」独立收纳于「安全与权限」，绝不悄悄污染项目列表。
   - **写入工具**（`write_file`、`edit_file`）：按项目支持「每次确认（展示改动 Diff，可选 30 分钟限时免确认，按配对隔离）/ 免确认写入 / 禁止写入」。
   - **命令执行**（`run_command`）：每次均须在桌面浮窗核对工作目录与完整命令后单次放行（或按项目设为「禁止执行」），永不支持静默自动放行。
   - **内置不可绕过红线**：磁盘根目录、操作系统目录与敏感凭证路径（`.ssh`、`.aws`、`.gnupg`、`.env*`、`*.pem`、`*.key`、浏览器配置目录）在弹窗前即硬拦截。
3. **诚实的观测边界**：
   - 「上下文预览」明确区分 **预览**、**最近一次实际返回** 与 **模型采用（未知）**——本机只展示发出了什么，绝不假称知道云端模型是否采纳。
   - 「当前状态」明确区分 **当前状态**（带观测时间）、**示意**（一般流程）与 **未知**（未探测或 Google 云端内部）。
   - 「调用回放」只依据单条历史记录本身重演七步判定，不读取当前权限、不重新执行工具，也不读盘补齐缺失预览。

## 核心特性

- **告别手改目录白名单**：在 Gemini 对话中直接给出任意本地路径；遇到未授权目录时，桌面实时弹出置顶审批浮窗，标明发起方、目标范围、原因、影响与有效期。
- **规范模块与受控 Markdown 引用**：在「规范模块」页按顺序、启停、字符上限与作用范围管理规范；支持导入 Markdown 独立副本或受控引用并只复用指定标题章节，来源变动须经差异审阅后确认生效。
- **本机管理接口、草稿与桌面发布**：可在「安全与权限」按需开启仅监听 `127.0.0.1` 的独立管理端口（REST `/management/v1` 与无状态管理 MCP `/management/v1/mcp`，永不暴露公网），使用专用哈希令牌按能力与项目范围授权。外部助手只能提交独立草稿；批准发布、基线重比对与只恢复正文的回滚只能在桌面完成。
- **本地技能库**：扫描 `~/.agents/skills`、自定义目录与已登记项目的 `.agents/skills`（兼容 Windows Junction / 符号链接），以「是否开启」与「模型主动调用」双属性正交管理，新发现技能默认停用。
- **常驻 MCP 桥接**：转发本机已配置的其他 Agent 的 MCP 服务（`stdio` / Streamable HTTP / SSE），支持全局与项目级作用域、只读导入中心一键扫描多客户端配置、读自动写弹窗审批、`stdio` 串行排队及全局顶层工具平铺。
- **内置引导与诊断闭环**：「学习与指南」提供通信原理（5 种模拟案例）、授权实验、当前状态、调用回放与网络配置，配套 Tailscale 诊断、Funnel `443` 开关、公网 `/health` 自检与「暂停公网接入」一键熔断。
- **中英文双语热切换**：侧边栏一键在简体中文与英文之间即时切换，主窗口 9 个视图、系统托盘、预热审批浮窗与浏览器 OAuth 配对页同步刷新，无需重启。

## 架构与调用链路

```mermaid
flowchart LR
  Gemini["Google Gemini Web（云端）"] -->|"OAuth 2.1 + POST /mcp（HTTPS 443）"| Tunnel["Tailscale Funnel 443 / 自备 HTTPS 反代"]
  Tunnel -->|"仅转发至回环"| Express["本机 Express 5（127.0.0.1:48800）"]
  Express -->|"Bearer 校验与暂停开关"| MCP["无状态 Streamable HTTP MCP（13 个核心/技能/桥接工具 + 按需平铺工具）"]
  MCP -->|"红线与项目策略"| Gate["Electron 置顶审批弹窗"]
  Gate -->|"人工确认放行"| FS["本地项目目录"]
  MCP -->|"读取已开启技能"| Skills["本地技能库"]
  MCP -->|"按审批策略转发"| Bridge["本机其他 MCP 服务"]
```

## 网络条件与接入要求

`gemini.google.com` 由 Google 云端服务器发起调用，**无法直连** `http://127.0.0.1`、局域网 IP 或自签名证书，必须具备公网可信 HTTPS 入口：

1. **方案 A — Tailscale Funnel（推荐，免服务器免公网 IP）**：
   - 安装并登录免费 [Tailscale](https://tailscale.com/download) 账号。
   - 在 Tailscale Admin Console 的 **DNS** 开启 **MagicDNS** 与 **HTTPS Certificates**，并在 **Access Controls** 放行 `"funnel"`：
     ```json
     {
       "nodeAttrs": [
         { "target": ["autogroup:member"], "attr": ["funnel"] }
       ]
     }
     ```
   - 若系统开启全局代理，请确保 `*.ts.net` 与 Tailscale 流量直连绕过代理。
2. **方案 B — 自备 HTTPS 反向代理**：
   - 使用 Cloudflare Tunnel（`cloudflared tunnel --url http://127.0.0.1:48800`）、Caddy 或 Nginx 反代到 `http://127.0.0.1:48800`。
   - 在「连接总控」将域名来源切换为「自定义域名」。
3. **调用超时说明**：Gemini Web 单次工具调用超时约 **20 秒**，本机默认审批等待时间为 **15 秒**（可在「安全与权限」调整）。

## 快速上手步骤

### 方式一：交给本地 AI Agent 一条龙自动配置（推荐）

打开桌面端 **「连接总控」** 或 **「学习与指南 → 网络配置」**，点击 **「复制 Agent 自动配置提示词」** 发给本地编程 Agent（Claude Code / Codex / Antigravity / Cursor / OpenCode 等）；或展开下方通用提示词：

<details>
<summary>点击展开通用版「Agent 一条龙配置公网通道」提示词</summary>

```markdown
请作为我的本机网络与部署助手，帮我把运行在本机 http://127.0.0.1:48800 的 Gemini Web MCP 服务打通公网可信 HTTPS 入口，并输出可直接填入 Google Gemini Web 的 MCP 地址。
安全红线：1) 严禁将监听地址改为非回环地址；2) 操作 Tailscale Funnel 仅限 `tailscale funnel --bg --https=443 http://127.0.0.1:48800` 与 `tailscale funnel status`，严禁执行 `tailscale funnel reset`；3) 需要我登录或网页后台勾选时请暂停并给出直达链接与可复制配置。

请按序执行：
1. 检查 http://127.0.0.1:48800/health 是否返回 `"service": "gemini-web-mcp"`。
2. 优先检测 Tailscale：确认已安装 CLI、节点在线、MagicDNS 已开、HTTPS Certificates 已开、ACL nodeAttrs 已放行 `"funnel"`；缺项时给出直达链接（https://tailscale.com/download / https://login.tailscale.com/admin/dns / https://login.tailscale.com/admin/acls）和 nodeAttrs JSON 片段等我确认；就绪后执行 `tailscale funnel --bg --https=443 http://127.0.0.1:48800`。若不用 Tailscale，则协助配置 Cloudflare Tunnel 或 Caddy/Nginx 反代到 http://127.0.0.1:48800。
3. 请求 https://<公网域名>/health 确认公网返回 HTTP 200（刚开启证书若超时请等待 15-30 秒后重试最多 3 次，若遇 DNS/代理拦截请提示绕过 `*.ts.net`）。
4. 完成后给我最终的 `https://<公网域名>/mcp` 地址，并指引我在 gemini.google.com 填入地址与一次性配对码。
```

</details>

### 方式二：手动 3 步配置

1. 启动 **Gemini Web MCP** 桌面应用（从 GitHub Releases 下载安装包/便携版，或源码运行 `pnpm start`）。
2. 按「连接总控」顶部的 **快速上手检查清单** 或 **学习与指南 → 网络配置** 推进：
   - 确认 Tailscale 诊断就绪后点击 **开启 Funnel (443)**（首次签发证书约需 30–60 秒）。
   - 点击 **公网连通自检**，确认提示「公网可达」。
   - 点击 **开启配对窗口** 获取 8 位一次性配对码（`XXXX-XXXX`）。
3. 在 `gemini.google.com` → **Settings → Connected Apps → Custom apps → Add a custom app**（直达 `https://gemini.google.com/customize/connectors`）：
   - 无需上传插件包或安装浏览器扩展，直接填入 `https://<设备名>.<tailnet>.ts.net/mcp`（或自定义域名 `/mcp`）。
   - 在本机授权页输入一次性配对码完成 OAuth 2.1 绑定。
   - 图标与连接器元数据（`serverInfo`、`/icon.png`、`/favicon.ico`、OAuth `logo_uri`、`/.well-known/mcp/server-card.json`）自动发布。*（需个人 Google 账号并开启 Gemini 活动记录；旧版升级后若需刷新图标缓存，在 Gemini Web 中移除并重新添加连接器即可。）*

## 下载安装、SmartScreen 提示与 SHA-256 校验

GitHub Releases 通过 GitHub Actions 从标签源码自动构建 Windows x64 安装包（`Gemini Web MCP Setup <version>.exe`）、便携版（`Gemini Web MCP <version>.exe`）与 `SHA256SUMS.txt`。

当前发行版**尚未进行付费 Authenticode 代码签名**，Windows Defender SmartScreen 首次启动时可能提示「未知发布者」。运行前请在 PowerShell 中对照 `SHA256SUMS.txt` 核验完整性：

```powershell
Get-FileHash -Algorithm SHA256 ".\Gemini Web MCP Setup <version>.exe"
Get-Content ".\SHA256SUMS.txt"
```

如果不愿运行未签名预构建二进制，可随时按 [本地开发与 Windows 打包](#本地开发与-windows-打包) 从标签源码自行构建一致的安装包。

## MCP 工具一览（13 个）

公网 `/mcp` 固定注册 13 个非桥接工具：9 个内置工具、2 个技能工具与 2 个桥接网关工具。

| 工具名 | 类型 | 默认审批策略 | 安全限制 |
|---|---|---|---|
| `load_project_context` | 上下文 / 只读 | 全局直接返回 / 未授权目录询问 | 组装规范模块、仓库文档、已启用技能索引、桥接摘要、执行环境与开发工具版本 |
| `list_directory` | 只读 | 按目录询问 / 项目策略 | 遍历深度 `1–4`、最多 `500` 项，过滤敏感文件与红线 |
| `read_file` | 只读 | 按目录询问 / 项目策略 | 仅限 UTF-8 文本（`<= 2 MiB`），单次最多 `400` 行 / `32 KiB`，带行号与原始字节 `sha256` |
| `glob` | 只读 | 按目录询问 / 项目策略 | 按路径模式定位文件，默认 `100` 条，过滤 `.git`、`node_modules`、`.env*` 与红线 |
| `grep_search` | 只读 | 按目录询问 / 项目策略 | 文本/正则搜索内容，默认 `60` 处命中，有无 ripgrep 行为一致 |
| `git_info` | 只读 | 按目录询问 / 项目策略 | 只读查看 `status`、`diff`、`log` |
| `write_file` | 写入 | 每次弹窗展示 Diff（可选 30 分钟缓存） | UTF-8 文本（`<= 1 MiB`），整文件新建/覆盖，支持 `expectedSha256`，批准后才建父目录 |
| `edit_file` | 写入 | 每次弹窗展示 Diff（可选 30 分钟缓存） | UTF-8 文本（`<= 1 MiB`），精确唯一匹配或 `replaceAll`，支持 `expectedSha256`，保留 BOM 与换行符 |
| `run_command` | 命令执行 | 强制单次弹窗确认（永不自动） | 展示 `cwd` 与完整命令；超时/断连清理整棵进程树；长日志落隔离临时目录供 `read_file` 分页读取 |
| `list_skills` | 技能 / 只读 | 已开启技能白名单 | 仅列「已开启」且「允许模型主动调用」的技能 |
| `read_skill` | 技能 / 只读 | 已开启技能白名单 | 仅限技能目录相对路径，拦截路径逃逸、外跳软链与红线，单次最多 `400` 行 |
| `list_bridged_tools` | 桥接 / 只读 | 直接返回 | 列出已启用桥接服务的工具清单、JSON Schema 与只读判定 |
| `call_bridged_tool` | 桥接 / 调用 | 按服务策略（默认读自动、写弹窗） | 转发至上游 MCP；`stdio` 默认串行排队，超时上限 `18` 秒 |

仅全局桥接服务可平铺为 `mcp__<服务id>__<工具名>` 顶层工具；项目级服务需先调用 `load_project_context` 获取 `projectContext`（30 分钟有效、按配对隔离）并作为顶层参数传入网关工具。

## 配置文件与个人数据隔离

所有偏好、OAuth 令牌、已登记项目与运行期状态均保存在仓库外部（Windows 默认 `%LOCALAPPDATA%\gemini-web-mcp\`，可用 `GEMINI_MCP_STATE_DIR`、`GEMINI_MCP_CONFIG`、`PUBLIC_BASE_URL` 覆盖）：

- `config.json`：设备与界面偏好（结构范例见 [config.example.json](config.example.json)）
- `auth-state.json`：OAuth 客户端与 SHA-256 哈希令牌
- `hub-state.json`（`version: 3`）：正式项目、长期授权目录、规范模块与自定义红线
- `activity-log.json`：最近 100 条调用与审批审计流水（含判定依据与可选脱敏预览）
- `skills-state.json`、`mcp-bridges.json`、`gemini-web-cookie.json`（`0600`）、`management-auth.json`（`0600`）、`management-drafts.json`（`0600`）、`prompt-versions.json`（`0600`）

## 技术栈与目录结构

| 层级 | 核心技术 |
|---|---|
| 运行时与语言 | Node.js（`>= 20`）、TypeScript 5.9（ESM） |
| 服务与 MCP 协议 | Express 5、`@modelcontextprotocol/sdk`（无状态 Streamable HTTP）、Zod 3 |
| 认证与安全 | OAuth 2.1（PKCE S256 + RFC 7591 DCR + RFC 9728）、SHA-256 令牌哈希 |
| 桌面容器与界面 | Electron 35（上下文隔离 preload + 预热审批浮窗）、React 19、Vite 6、`lucide-react` |
| 测试与打包 | Vitest 3、`tsx`、`electron-builder` 26（Windows NSIS 与便携版） |

```text
gemini-web-mcp/
├── src/                # 核心服务、OAuth 2.1、审批红线、13 个 MCP 工具、本机管理接口/MCP、Electron 主进程
├── renderer/           # React 19 + Vite 6 管理界面（9 个视图 + 审批浮窗 + 交互式学习指南）
├── scripts/            # 无头审批弹窗、静态脱敏检查、干净开源仓库导出脚本
├── tests/              # Vitest 单元/集成测试与离屏 Electron 冒烟测试
├── docs/               # 中英文架构设计、网络配置指南、技能与桥接指南、脱敏截图与 ADR
└── config.example.json # v2 外部配置文件结构范例
```

## 本地开发与 Windows 打包

环境要求：Node.js `>= 20`、pnpm、Git。

```bash
pnpm install
pnpm check:oss   # 静态脱敏与开源合约检查
pnpm typecheck
pnpm test
pnpm build
pnpm start       # 启动 Electron 桌面管理中枢
pnpm probe       # 无头 CLI 模式启动（不带桌面界面）
pnpm dist:win    # 构建 Windows 安装包与便携版（输出到 release/）
```

## 路线图与已知限制

- **桌面打包平台**：当前预构建安装包聚焦 **Windows x64**（NSIS 安装包与便携版）；无头服务与测试套件在 CI 中同时覆盖 Linux 与 Windows，macOS 与 Linux 桌面打包留待后续版本补齐。
- **未签名 Windows 安装包**：现阶段通过 GitHub Actions 公开源码构建并附带 `SHA256SUMS.txt` 校验，暂未采购付费代码签名证书。
- **Gemini Web 超时上限**：Google Gemini Web 单次工具调用约 20 秒超时，耗时长的构建或测试建议拆分执行。
- **单入口桥接网关工具**：同一工具名下混含读写的上游 MCP 工具暂不支持按参数自动放行，请勿加入只读白名单。
- **可选额度卡片**：因 Google 拦截嵌入式 WebView 登录，额度查询采用无痕浏览器粘贴 Cookie / cURL 方式接入（本地 `0600` 保存），仅在窗口前台且超时后自动刷新。

## 常见问题排查

- **刚开启 Funnel 时公网自检超时或报证书错误**：首次签发 Let's Encrypt 证书约需 30–60 秒，稍候重试「公网连通自检」。
- **Gemini Web 调用工具报超时**：建议审批倒计时保留 15–18 秒，并将常用只读项目设为「免弹窗读取」。
- **公网探测提示 DNS 解析失败**：排查系统代理是否拦截 `*.ts.net`，并确认 Tailscale 客户端在线。
- **启用的技能未被 Gemini 使用**：确认「是否开启」与「允许主动调用」均已打开，并在对话开头调用 `load_project_context` 或 `list_skills`。
- **桥接的 MCP 服务连接失败**：在「MCP 桥接」展开 `stderr` 日志检查命令路径与 `cwd`，修改后务必点击「保存配置」。

## 延伸阅读

- [架构与模块设计](docs/architecture.md)（[English](docs/architecture.en.md)）
- [网络条件与配置指南](docs/setup-guide.md)（[English](docs/setup-guide.en.md)）
- [技能库与 MCP 桥接使用指南](docs/skills-and-mcp-bridge-guide.md)（[English](docs/skills-and-mcp-bridge-guide.en.md)）
- [安全边界说明](SECURITY.md)
- [贡献指南](CONTRIBUTING.md)
- [变更记录](CHANGELOG.md)

## 许可证

[MIT](LICENSE)
