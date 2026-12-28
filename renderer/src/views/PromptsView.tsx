import React, { useEffect, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Copy,
  FileDown,
  Layers,
  Plus,
  Save,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { useI18n } from "../i18n";
import { SourceImportCard } from "../SourceImportCard";
import { ModuleSourceReview } from "../ModuleSourceReview";
import { PromptDraftsPanel, type DraftActionResult, type RebasePreviewActionResult } from "../PromptDraftsPanel";
import { PromptVersionHistoryPanel, type RollbackVersionUiResult } from "../PromptVersionHistoryPanel";
import {
  formatModuleSourceKindLabel,
  formatPromptModuleScopeLabel,
  formatSourceHealthWarning,
} from "../../../src/core/prompt-view-text";
import type {
  ApplySectionSelectionInput,
  ExternalSourcePreview,
  ImportPromptModuleSourceInput,
  HubSnapshot,
  ModuleSourceInspection,
  PromptModule,
  PromptModuleInput,
  PromptModulePatch,
  PromptModuleScope,
  PromptModuleSourceHealth,
  PromptVersionDetailResult,
  SectionChangePreview,
  SectionSelector,
} from "../types";

interface ModuleMutationResult {
  ok: boolean;
  error?: string;
}

type PropsPreviewSectionChange = (
  id: string,
  selectors: SectionSelector[] | null
) => Promise<{ ok: boolean; error?: string; preview?: SectionChangePreview }>;
type PropsApplySectionChange = (
  id: string,
  input: ApplySectionSelectionInput
) => Promise<ModuleMutationResult>;

interface Props {
  snapshot: HubSnapshot;
  onAddModule: (input: PromptModuleInput) => Promise<ModuleMutationResult>;
  onUpdateModule: (id: string, patch: PromptModulePatch) => Promise<ModuleMutationResult>;
  onDeleteModule: (id: string) => Promise<ModuleMutationResult>;
  onMoveModule: (id: string, direction: "up" | "down") => Promise<ModuleMutationResult>;
  onPickMarkdownFile: () => Promise<string | null>;
  onPreviewSourceFile: (
    filePath: string
  ) => Promise<{ ok: boolean; error?: string; preview?: ExternalSourcePreview }>;
  onImportSource: (input: ImportPromptModuleSourceInput) => Promise<ModuleMutationResult>;
  onInspectSource: (
    id: string
  ) => Promise<{ ok: boolean; error?: string; inspection?: ModuleSourceInspection }>;
  onConfirmSource: (
    id: string,
    input: { expectedCandidateHash: string; expectedCandidateRealPath: string }
  ) => Promise<ModuleMutationResult>;
  onRejectSource: (id: string, rejectedHash?: string) => Promise<ModuleMutationResult>;
  onPreviewSectionChange: PropsPreviewSectionChange;
  onApplySectionChange: PropsApplySectionChange;
  onNotify: (message: string) => void;
  onRejectDraft: (draftId: string, note?: string) => Promise<DraftActionResult>;
  onDeleteDraft: (draftId: string) => Promise<DraftActionResult>;
  onApproveDraft?: (
    draftId: string,
    options?: { note?: string; expectedCurrentRevision?: number | null }
  ) => Promise<DraftActionResult>;
  onRebaseDraft?: (
    draftId: string,
    options?: { expectedCurrentRevision?: number | null }
  ) => Promise<DraftActionResult>;
  onPreviewRebaseDraft?: (draftId: string) => Promise<RebasePreviewActionResult>;
  onGetPromptVersionDetail?: (versionId: string) => Promise<PromptVersionDetailResult>;
  onRollbackVersion?: (versionId: string, reason?: string) => Promise<RollbackVersionUiResult>;
  onOpenPreview: () => void;
  onCopy: (text: string, label: string) => void;
}

type SectionKey = "modules" | "drafts" | "versions" | "rules";

function parseMaxCharsInput(raw: string): number | null | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isInteger(value) && value >= 1 && value <= 100_000 ? value : undefined;
}

interface ModuleCardProps {
  module: PromptModule;
  projects: HubSnapshot["projects"];
  isFirst: boolean;
  isLast: boolean;
  sourceHealth?: PromptModuleSourceHealth;
  onUpdateModule: Props["onUpdateModule"];
  onDeleteModule: Props["onDeleteModule"];
  onMoveModule: Props["onMoveModule"];
  onInspectSource: Props["onInspectSource"];
  onConfirmSource: Props["onConfirmSource"];
  onRejectSource: Props["onRejectSource"];
  onPreviewSectionChange: Props["onPreviewSectionChange"];
  onApplySectionChange: Props["onApplySectionChange"];
  onNotify: Props["onNotify"];
  onCopy: Props["onCopy"];
}

const PromptModuleCard: React.FC<ModuleCardProps> = ({
  module,
  projects,
  isFirst,
  isLast,
  sourceHealth,
  onUpdateModule,
  onDeleteModule,
  onMoveModule,
  onInspectSource,
  onConfirmSource,
  onRejectSource,
  onPreviewSectionChange,
  onApplySectionChange,
  onNotify,
  onCopy,
}) => {
  const { t, locale } = useI18n();
  const drawer = React.useRef<HTMLDialogElement>(null);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (editing) drawer.current?.showModal();
  }, [editing]);
  const [title, setTitle] = useState(module.title);
  const [content, setContent] = useState(module.content);
  const [enabled, setEnabled] = useState(module.enabled);
  const [order, setOrder] = useState(String(module.order));
  const [maxCharsRaw, setMaxCharsRaw] = useState(module.maxChars === null ? "" : String(module.maxChars));
  const [scope, setScope] = useState<PromptModuleScope>(module.scope);
  const [projectId, setProjectId] = useState<string>(module.projectId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const scopeOptions: Array<{ value: PromptModuleScope; label: string; hint: string }> = [
    { value: "global", label: t("prompts.scope.global.label"), hint: t("prompts.scope.global.hint") },
    { value: "projects", label: t("prompts.scope.projects.label"), hint: t("prompts.scope.projects.hint") },
    { value: "project", label: t("prompts.scope.project.label"), hint: t("prompts.scope.project.hint") },
  ];
  const resolveProject = (id: string) => projects.find((p) => p.id === id);
  const scopeLabel = formatPromptModuleScopeLabel(module.scope, module.projectId, resolveProject, t);
  const sourceKindLabel = formatModuleSourceKindLabel(module.sourceKind, t);
  const healthPillText =
    sourceHealth && sourceHealth.state !== "ok"
      ? formatSourceHealthWarning(sourceHealth.state, module.source, sourceHealth.realPath, t)
      : null;

  // 仅在模块自身版本变化时重置编辑草稿，避免活动流水推送快照覆盖正在输入的内容。
  useEffect(() => {
    setTitle(module.title);
    setContent(module.content);
    setEnabled(module.enabled);
    setOrder(String(module.order));
    setMaxCharsRaw(module.maxChars === null ? "" : String(module.maxChars));
    setScope(module.scope);
    setProjectId(module.projectId ?? "");
    setError(null);
    setConfirmDelete(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [module.id, module.revision, editing]);

  const isLegacy =
    module.sourceKind === "global_prompt" || module.sourceKind === "project_prompt";
  const displayTitle =
    module.sourceKind === "global_prompt" && module.title === "全局提示词"
      ? t("ctxPreview.section.defaultGlobalPromptTitle")
      : module.sourceKind === "project_prompt" && module.title === "项目专属提示词"
        ? t("ctxPreview.section.defaultProjectPromptTitle")
        : module.title;
  const isDeletable = !isLegacy;
  const isFileReference = module.sourceKind === "file_reference";
  const dirty =
    title !== module.title ||
    (!isFileReference && content !== module.content) ||
    enabled !== module.enabled ||
    order !== String(module.order) ||
    maxCharsRaw !== (module.maxChars === null ? "" : String(module.maxChars)) ||
    scope !== module.scope ||
    projectId !== (module.projectId ?? "");

  const handleSave = async () => {
    setError(null);
    const parsedOrder = Number(order.trim());
    if (!/^\d+$/.test(order.trim()) || !Number.isInteger(parsedOrder)) {
      setError(t("prompts.error.order"));
      return;
    }
    const parsedMax = parseMaxCharsInput(maxCharsRaw);
    if (parsedMax === undefined) {
      setError(t("prompts.error.maxChars"));
      return;
    }
    const patch: PromptModulePatch = { title, enabled, order: parsedOrder, maxChars: parsedMax };
    if (!isFileReference) patch.content = content;
    if (!isLegacy) {
      patch.scope = scope;
      patch.projectId = scope === "project" ? projectId || null : null;
    }
    setBusy(true);
    try {
      const result = await onUpdateModule(module.id, patch);
      if (!result.ok) setError(result.error ?? t("prompts.error.save"));
    } finally {
      setBusy(false);
    }
  };

  const closeEditor = () => {
    if (busy || (dirty && !window.confirm(t("prompts.discardDraftConfirm")))) return;
    drawer.current?.close();
    setEditing(false);
  };

  return (
    <>
      <div className="module-summary">
        <Layers size={19} />
        <button className="module-name" onClick={() => setEditing(true)}>
          <strong>{displayTitle}</strong>
          <span>{scopeLabel} · {sourceKindLabel} · {t("prompts.orderShort", { order: module.order })}</span>
          {healthPillText && <span className="pill pill-amber">{healthPillText}</span>}
        </button>
        <span className={`pill ${module.enabled ? "pill-emerald" : "pill-muted"}`}>{module.enabled ? t("prompts.enabled") : t("prompts.disabled")}</span>
        <button className="btn btn-sm" disabled={isFirst} title={t("prompts.moveUpTitle")} onClick={() => void onMoveModule(module.id, "up")}><ArrowUp size={15} /></button>
        <button className="btn btn-sm" disabled={isLast} title={t("prompts.moveDownTitle")} onClick={() => void onMoveModule(module.id, "down")}><ArrowDown size={15} /></button>
        <button className="btn btn-sm" onClick={() => setEditing(true)}>{t("prompts.edit")}</button>
      </div>
      {editing && <dialog className="module-drawer" ref={drawer} aria-label={t("prompts.drawer.editAria")}
        onCancel={e => { e.preventDefault(); closeEditor(); }}
        onKeyDown={e => {
          if (e.ctrlKey && e.key.toLowerCase() === "s") {
            e.preventDefault();
            if (dirty && !busy) void handleSave();
          }
        }}>
        <div className="drawer-top"><h2 className="card-title">{t("prompts.drawer.title")}</h2>
          <button className="btn btn-sm" disabled={busy} onClick={closeEditor}>{t("prompts.drawer.close")}</button>
        </div>
    <div className={`card prompt-module-card ${!enabled ? "prompt-module-disabled" : ""}`}>
      <div className="card-header" style={{ marginBottom: 0, flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span className={`pill ${enabled ? "pill-emerald" : "pill-muted"}`}>
            {enabled ? t("prompts.enabled") : t("prompts.disabled")}
          </span>
          <span className="pill pill-blue">{sourceKindLabel}</span>
          <span className="pill pill-muted">{t("prompts.orderShort", { order: module.order })}</span>
          {module.maxChars !== null && <span className="pill pill-amber">{t("prompts.maxCharsPill", { count: module.maxChars })}</span>}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            className="btn btn-sm"
            disabled={isFirst || busy}
            title={t("prompts.moveUpDetail")}
            onClick={() => void onMoveModule(module.id, "up")}
          >
            <ArrowUp size={13} /> {t("prompts.moveUp")}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={isLast || busy}
            title={t("prompts.moveDownDetail")}
            onClick={() => void onMoveModule(module.id, "down")}
          >
            <ArrowDown size={13} /> {t("prompts.moveDown")}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            title={t("prompts.copyContent")}
            onClick={() => onCopy(module.content, t("prompts.copyContentLabel", { title: displayTitle }))}
          >
            <Copy size={12} />
          </button>
        </div>
      </div>

      <div className="prompt-module-meta-line">{t("prompts.scopeLine", { scope: scopeLabel })}</div>

      <div className="mcp-form-grid">
        <div className="mcp-field">
          <label className="mcp-field-label">{t("prompts.field.title")}</label>
          <input
            className="input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={80}
            placeholder={t("prompts.field.titlePlaceholder")}
          />
        </div>
        <div className="mcp-field">
          <label className="mcp-field-label">{t("prompts.field.order")}</label>
          <input
            className="input"
            value={order}
            onChange={(e) => setOrder(e.target.value)}
            inputMode="numeric"
            placeholder="100"
          />
        </div>
        <div className="mcp-field">
          <label className="mcp-field-label">{t("prompts.field.maxChars")}</label>
          <input
            className="input"
            value={maxCharsRaw}
            onChange={(e) => setMaxCharsRaw(e.target.value)}
            inputMode="numeric"
            placeholder={t("prompts.field.maxCharsPlaceholder")}
          />
        </div>
        <div className="mcp-field">
          <label className="mcp-field-label">{t("prompts.field.enabled")}</label>
          <label style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 34, fontSize: 13 }}>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            {t("prompts.field.enabledHint")}
          </label>
        </div>
        {!isLegacy && (
          <>
            <div className="mcp-field">
              <label className="mcp-field-label">{t("prompts.field.scope")}</label>
              <select
                className="input"
                value={scope}
                onChange={(e) => setScope(e.target.value as PromptModuleScope)}
              >
                {scopeOptions.map((opt) => (
                  <option key={opt.value} value={opt.value} title={opt.hint}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            {scope === "project" && (
              <div className="mcp-field">
                <label className="mcp-field-label">{t("prompts.field.project")}</label>
                <select
                  className="input"
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                >
                  <option value="">{t("prompts.field.projectPlaceholder")}</option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name} ({project.rootPath})
                    </option>
                  ))}
                </select>
              </div>
            )}
          </>
        )}
      </div>

      {isLegacy && (
        <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.6 }}>
          {t("prompts.legacyHint")}
        </div>
      )}

      <textarea
        className="textarea"
        readOnly={isFileReference}
        rows={Math.min(14, Math.max(4, content.split("\n").length + 1))}
        value={content}
        onChange={(e) => setContent(e.target.value)}
        placeholder={t("prompts.contentPlaceholder")}
      />

      {isFileReference && (
        <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.6 }}>
          {t("prompts.referenceHint")}
        </div>
      )}

      {module.source && (
        <ModuleSourceReview
          module={module}
          health={sourceHealth}
          onInspect={onInspectSource}
          onConfirm={onConfirmSource}
          onReject={onRejectSource}
          onPreviewSectionChange={onPreviewSectionChange}
          onApplySectionChange={onApplySectionChange}
          notify={onNotify}
        />
      )}

      {error && (
        <div className="inline-notice inline-notice-rose" style={{ marginTop: 0 }}>
          {error}
        </div>
      )}

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
          {dirty
            ? t("prompts.unsaved")
            : t("prompts.savedAt", {
                revision: module.revision,
                time: new Date(module.updatedAt).toLocaleString(locale, { hour12: false }),
              })}
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          {!isLegacy && !confirmDelete && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={13} /> {isDeletable && module.sourceKind !== "custom" ? t("prompts.deleteWithSource") : t("prompts.deletePlain")}
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy || !dirty}
            onClick={() => void handleSave()}
          >
            <Save size={13} /> {busy ? t("prompts.saving") : t("prompts.save")}
          </button>
        </div>
      </div>

      {confirmDelete && (
        <div className="remove-confirm-bar">
          <span>
            {t(module.source ? "prompts.deleteConfirm.source" : "prompts.deleteConfirm.plain", { title: displayTitle })}
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn btn-sm btn-danger"
              onClick={async () => {
                const res = await onDeleteModule(module.id);
                if (!res.ok) setError(res.error ?? t("prompts.error.delete"));
                setConfirmDelete(false);
              }}
            >
              {t("prompts.confirmDelete")}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setConfirmDelete(false)}>
              {t("prompts.cancel")}
            </button>
          </div>
        </div>
      )}
    </div>
      </dialog>}
    </>
  );
};

const SECTION_TABS: Array<{ key: SectionKey; labelKey: "prompts.tab.modules" | "prompts.tab.drafts" | "prompts.tab.versions" | "prompts.tab.rules" }> = [
  { key: "modules", labelKey: "prompts.tab.modules" },
  { key: "drafts", labelKey: "prompts.tab.drafts" },
  { key: "versions", labelKey: "prompts.tab.versions" },
  { key: "rules", labelKey: "prompts.tab.rules" },
];

export const PromptsView: React.FC<Props> = ({
  snapshot,
  onAddModule,
  onUpdateModule,
  onDeleteModule,
  onMoveModule,
  onPickMarkdownFile,
  onPreviewSourceFile,
  onImportSource,
  onInspectSource,
  onConfirmSource,
  onRejectSource,
  onPreviewSectionChange,
  onApplySectionChange,
  onNotify,
  onRejectDraft,
  onDeleteDraft,
  onApproveDraft,
  onRebaseDraft,
  onPreviewRebaseDraft,
  onGetPromptVersionDetail,
  onRollbackVersion,
  onOpenPreview,
  onCopy,
}) => {
  const { t } = useI18n();
  const [section, setSection] = useState<SectionKey>("modules");
  const [search, setSearch] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newScope, setNewScope] = useState<PromptModuleScope>("projects");
  const [newProjectId, setNewProjectId] = useState("");
  const [newMaxChars, setNewMaxChars] = useState("");
  const [newContent, setNewContent] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [filterScope, setFilterScope] = useState<"all" | PromptModuleScope>("all");

  useEffect(() => {
    if (!newProjectId && snapshot.projects[0]) setNewProjectId(snapshot.projects[0].id);
  }, [snapshot.projects, newProjectId]);

  const scopeOptions: Array<{ value: PromptModuleScope; label: string; hint: string }> = [
    { value: "global", label: t("prompts.scope.global.label"), hint: t("prompts.scope.global.hint") },
    { value: "projects", label: t("prompts.scope.projects.label"), hint: t("prompts.scope.projects.hint") },
    { value: "project", label: t("prompts.scope.project.label"), hint: t("prompts.scope.project.hint") },
  ];

  const handleCreate = async () => {
    setCreateError(null);
    const parsedMax = parseMaxCharsInput(newMaxChars);
    if (parsedMax === undefined) {
      setCreateError(t("prompts.error.maxChars"));
      return;
    }
    if (newScope === "project" && !newProjectId) {
      setCreateError(t("prompts.error.projectRequired"));
      return;
    }
    setCreateBusy(true);
    try {
      const res = await onAddModule({
        title: newTitle,
        scope: newScope,
        projectId: newScope === "project" ? newProjectId : null,
        maxChars: parsedMax,
        content: newContent,
        enabled: true,
      });
      if (!res.ok) {
        setCreateError(res.error ?? t("prompts.error.create"));
      } else {
        setNewTitle("");
        setNewContent("");
        setNewMaxChars("");
        setShowCreate(false);
      }
    } finally {
      setCreateBusy(false);
    }
  };

  const visibleModules = snapshot.promptModules.filter(
    (m) => (filterScope === "all" || m.scope === filterScope) && m.title.toLowerCase().includes(search.trim().toLowerCase())
  );
  const enabledCount = snapshot.promptModules.filter((m) => m.enabled).length;

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t("nav.prompts")}</h1>
          <p className="page-desc">
            {t("prompts.desc")}
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, flexShrink: 0, flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn btn-sm"
            style={{ whiteSpace: "nowrap" }}
            onClick={onOpenPreview}
          >
            <SlidersHorizontal size={13} /> {t("prompts.openPreview")}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            style={{ whiteSpace: "nowrap" }}
            onClick={() => {
              setSection("modules");
              setShowImport((v) => !v);
              setShowCreate(false);
            }}
          >
            <FileDown size={14} /> {showImport ? t("prompts.importHide") : t("prompts.importShow")}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            style={{ whiteSpace: "nowrap" }}
            onClick={() => {
              setSection("modules");
              setShowCreate((v) => !v);
              setShowImport(false);
            }}
          >
            <Plus size={14} /> {showCreate ? t("prompts.createHide") : t("prompts.createShow")}
          </button>
        </div>
      </div>

      <div className="module-tabs">
        {SECTION_TABS.map(({ key, labelKey }) =>
          <button key={key} aria-pressed={section === key} onClick={() => setSection(key)}>{t(labelKey)}
            {key === "drafts" && <span> {snapshot.promptDrafts?.filter(d => d.status === "pending").length ?? 0}</span>}
          </button>)}
      </div>
      {section === "rules" && (
      <div className="card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div className="card-header" style={{ marginBottom: 0 }}>
          <h2 className="card-title">
            <Layers size={16} /> {t("prompts.rules.title")}
          </h2>
          <span className="pill pill-muted">
            {t("prompts.rules.count", { enabled: enabledCount, total: snapshot.promptModules.length })}
          </span>
        </div>
        <div style={{ fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.7 }}>
          <div>
            {t("prompts.rules.para1.a")}
            <strong>200</strong>
            {t("prompts.rules.para1.b")}
            <strong>400</strong>
            {t("prompts.rules.para1.c")}
          </div>
          <div>{t("prompts.rules.para2")}</div>
          <div>{t("prompts.rules.para3")}</div>
        </div>
      </div>

      )}
      {section === "drafts" && <PromptDraftsPanel
        drafts={snapshot.promptDrafts ?? []}
        projects={snapshot.projects}
        onReject={onRejectDraft}
        onDelete={onDeleteDraft}
        onApprove={onApproveDraft}
        onRebase={onRebaseDraft}
        onPreviewRebase={onPreviewRebaseDraft}
      />}

      {section === "versions" && onGetPromptVersionDetail && onRollbackVersion && (
        <PromptVersionHistoryPanel
          versions={snapshot.promptVersionSummaries ?? []}
          promptModules={snapshot.promptModules}
          projects={snapshot.projects}
          onLoadDetail={onGetPromptVersionDetail}
          onRollback={onRollbackVersion}
          onNotify={onNotify}
        />
      )}

      <div className="module-manager" hidden={section !== "modules"}>
      {showImport && (
        <SourceImportCard
          projects={snapshot.projects}
          onPickMarkdownFile={onPickMarkdownFile}
          onPreviewSourceFile={onPreviewSourceFile}
          onImportSource={onImportSource}
          onCancel={() => setShowImport(false)}
        />
      )}

      {showCreate && (
        <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="card-title">{t("prompts.create.title")}</div>
          <div className="mcp-form-grid">
            <div className="mcp-field">
              <label className="mcp-field-label">{t("prompts.create.name")}</label>
              <input
                className="input"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder={t("prompts.create.namePlaceholder")}
              />
            </div>
            <div className="mcp-field">
              <label className="mcp-field-label">{t("prompts.field.scope")}</label>
              <select
                className="input"
                value={newScope}
                onChange={(e) => setNewScope(e.target.value as PromptModuleScope)}
              >
                {scopeOptions.map((opt) => (
                  <option key={opt.value} value={opt.value} title={opt.hint}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            {newScope === "project" && (
              <div className="mcp-field">
                <label className="mcp-field-label">{t("prompts.field.project")}</label>
                <select
                  className="input"
                  value={newProjectId}
                  onChange={(e) => setNewProjectId(e.target.value)}
                >
                  {snapshot.projects.length === 0 && <option value="">{t("prompts.noProjects")}</option>}
                  {snapshot.projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="mcp-field">
              <label className="mcp-field-label">{t("prompts.create.maxChars")}</label>
              <input
                className="input"
                value={newMaxChars}
                onChange={(e) => setNewMaxChars(e.target.value)}
                placeholder={t("prompts.create.maxCharsPlaceholder")}
              />
            </div>
          </div>
          <textarea
            className="textarea"
            rows={5}
            value={newContent}
            onChange={(e) => setNewContent(e.target.value)}
            placeholder={t("prompts.create.contentPlaceholder")}
          />
          {createError && <div className="inline-notice inline-notice-rose">{createError}</div>}
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={createBusy}
              onClick={() => void handleCreate()}
            >
              {createBusy ? t("prompts.create.creating") : t("prompts.create.submit")}
            </button>
          </div>
        </div>
      )}

      <div className="toolbar" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>{t("prompts.filterLabel")}</span>
        <button
          type="button"
          className={`btn btn-sm ${filterScope === "all" ? "btn-primary" : ""}`}
          onClick={() => setFilterScope("all")}
        >
          {t("prompts.filter.all", { count: snapshot.promptModules.length })}
        </button>
        <button
          type="button"
          className={`btn btn-sm ${filterScope === "global" ? "btn-primary" : ""}`}
          onClick={() => setFilterScope("global")}
        >
          {t("prompts.filter.global")}
        </button>
        <button
          type="button"
          className={`btn btn-sm ${filterScope === "projects" ? "btn-primary" : ""}`}
          onClick={() => setFilterScope("projects")}
        >
          {t("prompts.filter.projects")}
        </button>
        <button
          type="button"
          className={`btn btn-sm ${filterScope === "project" ? "btn-primary" : ""}`}
          onClick={() => setFilterScope("project")}
        >
          {t("prompts.filter.project")}
        </button>
        <input type="search" className="input module-search" aria-label={t("prompts.searchAria")} placeholder={t("prompts.searchPlaceholder")} value={search} onChange={e => setSearch(e.target.value)} />
      </div>

      {!visibleModules.length && <p className="page-desc">{t("prompts.empty")}</p>}
      {visibleModules.map((module) => (
        <PromptModuleCard
          key={module.id}
          module={module}
          projects={snapshot.projects}
          isFirst={visibleModules[0]?.id === module.id}
          isLast={visibleModules[visibleModules.length - 1]?.id === module.id}
          sourceHealth={snapshot.promptModuleSourceHealth?.[module.id]}
          onUpdateModule={onUpdateModule}
          onDeleteModule={onDeleteModule}
          onMoveModule={onMoveModule}
          onInspectSource={onInspectSource}
          onConfirmSource={onConfirmSource}
          onRejectSource={onRejectSource}
          onPreviewSectionChange={onPreviewSectionChange}
          onApplySectionChange={onApplySectionChange}
          onNotify={onNotify}
          onCopy={onCopy}
        />
      ))}
      </div>
    </>
  );
};
