import { DEFAULT_RESOLVED_LOCALE, type ResolvedLocale } from "../../../src/core/i18n";
import type { HubSnapshot } from "../types";

export type AgentSetupPromptSnapshot = Pick<
  HubSnapshot,
  "host" | "port" | "config" | "publicBaseUrl" | "tailscale"
>;

const ACL_SNIPPET = `{
  "nodeAttrs": [
    {
      "target": ["autogroup:member"],
      "attr": ["funnel"]
    }
  ]
}`;

export function buildAgentSetupPrompt(
  snapshot: AgentSetupPromptSnapshot,
  locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE
): string {
  const localUrl = `http://${snapshot.host}:${snapshot.port}`;
  const ts = snapshot.tailscale;

  if (locale === "en-US") {
    const statusLines: string[] = [
      `- Local loopback service URL: ${localUrl}`,
      `- Current domain mode: ${snapshot.config.domainMode === "custom" ? "Custom domain" : "Auto-detect Tailscale"}`,
      `- Detected public URL: ${snapshot.publicBaseUrl ?? "Not available yet (complete the setup below)"}`,
    ];
    if (ts) {
      statusLines.push(
        `- Local Tailscale snapshot: CLI=${ts.cliInstalled ? "installed" : "not found"}, node=${ts.online ? "online" : "offline"}, MagicDNS=${ts.dnsName ? "enabled" : "disabled"}, HTTPS certificate=${ts.hasHttpsCap ? "ready" : "disabled"}, Funnel ACL=${ts.hasFunnelCap ? "allowed" : "not allowed"}, port 443=${ts.funnelOn443 ? "open" : "closed"}`
      );
    } else {
      statusLines.push("- Local Tailscale snapshot: not probed yet (run the CLI probe first)");
    }

    return `Act as my local network and deployment assistant. Help me expose the Gemini Web MCP desktop service already running on this machine through a trusted public HTTPS entry point, and deliver the MCP URL to paste into Google Gemini Web.

## Current local environment
${statusLines.join("\n")}

## Mandatory security redlines
1. Never change the server's loopback listening address (do not bind to 0.0.0.0 or any non-loopback address). Public traffic may only reach ${localUrl} through an HTTPS reverse proxy or Tailscale Funnel.
2. When operating Tailscale Funnel, use only \`tailscale funnel --bg --https=443 ${localUrl}\` and \`tailscale funnel status\`. Never run \`tailscale funnel reset\`, which would remove other rules on this device.
3. Whenever an action involves signing in to an account, ticking a checkbox in a web console, or anything requiring my confirmation, pause and give me the exact direct link and copyable snippet; continue only after I confirm.

## Run through these steps in order

### Step 1: Confirm the local service is online
- Request \`${localUrl}/health\` and verify the JSON includes \`"service": "gemini-web-mcp"\`. If the request fails, remind me to start the “Gemini Web MCP” desktop app (or check port ${snapshot.port}) and continue afterward.

### Step 2: Establish the public HTTPS entry (prefer Option A: Tailscale Funnel; no server or public IP needed)
1. Check whether the \`tailscale\` CLI is installed (common Windows path: \`C:\\Program Files\\Tailscale\\tailscale.exe\`). If missing, guide me through installing it from \`https://tailscale.com/download\` and signing in before continuing.
2. Run \`tailscale status --self --json\` and verify these four conditions:
   - \`BackendState === "Running"\` and \`Self.Online === true\`: otherwise ask me to open Tailscale Desktop and sign in.
   - \`Self.DNSName\` is non-empty: otherwise guide me to open \`https://login.tailscale.com/admin/dns\` and enable **MagicDNS**.
   - \`Self.Capabilities\` or \`CapMap\` includes \`"https"\`: otherwise guide me to enable **HTTPS Certificates** on the same DNS page.
   - \`Self.Capabilities\` or \`CapMap\` includes \`"funnel"\`: otherwise guide me to open \`https://login.tailscale.com/admin/acls\` and add the following snippet under Access Controls, then save:
\`\`\`json
${ACL_SNIPPET}
\`\`\`
3. Once all four conditions hold, run:
   \`tailscale funnel --bg --https=443 ${localUrl}\`
   and confirm with \`tailscale funnel status\` that port 443 has Funnel forwarding enabled.

> If I cannot use Tailscale, automatically switch to **Option B** (I choose one):
> - Cloudflare Tunnel: guide me through installing \`cloudflared\` and test \`cloudflared tunnel --url ${localUrl}\` or configure a named tunnel with a fixed domain;
> - Caddy / Nginx reverse proxy: configure HTTPS on a public host I specify to proxy to \`${localUrl}\`.
> When done, remind me to switch to “Custom domain” on the desktop “Connection & Live Control” page and enter that public HTTPS URL.

### Step 3: End-to-end public connectivity self-check
- Send a GET request to \`https://<public-domain>/health\` and confirm HTTP 200 with JSON \`service\` equal to \`"gemini-web-mcp"\`.
- If Tailscale Funnel just enabled returns a timeout or TLS certificate error, that is expected while the first Let's Encrypt certificate is issued; wait 15–30 seconds and retry (at most 3 attempts).
- If DNS resolution fails or the connection times out, check whether local proxy software blocks \`*.ts.net\` and suggest a bypass.

### Step 4: Deliver the final result
After the public self-check passes, report back in this format:
1. The public MCP URL you configured: \`https://<public-domain>/mcp\` (remind me to click “Re-detect domain” in the desktop app to sync the status).
2. The one remaining browser binding step for me:
   - Open \`https://gemini.google.com\` → **Settings → Connected Apps → Custom apps → Add a custom app** and paste the \`https://<public-domain>/mcp\` URL above;
   - In the desktop “Gemini Web MCP” app, click “Open pairing window” (on Connection Hub or “Open {minutes}-min Pairing Window” in Learning & Guide), then enter the generated 8-character pairing code on the browser OAuth page.`;
  }

  const statusLines: string[] = [
    `- 本机回环服务地址：${localUrl}`,
    `- 当前域名模式：${snapshot.config.domainMode === "custom" ? "自定义域名" : "自动识别 Tailscale"}`,
    `- 当前已识别公网地址：${snapshot.publicBaseUrl ?? "尚未获取到（需完成下方配置）"}`,
  ];

  if (ts) {
    statusLines.push(
      `- 本机 Tailscale 快照：CLI=${ts.cliInstalled ? "已安装" : "未找到"}，节点=${ts.online ? "在线" : "离线"}，MagicDNS=${ts.dnsName ? "已开启" : "未开启"}，HTTPS证书=${ts.hasHttpsCap ? "已就绪" : "未开启"}，Funnel ACL=${ts.hasFunnelCap ? "已放行" : "未放行"}，443通道=${ts.funnelOn443 ? "已开启" : "未开启"}`
    );
  } else {
    statusLines.push("- 本机 Tailscale 快照：尚未探测（请先执行 CLI 探测）");
  }

  return `请作为我的本机网络与部署助手，帮我把已经运行在本机的 Gemini Web MCP 桌面服务打通公网可信 HTTPS 入口，并最终交付可直接填入 Google Gemini Web 的 MCP 地址。

## 当前本机环境信息
${statusLines.join("\n")}

## 必须遵守的安全红线
1. 严禁修改服务端回环监听地址（不得改成 0.0.0.0 或放开非回环监听），公网流量只能通过 HTTPS 反向代理或 Tailscale Funnel 转发到 ${localUrl}。
2. 操作 Tailscale Funnel 时只能使用 \`tailscale funnel --bg --https=443 ${localUrl}\` 与 \`tailscale funnel status\`，严禁执行 \`tailscale funnel reset\`，避免破坏设备上已有的其他规则。
3. 凡涉及登录账号、网页端后台勾选或需要我确认的操作，必须暂停并给出精确直达链接和可复制片段，由我确认后再继续下一步。

## 请按以下顺序一条龙执行与排查

### 第 1 步：确认本机服务在线
- 请求 \`${localUrl}/health\`，确认返回 JSON 中包含 \`"service": "gemini-web-mcp"\`。如果连接失败，提醒我先启动「Gemini Web MCP」桌面应用（或检查端口 ${snapshot.port}）后再继续。

### 第 2 步：打通公网 HTTPS 入口（优先方案 A：Tailscale Funnel，免服务器免公网 IP）
1. 检查本机是否安装 \`tailscale\` CLI（Windows 常见路径含 \`C:\\Program Files\\Tailscale\\tailscale.exe\`）。若未安装，引导我从 \`https://tailscale.com/download\` 下载安装并登录后再继续。
2. 运行 \`tailscale status --self --json\`，核对以下 4 项条件：
   - \`BackendState === "Running"\` 且 \`Self.Online === true\`：否则提示我打开 Tailscale Desktop 完成登录上线。
   - \`Self.DNSName\` 非空：否则指导我打开 \`https://login.tailscale.com/admin/dns\` 开启 **MagicDNS**。
   - \`Self.Capabilities\` 或 \`CapMap\` 包含 \`"https"\`：否则指导我在同一 DNS 页面开启 **HTTPS Certificates**。
   - \`Self.Capabilities\` 或 \`CapMap\` 包含 \`"funnel"\`：否则指导我打开 \`https://login.tailscale.com/admin/acls\`，在 Access Controls 中加入以下片段并保存：
\`\`\`json
${ACL_SNIPPET}
\`\`\`
3. 上述 4 项全部就绪后，执行：
   \`tailscale funnel --bg --https=443 ${localUrl}\`
   并用 \`tailscale funnel status\` 确认 443 端口已开启 Funnel 转发。

> 如果我不方便使用 Tailscale，请自动改用**备选方案 B**（由我选择其一）：
> - Cloudflare Tunnel：引导安装 \`cloudflared\`，测试 \`cloudflared tunnel --url ${localUrl}\` 或配置固定域名 Named Tunnel；
> - Caddy / Nginx 反向代理：在我指定的公网主机配置 HTTPS 反代到 \`${localUrl}\`。
> 并在完成后提醒我在桌面端「连接总控」切到「自定义域名」填入该公网 HTTPS 地址。

### 第 3 步：公网端到端连通自检
- 向 \`https://<公网域名>/health\` 发起 GET 请求，确认返回 HTTP 200 且 JSON 中 \`service\` 等于 \`"gemini-web-mcp"\`。
- 若刚开启 Tailscale Funnel 出现超时或 TLS 证书错误，属于首次签发 Let's Encrypt 证书的正常延迟，请自动等待 15–30 秒后重试（最多重试 3 次）。
- 若报 DNS 解析失败或连接超时，帮我检查本机代理软件是否拦截了 \`*.ts.net\` 域名，并给出绕过建议。

### 第 4 步：向我交付最终结果
公网自检通过后，请按如下格式向我汇报：
1. 我已帮你配置完成的公网 MCP 地址：\`https://<公网域名>/mcp\`（提醒我在桌面端点击「重新检测域名」同步状态）。
2. 最后只需我自己在浏览器完成的一次绑定动作：
   - 打开 \`https://gemini.google.com\` → **Settings → Connected Apps → Custom apps → Add a custom app**，粘贴上述 \`https://<公网域名>/mcp\`；
   - 在桌面端「Gemini Web MCP」点击「开启配对窗口」，把生成的 8 位配对码填入浏览器 OAuth 授权页即可。`;
}
