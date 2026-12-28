import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  Clock,
  Copy,
  Eye,
  FileText,
  Info,
  Layers,
  RefreshCw,
} from "lucide-react";
import { useI18n } from "../i18n";
import { formatActivitySummary } from "../utils/localeMessages";
import type {
  ContextPreviewResult,
  ContextPreviewTarget,
  HubSnapshot,
} from "../types";
interface Props {
  snapshot: HubSnapshot;
  onCopy: (text: string, label: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function targetKey(target: ContextPreviewTarget): string {
  if (target.kind === "global") return "global";
  if (target.kind === "project") return `project:${target.projectId}`;
  return `directory:${target.rootPath}`;
}

function buildCallExpression(query: string | undefined): string {
  if (!query) return "load_project_context()";
  return `load_project_context({ project: ${JSON.stringify(query)} })`;
}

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

export const ContextPreviewView: React.FC<Props> = ({ snapshot, onCopy }) => {
  const { t, locale } = useI18n();
  const [target, setTarget] = useState<ContextPreviewTarget>({ kind: "global" });
  const [preview, setPreview] = useState<ContextPreviewResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const formatDateTime = (ts: number) => new Date(ts).toLocaleString(locale, { hour12: false });

  const projectsSignature = snapshot.projects
    .map((project) =>
      [
        project.id,
        project.name,
        project.rootPath,
        project.projectPrompt,
        project.enabledRepoGuides.join(","),
        project.readMode,
      ].join("|")
    )
    .join(";");
  const grantsSignature = snapshot.directoryGrants
    .map((grant) => `${grant.rootPath}|${grant.scope}`)
    .join(";");
  const skillsSignature = snapshot.skills.items
    .map((skill) =>
      [
        skill.key,
        skill.name,
        skill.dirName,
        skill.description,
        skill.enabled,
        skill.modelInvocable,
        skill.scope,
        skill.projectId ?? "",
        skill.rootDir,
        skill.path,
        skill.realPath,
        skill.skillFileName,
        skill.isSymlinkOrJunction,
      ].join("|")
    )
    .join(";");
  const runtimeSignature = snapshot.runtimeEnvironment
    ? `${snapshot.runtimeEnvironment.observedAt}|${JSON.stringify(snapshot.runtimeEnvironment)}`
    : "none";
  const toolchainSignature = snapshot.toolchain ? JSON.stringify(snapshot.toolchain) : "none";
  const configSignature = JSON.stringify({
    runtimeEnvironmentFields: snapshot.config.runtimeEnvironmentFields,
    toolchainTools: snapshot.config.toolchainTools,
    toolchainSuggestions: snapshot.config.toolchainSuggestions,
  });
  const globalPromptSignature = `${snapshot.globalPrompt.enabled}|${snapshot.globalPrompt.prompt}`;
  const promptModulesSignature = JSON.stringify(snapshot.promptModules);
  const latestContextActivity = snapshot.activities.find(
    (entry) => entry.tool === "load_project_context"
  );
  const latestContextActivitySignature = latestContextActivity
    ? `${latestContextActivity.id}|${latestContextActivity.timestamp}`
    : "none";
  const targetSignature = targetKey(target);

  const previewSignature = [
    targetSignature,
    globalPromptSignature,
    promptModulesSignature,
    projectsSignature,
    grantsSignature,
    skillsSignature,
    runtimeSignature,
    toolchainSignature,
    configSignature,
    latestContextActivitySignature,
    refreshTick,
    locale,
  ].join("::");

  useEffect(() => {
    if (target.kind === "project" && !snapshot.projects.some((p) => p.id === target.projectId)) {
      setTarget({ kind: "global" });
      return;
    }
    if (
      target.kind === "directory" &&
      !snapshot.directoryGrants.some((grant) => grant.rootPath === target.rootPath)
    ) {
      setTarget({ kind: "global" });
      return;
    }
  }, [snapshot.projects, snapshot.directoryGrants, target]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void window.geminiHub
      .getContextPreview(target)
      .then((result) => {
        if (cancelled) return;
        if (!result) {
          setError(t("ctxView.error.generic"));
          setPreview(null);
        } else {
          setPreview(result);
        }
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : t("ctxView.error.generic"));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // The signature captures every input that can change the generated preview,
    // including the active locale for the localized core prose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewSignature]);

  const selectedLabel =
    target.kind === "global"
      ? t("ctxPreview.target.global")
      : target.kind === "project"
        ? snapshot.projects.find((p) => p.id === target.projectId)?.name ?? t("ctxView.targetRemoved")
        : target.kind === "directory"
          ? target.rootPath
          : "";

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t("nav.contextPreview")}</h1>
          <p className="page-desc">
            {t("ctxView.desc")}
          </p>
        </div>
        <button className="btn btn-sm" onClick={() => setRefreshTick((n) => n + 1)}>
          <RefreshCw size={13} /> {t("ctxView.refresh")}
        </button>
      </div>

      <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="card-header" style={{ marginBottom: 0 }}>
          <h2 className="card-title">
            <Eye size={16} /> {t("ctxView.pick.title")}
          </h2>
          <span className="pill pill-muted">{t("ctxView.pick.current", { label: selectedLabel })}</span>
        </div>

        <div className="context-preview-target-group">
          <div className="context-preview-target-label">{t("ctxView.pick.globalGroup")}</div>
          <div className="context-preview-target-buttons">
            <button
              type="button"
              className={`btn btn-sm ${target.kind === "global" ? "btn-primary" : ""}`}
              onClick={() => setTarget({ kind: "global" })}
            >
              {t("ctxPreview.target.global")}
            </button>
          </div>
        </div>

        <div className="context-preview-target-group">
          <div className="context-preview-target-label">{t("ctxView.pick.projectGroup")}</div>
          <div className="context-preview-target-buttons">
            {snapshot.projects.length === 0 ? (
              <span style={{ fontSize: 12.5, color: "var(--text-dim)" }}>
                {t("ctxView.pick.noProjects")}
              </span>
            ) : (
              snapshot.projects.map((project) => (
                <button
                  key={project.id}
                  type="button"
                  className={`btn btn-sm ${
                    target.kind === "project" && target.projectId === project.id
                      ? "btn-primary"
                      : ""
                  }`}
                  title={project.rootPath}
                  onClick={() => setTarget({ kind: "project", projectId: project.id })}
                >
                  {project.name}
                </button>
              ))
            )}
          </div>
        </div>

        <div className="context-preview-target-group">
          <div className="context-preview-target-label">{t("ctxView.pick.directoryGroup")}</div>
          <div className="context-preview-target-buttons">
            {snapshot.directoryGrants.length === 0 ? (
              <span style={{ fontSize: 12.5, color: "var(--text-dim)" }}>
                {t("ctxView.pick.noDirectories")}
              </span>
            ) : (
              snapshot.directoryGrants.map((grant) => (
                <button
                  key={grant.id}
                  type="button"
                  className={`btn btn-sm ${
                    target.kind === "directory" && target.rootPath === grant.rootPath
                      ? "btn-primary"
                      : ""
                  }`}
                  title={t("ctxView.pick.grantTitle", {
                    path: grant.rootPath,
                    scope: grant.scope === "forever" ? t("ctxView.pick.grantForever") : t("ctxView.pick.grantSession"),
                  })}
                  onClick={() => setTarget({ kind: "directory", rootPath: grant.rootPath })}
                >
                  {grant.rootPath}
                </button>
              ))
            )}
          </div>
        </div>

        <div style={{ fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.6 }}>
          {t("ctxView.pick.note")}
        </div>
      </div>

      {loading && (
        <div className="card" style={{ color: "var(--text-muted)" }}>
          {t("ctxView.loading")}
        </div>
      )}

      {!loading && error && (
        <div className="card inline-notice inline-notice-amber">
          <AlertTriangle size={14} /> {error}
        </div>
      )}

      {!loading && preview && (
        <>
          {preview.warnings.length > 0 && (
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {preview.warnings.map((warning, index) => (
                <div className="inline-notice inline-notice-amber" key={index}>
                  <AlertTriangle size={14} /> {warning}
                </div>
              ))}
            </div>
          )}

          {preview.status !== "ok" ? (
            <div className="card">
              <div className="inline-notice inline-notice-rose" style={{ marginTop: 0 }}>
                <AlertTriangle size={14} /> {preview.reason ?? t("ctxView.error.empty")}
                {preview.access.note ? ` ${preview.access.note}` : ""}
              </div>
            </div>
          ) : (
            <>
              <div className="card" style={{ padding: "12px 16px" }}>
                <div
                  className={`inline-notice ${
                    preview.access.state === "allowed"
                      ? "inline-notice-emerald"
                      : preview.access.state === "blocked"
                        ? "inline-notice-rose"
                        : "inline-notice-amber"
                  }`}
                  style={{ marginTop: 0 }}
                >
                  <Info size={14} />{" "}
                  {preview.access.state === "allowed"
                    ? `${t("ctxView.access.allowed")} ${preview.access.note}`
                    : preview.access.state === "needs_approval"
                      ? `${t("ctxView.access.needsApproval")}${
                          preview.access.reason ? `${preview.access.reason}${t("ctxView.access.needsApprovalSuffix")}` : ""
                        } ${preview.access.note}`
                      : `${t("ctxView.access.blocked", { reason: preview.access.reason ?? "" })} ${preview.access.note}`}
                </div>
              </div>
              <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div className="card-header" style={{ marginBottom: 0 }}>
                  <div>
                    <h2 className="card-title">
                      <Layers size={16} /> {t("ctxView.overview.title")}
                    </h2>
                    <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 6 }}>
                      {t("ctxView.overview.callExpression")}<code>{buildCallExpression(preview.target.query)}</code>
                      {" · "}
                      {t("ctxView.overview.generatedAt", { time: formatDateTime(preview.generatedAt) })}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <span className="pill pill-blue">{preview.usage.label}</span>
                    <span className="pill pill-muted">
                      {t("ctxView.overview.estimateTokens", { tokens: preview.usage.estimatedTokens.toLocaleString() })}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => onCopy(preview.mergedText, t("ctxView.overview.copyMergedLabel"))}
                    >
                      <Copy size={12} /> {t("ctxView.overview.copyMerged")}
                    </button>
                  </div>
                </div>

                <div className="context-preview-stat-row">
                  <span>{t("ctxView.stats.sections", { count: preview.sections.length })}</span>
                  <span>{t("ctxView.stats.chars", { count: preview.usage.chars.toLocaleString() })}</span>
                  <span>{formatBytes(preview.usage.bytes)}</span>
                  <span>{t("ctxView.stats.lines", { count: preview.usage.lines })}</span>
                  <span>{t("ctxView.stats.truncations", { count: preview.truncations.length })}</span>
                  <span>{t("ctxView.stats.duplicateGroups", { count: preview.duplicateSummary.groups })}</span>
                </div>
                <p style={{ margin: 0, fontSize: 12, color: "var(--text-dim)", lineHeight: 1.6 }}>
                  {preview.usage.note}
                </p>

                <div className="context-preview-observability">
                  <div className="context-preview-observability-item">
                    <strong>{t("ctxView.obs.preview")}</strong>
                    <span>{preview.observability.preview}</span>
                  </div>
                  <div className="context-preview-observability-item">
                    <strong>{t("ctxView.obs.actualReturn")}</strong>
                    <span>{preview.observability.actualReturn}</span>
                  </div>
                  <div className="context-preview-observability-item">
                    <strong>{t("ctxView.obs.modelAdoption")}</strong>
                    <span>{preview.observability.modelAdoption}</span>
                  </div>
                </div>
              </div>

              <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div className="card-header" style={{ marginBottom: 0 }}>
                  <h2 className="card-title">
                    <FileText size={16} /> {t("ctxView.sections.title", { count: preview.sections.length })}
                  </h2>
                  {preview.sections.length === 0 && (
                    <span className="pill pill-muted">{t("ctxView.sections.emptyPill")}</span>
                  )}
                </div>

                {preview.sections.map((section) => (
                  <div
                    className="context-preview-section"
                    key={section.order}
                    id={`context-section-${section.order}`}
                  >
                    <div className="context-preview-section-head">
                      <span className="context-preview-order">{section.order}</span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span style={{ fontSize: 13, fontWeight: 600 }}>{section.label}</span>
                          <span
                            className={`pill ${
                              section.nature === "system_fact"
                                ? "pill-emerald"
                                : section.nature === "human_rule"
                                  ? "pill-blue"
                                  : "pill-muted"
                            }`}
                          >
                            {t(
                              section.nature === "system_fact"
                                ? "ctxView.nature.system_fact"
                                : section.nature === "human_rule"
                                  ? "ctxView.nature.human_rule"
                                  : "ctxView.nature.context_target"
                            )}
                          </span>
                        </div>
                        <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                          {t("ctxView.section.sourceLine", { source: section.source })}
                        </div>
                        {section.sourcePath && (
                          <div className="project-path" title={section.sourcePath}>
                            {section.sourcePath}
                          </div>
                        )}
                      </div>
                      <div className="context-preview-section-meta">
                        <span>
                          {t("ctxView.section.meta", {
                            chars: section.chars.toLocaleString(),
                            tokens: section.estimatedTokens.toLocaleString(),
                          })}
                        </span>
                        <span>
                          {t("ctxView.section.mergedPosition", {
                            line: section.mergedStartLine,
                            start: section.mergedStart,
                            end: section.mergedEnd,
                          })}
                        </span>
                        {section.truncated && <span className="pill pill-amber">{t("ctxView.section.truncatedPill")}</span>}
                      </div>
                    </div>
                    {section.truncation && (
                      <div className="inline-notice inline-notice-amber">
                        <AlertTriangle size={14} /> {section.truncation.message}
                      </div>
                    )}
                    <pre className="context-preview-text">{section.text}</pre>
                  </div>
                ))}
              </div>

              <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="card-header" style={{ marginBottom: 0 }}>
                  <h2 className="card-title">
                    <AlertTriangle size={16} /> {t("ctxView.issues.title")}
                  </h2>
                  <span className="pill pill-muted">
                    {t("ctxView.issues.summaryPill", {
                      truncations: preview.truncations.length,
                      groups: preview.duplicateSummary.groups,
                      occurrences: preview.duplicateSummary.occurrences,
                    })}
                  </span>
                </div>

                {preview.truncations.length === 0 && preview.duplicates.length === 0 && (
                  <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>
                    {t("ctxView.issues.empty")}
                  </div>
                )}

                {preview.truncations.map((truncation) => (
                  <div className="inline-notice inline-notice-amber" key={`${truncation.sectionOrder}-${truncation.file}`}>
                    <AlertTriangle size={14} />
                    <div>
                      <div>{truncation.message}</div>
                      <div style={{ fontSize: 11.5, marginTop: 4, opacity: 0.85 }}>
                        {t("ctxView.truncation.locationPrefix", { order: truncation.sectionOrder, label: truncation.sectionLabel })}
                        {truncation.unit === "chars" ? (
                          <>
                            {t("ctxView.truncation.charsDetail", {
                              limit: truncation.limitChars ?? 0,
                              original: truncation.originalChars ?? 0,
                              kept: truncation.keptChars ?? 0,
                              omitted: truncation.omittedChars ?? 0,
                            })}
                          </>
                        ) : (
                          <>
                            {t("ctxView.truncation.bytesDetail", {
                              file: truncation.sourcePath ?? truncation.file,
                              original: truncation.originalBytes ?? 0,
                              kept: truncation.keptBytes ?? 0,
                              omitted: truncation.omittedBytes ?? 0,
                            })}
                          </>
                        )}
                        {truncation.cutAtLine !== null
                          ? t("ctxView.truncation.cutAtLine", { line: truncation.cutAtLine })
                          : ""}
                        {t("ctxView.truncation.mergedLineSuffix", { line: truncation.mergedLine })}
                      </div>
                    </div>
                  </div>
                ))}

                {preview.duplicates.length > 0 && (
                  <div className="context-preview-duplicates">
                    {preview.duplicates.map((group, index) => (
                      <div className="context-preview-duplicate" key={`${index}-${group.text}`}>
                        <div className="context-preview-duplicate-text">
                          {t("ctxView.duplicate.quote", { text: group.text })}
                        </div>
                        <ul>
                          {group.occurrences.map((occurrence, occurrenceIndex) => (
                            <li key={occurrenceIndex}>
                              {t("ctxView.duplicate.occurrenceLine", {
                                order: occurrence.sectionOrder,
                                label: occurrence.sectionLabel,
                                line: occurrence.line,
                                mergedLine: occurrence.mergedLine,
                                start: occurrence.charStart,
                                end: occurrence.charEnd,
                              })}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                    {preview.duplicateSummary.omittedGroups > 0 && (
                      <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
                        {t("ctxView.duplicate.omittedGroups", { count: preview.duplicateSummary.omittedGroups })}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="card-header" style={{ marginBottom: 0 }}>
                  <h2 className="card-title">
                    <AlertTriangle size={16} /> {t("ctxView.conflicts.title", { count: preview.conflicts.length })}
                  </h2>
                  <span className="pill pill-muted">{t("ctxView.conflicts.rulePill")}</span>
                </div>
                <p style={{ margin: 0, fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.6 }}>
                  {t("ctxView.conflicts.intro")}
                </p>
                {preview.conflicts.length === 0 ? (
                  <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>
                    {t("ctxView.conflicts.empty")}
                  </div>
                ) : (
                  preview.conflicts.map((conflict, index) => (
                    <div className="inline-notice inline-notice-amber" key={`${index}-${conflict.summary}`} style={{ alignItems: "flex-start" }}>
                      <AlertTriangle size={14} />
                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        <div style={{ fontWeight: 600 }}>{conflict.summary}</div>
                        {conflict.locations.map((loc, locIndex) => (
                          <button
                            key={locIndex}
                            type="button"
                            className="btn btn-sm btn-ghost"
                            style={{ justifyContent: "flex-start", textAlign: "left", whiteSpace: "normal", height: "auto" }}
                            onClick={() =>
                              document
                                .getElementById(`context-section-${loc.sectionOrder}`)
                                ?.scrollIntoView({ behavior: "smooth", block: "start" })
                            }
                          >
                            {t("ctxView.conflicts.locationLine", {
                              order: loc.sectionOrder,
                              label: loc.sectionLabel,
                              line: loc.line,
                              mergedLine: loc.mergedLine,
                            })}
                            {loc.snippet}
                          </button>
                        ))}
                        {conflict.systemFact && (
                          <div style={{ fontSize: 12 }}>
                            {t("ctxView.conflicts.systemFactPrefix", { fact: conflict.systemFact })}
                          </div>
                        )}
                        <div style={{ fontSize: 11.5, opacity: 0.85 }}>{conflict.note}</div>
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="card-header" style={{ marginBottom: 0 }}>
                  <h2 className="card-title">
                    <Clock size={16} /> {t("ctxView.lastReturn.title")}
                  </h2>
                  <span
                    className={`pill ${
                      !preview.lastActualReturn.recorded
                        ? "pill-muted"
                        : !preview.lastActualReturn.returnedBody
                          ? "pill-amber"
                          : preview.lastActualReturn.targetMatches === false
                            ? "pill-amber"
                            : "pill-emerald"
                    }`}
                  >
                    {!preview.lastActualReturn.recorded
                      ? t("ctxView.lastReturn.pill.none")
                      : !preview.lastActualReturn.returnedBody
                        ? t("ctxView.lastReturn.pill.noBody")
                        : preview.lastActualReturn.targetMatches === false
                          ? t("ctxView.lastReturn.pill.otherTarget")
                          : t("ctxView.lastReturn.pill.matched")}
                  </span>
                </div>
                <div style={{ fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.6 }}>
                  {preview.lastActualReturn.note}
                </div>
                {preview.lastActualReturn.recorded && (
                  <>
                    <div className="context-preview-stat-row">
                      <span>
                        {t("ctxView.lastReturn.time")}
                        {preview.lastActualReturn.timestamp
                          ? formatDateTime(preview.lastActualReturn.timestamp)
                          : t("ctxView.lastReturn.notRecorded")}
                      </span>
                      <span>
                        {t("ctxView.lastReturn.target")}
                        {preview.lastActualReturn.target ?? t("ctxView.lastReturn.notRecorded")}
                      </span>
                      <span>
                        {t("ctxView.lastReturn.project")}
                        {preview.lastActualReturn.projectName ?? t("activity.detail.noProject")}
                      </span>
                      <span>
                        {t("ctxView.lastReturn.status")}
                        {preview.lastActualReturn.status
                          ? t(ACTIVITY_STATUS_KEYS[preview.lastActualReturn.status])
                          : t("ctxView.lastReturn.notRecorded")}
                      </span>
                      <span>
                        {t("ctxView.lastReturn.execution")}
                        {preview.lastActualReturn.execution
                          ? t(ACTIVITY_EXECUTION_KEYS[preview.lastActualReturn.execution])
                          : t("ctxView.lastReturn.notRecorded")}
                      </span>
                      <span>
                        {t("ctxView.lastReturn.responseChars", { chars: preview.lastActualReturn.responseChars ?? 0 })}
                        {preview.lastActualReturn.responseTruncated
                          ? t("ctxView.lastReturn.responseTruncatedSuffix")
                          : ""}
                      </span>
                    </div>
                    {preview.lastActualReturn.summary && (
                      <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                        {formatActivitySummary(preview.lastActualReturn.summary, locale)}
                      </div>
                    )}
                    {preview.lastActualReturn.responsePreview && (
                      <pre className="activity-preview">{preview.lastActualReturn.responsePreview}</pre>
                    )}
                    <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
                      {t("ctxView.lastReturn.adoptionNote")}
                    </div>
                  </>
                )}
              </div>

              <div className="card">
                <details className="context-preview-full">
                  <summary>
                    <Info size={14} /> {t("ctxView.full.summary")}
                  </summary>
                  <div className="activity-preview-toolbar" style={{ marginTop: 10 }}>
                    <span className="pill pill-muted">
                      {t("ctxView.full.estimatePill", {
                        chars: preview.usage.chars.toLocaleString(),
                        tokens: preview.usage.estimatedTokens.toLocaleString(),
                      })}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => onCopy(preview.mergedText, t("ctxView.full.copyLabel"))}
                    >
                      <Copy size={12} /> {t("ctxView.full.copy")}
                    </button>
                  </div>
                  <pre className="context-preview-text context-preview-full-text">
                    {preview.mergedText || t("ctxView.full.emptyBody")}
                  </pre>
                </details>
              </div>
            </>
          )}
        </>
      )}
    </>
  );
};
