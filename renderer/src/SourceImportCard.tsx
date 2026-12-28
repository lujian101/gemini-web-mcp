import React, { useState } from "react";
import { FileDown, FolderOpen, ListTree, RefreshCw, ShieldCheck } from "lucide-react";
import { useI18n } from "./i18n";
import { SectionTreePicker } from "./SectionTreePicker";
import type {
  ExternalSourcePreview,
  ImportPromptModuleSourceInput,
  PromptModuleScope,
  HubSnapshot,
  SectionSelector,
} from "./types";

interface Props {
  projects: HubSnapshot["projects"];
  onPickMarkdownFile: () => Promise<string | null>;
  onPreviewSourceFile: (
    filePath: string
  ) => Promise<{ ok: boolean; error?: string; preview?: ExternalSourcePreview }>;
  onImportSource: (input: ImportPromptModuleSourceInput) => Promise<{ ok: boolean; error?: string }>;
  onCancel: () => void;
}

function parseMaxChars(raw: string): number | null | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isInteger(value) && value >= 1 && value <= 100_000 ? value : undefined;
}

export const SourceImportCard: React.FC<Props> = ({
  projects,
  onPickMarkdownFile,
  onPreviewSourceFile,
  onImportSource,
  onCancel,
}) => {
  const { t } = useI18n();
  const [sourcePath, setSourcePath] = useState("");
  const [preview, setPreview] = useState<ExternalSourcePreview | null>(null);
  const [title, setTitle] = useState("");
  const [mode, setMode] = useState<"reference" | "copy">("reference");
  const [scope, setScope] = useState<PromptModuleScope>("projects");
  const [projectId, setProjectId] = useState("");
  const [maxCharsRaw, setMaxCharsRaw] = useState("");
  const [rangeMode, setRangeMode] = useState<"sections" | "whole">("sections");
  const [selectedSelectors, setSelectedSelectors] = useState<SectionSelector[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveProjectId = projectId || projects[0]?.id || "";

  const handlePick = async () => {
    const picked = await onPickMarkdownFile();
    if (picked) {
      setSourcePath(picked);
      setPreview(null);
      setError(null);
    }
  };

  const handlePreview = async () => {
    setError(null);
    setBusy(true);
    try {
      const res = await onPreviewSourceFile(sourcePath);
      if (!res.ok || !res.preview) {
        setPreview(null);
        setError(res.error ?? t("sourceImport.error.read"));
      } else {
        setPreview(res.preview);
        // 默认不预选任何章节，由用户显式勾选，避免误把「人设」或专属协议带入。
      }
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async () => {
    if (!preview) return;
    setError(null);
    const maxChars = parseMaxChars(maxCharsRaw);
    if (maxChars === undefined) {
      setError(t("prompts.error.maxChars"));
      return;
    }
    if (scope === "project" && !effectiveProjectId) {
      setError(t("prompts.error.projectRequired"));
      return;
    }
    if (rangeMode === "sections" && selectedSelectors.length === 0) {
      setError(t("sourceImport.error.noSections"));
      return;
    }
    setBusy(true);
    try {
      const res = await onImportSource({
        sourcePath: preview.selectedPath,
        expectedSha256: preview.sha256,
        expectedRealPath: preview.realPath,
        mode,
        title: title.trim() || undefined,
        scope,
        projectId: scope === "project" ? effectiveProjectId : null,
        maxChars,
        ...(rangeMode === "sections" ? { selectors: selectedSelectors } : {}),
      });
      if (!res.ok) {
        setError(res.error ?? t("sourceImport.error.import"));
      } else {
        setPreview(null);
        setSourcePath("");
        setTitle("");
        onCancel();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="card-header" style={{ marginBottom: 0 }}>
        <h2 className="card-title">
          <FileDown size={16} /> {t("sourceImport.title")}
        </h2>
        <button type="button" className="btn btn-sm" onClick={onCancel}>
          {t("sourceImport.collapse")}
        </button>
      </div>

      <div style={{ fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.7 }}>
        <div><strong>{t("sourceImport.intro.copy.a")}</strong>{t("sourceImport.intro.copy.b")}</div>
        <div><strong>{t("sourceImport.intro.reference.a")}</strong>{t("sourceImport.intro.reference.b")}</div>
        <div>{t("sourceImport.intro.tail")}</div>
      </div>

      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <input
          className="input"
          style={{ flex: 1 }}
          value={sourcePath}
          onChange={(e) => {
            setSourcePath(e.target.value);
            setPreview(null);
          }}
          placeholder={t("sourceImport.pathPlaceholder")}
        />
        <button type="button" className="btn btn-sm" style={{ whiteSpace: "nowrap" }} onClick={() => void handlePick()}>
          <FolderOpen size={13} /> {t("sourceImport.pick")}
        </button>
        <button
          type="button"
          className="btn btn-sm btn-primary"
          style={{ whiteSpace: "nowrap" }}
          disabled={busy || !sourcePath.trim()}
          onClick={() => void handlePreview()}
        >
          <RefreshCw size={13} /> {busy ? t("sourceImport.checking") : t("sourceImport.check")}
        </button>
      </div>

      {preview && (
        <div className="prompt-source-preview-box">
          <div className="context-preview-stat-row" style={{ flexWrap: "wrap" }}>
            <span>{t("sourceImport.preview.charCount", { count: preview.charCount })}</span>
            <span>{t("sourceImport.preview.sizeBytes", { bytes: preview.sizeBytes })}</span>
            <span>SHA-256: {preview.sha256.slice(0, 16)}…</span>
          </div>
          <div className="project-path">{t("sourceImport.preview.realPath", { path: preview.realPath })}</div>
          <pre className="context-preview-text" style={{ maxHeight: 200, overflow: "auto" }}>
            {preview.excerpt}
            {preview.excerptTruncated ? t("sourceImport.preview.excerptTruncated") : ""}
          </pre>

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <ListTree size={14} style={{ color: "var(--text-muted)" }} />
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>{t("sourceImport.range.title")}</span>
              <button
                type="button"
                className={`btn btn-sm ${rangeMode === "sections" ? "btn-primary" : ""}`}
                onClick={() => setRangeMode("sections")}
              >
                {t("sourceImport.range.sections")}
              </button>
              <button
                type="button"
                className={`btn btn-sm ${rangeMode === "whole" ? "btn-primary" : ""}`}
                onClick={() => setRangeMode("whole")}
              >
                {t("sourceImport.range.whole")}
              </button>
            </div>
            {rangeMode === "sections" ? (
              <>
                <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.6 }}>
                  {t("sourceImport.range.sectionsHint")}
                </div>
                <SectionTreePicker
                  headings={preview.headings}
                  selectedSelectors={selectedSelectors}
                  onChange={setSelectedSelectors}
                />
                <div style={{ fontSize: 12, color: selectedSelectors.length ? "var(--text-muted)" : "var(--pill-amber, #fbbf24)" }}>
                  {t("sourceImport.range.selectedCount", { count: selectedSelectors.length })}
                </div>
              </>
            ) : (
              <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
                {t("sourceImport.range.wholeHint")}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="mcp-form-grid">
        <div className="mcp-field">
          <label className="mcp-field-label">{t("sourceImport.field.title")}</label>
          <input
            className="input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("sourceImport.field.titlePlaceholder")}
          />
        </div>
        <div className="mcp-field">
          <label className="mcp-field-label">{t("sourceImport.field.mode")}</label>
          <select
            className="input"
            value={mode}
            onChange={(e) => setMode(e.target.value as "reference" | "copy")}
          >
            <option value="reference">{t("sourceImport.mode.reference")}</option>
            <option value="copy">{t("sourceImport.mode.copy")}</option>
          </select>
        </div>
        <div className="mcp-field">
          <label className="mcp-field-label">{t("prompts.field.scope")}</label>
          <select
            className="input"
            value={scope}
            onChange={(e) => setScope(e.target.value as PromptModuleScope)}
          >
            <option value="projects">{t("prompts.scope.projects.label")}</option>
            <option value="global">{t("prompts.scope.global.label")}</option>
            <option value="project">{t("prompts.scope.project.label")}</option>
          </select>
        </div>
        {scope === "project" && (
          <div className="mcp-field">
            <label className="mcp-field-label">{t("prompts.field.project")}</label>
            <select className="input" value={effectiveProjectId} onChange={(e) => setProjectId(e.target.value)}>
              {projects.length === 0 && <option value="">{t("prompts.noProjects")}</option>}
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="mcp-field">
          <label className="mcp-field-label">{t("sourceImport.field.maxChars")}</label>
          <input
            className="input"
            value={maxCharsRaw}
            onChange={(e) => setMaxCharsRaw(e.target.value)}
            placeholder={t("sourceImport.field.maxCharsPlaceholder")}
          />
        </div>
      </div>

      {error && <div className="inline-notice inline-notice-rose">{error}</div>}

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span style={{ fontSize: 12, color: "var(--text-dim)", display: "flex", alignItems: "center", gap: 6 }}>
          <ShieldCheck size={13} /> {t("sourceImport.footer")}
        </span>
        <button
          type="button"
          className="btn btn-primary"
          style={{ whiteSpace: "nowrap" }}
          disabled={!preview || busy}
          onClick={() => void handleImport()}
        >
          {mode === "copy" ? t("sourceImport.submit.copy") : t("sourceImport.submit.reference")}
        </button>
      </div>
    </div>
  );
};
