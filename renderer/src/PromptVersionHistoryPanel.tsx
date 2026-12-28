import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  FileDiff,
  History,
  RotateCcw,
} from "lucide-react";
import { useI18n } from "./i18n";
import { formatRollbackError } from "../../src/core/prompt-view-text";
import type { TranslateFn } from "../../src/core/i18n";
import type {
  ProjectRecord,
  PromptModule,
  PromptVersionDetailResult,
  PromptVersionSummary,
} from "./types";

export interface RollbackVersionUiResult {
  ok: boolean;
  code?: string;
  error?: string;
  keptDisabled?: boolean;
  message?: string;
}

interface Props {
  versions: PromptVersionSummary[];
  promptModules: PromptModule[];
  projects: ProjectRecord[];
  onLoadDetail: (versionId: string) => Promise<PromptVersionDetailResult>;
  onRollback: (versionId: string, reason?: string) => Promise<RollbackVersionUiResult>;
  onNotify?: (message: string) => void;
}

type PromptModuleScopeText = "global" | "projects" | "project";

function scopeLabelOf(
  scope: PromptModuleScopeText,
  projectId: string | null,
  projects: ProjectRecord[],
  t: TranslateFn
): string {
  if (scope === "global") return t("versionHistory.scope.global");
  if (scope === "projects") return t("versionHistory.scope.projects");
  const proj = projectId ? projects.find((p) => p.id === projectId) : undefined;
  return proj
    ? t("versionHistory.scope.projectNamed", { name: proj.name })
    : t("versionHistory.scope.projectMissing", { id: projectId ?? t("versionHistory.rollbackOfUnknown") });
}

function renderDiffBlock(
  lines: Array<{ type: string; text: string }>,
  t: TranslateFn,
  maxLines = 200
) {
  return (
    <div className="source-diff-view" style={{ maxHeight: 280 }}>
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

const VersionHistoryRow: React.FC<{
  item: PromptVersionSummary;
  currentModule?: PromptModule;
  projects: ProjectRecord[];
  seqByVersionId: Map<string, number>;
  onLoadDetail: Props["onLoadDetail"];
  onRollback: Props["onRollback"];
  onNotify?: Props["onNotify"];
}> = ({ item, currentModule, projects, seqByVersionId, onLoadDetail, onRollback, onNotify }) => {
  const { t, locale } = useI18n();
  const moduleExists = Boolean(currentModule);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detail, setDetail] = useState<Extract<PromptVersionDetailResult, { ok: true }> | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  const [rowNotice, setRowNotice] = useState<string | null>(null);

  const seqOfRollbackTarget =
    item.rollbackOfVersionId !== null ? seqByVersionId.get(item.rollbackOfVersionId) : undefined;

  const fetchDetail = async () => {
    setDetailLoading(true);
    setDetailError(null);
    try {
      const res = await onLoadDetail(item.versionId);
      if (res.ok) setDetail(res);
      else setDetailError(res.error);
    } catch (err) {
      setDetailError((err as Error).message || t("versionHistory.detail.error"));
    } finally {
      setDetailLoading(false);
    }
  };

  const toggleDetail = async () => {
    const nextOpen = !detailOpen;
    setDetailOpen(nextOpen);
    if (nextOpen) await fetchDetail();
  };

  return (
    <div className="draft-card" data-testid={`prompt-version-row-${item.sequence}`}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          <span className="pill pill-blue">#{item.sequence}</span>
          <span className={`pill ${item.action === "publish" ? "pill-emerald" : "pill-amber"}`}>
            {item.action === "publish" ? t("versionHistory.action.publish") : t("versionHistory.action.rollback")}
          </span>
          <strong style={{ fontSize: 13.5 }}>{item.moduleTitle}</strong>
          {!moduleExists && <span className="pill pill-rose">{t("versionHistory.moduleDeletedPill")}</span>}
          {moduleExists && currentModule && !currentModule.enabled && (
            <span className="pill pill-muted">{t("versionHistory.moduleDisabledPill")}</span>
          )}
        </div>
        <span style={{ fontSize: 12, color: "var(--text-dim)", whiteSpace: "nowrap" }}>
          {new Date(item.createdAt).toLocaleString(locale, { hour12: false })}
        </span>
      </div>

      <div className="draft-meta-grid">
        <div>{t("versionHistory.actor")}<strong>{item.actorLabel}</strong></div>
        <div>
          {t("versionHistory.revisionLine", {
            before: item.revisionBefore !== null ? `r${item.revisionBefore}` : t("versionHistory.revisionNew"),
            after: item.revisionAfter,
          })}
        </div>
        <div>{t("versionHistory.contentChars", { count: item.contentAfterChars })}</div>
        <div>
          {t("versionHistory.contentHash")}<code>{item.contentHashBefore.slice(0, 8)}…</code> → <code>{item.contentHashAfter.slice(0, 8)}…</code>
        </div>
        <div>{t("versionHistory.scopeLine", { scope: scopeLabelOf(item.scope, item.projectId, projects, t) })}</div>
        <div>
          {item.action === "rollback"
            ? t("versionHistory.rollbackOf", {
                version:
                  seqOfRollbackTarget !== undefined
                    ? `#${seqOfRollbackTarget}`
                    : item.rollbackOfVersionId ?? t("versionHistory.rollbackOfUnknown"),
              })
            : t("versionHistory.sourceDraft", {
                draft: item.draftId ? `${item.draftId.slice(0, 20)}…` : t("versionHistory.sourceDraftNone"),
              })}
        </div>
      </div>

      {item.excerpt && (
        <div style={{ fontSize: 12, color: "var(--text-muted)", wordBreak: "break-word" }}>
          {t("versionHistory.excerptLine", { excerpt: item.excerpt })}
        </div>
      )}
      {item.note && (
        <div style={{ fontSize: 12, color: "var(--text-dim)", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
          {t(item.action === "rollback" ? "versionHistory.note.rollback" : "versionHistory.note.publish")}
          {t("versionHistory.noteSuffix", { note: item.note })}
        </div>
      )}

      {rowError && <div className="inline-notice inline-notice-rose">{rowError}</div>}
      {rowNotice && <div className="inline-notice inline-notice-emerald">{rowNotice}</div>}

      <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        {!moduleExists && (
          <span style={{ fontSize: 12, color: "#fda4af", marginRight: "auto" }}>
            {t("versionHistory.moduleDeletedBlocked")}
          </span>
        )}
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          style={{ whiteSpace: "nowrap" }}
          onClick={() => void toggleDetail()}
          disabled={busy}
        >
          <FileDiff size={12} /> {detailOpen ? t("versionHistory.detail.collapse") : t("versionHistory.detail.expand")}
        </button>
        <span title={moduleExists ? t("versionHistory.rollbackTitle") : t("versionHistory.rollbackBlockedTitle")}>
          <button
            type="button"
            className="btn btn-danger btn-sm"
            style={{ whiteSpace: "nowrap" }}
            disabled={busy || !moduleExists}
            onClick={() => {
              setRollbackOpen((v) => !v);
              setRowError(null);
              setRowNotice(null);
            }}
          >
            <RotateCcw size={13} /> {t("versionHistory.rollbackButton")}
          </button>
        </span>
      </div>

      {detailOpen && (
        <div className="section-picker-panel">
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 12.5 }}>
            <FileDiff size={13} />{" "}
            {t("versionHistory.detail.title", { sequence: item.sequence, versionId: item.versionId.slice(0, 16) })}
          </div>
          {detailLoading && (
            <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("versionHistory.detail.loading")}</div>
          )}
          {detailError && <div className="inline-notice inline-notice-rose">{detailError}</div>}
          {detail && !detailLoading && (
            <>
              <div>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                  {t("versionHistory.detail.changeSummary", {
                    added: detail.diff.summary.added,
                    removed: detail.diff.summary.removed,
                  })}
                </div>
                {renderDiffBlock(detail.diff.lines, t)}
              </div>
              {detail.rollbackDiff ? (
                <div>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    {t("versionHistory.detail.rollbackSummary", {
                      added: detail.rollbackDiff.summary.added,
                      removed: detail.rollbackDiff.summary.removed,
                    })}
                  </div>
                  {renderDiffBlock(detail.rollbackDiff.lines, t)}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: "#fda4af" }}>{t("versionHistory.detail.moduleDeleted")}</div>
              )}
              {detail.keptDisabledIfRollback && (
                <div className="inline-notice inline-notice-amber" style={{ marginTop: 0 }}>
                  {t("versionHistory.detail.keptDisabledNotice")}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {rollbackOpen && moduleExists && (
        <div className="section-picker-panel" style={{ borderColor: "rgba(244, 63, 94, 0.4)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 13 }}>
            <AlertTriangle size={14} /> {t("versionHistory.confirm.title", { sequence: item.sequence })}
          </div>
          <div className="inline-notice inline-notice-amber" style={{ marginTop: 0 }}>
            {t("versionHistory.confirm.intro.a")}
            <strong>{t("versionHistory.confirm.introStrong")}</strong>
            {t("versionHistory.confirm.intro.b")}
          </div>
          {currentModule && !currentModule.enabled && (
            <div className="inline-notice inline-notice-rose" style={{ marginTop: 0 }}>
              {t("versionHistory.confirm.disabledNotice")}
            </div>
          )}
          <input
            className="input"
            value={reason}
            maxLength={500}
            placeholder={t("versionHistory.confirm.placeholder")}
            onChange={(e) => setReason(e.target.value)}
          />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn btn-sm"
              style={{ whiteSpace: "nowrap" }}
              disabled={busy}
              onClick={() => setRollbackOpen(false)}
            >
              {t("versionHistory.confirm.cancel")}
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              style={{ whiteSpace: "nowrap" }}
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setRowError(null);
                setRowNotice(null);
                try {
                  const res = await onRollback(item.versionId, reason.trim() || undefined);
                  if (!res.ok) {
                    setRowError(formatRollbackError(res.code, res.error ?? "", t));
                  } else {
                    const msg = res.keptDisabled
                      ? t("versionHistory.rolledBackKeptDisabled")
                      : t("versionHistory.rolledBack");
                    setRollbackOpen(false);
                    setReason("");
                    setRowNotice(msg);
                    onNotify?.(msg);
                    if (detailOpen) await fetchDetail();
                  }
                } finally {
                  setBusy(false);
                }
              }}
            >
              {t("versionHistory.confirm.submit")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export const PromptVersionHistoryPanel: React.FC<Props> = ({
  versions,
  promptModules,
  projects,
  onLoadDetail,
  onRollback,
  onNotify,
}) => {
  const { t } = useI18n();
  const [moduleFilter, setModuleFilter] = useState<string>("");

  const moduleOptions = useMemo(() => {
    const byId = new Map<string, string>();
    for (const v of versions) {
      if (!byId.has(v.moduleId)) byId.set(v.moduleId, v.moduleTitle);
    }
    return [...byId.entries()].map(([moduleId, title]) => ({
      moduleId,
      title,
      exists: promptModules.some((m) => m.id === moduleId),
    }));
  }, [versions, promptModules]);

  const seqByVersionId = useMemo(() => {
    const map = new Map<string, number>();
    for (const v of versions) map.set(v.versionId, v.sequence);
    return map;
  }, [versions]);

  const publishCount = versions.filter((v) => v.action === "publish").length;
  const rollbackCount = versions.length - publishCount;
  const visible = moduleFilter ? versions.filter((v) => v.moduleId === moduleFilter) : versions;

  return (
    <div
      className="card"
      data-testid="prompt-version-history-panel"
      style={{ display: "flex", flexDirection: "column", gap: 12, marginTop: 16 }}
    >
      <div className="card-header" style={{ marginBottom: 0, flexWrap: "wrap", gap: 8 }}>
        <h2 className="card-title">
          <History size={16} /> {t("versionHistory.panel.title")}
        </h2>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          <span className="pill pill-muted">{t("versionHistory.panel.totalPill", { count: versions.length })}</span>
          <span className="pill pill-emerald">{t("versionHistory.panel.publishPill", { count: publishCount })}</span>
          {rollbackCount > 0 && (
            <span className="pill pill-amber">{t("versionHistory.panel.rollbackPill", { count: rollbackCount })}</span>
          )}
        </div>
      </div>

      <p style={{ margin: 0, fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.65 }}>
        {t("versionHistory.panel.intro.a")}
        <strong>{t("versionHistory.panel.introStrong")}</strong>
        {t("versionHistory.panel.intro.b")}
      </p>

      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <label htmlFor="prompt-version-module-filter" style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
          {t("versionHistory.filter.label")}
        </label>
        <select
          id="prompt-version-module-filter"
          aria-label={t("versionHistory.filter.aria")}
          className="input"
          style={{ width: "auto", minWidth: 220, maxWidth: "100%", padding: "6px 10px" }}
          value={moduleFilter}
          onChange={(e) => setModuleFilter(e.target.value)}
        >
          <option value="">{t("versionHistory.filter.all", { count: versions.length })}</option>
          {moduleOptions.map((opt) => (
            <option key={opt.moduleId} value={opt.moduleId}>
              {opt.title}
              {opt.exists ? "" : t("versionHistory.filter.deletedSuffix")} · {opt.moduleId.slice(0, 8)}
            </option>
          ))}
        </select>
      </div>

      {visible.length === 0 ? (
        <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>
          {versions.length === 0
            ? t("versionHistory.empty.none")
            : t("versionHistory.empty.filtered")}
        </div>
      ) : (
        visible.map((item) => (
          <VersionHistoryRow
            key={item.versionId}
            item={item}
            currentModule={promptModules.find((m) => m.id === item.moduleId)}
            projects={projects}
            seqByVersionId={seqByVersionId}
            onLoadDetail={onLoadDetail}
            onRollback={onRollback}
            onNotify={onNotify}
          />
        ))
      )}
    </div>
  );
};
