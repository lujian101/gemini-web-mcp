import React, { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  Clock,
  Copy,
  FileText,
  FolderPlus,
  Save,
  Search,
  ShieldOff,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import type {
  HubSnapshot,
  ProjectCommandMode,
  ProjectReadMode,
  ProjectRecord,
  ProjectUpdatePatch,
  ProjectWriteMode,
  RepoGuideName,
} from "../types";
import { useI18n } from "../i18n";
import { formatRemainingWrite } from "../utils/remainingWrite";
import type { TranslationKey } from "../../../src/core/i18n";

interface Props {
  snapshot: HubSnapshot;
  isNarrow?: boolean;
  activeProjectId: string | null;
  onSelectActiveProject: (id: string) => void;
  onOpenSkillsForProject: (id: string) => void;
  onAddProject: () => void;
  onUpdateProject: (id: string, patch: ProjectUpdatePatch) => Promise<void>;
  onRemoveProject: (id: string, options?: { keepReadGrant?: boolean }) => Promise<void>;
  onRevokeWrite: (id: string) => void;
  onToggleSkill: (key: string, enabled: boolean) => Promise<void>;
  onCopy: (text: string, label: string) => void;
}

const READ_MODES: Array<{ value: ProjectReadMode; labelKey: TranslationKey }> = [
  { value: "auto", labelKey: "projects.mode.read.auto" },
  { value: "ask", labelKey: "projects.mode.read.ask" },
  { value: "deny", labelKey: "projects.mode.read.deny" },
];

const WRITE_MODES: Array<{ value: ProjectWriteMode; labelKey: TranslationKey }> = [
  { value: "ask", labelKey: "projects.mode.write.ask" },
  { value: "auto", labelKey: "projects.mode.write.auto" },
  { value: "deny", labelKey: "projects.mode.write.deny" },
];

const COMMAND_MODES: Array<{ value: ProjectCommandMode; labelKey: TranslationKey }> = [
  { value: "ask", labelKey: "projects.mode.command.ask" },
  { value: "deny", labelKey: "projects.mode.command.deny" },
];

function formatBytes(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export const ProjectsView: React.FC<Props> = ({
  snapshot,
  isNarrow = false,
  activeProjectId,
  onSelectActiveProject,
  onOpenSkillsForProject,
  onAddProject,
  onUpdateProject,
  onRemoveProject,
  onRevokeWrite,
  onToggleSkill,
  onCopy,
}) => {
  const { t } = useI18n();
  const selected: ProjectRecord | undefined =
    snapshot.projects.find((p) => p.id === activeProjectId) ?? snapshot.projects[0];

  const [nameDraft, setNameDraft] = useState("");
  const [promptDraft, setPromptDraft] = useState("");
  const [search, setSearch] = useState("");
  const dirty = !!selected && (nameDraft !== selected.name || promptDraft !== selected.projectPrompt);
  const canLeave = () => !dirty || window.confirm(t("shell.unsavedProjectConfirm"));
  const [saving, setSaving] = useState(false);
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [permissionsExpanded, setPermissionsExpanded] = useState(true);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [guidesExpanded, setGuidesExpanded] = useState(false);
  const [skillsExpanded, setSkillsExpanded] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isNarrow) setDrawerOpen(false);
  }, [isNarrow]);

  useEffect(() => {
    if (!selected) setDrawerOpen(false);
  }, [selected?.id]);

  const closeDrawer = () => {
    if (canLeave()) setDrawerOpen(false);
  };

  useEffect(() => {
    if (selected && selected.id !== activeProjectId) {
      onSelectActiveProject(selected.id);
    }
  }, [selected?.id, activeProjectId, onSelectActiveProject]);

  useEffect(() => {
    if (selected) {
      setNameDraft(selected.name);
      setPromptDraft(selected.projectPrompt);
    }
    // Only reset drafts when switching to a different project card.
  }, [selected?.id]);

  // 切换选中项目时收起「移除项目」内联确认条与低频折叠面板，防止误操作其他项目。
  useEffect(() => {
    setConfirmRemoveOpen(false);
    setPromptExpanded(false);
    setGuidesExpanded(false);
    setSkillsExpanded(false);
  }, [selected?.id]);

  const handleSave = async () => {
    if (!selected) return;
    setSaving(true);
    try {
      await onUpdateProject(selected.id, {
        name: nameDraft,
        projectPrompt: promptDraft,
      });
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (dirty && !saving) void handleSave();
        return;
      }
      if (isNarrow && drawerOpen && event.key === "Escape") {
        event.preventDefault();
        if (canLeave()) setDrawerOpen(false);
        return;
      }
      const isCtrlK = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k";
      const active = document.activeElement;
      const inEditable =
        active instanceof HTMLElement &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.tagName === "SELECT" ||
          active.isContentEditable);
      const isSlash = event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && !inEditable;
      if ((isCtrlK || isSlash) && !drawerOpen) {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  });

  const toggleGuide = async (guideName: RepoGuideName, exists: boolean, currentlyEnabled: boolean) => {
    if (!selected || !exists) return;
    const next = currentlyEnabled
      ? selected.enabledRepoGuides.filter((g) => g !== guideName)
      : [...selected.enabledRepoGuides, guideName];
    await onUpdateProject(selected.id, { enabledRepoGuides: next });
  };

  const projectSkills = selected
    ? snapshot.skills.items.filter((s) => s.scope === "project" && s.projectId === selected.id)
    : [];
  const foundGuides = selected ? selected.repoGuides.filter((g) => g.exists) : [];
  const enabledGuides = foundGuides.filter((g) => g.enabled);
  const modeLabel = (modes: ReadonlyArray<{ value: string; labelKey: TranslationKey }>, value: string): string => {
    const found = modes.find((m) => m.value === value);
    return found ? t(found.labelKey) : value;
  };
  const readModeLabel = selected ? modeLabel(READ_MODES, selected.readMode) : "";
  const writeModeLabel = selected ? modeLabel(WRITE_MODES, selected.writeMode) : "";
  const commandModeLabel = selected ? modeLabel(COMMAND_MODES, selected.commandMode) : "";
  const enabledSkillCount = projectSkills.filter((s) => s.enabled).length;
  const autoSkillCount = projectSkills.filter((s) => s.enabled && s.modelInvocable).length;
  const promptCharCount = promptDraft.trim().length;

  const buildCombinedCopyText = () => {
    if (!selected) return "";
    const parts: string[] = [];
    if (snapshot.globalPrompt.enabled && snapshot.globalPrompt.prompt.trim()) {
      parts.push(`${t("projects.combined.globalHeader")}\n${snapshot.globalPrompt.prompt.trim()}`);
    }
    parts.push(
      `${t("projects.combined.projectHeader")}\n${t("projects.combined.nameLabel")}: ${nameDraft}\n${t("projects.combined.dirLabel")}: ${selected.rootPath}`
    );
    if (promptDraft.trim()) {
      parts.push(`${t("projects.combined.promptHeader")}\n${promptDraft.trim()}`);
    }
    return parts.join("\n\n");
  };

  const filteredProjects = snapshot.projects.filter((p) =>
    (p.name + " " + p.rootPath).toLowerCase().includes(search.trim().toLowerCase())
  );

  const renderProjectDetail = () => {
    if (!selected) return null;
    return (
      <div className="card project-detail-card">
              <div className="card-header" style={{ marginBottom: 0 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <h2 className="card-title">{selected.name}</h2>
                    {dirty && <span className="pill pill-amber">{t("projects.unsaved")}</span>}
                  </div>
                  <div className="project-path" style={{ marginTop: 4 }} title={selected.rootPath}>
                    {selected.rootPath}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8, flexShrink: 0, flexWrap: "wrap" }}>
                  {selected.writeRemainingMs > 0 && (
                    <button
                      className="btn btn-sm btn-amber"
                      title={t("projects.revokeWriteTitle")}
                      onClick={() => onRevokeWrite(selected.id)}
                    >
                      <ShieldOff size={13} /> {t("projects.revokeWrite")}
                    </button>
                  )}
                  <button
                    className="btn btn-sm btn-ghost"
                    style={{ color: "#fda4af" }}
                    onClick={() => setConfirmRemoveOpen(true)}
                  >
                    <Trash2 size={13} /> {t("projects.remove")}
                  </button>
                </div>
              </div>

              {confirmRemoveOpen && (
                <div className="remove-confirm-bar">
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                    {t("projects.removeConfirm", { name: selected.name })}
                  </div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <button
                      className="btn btn-sm btn-danger"
                      onClick={() => {
                        setConfirmRemoveOpen(false);
                        void onRemoveProject(selected.id);
                      }}
                    >
                      {t("projects.removeConfirmRevoke")}
                    </button>
                    <button
                      className="btn btn-sm"
                      onClick={() => {
                        setConfirmRemoveOpen(false);
                        void onRemoveProject(selected.id, { keepReadGrant: true });
                      }}
                    >
                      {t("projects.removeConfirmKeep")}
                    </button>
                    <button className="btn btn-sm btn-ghost" onClick={() => setConfirmRemoveOpen(false)}>
                      {t("projects.cancel")}
                    </button>
                  </div>
                </div>
              )}

              <section className="project-quickstart" aria-label={t("projects.quickstart.aria")}>
                <div className="project-quickstart-head">
                  <span className="project-quickstart-label">{t("projects.quickstart.aria")}</span>
                  <span className="project-quickstart-hint">{t("projects.quickstart.hint")}</span>
                </div>
                <div className="project-quickstart-grid">
                  <button
                    type="button"
                    className="project-start-card is-primary"
                    onClick={() =>
                      onCopy(
                        t("projects.quickstart.mcpText", { path: selected.rootPath }),
                        t("projects.quickstart.mcpCopyLabel")
                      )
                    }
                  >
                    <div className="project-start-card-top">
                      <Copy size={14} />
                      <strong>{t("projects.quickstart.mcpTitle")}</strong>
                      <span className="pill pill-blue">{t("nav.recommended")}</span>
                    </div>
                    <span className="project-start-card-desc">
                      {t("projects.quickstart.mcpDesc")}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="project-start-card"
                    onClick={() => onCopy(buildCombinedCopyText(), t("projects.quickstart.textLabel"))}
                  >
                    <div className="project-start-card-top">
                      <FileText size={14} />
                      <strong>{t("projects.quickstart.textTitle")}</strong>
                      <span className="pill pill-muted">{t("projects.quickstart.textBadge")}</span>
                    </div>
                    <span className="project-start-card-desc">
                      {t("projects.quickstart.textDesc")}
                    </span>
                  </button>
                </div>
              </section>

              <section className={`project-section ${permissionsExpanded ? "is-expanded" : ""}`}>
                <div
                  className="project-section-bar"
                  role="button"
                  tabIndex={0}
                  aria-expanded={permissionsExpanded}
                  onClick={() => setPermissionsExpanded((v) => !v)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setPermissionsExpanded((v) => !v);
                    }
                  }}
                >
                  <ChevronRight size={14} className="project-section-chevron" />
                  <strong className="project-section-title">{t("projects.section.permissions")}</strong>
                  <div className="project-section-pills">
                    <span className={`pill ${selected.readMode === "deny" ? "pill-rose" : selected.readMode === "auto" ? "pill-blue" : "pill-muted"}`}>
                      {t("projects.section.readPill", { mode: readModeLabel })}
                    </span>
                    <span className={`pill ${selected.writeMode === "deny" ? "pill-rose" : selected.writeMode === "auto" ? "pill-amber" : "pill-muted"}`}>
                      {t("projects.section.writePill", { mode: writeModeLabel })}
                    </span>
                    <span className={`pill ${selected.commandMode === "deny" ? "pill-rose" : "pill-muted"}`}>
                      {t("projects.section.commandPill", { mode: commandModeLabel })}
                    </span>
                  </div>
                  <span className="project-section-hint">
                    {permissionsExpanded ? t("projects.section.effectiveNow") : t("projects.section.expandToAdjust")}
                  </span>
                </div>

                {permissionsExpanded && (
                  <div className="project-section-body">
                    <div className="permission-row">
                      <div className="permission-label">
                        <span>{t("projects.permission.read.title")}</span>
                        <small>{t("projects.permission.read.desc")}</small>
                      </div>
                      <div className="segmented">
                        {READ_MODES.map((m) => (
                          <button
                            key={m.value}
                            className={`segmented-item ${selected.readMode === m.value ? "active" : ""} ${m.value === "deny" && selected.readMode === m.value ? "danger" : ""}`}
                            onClick={() => void onUpdateProject(selected.id, { readMode: m.value })}
                          >
                            {t(m.labelKey)}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="permission-row">
                      <div className="permission-label">
                        <span>{t("projects.permission.write.title")}</span>
                        <small>{t("projects.permission.write.desc")}</small>
                      </div>
                      <div className="segmented">
                        {WRITE_MODES.map((m) => (
                          <button
                            key={m.value}
                            className={`segmented-item ${selected.writeMode === m.value ? "active" : ""} ${m.value === "auto" && selected.writeMode === m.value ? "warn" : ""} ${m.value === "deny" && selected.writeMode === m.value ? "danger" : ""}`}
                            onClick={() => void onUpdateProject(selected.id, { writeMode: m.value })}
                          >
                            {t(m.labelKey)}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="permission-row">
                      <div className="permission-label">
                        <span>{t("projects.permission.command.title")}</span>
                        <small>{t("projects.permission.command.desc")}</small>
                      </div>
                      <div className="segmented segmented-cols-2">
                        {COMMAND_MODES.map((m) => (
                          <button
                            key={m.value}
                            className={`segmented-item ${selected.commandMode === m.value ? "active" : ""} ${m.value === "deny" && selected.commandMode === m.value ? "danger" : ""}`}
                            onClick={() => void onUpdateProject(selected.id, { commandMode: m.value })}
                          >
                            {t(m.labelKey)}
                          </button>
                        ))}
                      </div>
                    </div>

                    {selected.writeMode === "auto" && (
                      <div className="inline-notice inline-notice-amber">
                        {t("projects.writeAutoNotice")}
                      </div>
                    )}
                  </div>
                )}
              </section>

              <section className={`project-section ${promptExpanded ? "is-expanded" : ""}`}>
                <div
                  className="project-section-bar"
                  role="button"
                  tabIndex={0}
                  aria-expanded={promptExpanded}
                  onClick={() => setPromptExpanded((v) => !v)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setPromptExpanded((v) => !v);
                    }
                  }}
                >
                  <ChevronRight size={14} className="project-section-chevron" />
                  <strong className="project-section-title">{t("projects.section.promptTitle")}</strong>
                  <span className="pill pill-muted">
                    {promptCharCount > 0 ? t("projects.prompt.chars", { count: promptCharCount }) : t("projects.prompt.empty")}
                  </span>
                  {dirty && <span className="pill pill-amber">{t("projects.unsaved")}</span>}
                  <div
                    className="project-section-bar-right"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    {dirty && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={saving}
                        onClick={() => void handleSave()}
                      >
                        <Save size={12} /> {saving ? t("projects.saving") : t("projects.save")}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost project-section-toggle-btn"
                      onClick={() => setPromptExpanded((v) => !v)}
                    >
                      {promptExpanded ? t("projects.collapse") : t("projects.edit")}
                    </button>
                  </div>
                </div>

                {promptExpanded && (
                  <div className="project-section-body">
                    <div>
                      <label style={{ display: "block", fontSize: 12.5, color: "var(--text-muted)", marginBottom: 6 }}>
                        {t("projects.nameLabel")}
                      </label>
                      <input
                        className="input"
                        value={nameDraft}
                        onChange={(e) => setNameDraft(e.target.value)}
                      />
                    </div>
                    <div>
                      <label style={{ display: "block", fontSize: 12.5, color: "var(--text-muted)", marginBottom: 6 }}>
                        {t("projects.promptLabel")}
                      </label>
                      <textarea
                        className="textarea"
                        rows={5}
                        placeholder={t("projects.promptPlaceholder")}
                        value={promptDraft}
                        onChange={(e) => setPromptDraft(e.target.value)}
                      />
                    </div>
                    <div className="project-prompt-footer">
                      {dirty && (
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() => {
                            setNameDraft(selected.name);
                            setPromptDraft(selected.projectPrompt);
                          }}
                        >
                          {t("projects.discard")}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        style={{ marginLeft: "auto" }}
                        title="Ctrl + S"
                        disabled={saving}
                        onClick={() => void handleSave()}
                      >
                        <Save size={13} /> {saving ? t("projects.saving") : t("projects.saveNamePrompt")}
                      </button>
                    </div>
                  </div>
                )}
              </section>

              <section className={`project-section ${guidesExpanded ? "is-expanded" : ""}`}>
                <div
                  className="project-section-bar"
                  role="button"
                  tabIndex={0}
                  aria-expanded={guidesExpanded}
                  onClick={() => setGuidesExpanded((v) => !v)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setGuidesExpanded((v) => !v);
                    }
                  }}
                >
                  <ChevronRight size={14} className="project-section-chevron" />
                  <strong className="project-section-title">{t("projects.guides.title")}</strong>
                  <span className="pill pill-muted">
                    {t("projects.guides.attached", { enabled: enabledGuides.length, found: foundGuides.length })}
                  </span>
                  <span
                    className="project-section-meta"
                    title={
                      enabledGuides.length > 0
                        ? enabledGuides.map((g) => g.name).join(" · ")
                        : foundGuides.length === 0
                          ? t("projects.guides.noneFound")
                          : t("projects.guides.noneChecked")
                    }
                  >
                    {enabledGuides.length > 0
                      ? enabledGuides.map((g) => g.name).join(" · ")
                      : foundGuides.length === 0
                        ? t("projects.guides.noneFound")
                        : t("projects.guides.noneCheckedShort")}
                  </span>
                  <span className="project-section-hint">{guidesExpanded ? t("projects.collapse") : t("projects.expand")}</span>
                </div>

                {guidesExpanded && (
                  <div className="project-section-body">
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      {t("projects.guides.hintPrefix")}<code>load_project_context</code>{t("projects.guides.hintSuffix")}
                    </div>
                    <div className="guide-grid">
                      {selected.repoGuides.map((guide) => {
                        const clickable = guide.exists;
                        return (
                          <button
                            key={guide.name}
                            type="button"
                            disabled={!clickable}
                            className={`guide-item ${guide.exists ? "exists" : "missing"} ${guide.exists && guide.enabled ? "enabled" : ""}`}
                            onClick={() => void toggleGuide(guide.name, guide.exists, guide.enabled)}
                            title={guide.exists ? (guide.enabled ? t("projects.guides.disableTitle") : t("projects.guides.enableTitle")) : t("projects.guides.missingTitle")}
                          >
                            {guide.exists && guide.enabled ? (
                              <CheckCircle2 size={15} className="guide-icon-ok" />
                            ) : (
                              <XCircle size={15} className="guide-icon-off" />
                            )}
                            <span className="guide-name">{guide.name}</span>
                            <span className="guide-meta">
                              {guide.exists ? formatBytes(guide.sizeBytes) : t("projects.guides.notFound")}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </section>

              {projectSkills.length > 0 && (
                <section className={`project-section ${skillsExpanded ? "is-expanded" : ""}`}>
                  <div
                    className="project-section-bar"
                    role="button"
                    tabIndex={0}
                    aria-expanded={skillsExpanded}
                    onClick={() => setSkillsExpanded((v) => !v)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSkillsExpanded((v) => !v);
                      }
                    }}
                  >
                    <ChevronRight size={14} className="project-section-chevron" />
                    <strong className="project-section-title">{t("projects.skills.title")}</strong>
                    <span className="pill pill-muted">
                      {t("projects.skills.pill", {
                        enabled: enabledSkillCount,
                        total: projectSkills.length,
                        auto: autoSkillCount,
                      })}
                    </span>
                    <div
                      className="project-section-bar-right"
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        style={{ color: "#93c5fd" }}
                        onClick={() => {
                          if (canLeave()) onOpenSkillsForProject(selected.id);
                        }}
                      >
                        {t("projects.skills.manage")} <ArrowRight size={13} />
                      </button>
                    </div>
                  </div>

                  {skillsExpanded && (
                    <div className="project-section-body">
                      <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        {t("projects.skills.hintPrefix")}<code>.agents/skills</code>{t("projects.skills.hintSuffix")}
                      </div>
                      <div className="project-skill-list">
                        {projectSkills.map((skill) => (
                          <div
                            key={skill.key}
                            className={`project-skill-row ${skill.enabled ? (skill.modelInvocable ? "is-enabled" : "is-enabled is-manual") : ""}`}
                            title={skill.description || skill.name}
                          >
                            <div className="project-skill-info">
                              <span className="project-skill-name">{skill.name}</span>
                              <span className="project-skill-desc">
                                {skill.description || t("projects.skills.noDescription")}
                              </span>
                            </div>
                            <div className="project-skill-actions">
                              <span
                                className={`pill skill-invoke-pill ${skill.modelInvocable ? "invocable" : "manual-only"}`}
                              >
                                {skill.modelInvocable ? t("projects.skills.invocable") : t("projects.skills.manualOnly")}
                              </span>
                              <button
                                type="button"
                                className={`skill-enable-toggle ${skill.enabled ? "on" : "off"}`}
                                onClick={() => void onToggleSkill(skill.key, !skill.enabled)}
                              >
                                {skill.enabled ? t("projects.skills.enabled") : t("projects.skills.disabled")}
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </section>
              )}
            </div>
    );
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t("nav.projects")}</h1>
          <p className="page-desc">{t("projects.desc")}</p>
        </div>
        <button className="btn btn-primary" onClick={onAddProject}>
          <FolderPlus size={16} /> {t("projects.add")}
        </button>
      </div>

      {snapshot.projects.length === 0 ? (
        <div className="card" style={{ padding: 36, textAlign: "center" }}>
          <p style={{ color: "var(--text-muted)", marginBottom: 14 }}>{t("projects.empty")}</p>
          <button className="btn btn-primary" onClick={onAddProject}>
            <FolderPlus size={15} /> {t("projects.addFirst")}
          </button>
        </div>
      ) : (
        <div className={`projects-split${isNarrow ? " is-narrow" : ""}`} data-unsaved={dirty}>
          <div className="project-list">
            <div className="search-field-wrap">
              <Search size={14} aria-hidden />
              <input
                ref={searchInputRef}
                className="input"
                placeholder={t("projects.searchShortcutHint")}
                type="search"
                aria-label={t("projects.searchAria")}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              {search && (
                <button
                  type="button"
                  className="search-field-clear"
                  title={t("projects.searchClear")}
                  aria-label={t("projects.searchClear")}
                  onClick={() => {
                    setSearch("");
                    searchInputRef.current?.focus();
                  }}
                >
                  <X size={14} />
                </button>
              )}
            </div>
            {filteredProjects.map((p) => {
              const handleSelect = () => {
                if (selected?.id !== p.id) {
                  if (!canLeave()) return;
                  onSelectActiveProject(p.id);
                }
                if (isNarrow) setDrawerOpen(true);
              };
              return (
                <div
                  key={p.id}
                  role="button"
                  tabIndex={0}
                  className={`project-item ${selected?.id === p.id ? "selected" : ""}`}
                  title={t("projects.detailOpenTitle")}
                  onClick={handleSelect}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleSelect();
                    }
                  }}
                >
                  <div className="project-item-top">
                    <strong className="project-item-name">{p.name}</strong>
                    {p.readMode === "deny" ? (
                      <span className="pill pill-rose">{t("projects.mode.read.deny")}</span>
                    ) : p.readMode === "auto" ? (
                      <span className="pill pill-blue">{t("projects.pill.readAuto")}</span>
                    ) : (
                      <span className="pill pill-muted">{t("projects.pill.readAsk")}</span>
                    )}
                  </div>
                  <div className="project-path" title={p.rootPath}>
                    {p.rootPath}
                  </div>
                  <div className="project-item-footer">
                    <div className="project-item-tags">
                      {(p.writeMode === "auto" || p.writeRemainingMs > 0) && (
                        p.writeMode === "auto" ? (
                          <span className="pill pill-amber">
                            <Clock size={11} /> {t("projects.pill.writeAuto")}
                          </span>
                        ) : (
                          <span className="pill pill-amber">
                            <Clock size={11} /> {formatRemainingWrite(p.writeRemainingMs, t)}
                          </span>
                        )
                      )}
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm project-quick-copy-btn"
                      title={t("projects.quickCopyTitle")}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCopy(
                          t("projects.quickstart.mcpText", { path: p.rootPath }),
                          t("projects.quickstart.mcpCopyLabel")
                        );
                      }}
                    >
                      <Copy size={12} />
                      <span>{t("projects.quickCopyBtn")}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {!isNarrow && renderProjectDetail()}

          {isNarrow && drawerOpen && selected && (
            <div className="detail-drawer-backdrop" onClick={closeDrawer}>
              <aside
                className="detail-drawer"
                role="dialog"
                aria-modal="true"
                aria-label={t("projects.detailDrawerAria")}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="detail-drawer-header">
                  <div className="detail-drawer-title-wrap">
                    <h2 className="detail-drawer-title">{selected.name}</h2>
                    {dirty && <span className="pill pill-amber">{t("projects.unsaved")}</span>}
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost detail-drawer-close"
                    title={t("drawer.close")}
                    aria-label={t("drawer.close")}
                    onClick={closeDrawer}
                  >
                    <X size={16} />
                  </button>
                </div>
                <div className="detail-drawer-body">{renderProjectDetail()}</div>
              </aside>
            </div>
          )}
        </div>
      )}
    </>
  );
};
