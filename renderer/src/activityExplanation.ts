import type { ActivityDecision, ActivityEffect, ActivityEntry } from "./types";
import {
  approvalChannelNote,
  type ActivityPromptSnapshot,
} from "../../src/core/approval-explanation";
import {
  DEFAULT_RESOLVED_LOCALE,
  translate,
  type ResolvedLocale,
  type TranslationKey,
  type TranslationVars,
} from "../../src/core/i18n";
import { formatActivitySummary } from "./utils/localeMessages";

/**
 * Turns one activity record into the sentences the detail panel shows: who settled the
 * request, what that covers and for how long, how long it waited, and whether the tool ran.
 * Everything comes from what was recorded at decision time; nothing is re-derived from the
 * permissions in effect now, so a record never changes its story after a grant is revoked.
 */

export interface ActivityExplanationLine {
  label: string;
  text: string;
}

export interface ActivityExplanation {
  /** 一眼可辨的结论：自动放行 / 既有授权命中 / 临时授权命中 / 人工同意 / 人工拒绝 / 超时拒绝 / 策略拦截 / 未进入权限判定 / 信息不足。 */
  headline: string;
  lines: ActivityExplanationLine[];
  /** 该记录由旧版本写入，没有判定依据与执行结果。 */
  incomplete: boolean;
}

type Detail = { basis: string; scope: string };
type DetailRule = (
  entry: ActivityEntry,
  decision: ActivityDecision | undefined,
  locale: ResolvedLocale
) => Detail;
type Translate = (key: TranslationKey, vars?: TranslationVars) => string;

/** Who settled the request. Decides the headline, and the wording when a source has no rule of its own. */
type SourceKind =
  | "user_allow"
  | "user_deny"
  | "timeout"
  | "prompt_error"
  | "policy_allow"
  | "policy_deny"
  | "grant_allow"
  | "not_decided"
  | "legacy";

interface SourceSpec {
  kind: SourceKind;
  detail?: DetailRule;
}

const tr =
  (locale: ResolvedLocale): Translate =>
  (key, vars) =>
    translate(locale, key, vars);

const OPERATION_NOUN_KEYS: Record<ActivityEntry["operationType"], TranslationKey> = {
  read: "activityExplain.noun.read",
  write: "activityExplain.noun.write",
  command: "activityExplain.noun.command",
  context: "activityExplain.noun.context",
  skill: "activityExplain.noun.skill",
  mcp_bridge: "activityExplain.noun.mcp_bridge",
  unknown: "activityExplain.noun.unknown",
};

function clock(ts: number, locale: ResolvedLocale): string {
  return new Date(ts).toLocaleTimeString(locale, {
    hour12: false,
  });
}

export function formatDuration(ms: number, locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE): string {
  if (ms < 1000) return translate(locale, "activityExplain.format.ms", { ms });
  if (ms < 60_000) {
    return translate(locale, "activityExplain.format.seconds", {
      seconds: (ms / 1000).toFixed(1).replace(/\.0$/, ""),
    });
  }
  return translate(locale, "activityExplain.format.minutes", {
    minutes: Math.floor(ms / 60_000),
    seconds: Math.round((ms % 60_000) / 1000),
  });
}

const projectLabel = (entry: ActivityEntry, locale: ResolvedLocale): string =>
  entry.projectName
    ? translate(locale, "activityExplain.projectBracket", { name: entry.projectName })
    : "";

function subjectOf(effect: ActivityEffect | undefined, locale: ResolvedLocale): string {
  return effect && "subject" in effect && effect.subject
    ? effect.subject
    : translate(locale, "activityExplain.subjectMissing");
}

const readCoverage = (effect: ActivityEffect | undefined, locale: ResolvedLocale) =>
  translate(locale, "activityExplain.readCoverage", { subject: subjectOf(effect, locale) });

/** 一份读取授权覆盖到哪里、何时失效。 */
function readGrant(effect: ActivityEffect | undefined, locale: ResolvedLocale): string {
  if (!effect || effect.kind === "session") {
    const anchor =
      effect?.anchor === "project"
        ? translate(locale, "activityExplain.readGrant.sessionProjectAnchor")
        : "";
    const projectTail =
      effect?.anchor === "project"
        ? translate(locale, "activityExplain.readGrant.sessionProjectTail")
        : "";
    return translate(locale, "activityExplain.readGrant.session", {
      coverage: readCoverage(effect, locale),
      anchor,
      projectTail,
    });
  }
  if (effect.kind === "standing") {
    const tail =
      effect.anchor === "project"
        ? translate(locale, "activityExplain.readGrant.standingProjectTail")
        : translate(locale, "activityExplain.readGrant.standingDirTail");
    return translate(locale, "activityExplain.readGrant.standing", {
      coverage: readCoverage(effect, locale),
      tail,
    });
  }
  return translate(locale, "activityExplain.readGrant.single", {
    subject: subjectOf(effect, locale),
  });
}

/** 一份限时写入授权覆盖到哪里、何时到期。 */
function timedGrant(effect: ActivityEffect | undefined, locale: ResolvedLocale): string | undefined {
  if (!effect || effect.kind !== "timed") return undefined;
  return translate(locale, "activityExplain.timedGrant", {
    subject: effect.subject,
    minutes: effect.minutes,
    clock: clock(effect.expiresAt, locale),
  });
}

const noGrantKept = (t: Translate) => t("activityExplain.noGrantKept");
const redlineScope = (t: Translate) => t("activityExplain.redlineScope");
const skillScope = (t: Translate) => t("activityExplain.skillScope");
const thisCallOnly = (t: Translate) => t("activityExplain.thisCallOnly");

const describeDesktopPermission: DetailRule = (entry, decision, locale) => {
  const t = tr(locale);
  const permission = decision?.issued ?? decision?.effect;
  let scope = thisCallOnly(t);
  if (permission?.kind === "timed") {
    scope = t("desktop.audit.timedScope", {
      service: permission.subject, minutes: permission.minutes, expiresAt: clock(permission.expiresAt, locale),
    });
  } else if (permission?.kind === "session") {
    scope = t("desktop.audit.observeScope", { service: permission.subject });
  }
  return { basis: approvalSourceLabel(entry.approvalSource, locale), scope };
};

// Every source the MCP server records, in one place. Roots, expiry and anchors are filled in
// from the recorded evidence, never looked up again from the grants that happen to exist now.
// `cached`, `mcp_bridge_busy` and `mcp_bridge_error` only occur in records written by earlier
// versions, so they carry a label and nothing else.
const SOURCES: Record<string, SourceSpec> = {
  desktop_control_timed: { kind: "grant_allow", detail: describeDesktopPermission },
  desktop_observe_session: { kind: "grant_allow", detail: describeDesktopPermission },
  allow_desktop_control_timed: { kind: "user_allow", detail: describeDesktopPermission },
  allow_desktop_observe_session: { kind: "user_allow", detail: describeDesktopPermission },
  project_read_auto: {
    kind: "policy_allow",
    detail: (entry, decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.project_read_auto.basis", {
          project: projectLabel(entry, locale),
        }),
        scope: t("activityExplain.source.project_read_auto.scope", {
          coverage: readCoverage(decision?.effect, locale),
        }),
      };
    },
  },
  project_write_auto: {
    kind: "policy_allow",
    detail: (entry, decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.project_write_auto.basis", {
          project: projectLabel(entry, locale),
        }),
        scope: t("activityExplain.source.project_write_auto.scope", {
          subject: subjectOf(decision?.effect, locale),
        }),
      };
    },
  },
  mcp_bridge_auto: {
    kind: "policy_allow",
    detail: (_entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.mcp_bridge_auto.basis"),
        scope: t("activityExplain.source.mcp_bridge_auto.scope"),
      };
    },
  },
  mcp_bridge_read_auto: {
    kind: "policy_allow",
    detail: (_entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.mcp_bridge_read_auto.basis"),
        scope: t("activityExplain.source.mcp_bridge_read_auto.scope"),
      };
    },
  },
  skill_whitelist: {
    kind: "policy_allow",
    detail: (_entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.skill_whitelist.basis"),
        scope: skillScope(t),
      };
    },
  },
  skill_manual: {
    kind: "policy_allow",
    detail: (_entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.skill_manual.basis"),
        scope: skillScope(t),
      };
    },
  },
  global_context: {
    kind: "policy_allow",
    detail: (_entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.global_context.basis"),
        scope: t("activityExplain.noApprovalNeeded"),
      };
    },
  },
  command_output: {
    kind: "policy_allow",
    detail: (_entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.command_output.basis"),
        scope: t("activityExplain.noApprovalNeeded"),
      };
    },
  },
  bridge_catalog: {
    kind: "policy_allow",
    detail: (_entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.bridge_catalog.basis"),
        scope: t("activityExplain.noApprovalNeeded"),
      };
    },
  },
  directory_read_forever: {
    kind: "grant_allow",
    detail: (_entry, decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.directory_read_forever.basis"),
        scope: t("activityExplain.source.directory_read_forever.scope", {
          coverage: readCoverage(decision?.effect, locale),
        }),
      };
    },
  },
  directory_read_session: {
    kind: "grant_allow",
    detail: (_entry, decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.directory_read_session.basis"),
        scope: t("activityExplain.source.directory_read_session.scope", {
          coverage: readCoverage(decision?.effect, locale),
        }),
      };
    },
  },
  project_read_session: {
    kind: "grant_allow",
    detail: (entry, decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.project_read_session.basis", {
          project: projectLabel(entry, locale),
        }),
        scope: t("activityExplain.source.project_read_session.scope", {
          coverage: readCoverage(decision?.effect, locale),
        }),
      };
    },
  },
  write_30m_cached: {
    kind: "grant_allow",
    detail: (_entry, decision, locale) => {
      const t = tr(locale);
      const timed = timedGrant(decision?.effect, locale);
      return {
        basis: t("activityExplain.source.write_30m_cached.basis"),
        scope: timed
          ? t("activityExplain.source.write_30m_cached.scopeTimed", { timed })
          : t("activityExplain.source.write_30m_cached.scopeFallback"),
      };
    },
  },
  mcp_bridge_session: {
    kind: "grant_allow",
    detail: (_entry, decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.mcp_bridge_session.basis"),
        scope: t("activityExplain.source.mcp_bridge_session.scope", {
          subject: subjectOf(decision?.effect, locale),
        }),
      };
    },
  },
  allow_once: {
    kind: "user_allow",
    detail: (_entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.allow_once.basis"),
        scope: thisCallOnly(t),
      };
    },
  },
  allow_session: {
    kind: "user_allow",
    detail: (entry, decision, locale) => {
      const t = tr(locale);
      const issued = decision?.issued;
      const issuedScope = !issued
        ? thisCallOnly(t)
        : issued.kind === "session"
          ? t("activityExplain.source.allow_session.issuedSessionScope", {
              subject: issued.subject,
            })
          : thisCallOnly(t);
      if (entry.operationType === "mcp_bridge") {
        return { basis: t("activityExplain.source.allow_session.basis"), scope: issuedScope };
      }
      return {
        basis: t("activityExplain.source.allow_session.basis"),
        scope: issued
          ? t("activityExplain.source.allow_session.issuedReadScope", {
              grant: readGrant(issued, locale),
            })
          : thisCallOnly(t),
      };
    },
  },
  allow_forever: {
    kind: "user_allow",
    detail: (_entry, decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.allow_forever.basis"),
        scope: decision?.issued
          ? t("activityExplain.source.allow_forever.scopeIssued", {
              grant: readGrant(decision.issued, locale),
            })
          : thisCallOnly(t),
      };
    },
  },
  allow_write_30m: {
    kind: "user_allow",
    detail: (_entry, decision, locale) => {
      const t = tr(locale);
      const issued = decision?.issued;
      const timed = timedGrant(issued, locale);
      return {
        basis:
          issued?.kind === "timed"
            ? t("activityExplain.source.allow_write_30m.basisTimed", { minutes: issued.minutes })
            : t("activityExplain.source.allow_write_30m.basisLimited"),
        scope: timed
          ? t("activityExplain.source.allow_write_30m.scopeTimed", { timed })
          : t("activityExplain.source.allow_write_30m.scopeNotIssued"),
      };
    },
  },
  deny: {
    kind: "user_deny",
    detail: (_entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.deny.basis"),
        scope: noGrantKept(t),
      };
    },
  },
  timeout: {
    kind: "timeout",
    detail: (entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.timeout.basis", {
          seconds:
            entry.decision?.prompt?.timeoutSeconds ??
            (locale === "zh-CN" ? "设定时限" : "a configured number of"),
        }),
        scope: noGrantKept(t),
      };
    },
  },
  prompt_error: {
    kind: "prompt_error",
    detail: (_entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.prompt_error.basis"),
        scope: noGrantKept(t),
      };
    },
  },
  redline: {
    kind: "policy_deny",
    detail: (_entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.redline.basis"),
        scope: redlineScope(t),
      };
    },
  },
  redline_custom: {
    kind: "policy_deny",
    detail: (_entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.redline_custom.basis"),
        scope: redlineScope(t),
      };
    },
  },
  project_policy: {
    kind: "policy_deny",
    detail: (entry, _decision, locale) => {
      const t = tr(locale);
      const noun = t(OPERATION_NOUN_KEYS[entry.operationType]);
      return {
        basis: t("activityExplain.source.project_policy.basis", {
          project: projectLabel(entry, locale),
          noun,
        }),
        scope: t("activityExplain.source.project_policy.scope", { noun }),
      };
    },
  },
  mcp_bridge_disabled: {
    kind: "policy_deny",
    detail: (_entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.mcp_bridge_disabled.basis"),
        scope: t("activityExplain.source.mcp_bridge_disabled.scope"),
      };
    },
  },
  mcp_bridge_tool_blocked: {
    kind: "policy_deny",
    detail: (entry, _decision, locale) => ({
      basis: formatActivitySummary(entry.summary, locale),
      scope: tr(locale)("activityExplain.source.mcp_bridge_tool_blocked.scope"),
    }),
  },
  skill_disabled: {
    kind: "policy_deny",
    detail: (_entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.skill_disabled.basis"),
        scope: t("activityExplain.source.skill_disabled.scope"),
      };
    },
  },
  not_decided: {
    kind: "not_decided",
    detail: (entry, _decision, locale) => {
      const t = tr(locale);
      return {
        basis: t("activityExplain.source.not_decided.basis", {
          summary: formatActivitySummary(entry.summary, locale),
        }),
        scope: t("activityExplain.source.not_decided.scope"),
      };
    },
  },
  cached: { kind: "legacy" },
  mcp_bridge_busy: { kind: "legacy" },
  mcp_bridge_error: { kind: "legacy" },
};

const SOURCE_LABEL_KEYS: Record<string, TranslationKey> = {
  desktop_control_timed: "desktop.audit.timed",
  desktop_observe_session: "desktop.audit.observation",
  allow_desktop_control_timed: "desktop.audit.issuedControl",
  allow_desktop_observe_session: "desktop.audit.issuedObservation",
  desktop_unavailable: "desktop.audit.unavailable",
  desktop_frozen: "desktop.audit.frozen",
  desktop_protected: "desktop.audit.protected",
  desktop_changed: "desktop.audit.changed",
  desktop_tool_disabled: "desktop.audit.tool_disabled",
  desktop_revoked: "desktop.audit.revoked",
  desktop_expired: "desktop.audit.expired",
  desktop_stopped: "desktop.audit.stopped",
  desktop_disconnected: "desktop.audit.disconnected",
  desktop_cancelled: "desktop.audit.cancelled",
  project_read_auto: "activityExplain.source.project_read_auto.label",
  project_write_auto: "activityExplain.source.project_write_auto.label",
  mcp_bridge_auto: "activityExplain.source.mcp_bridge_auto.label",
  mcp_bridge_read_auto: "activityExplain.source.mcp_bridge_read_auto.label",
  skill_whitelist: "activityExplain.source.skill_whitelist.label",
  skill_manual: "activityExplain.source.skill_manual.label",
  global_context: "activityExplain.source.global_context.label",
  command_output: "activityExplain.source.command_output.label",
  bridge_catalog: "activityExplain.source.bridge_catalog.label",
  directory_read_forever: "activityExplain.source.directory_read_forever.label",
  directory_read_session: "activityExplain.source.directory_read_session.label",
  project_read_session: "activityExplain.source.project_read_session.label",
  write_30m_cached: "activityExplain.source.write_30m_cached.label",
  mcp_bridge_session: "activityExplain.source.mcp_bridge_session.label",
  allow_once: "activityExplain.source.allow_once.label",
  allow_session: "activityExplain.source.allow_session.label",
  allow_forever: "activityExplain.source.allow_forever.label",
  allow_write_30m: "activityExplain.source.allow_write_30m.label",
  deny: "activityExplain.source.deny.label",
  timeout: "activityExplain.source.timeout.label",
  prompt_error: "activityExplain.source.prompt_error.label",
  redline: "activityExplain.source.redline.label",
  redline_custom: "activityExplain.source.redline_custom.label",
  project_policy: "activityExplain.source.project_policy.label",
  mcp_bridge_disabled: "activityExplain.source.mcp_bridge_disabled.label",
  mcp_bridge_tool_blocked: "activityExplain.source.mcp_bridge_tool_blocked.label",
  skill_disabled: "activityExplain.source.skill_disabled.label",
  not_decided: "activityExplain.source.not_decided.label",
  cached: "activityExplain.source.cached.label",
  mcp_bridge_busy: "activityExplain.source.mcp_bridge_busy.label",
  mcp_bridge_error: "activityExplain.source.mcp_bridge_error.label",
};

/** Short name for the compact "审批来源" row; a source this build does not know shows its raw code. */
export function approvalSourceLabel(
  source: string,
  locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE
): string {
  const key = SOURCE_LABEL_KEYS[source];
  return key ? translate(locale, key) : source;
}

/** Fallback for a source this build does not know: read the recorded evidence on its own. */
function genericDetail(
  entry: ActivityEntry,
  decision: ActivityDecision | undefined,
  locale: ResolvedLocale
): Detail {
  const t = tr(locale);
  const effect = decision?.effect;
  const refused = decision?.verdict === "denied" || entry.status === "denied" || entry.status === "blocked";
  let scope = t("activityExplain.generic.scopeMissing");
  if (refused) {
    scope = noGrantKept(t);
  } else if (effect?.kind === "single") {
    scope = thisCallOnly(t);
  } else if (effect?.kind === "exempt") {
    scope = t("activityExplain.noApprovalNeeded");
  } else if (effect?.kind === "timed") {
    scope = timedGrant(effect, locale) ?? scope;
  } else if (effect?.kind === "session") {
    scope = t("activityExplain.generic.scopeSession", { subject: effect.subject });
  } else if (effect?.kind === "standing") {
    scope = effect.subject
      ? t("activityExplain.generic.scopeStandingSubject", { subject: effect.subject })
      : t("activityExplain.generic.scopeStanding");
  }
  return { basis: approvalSourceLabel(entry.approvalSource, locale), scope };
}

function isInconsistentDeny(entry: ActivityEntry): boolean {
  const kind = SOURCES[entry.approvalSource]?.kind;
  return (
    entry.decision?.verdict === "denied" &&
    (kind === "user_allow" || kind === "grant_allow" || kind === "policy_allow")
  );
}

function headlineOf(entry: ActivityEntry, locale: ResolvedLocale): string {
  const t = tr(locale);
  if (entry.decision?.desktopBlock && entry.status === "blocked") return t("activityExplain.headline.policyDeny");
  const kind = SOURCES[entry.approvalSource]?.kind;
  // Guard against records written before invalid prompt options were normalized to prompt_error.
  if (isInconsistentDeny(entry)) return t("activityExplain.headline.rejected");
  switch (kind) {
    case "timeout":
      return t("activityExplain.headline.timeout");
    case "prompt_error":
      return t("activityExplain.headline.promptError");
    case "user_deny":
      return t("activityExplain.headline.userDeny");
    case "not_decided":
      return t("activityExplain.headline.notDecided");
    case "policy_deny":
      return t("activityExplain.headline.policyDeny");
    case "grant_allow":
      return entry.approvalSource === "write_30m_cached" || entry.approvalSource === "desktop_control_timed"
        ? t("activityExplain.headline.timedGrant")
        : t("activityExplain.headline.existingGrant");
    case "user_allow":
      return t("activityExplain.headline.userAllow");
    case "policy_allow":
      return t("activityExplain.headline.policyAllow");
    default:
      return entry.decision?.verdict === "denied"
        ? t("activityExplain.headline.rejected")
        : t("activityExplain.headline.allowedFallback");
  }
}

function timingText(entry: ActivityEntry, locale: ResolvedLocale): string {
  const t = tr(locale);
  const parts: string[] = [];
  if (entry.decision?.prompt) {
    parts.push(
      t("activityExplain.timing.waitWithPrompt", {
        duration: formatDuration(entry.waitMs, locale),
        seconds: entry.decision.prompt.timeoutSeconds,
      })
    );
  } else if (entry.waitMs > 0) {
    parts.push(
      t("activityExplain.timing.wait", { duration: formatDuration(entry.waitMs, locale) })
    );
  } else {
    parts.push(t("activityExplain.timing.noPrompt"));
  }
  if (entry.durationMs !== undefined) {
    parts.push(
      t("activityExplain.timing.total", { duration: formatDuration(entry.durationMs, locale) })
    );
  }
  return parts.join(" · ");
}

function withReason(outcome: string, summary: string, locale: ResolvedLocale): string {
  const reason = summary.trim();
  return reason ? translate(locale, "activityExplain.result.withReason", { outcome, reason }) : outcome;
}

function resultText(entry: ActivityEntry, locale: ResolvedLocale): string {
  const t = tr(locale);
  const block = entry.decision?.desktopBlock;
  const summary = block ? approvalSourceLabel(`desktop_${block}`, locale) : formatActivitySummary(entry.summary, locale);
  switch (entry.execution) {
    case "succeeded":
      return t("activityExplain.result.succeeded");
    case "not_run":
      return t("activityExplain.result.notRun");
    case "unknown":
      return withReason(t("activityExplain.result.unknownOutcome"), summary, locale);
    case "failed":
      return withReason(t("activityExplain.result.failedOutcome"), summary, locale);
    default:
      return withReason(
        entry.status === "error"
          ? t("activityExplain.result.errorOutcome")
          : t("activityExplain.result.unrecordedOutcome"),
        summary,
        locale
      );
  }
}

/** 回查浮窗当时展示的选项与本次所选的影响说明；旧记录只记了 timeoutSeconds 时不倒推选项。 */
function promptOptionLines(
  entry: ActivityEntry,
  prompt: ActivityPromptSnapshot,
  locale: ResolvedLocale
): {
  originLines: ActivityExplanationLine[];
  optionLine: ActivityExplanationLine;
  channelLine: ActivityExplanationLine;
} {
  const t = tr(locale);
  const channelLine: ActivityExplanationLine = {
    label: t("activityExplain.label.channel"),
    text: approvalChannelNote(locale),
  };
  if (!Array.isArray(prompt.options)) {
    return {
      originLines: [],
      optionLine: {
        label: t("activityExplain.label.options"),
        text: t("activityExplain.prompt.olderNote", { seconds: prompt.timeoutSeconds }),
      },
      channelLine,
    };
  }

  const offered = t("activityExplain.prompt.offered", {
    options: prompt.options
      .map((option) => t("activityExplain.prompt.optionQuote", { label: option.label }))
      .join(" / "),
  });
  const originLines: ActivityExplanationLine[] = [
    {
      label: t("activityExplain.label.origin"),
      text: prompt.origin || t("activityExplain.promptOriginFallback"),
    },
    ...(prompt.targetScope
      ? [{ label: t("activityExplain.label.targetScope"), text: prompt.targetScope }]
      : []),
    {
      label: t("activityExplain.label.reason"),
      text: prompt.reason ?? t("activityExplain.promptNoReason"),
    },
  ];

  let detail: string;
  if (entry.approvalSource === "timeout") {
    detail = t("activityExplain.prompt.timeoutDetail", { seconds: prompt.timeoutSeconds });
  } else if (entry.approvalSource === "prompt_error") {
    detail = t("activityExplain.prompt.promptErrorDetail");
  } else {
    const chosen = prompt.options.find((option) => option.id === entry.approvalSource);
    if (chosen && (entry.decision?.verdict !== "denied" || chosen.id === "deny")) {
      detail = t("activityExplain.prompt.chosenDetail", {
        label: chosen.label,
        impact: chosen.impact,
        validity: chosen.validity,
        note: chosen.id === "allow_write_30m" ? t("activityExplain.prompt.write30mNote") : "",
      });
    } else {
      detail = t("activityExplain.prompt.notEffectiveDetail");
    }
  }

  return {
    originLines,
    optionLine: { label: t("activityExplain.label.options"), text: `${offered}${detail}` },
    channelLine,
  };
}

export function explainActivity(
  entry: ActivityEntry,
  locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE
): ActivityExplanation {
  const t = tr(locale);
  if (!entry.decision && entry.execution === undefined) {
    return {
      headline: t("activityExplain.incomplete.headline"),
      incomplete: true,
      lines: [
        {
          label: t("activityExplain.incomplete.label"),
          text: t("activityExplain.incomplete.text", {
            source: approvalSourceLabel(entry.approvalSource, locale),
          }),
        },
      ],
    };
  }

  const prompt = entry.decision?.prompt;
  const inconsistent = isInconsistentDeny(entry);
  const rule = inconsistent
    ? genericDetail
    : (SOURCES[entry.approvalSource]?.detail ?? genericDetail);
  const detail = rule(entry, entry.decision, locale);
  let basis = inconsistent
    ? t("activityExplain.prompt.inconsistentDeny", {
        source: approvalSourceLabel(entry.approvalSource, locale),
      })
    : detail.basis;

  // 新快照记录的回查直接引用当时按钮原文，与实际提供给人的选项字面一致；旧快照没有 options 时保持原说明。
  if (!inconsistent && prompt && Array.isArray(prompt.options)) {
    const chosen = prompt.options.find((option) => option.id === entry.approvalSource);
    if (
      chosen &&
      chosen.id !== "deny" &&
      entry.decision?.verdict === "allowed" &&
      SOURCES[entry.approvalSource]?.kind === "user_allow"
    ) {
      basis = t("activityExplain.prompt.chosenBasis", { label: chosen.label });
    }
  }

  const lines: ActivityExplanationLine[] = [
    { label: t("activityExplain.label.basis"), text: basis },
  ];
  const optionLines = prompt ? promptOptionLines(entry, prompt, locale) : undefined;
  if (optionLines) lines.push(...optionLines.originLines);
  lines.push({ label: t("activityExplain.label.scope"), text: detail.scope });
  if (optionLines) lines.push(optionLines.optionLine, optionLines.channelLine);
  lines.push(
    { label: t("activityExplain.label.time"), text: timingText(entry, locale) },
    { label: t("activityExplain.label.result"), text: resultText(entry, locale) }
  );

  return {
    headline: headlineOf(entry, locale),
    incomplete: false,
    lines,
  };
}
