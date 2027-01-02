import type { ActivityEntry } from "./projects.js";
import type { ResolvedLocale } from "./i18n.js";

/**
 * 单次活动的只读判定回放（纯函数、零 IO、零运行时依赖、不读系统时钟）。
 *
 * 边界原则：
 * - 只接收单条历史 `ActivityEntry` 与可选显示语言 `locale`（编译后零 import，`import type` 在编译期擦除），
 *   不接受 ProjectStore、当前权限/授权列表、当前配置或任何回调，从函数签名上杜绝按当前权限倒推历史。
 * - `buildActivityReplay.length` 保持为 1（`locale` 使用默认值参数，不计入形式参数个数）。
 * - 所有时间只取自 `entry.timestamp`、`entry.waitMs`、`entry.durationMs`、`decision` 等历史字段；
 *   总 `durationMs` 只在顶层返回，绝不拆分到任何单步模型。
 * - 网页内部步骤恒为 `unknown`；缺失 `execution` 的历史记录执行环节恒为 `unknown`；桌面浮窗只有在
 *   证据充分（有正数等待或浮窗快照证明发生过，或明确免审/前置拦截来源且 `waitMs === 0`）时才下结论，
 *   其余一律标 `unknown`，绝不默认标 `skipped`。
 * - 不重新执行任何工具、不读取目标文件补预览、不修改授权、不写活动日志、不申请权限。
 */

export type ReplayStepId =
  | "web_request"
  | "reach_hub"
  | "entry_check"
  | "permission_decision"
  | "desktop_prompt"
  | "tool_execution"
  | "response_return";

export type ReplayStepStatus = "passed" | "skipped" | "rejected" | "failed" | "unknown";

export interface ReplayStep {
  id: ReplayStepId;
  order: number;
  title: string;
  status: ReplayStepStatus;
  statusLabel: string;
  basisLabel: string;
  detail: string;
  evidenceFields: string[];
  unknownNotes: string[];
  /** 仅 desktop_prompt 步骤携带的记录浮窗等待毫秒数（其他步骤不设该字段）。 */
  promptWaitMs?: number;
  /** 仅 desktop_prompt 步骤携带：当时浮窗展示的选项标签快照（已脱敏）。 */
  promptOptionLabels?: string[];
}

export interface ActivityReplay {
  activityId: string;
  recordedAt: number;
  tool: string;
  operationType: ActivityEntry["operationType"];
  target: string;
  projectName?: string;
  originalStatus: ActivityEntry["status"];
  approvalSource: string;
  verdictTitle: string;
  legacySimplified: boolean;
  hasDecision: boolean;
  hasExecutionField: boolean;
  totalDurationMs: number | null;
  promptWaitMs: number | null;
  argsPreview?: string;
  responsePreview?: string;
  responseTruncated?: boolean;
  responseChars?: number;
  hasAnyPreview: boolean;
  steps: ReplayStep[];
  principleNote: string;
}

const MASK = "••••••••";
const MAX_REPLAY_TEXT_CHARS = 8_192;

export const REPLAY_PRINCIPLE_NOTE =
  "本回放只读取这一条活动记录当时保存的字段：不读取当前权限或目录授权，不重新执行工具，不重新申请审批，也不写入任何文件。网页内部步骤与无记录字段一律标未知；与「学习与指南」的一般流程图互为补充，不能相互替代。";

const REPLAY_PRINCIPLE_NOTE_EN =
  "This replay reads only the fields saved in this single activity record: it does not inspect current permissions or directory grants, re-run tools, request new approvals, or write any file. Browser-side steps and unrecorded fields are always marked unknown; it complements, and cannot replace, the general diagram in Learning & Guide.";

const NO_PREVIEW_NOTE_ZH =
  "该条记录没有保存参数或返回内容预览（可能因记录时关闭了内容预览开关、预览为空或请求在返回前结束），回放不会读取磁盘或重新执行来补内容";
const NO_PREVIEW_NOTE_EN =
  "This record saved no argument or response preview (preview recording may have been off, empty, or the request ended before returning). Replay does not read disk or re-run the tool to fill it in";

const RESPONSE_UNKNOWN_NOTE_ZH =
  "Google 网页是否实际收到该返回、模型是否阅读或遵循了内容属于网页侧内部过程，本机无法观测（未知）";
const RESPONSE_UNKNOWN_NOTE_EN =
  "Whether the Google web page actually received the response and whether the model read or followed it happen inside the web client and cannot be observed locally (unknown)";

/** JSON/键值对中的敏感字段名（不区分大小写；前置边界防止把 access_token 拆成 token 误配或漏配）。 */
const SENSITIVE_KV_PATTERN =
  /(^|[^A-Za-z0-9_])(["']?)((?:password|passwd|access_token|refresh_token|id_token|api_key|apikey|client_secret|project_context|pairingcode|admintoken|privatekey|secret|authorization|cookie|set-cookie|projectcontext|token))(\2\s*[:=]\s*)(?:"([^"]*)"|'([^']*)'|([^\s,;}\])"'&?]+))/gi;

/**
 * 回放展示文本的二次凭据脱敏：只处理字符串，不访问外部模块。
 * 保留字段名与 JSON/键值结构，仅把值替换为 `••••••••`；对超长文本限制在 8 KB 并标注截断。
 */
export function redactReplayText(text: string, locale: ResolvedLocale = "zh-CN"): string {
  if (typeof text !== "string") return "";
  let out = text.replace(SENSITIVE_KV_PATTERN, (_match, prefix: string, quote: string, key: string, sep: string, dq?: string, sq?: string) => {
    const valueQuote = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
    return `${prefix}${quote}${key}${sep}${valueQuote}${MASK}${valueQuote}`;
  });
  out = out.replace(/([?&](?:access_token|refresh_token|token|code|key))=[^&#\s]{4,}/gi, "$1=" + MASK);
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer " + MASK);
  out = out.replace(/gwm_local_[A-Za-z0-9_-]+/g, "gwm_local_" + MASK);
  out = out.replace(/sk-[A-Za-z0-9_-]{16,}/g, "sk-" + MASK);
  out = out.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, MASK);

  if (out.length > MAX_REPLAY_TEXT_CHARS) {
    let end = MAX_REPLAY_TEXT_CHARS;
    const lastCode = out.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
    const suffix =
      locale === "en-US"
        ? `\n… (replay display truncated; original length ${text.length} chars)`
        : `\n…（回放展示已截断，原文共 ${text.length} 字符）`;
    return `${out.slice(0, end)}${suffix}`;
  }
  return out;
}

/** 策略/配置与既有授权免弹窗放行来源：只有同时满足 `waitMs === 0` 才据此标浮窗跳过。 */
const EXEMPT_OR_CACHE_SOURCES = new Set([
  "project_read_auto",
  "project_write_auto",
  "mcp_bridge_auto",
  "mcp_bridge_read_auto",
  "mcp_bridge_session",
  "desktop_control_timed",
  "desktop_observe_session",
  "skill_whitelist",
  "skill_manual",
  "global_context",
  "command_output",
  "bridge_catalog",
  "project_read_session",
  "directory_read_forever",
  "directory_read_session",
  "directory_session",
  "write_30m_cached",
  "cached",
]);

/** 前置门禁/策略直接拦截来源：只有同时满足 `waitMs === 0` 才据此标浮窗跳过。 */
const PRE_DENY_NO_PROMPT_SOURCES = new Set([
  "redline",
  "redline_custom",
  "project_policy",
  "mcp_bridge_disabled",
  "mcp_bridge_tool_blocked",
  "desktop_unavailable",
  "desktop_frozen",
  "desktop_protected",
  "desktop_changed",
  "desktop_tool_disabled",
  "desktop_revoked",
  "desktop_expired",
  "desktop_stopped",
  "desktop_disconnected",
  "desktop_cancelled",
  "skill_disabled",
]);

const REDLINE_SOURCES = new Set(["redline", "redline_custom"]);
const USER_ALLOW_SOURCES = new Set([
  "allow_once", "allow_session", "allow_forever", "allow_write_30m",
  "allow_desktop_control_timed", "allow_desktop_observe_session",
]);
const USER_DENY_OR_PROMPT_OUTCOME_SOURCES = new Set(["deny", "timeout", "prompt_error"]);

const SOURCE_LABELS_ZH: Record<string, string> = {
  desktop_control_timed: "命中临时操控许可",
  desktop_observe_session: "命中本次会话观察授权",
  allow_desktop_control_timed: "在审批窗签发临时操控许可",
  allow_desktop_observe_session: "在审批窗开启本次会话观察",
  desktop_unavailable: "安全窗口探测未就绪",
  desktop_frozen: "审批窗可见，桌面调用已暂停",
  desktop_protected: "目标窗口受保护",
  desktop_changed: "桌面服务配置或授权已变更",
  desktop_tool_disabled: "桌面工具已禁用",
  desktop_revoked: "桌面许可已撤销或被替换",
  desktop_expired: "临时操控许可已到期",
  desktop_stopped: "桌面操控已停止",
  desktop_disconnected: "发起调用的连接或项目授权已失效",
  desktop_cancelled: "桌面调用已取消",
  project_read_auto: "项目读取策略为自动允许",
  project_write_auto: "项目已开启免确认写入",
  mcp_bridge_auto: "桥接服务全自动放行",
  mcp_bridge_read_auto: "桥接只读工具免弹窗放行",
  mcp_bridge_session: "桥接工具本次会话已放行",
  skill_whitelist: "技能已开启（允许模型主动调用）",
  skill_manual: "技能已开启（仅手动调用）",
  global_context: "全局提示词，无需审批",
  command_output: "读取本服务保存的命令输出日志",
  bridge_catalog: "列出桥接工具清单，无需审批",
  project_read_session: "项目本次会话已放行读取",
  directory_read_forever: "长期授权目录，免弹窗",
  directory_read_session: "本次会话已授权该目录",
  directory_session: "本次会话已授权该目录（旧代号）",
  write_30m_cached: "限时免确认写入有效期内",
  cached: "目录已授权，免弹窗（旧版缓存代号）",
  allow_once: "弹窗中仅本次允许",
  allow_session: "弹窗中本次会话允许",
  allow_forever: "弹窗中记住此目录",
  allow_write_30m: "弹窗中允许限时免确认写入",
  deny: "弹窗中已拒绝",
  timeout: "弹窗倒计时超时",
  prompt_error: "审批弹窗未返回有效决定",
  redline: "命中内置敏感红线",
  redline_custom: "命中自定义敏感屏蔽规则",
  project_policy: "项目权限为禁止",
  mcp_bridge_disabled: "桥接服务未启用",
  mcp_bridge_tool_blocked: "桥接工具调用已拦截",
  skill_disabled: "技能已停用",
  not_decided: "未进入权限判定",
};

const SOURCE_LABELS_EN: Record<string, string> = {
  desktop_control_timed: "Timed desktop control grant",
  desktop_observe_session: "Session observation permission",
  allow_desktop_control_timed: "Timed desktop control grant issued in the popup",
  allow_desktop_observe_session: "Session observation enabled in the popup",
  desktop_unavailable: "Window inspection unavailable",
  desktop_frozen: "Desktop calls paused while the approval window is visible",
  desktop_protected: "Target window is protected",
  desktop_changed: "Desktop service configuration or permission changed",
  desktop_tool_disabled: "Desktop tool is disabled",
  desktop_revoked: "Desktop permission was revoked or replaced",
  desktop_expired: "Timed desktop control grant expired",
  desktop_stopped: "Desktop control was stopped",
  desktop_disconnected: "Calling connection or project permission is no longer valid",
  desktop_cancelled: "Desktop call was cancelled",
  project_read_auto: "Project read policy set to allow without prompt",
  project_write_auto: "Project auto-allow writes enabled",
  mcp_bridge_auto: "Bridge server full-auto allow",
  mcp_bridge_read_auto: "Bridge read-only tool allowed without prompt",
  mcp_bridge_session: "Bridge tool allowed for this session",
  skill_whitelist: "Skill enabled (model-invocable)",
  skill_manual: "Skill enabled (manual only)",
  global_context: "Global prompt, no approval required",
  command_output: "Reading saved command output log",
  bridge_catalog: "Listing bridge tool catalog, no approval required",
  project_read_session: "Project reads allowed for this session",
  directory_read_forever: "Remembered directory grant, no prompt",
  directory_read_session: "Directory allowed for this session",
  directory_session: "Directory allowed for this session (legacy code)",
  write_30m_cached: "Within temporary write grant window",
  cached: "Directory granted, no prompt (legacy cache code)",
  allow_once: "Allowed once in popup",
  allow_session: "Allowed for this session in popup",
  allow_forever: "Remembered directory in popup",
  allow_write_30m: "Temporary write allowed in popup",
  deny: "Denied in popup",
  timeout: "Popup countdown timed out",
  prompt_error: "Approval popup returned no valid decision",
  redline: "Matched built-in sensitive redline",
  redline_custom: "Matched custom sensitive redline",
  project_policy: "Blocked by project policy",
  mcp_bridge_disabled: "Bridge server disabled",
  mcp_bridge_tool_blocked: "Bridge tool call blocked",
  skill_disabled: "Skill disabled",
  not_decided: "Did not enter permission decision",
};

const OPERATION_NOUN_ZH: Record<ActivityEntry["operationType"], string> = {
  read: "读取",
  write: "写入",
  command: "命令执行",
  context: "上下文加载",
  skill: "技能读取",
  mcp_bridge: "桥接调用",
  unknown: "操作",
};

const OPERATION_NOUN_EN: Record<ActivityEntry["operationType"], string> = {
  read: "Read",
  write: "Write",
  command: "Command",
  context: "Context load",
  skill: "Skill read",
  mcp_bridge: "Bridge call",
  unknown: "Operation",
};

const LEGACY_STATUS_LABEL_ZH: Record<ActivityEntry["status"], string> = {
  allowed: "放行",
  denied: "已拒绝",
  blocked: "已拦截",
  error: "出错",
};

const LEGACY_STATUS_LABEL_EN: Record<ActivityEntry["status"], string> = {
  allowed: "allowed",
  denied: "denied",
  blocked: "blocked",
  error: "error",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function sourceLabelOf(source: string, locale: ResolvedLocale): string {
  const isEn = locale === "en-US";
  if (!source) return isEn ? "(unrecorded source)" : "（未记录来源）";
  const table = isEn ? SOURCE_LABELS_EN : SOURCE_LABELS_ZH;
  return table[source] ?? source;
}

/** 本地年月日时分秒补零格式化（只读入参时间戳，不读系统时钟；非法时间戳提示随语言输出）。 */
function formatRecordedAt(ts: number, locale: ResolvedLocale): string {
  if (!Number.isFinite(ts)) return locale === "en-US" ? "(invalid timestamp)" : "（时间戳无效）";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 白名单键名过滤后的关键指标摘要，防止异常键名污染界面；值统一二次脱敏并限长。 */
function metricsSuffix(metrics: ActivityEntry["metrics"], locale: ResolvedLocale): string {
  if (!isPlainObject(metrics)) return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(metrics)) {
    if (parts.length >= 6) break;
    if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) {
      parts.push(`${key}=${value}`);
    } else if (typeof value === "string") {
      parts.push(`${key}=${redactReplayText(value, locale).slice(0, 80)}`);
    }
  }
  if (parts.length === 0) return "";
  return locale === "en-US"
    ? ` Key metrics: ${parts.join(", ")}.`
    : ` 关键指标：${parts.join("、")}。`;
}

function permissionAllowedEvidence(entry: ActivityEntry, source: string): boolean {
  if (entry.decision?.verdict === "allowed") return true;
  if (entry.status === "denied" || entry.status === "blocked" || entry.decision?.verdict === "denied") return false;
  if (entry.decision === undefined && (EXEMPT_OR_CACHE_SOURCES.has(source) || USER_ALLOW_SOURCES.has(source))) {
    return true;
  }
  return entry.decision === undefined && entry.status === "allowed" && !REDLINE_SOURCES.has(source);
}

function permissionDeniedEvidence(entry: ActivityEntry): boolean {
  return entry.decision?.verdict === "denied" || entry.status === "denied" || entry.status === "blocked";
}

function buildEntryCheckStep(
  entry: ActivityEntry,
  source: string,
  promptWaitMs: number | null,
  locale: ResolvedLocale
): ReplayStep {
  const isEn = locale === "en-US";
  const summary = redactReplayText(typeof entry.summary === "string" ? entry.summary : "", locale);
  const noSummary = isEn ? "(no summary recorded)" : "（未记录说明）";
  const base = {
    id: "entry_check" as const,
    order: 3,
    title: isEn ? "Entry Validation & Redline Gate" : "入口参数校验与红线前置门禁",
  };

  if (source === "not_decided") {
    return {
      ...base,
      status: "failed",
      statusLabel: isEn ? "Failure · Did not reach permission gate" : "失败点 · 未进入权限裁决",
      basisLabel: isEn ? 'Evidence field: approvalSource = "not_decided"' : '依据字段：approvalSource = "not_decided"',
      detail: isEn
        ? `The request ended before entering permission evaluation (invalid arguments/target, missing directory/bridge/skill, or early return): ${summary || noSummary}`
        : `请求在进入权限判定前结束（可能为参数或目标校验未通过、目录或桥接服务/技能未找到，或工具未走标准判定记录即返回等）：${summary || noSummary}`,
      evidenceFields: ["approvalSource", "status", "summary", "execution"],
      unknownNotes: [
        isEn
          ? "No fine-grained validation error code was recorded; details are limited to the summary text."
          : "记录未提供细分的入口校验错误码，具体校验子项以记录说明文本为限",
      ],
    };
  }

  if (REDLINE_SOURCES.has(source)) {
    const kindText = isEn
      ? source === "redline"
        ? "built-in sensitive redline"
        : "custom sensitive redline"
      : source === "redline"
        ? "内置敏感红线"
        : "自定义敏感屏蔽规则";
    const zeroWaitNote =
      promptWaitMs === 0
        ? isEn
          ? "; recorded popup wait is 0 ms, confirming no desktop popup was shown"
          : "；记录的浮窗等待为 0 ms，佐证未弹出桌面审批浮窗"
        : "";
    return {
      ...base,
      status: "rejected",
      statusLabel: isEn ? "Blocked · Redline matched" : "拦截点 · 命中红线",
      basisLabel: isEn
        ? `Evidence field: approvalSource = "${source}" (${kindText})`
        : `依据字段：approvalSource = "${source}"（${kindText}）`,
      detail: isEn
        ? `Matched ${kindText} and blocked before regular grant matching or popup: ${summary || noSummary}${zeroWaitNote}.`
        : `命中${kindText}，在常规授权匹配与弹窗之前直接拦截：${summary || noSummary}${zeroWaitNote}。`,
      evidenceFields: ["approvalSource", "status", "summary", "waitMs", "decision.verdict"],
      unknownNotes: [],
    };
  }

  if (source !== "") {
    const preDenyNote = PRE_DENY_NO_PROMPT_SOURCES.has(source)
      ? isEn
        ? "; this source is a policy pre-denial (not a redline or not_decided), see the next step for the refusal reason"
        : "；该来源属于前置策略拦截（未命中红线、未被 not_decided 终止），拒绝原因见下一步权限裁决"
      : "";
    return {
      ...base,
      status: "passed",
      statusLabel: isEn ? "Passed (not blocked early)" : "已经过（未被前置拦截）",
      basisLabel: isEn ? `Evidence field: approvalSource = "${source}"` : `依据字段：approvalSource = "${source}"`,
      detail: isEn
        ? `Recorded decision source "${sourceLabelOf(source, locale)}" (${source}) confirms the request was neither ended by not_decided nor blocked by a redline gate${preDenyNote}.`
        : `记录带有明确的裁决来源代号「${sourceLabelOf(source, locale)}」（${source}），可确认未被 not_decided 入口终止，也未被红线前置门禁拦截${preDenyNote}。`,
      evidenceFields: ["approvalSource"],
      unknownNotes: [
        isEn
          ? "Individual entry-validation checks did not record separate durations."
          : "入口内部各参数检查子步骤未单独记录耗时，本步不估算耗时",
      ],
    };
  }

  return {
    ...base,
    status: "unknown",
    statusLabel: isEn ? "Unknown" : "未知",
    basisLabel: isEn ? "Missing valid approvalSource field" : "历史记录缺少有效的 approvalSource 字段",
    detail: isEn
      ? "The record lacks a valid approvalSource field (missing or empty), so entry-gate outcome cannot be determined and subsequent permission/popup steps are treated as insufficient evidence."
      : "记录缺少有效的 approvalSource 字段（缺失或为空字符串），无法判定入口门禁是否通过，后续权限裁决与桌面浮窗环节亦按证据不足处理。",
    evidenceFields: ["approvalSource"],
    unknownNotes: [
      isEn
        ? "Missing valid approvalSource; entry gate and block position cannot be confirmed."
        : "缺少有效 approvalSource，入口门禁与拦截位置均无法确认",
    ],
  };
}

function buildPermissionDecisionStep(
  entry: ActivityEntry,
  source: string,
  locale: ResolvedLocale
): ReplayStep {
  const isEn = locale === "en-US";
  const base = {
    id: "permission_decision" as const,
    order: 4,
    title: isEn ? "Permission Decision (Policies & Grants)" : "权限裁决（策略与授权匹配）",
  };
  const decision = isPlainObject(entry.decision) ? entry.decision : undefined;
  const verdict = decision?.verdict === "allowed" || decision?.verdict === "denied" ? decision.verdict : undefined;
  const hasAnyDecisionObject = entry.decision !== undefined && entry.decision !== null;

  if (source === "not_decided") {
    if (hasAnyDecisionObject) {
      return {
        ...base,
        status: "unknown",
        statusLabel: isEn ? "Unknown · Conflicting record fields" : "未知 · 字段记录矛盾",
        basisLabel: isEn ? "approvalSource conflicts with decision" : "approvalSource 与 decision 字段互相矛盾",
        detail: isEn
          ? `approvalSource is not_decided (meaning it should have ended before permission evaluation), yet a decision object is present (verdict=${String(verdict ?? "unknown")}).`
          : `记录 approvalSource 为 not_decided（按来源应在权限判定前结束），但同时存在 decision 对象（verdict=${String(verdict ?? "未知")}），无法确定当时实际权限裁决结论。`,
        evidenceFields: ["approvalSource", "decision"],
        unknownNotes: [
          isEn
            ? 'approvalSource = "not_decided" coexists with decision; treating as a conflicting record without guessing.'
            : 'approvalSource = "not_decided" 与 decision 字段同时存在，属于记录矛盾，不作单一推断',
        ],
      };
    }
    return {
      ...base,
      status: "skipped",
      statusLabel: isEn ? "Skipped (not reached)" : "跳过（未进入权限判定）",
      basisLabel: isEn ? 'Evidence field: approvalSource = "not_decided"' : '依据字段：approvalSource = "not_decided"',
      detail: isEn
        ? "approvalSource is not_decided, so the request ended before permission evaluation; saved project policies or directory grants cannot be inferred from this record."
        : "记录 approvalSource 为 not_decided，请求在权限裁决前结束；不能据此推断当时项目策略或目录授权是什么。",
      evidenceFields: ["approvalSource"],
      unknownNotes: [
        isEn
          ? "Policies and directory grants active at that time were not stored here; replay never infers from current permissions."
          : "当时的项目权限策略与目录授权不在该记录中，回放不按当前权限倒推",
      ],
    };
  }

  if (source === "") {
    return {
      ...base,
      status: "unknown",
      statusLabel: isEn ? "Unknown" : "未知",
      basisLabel: isEn ? "Missing valid approvalSource" : "缺少有效 approvalSource，无法归属裁决来源",
      detail: isEn
        ? `The record lacks a valid approvalSource field, so the decision source cannot be attributed${verdict ? ` (decision.verdict = ${verdict} exists, but source code is missing)` : " (no valid decision.verdict either)"}.`
        : `记录缺少有效的 approvalSource 字段，无法按历史来源归属权限裁决${verdict ? `（虽有 decision.verdict = ${verdict}，但来源代号缺失）` : "（亦无有效 decision.verdict）"}。`,
      evidenceFields: ["approvalSource", ...(verdict ? ["decision.verdict"] : [])],
      unknownNotes: [
        isEn
          ? "approvalSource is missing or empty; insufficient permission evidence."
          : "approvalSource 缺失或为空字符串，权限裁决依据不足",
      ],
    };
  }

  if (decision && verdict) {
    const effectKind =
      isPlainObject(decision.effect) && typeof decision.effect.kind === "string"
        ? decision.effect.kind
        : undefined;
    const evidenceFields = [
      "approvalSource",
      "decision.verdict",
      ...(effectKind ? ["decision.effect"] : []),
      ...(decision.issued ? ["decision.issued"] : []),
    ];
    const basisLabel = isEn
      ? `Evidence fields: approvalSource = "${source}", decision.verdict = "${verdict}"` +
        (effectKind ? `, decision.effect.kind = "${effectKind}"` : " (decision.effect not recorded)") +
        (decision.issued ? ", includes newly issued decision.issued" : "")
      : `依据字段：approvalSource = "${source}"、decision.verdict = "${verdict}"` +
        (effectKind ? `、decision.effect.kind = "${effectKind}"` : "（未记录 decision.effect）") +
        (decision.issued ? "、含本次新签发授权 decision.issued" : "");

    if (REDLINE_SOURCES.has(source) && verdict === "denied") {
      return {
        ...base,
        status: "skipped",
        statusLabel: isEn ? "Skipped · Blocked by redline gate" : "跳过 · 前置红线已拦截",
        basisLabel: isEn
          ? 'Evidence: redline approvalSource; decision.verdict = "denied" records the pre-gate block'
          : '依据字段：approvalSource 为红线来源，decision.verdict = "denied" 属前置拦截兜底记录',
        detail: isEn
          ? "Blocked by the redline gate before regular grant matching (decision.verdict = denied). This step being skipped does not mean allowed; see the previous redline step."
          : "红线在前置门禁阶段已拦截（decision.verdict 为 denied），未进入常规授权匹配流程；本步跳过并非放行，拒绝定位见上一步红线门禁。",
        evidenceFields,
        unknownNotes: [],
      };
    }

    if (verdict === "allowed") {
      const unknownNotes: string[] = [];
      if (!effectKind && !EXEMPT_OR_CACHE_SOURCES.has(source)) {
        unknownNotes.push(
          isEn
            ? "No decision.effect coverage object was stored; scope details are limited to the summary and decision source."
            : "记录未保存 decision.effect 覆盖范围对象，放行覆盖范围细节以说明文本与判定来源为限"
        );
      }
      if (REDLINE_SOURCES.has(source)) {
        unknownNotes.push(
          isEn
            ? "approvalSource points to a redline while decision.verdict is allowed; unexpected combination, inspect the raw record."
            : "approvalSource 为红线来源但 decision.verdict 为 allowed，字段组合异常，请结合原始记录核对"
        );
      }
      return {
        ...base,
        status: "passed",
        statusLabel: isEn ? "Allowed" : "已放行",
        basisLabel,
        detail: isEn
          ? "Permission decision allowed the call; the basis, scope, and validity use the exact same explanation function as Activity Details."
          : "权限裁决已放行；本次放行依据、作用范围与有效期与活动详情「判定说明」使用同一函数与同一文字（见下方「放行依据」）。",
        evidenceFields,
        unknownNotes,
      };
    }

    const deniedDetail = isEn
      ? source === "prompt_error"
        ? "Denied (decision.verdict = denied): the approval popup failed or returned no valid decision, so it was treated as denied (not a manual click or timeout)."
        : source === "timeout"
          ? "Denied (decision.verdict = denied): the desktop approval popup countdown timed out."
          : PRE_DENY_NO_PROMPT_SOURCES.has(source)
            ? "Denied directly by policy/settings (decision.verdict = denied) without opening a desktop popup."
            : "Denied (decision.verdict = denied); this operation was not allowed locally."
      : source === "prompt_error"
        ? "权限裁决结论为拒绝（decision.verdict = denied）：本次为弹窗异常或未返回有效决定而按拒绝处理，非人工主动点击拒绝，也非倒计时超时。"
        : source === "timeout"
          ? "权限裁决结论为拒绝（decision.verdict = denied）：本次为桌面浮窗倒计时超时自动拒绝。"
          : PRE_DENY_NO_PROMPT_SOURCES.has(source)
            ? "权限/项目策略直接给出拒绝结论（decision.verdict = denied），未进入桌面审批浮窗。"
            : "权限裁决结论为拒绝（decision.verdict = denied），本次操作未获本机放行。";
    return {
      ...base,
      status: "rejected",
      statusLabel: isEn ? "Denied" : "已拒绝",
      basisLabel,
      detail: deniedDetail,
      evidenceFields,
      unknownNotes: [],
    };
  }

  const malformedNote = isEn
    ? hasAnyDecisionObject
      ? ["decision exists, but verdict is not allowed/denied; treated as missing valid decision details"]
      : ["Legacy record lacks decision and decision.effect coverage/expiry details"]
    : hasAnyDecisionObject
      ? ["decision 字段存在但 verdict 不是 allowed/denied，按缺失有效裁决详情处理"]
      : ["旧记录未保存 decision 对象与 decision.effect 覆盖范围/有效期详情"];

  switch (entry.status) {
    case "blocked":
      if (REDLINE_SOURCES.has(source)) {
        return {
          ...base,
          status: "skipped",
          statusLabel: isEn ? "Skipped · Blocked by redline gate" : "跳过 · 前置红线已拦截",
          basisLabel: isEn
            ? 'Evidence: status = "blocked", redline approvalSource (no decision object)'
            : '依据字段：status = "blocked"、红线 approvalSource（无 decision）',
          detail: isEn
            ? "Blocked at the redline gate (legacy record has status: blocked and redline source only) without reaching regular grant matching."
            : "红线在前置门禁阶段已拦截（旧记录仅有 status: blocked 与红线来源代号），未进入常规授权裁决；拒绝定位见上一步。",
          evidenceFields: ["status", "approvalSource"],
          unknownNotes: malformedNote,
        };
      }
      return {
        ...base,
        status: "rejected",
        statusLabel: isEn ? "Denied" : "已拒绝",
        basisLabel: isEn
          ? 'Evidence: status = "blocked", approvalSource (legacy record without decision)'
          : '依据字段：status = "blocked"、approvalSource（旧记录无 decision）',
        detail: isEn
          ? `Legacy record has status: blocked and approvalSource (${sourceLabelOf(source, locale)}); policy and scope details were not stored.`
          : `旧版记录仅有 status: blocked 与 approvalSource（${sourceLabelOf(source, locale)}），未保存 decision 详情，具体策略/范围字段未知。`,
        evidenceFields: ["status", "approvalSource"],
        unknownNotes: malformedNote,
      };
    case "denied":
      return {
        ...base,
        status: "rejected",
        statusLabel: isEn ? "Denied" : "已拒绝",
        basisLabel: isEn ? 'Evidence: status = "denied" (no decision object)' : '依据字段：status = "denied"（旧记录无 decision）',
        detail: isEn
          ? `Legacy record has status: denied with no decision or prompt option snapshot; details are limited to approvalSource (${sourceLabelOf(source, locale)}) and summary.`
          : `旧版记录 status 为拒绝（denied），未保存 decision 对象与浮窗选项快照，拒绝细节以 approvalSource（${sourceLabelOf(source, locale)}）与 summary 为限。`,
        evidenceFields: ["status", "approvalSource", "summary"],
        unknownNotes: [
          isEn
            ? "No decision object or popup option snapshot stored; details are limited to approvalSource and summary."
            : "未保存 decision 对象与浮窗选项快照，拒绝细节以 approvalSource 与 summary 为限",
        ],
      };
    case "allowed":
      return {
        ...base,
        status: "passed",
        statusLabel: isEn ? "Allowed (no scope details)" : "已放行（旧记录无范围详情）",
        basisLabel: isEn ? 'Evidence: status = "allowed" (no decision object)' : '依据字段：status = "allowed"（旧记录无 decision）',
        detail: isEn
          ? `Legacy record has status: allowed without decision.effect coverage/expiry details; recorded source was "${sourceLabelOf(source, locale)}".`
          : `旧版记录 status 为放行，但未保存 decision 对象与 decision.effect 覆盖范围与有效期对象，放行覆盖范围细节未知；当时记录的来源代号为「${sourceLabelOf(source, locale)}」。`,
        evidenceFields: ["status", "approvalSource"],
        unknownNotes: [
          isEn
            ? "decision.effect coverage/expiry object was not recorded."
            : "未保存 decision.effect 覆盖范围与有效期对象，放行覆盖范围细节未知",
        ],
      };
    default:
      return {
        ...base,
        status: "unknown",
        statusLabel: isEn ? "Unknown" : "未知",
        basisLabel: isEn
          ? "Legacy record lacks decision.verdict; status alone is insufficient"
          : "旧记录缺少 decision.verdict，status 不足以判定权限结论",
        detail: isEn
          ? `Legacy record has status = ${String(entry.status)} without decision.verdict, so whether permission was allowed or denied cannot be determined from status alone.`
          : `旧记录 status 为 ${String(entry.status)} 且无 decision.verdict，无法仅凭 status 断定权限是已通过还是被拒（参数/入口失败或桥接失败都可能是 error）。`,
        evidenceFields: ["status", "approvalSource"],
        unknownNotes: [
          isEn
            ? 'Missing decision.verdict; status = "error" does not imply allowed or denied.'
            : '缺少 decision.verdict，不能从 status = "error" 推断权限已放行或已拒绝',
        ],
      };
  }
}

function buildDesktopPromptStep(
  entry: ActivityEntry,
  source: string,
  promptWaitMs: number | null,
  locale: ResolvedLocale
): ReplayStep {
  const isEn = locale === "en-US";
  const base = {
    id: "desktop_prompt" as const,
    order: 5,
    title: isEn ? "Desktop Approval Popup" : "桌面审批浮窗",
  };
  const hasZeroWait = typeof entry.waitMs === "number" && Number.isFinite(entry.waitMs) && entry.waitMs === 0;
  const hasPositiveWait = typeof entry.waitMs === "number" && Number.isFinite(entry.waitMs) && entry.waitMs > 0;
  const prompt = isPlainObject(entry.decision?.prompt) ? entry.decision.prompt : undefined;
  const promptFields = ["approvalSource", "waitMs", ...(prompt ? ["decision.prompt"] : [])];
  const waitFieldOnly = (extra: Record<string, unknown>) =>
    promptWaitMs !== null ? { promptWaitMs, ...extra } : { ...extra };

  if ((hasPositiveWait || prompt !== undefined) && source !== "not_decided") {
    const promptOptionsRaw: unknown[] | undefined =
      prompt && Array.isArray(prompt.options) ? (prompt.options as unknown[]) : undefined;
    const optionLabels = promptOptionsRaw
      ? promptOptionsRaw
          .filter((item): item is { label: string } => isPlainObject(item) && typeof item.label === "string")
          .map((item) => redactReplayText(String(item.label), locale))
      : undefined;

    let statusLabel = isEn ? "Popup result unclear" : "浮窗结果未明确记录";
    let outcomeText = isEn
      ? `Popup wait/snapshot recorded with outcome source "${source || "(empty)"}" (${sourceLabelOf(source, locale)})`
      : `有浮窗等待/快照记录，结果来源为「${source || "（空）"}」（${sourceLabelOf(source, locale)}）`;
    if (USER_ALLOW_SOURCES.has(source) && entry.decision?.verdict !== "denied") {
      statusLabel = isEn ? "Allowed by user" : "人工允许";
      outcomeText = isEn
        ? `User chose allow in the desktop approval popup (${sourceLabelOf(source, locale)}, ${source})`
        : `用户在桌面审批浮窗作出放行选择（${sourceLabelOf(source, locale)}，${source}）`;
    } else if (source === "deny") {
      statusLabel = isEn ? "Denied by user" : "人工拒绝";
      outcomeText = isEn
        ? "User clicked Deny in the desktop approval popup (not a timeout or popup error)"
        : "用户在桌面审批浮窗选择「拒绝」（人工拒绝，非超时、非弹窗异常）";
    } else if (source === "timeout") {
      statusLabel = isEn ? "Timed out" : "等待超时";
      outcomeText = isEn
        ? "Desktop approval popup received no choice before the countdown expired and auto-denied"
        : "桌面审批浮窗在倒计时内未收到选择，按超时自动拒绝";
    } else if (source === "prompt_error") {
      statusLabel = isEn ? "Popup error" : "弹窗异常";
      outcomeText = isEn
        ? "Approval popup returned no valid decision (error or unauthorized option), treated as denied (not a manual click or timeout)"
        : "审批弹窗未返回有效决定（异常或越权选项），按拒绝处理（非人工主动拒绝，也非倒计时超时）";
    }

    const detailParts: string[] = [];
    if (hasPositiveWait) detailParts.push(isEn ? `Popup wait ${entry.waitMs} ms` : `浮窗等待 ${entry.waitMs} ms`);
    else if (hasZeroWait) {
      detailParts.push(
        isEn
          ? "Recorded popup waitMs is 0 ms (snapshot exists; likely instant click or timer rounding)"
          : "记录的浮窗等待 waitMs 为 0 ms（浮窗快照已记录，可能为极快返回或计时精度取整）"
      );
    } else {
      detailParts.push(isEn ? "No valid popup waitMs recorded" : "未记录有效的浮窗等待毫秒数");
    }
    if (prompt && typeof prompt.timeoutSeconds === "number" && Number.isFinite(prompt.timeoutSeconds)) {
      detailParts.push(isEn ? `Popup timeout ${prompt.timeoutSeconds}s` : `当时浮窗等待上限 ${prompt.timeoutSeconds} 秒`);
    }
    detailParts.push(outcomeText);

    const unknownNotes: string[] = [];
    if (!prompt) {
      unknownNotes.push(
        isEn
          ? "No popup option snapshot (decision.prompt) was recorded; current popup config is never used to backfill."
          : "未记录浮窗选项快照（decision.prompt 缺失），不能按当前浮窗配置倒推当时展示的选项"
      );
    } else if (!Array.isArray(prompt.options)) {
      unknownNotes.push(
        isEn
          ? "Popup options snapshot was not recorded (only timeoutSeconds was saved)."
          : "未记录当时浮窗选项快照（仅保存了等待上限），不能按当前配置倒推当时展示的选项"
      );
    }
    if (!hasPositiveWait && !hasZeroWait) {
      unknownNotes.push(
        isEn
          ? "waitMs is not a valid non-negative number; exact popup wait duration is unknown."
          : "记录的 waitMs 不是有效的非负数，精确浮窗等待时长未知"
      );
    }
    if (USER_ALLOW_SOURCES.has(source) && entry.decision?.verdict === "denied") {
      unknownNotes.push(
        isEn
          ? "approvalSource points to an allow option while decision.verdict is denied; conflicting combination."
          : "approvalSource 指向放行选项但 decision.verdict 为 denied，字段组合异常"
      );
    }

    const optionText =
      optionLabels && optionLabels.length > 0
        ? isEn
          ? ` Options shown at the time: ${optionLabels.map((label) => `"${label}"`).join(" / ")}.`
          : ` 当时展示的浮窗选项：${optionLabels.map((label) => `「${label}」`).join(" / ")}。`
        : "";

    return {
      ...base,
      status: "passed",
      statusLabel,
      basisLabel: isEn
        ? prompt
          ? `Evidence: decision.prompt (popup snapshot recorded), waitMs = ${String(entry.waitMs)}`
          : `Evidence: waitMs = ${String(entry.waitMs)} (positive wait recorded)`
        : prompt
          ? "依据字段：decision.prompt（浮窗快照已记录）" + (hasPositiveWait ? `、waitMs = ${entry.waitMs}` : `、waitMs = ${String(entry.waitMs)}`)
          : `依据字段：waitMs = ${String(entry.waitMs)}（非零等待记录）`,
      detail:
        (isEn
          ? '"Passed" here means the popup step occurred, not that the call was approved. '
          : "本步「经过」表示浮窗环节确实发生，不代表审批结果为允许。") +
        detailParts.join(isEn ? "; " : "；") +
        (isEn ? "." : "。") +
        optionText,
      evidenceFields: [...promptFields, ...(entry.decision ? ["decision.verdict"] : [])],
      unknownNotes,
      ...(promptWaitMs !== null ? { promptWaitMs } : {}),
      ...(optionLabels ? { promptOptionLabels: optionLabels } : {}),
    };
  }

  if (source === "not_decided" && hasZeroWait) {
    return {
      ...base,
      ...waitFieldOnly({}),
      status: "skipped",
      statusLabel: isEn ? "Skipped · Approval not reached" : "跳过 · 未进入审批",
      basisLabel: isEn
        ? 'Evidence: approvalSource = "not_decided" and waitMs = 0'
        : '依据字段：approvalSource = "not_decided" 且 waitMs = 0',
      detail: isEn
        ? "The request ended before permission evaluation, never entering the desktop approval step (waitMs = 0 ms)."
        : "请求在进入权限判定前结束，未进入桌面审批环节，记录的浮窗等待 waitMs 为 0 ms。",
      evidenceFields: ["approvalSource", "waitMs"],
      unknownNotes: [],
    };
  }

  if (hasZeroWait && PRE_DENY_NO_PROMPT_SOURCES.has(source)) {
    return {
      ...base,
      promptWaitMs: 0,
      status: "skipped",
      statusLabel: isEn ? "Skipped · No popup shown" : "跳过 · 未弹浮窗",
      basisLabel: isEn
        ? "Evidence: pre-denial approvalSource and waitMs = 0"
        : "依据字段：approvalSource 为前置拦截来源且 waitMs = 0",
      detail: isEn
        ? `Blocked directly by policy/gate (${sourceLabelOf(source, locale)}) without opening a desktop popup (waitMs = 0 ms).`
        : `前置门禁/策略直接拦截（来源「${sourceLabelOf(source, locale)}」），未弹出桌面审批浮窗，记录的浮窗等待 waitMs 为 0 ms。`,
      evidenceFields: ["approvalSource", "waitMs"],
      unknownNotes: [],
    };
  }

  if (hasZeroWait && EXEMPT_OR_CACHE_SOURCES.has(source)) {
    const detail = isEn
      ? source === "cached"
        ? "Matched a legacy cached exemption (cached, grant subtype not recorded); allowed without popup (waitMs = 0 ms)."
        : `Allowed without popup by recorded source "${sourceLabelOf(source, locale)}" (${source}) with waitMs = 0 ms; see Decision Basis below for scope.`
      : source === "cached"
        ? "命中旧版缓存免审记录（旧版缓存代号 cached，未记录细分授权类型），免弹窗放行，记录的浮窗等待 waitMs 为 0 ms（与缓存/策略免审一致）。"
        : `按历史记录来源「${sourceLabelOf(source, locale)}」（${source}）免弹窗放行，记录的浮窗等待 waitMs 为 0 ms（与缓存/策略免审一致）；具体放行范围见下方「放行依据」或历史判定说明。`;
    return {
      ...base,
      promptWaitMs: 0,
      status: "skipped",
      statusLabel: isEn ? "Skipped · No popup shown" : "跳过 · 未弹浮窗",
      basisLabel: isEn
        ? "Evidence: exempt/existing-grant approvalSource and waitMs = 0"
        : "依据字段：approvalSource 为免审/既有授权命中来源且 waitMs = 0",
      detail,
      evidenceFields: ["approvalSource", "waitMs"],
      unknownNotes:
        source === "cached"
          ? [
              isEn
                ? "Legacy cached code did not store the specific grant type or decision.effect object."
                : "旧版 cached 代号未保存细分授权类型与 decision.effect 范围对象",
            ]
          : [],
    };
  }

  let detail: string;
  let note: string;
  if (
    (USER_ALLOW_SOURCES.has(source) || USER_DENY_OR_PROMPT_OUTCOME_SOURCES.has(source)) &&
    hasZeroWait
  ) {
    detail = isEn
      ? `Source "${sourceLabelOf(source, locale)}" (${source}) implies a popup/manual decision, yet waitMs = 0 ms with no decision.prompt snapshot; whether a popup was shown cannot be confirmed.`
      : `来源代号「${sourceLabelOf(source, locale)}」（${source}）指向人工/浮窗裁决结果，但记录的 waitMs 为 0 ms 且未保存浮窗快照（decision.prompt），不能确定当时是否弹过浮窗。`;
    note = isEn
      ? "Manual source combined with waitMs = 0 and no popup snapshot is ambiguous."
      : "人工裁决来源与 waitMs = 0 且无浮窗快照的组合存在歧义，不能断定是否弹窗或精确等待时长";
  } else if (promptWaitMs === null) {
    detail = isEn
      ? `Insufficient evidence (waitMs is missing or invalid, approvalSource is "${source || "(empty)"}" with no popup snapshot); cannot confirm whether a desktop popup was shown.`
      : `记录缺少充分的免审或弹窗证据（waitMs 缺失或不是有效的非负有限数，approvalSource 为「${source || "（空）"}」且无浮窗快照），不能断定当时是否经过桌面浮窗。`;
    note = isEn
      ? "Invalid waitMs without popup snapshot cannot establish wait or skip."
      : "waitMs 不是有效非负数值且无浮窗快照，不能据此推断浮窗等待或跳过";
  } else {
    detail = isEn
      ? `Insufficient evidence (approvalSource = "${source || "(empty)"}", waitMs = ${promptWaitMs} ms, no popup snapshot). Because this source is not in the known exempt/pre-denial list, the popup step stays unknown instead of defaulting to skipped.`
      : `记录缺少充分的免审或弹窗证据（approvalSource 为「${source || "（空）"}」，waitMs = ${promptWaitMs} ms，无浮窗快照），该来源不在已确认的免审/前置拦截白名单内，不能默认按跳过处理，也不能断定当时是否弹过浮窗。`;
    note = isEn
      ? "approvalSource and waitMs do not prove exemption or a popup; step remains unknown."
      : "approvalSource 与 waitMs 组合不足以证明免审或弹窗，浮窗环节保持未知";
  }
  return {
    ...base,
    ...waitFieldOnly({}),
    status: "unknown",
    statusLabel: isEn ? "Unknown" : "未知",
    basisLabel: isEn
      ? "Insufficient evidence for exemption or popup"
      : "历史记录缺少充分的免审或弹窗证据",
    detail,
    evidenceFields: ["approvalSource", "waitMs", "decision.prompt"],
    unknownNotes: [note],
  };
}

function buildToolExecutionStep(
  entry: ActivityEntry,
  source: string,
  locale: ResolvedLocale
): ReplayStep {
  const isEn = locale === "en-US";
  const desktopBlock = entry.decision?.desktopBlock;
  const guardStage = entry.decision?.desktopGuardStage;
  const summary =
    (desktopBlock ? sourceLabelOf(`desktop_${desktopBlock}`, locale) :
      redactReplayText(typeof entry.summary === "string" ? entry.summary : "", locale)) ||
    (isEn ? "(no summary recorded)" : "（未记录说明）");
  const isBridge = entry.operationType === "mcp_bridge";
  const title = isEn
    ? isBridge
      ? "Upstream Bridge Execution"
      : "Local Tool Execution"
    : isBridge
      ? "桥接上游执行"
      : "本机工具执行";
  const base = { id: "tool_execution" as const, order: 6, title };
  const metricsText = metricsSuffix(entry.metrics, locale);
  const isAllowedNow = permissionAllowedEvidence(entry, source);
  const isDeniedEvidence = permissionDeniedEvidence(entry);

  switch (entry.execution) {
    case "succeeded": {
      const unknownNotes: string[] = [];
      if (isDeniedEvidence) {
        unknownNotes.push(
          isEn
            ? "decision/status records denied while execution is succeeded; unexpected combination."
            : "decision/status 记录为拒绝但 execution 为 succeeded，字段组合异常"
        );
      }
      return {
        ...base,
        status: "passed",
        statusLabel: isEn ? "Succeeded" : "执行成功",
        basisLabel: isEn ? 'Evidence: execution = "succeeded"' : '依据字段：execution = "succeeded"',
        detail: `${
          isEn
            ? isBridge
              ? "The bridge call completed and returned a success result."
              : "The tool completed and returned a success result."
            : isBridge
              ? "桥接调用已完成并返回成功结果。"
              : "工具已完成执行并返回成功结果。"
        }${metricsText}`,
        evidenceFields: ["execution", ...(metricsText ? ["metrics"] : [])],
        unknownNotes,
      };
    }
    case "failed": {
      const evidenceFields = ["execution", "summary", "decision.verdict", "metrics"];
      if (isAllowedNow) {
        return {
          ...base,
          status: "failed",
          statusLabel: isEn ? "Failed (failure point)" : "执行失败（失败点）",
          basisLabel: isEn ? 'Evidence: execution = "failed"' : '依据字段：execution = "failed"',
          detail: isEn
            ? `${isBridge ? "Permission was allowed, but the upstream bridge call failed" : "Permission was allowed, but local tool execution failed"} (failure was not in the permission step). Recorded summary: ${summary}${metricsText}`
            : isBridge
              ? `权限裁决已放行，但桥接调用失败：上游桥接工具返回错误或调用异常（失败点不在权限环节）。历史说明：${summary}${metricsText}`
              : `权限裁决已放行，但工具/上游执行失败（失败点不在权限环节）。历史说明：${summary}${metricsText}`,
          evidenceFields,
          unknownNotes: [],
        };
      }
      const unknownNotes = isDeniedEvidence
        ? [
            isEn
              ? "decision.verdict/status indicates denied while execution is failed; verify raw fields."
              : "decision.verdict/status 与 execution 组合异常（权限记录为拒绝但 execution 为 failed），请以原始记录字段核对",
          ]
        : [
            isEn
              ? "No explicit allow verdict was recorded, yet execution = failed."
              : "记录未明确给出放行结论但 execution 为 failed，执行尝试事实以 execution 字段为准",
          ];
      return {
        ...base,
        status: "failed",
        statusLabel: isEn ? "Failed (failure point)" : "执行失败（失败点）",
        basisLabel: isEn ? 'Evidence: execution = "failed"' : '依据字段：execution = "failed"',
        detail: isEn
          ? `${isBridge ? "The upstream bridge tool returned an error or exception" : "The tool attempted execution and failed"}. Recorded summary: ${summary}${metricsText}`
          : `${isBridge ? "上游桥接工具返回错误或调用异常" : "工具已尝试执行但未成功"}（失败不在权限放行环节的常规成功路径）。历史说明：${summary}${metricsText}`,
        evidenceFields,
        unknownNotes,
      };
    }
    case "not_run": {
      let detail: string;
      if (desktopBlock && guardStage) {
        const stageLabel = {
          before_enqueue: isEn ? "Before joining the desktop queue" : "进入桌面队列前",
          before_approval: isEn ? "Before evaluating desktop approval" : "判定桌面审批前",
          before_forward: isEn ? "Before upstream dispatch" : "转发上游前",
        }[guardStage];
        detail = isEn
          ? `${stageLabel}, the window guard blocked the call. ${summary}.`
          : `${stageLabel}，窗口门禁拦截了调用。${summary}。`;
      } else if (source === "not_decided") {
        detail = isEn
          ? `The request ended before permission evaluation (approvalSource = not_decided), so the tool did not run. Recorded summary: ${summary}`
          : `请求在权限判定前结束（approvalSource = not_decided），工具未执行。历史说明：${summary}`;
      } else if (permissionDeniedEvidence(entry)) {
        detail = isEn
          ? `Permission/policy did not allow the call (${sourceLabelOf(source, locale)}), so the tool did not run (execution = not_run). Recorded summary: ${summary}`
          : `因权限/策略未放行（来源「${sourceLabelOf(source, locale)}」），工具未执行（execution = not_run）。历史说明：${summary}`;
      } else if (entry.decision?.verdict === "allowed") {
        detail = isEn
          ? `Permission was allowed, yet the call was not dispatched (e.g. bridge queue full or canceled before running). Recorded summary: ${summary}`
          : `权限虽已放行，但调用在发往目标/上游前未发出（如桥接队列满未转发、请求在发送前取消或中止），工具未实际执行。历史说明：${summary}`;
      } else {
        detail = isEn
          ? `execution is not_run (tool did not run; distinct from failed). Recorded summary: ${summary}`
          : `记录 execution 为 not_run（工具未执行，不等同于执行失败），附当时说明：${summary}`;
      }
      return {
        ...base,
        status: "skipped",
        statusLabel: isEn ? "Not run (skipped)" : "未执行（跳过）",
        basisLabel: isEn ? 'Evidence: execution = "not_run"' : '依据字段：execution = "not_run"',
        detail,
        evidenceFields: ["execution", "approvalSource", "decision.verdict", "status", "summary",
          ...(desktopBlock && guardStage ? ["decision.desktopBlock", "decision.desktopGuardStage"] : [])],
        unknownNotes: [],
      };
    }
    case "unknown":
      return {
        ...base,
        status: "unknown",
        statusLabel: isEn ? "Outcome unknown" : "执行结果未知",
        basisLabel: isEn ? 'Evidence: execution = "unknown"' : '依据字段：execution = "unknown"',
        detail: isEn
          ? `The request may have been dispatched (or aborted abnormally), so no definite outcome was captured (e.g. bridge timeout or dropped connection). It cannot be treated as succeeded or not run. Recorded summary: ${summary}`
          : `请求可能已转发/开始执行（或处理器异常退出未能确认是否已执行），但本机未获得确定最终结果（如桥接超时后上游仍在运行、连接中断或请求被取消中断），不能当作成功，也不能当作未执行。历史说明：${summary}`,
        evidenceFields: ["execution", ...(desktopBlock ? ["decision.desktopBlock"] : ["summary"])],
        unknownNotes: [
          isEn
            ? "Unable to confirm whether the local or upstream operation completed; check the target state directly."
            : "本机无法确认上游/本机操作最终是否完成或生效，请核对目标实际状态",
        ],
      };
    default: {
      const legacyStatusTable = isEn ? LEGACY_STATUS_LABEL_EN : LEGACY_STATUS_LABEL_ZH;
      return {
        ...base,
        status: "unknown",
        statusLabel: isEn ? "Unknown" : "未知",
        basisLabel: isEn
          ? entry.execution === undefined
            ? "Legacy record lacks execution field"
            : "Unrecognized execution field value"
          : entry.execution === undefined
            ? "历史记录缺少 execution 字段"
            : "execution 字段取值无法识别",
        detail: isEn
          ? `No valid execution field was saved (recorded status "${legacyStatusTable[entry.status] ?? String(entry.status)}", summary "${summary}"). Execution outcome cannot be inferred from permission status alone.`
          : `该记录未保存有效的执行结果字段 execution（当时记录的状态 status 为「${legacyStatusTable[entry.status] ?? String(entry.status)}」（${String(entry.status)}）、说明为「${summary}」），不能仅凭当时的放行状态推断工具是否执行成功。`,
        evidenceFields: ["execution", "status", "summary"],
        unknownNotes: [
          isEn
            ? "Missing valid execution field; never infer execution success from status = allowed."
            : "历史记录缺少有效 execution 字段，不能从 status = allowed 或放行裁决推断工具已执行或执行成功",
        ],
      };
    }
  }
}

function buildResponseReturnStep(
  entry: ActivityEntry,
  responsePreview: string | undefined,
  totalDurationMs: number | null,
  hasAnyPreview: boolean,
  locale: ResolvedLocale
): ReplayStep {
  const isEn = locale === "en-US";
  const base = {
    id: "response_return" as const,
    order: 7,
    title: isEn ? "Response Return & Local Log" : "结果返回与本机留痕",
  };
  const noPreviewText = !hasAnyPreview
    ? isEn
      ? `${NO_PREVIEW_NOTE_EN}.`
      : `${NO_PREVIEW_NOTE_ZH}。`
    : "";
  const executionNote =
    entry.execution === "not_run"
      ? isEn
        ? "The tool did not run; a refusal or not-run notice was returned instead of a tool result."
        : "本次工具未执行，返回的是拒绝或未执行说明而非业务执行结果。"
      : "";
  const evidenceFields: string[] = [];
  const detailParts: string[] = [];

  if (responsePreview !== undefined) {
    evidenceFields.push("responsePreview");
    const charsText =
      typeof entry.responseChars === "number" && Number.isFinite(entry.responseChars)
        ? isEn
          ? `${entry.responseChars} chars`
          : `${entry.responseChars} 字符`
        : isEn
          ? "character count unrecorded"
          : "字符数未记录";
    detailParts.push(
      isEn
        ? entry.responseTruncated === true
          ? `Saved a truncated response preview (${charsText} total)`
          : `Saved a response preview (${charsText})`
        : entry.responseTruncated === true
          ? `该条记录保存了返回预览（responseTruncated 标记已截断，原文共 ${charsText}）`
          : `该条记录保存了返回预览（共 ${charsText}）`
    );
  }
  if (totalDurationMs !== null) {
    evidenceFields.push("durationMs");
    detailParts.push(
      isEn
        ? `Total local handling duration: ${totalDurationMs} ms (not split across individual steps)`
        : `本机从进入工具处理到产出结果的完整耗时：${totalDurationMs} ms（总耗时仅作整体参考，未拆分到各步骤）`
    );
  }
  if (executionNote) detailParts.push(executionNote);
  if (noPreviewText) detailParts.push(noPreviewText);

  const produced = responsePreview !== undefined || totalDurationMs !== null;
  return {
    ...base,
    status: produced ? "passed" : "unknown",
    statusLabel: isEn
      ? produced
        ? "Response produced locally (web receipt unknown)"
        : "Unknown · No response info recorded"
      : produced
        ? "本机已产出返回（网页接收未知）"
        : "未知 · 未记录返回信息",
    basisLabel: isEn
      ? produced
        ? `Evidence fields: ${evidenceFields.join(", ")}`
        : "Missing valid responsePreview and durationMs"
      : produced
        ? `依据字段：${evidenceFields.join("、")}`
        : "历史记录缺少有效 responsePreview 与 durationMs",
    detail: produced
      ? detailParts.join(isEn ? "; " : "；") + (isEn ? "." : "。")
      : isEn
        ? `Neither responsePreview nor valid durationMs was saved, so when a response was produced cannot be confirmed. ${executionNote}${noPreviewText}`
        : `该条记录既未保存返回内容预览 responsePreview，也未保存有效的完整耗时 durationMs，无法仅凭现有字段确认本机何时产出返回结果。${executionNote}${noPreviewText}`,
    evidenceFields: produced ? evidenceFields : ["responsePreview", "durationMs"],
    unknownNotes: [isEn ? RESPONSE_UNKNOWN_NOTE_EN : RESPONSE_UNKNOWN_NOTE_ZH],
  };
}

function buildVerdictTitle(
  entry: ActivityEntry,
  source: string,
  legacySimplified: boolean,
  hasPermissionAllow: boolean,
  locale: ResolvedLocale
): string {
  const isEn = locale === "en-US";
  const noun = (isEn ? OPERATION_NOUN_EN : OPERATION_NOUN_ZH)[entry.operationType] ?? (isEn ? "Operation" : "操作");
  if (source === "not_decided") {
    return isEn
      ? "Ended before permission decision (not_decided)"
      : "请求未进入权限判定即结束（not_decided）";
  }
  if (REDLINE_SOURCES.has(source) && entry.decision?.verdict !== "allowed") {
    if (isEn) {
      const kindText = source === "redline" ? "built-in redline" : "custom redline";
      return `${noun} blocked by ${kindText} (not run)`;
    }
    const kindText = source === "redline" ? "内置红线" : "自定义红线";
    return `${noun}被${kindText}拦截（未执行）`;
  }
  if (
    entry.decision?.verdict === "denied" ||
    entry.status === "denied" ||
    entry.status === "blocked"
  ) {
    if (entry.execution === "unknown") {
      return isEn ? `${noun} not allowed, outcome unknown` : `${noun}裁决未放行，执行结果未知`;
    }
    if (source === "deny") {
      return isEn ? `${noun} denied (not run)` : `${noun}被拒绝（未执行）`;
    }
    if (source === "timeout") {
      return isEn ? `${noun} approval timed out (not run)` : `${noun}审批超时拒绝（未执行）`;
    }
    if (source === "prompt_error") {
      return isEn ? `${noun} received no valid approval (not run)` : `${noun}未获有效审批决定（未执行）`;
    }
    if (source === "project_policy" || PRE_DENY_NO_PROMPT_SOURCES.has(source)) {
      if (isEn) {
        return entry.operationType === "write"
          ? "Write blocked by policy or redline (not run)"
          : `${noun} blocked by policy (not run)`;
      }
      return entry.operationType === "write"
        ? "写入被策略或红线拦截（未执行）"
        : `${noun}被策略拦截（未执行）`;
    }
    return isEn ? `${noun} not allowed (not run)` : `${noun}未获放行（未执行）`;
  }

  if (entry.operationType === "mcp_bridge" && hasPermissionAllow) {
    if (entry.execution === "unknown") {
      if (entry.decision?.desktopBlock) {
        return isEn ? "Desktop call interrupted, outcome unknown" : "桌面调用已中断，执行结果未知";
      }
      return isEn ? "Allowed, bridge outcome unknown" : "权限已放行，桥接结果未知";
    }
    if (entry.execution === "failed" || entry.status === "error") {
      return isEn ? "Allowed, bridge call failed" : "权限已放行，桥接调用失败";
    }
    if (entry.execution === "not_run") {
      return isEn ? "Allowed, bridge call not dispatched (not run)" : "权限已放行，桥接调用未发出（未执行）";
    }
    if (entry.execution === "succeeded") {
      return isEn ? "Bridge call allowed and succeeded" : "桥接调用放行并执行成功";
    }
  }

  if (entry.execution === "failed") {
    return isEn
      ? hasPermissionAllow
        ? `Allowed, ${noun.toLowerCase()} failed`
        : `${noun} failed`
      : hasPermissionAllow
        ? `权限已放行，${noun}执行失败`
        : `${noun}执行失败`;
  }
  if (entry.execution === "unknown") {
    return isEn
      ? `${noun} outcome unknown`
      : `${noun}执行结果未知（不能断定成功或未执行）`;
  }
  if (entry.execution === "not_run") {
    return isEn
      ? hasPermissionAllow
        ? `Allowed, ${noun.toLowerCase()} not run`
        : `${noun} not run (execution: not_run)`
      : hasPermissionAllow
        ? `权限已放行，${noun}未执行`
        : `${noun}未执行（execution: not_run）`;
  }

  if (entry.execution === "succeeded") {
    if (EXEMPT_OR_CACHE_SOURCES.has(source)) {
      return isEn
        ? entry.operationType === "write"
          ? "Write allowed without prompt by existing grant/policy and succeeded"
          : `${noun} allowed by existing grant/policy and succeeded`
        : entry.operationType === "write"
          ? "写入凭既有授权/策略免确认放行并执行成功"
          : `${noun}凭既有授权/策略免确认放行并执行成功`;
    }
    if (USER_ALLOW_SOURCES.has(source)) {
      return isEn ? `${noun} allowed by user and succeeded` : `${noun}经人工允许并执行成功`;
    }
    return isEn ? `${noun} succeeded` : `${noun}执行成功`;
  }

  if (legacySimplified) {
    return isEn ? "Legacy record (incomplete details)" : "历史记录（部分环节信息不足）";
  }
  if (hasPermissionAllow || entry.decision?.verdict === "allowed") {
    return isEn
      ? `Allowed, ${noun.toLowerCase()} outcome unrecorded`
      : `权限已放行，${noun}执行结果未记录`;
  }
  if (entry.status === "error") {
    return isEn ? `${noun} errored (permission evidence insufficient)` : `${noun}出错（权限结论证据不足）`;
  }
  return isEn ? "Legacy record (incomplete details)" : "历史记录（部分环节信息不足）";
}

/**
 * 只依据单条历史活动记录生成只读回放模型。同步、纯函数：不读文件、不调 IPC、不读当前权限、
 * 不调用 `Date.now()`、不修改传入对象。形式参数个数 `buildActivityReplay.length` 恒为 1。
 */
export function buildActivityReplay(entry: ActivityEntry, locale: ResolvedLocale = "zh-CN"): ActivityReplay {
  const isEn = locale === "en-US";
  const source = typeof entry.approvalSource === "string" ? entry.approvalSource : "";
  const totalDurationMs = nonNegativeFinite(entry.durationMs);
  const promptWaitMs = nonNegativeFinite(entry.waitMs);
  const hasDecision = entry.decision !== undefined && entry.decision !== null;
  const hasExecutionField = entry.execution !== undefined;
  const legacySimplified = entry.decision === undefined && entry.execution === undefined;

  const argsPreview =
    typeof entry.argsPreview === "string" ? redactReplayText(entry.argsPreview, locale) : undefined;
  const responsePreview =
    typeof entry.responsePreview === "string" ? redactReplayText(entry.responsePreview, locale) : undefined;
  const hasAnyPreview = argsPreview !== undefined || responsePreview !== undefined;
  const responseTruncated =
    typeof entry.responseTruncated === "boolean" ? entry.responseTruncated : undefined;
  const responseChars = nonNegativeFinite(entry.responseChars) ?? undefined;

  const recordedAt = typeof entry.timestamp === "number" && Number.isFinite(entry.timestamp) ? entry.timestamp : 0;

  const webRequestStep: ReplayStep = {
    id: "web_request",
    order: 1,
    title: isEn ? "Gemini Web Request & Web Confirmation" : "Gemini 网页内部发起与网页侧确认",
    status: "unknown",
    statusLabel: isEn ? "Unknown" : "未知",
    basisLabel: isEn ? "Web-side state cannot be observed locally" : "网页内部状态本机不可观测",
    detail: isEn
      ? `This machine can only confirm the request arrived at ${formatRecordedAt(recordedAt, locale)} and left an activity record. When the model chose the tool, whether a web confirmation appeared, or whether it was clicked cannot be observed locally.`
      : `本机仅能确认该请求于 ${formatRecordedAt(recordedAt, locale)} 到达本机并留下活动记录；Gemini 网页内部何时决定调用、是否展示网页确认提示、用户是否点击或复用网页侧确认均无本机记录，不能标为已知经过或已知跳过。`,
    evidenceFields: ["timestamp"],
    unknownNotes: [
      isEn
        ? "Web-side tool selection and confirmation prompts are controlled by Google and cannot be observed locally."
        : "Gemini 网页内部何时决定调用、是否展示网页确认提示、用户是否点击或复用网页侧确认均由 Google 网页侧控制，本机无法观测",
    ],
  };

  const reachHubStep: ReplayStep = {
    id: "reach_hub",
    order: 2,
    title: isEn ? "Request Reached Local Hub via HTTPS" : "请求经 HTTPS 到达本机服务",
    status: "passed",
    statusLabel: isEn ? "Passed (reached hub)" : "已经过（到达本机）",
    basisLabel: isEn
      ? "Activity record exists (proves the request reached the local HTTP pipeline)"
      : "本机存在该条活动记录（证明请求已到达本机 HTTP 处理链）",
    detail: isEn
      ? `Logged locally at ${formatRecordedAt(recordedAt, locale)} (tool ${redactReplayText(String(entry.tool ?? ""), locale)}), confirming arrival at the hub. Whether it arrived via Tailscale Funnel, a custom proxy, or direct loopback is not distinguished in this record.`
      : `本机于 ${formatRecordedAt(recordedAt, locale)} 记录了该请求（工具 ${redactReplayText(String(entry.tool ?? ""), locale)}），可确认请求到达本机服务；具体经 Tailscale Funnel 还是自备反向代理/本机直连未在该条记录中区分。`,
    evidenceFields: ["id", "timestamp", "tool"],
    unknownNotes: isEn
      ? [
          "Whether the request came via Tailscale Funnel, a custom reverse proxy, or direct loopback is not recorded.",
          "Per-hop network transit duration was not recorded.",
          "Whether Google cloud ultimately received the response is not recorded locally.",
        ]
      : [
          "具体经 Tailscale Funnel、自备反向代理还是本机回环直连到达，该条记录未区分",
          "公网传输链路各段耗时无逐步记录",
          "响应最终是否被 Google 云端接收无本机记录",
        ],
  };

  const hasPermissionAllow = permissionAllowedEvidence(entry, source);

  return {
    activityId: typeof entry.id === "string" ? entry.id : "",
    recordedAt,
    tool: redactReplayText(typeof entry.tool === "string" ? entry.tool : "", locale),
    operationType: entry.operationType,
    target: redactReplayText(typeof entry.target === "string" ? entry.target : "", locale),
    ...(typeof entry.projectName === "string"
      ? { projectName: redactReplayText(entry.projectName, locale) }
      : {}),
    originalStatus: entry.status,
    approvalSource: redactReplayText(source, locale),
    verdictTitle: buildVerdictTitle(entry, source, legacySimplified, hasPermissionAllow, locale),
    legacySimplified,
    hasDecision,
    hasExecutionField,
    totalDurationMs,
    promptWaitMs,
    ...(argsPreview !== undefined ? { argsPreview } : {}),
    ...(responsePreview !== undefined ? { responsePreview } : {}),
    ...(responseTruncated !== undefined ? { responseTruncated } : {}),
    ...(responseChars !== undefined ? { responseChars } : {}),
    hasAnyPreview,
    steps: [
      webRequestStep,
      reachHubStep,
      buildEntryCheckStep(entry, source, promptWaitMs, locale),
      buildPermissionDecisionStep(entry, source, locale),
      buildDesktopPromptStep(entry, source, promptWaitMs, locale),
      buildToolExecutionStep(entry, source, locale),
      buildResponseReturnStep(entry, responsePreview, totalDurationMs, hasAnyPreview, locale),
    ],
    principleNote: isEn ? REPLAY_PRINCIPLE_NOTE_EN : REPLAY_PRINCIPLE_NOTE,
  };
}
