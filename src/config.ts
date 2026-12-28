import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 48800;
export const SERVICE_NAME = "gemini-web-mcp";

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

/**
 * Resolve the persistent state directory outside the repository so
 * tokens, client registrations, user preferences, and approved projects never enter git.
 */
export function resolveStateDir(override?: string): string {
  if (override && override.trim()) {
    return path.resolve(override.trim());
  }
  const envDir = process.env.GEMINI_MCP_STATE_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  const localAppData = process.env.LOCALAPPDATA?.trim();
  if (process.platform === "win32" && localAppData) {
    return path.join(localAppData, SERVICE_NAME);
  }
  return path.join(os.homedir(), `.${SERVICE_NAME}`);
}

export function ensureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function writeFileAtomic(filePath: string, content: string): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Locate the Tailscale CLI binary on PATH or standard Windows install paths.
 */
export function resolveTailscaleCli(): string | null {
  try {
    execFileSync("tailscale", ["version"], {
      encoding: "utf8",
      timeout: 2500,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return "tailscale";
  } catch {
    // Fall through to standard Windows paths.
  }

  if (process.platform === "win32") {
    const candidates = [
      path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe"),
      path.join(
        process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
        "Tailscale",
        "tailscale.exe"
      ),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export type TailscaleIssueCode =
  | "cli_missing"
  | "offline"
  | "no_dns"
  | "no_https"
  | "no_funnel_acl"
  | "status_error";

export interface TailscaleDiagnostics {
  cliInstalled: boolean;
  cliPath: string | null;
  backendState: string | null;
  online: boolean;
  machineName: string | null;
  tailscaleIp: string | null;
  dnsName: string | null;
  detectedPublicUrl: string | null;
  hasHttpsCap: boolean;
  hasFunnelCap: boolean;
  funnelOn443: boolean;
  issues: string[];
  issueCodes: TailscaleIssueCode[];
  /** Raw underlying error detail for `status_error`; localized copy is rendered from `issueCodes`. */
  statusErrorDetail: string | null;
}

export interface TailscaleFunnelStatus {
  available: boolean;
  funnelOn443: boolean;
  publicUrl: string | null;
  raw: string;
}

/**
 * Inspect local Tailscale CLI state, assigned *.ts.net DNS name, capabilities, and Funnel 443 status.
 */
export function inspectTailscaleEnvironment(): TailscaleDiagnostics {
  const cliPath = resolveTailscaleCli();
  const base: TailscaleDiagnostics = {
    cliInstalled: Boolean(cliPath),
    cliPath,
    backendState: null,
    online: false,
    machineName: null,
    tailscaleIp: null,
    dnsName: null,
    detectedPublicUrl: null,
    hasHttpsCap: false,
    hasFunnelCap: false,
    funnelOn443: false,
    issues: [],
    issueCodes: [],
    statusErrorDetail: null,
  };

  if (!cliPath) {
    base.issueCodes.push("cli_missing");
    base.issues.push("未检测到 Tailscale CLI，请先安装并登录 Tailscale Desktop。");
    return base;
  }

  try {
    const raw = execFileSync(cliPath, ["status", "--self", "--json"], {
      encoding: "utf8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(raw) as {
      BackendState?: string;
      TailscaleIPs?: string[];
      Self?: {
        HostName?: string;
        DNSName?: string;
        Online?: boolean;
        Capabilities?: string[];
        CapMap?: Record<string, unknown>;
      };
    };

    base.backendState = parsed.BackendState ?? null;
    base.online = Boolean(parsed.Self?.Online);
    base.machineName = parsed.Self?.HostName ?? null;
    base.tailscaleIp = parsed.TailscaleIPs?.[0] ?? null;
    const dnsName = parsed.Self?.DNSName?.trim().replace(/\.+$/, "") ?? null;
    base.dnsName = dnsName || null;
    base.detectedPublicUrl = dnsName ? `https://${dnsName}` : null;

    const caps = parsed.Self?.Capabilities ?? [];
    const capMap = parsed.Self?.CapMap ?? {};
    base.hasHttpsCap = caps.includes("https") || Object.prototype.hasOwnProperty.call(capMap, "https");
    base.hasFunnelCap = caps.includes("funnel") || Object.prototype.hasOwnProperty.call(capMap, "funnel");

    if (base.backendState !== "Running" || !base.online) {
      base.issueCodes.push("offline");
      base.issues.push("Tailscale 当前未处于在线运行状态，请打开 Tailscale 并登录账号。");
    }
    if (!base.dnsName) {
      base.issueCodes.push("no_dns");
      base.issues.push("未获取到 *.ts.net 域名，请在 Tailscale Admin Console 的 DNS 页面开启 MagicDNS。");
    }
    if (!base.hasHttpsCap) {
      base.issueCodes.push("no_https");
      base.issues.push("当前节点尚未开启 HTTPS 证书能力，请在 Tailscale Admin Console -> DNS 开启 HTTPS Certificates。");
    }
    if (!base.hasFunnelCap) {
      base.issueCodes.push("no_funnel_acl");
      base.issues.push("当前账号 ACL 未放行 funnel 权限，请在 Tailscale Admin Console -> Access Controls 的 nodeAttrs 中添加 funnel。");
    }
  } catch (err) {
    const detail = (err as Error).message;
    base.issueCodes.push("status_error");
    base.statusErrorDetail = detail || null;
    base.issues.push(`读取 Tailscale 状态失败：${detail}`);
    return base;
  }

  try {
    const funnelRaw = execFileSync(cliPath, ["funnel", "status"], {
      encoding: "utf8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    base.funnelOn443 = /\(Funnel on\)/i.test(funnelRaw) && /https:\/\/[^/\s]+/i.test(funnelRaw);
  } catch {
    base.funnelOn443 = false;
  }

  return base;
}

/**
 * Detect the public HTTPS origin provided by Tailscale Funnel, falling back
 * to PUBLIC_BASE_URL when overridden or null when offline.
 */
export function detectTailscaleHostname(): string | null {
  const override = process.env.PUBLIC_BASE_URL?.trim();
  if (override) {
    return override.replace(/\/+$/, "");
  }
  const cliPath = resolveTailscaleCli();
  if (!cliPath) return null;
  try {
    const raw = execFileSync(cliPath, ["status", "--self", "--json"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(raw) as { Self?: { DNSName?: string } };
    const dnsName = parsed.Self?.DNSName?.trim().replace(/\.+$/, "");
    if (dnsName) {
      return `https://${dnsName}`;
    }
  } catch {
    // Tailscale CLI unavailable or offline.
  }
  return null;
}

export function getTailscaleFunnelStatus(): TailscaleFunnelStatus {
  const publicUrl = detectTailscaleHostname();
  const cliPath = resolveTailscaleCli();
  if (!cliPath) {
    return {
      available: false,
      funnelOn443: false,
      publicUrl,
      raw: "Tailscale CLI not found",
    };
  }
  try {
    const raw = execFileSync(cliPath, ["funnel", "status"], {
      encoding: "utf8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const funnelOn443 = /\(Funnel on\)/i.test(raw) && /https:\/\/[^/\s]+/i.test(raw);
    return {
      available: true,
      funnelOn443,
      publicUrl,
      raw: raw.trim(),
    };
  } catch (err) {
    return {
      available: false,
      funnelOn443: false,
      publicUrl,
      raw: (err as Error).message,
    };
  }
}

/**
 * Toggle Tailscale Funnel strictly on HTTPS port 443.
 * Never calls `tailscale funnel reset` so other tailnet-only rules stay intact.
 */
export type TailscaleFunnelToggleCode = "enabled" | "disabled" | "cli_missing" | "error";

export interface TailscaleFunnelToggleResult {
  ok: boolean;
  message: string;
  code?: TailscaleFunnelToggleCode;
  detail?: string;
}

export function setTailscaleFunnel443(
  enable: boolean,
  localPort: number
): TailscaleFunnelToggleResult {
  const cliPath = resolveTailscaleCli();
  if (!cliPath) {
    return {
      ok: false,
      code: "cli_missing",
      message: "未检测到 Tailscale CLI，请先安装并登录 Tailscale",
    };
  }
  try {
    if (enable) {
      execFileSync(
        cliPath,
        ["funnel", "--bg", "--https=443", `http://127.0.0.1:${localPort}`],
        {
          encoding: "utf8",
          timeout: 15000,
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      return { ok: true, code: "enabled", message: "已开启 Tailscale Funnel (443)" };
    }
    execFileSync(cliPath, ["funnel", "--https=443", "off"], {
      encoding: "utf8",
      timeout: 10000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, code: "disabled", message: "已关闭 Tailscale Funnel (443)" };
  } catch (err) {
    const detail = (err as Error).message;
    return { ok: false, code: "error", message: detail, detail };
  }
}

export type PublicProbeErrorCode =
  | "no_public_url"
  | "http_404"
  | "http_bad_gateway"
  | "http_other"
  | "timeout"
  | "tls"
  | "dns"
  | "refused"
  | "unknown"
  | "service_mismatch";

export interface PublicProbeResult {
  ok: boolean;
  url: string;
  status?: number;
  latencyMs: number;
  error?: string;
  /** Stable failure category so UI can render it in the active language. */
  errorCode?: PublicProbeErrorCode;
  /** Raw cause/message used as an interpolation detail in localized copy. */
  errorDetail?: string;
}

function formatProbeHttpError(status: number): { message: string; code: PublicProbeErrorCode; detail: string } {
  if (status === 404) {
    return {
      code: "http_404",
      detail: String(status),
      message: "公网返回 HTTP 404：Funnel 或反向代理可能转发到了错误端口，请核对本机监听端口是否一致。",
    };
  }
  if (status === 502 || status === 503 || status === 504) {
    return {
      code: "http_bad_gateway",
      detail: String(status),
      message: `公网返回 HTTP ${status}：公网入口未连接上本机回环服务（请确认未暂停公网接入，且 Funnel 443 或反代目标指向当前本机端口）。`,
    };
  }
  return {
    code: "http_other",
    detail: String(status),
    message: `公网返回 HTTP ${status}，请检查反向代理或 Tailscale Funnel 转发配置。`,
  };
}

function formatProbeFetchError(err: unknown): { message: string; code: PublicProbeErrorCode; detail: string } {
  const errObj = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const name = errObj?.name ?? "";
  const message = errObj?.message ?? String(err);
  const code = errObj?.cause?.code ?? "";
  const causeMsg = errObj?.cause?.message ?? "";
  const combined = `${name} ${code} ${message} ${causeMsg}`.toLowerCase();
  const detail = causeMsg || message;

  if (name === "TimeoutError" || name === "AbortError" || combined.includes("timed out")) {
    return {
      code: "timeout",
      detail,
      message: "请求公网地址超时（6 秒）：请确认已点击「开启 Funnel (443)」，首次开启 HTTPS 证书签发可能需要等待 30–60 秒；若使用网络代理，请检查是否拦截了 *.ts.net 域名。",
    };
  }
  if (combined.includes("cert") || combined.includes("tls") || combined.includes("ssl")) {
    return {
      code: "tls",
      detail,
      message: `HTTPS 证书校验失败（${detail}）：首次开启 Tailscale HTTPS/Funnel 证书通常需要 30–60 秒生效，请稍后重试并确认已在 Tailscale 后台开启 HTTPS Certificates。`,
    };
  }
  if (combined.includes("enotfound") || combined.includes("eai_again") || combined.includes("getaddrinfo")) {
    return {
      code: "dns",
      detail,
      message: `域名 DNS 解析失败（${detail}）：请确认 Tailscale 已在线且 MagicDNS 已启用，或检查自定义域名拼写与本地 DNS/代理配置。`,
    };
  }
  if (combined.includes("econnrefused") || combined.includes("econnreset")) {
    return {
      code: "refused",
      detail,
      message: `公网连接被拒绝或重置（${detail}）：请确认已开启 Funnel (443) 或反向代理服务正在运行，且本地防火墙未拦截。`,
    };
  }
  return {
    code: "unknown",
    detail,
    message: `公网探测失败（${detail}）：请检查 Tailscale Funnel 443 状态、网络代理或自定义域名配置。`,
  };
}

/**
 * Probe the configured public HTTPS origin `/health` endpoint from the local machine
 * to confirm end-to-end TLS & Funnel reachability before pasting into Gemini Web.
 */
export async function probePublicHealth(publicBaseUrl: string | null): Promise<PublicProbeResult> {
  if (!publicBaseUrl) {
    return {
      ok: false,
      url: "",
      latencyMs: 0,
      errorCode: "no_public_url",
      error: "尚未获取到公网域名，请先点击「重新检测域名」或切换「自定义域名」填写公网 HTTPS 地址。",
    };
  }
  const targetUrl = `${publicBaseUrl.replace(/\/+$/, "")}/health`;
  const started = Date.now();
  try {
    const res = await fetch(targetUrl, {
      method: "GET",
      signal: AbortSignal.timeout(6000),
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      const failure = formatProbeHttpError(res.status);
      return {
        ok: false,
        url: targetUrl,
        status: res.status,
        latencyMs,
        error: failure.message,
        errorCode: failure.code,
        errorDetail: failure.detail,
      };
    }
    const json = (await res.json()) as { service?: string };
    if (json.service !== SERVICE_NAME) {
      return {
        ok: false,
        url: targetUrl,
        status: res.status,
        latencyMs,
        error: "公网返回的服务标识不匹配（可能被其他本机服务占用 443 端口）",
        errorCode: "service_mismatch",
      };
    }
    return { ok: true, url: targetUrl, status: res.status, latencyMs };
  } catch (err) {
    const failure = formatProbeFetchError(err);
    return {
      ok: false,
      url: targetUrl,
      latencyMs: Date.now() - started,
      error: failure.message,
      errorCode: failure.code,
      errorDetail: failure.detail,
    };
  }
}
