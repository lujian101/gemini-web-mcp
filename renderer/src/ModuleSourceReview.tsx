import React, { useEffect, useState } from "react";
import { AlertTriangle, Check, GitCompare, ListTree, X } from "lucide-react";
import { useI18n } from "./i18n";
import { SectionTreePicker } from "./SectionTreePicker";
import {
  formatInspectionDetail,
  formatSectionIssueLabel,
  formatSectionIssuesSummary,
  formatSectionPreviewReason,
  formatSourceHealthWarning,
} from "../../src/core/prompt-view-text";
import { serializeSelectorKey, validateSectionSelectors } from "../../src/core/markdown-sections";
import type {
  ApplySectionSelectionInput,
  MarkdownSectionInfo,
  ModuleSourceInspection,
  PromptModule,
  PromptModuleSourceHealth,
  SectionChangePreview,
  SectionSelector,
} from "./types";

interface Props {
  module: PromptModule;
  health?: PromptModuleSourceHealth;
  onInspect: (id: string) => Promise<{ ok: boolean; error?: string; inspection?: ModuleSourceInspection }>;
  onConfirm: (
    id: string,
    input: { expectedCandidateHash: string; expectedCandidateRealPath: string }
  ) => Promise<{ ok: boolean; error?: string }>;
  onReject: (id: string, rejectedHash?: string) => Promise<{ ok: boolean; error?: string }>;
  onPreviewSectionChange: (
    id: string,
    selectors: SectionSelector[] | null
  ) => Promise<{ ok: boolean; error?: string; preview?: SectionChangePreview }>;
  onApplySectionChange: (
    id: string,
    input: ApplySectionSelectionInput
  ) => Promise<{ ok: boolean; error?: string }>;
  notify: (message: string) => void;
}

const MAX_RENDERED_DIFF_LINES = 300;

function selectorSummaryLabel(sel: SectionSelector): string {
  return sel.path.map((s) => s.title).join(" › ");
}

function sameSelection(a: SectionSelector[] | null, b: SectionSelector[]): boolean {
  if (a === null) return false;
  if (a.length !== b.length) return false;
  const keysA = a.map(serializeSelectorKey).sort();
  const keysB = b.map(serializeSelectorKey).sort();
  return keysA.every((k, i) => k === keysB[i]);
}

export const ModuleSourceReview: React.FC<Props> = ({
  module,
  health,
  onInspect,
  onConfirm,
  onReject,
  onPreviewSectionChange,
  onApplySectionChange,
  notify,
}) => {
  const { t, locale } = useI18n();
  const [inspection, setInspection] = useState<ModuleSourceInspection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [showSectionPicker, setShowSectionPicker] = useState(false);
  const [pickerMode, setPickerMode] = useState<"sections" | "whole">("sections");
  const [pickerSelectors, setPickerSelectors] = useState<SectionSelector[]>([]);
  const [pickerHeadings, setPickerHeadings] = useState<MarkdownSectionInfo[]>([]);
  const [pickerNote, setPickerNote] = useState<string | null>(null);
  const [sectionPreview, setSectionPreview] = useState<SectionChangePreview | null>(null);
  const [pickerLoadError, setPickerLoadError] = useState<string | null>(null);

  useEffect(() => {
    setInspection(null);
    setError(null);
    setShowSectionPicker(false);
    setSectionPreview(null);
    setPickerNote(null);
  }, [module.id, module.revision]);

  useEffect(() => {
    setNotice(null);
  }, [module.id]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [notice]);

  const source = module.source;
  if (!source) return null;

  const isFileReference = source.kind === "file_reference";
  const healthWarningText = health && health.state !== "ok"
    ? formatSourceHealthWarning(health.state, module.source, health.realPath, t)
    : null;

  const handleInspect = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    setShowSectionPicker(false);
    try {
      const res = await onInspect(module.id);
      if (!res.ok || !res.inspection) setError(res.error ?? t("sourceReview.error.inspect"));
      else setInspection(res.inspection);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirm = async () => {
    if (!inspection || inspection.currentSourceHash === undefined || !inspection.candidateRealPath) return;
    setBusy(true);
    setError(null);
    try {
      const res = await onConfirm(module.id, {
        expectedCandidateHash: inspection.currentSourceHash,
        expectedCandidateRealPath: inspection.candidateRealPath,
      });
      if (!res.ok) {
        setError(res.error ?? t("sourceReview.error.confirm"));
      } else {
        setInspection(null);
        setNotice(t("sourceReview.notice.confirmed"));
        notify(t("sourceReview.toast.confirmed"));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleReject = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await onReject(module.id, inspection?.currentSourceHash);
      if (!res.ok) {
        setError(res.error ?? t("sourceReview.error.reject"));
      } else {
        setInspection(null);
        setNotice(t("sourceReview.notice.rejected"));
        notify(t("sourceReview.toast.rejected"));
      }
    } finally {
      setBusy(false);
    }
  };

  const runSectionPreview = async (mode: "sections" | "whole", selectors: SectionSelector[]) => {
    setBusy(true);
    setError(null);
    setPickerLoadError(null);
    try {
      if (mode === "sections" && selectors.length === 0) {
        setSectionPreview(null);
        return;
      }
      const res = await onPreviewSectionChange(module.id, mode === "whole" ? null : selectors);
      if (!res.ok || !res.preview) {
        setPickerLoadError(res.error ?? t("sourceReview.error.preview"));
        setSectionPreview(null);
      } else {
        setSectionPreview(res.preview);
        if (res.preview.status === "ready" && res.preview.headings.length > 0) {
          setPickerHeadings(res.preview.headings);
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const handleOpenSectionPicker = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    setInspection(null);
    setShowSectionPicker(true);
    setPickerLoadError(null);
    setSectionPreview(null);
    setPickerNote(null);
    try {
      // 先取一次健康源上的完整标题树（预览 null 不修改任何状态），再筛掉已失效/歧义的原勾选。
      const base = await onPreviewSectionChange(module.id, null);
      if (!base.ok) {
        setPickerLoadError(base.error ?? t("sourceReview.error.loadHeadings"));
        return;
      }
      if (!base.preview) {
        setPickerLoadError(t("sourceReview.error.loadHeadingsEmpty"));
        return;
      }
      if (base.preview.status !== "ready") {
        setPickerLoadError(base.preview.reason);
        return;
      }
      setPickerHeadings(base.preview.headings);
      const uniqueKeys = new Set(
        base.preview.headings.filter((h) => !h.ambiguous).map((h) => serializeSelectorKey(h.selector))
      );
      const initial = module.sectionSelection?.selectors ?? [];
      const valid: SectionSelector[] = [];
      for (const sel of initial) {
        if (!uniqueKeys.has(serializeSelectorKey(sel))) continue;
        try {
          validateSectionSelectors([...valid, sel]);
          valid.push(sel);
        } catch {
          // 跳过与已保留项重叠的旧选择器
        }
      }
      const dropped = initial.length - valid.length;
      if (dropped > 0) {
        setPickerNote(t("sourceReview.picker.staleNote", { count: dropped }));
      }
      setPickerMode("sections");
      setPickerSelectors(valid);
      await runSectionPreview("sections", valid);
    } finally {
      setBusy(false);
    }
  };

  const handleApplySectionChange = async () => {
    if (!sectionPreview || sectionPreview.status !== "ready") return;
    if (pickerMode === "sections" && !sameSelection(sectionPreview.selectors, pickerSelectors)) return;
    if (pickerMode === "whole" && sectionPreview.selectors !== null) return;
    setBusy(true);
    setError(null);
    try {
      const res = await onApplySectionChange(module.id, {
        selectors: sectionPreview.selectors,
        expectedSourceHash: sectionPreview.sourceHash,
        expectedNextContentHash: sectionPreview.nextContentHash,
      });
      if (!res.ok) {
        setError(res.error ?? t("sourceReview.error.apply"));
      } else {
        setShowSectionPicker(false);
        setSectionPreview(null);
        setNotice(t("sourceReview.notice.applied"));
        notify(t("sourceReview.toast.applied"));
      }
    } finally {
      setBusy(false);
    }
  };

  const statusBanner = (() => {
    if (!inspection) return null;
    if (inspection.status === "ok") {
      return (
        <div className="inline-notice inline-notice-emerald">
          <div>
            {t(module.sectionSelection ? "sourceReview.banner.ok.section" : "sourceReview.banner.ok.content", {
              hash: inspection.currentSourceHash?.slice(0, 12) ?? "",
            })}
          </div>
          {inspection.note && (
            <div style={{ fontSize: 12, marginTop: 4 }}>
              {t("sourceReview.note.changedOutsideSelection")}
            </div>
          )}
        </div>
      );
    }
    if (inspection.status === "changed") {
      return (
        <div className="inline-notice inline-notice-amber" style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "stretch" }}>
          <div>
            <strong>{t(module.sectionSelection ? "sourceReview.banner.changed.section" : "sourceReview.banner.changed.content")}</strong>
            {t("sourceReview.banner.changed.diff", {
              base: t(isFileReference ? "sourceReview.banner.changed.vs.approved" : "sourceReview.banner.changed.vs.copy"),
              added: inspection.diff?.summary.added ?? 0,
              removed: inspection.diff?.summary.removed ?? 0,
            })}
            {isFileReference
              ? t("sourceReview.banner.changed.referenceNote")
              : t("sourceReview.banner.changed.copyNote")}
          </div>
          <div style={{ fontSize: 11.5, opacity: 0.85 }}>
            {t("sourceReview.banner.changed.candidateHash", { hash: inspection.currentSourceHash?.slice(0, 16) ?? "" })}
          </div>
        </div>
      );
    }
    if (inspection.status === "section_missing" || inspection.status === "section_ambiguous") {
      const issues = inspection.sectionIssues ?? [];
      return (
        <div className="inline-notice inline-notice-rose" style={{ alignItems: "stretch", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
            <AlertTriangle size={14} />
            {inspection.status === "section_missing"
              ? t("sourceReview.banner.sectionMissing")
              : t("sourceReview.banner.sectionAmbiguous")}
          </div>
          {issues.length > 0 && (
            <div>
              {formatSectionIssuesSummary(issues, t)}
              {t("sourceReview.banner.sectionWarningTail")}
            </div>
          )}
          {issues.length > 0 && (
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>
              {issues.map((issue, idx) => (
                <li key={idx}>
                  {issue.label} — {formatSectionIssueLabel(issue, t)}
                </li>
              ))}
            </ul>
          )}
          <div style={{ fontSize: 12 }}>
            {t("sourceReview.banner.sectionTail")}
          </div>
        </div>
      );
    }
    return (
      <div className="inline-notice inline-notice-rose" style={{ alignItems: "flex-start" }}>
        <AlertTriangle size={14} />
        <div>
          <div style={{ fontWeight: 600 }}>{t("sourceReview.banner.abnormal", { status: inspection.status })}</div>
          <div>
            {formatInspectionDetail(inspection.status, inspection.sizeBytes, t, inspection.selectedPath)}
          </div>
        </div>
      </div>
    );
  })();

  const visibleDiffLines = inspection?.diff?.lines.slice(0, MAX_RENDERED_DIFF_LINES) ?? [];
  const omittedDiffLines = Math.max(0, (inspection?.diff?.lines.length ?? 0) - visibleDiffLines.length);
  const canApplyPreview =
    sectionPreview?.status === "ready" &&
    (pickerMode === "whole"
      ? sectionPreview.selectors === null
      : pickerSelectors.length > 0 && sameSelection(sectionPreview.selectors, pickerSelectors));

  return (
    <div className="prompt-source-review-box">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 12.5, fontWeight: 600 }}>
            {isFileReference
              ? t("sourceReview.kind.reference")
              : t("sourceReview.kind.copy")}
          </div>
          <div className="project-path" title={source.selectedPath}>{t("sourceReview.sourcePath", { path: source.selectedPath })}</div>
          <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 2 }}>
            {t("sourceReview.approvedAt", {
              time: new Date(source.approvedAt).toLocaleString(locale, { hour12: false }),
              hash: source.approvedSourceHash.slice(0, 12),
            })}
          </div>
          <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4, lineHeight: 1.5 }}>
            {module.sectionSelection
              ? t("sourceReview.currentSelection", {
                  count: module.sectionSelection.selectors.length,
                  list: module.sectionSelection.selectors.map(selectorSummaryLabel).join("; "),
                })
              : t("sourceReview.currentWhole")}
          </div>
          {source.lastRejectedHash && (
            <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
              {t("sourceReview.lastRejected", { hash: source.lastRejectedHash.slice(0, 12) })}
            </div>
          )}
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void handleOpenSectionPicker()}>
            <ListTree size={13} /> {module.sectionSelection ? t("sourceReview.pickSections") : t("sourceReview.pickSectionsFirst")}
          </button>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void handleInspect()}>
            <GitCompare size={13} /> {busy ? t("sourceReview.inspecting") : t("sourceReview.inspect")}
          </button>
        </div>
      </div>

      {healthWarningText && (
        <div className="inline-notice inline-notice-rose" style={{ marginTop: 0, alignItems: "flex-start" }}>
          <AlertTriangle size={14} />
          <span>{t("sourceReview.healthWarning", { warning: healthWarningText })}</span>
        </div>
      )}

      {statusBanner}

      {inspection?.status === "changed" && inspection.diff && (
        <div className="source-diff-view">
          {visibleDiffLines.map((line, index) => (
            <div
              key={index}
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
          {omittedDiffLines > 0 && (
            <div className="source-diff-skip" style={{ padding: "4px 8px", fontSize: 12 }}>
              {t("sourceReview.diffOmitted", { max: MAX_RENDERED_DIFF_LINES, count: omittedDiffLines })}
            </div>
          )}
        </div>
      )}

      {inspection?.status === "changed" && (
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void handleReject()}>
            <X size={13} /> {t("sourceReview.reject")}
          </button>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void handleConfirm()}>
            <Check size={13} /> {isFileReference ? t("sourceReview.confirm.reference") : t("sourceReview.confirm.copy")}
          </button>
        </div>
      )}

      {error && <div className="inline-notice inline-notice-rose">{error}</div>}
      {notice && <div className="inline-notice inline-notice-emerald">{notice}</div>}

      {showSectionPicker && (
        <div className="section-picker-panel">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <strong style={{ fontSize: 13 }}>
              <ListTree size={14} /> {t("sourceReview.picker.title")}
            </strong>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={busy}
              onClick={() => {
                setShowSectionPicker(false);
                setSectionPreview(null);
              }}
            >
              {t("sourceReview.picker.close")}
            </button>
          </div>

          {pickerLoadError ? (
            <div className="inline-notice inline-notice-rose">{pickerLoadError}</div>
          ) : (
            <>
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <button
                  type="button"
                  className={`btn btn-sm ${pickerMode === "sections" ? "btn-primary" : ""}`}
                  onClick={() => {
                    setPickerMode("sections");
                    void runSectionPreview("sections", pickerSelectors);
                  }}
                >
                  {t("sourceReview.picker.sections")}
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${pickerMode === "whole" ? "btn-primary" : ""}`}
                  onClick={() => {
                    setPickerMode("whole");
                    void runSectionPreview("whole", []);
                  }}
                >
                  {t("sourceReview.picker.whole")}
                </button>
                {pickerMode === "sections" && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy || pickerSelectors.length === 0}
                    onClick={() => {
                      setPickerSelectors([]);
                      setSectionPreview(null);
                    }}
                  >
                    {t("sourceReview.picker.clear")}
                  </button>
                )}
              </div>

              {pickerNote && <div className="inline-notice inline-notice-amber">{pickerNote}</div>}

              {pickerMode === "sections" && (
                <SectionTreePicker
                  headings={pickerHeadings}
                  selectedSelectors={pickerSelectors}
                  onChange={(next) => {
                    setPickerSelectors(next);
                    void runSectionPreview("sections", next);
                  }}
                />
              )}

              {sectionPreview?.status === "selection_issue" && (
                <div className="inline-notice inline-notice-amber">
                  {formatSectionPreviewReason(sectionPreview.status, sectionPreview.issues, t)}
                </div>
              )}

              {sectionPreview && sectionPreview.status !== "ready" && sectionPreview.status !== "selection_issue" && (
                <div className="inline-notice inline-notice-rose">
                  {formatSectionPreviewReason(sectionPreview.status, undefined, t)}
                </div>
              )}

              {pickerMode === "sections" && pickerSelectors.length === 0 && (
                <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                  {t("sourceReview.picker.emptySelection")}
                </div>
              )}

              {sectionPreview?.status === "ready" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    {t("sourceReview.picker.diffSummary", {
                      added: sectionPreview.diff.summary.added,
                      removed: sectionPreview.diff.summary.removed,
                    })}
                  </div>
                  <div className="source-diff-view" style={{ maxHeight: 220 }}>
                    {sectionPreview.diff.lines.slice(0, 200).map((line, idx) => (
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
                  </div>
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busy || !canApplyPreview}
                      onClick={() => void handleApplySectionChange()}
                    >
                      <Check size={13} /> {t("sourceReview.picker.apply")}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};
