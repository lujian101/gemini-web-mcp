import React, { useState } from "react";
import {
  AlertTriangle,
  Check,
  FileDiff,
  FileText,
  RefreshCw,
  Trash2,
  User,
  X,
} from "lucide-react";
import { useI18n } from "./i18n";
import {
  formatDraftActionError,
  formatDraftConflictReason,
  formatDraftFieldChangeLabel,
  formatDraftFieldValue,
  formatDraftScopeDescription,
  formatDraftTargetLabel,
} from "../../src/core/prompt-view-text";
import type { TranslateFn } from "../../src/core/i18n";
import type { HubSnapshot, PromptDraftRebasePreview, PromptDraftView } from "./types";

export interface DraftActionResult {
  ok: boolean;
  code?: string;
  error?: string;
}

export interface RebasePreviewActionResult {
  ok: boolean;
  code?: string;
  error?: string;
  preview?: PromptDraftRebasePreview;
}

interface Props {
  drafts: PromptDraftView[];
  projects: HubSnapshot["projects"];
  onReject: (draftId: string, note?: string) => Promise<DraftActionResult>;
  onDelete: (draftId: string) => Promise<DraftActionResult>;
  /** 桌面批准发布回调（仅桌面 IPC 提供）。 */
  onApprove?: (
    draftId: string,
    options?: { note?: string; expectedCurrentRevision?: number | null }
  ) => Promise<DraftActionResult>;
  /** 桌面重新比对并更新草稿基线回调（只更新草稿，不改生效正文）。 */
  onRebase?: (
    draftId: string,
    options?: { expectedCurrentRevision?: number | null }
  ) => Promise<DraftActionResult>;
  /** 纯读取实时差异预览；未提供时用卡片内 freshness.liveDiff 兜底展示。 */
  onPreviewRebase?: (draftId: string) => Promise<RebasePreviewActionResult>;
  /** 版本历史回滚卡片插槽（或在外层单独挂载）。 */
  extraSection?: React.ReactNode;
}

type FilterStatus = "pending" | "all" | "rejected" | "published";

const ACTIVITY_STATUS_KEYS = {
  allowed: "activity.status.allowed",
  denied: "activity.status.denied",
  blocked: "activity.status.blocked",
  error: "activity.status.error",
} as const;

const ACTIVITY_EXECUTION_KEYS = {
  succeeded: "activity.execution.succeeded",
  failed: "activity.execution.failed",
  not_run: "activity.execution.not_run",
  unknown: "activity.execution.unknown",
} as const;

function renderDiffLines(lines: Array<{ type: string; text: string }>, t: TranslateFn, maxLines = 200) {
  return (
    <div className="source-diff-view" style={{ maxHeight: 260 }}>
      {lines.slice(0, maxLines).map((line, idx) => (
        <div
          key={idx}
          className={`source-diff-line ${
            line.type === "add"
              ? "source-diff-add"
              : line.type === "del"
                ? "source-diff-del"
                : line.type === "skip"
                  ? "source-diff-skip"
                  : "source-diff-context"
          }`}
        >
          <span className="source-diff-marker">
            {line.type === "add" ? "+" : line.type === "del" ? "-" : line.type === "skip" ? "…" : " "}
          </span>
          <span className="source-diff-text">{line.text || " "}</span>
        </div>
      ))}
      {lines.length > maxLines && (
        <div className="source-diff-skip" style={{ padding: 4 }}>
          {t("drafts.diff.truncated", { max: maxLines })}
        </div>
      )}
    </div>
  );
}

const DraftCard: React.FC<{
  draft: PromptDraftView;
  resolveProject: (id: string) => { name: string } | undefined;
  onReject: Props["onReject"];
  onDelete: Props["onDelete"];
  onApprove?: Props["onApprove"];
  onRebase?: Props["onRebase"];
  onPreviewRebase?: Props["onPreviewRebase"];
}> = ({ draft, resolveProject, onReject, onDelete, onApprove, onRebase, onPreviewRebase }) => {
  const { t, locale } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectNote, setRejectNote] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [showFullText, setShowFullText] = useState(false);
  const [rebaseOpen, setRebaseOpen] = useState(false);
  const [rebasePreview, setRebasePreview] = useState<PromptDraftRebasePreview | null>(null);

  const formatDateTime = (ts: number) => new Date(ts).toLocaleString(locale, { hour12: false });
  const statusLabel =
    draft.status === "pending"
      ? { label: t("drafts.status.pending"), cls: "pill-amber" }
      : draft.status === "published"
        ? { label: t("drafts.status.published"), cls: "pill-emerald" }
        : { label: t("drafts.status.rejected"), cls: "pill-muted" };
  const useLiveDiff =
    draft.status === "pending" && !draft.freshness.fresh && Boolean(draft.freshness.liveDiff);
  const diffToShow = useLiveDiff ? draft.freshness.liveDiff! : draft.diff;
  const targetLabel = formatDraftTargetLabel(
    draft.target,
    draft.baseFields.title,
    draft.resultingPreview.title,
    t
  );
  const scopeDescription = formatDraftScopeDescription(
    draft.resultingPreview.scope,
    draft.resultingPreview.projectId,
    resolveProject,
    t
  );

  const openRebaseConfirm = async () => {
    setError(null);
    setNotice(null);
    setRejectOpen(false);
    setDeleteOpen(false);
    setBusy(true);
    try {
      if (onPreviewRebase) {
        const res = await onPreviewRebase(draft.id);
        if (!res.ok || !res.preview) {
          setError(res.error ?? t("drafts.error.readLiveDiff"));
          return;
        }
        setRebasePreview(res.preview);
      } else {
        const currentContent = draft.freshness.currentContent ?? draft.baseContent;
        const currentFields = {
          title: draft.baseFields.title,
          enabled: draft.baseFields.enabled,
          order: draft.baseFields.order,
          maxChars: draft.baseFields.maxChars,
        };
        setRebasePreview({
          draftId: draft.id,
          canRebase: draft.status === "pending" && Boolean(draft.freshness.currentContent !== null || draft.target.kind === "new_module"),
          reasons: draft.freshness.conflictReasons,
          targetExists: draft.freshness.currentContent !== null || draft.target.kind === "new_module",
          scopeMatches: true,
          currentContent,
          currentRevision: draft.freshness.currentRevision,
          currentFields,
          currentScopeFingerprint: draft.freshness.currentScopeFingerprint ?? draft.baseScopeFingerprint,
          proposedContent: draft.resultingPreview.content,
          proposedFields: {
            title: draft.resultingPreview.title,
            enabled: draft.resultingPreview.enabled,
            order: draft.resultingPreview.order,
            maxChars: draft.resultingPreview.maxChars,
          },
          resultingFieldChanges: draft.fieldChanges,
          resultingDiff: draft.freshness.liveDiff ?? draft.diff,
        });
      }
      setRebaseOpen(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="draft-card">
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          <span className={`pill ${statusLabel.cls}`}>{statusLabel.label}</span>
          {draft.status === "pending" && (
            <span className={`pill ${draft.freshness.fresh ? "pill-emerald" : "pill-rose"}`}>
              {draft.freshness.fresh ? t("drafts.freshness.fresh") : t("drafts.freshness.stale")}
            </span>
          )}
          <strong style={{ fontSize: 13.5 }}>{targetLabel}</strong>
        </div>
        <span style={{ fontSize: 12, color: "var(--text-dim)" }}>
          {t("drafts.proposedAt", { time: formatDateTime(draft.createdAt) })}
        </span>
      </div>

      <div className="draft-meta-grid">
        <div>
          <User size={12} /> <strong>{t("drafts.proposer")}</strong>: {draft.proposerLabel}
          {t("drafts.proposerTokenSuffix", { tokenId: draft.proposerTokenId })}
        </div>
        <div>
          <FileText size={12} /> <strong>{t("drafts.targetScope")}</strong>: {scopeDescription}
        </div>
        <div>
          <FileDiff size={12} /> <strong>{t("drafts.versionBinding")}</strong>: {t("drafts.versionBinding.base")}{" "}
          {draft.baseRevision !== null ? draft.baseRevision : t("drafts.versionBinding.new")} · {t("drafts.versionBinding.current")}{" "}
          {draft.freshness.currentRevision !== null ? draft.freshness.currentRevision : t("drafts.versionBinding.currentNone")}
        </div>
      </div>

      <div className="draft-rationale-box">
        <div style={{ fontWeight: 600, fontSize: 12.5 }}>{t("drafts.rationaleTitle")}</div>
        <div style={{ fontSize: 12.5, whiteSpace: "pre-wrap" }}>{draft.rationale}</div>
        {draft.evidenceSummaries.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 6 }}>
            {draft.evidenceSummaries.map((ev) => {
              const statusText =
                ACTIVITY_STATUS_KEYS[ev.status as keyof typeof ACTIVITY_STATUS_KEYS]
                  ? t(ACTIVITY_STATUS_KEYS[ev.status as keyof typeof ACTIVITY_STATUS_KEYS])
                  : ev.status;
              const executionText = ev.execution
                ? ACTIVITY_EXECUTION_KEYS[ev.execution as keyof typeof ACTIVITY_EXECUTION_KEYS]
                  ? t(ACTIVITY_EXECUTION_KEYS[ev.execution as keyof typeof ACTIVITY_EXECUTION_KEYS])
                  : ev.execution
                : null;
              return (
                <div key={ev.id} style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  {t("drafts.evidenceLine", { tool: ev.tool, time: formatDateTime(ev.timestamp), status: statusText })}
                  {executionText ? t("drafts.evidenceExecutionSuffix", { execution: executionText }) : ""}
                  ): {ev.summary}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {!draft.freshness.fresh && draft.status === "pending" && (
        <div className="inline-notice inline-notice-rose" style={{ flexDirection: "column", alignItems: "stretch", gap: 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
            <AlertTriangle size={14} /> {t("drafts.stale.title")}
          </div>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {draft.freshness.conflictReasons.map((r, idx) => (
              <li key={idx}>{formatDraftConflictReason(r, t)}</li>
            ))}
          </ul>
          <div style={{ fontSize: 12 }}>
            {t("drafts.stale.guidance")}
          </div>
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ fontSize: 12, fontWeight: 600 }}>
          {t("drafts.fieldChanges", { count: draft.fieldChanges.length })}
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {draft.fieldChanges.map((fc) => (
            <span
              key={fc.field}
              className="pill pill-blue"
              style={{
                maxWidth: "100%",
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={`${formatDraftFieldValue(fc.field, fc.before, t)} → ${formatDraftFieldValue(fc.field, fc.after, t)}`}
            >
              {formatDraftFieldChangeLabel(fc.field, t)}: {formatDraftFieldValue(fc.field, fc.before, t)} →{" "}
              {formatDraftFieldValue(fc.field, fc.after, t)}
            </span>
          ))}
        </div>
      </div>

      <div>
        <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 4 }}>
          {useLiveDiff
            ? t("drafts.diff.live")
            : draft.status === "published"
              ? t("drafts.diff.published")
              : t("drafts.diff.pending")}
          {t("drafts.diff.summarySuffix", { added: diffToShow.summary.added, removed: diffToShow.summary.removed })}
        </div>
        <div className="source-diff-view">
          {diffToShow.lines.slice(0, 300).map((line, idx) => (
            <div
              key={idx}
              className={`source-diff-line ${
                line.type === "add"
                  ? "source-diff-add"
                  : line.type === "del"
                    ? "source-diff-del"
                    : line.type === "skip"
                      ? "source-diff-skip"
                      : "source-diff-context"
              }`}
            >
              <span className="source-diff-marker">
                {line.type === "add" ? "+" : line.type === "del" ? "-" : line.type === "skip" ? "…" : " "}
              </span>
              <span className="source-diff-text">{line.text || " "}</span>
            </div>
          ))}
          {diffToShow.lines.length > 300 && (
            <div className="source-diff-skip" style={{ padding: 4 }}>
              {t("drafts.diff.truncated", { max: 300 })}
            </div>
          )}
        </div>
      </div>

      <div>
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowFullText((v) => !v)}>
          <FileText size={12} /> {showFullText ? t("drafts.fullText.collapse") : t("drafts.fullText.expand")}
        </button>
        {showFullText && (
          <div style={{ marginTop: 6 }}>
            <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 4 }}>
              {t("drafts.fullText.summary", {
                title: draft.resultingPreview.title,
                enabled: draft.resultingPreview.enabled ? t("drafts.value.enabled") : t("drafts.value.disabled"),
                order: draft.resultingPreview.order,
                maxChars: draft.resultingPreview.maxChars ?? t("drafts.value.unlimited"),
              })}
            </div>
            <pre className="context-preview-text" style={{ maxHeight: 220, overflow: "auto" }}>
              {draft.resultingPreview.content || t("drafts.fullText.emptyBody")}
            </pre>
          </div>
        )}
      </div>

      {draft.rebasedAt && draft.rebasedBy && (
        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
          <RefreshCw size={11} style={{ verticalAlign: "middle", marginRight: 4 }} />
          {t("drafts.rebasedLine", { time: formatDateTime(draft.rebasedAt), actor: draft.rebasedBy })}
          {draft.rebaseHistory.length > 0
            ? t("drafts.rebasedCountSuffix", { count: draft.rebaseHistory.length })
            : ""}
        </div>
      )}

      {draft.status !== "pending" && draft.decidedAt && (
        <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
          {draft.status === "published" ? t("drafts.decided.publishedPrefix") : t("drafts.decided.rejectedPrefix")}
          {t("drafts.decided.suffix", {
            time: formatDateTime(draft.decidedAt),
            actor: draft.decidedBy ?? t("drafts.decided.unknownActor"),
          })}
          {draft.appliedModuleId ? t("drafts.decided.appliedSuffix", { moduleId: draft.appliedModuleId }) : ""}
          {draft.note ? t("drafts.decided.noteSuffix", { note: draft.note }) : ""}
        </div>
      )}

      {error && <div className="inline-notice inline-notice-rose">{error}</div>}
      {notice && <div className="inline-notice inline-notice-emerald">{notice}</div>}

      {draft.status === "pending" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn btn-sm"
              style={{ whiteSpace: "nowrap" }}
              disabled={busy}
              onClick={() => {
                setRejectOpen((v) => !v);
                setDeleteOpen(false);
                setRebaseOpen(false);
              }}
            >
              <X size={13} /> {t("drafts.action.reject")}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              style={{ whiteSpace: "nowrap" }}
              disabled={busy}
              onClick={() => {
                setDeleteOpen((v) => !v);
                setRejectOpen(false);
                setRebaseOpen(false);
              }}
            >
              <Trash2 size={13} /> {t("drafts.action.delete")}
            </button>
            {onRebase && !draft.freshness.fresh && (
              <button
                type="button"
                className="btn btn-amber btn-sm"
                style={{ whiteSpace: "nowrap" }}
                disabled={busy}
                title={t("drafts.action.rebaseTitle")}
                onClick={() => void openRebaseConfirm()}
              >
                <RefreshCw size={13} /> {t("drafts.action.rebase")}
              </button>
            )}
            {onApprove && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                style={{ whiteSpace: "nowrap" }}
                disabled={busy || !draft.freshness.fresh}
                title={
                  !draft.freshness.fresh
                    ? t("drafts.action.approveTitle.stale")
                    : t("drafts.action.approveTitle.ok")
                }
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    const res = await onApprove(draft.id, {
                      expectedCurrentRevision: draft.freshness.currentRevision,
                    });
                    if (!res.ok) {
                      setError(
                        res.code === "publish_transaction_failed"
                          ? t("drafts.error.publishTransaction")
                          : formatDraftActionError(res.code, t("drafts.error.publish"), t)
                      );
                    } else {
                      setNotice(t("drafts.notice.published"));
                    }
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <Check size={13} /> {t("drafts.action.approve")}
              </button>
            )}
          </div>

          {rebaseOpen && rebasePreview && (
            <div className="section-picker-panel" data-testid={`rebase-confirm-${draft.id}`}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 13 }}>
                <RefreshCw size={14} /> {t("drafts.action.rebase")}
              </div>
              <div className="inline-notice inline-notice-amber" style={{ marginTop: 0 }}>
                {t("drafts.rebase.confirmIntro.a")}
                <strong>{t("drafts.rebase.currentContent")}</strong>
                {t("drafts.rebase.confirmIntro.b")}
                <strong>{t("drafts.rebase.proposedUnchanged")}</strong>
                {t("drafts.rebase.confirmIntro.c")}
                <strong>{t("drafts.rebase.notModifyEffective")}</strong>
                {t("drafts.rebase.confirmIntro.d")}
              </div>
              {rebasePreview.reasons.length > 0 && (
                <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: "var(--text-muted)" }}>
                  {rebasePreview.reasons.map((r, idx) => (
                    <li key={idx}>{formatDraftConflictReason(r, t)}</li>
                  ))}
                </ul>
              )}
              {!rebasePreview.scopeMatches && (
                <div className="inline-notice inline-notice-rose" style={{ marginTop: 0 }}>
                  {t("drafts.rebase.scopeMismatch")}
                </div>
              )}
              {!rebasePreview.targetExists && (
                <div className="inline-notice inline-notice-rose" style={{ marginTop: 0 }}>
                  {t("drafts.rebase.targetMissing")}
                </div>
              )}
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                {t("drafts.rebase.bindingLine", {
                  revision: rebasePreview.currentRevision ?? t("drafts.rebase.bindingNew"),
                  title: rebasePreview.proposedFields.title,
                  enabled: rebasePreview.proposedFields.enabled ? t("drafts.value.enabled") : t("drafts.value.disabled"),
                  order: rebasePreview.proposedFields.order,
                  maxChars: rebasePreview.proposedFields.maxChars ?? t("drafts.value.unlimited"),
                })}
              </div>
              <div>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  {t("drafts.rebase.resultingDiff", {
                    added: rebasePreview.resultingDiff.summary.added,
                    removed: rebasePreview.resultingDiff.summary.removed,
                    count: rebasePreview.resultingFieldChanges.length,
                  })}
                </div>
                {renderDiffLines(rebasePreview.resultingDiff.lines, t, 120)}
              </div>
              <details>
                <summary style={{ fontSize: 12, cursor: "pointer", color: "var(--text-muted)" }}>
                  {t("drafts.rebase.detailsSummary")}
                </summary>
                <pre className="context-preview-text" style={{ maxHeight: 140, overflow: "auto", marginTop: 6 }}>
                  {rebasePreview.currentContent || t("drafts.rebase.currentEmptyBody")}
                </pre>
              </details>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ whiteSpace: "nowrap" }}
                  onClick={() => setRebaseOpen(false)}
                  disabled={busy}
                >
                  {t("drafts.rebase.cancel")}
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  style={{ whiteSpace: "nowrap" }}
                  disabled={busy || !onRebase || !rebasePreview.canRebase}
                  onClick={async () => {
                    if (!onRebase) return;
                    setBusy(true);
                    setError(null);
                    try {
                      const res = await onRebase(draft.id, {
                        expectedCurrentRevision: rebasePreview.currentRevision,
                      });
                      if (!res.ok) {
                        setError(
                          formatDraftActionError(res.code, t("drafts.rebase.error"), t)
                        );
                        if (res.code === "draft_stale" && onPreviewRebase) {
                          const refreshed = await onPreviewRebase(draft.id);
                          if (refreshed.ok && refreshed.preview) setRebasePreview(refreshed.preview);
                        }
                      } else {
                        setRebaseOpen(false);
                        setNotice(t("drafts.rebase.notice"));
                      }
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {t("drafts.rebase.confirm")}
                </button>
              </div>
            </div>
          )}

          {rejectOpen && (
            <div className="section-picker-panel" style={{ padding: 10 }}>
              <input
                className="input"
                value={rejectNote}
                onChange={(e) => setRejectNote(e.target.value)}
                placeholder={t("drafts.reject.placeholder")}
                maxLength={500}
              />
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="button" className="btn btn-sm" onClick={() => setRejectOpen(false)}>
                  {t("drafts.rebase.cancel")}
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    setError(null);
                    try {
                      const res = await onReject(draft.id, rejectNote.trim() || undefined);
                      if (!res.ok) setError(formatDraftActionError(res.code, t("drafts.reject.error"), t));
                      else {
                        setRejectOpen(false);
                        setNotice(t("drafts.reject.notice"));
                      }
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {t("drafts.reject.confirm")}
                </button>
              </div>
            </div>
          )}

          {deleteOpen && (
            <div className="remove-confirm-bar">
              <span>{t("drafts.delete.confirm")}</span>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await onDelete(draft.id);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {t("drafts.delete.confirmButton")}
                </button>
                <button type="button" className="btn btn-sm" onClick={() => setDeleteOpen(false)}>
                  {t("drafts.rebase.cancel")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export const PromptDraftsPanel: React.FC<Props> = ({
  drafts,
  projects,
  onReject,
  onDelete,
  onApprove,
  onRebase,
  onPreviewRebase,
  extraSection,
}) => {
  const { t } = useI18n();
  const [filter, setFilter] = useState<FilterStatus>("pending");
  const projectsById = new Map(projects.map((p) => [p.id, { name: p.name }]));
  const resolveProject = (id: string) => projectsById.get(id);

  const pendingCount = drafts.filter((d) => d.status === "pending").length;
  const rejectedCount = drafts.filter((d) => d.status === "rejected").length;
  const publishedCount = drafts.filter((d) => d.status === "published").length;
  const staleCount = drafts.filter((d) => d.status === "pending" && !d.freshness.fresh).length;
  const visible = drafts.filter((d) => (filter === "all" ? true : d.status === filter));

  return (
    <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="card-header" style={{ marginBottom: 0, flexWrap: "wrap", gap: 8 }}>
        <h2 className="card-title">
          <FileDiff size={16} /> {t("drafts.panel.title")}
        </h2>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          <span className={`pill ${pendingCount > 0 ? "pill-amber" : "pill-muted"}`}>
            {t("drafts.panel.pendingPill", { count: pendingCount })}
          </span>
          {staleCount > 0 && (
            <span className="pill pill-rose">{t("drafts.panel.stalePill", { count: staleCount })}</span>
          )}
          <span className="pill pill-muted">{t("drafts.panel.rejectedPill", { count: rejectedCount })}</span>
          {publishedCount > 0 && (
            <span className="pill pill-emerald">{t("drafts.panel.publishedPill", { count: publishedCount })}</span>
          )}
        </div>
      </div>

      <p style={{ margin: 0, fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.65 }}>
        {t("drafts.panel.intro.a")}
        <code>drafts:propose</code>
        {t("drafts.panel.intro.b")}
        <code>management-drafts.json</code>
        {t("drafts.panel.intro.c")}
        {onApprove ? t("drafts.panel.approveHint") : t("drafts.panel.noApproveHint")}
      </p>

      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        <button
          type="button"
          className={`btn btn-sm ${filter === "pending" ? "btn-primary" : ""}`}
          onClick={() => setFilter("pending")}
        >
          {t("drafts.filter.pending", { count: pendingCount })}
        </button>
        <button
          type="button"
          className={`btn btn-sm ${filter === "all" ? "btn-primary" : ""}`}
          onClick={() => setFilter("all")}
        >
          {t("drafts.filter.all", { count: drafts.length })}
        </button>
        <button
          type="button"
          className={`btn btn-sm ${filter === "rejected" ? "btn-primary" : ""}`}
          onClick={() => setFilter("rejected")}
        >
          {t("drafts.filter.rejected", { count: rejectedCount })}
        </button>
        {publishedCount > 0 && (
          <button
            type="button"
            className={`btn btn-sm ${filter === "published" ? "btn-primary" : ""}`}
            onClick={() => setFilter("published")}
          >
            {t("drafts.filter.published", { count: publishedCount })}
          </button>
        )}
      </div>

      {visible.length === 0 ? (
        <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>
          {filter === "pending" ? t("drafts.empty.pending") : t("drafts.empty.filtered")}
        </div>
      ) : (
        visible.map((draft) => (
          <DraftCard
            key={draft.id}
            draft={draft}
            resolveProject={resolveProject}
            onReject={onReject}
            onDelete={onDelete}
            onApprove={onApprove}
            onRebase={onRebase}
            onPreviewRebase={onPreviewRebase}
          />
        ))
      )}

      {extraSection}
    </div>
  );
};
