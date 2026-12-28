import React, { useMemo, useState } from "react";
import { AlertTriangle, BookOpen, CheckCircle2, HelpCircle, MinusCircle, XCircle } from "lucide-react";
import type { ActivityEntry } from "./types";
import {
  buildActivityReplay,
  redactReplayText,
  type ReplayStep,
  type ReplayStepStatus,
  type ReplayStepId,
} from "../../src/core/activity-replay";
import { StationArt } from "./learning/Lesson";
import { explainActivity } from "./activityExplanation";
import { useI18n } from "./i18n";
import { formatActivitySummary, formatActivityTarget } from "./utils/localeMessages";
import type { TranslateFn, TranslationKey } from "../../src/core/i18n";

export interface ActivityReplayPanelProps {
  entry: ActivityEntry;
  recordPayloadPreview?: boolean;
  onOpenGuide?: () => void;
}

const STATUS_PILL_CLASS: Record<ReplayStepStatus, string> = {
  passed: "pill-emerald",
  skipped: "pill-muted",
  rejected: "pill-amber",
  failed: "pill-rose",
  unknown: "pill-blue",
};

const STAGE_NAME_KEYS: Record<ReplayStepId, TranslationKey> = {
  web_request: "replayPanel.stage.web_request",
  reach_hub: "replayPanel.stage.reach_hub",
  entry_check: "replayPanel.stage.entry_check",
  permission_decision: "replayPanel.stage.permission_decision",
  desktop_prompt: "replayPanel.stage.desktop_prompt",
  tool_execution: "replayPanel.stage.tool_execution",
  response_return: "replayPanel.stage.response_return",
};

const RESULT_NAME_KEYS: Record<ReplayStepStatus, TranslationKey> = {
  passed: "replayPanel.result.passed",
  skipped: "replayPanel.result.skipped",
  rejected: "replayPanel.result.rejected",
  failed: "replayPanel.result.failed",
  unknown: "replayPanel.result.unknown",
};

function StepStatusIcon({ status }: { status: ReplayStepStatus }) {
  switch (status) {
    case "passed":
      return <CheckCircle2 size={15} className="replay-icon-emerald" aria-hidden="true" />;
    case "skipped":
      return <MinusCircle size={15} className="replay-icon-muted" aria-hidden="true" />;
    case "rejected":
      return <XCircle size={15} className="replay-icon-amber" aria-hidden="true" />;
    case "failed":
      return <AlertTriangle size={15} className="replay-icon-rose" aria-hidden="true" />;
    case "unknown":
    default:
      return <HelpCircle size={15} className="replay-icon-blue" aria-hidden="true" />;
  }
}

/** 本地 YYYY-MM-DD HH:MM:SS 确定性格式化，与活动详情时间格式一致。 */
function formatDateTime(ts: number, t: TranslateFn): string {
  if (!Number.isFinite(ts)) return t("replayPanel.invalidTimestamp");
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 单条活动记录的只读回放面板：只接收当前这一条 entry，用纯函数同步计算七步判定过程。
 * 不发起网络请求、不调用 IPC、不读磁盘、不重跑工具、不重新申请权限；放行依据直接复用
 * `explainActivity(entry, locale)` 保证与上方「判定说明」同源一致，所有文本再经二次凭据脱敏。
 */
export const ActivityReplayPanel: React.FC<ActivityReplayPanelProps> = ({
  entry,
  recordPayloadPreview,
  onOpenGuide,
}) => {
  const { t, locale } = useI18n();
  const localizedEntry = useMemo(
    () => ({
      ...entry,
      summary: formatActivitySummary(entry.summary, locale),
      target: formatActivityTarget(entry.target, locale),
    }),
    [entry, locale]
  );
  const replay = useMemo(() => buildActivityReplay(localizedEntry, locale), [localizedEntry, locale]);
  const explanation = useMemo(() => explainActivity(entry, locale), [entry, locale]);

  const [selectedId, setSelectedId] = useState<ReplayStepId>();
  const selected =
    replay.steps.find((s) => s.id === selectedId) ??
    replay.steps.find((s) => s.status === "rejected" || s.status === "failed") ??
    replay.steps.find((s) => s.id === "tool_execution") ??
    replay.steps[0];

  const renderStepBody = (step: ReplayStep) => (
    <div className="replay-step-body">
      <div className="replay-step-head">
        <StepStatusIcon status={step.status} />
        <span className="replay-step-title">{step.title}</span>
        <span className={`pill ${STATUS_PILL_CLASS[step.status]}`}>{step.statusLabel}</span>
      </div>
      {step.id === "permission_decision" && (
        <p className="replay-step-detail">
          {redactReplayText(explanation.lines[0]?.text ?? explanation.headline, locale)}
        </p>
      )}
      {step.id !== "permission_decision" && <p className="replay-step-detail">{step.detail}</p>}
      <details key={step.id} className="learn-evidence">
        <summary>{t("replayPanel.evidenceSummary")}</summary>
        <div className="replay-step-basis">{step.basisLabel}</div>
        {step.id === "permission_decision" && <p className="replay-step-detail">{step.detail}</p>}

        {step.id === "desktop_prompt" && step.promptOptionLabels && step.promptOptionLabels.length > 0 && (
          <div className="replay-option-chips" aria-label={t("replayPanel.optionsAria")}>
            {step.promptOptionLabels.map((label, idx) => (
              <span className="replay-option-chip" key={`${label}-${idx}`}>
                {label}
              </span>
            ))}
          </div>
        )}

        {step.id === "permission_decision" && (
          <div className="replay-basis-block" data-testid="replay-permission-basis">
            <div className="replay-basis-title">{t("replayPanel.basisTitle")}</div>
            {explanation.incomplete ? (
              <p className="activity-explain-note">
                {redactReplayText(
                  explanation.lines[0]?.text ?? t("replayPanel.insufficientBasis"),
                  locale
                )}
              </p>
            ) : (
              <>
                <p className="activity-explain-headline">
                  {redactReplayText(explanation.headline, locale)}
                </p>
                <dl className="activity-explain">
                  {explanation.lines.map((line, idx) => (
                    <div className="activity-explain-row" key={`${line.label}-${idx}`}>
                      <dt>{line.label}</dt>
                      <dd className="activity-wrap">{redactReplayText(line.text, locale)}</dd>
                    </div>
                  ))}
                </dl>
              </>
            )}
          </div>
        )}

        {step.unknownNotes.length > 0 && (
          <div className="replay-unknown-block">
            <div className="replay-unknown-title">{t("replayPanel.unknownTitle")}</div>
            <ul className="replay-unknown-list">
              {step.unknownNotes.map((note, idx) => (
                <li key={idx}>{redactReplayText(note, locale)}</li>
              ))}
            </ul>
          </div>
        )}
      </details>
    </div>
  );

  return (
    <section
      className="activity-replay-panel"
      data-testid="activity-replay-panel"
      data-activity-id={replay.activityId}
      aria-label={t("replayPanel.aria")}
    >
      <div className="learn-replay-heading">
        <div>
          <h4 className="replay-verdict-title">{replay.verdictTitle}</h4>
          <div className="replay-target-line">
            {t("replayPanel.targetLine", { target: replay.target })}
          </div>
        </div>
        {onOpenGuide && (
          <button type="button" className="btn btn-sm replay-open-guide-btn" onClick={onOpenGuide}>
            <BookOpen size={13} /> {t("replayPanel.openGuide")}
          </button>
        )}
      </div>
      <div className="learn-trace">
        <div className="learn-rail" aria-label={t("replayPanel.railAria")}>
          {replay.steps.map((step) => (
            <button
              key={step.id}
              data-step-id={step.id}
              data-status={step.status}
              aria-pressed={selected.id === step.id}
              onClick={() => setSelectedId(step.id)}
            >
              <StepStatusIcon status={step.status} />
              <span>{t(STAGE_NAME_KEYS[step.id])}</span>
              <small>{t(RESULT_NAME_KEYS[step.status])}</small>
            </button>
          ))}
        </div>
        <div aria-live="polite" className={`replay-step-${selected.status}`}>
          <StationArt
            station={
              (
                {
                  web_request: 0,
                  reach_hub: 1,
                  entry_check: 2,
                  permission_decision: 2,
                  desktop_prompt: 2,
                  tool_execution: 3,
                  response_return: 0,
                } as const
              )[selected.id]
            }
            failed={selected.status === "rejected" || selected.status === "failed"}
            external={replay.operationType === "mcp_bridge"}
          />
          {renderStepBody(selected)}
        </div>
      </div>
      <details className="learn-evidence">
        <summary>{t("replayPanel.detailsSummary")}</summary>
        <div className="replay-panel-top">
          <span className="pill pill-blue">{t("replayPanel.readonlyBadge")}</span>
          <span className="replay-recorded-at">
            {t("replayPanel.recordedAt", { time: formatDateTime(replay.recordedAt, t) })}
          </span>
          <span className="replay-activity-tool mono">{replay.tool}</span>
        </div>

        <p className="replay-principle">{replay.principleNote}</p>

        {replay.legacySimplified && (
          <div className="inline-notice inline-notice-amber replay-legacy-notice">
            {t("replayPanel.legacyNotice")}
          </div>
        )}

        {recordPayloadPreview === false && (
          <div className="replay-preview-off-note">{t("replayPanel.previewOffNote")}</div>
        )}

        <div className="replay-timing">
          {replay.totalDurationMs !== null || replay.promptWaitMs !== null ? (
            <>
              {replay.totalDurationMs !== null && (
                <span>{t("replayPanel.totalDuration", { ms: replay.totalDurationMs })}</span>
              )}
              {replay.promptWaitMs !== null && (
                <span>{t("replayPanel.promptWait", { ms: replay.promptWaitMs })}</span>
              )}
            </>
          ) : (
            <span>{t("replayPanel.noTiming")}</span>
          )}
        </div>

        {replay.hasAnyPreview ? (
          <div className="replay-previews">
            <div className="replay-previews-title">{t("replayPanel.previewsTitle")}</div>
            {replay.argsPreview !== undefined && (
              <div className="replay-preview-item">
                <div className="replay-preview-label">{t("replayPanel.argsLabel")}</div>
                <pre className="activity-preview">{replay.argsPreview}</pre>
              </div>
            )}
            {replay.responsePreview !== undefined && (
              <div className="replay-preview-item">
                <div className="replay-preview-toolbar">
                  <span className="replay-preview-label">{t("replayPanel.responseLabel")}</span>
                  <span className="pill pill-muted">
                    {replay.responseTruncated
                      ? t("replayPanel.responseTruncated", { chars: replay.responseChars ?? 0 })
                      : t("replayPanel.responseChars", {
                          chars: replay.responseChars ?? replay.responsePreview.length,
                        })}
                  </span>
                </div>
                <pre className="activity-preview">{replay.responsePreview}</pre>
              </div>
            )}
          </div>
        ) : (
          <div className="replay-no-preview-note">{t("replayPanel.noPreviewNote")}</div>
        )}
      </details>
    </section>
  );
};
