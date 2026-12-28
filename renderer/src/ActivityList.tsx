import React, { useState } from "react";
import { Activity, ChevronRight, Copy } from "lucide-react";
import type { ActivityEntry } from "./types";
import { approvalSourceLabel, explainActivity } from "./activityExplanation";
import { useI18n } from "./i18n";
import { formatActivitySummary, formatActivityTarget } from "./utils/localeMessages";
import type { TranslationKey } from "../../src/core/i18n";

const OPERATION_TYPE_KEYS: Record<ActivityEntry["operationType"], TranslationKey> = {
  read: "activity.op.read",
  write: "activity.op.write",
  command: "activity.op.command",
  context: "activity.op.context",
  skill: "activity.op.skill",
  mcp_bridge: "activity.op.mcp_bridge",
  unknown: "activity.op.unknown",
};

const STATUS_PILL: Record<ActivityEntry["status"], { className: string; labelKey: TranslationKey }> = {
  allowed: { className: "pill-emerald", labelKey: "activity.status.allowed" },
  denied: { className: "pill-amber", labelKey: "activity.status.denied" },
  blocked: { className: "pill-rose", labelKey: "activity.status.blocked" },
  error: { className: "pill-rose", labelKey: "activity.status.error" },
};

const EXECUTION_KEYS: Record<"succeeded" | "failed" | "not_run" | "unknown", TranslationKey> = {
  succeeded: "activity.execution.succeeded",
  failed: "activity.execution.failed",
  not_run: "activity.execution.not_run",
  unknown: "activity.execution.unknown",
};

function formatClock(ts: number, locale: string): string {
  return new Date(ts).toLocaleTimeString(locale, {
    hour12: false,
  });
}

function formatDateTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export const ActivityList: React.FC<{
  activities: ActivityEntry[];
  onCopy?: (text: string, label: string) => void;
  onReplay: (id: string) => void;
}> = ({ activities, onCopy, onReplay }) => {
  const { t, locale } = useI18n();
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const visible = activities.filter(item =>
    (filter === "all" || (filter === "failed" ? item.execution === "failed" || item.status === "error"
      : item.status === "blocked" || item.status === "denied")) &&
    [
      item.tool,
      item.target,
      formatActivityTarget(item.target, locale),
      item.summary,
      formatActivitySummary(item.summary, locale),
    ].join(" ").toLowerCase().includes(query.trim().toLowerCase())
  );

  return (
    <div className="card activity-card">
      <div className="card-header">
        <h2 className="card-title">
          <Activity size={16} /> {t("activity.list.title")}
        </h2>
        <div className="activity-filters">
          <input type="search" aria-label={t("activity.list.searchAria")} placeholder={t("activity.list.searchPlaceholder")} className="input" value={query} onChange={e => setQuery(e.target.value)} />
          <select aria-label={t("activity.list.filterAria")} className="input" value={filter} onChange={e => setFilter(e.target.value)}>
            <option value="all">{t("activity.list.filterAll", { count: activities.length })}</option>
            <option value="failed">{t("activity.list.filterFailed")}</option>
            <option value="blocked">{t("activity.list.filterBlocked")}</option>
          </select>
        </div>
      </div>

      {activities.length === 0 ? (
        <div className="activity-empty">
          {t("activity.list.empty")}
        </div>
      ) : (
        <div className="activity-list">
          {!visible.length && <p className="activity-empty">{t("activity.list.noMatches")}</p>}
          {visible.map((item) => {
            const expanded = item.id === expandedId;
            const status = STATUS_PILL[item.status];
            const execution = item.execution ?? "unknown";
            const result = t(EXECUTION_KEYS[execution] ?? "activity.execution.unknown");
            const explanation = explainActivity(item, locale);
            const wait = Number.isFinite(item.waitMs)
              ? `${item.waitMs}ms`
              : t("activity.detail.waitUnknown");
            const displaySummary = formatActivitySummary(item.summary, locale);
            const displayTarget = formatActivityTarget(item.target, locale);
            return (
              <div className={`activity-item${expanded ? " expanded" : ""}`} key={item.id}>
                <button
                  type="button"
                  className="activity-row"
                  aria-expanded={expanded}
                  title={expanded ? t("activity.list.collapseTitle") : t("activity.list.expandTitle")}
                  onClick={() => setExpandedId(expanded ? null : item.id)}
                >
                  <ChevronRight size={14} className="activity-chevron" />
                  <span className="activity-time">{formatClock(item.timestamp, locale)}</span>
                  <span className="activity-tool" title={item.tool}>{item.tool}</span>
                  <span className="activity-brief">
                    <span className="activity-summary">{displaySummary}</span>
                    <span className="activity-target">{displayTarget}</span>
                  </span>
                  <span className={`pill ${status.className}`} title={t("activity.status.title")}>
                    {item.status === "allowed" && Number.isFinite(item.waitMs) ? `${t(status.labelKey)} (${item.waitMs}ms)` : t(status.labelKey)}
                  </span>
                  <span className={`pill ${execution === "failed" ? "pill-rose" : execution === "succeeded" ? "pill-emerald" : "pill-muted"}`} title={t("activity.execution.title")}>
                    {execution === "not_run" ? result : t("activity.execution.prefixFormat", { result })}
                  </span>
                </button>

                {expanded && (
                  <div className="activity-expanded-body">
                    <button className="btn btn-sm replay-open-guide-btn" onClick={() => onReplay(item.id)}>
                      {t("activity.replay.open")} <ChevronRight size={14} />
                    </button>
                    <dl className="activity-detail">
                    <dt>{t("activity.detail.time")}</dt>
                    <dd className="activity-mono">{formatDateTime(item.timestamp)}</dd>
                    <dt>{t("activity.detail.project")}</dt>
                    <dd>{item.projectName ?? t("activity.detail.noProject")}</dd>
                    <dt>{t("activity.detail.operationType")}</dt>
                    <dd>{t(OPERATION_TYPE_KEYS[item.operationType])}</dd>
                    <dt>{t("activity.detail.approvalSource")}</dt>
                    <dd>{approvalSourceLabel(item.approvalSource, locale)}</dd>
                    <div className="activity-detail-block">
                      <dt>{t("activity.detail.explanation")}</dt>
                      <dd>
                        {explanation.incomplete ? (
                          // Written by an earlier version: say so instead of guessing from today's grants.
                          <p className="activity-explain-note">{explanation.lines[0].text}</p>
                        ) : (
                          <>
                            <p className="activity-explain-headline">{explanation.headline}</p>
                            <dl className="activity-explain">
                              {explanation.lines.map((line) => (
                                <div className="activity-explain-row" key={line.label}>
                                  <dt>{line.label}</dt>
                                  <dd className="activity-wrap">{line.text}</dd>
                                </div>
                              ))}
                            </dl>
                          </>
                        )}
                      </dd>
                    </div>
                    <dt>{t("activity.detail.duration")}</dt>
                    <dd>
                      {item.durationMs !== undefined
                        ? t("activity.detail.waitAndDuration", { wait, duration: item.durationMs })
                        : t("activity.detail.waitOnly", { wait })}
                    </dd>
                    <dt>{t("activity.detail.tool")}</dt>
                    <dd className="activity-mono activity-wrap">{item.tool}</dd>
                    <div className="activity-detail-block">
                      <dt>{t("activity.detail.target")}</dt>
                      <dd className="activity-mono activity-wrap">{displayTarget}</dd>
                    </div>
                    <div className="activity-detail-block">
                      <dt>{t("activity.detail.summary")}</dt>
                      <dd className="activity-wrap">{displaySummary}</dd>
                    </div>
                    {item.metrics && Object.keys(item.metrics).length > 0 && (
                      <div className="activity-detail-block">
                        <dt>{t("activity.detail.metrics")}</dt>
                        <dd className="activity-metrics">
                          {Object.entries(item.metrics).map(([key, value]) => (
                            <span className="activity-metric-chip" key={key}>
                              {key}: <strong>{String(value)}</strong>
                            </span>
                          ))}
                        </dd>
                      </div>
                    )}
                    {item.argsPreview !== undefined && (
                      <div className="activity-detail-block">
                        <dt>{t("activity.detail.args")}</dt>
                        <dd className="activity-preview-wrap">
                          <pre className="activity-preview">{item.argsPreview}</pre>
                        </dd>
                      </div>
                    )}
                    {item.responsePreview !== undefined && (
                      <div className="activity-detail-block">
                        <dt>{t("activity.detail.response")}</dt>
                        <dd className="activity-preview-wrap">
                          <div className="activity-preview-toolbar">
                            <span className="pill pill-muted">
                              {item.responseTruncated
                                ? t("activity.detail.responseTruncated", { chars: item.responseChars ?? 0 })
                                : t("activity.detail.responseChars", { chars: item.responseChars ?? item.responsePreview.length })}
                            </span>
                            {onCopy && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => onCopy(item.responsePreview ?? "", t("activity.detail.copyPreviewLabel"))}
                              >
                                <Copy size={12} /> {t("activity.detail.copyPreview")}
                              </button>
                            )}
                          </div>
                          <pre className="activity-preview">{item.responsePreview}</pre>
                        </dd>
                      </div>
                    )}
                    </dl>

                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
