/**
 * 通信流程说明图的纯映射模块：把中枢快照字段映射为 8 个有序节点、两套公网方案对比与三类确认界面模型。
 * 本模块不依赖 Node、Express 或 Electron API，且内部绝不读取系统时钟（不调用 Date.now / new Date() 无参构造）。
 * 所有观测时间与配置基准一律来自入参，保证同一输入多次计算结果完全一致，渲染进程、主进程与单元测试可直接共用。
 */
import { APPROVAL_CHANNEL_NOTE, approvalChannelNote } from "./approval-explanation.js";
import { DEFAULT_RESOLVED_LOCALE, type ResolvedLocale } from "./i18n.js";

export type GuideNodeId =
  | "web"
  | "https"
  | "loopback"
  | "auth"
  | "policy"
  | "approval"
  | "execute"
  | "respond";

/** 固定 8 个节点顺序：网页 → HTTPS 转发 →（本机回环服务）→ 身份检查 → 权限裁决 → 桌面审批 → 执行或桥接 → 返回。 */
export const GUIDE_NODE_ORDER: readonly GuideNodeId[] = [
  "web",
  "https",
  "loopback",
  "auth",
  "policy",
  "approval",
  "execute",
  "respond",
];

export type GuideStatusKind = "current" | "schematic" | "unknown";
export type GuideTone = "ok" | "warn" | "danger" | "muted" | "unknown";

export type GuideTargetTab =
  | "dashboard"
  | "guide"
  | "projects"
  | "prompts"
  | "context-preview"
  | "skills"
  | "mcp-bridge"
  | "authorization"
  | "security";

export type GuideSettingsAction =
  | { label: string; kind: "tab"; tab: GuideTargetTab }
  | { label: string; kind: "external"; url: string }
  | {
      label: string;
      kind: "command";
      command: "probe_public" | "test_popup" | "create_pairing";
    };

export interface PublicProbeResultLike {
  ok: boolean;
  url: string;
  status?: number;
  latencyMs: number;
  error?: string;
}

export interface CommunicationGuideInput {
  generatedAt: number;
  now?: number;
  host: string;
  port: number;
  paused: boolean;
  publicBaseUrl: string | null;
  mcpUrl?: string;
  domainMode: "tailscale-auto" | "custom";
  funnel: { available: boolean; funnelOn443: boolean; publicUrl: string | null };
  tailscale?: {
    cliInstalled?: boolean;
    online?: boolean;
    funnelOn443?: boolean;
    hasFunnelCap?: boolean;
    dnsName?: string | null;
  } | null;
  lastPublicProbe: (PublicProbeResultLike & { observedAt: number }) | null;
  tokenCount: number;
  refreshTokenCount: number;
  clientCount: number;
  pairingActive: boolean;
  activePairing: { expiresAt: number } | null;
  approvalTimeoutSeconds: number;
  writeGrantMinutes: number;
  pairingTtlMinutes: number;
  recordPayloadPreview: boolean;
  customRedlinesCount: number;
  timedWriteGrantCount: number;
  projectSessionReadGrantCount?: number;
  directoryGrantCount?: number;
  mcpBridges: {
    connectedCount: number;
    enabledCount: number;
    servers: Array<{ id?: string; enabled?: boolean; status?: string }>;
    sessionGrantsCount?: number;
    totalToolsCount?: number;
  };
  projects: Array<{
    id: string;
    name?: string;
    readMode?: string;
    writeMode?: string;
    commandMode?: string;
  }>;
}

export interface CommunicationGuideNode {
  id: GuideNodeId;
  order: number;
  title: string;
  shortRole: string;
  statusKind: GuideStatusKind;
  tone: GuideTone;
  statusBadge: string;
  observedAt: number | null;
  plainExplanation: string;
  currentFacts: string[];
  schematicNotes: string[];
  unknownNotes: string[];
  settingsActions: GuideSettingsAction[];
}

export interface CommunicationSchemeComparison {
  id: "tailscale-auto" | "custom";
  title: string;
  isActive: boolean;
  tlsAndDomainOwner: string;
  forwardingPath: string;
  localRequirement: string;
  strengths: string[];
  limitations: string[];
  troubleshooting: string[];
  settingsActions: GuideSettingsAction[];
}

export interface ConfirmationChannelInfo {
  id: "pairing_page" | "gemini_web" | "desktop_popup";
  title: string;
  managerLabel: string;
  managedByKind: "local_service" | "google" | "local_desktop";
  whereItAppears: string;
  whatItDecides: string;
  whatItCannotDo: string;
  observabilityNote: string;
  currentStatusText: string;
  statusKind: GuideStatusKind;
  actions: GuideSettingsAction[];
}

export interface CommunicationGuideModel {
  nodes: CommunicationGuideNode[];
  schemes: CommunicationSchemeComparison[];
  activeSchemeId: "tailscale-auto" | "custom";
  channels: ConfirmationChannelInfo[];
  channelSummary: string;
}

const PUBLIC_PROBE_STALE_MS = 5 * 60 * 1000;
const GEMINI_WEB_REFERENCE_TIMEOUT_SECONDS = 20;
const PROBE_ERROR_MAX_CHARS = 200;

export const COMMUNICATION_CHANNEL_SUMMARY =
  APPROVAL_CHANNEL_NOTE +
  " 总结：本地配对页建立 OAuth 连接身份，Gemini 网页提示由 Google 管理，本机浮窗决定本机操作放行；" +
  "三者管理方不同、互不替代，本机放行不代表网页已确认，网页确认也不代表本机已放行。";

export function communicationChannelSummary(locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE): string {
  if (locale === "en-US") {
    return (
      approvalChannelNote("en-US") +
      " Summary: the local pairing page establishes the OAuth connection identity, Gemini web prompts are managed by Google, and the local desktop popup decides whether each local action is allowed. " +
      "They have different owners and never substitute for one another: allowing locally does not confirm on the web, and confirming on the web does not allow locally."
    );
  }
  return COMMUNICATION_CHANNEL_SUMMARY;
}

/** 确定性的本地时间格式化（YYYY-MM-DD HH:MM:SS），不依赖运行环境的 locale 字符串格式。 */
export function formatGuideTimestamp(ts: number, locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return locale === "en-US" ? "Unknown time" : "未知时间";
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function safeTimestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function safeOriginOf(url: string | null | undefined): string | null {
  if (!isNonEmptyString(url)) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function isProbeForCurrentOrigin(probeUrl: string, publicBaseUrl: string): boolean {
  const baseOrigin = safeOriginOf(publicBaseUrl);
  const probeOrigin = safeOriginOf(probeUrl);
  if (baseOrigin !== null && probeOrigin !== null) {
    return baseOrigin === probeOrigin;
  }
  const norm = (s: string): string => s.trim().replace(/\/+$/, "").toLowerCase();
  const baseNorm = norm(publicBaseUrl);
  const probeNorm = norm(probeUrl);
  if (!baseNorm || !probeNorm) return false;
  if (!/^https?:\/\//i.test(baseNorm) || !/^https?:\/\//i.test(probeNorm)) return false;
  return probeNorm === baseNorm || probeNorm.startsWith(`${baseNorm}/`);
}

function sanitizeProbeError(
  raw: string | undefined,
  status: number | undefined,
  locale: ResolvedLocale
): string {
  const isEn = locale === "en-US";
  let text = (typeof raw === "string" ? raw : "").trim();
  if (!text) {
    text = isEn
      ? status !== undefined
        ? `HTTP ${status} (no error message returned)`
        : "No error message returned"
      : status !== undefined
        ? `HTTP ${status}（未返回错误说明）`
        : "未返回错误说明";
  }
  const redacted = isEn ? "[redacted]" : "[已脱敏]";
  const tokenRedacted = isEn ? "[token redacted]" : "[令牌已脱敏]";
  text = text
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/g, "$1")
    .replace(/([?&](?:access_token|token|key|secret|password|code)=)[^&\s]+/gi, `$1${redacted}`)
    .replace(/(bearer\s+)[a-zA-Z0-9._~+/=-]+/gi, `$1${redacted}`)
    .replace(/\b(?:gem_(?:at|rt)_[a-zA-Z0-9_-]+|gwm_local_[a-zA-Z0-9_-]+|gemadmin_[a-zA-Z0-9_-]+)\b/g, tokenRedacted)
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > PROBE_ERROR_MAX_CHARS) {
    return `${text.slice(0, PROBE_ERROR_MAX_CHARS - 1)}…`;
  }
  return text;
}

function domainModeLabel(mode: "tailscale-auto" | "custom", locale: ResolvedLocale): string {
  if (locale === "en-US") {
    return mode === "custom" ? "Custom domain (custom)" : "Tailscale auto domain (tailscale-auto)";
  }
  return mode === "custom" ? "自定义域名（custom）" : "Tailscale 自动域名（tailscale-auto）";
}

function localLoopbackBase(input: CommunicationGuideInput): string {
  return `http://${input.host}:${input.port}`;
}

function effectiveMcpUrl(input: CommunicationGuideInput): string {
  if (isNonEmptyString(input.mcpUrl)) return input.mcpUrl;
  if (isNonEmptyString(input.publicBaseUrl)) {
    return `${input.publicBaseUrl.replace(/\/+$/, "")}/mcp`;
  }
  return `${localLoopbackBase(input)}/mcp`;
}

function buildWebNode(input: CommunicationGuideInput, locale: ResolvedLocale): CommunicationGuideNode {
  const isEn = locale === "en-US";
  const mcpUrl = effectiveMcpUrl(input);
  if (isEn) {
    return {
      id: "web",
      order: 1,
      title: "Gemini Web & Model Decision",
      shortRole: "Google cloud model decides whether to invoke a tool",
      statusKind: "schematic",
      tone: "muted",
      statusBadge: "Schematic · Internal web state not observable",
      observedAt: null,
      plainExplanation:
        "Gemini Web (gemini.google.com) runs on Google cloud servers. Based on your conversation and connected custom apps (MCP servers), the model decides whether to invoke a tool. " +
        "When it does, Google's cloud sends a JSON-RPC request to the public HTTPS /mcp URL exposed by this hub. " +
        "This desktop hub only sees HTTP requests that arrive locally; it cannot observe Google's internal reasoning, tool choice, or web UI prompts. " +
        "This node represents where calls start in the general flow and does not imply every chat turn invokes a tool.",
      currentFacts: [
        input.publicBaseUrl
          ? `Exposed MCP URL: ${mcpUrl} (from snapshot publicBaseUrl/mcpUrl)`
          : `No public URL configured; snapshot MCP URL is loopback ${mcpUrl}, which Google cloud cannot reach directly without a public HTTPS entry point.`,
        `Gemini Web enforces roughly a ${GEMINI_WEB_REFERENCE_TIMEOUT_SECONDS}s per-call timeout (empirical reference, not an official Google guarantee).`,
      ],
      schematicNotes: [
        "Typical flow: User prompt in Gemini -> model selects tool & arguments -> Google cloud POSTs HTTPS /mcp -> waits for local response before replying.",
      ],
      unknownNotes: [
        "Whether the model reads context, why it chose a tool, or whether web confirmation appeared are all controlled by Google and cannot be observed locally.",
        "To inspect what happened after a specific call arrived locally, open Connection & Live Control activity details or the Call Replay tab.",
      ],
      settingsActions: [
        { label: "Open Gemini Web", kind: "external", url: "https://gemini.google.com" },
        { label: "View/copy MCP URL in Connection Hub", kind: "tab", tab: "dashboard" },
      ],
    };
  }
  return {
    id: "web",
    order: 1,
    title: "Gemini 网页与模型决策",
    shortRole: "Google 云端模型决定是否发起工具调用",
    statusKind: "schematic",
    tone: "muted",
    statusBadge: "示意 · 网页内部不可观测",
    observedAt: null,
    plainExplanation:
      "Gemini Web（gemini.google.com）运行在 Google 云端服务器上。模型根据用户对话内容与已接入的自定义应用（MCP 服务）自行决定是否调用工具；" +
      "一旦发起调用，Google 云端会作为 MCP 客户端向本工具对外公布的公网 HTTPS /mcp 地址发送 JSON-RPC 请求。" +
      "本机中枢只能接收最终穿过公网链路到达本服务的 HTTP 请求，看不到 Google 服务器内部的模型推理、工具选择过程或网页界面状态。" +
      "因此这一节点展示的是通信链路起点的一般位置，并不代表每次对话都会触发工具调用。",
    currentFacts: [
      input.publicBaseUrl
        ? `当前对外公布的 MCP 接入地址：${mcpUrl}（来源：快照 publicBaseUrl/mcpUrl）`
        : `当前未配置公网入口，快照中的 MCP 地址为本机回环地址 ${mcpUrl}；Google 云端无法直接访问 127.0.0.1，需先配置公网 HTTPS 入口`,
      `Gemini Web 单次工具调用约有 ${GEMINI_WEB_REFERENCE_TIMEOUT_SECONDS} 秒超时限制（经验参考时限，非 Google 官方承诺常量）`,
    ],
    schematicNotes: [
      "一般交互顺序：用户在 Gemini 对话提出需求 → 模型选择工具并组装参数 → Google 云端向公网 MCP 地址发起 HTTPS POST /mcp → 等待本机返回结果后继续生成回答。",
    ],
    unknownNotes: [
      "模型是否阅读上下文、为何发起某次工具调用、网页内是否弹出或点击确认均由 Google 控制，本机无法观测。",
      "单次调用实际到达本机后经过了哪些环节、在哪里被放行或拒绝，可在「连接总控」活动详情查看判定说明，或前往「学习与指南 → 调用回放」查看只读回放。",
    ],
    settingsActions: [
      { label: "打开 Gemini Web", kind: "external", url: "https://gemini.google.com" },
      { label: "去连接总控查看/复制 MCP 接入地址", kind: "tab", tab: "dashboard" },
    ],
  };
}

function buildHttpsNode(input: CommunicationGuideInput, locale: ResolvedLocale): CommunicationGuideNode {
  const isEn = locale === "en-US";
  const settingsActions: GuideSettingsAction[] = isEn
    ? [
        { label: "Probe public reachability now", kind: "command", command: "probe_public" },
        { label: "Switch domain mode / Funnel in Connection Hub", kind: "tab", tab: "dashboard" },
        { label: "Compare tunnel vs reverse proxy below", kind: "tab", tab: "guide" },
      ]
    : [
        { label: "立即探测公网可达性", kind: "command", command: "probe_public" },
        { label: "去连接总控切换域名模式/查看 Funnel", kind: "tab", tab: "dashboard" },
        { label: "查看隧道与反代方案对比（本页下方）", kind: "tab", tab: "guide" },
      ];

  const plainExplanation = isEn
    ? "Public HTTPS forwarding routes encrypted port 443 traffic to the local loopback HTTP server via one of two paths: " +
      `(1) Tailscale Funnel (default): Google cloud -> https://<host>.<tailnet>.ts.net (443) -> Tailscale Funnel -> http://127.0.0.1:${input.port}; ` +
      "Tailscale manages the *.ts.net domain and TLS certificate. This tool only configures --https=443 and never runs tailscale funnel reset. " +
      `(2) Custom reverse proxy (custom): Google cloud -> your HTTPS domain (Cloudflare Tunnel / Caddy / Nginx on 443) -> http://127.0.0.1:${input.port}; ` +
      "you manage DNS, TLS, and the proxy process without running Tailscale. " +
      "Important distinction: local service online, publicBaseUrl set, and Funnel enabled locally are only local states; only a timestamped public probe proves reachability at probe time."
    : "公网 HTTPS 转发负责把来自公网 443 端口的加密请求送到本机回环 HTTP 服务，默认隧道与自备反向代理两条路径互不相同：" +
      `（1）默认隧道 Tailscale Funnel：Google 云端 → https://<机器名>.<tailnet>.ts.net（公网 443）→ Tailscale Funnel 转发到本机回环 127.0.0.1:${input.port}；` +
      "*.ts.net 域名与 TLS 证书由 Tailscale 提供；本工具只允许配置 --https=443，严禁执行 tailscale funnel reset；前提是 Tailscale 在线且 tailnet ACL 开启 funnel 节点属性。" +
      `（2）自备反向代理（custom）：Google 云端 → 用户自有 HTTPS 域名（Cloudflare Tunnel / Caddy / Nginx 等 443）→ 反代到本机 127.0.0.1:${input.port}；` +
      "域名解析、TLS 证书与反向代理可用性由维护者自己的服务管理，本机无需启动 Tailscale。" +
      "关键区分：本机服务在线、公网地址已填写、本地 Funnel 开关显示已开启，都只是「本地状态」，只有带观测时间的公网探测结果才能说明「探测时刻公网链路可达」。";

  const baseLocalFacts = isEn
    ? [
        `Public entry config: ${isNonEmptyString(input.publicBaseUrl) ? input.publicBaseUrl : "not configured (publicBaseUrl is empty)"} (local config fact, not end-to-end proof)`,
        `Local domain mode: ${domainModeLabel(input.domainMode, locale)}`,
      ]
    : [
        `当前公网入口配置：${isNonEmptyString(input.publicBaseUrl) ? input.publicBaseUrl : "未配置（publicBaseUrl 为空）"}（本地配置事实，非端到端可达证据）`,
        `本地域名模式：${domainModeLabel(input.domainMode, locale)}`,
      ];
  if (input.funnel.funnelOn443 || input.tailscale?.funnelOn443) {
    baseLocalFacts.push(
      isEn
        ? "Local Tailscale diagnostics report Funnel 443 open (local config state only, not end-to-end reachability proof)."
        : "本机 Tailscale 诊断显示 Funnel 443 已开启（仅本地配置状态，不代表公网端到端可达）"
    );
  }
  if (input.tailscale?.online) {
    baseLocalFacts.push(
      isEn
        ? "Local Tailscale diagnostics report the client is online (local state only, not end-to-end reachability proof)."
        : "本机 Tailscale 诊断显示客户端在线（仅本地状态，不代表公网端到端可达）"
    );
  }

  const probe = input.lastPublicProbe;
  const hasPublicBase = isNonEmptyString(input.publicBaseUrl);
  const title = isEn ? "Public HTTPS Forwarding" : "公网 HTTPS 转发";
  const shortRole = isEn
    ? "Forwards public port 443 HTTPS traffic to local loopback"
    : "把公网 443 HTTPS 流量转发到本机回环端口";

  if (!hasPublicBase) {
    return {
      id: "https",
      order: 2,
      title,
      shortRole,
      statusKind: "unknown",
      tone: "muted",
      statusBadge: isEn ? "Unknown · Public entry not configured" : "未知 · 未配置公网入口",
      observedAt: null,
      plainExplanation,
      currentFacts: [
        ...baseLocalFacts,
        isEn
          ? `Local loopback target: ${localLoopbackBase(input)} (cannot be entered directly into Gemini Web)`
          : `本机回环承接地址：${localLoopbackBase(input)}（本地地址不可直接填给 Gemini Web）`,
      ],
      schematicNotes: [
        isEn
          ? "After configuring a public URL, detect your Tailscale domain or switch to Custom domain in Connection Hub, then run a public probe."
          : "配置公网入口后，可在连接总控检测 Tailscale 域名，或切换到「自定义域名」填入自有 HTTPS 地址，再执行公网探测。",
      ],
      unknownNotes: [
        isEn
          ? "No public HTTPS URL is configured yet, so reachability is unknown (not a probe failure). Google cloud cannot reach localhost directly."
          : "尚未配置可用于 Gemini Web 的公网 HTTPS 入口，因此公网可达性为未知（并非探测失败故障）；即使本机服务正常监听，Google 云端也无法经公网地址找到本机。",
      ],
      settingsActions,
    };
  }

  if (!probe) {
    return {
      id: "https",
      order: 2,
      title,
      shortRole,
      statusKind: "unknown",
      tone: "unknown",
      statusBadge: isEn ? "Unknown · Not probed yet" : "未知 · 尚未做公网探测",
      observedAt: null,
      plainExplanation,
      currentFacts: [
        ...baseLocalFacts,
        isEn
          ? `Local service state: ${input.paused ? "paused" : "running"} (local state only, not end-to-end proof)`
          : `本机服务当前${input.paused ? "已暂停" : "未暂停"}（本地运行状态，非端到端可达证据）`,
      ],
      schematicNotes: [
        isEn
          ? "Clicking Probe public reachability now sends HTTPS GET <publicBaseUrl>/health and checks service === gemini-web-mcp, recording the result and timestamp in the snapshot."
          : "点击「立即探测公网可达性」后，本机会从本机向 <当前公网入口>/health 发起 HTTPS GET 请求并校验服务标识 service === gemini-web-mcp，然后把结果与观测时间写进快照。",
      ],
      unknownNotes: isEn
        ? [
            "End-to-end public reachability has not been verified yet. Local online status, a filled public URL, or Funnel enabled locally do not prove traffic reaches this machine.",
            "The latest public probe lives in memory only and resets to unprobed on restart.",
          ]
        : [
            "公网端到端可达性尚未验证：本机在线、publicBaseUrl 非空、本地 Funnel 开关开启或 Tailscale 客户端在线，都不代表公网请求能实际穿过隧道/反代到达本机。",
            "最近一次公网探测只保存在本机进程内存中，应用重启后重置为未探测，避免把过期探测误当当前连通事实。",
          ],
      settingsActions,
    };
  }

  const probeObservedAt = safeTimestamp(probe.observedAt);

  if (!isProbeForCurrentOrigin(probe.url, input.publicBaseUrl!)) {
    return {
      id: "https",
      order: 2,
      title,
      shortRole,
      statusKind: "unknown",
      tone: "warn",
      statusBadge: isEn ? "Unknown · URL changed, re-probe required" : "未知 · 公网地址已变更，需重新探测",
      observedAt: probeObservedAt,
      plainExplanation,
      currentFacts: isEn
        ? [
            ...baseLocalFacts,
            `Previous probe target: ${probe.url || "(empty URL)"} does not match the current origin (result invalid for the current URL).`,
            `Previous probe outcome was "${probe.ok ? "passed" : "failed"}"${probe.status !== undefined ? ` (HTTP ${probe.status})` : ""}, recorded for the old URL at the observed time shown above.`,
          ]
        : [
            ...baseLocalFacts,
            `上次探测目标地址：${probe.url || "（空地址）"}，与当前公网入口不属于同一 origin（上次探测结果对当前地址无效）`,
            `上次探测本身的结果为「${probe.ok ? "通过" : "未通过"}」${probe.status !== undefined ? `（HTTP ${probe.status}）` : ""}，但那是针对旧地址的历史观测，时间见上方观测时间（即上次探测时间）`,
          ],
      schematicNotes: [
        isEn
          ? "Common causes: editing the custom domain, switching between Tailscale auto and custom domain, or Tailscale assigning a new hostname after the last probe."
          : "出现此状态常见原因：探测后修改了自定义域名、在 Tailscale 自动域名与自定义域名之间切换，或 Tailscale 重新识别出了不同域名。",
      ],
      unknownNotes: [
        isEn
          ? "Reachability for the current public URL is unknown until you probe the current origin again."
          : "当前公网入口（或最近一次探测所属入口）的端到端可达性未知，请对当前入口重新执行公网探测；在重新探测前不显示已连通。",
      ],
      settingsActions,
    };
  }

  if (probe.ok) {
    const facts = isEn
      ? [
          `Probed /health URL: ${probe.url}`,
          `HTTP status: ${probe.status ?? 200}, round-trip latency: ${probe.latencyMs} ms`,
        ]
      : [
          `探测目标 /health 地址：${probe.url}`,
          `HTTP 状态码：${probe.status ?? 200}，往返耗时：${probe.latencyMs} ms`,
        ];
    const schematicNotes = [
      isEn
        ? `Obtained by requesting /health through the public URL from this machine. It proves TLS and forwarding worked at ${formatGuideTimestamp(probe.observedAt, locale)}, not continuous future availability or an active Gemini session.`
        : `该结果由本机经公网地址请求 /health 获得，证明探测时刻 TLS 与转发链路可达，不保证此后实时一直可达，也不等同于 Google 云端已完成 MCP 会话调用（观测时间：${formatGuideTimestamp(probe.observedAt, locale)}）。`,
    ];
    const unknownNotes = [
      isEn
        ? "Loopback probing from this machine's network does not completely guarantee Google's cloud network path can reach the host at this moment."
        : "本机从本机网络位置经公网域名回环探测成功，不能完全等价于 Google 云端服务器所在网络路径此刻同样可达；Google 侧真实连接是否成功仍以 MCP 会话与活动记录为准。",
    ];

    if (probeObservedAt !== null && input.generatedAt - probeObservedAt > PUBLIC_PROBE_STALE_MS) {
      facts.push(
        isEn
          ? "This probe is more than 5 minutes old; consider re-probing to confirm current reachability."
          : "该探测距今已较久（距当前快照观测超过 5 分钟），建议重新探测以确认当前可达性。"
      );
    }
    if (input.paused) {
      facts.push(
        isEn
          ? "Note: the local service is paused. /health still returns HTTP 200 (paused: true), while /mcp returns 503 service_paused."
          : "注意：本机服务当前处于暂停状态，/health 仍返回 HTTP 200（paused: true），但 /mcp 会返回 503 service_paused；公网探测通过此时不代表工具可调用。"
      );
    }

    return {
      id: "https",
      order: 2,
      title,
      shortRole,
      statusKind: "current",
      tone: "ok",
      statusBadge: isEn ? "Current · Public probe passed" : "当前状态 · 公网探测通过",
      observedAt: probeObservedAt,
      plainExplanation,
      currentFacts: facts,
      schematicNotes,
      unknownNotes,
      settingsActions,
    };
  }

  const errorSummary = sanitizeProbeError(probe.error, probe.status, locale);
  return {
    id: "https",
    order: 2,
    title,
    shortRole,
    statusKind: "current",
    tone: "danger",
    statusBadge: isEn ? "Current · Public probe failed" : "当前状态 · 公网探测未通过",
    observedAt: probeObservedAt,
    plainExplanation,
    currentFacts: isEn
      ? [
          `Probed URL: ${probe.url} (matches current public origin)`,
          probe.status !== undefined
            ? `HTTP status: ${probe.status}, round-trip latency: ${probe.latencyMs} ms`
            : `Round-trip latency: ${probe.latencyMs} ms (no valid HTTP status returned)`,
          `Error summary: ${errorSummary}`,
        ]
      : [
          `探测目标地址：${probe.url}（与当前公网入口同一 origin）`,
          ...(probe.status !== undefined
            ? [`HTTP 状态码：${probe.status}，往返耗时：${probe.latencyMs} ms`]
            : [`往返耗时：${probe.latencyMs} ms（未取得有效 HTTP 状态码）`]),
          `错误摘要：${errorSummary}`,
        ],
    schematicNotes: [
      isEn
        ? "Suggested checklist: confirm the local hub isn't paused or stopped, verify Funnel 443 or your proxy/tunnel is running, then check DNS, TLS certs, and system proxies. See the comparison below."
        : "排查顺序建议：先看本机服务是否暂停或重启（/mcp 503 / 本地端口），再看 Funnel 443 或用户反代/隧道进程是否在运行，最后核对 DNS、TLS 证书与代理拦截。下方两套方案对比列出了各自的典型排障点。",
    ],
    unknownNotes: [
      isEn
        ? "A failed probe shows the public request did not succeed at that moment; pinpoint whether the break is in the tunnel, proxy, DNS/TLS, or pause gate using the scheme comparison."
        : "探测未通过只证明在本次观测时刻从本机经公网地址请求未成功，单凭失败结果不能确定断点在隧道、反代进程、DNS/证书还是暂停门禁，需要结合方案对比逐项核对。",
    ],
    settingsActions,
  };
}

function buildLoopbackNode(input: CommunicationGuideInput, locale: ResolvedLocale): CommunicationGuideNode {
  const isEn = locale === "en-US";
  const loopbackBase = localLoopbackBase(input);
  const isLoopback = input.host === "127.0.0.1" || input.host === "::1" || input.host === "localhost";

  if (isEn) {
    const currentFacts = [
      `Listening address in snapshot: ${loopbackBase}${isLoopback ? " (loopback)" : " (warning: non-loopback address; security rules require 127.0.0.1 / ::1 / localhost)"}`,
      `Paused switch: ${input.paused ? "true (paused)" : "false (running)"}`,
      "Data-plane routes served: /mcp and OAuth routes (/.well-known/*, /oauth/register, /oauth/authorize, /oauth/token, /oauth/revoke).",
      input.paused
        ? "Pause gate behavior: POST /mcp returns 503 service_paused (before token check); POST /oauth/authorize returns 503; GET /health returns HTTP 200 with paused: true, ok: false."
        : "Pause gate inactive: requests reaching /mcp proceed to Bearer token verification and MCP handling.",
    ];
    return {
      id: "loopback",
      order: 3,
      title: "Local Loopback HTTP Service",
      shortRole: "Receives forwarded traffic and serves /mcp & OAuth routes",
      statusKind: "current",
      tone: input.paused ? "warn" : "ok",
      statusBadge: input.paused ? "Current · Local service paused" : "Current · Listening on loopback",
      observedAt: input.generatedAt,
      plainExplanation:
        "This Express HTTP service runs locally and strictly binds to a loopback interface (127.0.0.1 / ::1 / localhost), never directly exposing LAN or public interfaces. " +
        "Traffic forwarded by Tailscale Funnel or your reverse proxy lands on this port to handle health checks, OAuth flows, and /mcp tool calls. " +
        "It is strictly separate from the Local Management API (default port 48730, loopback-only, never exposed publicly, using separate gwm_local_ tokens). " +
        "Always give Gemini Web this node's public /mcp URL, never the management MCP URL or management token.",
      currentFacts,
      schematicNotes: [
        "Request pipeline: /mcp passes pause gate (503 service_paused) -> JSON body parser (4 MB limit) -> OAuth Bearer check -> MCP tool handler; /health stays unauthenticated.",
      ],
      unknownNotes: [
        "A healthy loopback listener only confirms the local process is ready; check the previous node (Public HTTPS Forwarding) to verify external reachability.",
      ],
      settingsActions: [
        { label: "Check service state & pause switch", kind: "tab", tab: "dashboard" },
      ],
    };
  }

  const currentFacts = [
    `快照记录的本机服务监听地址：${loopbackBase}${isLoopback ? "（回环地址）" : "（注意：非标准回环地址；安全规范要求仅监听 127.0.0.1 / ::1 / localhost）"}`,
    `暂停开关状态（paused）：${input.paused ? "true（已暂停）" : "false（未暂停）"}`,
    "本服务数据平面承接公网转发的 /mcp（MCP 工具）与 OAuth 路由（/.well-known/* 发现元数据、/oauth/register、/oauth/authorize、/oauth/token、/oauth/revoke）",
  ];
  if (input.paused) {
    currentFacts.push(
      "暂停时的真实门禁行为（按 hub-service.ts 与 oauth.ts 实现）：POST /mcp 返回 503 service_paused（在令牌校验之前拦截）；POST /oauth/authorize 提交配对码返回 503（页面提示服务已暂停）；GET /health 仍返回 HTTP 200（响应体 paused: true、ok: false）"
    );
  } else {
    currentFacts.push("暂停门禁未触发：到达 /mcp 的请求继续进入 Bearer 身份检查与 MCP 处理");
  }

  return {
    id: "loopback",
    order: 3,
    title: "本机回环 HTTP 服务",
    shortRole: "承接公网转发并分发 /mcp 与 OAuth 路由",
    statusKind: "current",
    tone: input.paused ? "warn" : "ok",
    statusBadge: input.paused ? "当前状态 · 本机服务已暂停" : "当前状态 · 回环监听中",
    observedAt: input.generatedAt,
    plainExplanation:
      "这是运行在本机进程内的 Express HTTP 服务，强制只绑定回环地址（127.0.0.1 / ::1 / localhost），不直接暴露局域网或公网网卡。" +
      "所有来自 Tailscale Funnel 或自备反向代理的流量最终都落到这个回环端口上，由它统一处理健康检查、OAuth 授权流程与 /mcp 工具请求。" +
      "它与「本机管理平面」完全分离：管理 REST（/management/v1）与管理 MCP（/management/v1/mcp）挂在另一个独立端口（默认 48730）的独立服务上，只监听 127.0.0.1、绝不挂公网转发，也不使用公网 OAuth 令牌。" +
      "给 Gemini Web 填写的必须是本节点的公网 /mcp 地址，切勿把本机管理 MCP 地址或管理令牌填到网页连接器里。",
    currentFacts,
    schematicNotes: [
      "请求进入顺序：/mcp 先经过暂停门禁（503 service_paused）→ JSON 解析（上限 4 MB）→ OAuth Bearer 鉴权 → MCP 工具路由；/health 不鉴权供连通自检使用。",
    ],
    unknownNotes: [
      "本机回环端口正常监听（或服务未暂停）只说明本机内部服务可用，不代表外部公网请求一定能穿过隧道或反向代理到达本机；中间链路是否可达请查看上一节点「公网 HTTPS 转发」。",
    ],
    settingsActions: [
      { label: "去连接总控查看服务状态/暂停开关", kind: "tab", tab: "dashboard" },
    ],
  };
}

function buildAuthNode(input: CommunicationGuideInput, locale: ResolvedLocale): CommunicationGuideNode {
  if (locale === "en-US") {
    return {
      id: "auth",
      order: 4,
      title: "Identity Check (OAuth 2.1)",
      shortRole: "Verifies Bearer access token & PKCE pairing identity",
      statusKind: "current",
      tone: "ok",
      statusBadge: "Current · OAuth 2.1 enabled",
      observedAt: input.generatedAt,
      plainExplanation:
        "Requests reaching /mcp past the pause gate must carry a valid OAuth 2.1 Bearer access token. " +
        "This hub supports RFC 7591 dynamic client registration, enforces PKCE S256 (only S256 is accepted), and binds connections with a one-time pairing code. " +
        "Missing, expired, or revoked tokens return HTTP 401 with WWW-Authenticate before any permission check runs. " +
        "Three credential boundaries stay strictly separated: public /mcp accepts OAuth tokens only; desktop /admin/* uses adminToken; local management API uses gwm_local_ tokens (never interchangeable).",
      currentFacts: [
        `Active access tokens: ${input.tokenCount} (expired tokens pruned on read)`,
        `Active refresh tokens: ${input.refreshTokenCount}`,
        `Registered OAuth clients: ${input.clientCount}`,
        `One-time pairing window: ${input.pairingActive ? "open" : "closed"} (configured TTL: ${input.pairingTtlMinutes}m)`,
      ],
      schematicNotes: [
        "Token rotation: renewing via /oauth/token rotates the refresh token and invalidates the old one (default: 24h access, 30d refresh).",
        "Revocation scope: revoking a refresh token blocks future renewals while existing access tokens live until expiry; revoking a connection invalidates all tokens under it; /oauth/revoke stays single-token.",
        "Session anchor: verified tokens isolate session reads, timed writes, and bridge session grants by pairingId.",
      ],
      unknownNotes: [
        "Snapshot counts show active credentials only; inspect Activity Details to verify which token source applied to a specific call.",
        "Valid local OAuth tokens do not indicate whether the Gemini web connector toggle is enabled on Google's side.",
      ],
      settingsActions: [
        { label: "Manage tokens & connections in Authorization", kind: "tab", tab: "authorization" },
        { label: "Open pairing window in Connection Hub", kind: "tab", tab: "dashboard" },
      ],
    };
  }
  return {
    id: "auth",
    order: 4,
    title: "身份检查（OAuth 2.1）",
    shortRole: "校验 Bearer 访问令牌与 PKCE 配对身份",
    statusKind: "current",
    tone: "ok",
    statusBadge: "当前状态 · OAuth 2.1 校验已启用",
    observedAt: input.generatedAt,
    plainExplanation:
      "穿过公网隧道到达 /mcp 且未被暂停门禁拦截的请求，必须携带有效的 OAuth 2.1 Bearer 访问令牌。" +
      "本机通过动态客户端注册（RFC 7591）登记 OAuth 客户端，授权码流程强制 PKCE S256（只支持 code_challenge_method=S256），并用一次性配对码确认建立连接身份。" +
      "未带令牌、令牌无效/过期/被撤销时，服务在权限裁决之前直接返回 HTTP 401 并附 WWW-Authenticate 头引导 OAuth 重新授权。" +
      "因此 401 身份类失败发生在网络隧道之后、权限裁决之前：排查方向是重新配对或检查连接授权，而不是去改文件权限或目录策略。" +
      "另外三类凭据边界严格分开：公网 /mcp 只认 OAuth 访问令牌；桌面回环 /admin/* 用 adminGuard 校验的桌面 adminToken 与配对令牌无关；本机管理接口的 gwm_local_… 管理令牌与 OAuth 令牌双向不通（拿错令牌一律 401）。",
    currentFacts: [
      `当前有效访问令牌数：${input.tokenCount}（快照计数，读取时已清理到期令牌）`,
      `当前有效刷新令牌数：${input.refreshTokenCount}`,
      `已注册 OAuth 客户端数：${input.clientCount}`,
      `一次性配对窗口：${input.pairingActive ? "开启中" : "未开启"}（配置的配对码默认有效期 ${input.pairingTtlMinutes} 分钟）`,
    ],
    schematicNotes: [
      "令牌续期与轮换：访问令牌到期后需用刷新令牌向 /oauth/token 换新；每次续期都会轮换刷新令牌并删除旧刷新令牌（默认访问令牌 24 小时、刷新令牌 30 天）。",
      "撤销粒度：只撤销一枚刷新令牌后该枚立即无法续期，但已签发的访问令牌在各自到期前仍可调用；撤销整个连接会作废同一配对下的全部访问与刷新令牌；公开 /oauth/revoke 保持单令牌语义不级联。",
      "会话身份锚点：令牌校验通过后按 pairingId（配对标识；旧版无配对标识的令牌按令牌哈希）隔离后续的会话读取、限时写入与桥接会话放行。",
    ],
    unknownNotes: [
      "当前快照只反映凭据存在与期限计数，某一次具体请求带了哪枚令牌、为何被拒，属于单次活动记录范畴（可在活动详情「判定说明」核对）。",
      "本机 OAuth 令牌有效不代表 Gemini 网页侧连接器开关处于开启状态或网页确认已完成；网页侧状态本机无法观测。",
    ],
    settingsActions: [
      { label: "去授权中心查看连接期限与撤销", kind: "tab", tab: "authorization" },
      { label: "去连接总控生成配对码", kind: "tab", tab: "dashboard" },
    ],
  };
}

function normalizeReadPolicy(value: string | undefined): "auto" | "ask" | "deny" {
  return value === "ask" || value === "deny" ? value : "auto";
}
function normalizeWritePolicy(value: string | undefined): "auto" | "ask" | "deny" {
  return value === "auto" || value === "deny" ? value : "ask";
}
function normalizeCommandPolicy(value: string | undefined): "ask" | "deny" {
  return value === "deny" ? "deny" : "ask";
}

function buildPolicyNode(input: CommunicationGuideInput, locale: ResolvedLocale): CommunicationGuideNode {
  const isEn = locale === "en-US";
  const projects = Array.isArray(input.projects) ? input.projects : [];
  let rAuto = 0, rAsk = 0, rDeny = 0;
  let wAuto = 0, wAsk = 0, wDeny = 0;
  let cAsk = 0, cDeny = 0;
  for (const p of projects) {
    const r = normalizeReadPolicy(p?.readMode);
    const w = normalizeWritePolicy(p?.writeMode);
    const c = normalizeCommandPolicy(p?.commandMode);
    if (r === "auto") rAuto += 1; else if (r === "ask") rAsk += 1; else rDeny += 1;
    if (w === "auto") wAuto += 1; else if (w === "ask") wAsk += 1; else wDeny += 1;
    if (c === "deny") cDeny += 1; else cAsk += 1;
  }
  const sessionReadCount = input.projectSessionReadGrantCount ?? 0;
  const dirGrantCount = input.directoryGrantCount;

  if (isEn) {
    return {
      id: "policy",
      order: 5,
      title: "Permission Decision (Redlines & Policies)",
      shortRole: "Evaluates redlines, project policies, and grant scopes",
      statusKind: "current",
      tone: "ok",
      statusBadge: "Current · Enforced by policy & grants",
      observedAt: input.generatedAt,
      plainExplanation:
        "After identity verification, the hub decides allow, prompt, or block in strict priority order: " +
        "(1) Redlines first — built-in sensitive paths and custom redlines cannot be bypassed by any grant; " +
        "(2) Project deny rules — a read-deny ancestor always blocks reads; writes and commands check the closest project layer; " +
        "(3) Deepest matching root — ordinary directory grants allow reads only and never confer project identity, prompts, skills, or bridges; " +
        "(4) Policies and per-pairing grants — commands always require per-call confirmation and never inherit file grants. " +
        "Session and timed grants stay strictly isolated per pairing (and per project context for bridges).",
      currentFacts: [
        `Registered projects: ${projects.length}`,
        `Read policies: auto ${rAuto} · ask ${rAsk} · deny ${rDeny}`,
        `Write policies: auto ${wAuto} · ask ${wAsk} · deny ${wDeny}`,
        `Command policies: ask ${cAsk} · deny ${cDeny} (no auto-allow mode)`,
        `Custom redline rules: ${input.customRedlinesCount} (built-in redlines always active)`,
        `Active temporary write grants: ${input.timedWriteGrantCount}`,
        `Session read grants: ${sessionReadCount} project root(s)${dirGrantCount !== undefined ? `; ${dirGrantCount} directory grant record(s) total` : ""}`,
      ],
      schematicNotes: [
        "Direct block branch: redline hits and project denies return blocked immediately without opening a popup.",
        "Prompt-free allow branch: hits project auto policy, standing/session directory grants, project session read grants, active temp writes, or bridge auto policies.",
        "Everything else escalates to the Desktop Approval Popup node.",
      ],
      unknownNotes: [
        "How the model uses returned content cannot be controlled locally; check Activity Details or Call Replay to inspect any single decision.",
      ],
      settingsActions: [
        { label: "Adjust project policies in Projects", kind: "tab", tab: "projects" },
        { label: "Review & revoke grants in Authorization", kind: "tab", tab: "authorization" },
        { label: "Manage redlines in Security & Permissions", kind: "tab", tab: "security" },
      ],
    };
  }

  return {
    id: "policy",
    order: 5,
    title: "权限裁决（红线与策略）",
    shortRole: "按红线、项目策略与授权范围裁决放行",
    statusKind: "current",
    tone: "ok",
    statusBadge: "当前状态 · 按策略与授权范围裁决",
    observedAt: input.generatedAt,
    plainExplanation:
      "通过身份检查后，本机按固定优先级决定直接放行、需要桌面询问还是直接拒绝：" +
      "① 路径红线最高优先级（内置敏感文件/目录与自定义红线先拦截，任何授权都绕不过红线）；" +
      "② 项目禁止策略（任何覆盖目标路径的「禁止读取」项目对读取绝对生效，不可被更深子目录的普通授权绕过；写入与命令检查所属项目的禁止策略）；" +
      "③ 目标归属与最深路径匹配（在已登记项目与授权目录两表中按规范化根路径长度取最深匹配；普通目录授权只授予该目录读取，不升格为项目身份、不带项目提示词/技能/桥接权限）；" +
      "④ 项目策略与本配对免审依据（项目读取 auto 放行、ask 需当前配对已有会话读取放行；写入看项目免确认或当前配对未到期限时写入；命令始终逐次确认，不继承文件读取放行、免确认写入或限时写入）。" +
      "所有会话级与限时级授权严格按配对（项目内桥接放行还按项目上下文）隔离：A 项目或配对甲的放行不会自动给 B 项目或配对乙。",
    currentFacts: [
      `已登记项目数：${projects.length} 个`,
      `读取策略分布：自动允许 ${rAuto} · 每次询问 ${rAsk} · 禁止读取 ${rDeny}`,
      `写入策略分布：免确认写入 ${wAuto} · 每次询问 ${wAsk} · 禁止写入 ${wDeny}`,
      `命令策略分布：每次询问 ${cAsk} · 禁止执行 ${cDeny}（命令无免确认模式）`,
      `自定义红线规则条数：${input.customRedlinesCount} 条（内置红线另始终生效）`,
      `当前未到期限时写入授权条数：${input.timedWriteGrantCount} 条`,
      `配对会话读取放行计数：项目根会话读取放行 ${sessionReadCount} 条${dirGrantCount !== undefined ? `；授权目录记录共 ${dirGrantCount} 条（含长期与会话）` : ""}`,
    ],
    schematicNotes: [
      "直接拒绝分支：命中红线或项目禁止策略时不弹窗，返回 blocked 结果并在活动记录写明拒绝规则。",
      "免弹窗放行分支：命中项目策略允许、普通目录已授权（长期或当前配对会话）、当前配对项目根会话读取放行、限时写入未到期或桥接免审策略时直接执行，不经过桌面浮窗。",
      "其余情况进入下一节点「桌面审批浮窗」按需询问；桥接调用另有桥接服务自身的审批策略（自动 / 读自动写弹窗 / 每次弹窗）与只读判定。",
    ],
    unknownNotes: [
      "模型在拿到返回后如何使用内容本机不可控；具体某一次调用命中了哪条规则、凭哪份授权放行，可在「连接总控」活动详情「判定说明」或「学习与指南 → 调用回放」核对。",
    ],
    settingsActions: [
      { label: "去项目页调整项目策略", kind: "tab", tab: "projects" },
      { label: "去授权中心查看与收回各类授权", kind: "tab", tab: "authorization" },
      { label: "去安全与权限查看红线与目录授权", kind: "tab", tab: "security" },
    ],
  };
}

function buildApprovalNode(input: CommunicationGuideInput, locale: ResolvedLocale): CommunicationGuideNode {
  if (locale === "en-US") {
    const currentFacts = [
      `Approval wait limit (snapshot): ${input.approvalTimeoutSeconds}s (default 15s, range 15–120s)`,
      `Temporary write duration (snapshot): ${input.writeGrantMinutes}m (default 30m, range 1–240m; locked when the popup opens)`,
      "Option labels, impact, and validity text share one pure module (approval-explanation.ts) across popups, fallback dialogs, and activity snapshots.",
    ];
    if (input.approvalTimeoutSeconds >= GEMINI_WEB_REFERENCE_TIMEOUT_SECONDS) {
      currentFacts.push(
        `Timeout risk: ${input.approvalTimeoutSeconds}s meets or exceeds Gemini Web's ~${GEMINI_WEB_REFERENCE_TIMEOUT_SECONDS}s empirical timeout; the web client may disconnect before you click.`
      );
    }
    return {
      id: "approval",
      order: 6,
      title: "Desktop Approval Popup",
      shortRole: "Prompts on desktop only when a call cannot be auto-decided",
      statusKind: "schematic",
      tone: "muted",
      statusBadge: "Schematic · Triggered on demand",
      observedAt: input.generatedAt,
      plainExplanation:
        "The desktop approval popup is an always-on-top Electron window (not a browser tab or Gemini web bubble). " +
        "It triggers only when policy and existing grants cannot auto-decide a call. " +
        "Each option card explicitly shows its origin, target scope, reason, impact, and validity. Timeouts, denials, and popup errors execute nothing and leave no grant. " +
        "Distinguish the two timers: the approval countdown limits how long the popup waits for your click, while a grant lifetime (such as temporary write) starts after the write succeeds.",
      currentFacts,
      schematicNotes: [
        "Offered options by type: Read (once / session / remember when eligible / deny); Write (once / temporary N min when enabled / deny); Command (once / deny only); Bridge (once / session for tool / deny).",
        "Choosing Remember on an exact registered project root updates that project's read policy to auto and persists it; otherwise it adds a standing directory grant.",
      ],
      unknownNotes: [
        "Whether any specific call opened a popup and which button was clicked are historical facts recorded in that activity entry.",
      ],
      settingsActions: [
        { label: "Test approval popup (dry run)", kind: "command", command: "test_popup" },
        { label: "Adjust timeouts in Security & Permissions", kind: "tab", tab: "security" },
        { label: "Revoke grants in Authorization", kind: "tab", tab: "authorization" },
      ],
    };
  }

  const currentFacts = [
    `当前审批等待上限（快照配置）：${input.approvalTimeoutSeconds} 秒（默认 15 秒，可调范围 15–120 秒）`,
    `当前限时写入分钟数（快照配置）：${input.writeGrantMinutes} 分钟（默认 30 分钟，可调范围 1–240 分钟；在弹窗打开前一次钉死）`,
    "选项集合、影响与有效期文案来源：审批浮窗、无头降级弹窗与活动详情「判定说明」共用纯模块 approval-explanation.ts，保证界面展示什么、记录就快照什么",
  ];
  if (input.approvalTimeoutSeconds >= GEMINI_WEB_REFERENCE_TIMEOUT_SECONDS) {
    currentFacts.push(
      `超时风险提示：当前审批等待上限 ${input.approvalTimeoutSeconds} 秒已达到或超过 Gemini Web 约 ${GEMINI_WEB_REFERENCE_TIMEOUT_SECONDS} 秒的经验参考超时，用户尚未点击时网页侧可能已超时断开，建议调回小于 20 秒（如默认 15 秒）`
    );
  }

  return {
    id: "approval",
    order: 6,
    title: "桌面审批浮窗",
    shortRole: "仅在需要询问时由本机桌面弹出确认",
    statusKind: "schematic",
    tone: "muted",
    statusBadge: "示意 · 按需触发（非每次必弹）",
    observedAt: input.generatedAt,
    plainExplanation:
      "桌面审批浮窗是由本机 Electron 桌面应用弹出的置顶窗口（不是浏览器标签页、也不是 Gemini 网页气泡）。" +
      "它是按需触发的条件分支，不是每次工具调用必经环节：命中红线或项目禁止策略时直接拒绝、不弹窗；" +
      "命中项目策略允许、普通目录已授权、当前配对会话读取放行、限时写入未到期、桥接会话已放行或桥接审批策略允许等免审依据时直接放行、也不弹窗；只有无法自动裁决时才弹窗询问。" +
      "浮窗分卡展示发起方、目标范围、询问原因、每个选项的具体影响与有效期。超时（timeout）、人工拒绝（deny）或弹窗异常/越权选项（prompt_error）都不会执行操作、不留授权。" +
      "注意区分两个时间概念：审批等待倒计时是「本次等人点击的秒数」（当前 approvalTimeoutSeconds 配置）；授权有效期是「放行后许可管多久」（例如限时写入自写入成功起算，分钟数在弹窗打开前钉死，仅当前配对有效、服务重启失效，不随后续改配置漂移）。" +
      `对比 Gemini Web 约 ${GEMINI_WEB_REFERENCE_TIMEOUT_SECONDS} 秒经验参考超时，本机审批等待上限只有小于该参考值（默认 15 秒）才有意义。`,
    currentFacts,
    schematicNotes: [
      "各操作类型实际提供的选项：读取给「仅本次允许 / 本次会话允许 /（满足条件时）记住此目录（免弹窗读取）/ 拒绝」；写入给「仅本次允许写入 /（开启时）允许 N 分钟免确认写入 / 拒绝」；命令只给「仅本次允许执行 / 拒绝」；桥接给「仅本次允许 / 本次会话允许此工具 / 拒绝」。",
      "「记住此目录」若精确锚定已登记项目根，会把该项目读取策略切为自动允许并落盘；否则新增普通长期授权目录（不升格为项目）。选择此类选项的影响与有效期以浮窗该选项卡片明示文字为准。",
    ],
    unknownNotes: [
      "某一次具体调用是否弹了窗、用户点击了哪个按钮或第几秒超时，取决于当时的授权缓存与人工操作，属于单次历史事实；本节点展示当前配置与分支机制，不伪造本次正在弹窗或已经弹过窗的结论。",
    ],
    settingsActions: [
      { label: "测试审批浮窗（演练不执行工具）", kind: "command", command: "test_popup" },
      { label: "去安全与权限调整审批超时/限时写入", kind: "tab", tab: "security" },
      { label: "去授权中心收回已发授权", kind: "tab", tab: "authorization" },
    ],
  };
}

function buildExecuteNode(input: CommunicationGuideInput, locale: ResolvedLocale): CommunicationGuideNode {
  const bridges = input.mcpBridges;
  if (locale === "en-US") {
    return {
      id: "execute",
      order: 7,
      title: "Local Execution or MCP Bridge",
      shortRole: "Runs locally or forwards to an upstream MCP server once allowed",
      statusKind: "schematic",
      tone: "muted",
      statusBadge: "Schematic · Runs after approval",
      observedAt: input.generatedAt,
      plainExplanation:
        "Approved calls dispatch by tool type: built-in file/Git/command tools execute locally (commands run in powershell.exe on Windows or sh -lc elsewhere, timeout 5–120s, default 30s; overflowing output is written to a temp log file); " +
        "skill tools read enabled skills from the local library; flat mcp__<server>__<tool> tools and bridge gateways forward requests to external MCP servers. " +
        "Denied, timed-out, or errored prompts never execute and record execution: not_run.",
      currentFacts: [
        "Public /mcp always registers exactly 13 non-bridge tools: 9 built-in + 2 skill tools + 2 bridge gateway tools (plus any enabled flat bridge tools); management_* tools are never exposed publicly.",
        `Bridge servers (snapshot): ${bridges.connectedCount} connected / ${bridges.enabledCount} enabled / ${bridges.servers.length} configured`,
        ...(bridges.sessionGrantsCount !== undefined
          ? [
              `Bridge session grants: ${bridges.sessionGrantsCount}${bridges.totalToolsCount !== undefined ? `; ${bridges.totalToolsCount} upstream tool(s) discovered` : ""}`,
            ]
          : []),
      ],
      schematicNotes: [
        "Cancellation propagation: closing the HTTP response triggers the request AbortSignal, stopping pending writes and killing running command process trees.",
      ],
      unknownNotes: [
        "Side effects inside upstream bridge servers are controlled by those servers. If a dispatched bridge call times out or disconnects, the hub marks execution as unknown rather than not_run.",
      ],
      settingsActions: [
        { label: "Manage servers in MCP Bridge", kind: "tab", tab: "mcp-bridge" },
        { label: "Manage skills in Skill Library", kind: "tab", tab: "skills" },
        { label: "Check command policies in Projects", kind: "tab", tab: "projects" },
      ],
    };
  }
  return {
    id: "execute",
    order: 7,
    title: "本机执行或 MCP 桥接",
    shortRole: "放行后在本机执行或转发给上游桥接服务",
    statusKind: "schematic",
    tone: "muted",
    statusBadge: "示意 · 放行后执行",
    observedAt: input.generatedAt,
    plainExplanation:
      "获准执行后按工具类型分流：内置文件/目录/Git/命令工具直接作用于本机（命令在真实执行解释器中运行——Windows 为 powershell.exe -NoProfile -NonInteractive，其他平台为 sh -lc，超时范围 5–120 秒、默认 30 秒；" +
      "命令超时或请求取消时终止进程树，完整输出超过 32 KiB 预览部分写入系统临时目录日志文件、单流最多记录 8 MiB，向模型返回末尾预览与日志路径）；" +
      "技能工具读取本地技能库中已启用且允许模型调用的技能正文；平铺的 mcp__<服务id>__<工具名> 工具或桥接网关（list_bridged_tools / call_bridged_tool）把请求转发给已接入的外部 MCP 服务（会话放行按配对与项目上下文隔离）。" +
      "被拒绝、超时或弹窗异常（prompt_error）的请求一律不执行实际操作，活动执行结果记为 not_run。",
    currentFacts: [
      "公网 /mcp 非桥接工具固定 13 个：9 个内置（load_project_context、list_directory、read_file、glob、grep_search、git_info、write_file、edit_file、run_command）+ 2 个技能工具（list_skills、read_skill）+ 2 个桥接网关工具（list_bridged_tools、call_bridged_tool）；另按桥接配置平铺 mcp__<服务id>__<工具名>，公网绝不包含 management_* 管理工具",
      `桥接服务连接计数（快照）：已连接 ${bridges.connectedCount} 个 / 已启用 ${bridges.enabledCount} 个 / 共配置 ${bridges.servers.length} 个`,
      ...(bridges.sessionGrantsCount !== undefined
        ? [`桥接会话放行条目（快照）：${bridges.sessionGrantsCount} 条${bridges.totalToolsCount !== undefined ? `；已发现上游工具 ${bridges.totalToolsCount} 个` : ""}`]
        : []),
    ],
    schematicNotes: [
      "取消信号传导：当客户端在响应完成前断开连接时，HTTP 层关闭本次无状态 MCP 服务与传输实例并触发请求 AbortSignal；文件写入在排队落盘前检查信号，命令子进程收到信号后终止进程树。",
    ],
    unknownNotes: [
      "外部桥接上游服务内部的执行细节与副作用由上游服务决定，本机只能观测其返回与错误；桥接请求一旦已发出，若之后超时或连接中断，上游是否已完成部分操作无法确定，活动执行结果如实标为 unknown 而非武断记为未执行。",
    ],
    settingsActions: [
      { label: "去 MCP 桥接管理服务与放行", kind: "tab", tab: "mcp-bridge" },
      { label: "去技能库查看启停", kind: "tab", tab: "skills" },
      { label: "去项目页查看命令权限", kind: "tab", tab: "projects" },
    ],
  };
}

function buildRespondNode(input: CommunicationGuideInput, locale: ResolvedLocale): CommunicationGuideNode {
  if (locale === "en-US") {
    return {
      id: "respond",
      order: 8,
      title: "Response Return & Activity Log",
      shortRole: "Returns MCP responses along the same path and logs locally",
      statusKind: "schematic",
      tone: "muted",
      statusBadge: "Schematic · Returned along the same path",
      observedAt: null,
      plainExplanation:
        "The hub wraps tool results (or structured denials/errors) as MCP JSON-RPC responses and sends them back through the loopback server, public HTTPS proxy/tunnel, and Google cloud to Gemini Web. " +
        "If the web side disconnects early (e.g., around the ~20s timeout), the hub closes the stateless instance and triggers cancellation. " +
        "Every tool request arriving locally is recorded in the rolling activity log with its decision basis, execution outcome, timing, and optional redacted preview.",
      currentFacts: [
        `Payload preview recording (recordPayloadPreview): ${input.recordPayloadPreview ? "enabled" : "disabled"} (affects activity log previews only, never tool responses)`,
        "Log file: activity-log.json in the local state directory (rolling cap: latest 100 entries)",
        "Preview cap: up to 4,096 characters redacted; full large files or logs are not duplicated.",
        "View in Connection Hub -> Recent tool calls & approvals, or open Call Replay.",
      ],
      schematicNotes: [
        "Keep three things distinct: Context Preview shows what current config would send; Activity Log shows what actually returned or was blocked; model adoption always remains unknown.",
      ],
      unknownNotes: [
        "Whether the web page rendered the result or the model adopted/followed the rules cannot be observed locally.",
        "This diagram explains the general flow; inspect Activity Details or Call Replay for any single historical call.",
      ],
      settingsActions: [
        { label: "View activity log in Connection Hub", kind: "tab", tab: "dashboard" },
        { label: "Compare in Context Preview", kind: "tab", tab: "context-preview" },
        { label: "Toggle preview logging in Security", kind: "tab", tab: "security" },
      ],
    };
  }
  return {
    id: "respond",
    order: 8,
    title: "结果返回与活动留痕",
    shortRole: "沿原链路返回 MCP 响应并在本机留痕",
    statusKind: "schematic",
    tone: "muted",
    statusBadge: "示意 · 结果经原链路返回",
    observedAt: null,
    plainExplanation:
      "本机把工具执行结果（或结构化拒绝/错误说明）包装为 MCP JSON-RPC 响应，沿「本机回环 HTTP 服务 → 公网 HTTPS 隧道（Funnel 443 或自备反代）→ Google 云端 /mcp 客户端 → Gemini 网页」原链路返回。" +
      "若网页侧已因约 20 秒经验参考超时或其他原因提前断开，本机在响应 close 且尚未写完时会关闭本次无状态传输与服务实例并触发取消信号（执行中的命令子进程随之终止），迟到结果无法送达已断开的连接；" +
      "活动记录按当时实际情况记录已执行、未执行或结果未知，不把「本机做了事」等同于「网页收到了或采用了」。" +
      "每次到达本机的工具请求（含未知名工具或参数不合法的请求）都在活动流水中留痕，记录判定依据、执行结果、等待与总耗时以及可选的脱敏预览。",
    currentFacts: [
      `返回/参数预览记录开关（recordPayloadPreview）：当前为「${input.recordPayloadPreview ? "开启" : "关闭"}」（只控制活动记录是否保存脱敏预览，不影响正常返回给调用方的响应内容）`,
      "活动记录文件：保存在本机状态目录的 activity-log.json（独立于 hub-state.json，重启后保留；滚动上限 100 条，只保留最近 100 条）",
      "返回预览边界：最多截取 4,096 个字符并做凭据脱敏，同时记录总字符数与截断标记，不保存完整大文件或超长命令全文",
      "活动查看入口：「连接总控」页底部「最近调用与审批动态」列表，点击条目可查看判定说明与参数/返回预览",
    ],
    schematicNotes: [
      "本模块同时说明三件事的区别：上下文预览页展示「按当前配置会发什么」；活动记录展示「本机实际返回/拒绝了什么」；模型是否采用属于第三件事，只能保持未知。",
    ],
    unknownNotes: [
      "网页是否把返回纳入最终回答、模型是否阅读或遵循了规范本机不可观测（「预览/实际返回/模型采用」三分开，模型采用恒为未知）。",
      "本图是一般流程说明图，不做单次活动回放；某一次调用实际经过或跳过了哪些环节，请在「连接总控」活动详情查看判定说明，或前往「学习与指南 → 调用回放」查看只读回放。",
    ],
    settingsActions: [
      { label: "去连接总控查看活动流水", kind: "tab", tab: "dashboard" },
      { label: "去上下文预览对照预览与实际返回", kind: "tab", tab: "context-preview" },
      { label: "去安全与权限开关返回预览记录", kind: "tab", tab: "security" },
    ],
  };
}

function buildSchemes(input: CommunicationGuideInput, locale: ResolvedLocale): CommunicationSchemeComparison[] {
  const loopbackTarget = `http://127.0.0.1:${input.port}`;
  if (locale === "en-US") {
    return [
      {
        id: "tailscale-auto",
        title: "Default tunnel: Tailscale Funnel (443)",
        isActive: input.domainMode === "tailscale-auto",
        tlsAndDomainOwner: "Provided by Tailscale: automatic *.ts.net domain, trusted HTTPS certificate, public TLS termination, and Funnel forwarding.",
        forwardingPath: `Google cloud -> https://<host>.<tailnet>.ts.net (443) -> Tailscale Funnel -> ${loopbackTarget}`,
        localRequirement: `Tailscale installed & online, tailnet ACL grants "funnel" in nodeAttrs, MagicDNS and HTTPS Certificates enabled, Funnel 443 targeting port ${input.port}.`,
        strengths: [
          "No domain purchase, cloud server, or public IP needed; automatic trusted *.ts.net cert.",
          "Desktop controls run only tailscale funnel --bg --https=443 and --https=443 off.",
        ],
        limitations: [
          "Only --https=443 is permitted; tailscale funnel reset is strictly forbidden so other tailnet rules stay safe.",
          "Local funnelOn443 status does not prove public reachability; rely on a timestamped public probe.",
          "Requires Tailscale client online and valid tailnet ACL permissions.",
        ],
        troubleshooting: [
          "First-time certificate issuance can take 30–60s; retry probing shortly.",
          "HTTP 404 usually means Funnel points to the wrong local port.",
          `HTTP 502/503 means the tunnel cannot reach loopback port ${input.port} or the service is paused.`,
          "DNS/timeout errors: verify MagicDNS, ACL funnel attr, and whether a local proxy intercepts *.ts.net.",
        ],
        settingsActions: [
          { label: "Check Tailscale / Funnel in Connection Hub", kind: "tab", tab: "dashboard" },
          { label: "Probe public reachability now", kind: "command", command: "probe_public" },
        ],
      },
      {
        id: "custom",
        title: "Custom public HTTPS reverse proxy",
        isActive: input.domainMode === "custom",
        tlsAndDomainOwner: "Your own domain & certs managed by Cloudflare Tunnel, Caddy, Nginx, etc.",
        forwardingPath: `Google cloud -> custom HTTPS domain (443) -> Cloudflare Tunnel / Caddy / Nginx -> ${loopbackTarget}`,
        localRequirement: `Proxy/tunnel stays running forwarding to ${loopbackTarget}; switch domain mode to Custom domain in Connection Hub and enter your https:// URL (Tailscale not needed).`,
        strengths: [
          "No dependency on Tailscale client or tailnet ACL configuration.",
          "Full control over domain, certs, routing, and edge policies.",
        ],
        limitations: [
          "DNS, TLS renewal, proxy timeouts, and body limits are managed externally by your setup.",
          "If the proxy process stops or targets the wrong port, public access fails even when the hub is running.",
          "Health probes require JSON service === gemini-web-mcp, catching misrouted domains.",
        ],
        troubleshooting: [
          `Confirm local port ${input.port} is listening and unpaused, and upstream forwards /mcp, /oauth, and /health intact.`,
          "Update the custom domain in Connection Hub whenever ephemeral Quick Tunnel URLs change.",
          "Ensure proxy read timeout handles long commands (5–120s) while keeping Gemini's ~20s reference timeout in mind.",
        ],
        settingsActions: [
          { label: "Configure custom domain in Connection Hub", kind: "tab", tab: "dashboard" },
          { label: "Probe public reachability now", kind: "command", command: "probe_public" },
        ],
      },
    ];
  }

  return [
    {
      id: "tailscale-auto",
      title: "默认隧道：Tailscale Funnel（443）",
      isActive: input.domainMode === "tailscale-auto",
      tlsAndDomainOwner: "Tailscale 提供：自动签发 *.ts.net 域名与受信任 HTTPS 证书，公网 TLS 终止与 Funnel 转发由 Tailscale 完成",
      forwardingPath: `Google 云端 → https://<机器名>.<tailnet>.ts.net（公网 443）→ Tailscale Funnel → 本机回环 ${loopbackTarget}`,
      localRequirement: `Tailscale 已安装并登录、客户端在线，tailnet ACL 的 nodeAttrs 放行 "funnel" 属性，后台开启 MagicDNS 与 HTTPS Certificates，并已开启指向本机端口 ${input.port} 的 Funnel 443`,
      strengths: [
        "无需购买域名、云服务器或公网 IP，自动获得受信任 *.ts.net 域名与证书。",
        "本工具通过桌面按钮统一调用 tailscale funnel --bg --https=443 开启、tailscale funnel --https=443 off 关闭，操作集中。",
      ],
      limitations: [
        "仅允许配置 --https=443 端口映射，严禁执行 tailscale funnel reset（reset 会清除 tailnet 内其他既有 Funnel 规则，本工具代码与排障均不调用）。",
        "Funnel 本地开关显示已开启（funnelOn443）只代表本地 Tailscale 配置状态，不代表公网端到端可达；公网可达必须以带观测时间的公网探测结果为准。",
        "依赖 Tailscale 客户端在线、本机到 Tailscale 控制面与中继/直连链路畅通，以及 tailnet ACL funnel 权限持续有效。",
      ],
      troubleshooting: [
        "首次开启 HTTPS/Funnel 时 Tailscale 签发证书可能需要 30–60 秒，证书错误可稍后重新探测。",
        "公网返回 404：Funnel 可能转发到了错误端口，核对本地端口是否为当前端口。",
        `公网返回 502/503：入口未连上本机回环服务，检查服务是否暂停（/mcp 503 service_paused）、端口是否变更或 Funnel 是否关闭（当前端口 ${input.port}）。`,
        "DNS 解析失败或超时：检查 MagicDNS、ACL funnel 属性与系统全局网络代理是否拦截 *.ts.net；可在「连接总控」点「重新检测」（本面板不自动运行 tailscale CLI）。",
      ],
      settingsActions: [
        { label: "去连接总控检测 Tailscale / 开关 Funnel / 重新检测域名", kind: "tab", tab: "dashboard" },
        { label: "立即探测公网可达性", kind: "command", command: "probe_public" },
      ],
    },
    {
      id: "custom",
      title: "自备公网 HTTPS 反向代理",
      isActive: input.domainMode === "custom",
      tlsAndDomainOwner: "用户自有域名与证书：由维护者自己的域名服务商、Cloudflare Tunnel / Caddy / Nginx 等证书与反代体系管理",
      forwardingPath: `Google 云端 → 自定义 HTTPS 域名（公网 443）→ 用户反向代理/隧道（Cloudflare Tunnel / Caddy / Nginx）→ 本机回环 ${loopbackTarget}`,
      localRequirement: `反向代理或隧道进程持续运行并把公网流量转发到本机回环 ${loopbackTarget}；在「连接总控」把域名模式切为「自定义域名」并填入有效的 https:// 公网地址（本机无需启动 Tailscale）`,
      strengths: [
        "不依赖 Tailscale 客户端在线或 tailnet ACL 配置，本机无需运行 Tailscale。",
        "域名、证书、入口位置与链路策略完全由维护者自主掌控，适合已有固定域名或既有网关的场景。",
      ],
      limitations: [
        "域名解析（DNS）、TLS 证书申请与续期、反代超时与请求体大小限制由用户侧服务决定，本工具无法代为修改或监控续期。",
        "cloudflared / Caddy / Nginx 等反代或隧道进程未运行、配置错误或转发目标端口不符时，即使本机在线且 Funnel 关闭，公网也不可达。",
        "自定义域名填错指向其他主机时，探测会校验响应体 service 字段是否为 gemini-web-mcp，标识不符同样判为探测未通过。",
      ],
      troubleshooting: [
        `先确认本机 ${input.port} 端口监听正常且未暂停，再确认反代 upstream / 隧道目标指向 ${loopbackTarget} 且路径保留 /mcp、/oauth 与 /health。`,
        "使用 Cloudflare Quick Tunnel 等临时域名时，隧道重启后域名会变化，须在连接总控同步更新自定义公网地址并重新探测。",
        "检查反代的代理读取超时是否过短：长命令本身可能运行 5–120 秒，反代若提前断开会导致客户端连接中断；同时注意 Gemini Web 侧约 20 秒经验参考超时。",
      ],
      settingsActions: [
        { label: "去连接总控切换自定义域名/修改公网地址", kind: "tab", tab: "dashboard" },
        { label: "立即探测公网可达性", kind: "command", command: "probe_public" },
      ],
    },
  ];
}

function buildConfirmationChannels(
  input: CommunicationGuideInput,
  locale: ResolvedLocale
): ConfirmationChannelInfo[] {
  const isEn = locale === "en-US";
  const clockTs = input.now ?? input.generatedAt;

  if (isEn) {
    const clientSummary = `${input.clientCount} registered OAuth client(s)`;
    let pairingStatusText: string;
    if (input.pairingActive && input.activePairing) {
      const secondsLeft = Math.ceil((input.activePairing.expiresAt - clockTs) / 1000);
      pairingStatusText =
        secondsLeft > 0
          ? `Pairing window open: ~${secondsLeft}s remaining (expires on timer, single use, or max retries); ${clientSummary}.`
          : `Pairing code expired (snapshot still flagged open); generate a new one on desktop; ${clientSummary}.`;
    } else if (input.activePairing && input.activePairing.expiresAt <= clockTs) {
      pairingStatusText = `Last pairing code expired; no active pairing window; ${clientSummary} (existing tokens remain valid until expiry or revocation).`;
    } else {
      pairingStatusText = `No active pairing window (pairingActive = false); ${clientSummary}, ${input.tokenCount} active access token(s).`;
    }

    return [
      {
        id: "pairing_page",
        title: "Local Browser Pairing Page (this hub's OAuth page)",
        managerLabel: "Local hub (OAuth service)",
        managedByKind: "local_service",
        whereItAppears:
          "Browser tab opened when Gemini redirects to /oauth/authorize on your public URL after validating client_id, redirect_uri, and PKCE S256.",
        whatItDecides:
          "Verifies the one-time pairing code generated on desktop to establish the OAuth connection identity and issue a 10-minute authorization code.",
        whatItCannotDo:
          "Establishes OAuth identity only; never grants file read/write, command, or bridge access, and never replaces desktop approval popups.",
        observabilityNote:
          "Pairing codes live in memory only (cleared on restart), allow at most 5 failed tries per code, rate-limit 15/min per IP, and expire after one use.",
        currentStatusText: pairingStatusText,
        statusKind: "current",
        actions: [
          { label: "Manage pairing codes in Connection Hub", kind: "tab", tab: "dashboard" },
          { label: "Revoke connections in Authorization", kind: "tab", tab: "authorization" },
        ],
      },
      {
        id: "gemini_web",
        title: "Gemini Web Confirmation Prompt (inside Google's site)",
        managerLabel: "Google (Gemini Web)",
        managedByKind: "google",
        whereItAppears:
          "Inside gemini.google.com (initial app connection confirmation, Google-side tool prompts, and Connected Apps settings).",
        whatItDecides:
          "Controlled solely by Google: decides whether and when the web client proceeds with connecting or calling a custom app.",
        whatItCannotDo:
          "Never replaces local approval: confirming on the web does not allow local file/command access, and removing an app on the web does not revoke local OAuth tokens.",
        observabilityNote:
          "This hub cannot observe whether a web prompt appeared, was clicked, or was cached by Google, so status always stays unknown.",
        currentStatusText: "Unknown (Google web-side state cannot be observed locally)",
        statusKind: "unknown",
        actions: [
          { label: "Open Gemini Web", kind: "external", url: "https://gemini.google.com" },
          { label: "Manage local OAuth tokens in Authorization", kind: "tab", tab: "authorization" },
        ],
      },
      {
        id: "desktop_popup",
        title: "Local Desktop Approval Popup (Electron window)",
        managerLabel: "Desktop app (Electron popup)",
        managedByKind: "local_desktop",
        whereItAppears:
          "Always-on-top native desktop window (not a browser tab or web bubble; headless fallback uses a local script dialog).",
        whatItDecides:
          "Whether a specific local tool call is allowed and the exact scope/duration of the chosen option.",
        whatItCannotDo:
          "Never widens permissions silently; commands are single-use only, and temporary writes cover writes only. Does not replace pairing or web confirmation.",
        observabilityNote:
          `Popup wait limit (${input.approvalTimeoutSeconds}s) is separate from grant lifetimes (e.g. ${input.writeGrantMinutes}m temporary write). Timeouts, denials, and prompt errors run nothing.`,
        currentStatusText: `Active config: ${input.approvalTimeoutSeconds}s wait limit, ${input.writeGrantMinutes}m default temporary write (observed at ${formatGuideTimestamp(input.generatedAt, locale)}; popup opens on demand only).`,
        statusKind: "current",
        actions: [
          { label: "Test approval popup (dry run)", kind: "command", command: "test_popup" },
          { label: "Adjust settings in Security & Permissions", kind: "tab", tab: "security" },
          { label: "Revoke grants in Authorization", kind: "tab", tab: "authorization" },
        ],
      },
    ];
  }

  const clientSummary = `当前已注册 OAuth 客户端 ${input.clientCount} 个`;
  let pairingStatusText: string;
  if (input.pairingActive && input.activePairing) {
    const secondsLeft = Math.ceil((input.activePairing.expiresAt - clockTs) / 1000);
    if (secondsLeft > 0) {
      pairingStatusText = `配对窗口开启中：剩余约 ${secondsLeft} 秒可用（到期、用一次或错误次数超限即失效）；${clientSummary}。`;
    } else {
      pairingStatusText = `配对码已过期或配对窗口已到期，当前无可用配对码（快照仍标记开启但按时间已到期），请回桌面重新生成；${clientSummary}。`;
    }
  } else if (input.activePairing && input.activePairing.expiresAt <= clockTs) {
    pairingStatusText = `上次配对码已过期，当前未开启有效配对窗口；${clientSummary}（已签发的历史令牌不受配对窗口关闭影响，需单独撤销才会失效）。`;
  } else {
    pairingStatusText = `当前未开启配对窗口（pairingActive = false）；${clientSummary}、有效访问令牌 ${input.tokenCount} 枚（已有连接继续可用，除非到期或主动撤销）。`;
  }

  return [
    {
      id: "pairing_page",
      title: "浏览器本地配对页（本工具 OAuth 网页）",
      managerLabel: "本机中枢（本工具 OAuth 服务）",
      managedByKind: "local_service",
      whereItAppears:
        "把 MCP 地址配置进 Gemini 后，OAuth 授权跳转打开的浏览器网页：由本服务 GET /oauth/authorize 校验 client_id、redirect_uri 与 PKCE S256 后用 renderPairingPage 渲染（地址为当前公网入口下的 /oauth/authorize）。",
      whatItDecides:
        "用户在网页中输入桌面生成的一次性配对码，确认把当前 OAuth 客户端（如 Gemini）与本机中枢建立连接身份；校验通过并提交后签发绑定 PKCE challenge 的短期授权码（10 分钟有效），客户端再凭授权码与 code_verifier 换取 OAuth 访问/刷新令牌。",
      whatItCannotDo:
        "只建立 OAuth 连接身份，不代表同意后续任何文件读取、写入、执行命令或桥接调用，也不改变本机项目策略、目录授权或路径红线，更不能代替本机桌面审批浮窗。",
      observabilityNote:
        "配对窗口是否开启、配对码到期时刻与剩余有效期、尝试失败与作废由本机 PairingManager 实时掌握：配对码只存内存（重启即清空），每个配对码最多 5 次错误尝试（超限即作废）、按来源 IP 每分钟限 15 次，成功使用一次立即失效。",
      currentStatusText: pairingStatusText,
      statusKind: "current",
      actions: [
        { label: "去连接总控生成/管理配对码", kind: "tab", tab: "dashboard" },
        { label: "去授权中心撤销已配对连接", kind: "tab", tab: "authorization" },
      ],
    },
    {
      id: "gemini_web",
      title: "Gemini 网页确认提示（Google 网页内）",
      managerLabel: "Google（Gemini Web 网页侧）",
      managedByKind: "google",
      whereItAppears:
        "gemini.google.com 网页内部（例如自定义应用/连接器首次启用确认、Google 侧要求的工具或写操作确认提示，以及 Connected Apps 设置页面）。",
      whatItDecides:
        "由 Google 决定是否及何时允许其网页客户端继续连接某个自定义应用或发起工具调用（触发条件、展示文案、是否缓存复用均由 Google 产品逻辑决定）。",
      whatItCannotDo:
        "与本机审批互不替代：在 Gemini 网页上点了确认不代表本机放行文件读写或命令执行（仍须经过本机策略与本机浮窗）；本机浮窗放行也不代表 Google 网页侧已确认；网页侧确认或移除连接器也不能撤销本机已签发的 OAuth 令牌。",
      observabilityNote:
        "本机无法观测网页提示是否出现、用户是否点击、确认状态是否被 Google 缓存及复用多久，因此状态恒为未知；本机授权中心也无法列出或收回该网页侧确认。网页提示的实际表现只能凭现场观察记录并注明客户端与日期，本图不虚构现场结果。",
      currentStatusText: "未知（Google 网页侧状态本机不可观测）",
      statusKind: "unknown",
      actions: [
        { label: "打开 Gemini Web（在网页侧查看与管理）", kind: "external", url: "https://gemini.google.com" },
        { label: "去授权中心管理本机 OAuth 连接（与网页确认不同）", kind: "tab", tab: "authorization" },
      ],
    },
    {
      id: "desktop_popup",
      title: "本机桌面审批浮窗（Electron 桌面窗口）",
      managerLabel: "本机桌面应用（Electron 审批浮窗）",
      managedByKind: "local_desktop",
      whereItAppears:
        "本机 Windows 桌面的置顶审批窗口（Electron 桌面窗口，不在浏览器标签页内，也不是 Gemini 网页气泡；无桌面环境的降级模式使用本机脚本弹窗）。",
      whatItDecides:
        "这一次具体工具调用（读文件/写文件/执行命令/调用桥接）是否在本机放行，以及所选授权选项明示的范围与有效期（如仅本次、当前配对会话、限时写入；仅当选项自身明示修改策略或新增目录时才附带该副作用，例如项目根读取的「记住此目录」会把项目读取策略改为自动允许）。",
      whatItCannotDo:
        "只决定被询问的本次操作与浮窗上明示的授权选项，不暗中扩大范围：命令只有仅本次且不被任何文件许可覆盖，限时写入只覆盖文件写入不含读取与命令。它不代替配对页建立连接身份，也不代表 Google 网页侧已确认。",
      observabilityNote: `弹窗等待倒计时（当前上限 ${input.approvalTimeoutSeconds} 秒）是本次等待用户点击的时限，与已签发授权的剩余有效期（如限时写入自写入成功起算 ${input.writeGrantMinutes} 分钟）分开计算；超时（timeout）、人工拒绝（deny）与弹窗异常/越权选项（prompt_error）都不会执行操作并如实记入活动判定原因与当时浮窗选项快照。`,
      currentStatusText: `本机审批机制配置生效中：审批等待上限 ${input.approvalTimeoutSeconds} 秒、限时写入默认 ${input.writeGrantMinutes} 分钟（配置快照观测于 ${formatGuideTimestamp(input.generatedAt, locale)}；浮窗按需弹出，此处不表示此刻屏幕上正有窗口打开）。`,
      statusKind: "current",
      actions: [
        { label: "测试审批浮窗（演练）", kind: "command", command: "test_popup" },
        { label: "去安全与权限调整审批设置", kind: "tab", tab: "security" },
        { label: "去授权中心收回已授权限", kind: "tab", tab: "authorization" },
      ],
    },
  ];
}

export function buildCommunicationGuide(
  input: CommunicationGuideInput,
  locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE
): CommunicationGuideModel {
  const nodes: CommunicationGuideNode[] = [
    buildWebNode(input, locale),
    buildHttpsNode(input, locale),
    buildLoopbackNode(input, locale),
    buildAuthNode(input, locale),
    buildPolicyNode(input, locale),
    buildApprovalNode(input, locale),
    buildExecuteNode(input, locale),
    buildRespondNode(input, locale),
  ];

  return {
    nodes,
    schemes: buildSchemes(input, locale),
    activeSchemeId: input.domainMode === "custom" ? "custom" : "tailscale-auto",
    channels: buildConfirmationChannels(input, locale),
    channelSummary: communicationChannelSummary(locale),
  };
}
