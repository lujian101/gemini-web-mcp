---
title: 网络条件与配置指南
created: 2026-12-16
updated: 2026-12-16
type: reference
tags: [setup, network, tailscale, onboarding]
tier: 2
status: active
sources: [internal]
confidence: high
module: meta
lifecycle: current
aliases: [上手指南, 网络要求, Tailscale Funnel 配置]
---

# 网络条件与配置指南

[English](setup-guide.en.md) | **简体中文**

## 为什么必须提供公网 HTTPS

Google Gemini Web（`gemini.google.com`）在云端解析并执行 Custom app 中的 MCP 工具调用，而非直接从本地浏览器发起连接：

1. **不可直连回环或内网地址**：`http://127.0.0.1:48800/mcp` 或局域网 IP 无法被 Google 云端服务器访问。
2. **必须具备受信任 TLS 证书**：自签名证书会被云端拒绝，需使用 Let's Encrypt、Tailscale Funnel 或 Cloudflare 签发的公网可信证书。
3. **工具调用超时预算**：Gemini Web 对单次 MCP 请求存在约 20 秒的客户端超时上限，因此本机默认审批等待时长设置为 **15 秒**。

## 一条龙交由本地 AI Agent 自动配置（推荐）

桌面端已在 **「连接总控」** 与 **「学习与指南 → 网络配置」** 顶部内置了动态提示词生成器：会自动带上你当前监听端口与 Tailscale 诊断快照。点击 **「复制 Agent 自动配置提示词」** 并发送给本地任意编程 Agent（Claude Code、Codex、Antigravity、Cursor、OpenCode 等），即可由 Agent 自动检查、引导授权后台开关、开启 Funnel/Tunnel 并完成 `/health` 端到端自检。

若在无界面环境使用，可直接复制以下通用模板（默认回环端口 `48800`）：

```text
请帮我将运行在本机 http://127.0.0.1:48800 的 Gemini Web MCP 打通公网可信 HTTPS 入口：
1. 严禁改为非回环监听，严禁执行 tailscale funnel reset（仅限 tailscale funnel --bg --https=443 http://127.0.0.1:48800）。
2. 先请求 http://127.0.0.1:48800/health 确认服务在线（service === "gemini-web-mcp"）。
3. 检查 tailscale status --self --json（登录、MagicDNS、HTTPS Certificates、nodeAttrs 含 funnel）；缺项时给出 Tailscale 控制台直达链接与 JSON 等我确认；就绪后开启 Funnel 443（或按需改配 Cloudflare Tunnel / Caddy）。
4. 轮询 https://<公网域名>/health 验证可达（首次证书等待 15-30s 重试），最终交付 https://<公网域名>/mcp。
```

## 网络接入方案对比

| 方案 | 前提条件 | 适用场景 | 优点 |
|---|---|---|---|
| **方案 A：Tailscale Funnel（推荐）** | 本机可正常联网并登录 Tailscale 免费账号 | 个人电脑、笔记本、无公网 IP 环境 | 自动签发 `*.ts.net` 域名与 TLS 证书，桌面中枢一键诊断与开关 |
| **方案 B：自备 HTTPS 反向代理** | 自有域名或 Cloudflare Tunnel / VPS 反代 | 已有反代基础设施或企业网络限制 Tailscale | 域名完全自主，中枢切至「自定义域名」即可对接 |

## 方案 A：Tailscale Funnel 完整配置

1. **安装并登录 Tailscale**：从 `https://tailscale.com/download` 安装客户端并登录账号。
2. **开启 MagicDNS 与 HTTPS Certificates**：进入 Tailscale Admin Console 的 **DNS** 页面，分别开启 **MagicDNS** 与 **HTTPS Certificates**。
3. **在 ACL 放行 Funnel 节点属性**：进入 **Access Controls**，在策略 JSON 中加入 `nodeAttrs`（若已有 `nodeAttrs` 请合并条目）：

```json
{
  "nodeAttrs": [
    {
      "target": ["autogroup:member"],
      "attr": ["funnel"]
    }
  ]
}
```

4. **开启 Funnel 443 并自检**：打开桌面端「连接总控」或「学习与指南 → 网络配置」，依次点击 **重新检测域名** → **开启 Funnel (443)** → **公网连通自检**，确认返回「公网可达」。

> 说明：程序仅执行 `tailscale funnel --bg --https=443 http://127.0.0.1:<port>` 与 `tailscale funnel --https=443 off`，绝不执行 `tailscale funnel reset`，不会影响设备上其他端口的规则。

## 方案 B：Cloudflare Tunnel / Caddy 示例

若不使用 Tailscale，可将任意公网 HTTPS 入口反向代理到本机回环地址 `http://127.0.0.1:48800`（若修改了 `config.json` 中的 `port`，请保持端口一致）：

### Cloudflare Tunnel（快速体验）

```bash
cloudflared tunnel --url http://127.0.0.1:48800
```

生产或长期使用建议配置固定域名的 Named Tunnel，并将生成的 `https://your-domain.example.com` 填入桌面端「连接总控 → 自定义域名」。

### Caddy（自有服务器或可直连 443 节点）

```caddyfile
your-domain.example.com {
  reverse_proxy 127.0.0.1:48800
}
```

## 在 Gemini Web 完成 OAuth 配对

Gemini Web 消费版通过远程 MCP URL 连接自定义应用，**无需向 Gemini 上传本地插件包或安装浏览器扩展**：

1. 确认桌面端「连接总控」显示的 MCP URL 为公网 `https://.../mcp`（而非 `127.0.0.1`），且账号为已开启 **Gemini 活动记录** 的个人 Google 账号。
2. 在 `gemini.google.com` 打开 **Settings → Connected Apps → Custom apps → Add a custom app**（直达路径：`https://gemini.google.com/customize/connectors`），粘贴上述 MCP URL。
3. 在桌面端点击 **开启配对窗口**，获取 8 位一次性配对码（默认有效期 2 分钟，可在「安全与权限」调整）。
4. 在浏览器弹出的本机授权页输入配对码并提交，完成 OAuth 2.1（PKCE S256）绑定。绑定后令牌会自动续期，后续日常调用无需再开配对窗口。

### 连接器图标与元数据自动发现

服务端已免鉴权暴露标准连接器图标与元数据，开源用户启动服务并配通公网后会自动生效：

- **MCP `initialize` 元数据**：`serverInfo` 返回 `title`、`description` 与指向 `https://<公网域名>/icon.png` 的 `icons` 数组；
- **公网图标端点**：`GET /icon.png`（512×512 PNG）、`GET /apple-touch-icon.png` 与 `GET /favicon.ico`（16/32/48 多尺寸 ICO），OAuth 授权页同步声明 `<link rel="icon">`；
- **发现元数据**：`/.well-known/oauth-authorization-server` 包含 `logo_uri`，并额外提供 `/.well-known/mcp/server-card.json`。

> 若你在升级前已在 Gemini Web 绑定过该连接器并显示默认或破损图标，请在 Gemini Web 的 Custom apps 列表中移除旧条目后重新添加同一 MCP 地址，以刷新云端缓存的图标与说明。

## 常见网络与配置问题排查

| 现象 | 常见原因 | 处理方式 |
|---|---|---|
| 自检提示「首次开启证书耗时 / 超时」 | Tailscale 首次为设备签发 Let's Encrypt 证书 | 等待 30–60 秒后再次点击「公网连通自检」 |
| 自检提示「DNS 解析失败」或长时间无响应 | 系统全局代理拦截或劫持了 `*.ts.net` 解析 | 在代理工具中将 `*.ts.net` 与 Tailscale 网段加入直连/绕过规则 |
| 诊断提示「待开 HTTPS/Funnel」 | Tailscale 后台未启用 HTTPS Certificates 或 ACL 缺 `funnel` 属性 | 打开 Tailscale Admin Console 的 DNS 与 Access Controls 页按上文补充 |
| Gemini Web 调用工具时频繁报超时 | 桌面弹窗等待超过约 20 秒才点击确认，或项目频繁触发单次询问 | 确认时加快响应；对常用只读项目在「项目」设为「免弹窗读取」 |
| 提示 `service_paused` (503) | 桌面端已开启「暂停公网接入」 | 在桌面端或系统托盘菜单点击「恢复公网接入」 |
