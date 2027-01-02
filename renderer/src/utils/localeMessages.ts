import {
  translate,
  type ResolvedLocale,
  type TranslateFn,
  type TranslationKey,
} from "../../../src/core/i18n";
import { formatQuotaErrorText } from "../../../src/core/quota-error-text";
import type { PublicProbeResult, TailscaleDiagnostics, TailscaleIssueCode } from "../types";

const TAILSCALE_ISSUE_KEYS: Record<TailscaleIssueCode, TranslationKey> = {
  cli_missing: "dashboard.issue.cliMissing",
  offline: "dashboard.issue.offline",
  no_dns: "dashboard.issue.noDns",
  no_https: "dashboard.issue.noHttps",
  no_funnel_acl: "dashboard.issue.noFunnelAcl",
  status_error: "dashboard.issue.statusErrorNoDetail",
};

/** Render Tailscale diagnostics in the active language using stable issue codes. */
export function formatTailscaleIssues(
  diagnostics: Pick<TailscaleDiagnostics, "issueCodes" | "statusErrorDetail" | "issues">,
  t: TranslateFn
): string[] {
  const codes = diagnostics.issueCodes ?? [];
  if (codes.length === 0) return diagnostics.issues ?? [];
  const messages = codes.map((code) => {
    if (code === "status_error") {
      const detail = diagnostics.statusErrorDetail?.trim();
      return detail
        ? t("dashboard.issue.statusError", { detail })
        : t("dashboard.issue.statusErrorNoDetail");
    }
    return t(TAILSCALE_ISSUE_KEYS[code] ?? "dashboard.issue.statusErrorNoDetail");
  });
  return [...new Set(messages)];
}

/** Render a public probe failure in the active language from its error code. */
export function formatPublicProbeError(
  result: Pick<PublicProbeResult, "errorCode" | "errorDetail" | "error" | "status">,
  t: TranslateFn
): string {
  const detail = result.errorDetail ?? "";
  switch (result.errorCode) {
    case "no_public_url":
      return t("dashboard.probe.error.noPublicUrl");
    case "http_404":
      return t("dashboard.probe.error.http404");
    case "http_bad_gateway":
      return t("dashboard.probe.error.httpBadGateway", { status: result.status ?? detail });
    case "http_other":
      return t("dashboard.probe.error.httpOther", { status: result.status ?? detail });
    case "timeout":
      return t("dashboard.probe.error.timeout");
    case "tls":
      return t("dashboard.probe.error.tls", { detail });
    case "dns":
      return t("dashboard.probe.error.dns", { detail });
    case "refused":
      return t("dashboard.probe.error.refused", { detail });
    case "unknown":
      return t("dashboard.probe.error.unknown", { detail });
    case "service_mismatch":
      return t("dashboard.probe.error.serviceMismatch");
    default:
      return result.error ?? t("dashboard.probe.error.generic", { detail });
  }
}

/** Render quota errors in the active language; falls back to the stored message for raw failures. */
export function formatQuotaError(
  input: {
    errorCode?: string | null;
    errorDetail?: string | null;
    errorAttempts?: number | null;
    errorMessage?: string | null;
  },
  locale: ResolvedLocale,
  fallbackKey: Parameters<typeof formatQuotaErrorText>[2] = "quota.refreshFailed"
): string {
  return formatQuotaErrorText(input, locale, fallbackKey);
}

const LOCALIZED_ACTIVITY_SUMMARY_KEYS: readonly TranslationKey[] = [
  "approval.refusal.timeout.read",
  "approval.refusal.timeout.write",
  "approval.refusal.timeout.command",
  "approval.refusal.timeout.mcp_bridge",
  "approval.refusal.deny.read",
  "approval.refusal.deny.write",
  "approval.refusal.deny.command",
  "approval.refusal.deny.mcp_bridge",
  "approval.refusal.promptError",
  "approval.desktop.denied",
  "approval.desktop.timeout",
  "desktop.audit.unavailable",
  "desktop.audit.frozen",
  "desktop.audit.protected",
  "desktop.audit.changed",
  "desktop.audit.tool_disabled",
  "desktop.audit.revoked",
  "desktop.audit.expired",
  "desktop.audit.stopped",
  "desktop.capsule.stopped",
  "desktop.audit.disconnected",
  "desktop.audit.cancelled",
  "desktop.audit.failed",
  "desktop.audit.succeeded",
  "desktop.audit.denied",
];

const EXACT_SUMMARY_EN: Record<string, string> = {
  "桥接工具调用成功": "Bridged tool call succeeded",
  "桥接上游工具返回错误": "Upstream bridged tool returned an error",
  "当前中枢未挂载 MCP 桥接管理器": "MCP bridge manager is not attached to the hub",
  "命中敏感红线": "Matched sensitive path redline",
  "工作目录命中敏感红线": "Working directory matched sensitive path redline",
  "路径命中敏感红线规则": "Path matched sensitive redline rule",
  "路径命中红线规则": "Path matched sensitive redline rule",
  "禁止直接访问或授权磁盘根目录，请指定具体的项目或子目录。":
    "Direct access or granting of a disk root is forbidden; specify a project or subdirectory.",
  "请求未成功": "Request did not succeed",
  "工具已返回，但未报告权限判定": "Tool returned without reporting a permission decision",
  "项目上下文无效或已过期，请重新调用 load_project_context。":
    "Project context is invalid or expired; call load_project_context again.",
  "项目授权已失效，未转发请求，请重新加载项目上下文。":
    "Project authorization expired; request not forwarded. Reload project context.",
  "目录不存在": "Directory does not exist",
  "文件不存在": "File does not exist",
  "工作目录不存在": "Working directory does not exist",
  "目标路径不是普通文件": "Target path is not a regular file",
  "检测到二进制文件（含 NUL 字节），已拒绝读取":
    "Binary file detected (contains NUL bytes); read denied",
  "目标文件为二进制文件，拒绝修改": "Target file is binary; modification denied",
  "文件版本冲突（expectedSha256 与磁盘最新内容不一致），请先重新 read_file":
    "File version conflict (expectedSha256 does not match disk); call read_file again",
  "未产生任何修改；请在 newString 中提供改动后的内容":
    "No changes produced; provide updated content in newString",
};

function plural(count: number, singular: string, pluralWord: string): string {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

/**
 * Localize system-generated activity summaries for the active UI language without
 * mutating the persisted audit log (works for both historical and live entries).
 */
export function formatActivitySummary(summary: string, locale: ResolvedLocale): string {
  const trimmed = summary.trim();
  if (!trimmed) return summary;

  for (const key of LOCALIZED_ACTIVITY_SUMMARY_KEYS) {
    const zh = translate("zh-CN", key);
    const en = translate("en-US", key);
    if (trimmed === zh || trimmed === en) {
      return locale === "en-US" ? en : zh;
    }
  }

  if (locale !== "en-US") return summary;

  const exact = EXACT_SUMMARY_EN[trimmed];
  if (exact) return exact;

  let m: RegExpMatchArray | null;
  if ((m = trimmed.match(/^返回全局提示词、(\d+) 个已登记项目与 (\d+) 个已启用技能$/))) {
    return `Returned global prompt, ${plural(Number(m[1]), "registered project", "registered projects")}, and ${plural(Number(m[2]), "enabled skill", "enabled skills")}`;
  }
  if ((m = trimmed.match(/^加载项目上下文（含 (\d+) 个仓库规范文件、(\d+) 个已启用技能）$/))) {
    return `Loaded project context (${plural(Number(m[1]), "repo guide", "repo guides")}, ${plural(Number(m[2]), "enabled skill", "enabled skills")})`;
  }
  if ((m = trimmed.match(/^列出 (\d+) 项$/))) {
    return `Listed ${plural(Number(m[1]), "item", "items")}`;
  }
  if ((m = trimmed.match(/^读取第 (\d+)-(\d+)\/(\d+) 行$/))) {
    return `Read lines ${m[1]}-${m[2]} of ${m[3]}`;
  }
  if ((m = trimmed.match(/^模式 "(.+)" 命中 (\d+) 个文件（已达上限，结果已截断）$/))) {
    return `Pattern "${m[1]}" matched ${plural(Number(m[2]), "file", "files")} (limit reached, truncated)`;
  }
  if ((m = trimmed.match(/^模式 "(.+)" 命中 (\d+) 个文件$/))) {
    return `Pattern "${m[1]}" matched ${plural(Number(m[2]), "file", "files")}`;
  }
  if ((m = trimmed.match(/^搜索 "(.+)" 命中 (\d+) 处（已达上限，结果已截断）$/))) {
    return `Search "${m[1]}" matched ${plural(Number(m[2]), "occurrence", "occurrences")} (limit reached, truncated)`;
  }
  if ((m = trimmed.match(/^搜索 "(.+)" 命中 (\d+) 处$/))) {
    return `Search "${m[1]}" matched ${plural(Number(m[2]), "occurrence", "occurrences")}`;
  }
  if ((m = trimmed.match(/^写入成功 \(\+(\d+)\/-(\d+)\)$/))) {
    return `Write succeeded (+${m[1]}/-${m[2]})`;
  }
  if (
    (m = trimmed.match(
      /^局部替换 (\d+) 处（(精确匹配|忽略行尾空白匹配)，\+(\d+)\/-(\d+)）$/
    ))
  ) {
    const mode = m[2] === "精确匹配" ? "exact match" : "trailing-whitespace-tolerant";
    return `Replaced ${plural(Number(m[1]), "occurrence", "occurrences")} (${mode}, +${m[3]}/-${m[4]})`;
  }
  if ((m = trimmed.match(/^exit=([^\s]+) \((\d+)ms\)（(超时后被终止|连接中断后被终止)）$/))) {
    const note =
      m[3] === "超时后被终止" ? "terminated after timeout" : "terminated after disconnect";
    return `exit=${m[1]} (${m[2]}ms) (${note})`;
  }
  if ((m = trimmed.match(/^列出 (\d+) 个已启用技能（关键词：(.+)）$/))) {
    return `Listed ${plural(Number(m[1]), "enabled skill", "enabled skills")} (query: ${m[2]})`;
  }
  if ((m = trimmed.match(/^列出 (\d+) 个已启用技能$/))) {
    return `Listed ${plural(Number(m[1]), "enabled skill", "enabled skills")}`;
  }
  if (
    (m = trimmed.match(
      /^读取技能「(.+)」（(允许主动调用|仅手动调用)）(.+?) 第 (\d+)-(\d+)\/(\d+) 行$/
    ))
  ) {
    const mode = m[2] === "允许主动调用" ? "auto-invocable" : "manual only";
    const part = m[3] === "正文" ? "body" : m[3];
    return `Read skill "${m[1]}" (${mode}) ${part} lines ${m[4]}-${m[5]}/${m[6]}`;
  }
  if ((m = trimmed.match(/^列出 (\d+) 个桥接工具$/))) {
    return `Listed ${plural(Number(m[1]), "bridged tool", "bridged tools")}`;
  }
  if ((m = trimmed.match(/^桥接服务不存在：(.+)$/))) {
    return `Bridge server not found: ${m[1]}`;
  }
  if ((m = trimmed.match(/^桥接服务「(.+)」未启用，拒绝调用$/))) {
    return `Bridge server "${m[1]}" is disabled; call denied`;
  }
  if ((m = trimmed.match(/^桥接服务「(.+)」已禁用工具「(.+)」$/))) {
    return translate(locale, "bridge.disabledTools.blocked", { server: m[1], tool: m[2] });
  }
  if (
    trimmed === translate("zh-CN", "bridge.desktop.unavailable") ||
    trimmed === "桌面操控审批与窗口防护尚未接入，已拦截调用"
  ) {
    return translate(locale, "bridge.desktop.unavailable");
  }
  if ((m = trimmed.match(/^系统受保护目录不可访问：(.+)$/))) {
    return `Protected system directory is not accessible: ${m[1]}`;
  }
  if ((m = trimmed.match(/^敏感凭据目录受内置红线保护：(.+)$/))) {
    return `Sensitive credential directory is protected by a built-in redline: ${m[1]}`;
  }
  if ((m = trimmed.match(/^敏感文件或目录受内置红线保护：(.+)$/))) {
    return `Sensitive file or directory is protected by a built-in redline: ${m[1]}`;
  }
  if ((m = trimmed.match(/^路径命中自定义敏感屏蔽规则（(.+)）：(.+)$/))) {
    return `Path matched custom sensitive block pattern (${m[1]}): ${m[2]}`;
  }
  if ((m = trimmed.match(/^项目「(.+)」已在桌面中枢设为「禁止(读取|写入|执行命令)」$/))) {
    const op = m[2] === "读取" ? "reads" : m[2] === "写入" ? "writes" : "commands";
    return `Project "${m[1]}" is set to deny ${op} in the desktop hub`;
  }
  if ((m = trimmed.match(/^技能「(.+)」当前处于停用状态，请先在桌面技能库开启后再读取。$/))) {
    return `Skill "${m[1]}" is disabled; enable it in Skill Library before reading.`;
  }
  if (
    (m = trimmed.match(
      /^未找到可读取的技能「(.+)」，请先在桌面技能库开启对应技能或调用 list_skills 查看可主动发现的技能。$/
    ))
  ) {
    return `Readable skill "${m[1]}" not found; enable it in Skill Library or call list_skills.`;
  }

  return summary;
}

/** Localize system truncation/placeholder markers inside recorded activity targets. */
export function formatActivityTarget(target: string, locale: ResolvedLocale): string {
  if (locale !== "en-US") return target;
  if (target === "(未记录目标)") return "(unrecorded target)";
  return target
    .replace(/ …（已截断，共 (\d+) 字符）$/, " … (truncated, $1 chars total)")
    .replace(/ …（已截断）$/, " … (truncated)");
}
