import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Eye,
  FileText,
  FolderOpen,
  FolderPlus,
  Globe2,
  LibraryBig,
  Link2,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type {
  HubSnapshot,
  SkillItem,
  SkillPreviewResult,
  SkillScope,
  SkillWarningKind,
} from "../types";
import { useI18n } from "../i18n";
import type { ResolvedLocale, TranslateFn, TranslationKey } from "../../../src/core/i18n";
import {
  loadUiPreferences,
  saveUiPreferences,
  sortSkillsEnabledFirst,
  type PersistedSkillFilter,
} from "../utils/uiPreferences";

interface Props {
  snapshot: HubSnapshot;
  isNarrow?: boolean;
  activeProjectId: string | null;
  onSelectActiveProject: (id: string | null) => void;
  focusProjectToken?: number;
  onRefresh: () => Promise<void>;
  onToggleSkill: (key: string, enabled: boolean) => Promise<void>;
  onSetAllSkills: (enabled: boolean, scope?: SkillScope, keys?: string[]) => Promise<void>;
  onSetSkillModelInvocable: (key: string, value: boolean | null) => Promise<void>;
  onPickAndAddRoot: () => Promise<void>;
  onAddRootPath: (dirPath: string) => Promise<boolean>;
  onRemoveRoot: (dirPath: string) => Promise<void>;
  onCopy: (text: string, label: string) => void;
  onNotify: (msg: string) => void;
}

type SkillFilter = PersistedSkillFilter;

const FILTER_OPTIONS: Array<{ value: SkillFilter; labelKey: TranslationKey }> = [
  { value: "all", labelKey: "skills.filter.all" },
  { value: "focused", labelKey: "skills.filter.focused" },
  { value: "global", labelKey: "skills.filter.global" },
  { value: "enabled", labelKey: "skills.filter.enabled" },
  { value: "model-invocable", labelKey: "skills.filter.modelInvocable" },
  { value: "manual-only", labelKey: "skills.filter.manualOnly" },
];

const WARNING_KIND_KEYS: Record<SkillWarningKind, TranslationKey> = {
  broken_link: "skills.warningKind.broken_link",
  redline: "skills.warningKind.redline",
  cycle: "skills.warningKind.cycle",
  name_conflict: "skills.warningKind.name_conflict",
  parse_error: "skills.warningKind.parse_error",
  scan_error: "skills.warningKind.scan_error",
};

interface SkillGroup {
  id: string;
  title: string;
  scope: SkillScope;
  projectId?: string;
  isFocused: boolean;
  allSkills: SkillItem[];
  visibleSkills: SkillItem[];
}

function formatClock(ts: number, locale: ResolvedLocale, t: TranslateFn): string {
  if (!ts) return t("skills.notScanned");
  return new Date(ts).toLocaleTimeString(locale, { hour12: false });
}

function skillSourceLabel(skill: SkillItem, t: TranslateFn): string {
  return skill.scope === "global"
    ? t("skills.source.global")
    : t("skills.source.project", { name: skill.projectName ?? t("skills.source.unknownProject") });
}

function buildTriggerCommand(skill: SkillItem, t: TranslateFn): string {
  const project =
    skill.scope === "project" ? skill.projectName ?? skill.projectId ?? undefined : undefined;
  return project
    ? t("skills.triggerCommand.project", { name: skill.name, project })
    : t("skills.triggerCommand.global", { name: skill.name });
}

export const SkillsView: React.FC<Props> = ({
  snapshot,
  isNarrow = false,
  activeProjectId,
  onSelectActiveProject,
  focusProjectToken = 0,
  onRefresh,
  onToggleSkill,
  onSetAllSkills,
  onSetSkillModelInvocable,
  onPickAndAddRoot,
  onAddRootPath,
  onRemoveRoot,
  onCopy,
  onNotify,
}) => {
  const { t, locale } = useI18n();
  const skills = snapshot.skills;
  const [keyword, setKeyword] = useState("");
  const [filter, setFilter] = useState<SkillFilter>(() =>
    focusProjectToken > 0 ? "focused" : loadUiPreferences().skillsFilter
  );
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [preview, setPreview] = useState<SkillPreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [copyingFull, setCopyingFull] = useState(false);
  const [rootInput, setRootInput] = useState("");
  const [expandAllOverride, setExpandAllOverride] = useState<boolean | null>(null);
  const [groupToggles, setGroupToggles] = useState<Record<string, boolean>>({});
  const [rootsExpanded, setRootsExpanded] = useState(false);
  const [warningsExpanded, setWarningsExpanded] = useState(false);
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [attachmentsExpanded, setAttachmentsExpanded] = useState(false);
  const handledFocusTokenRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const applyFilter = (next: SkillFilter) => {
    setFilter(next);
    saveUiPreferences({ skillsFilter: next });
  };

  useEffect(() => {
    if (!isNarrow) setDrawerOpen(false);
  }, [isNarrow]);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (isNarrow && drawerOpen && event.key === "Escape") {
        event.preventDefault();
        setDrawerOpen(false);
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
      const isSlash =
        event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && !inEditable;
      if ((isCtrlK || isSlash) && !drawerOpen) {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [isNarrow, drawerOpen]);

  useEffect(() => {
    if (focusProjectToken > 0 && focusProjectToken !== handledFocusTokenRef.current) {
      handledFocusTokenRef.current = focusProjectToken;
      applyFilter("focused");
      setExpandAllOverride(null);
      if (activeProjectId) {
        const targetId = activeProjectId;
        setGroupToggles((prev) => ({ ...prev, [targetId]: true }));
      }
    }
  }, [focusProjectToken, activeProjectId]);

  const trimmedKeyword = keyword.trim().toLowerCase();

  const matchesFilter = (item: SkillItem): boolean => {
    if (filter === "focused") {
      const inFocusedProject =
        activeProjectId !== null &&
        item.scope === "project" &&
        item.projectId === activeProjectId;
      if (item.scope !== "global" && !inFocusedProject) return false;
    } else if (filter === "global" && item.scope !== "global") {
      return false;
    } else if (filter === "enabled" && !item.enabled) {
      return false;
    } else if (filter === "model-invocable" && !item.modelInvocable) {
      return false;
    } else if (filter === "manual-only" && item.modelInvocable) {
      return false;
    }
    if (trimmedKeyword) {
      const haystack = [
        item.name,
        item.dirName,
        item.key,
        item.description,
        item.projectName ?? "",
        item.filePath,
      ]
        .join("\n")
        .toLowerCase();
      if (!haystack.includes(trimmedKeyword)) return false;
    }
    return true;
  };

  const filteredSkills = useMemo(
    () => skills.items.filter(matchesFilter),
    [skills.items, keyword, filter, activeProjectId]
  );

  const groups = useMemo<SkillGroup[]>(() => {
    const visibleKeys = new Set(filteredSkills.map((s) => s.key));
    const result: SkillGroup[] = [];

    const globalAll = skills.items.filter((s) => s.scope === "global");
    if (globalAll.length > 0) {
      result.push({
        id: "global",
        title: t("skills.group.global"),
        scope: "global",
        isFocused: false,
        allSkills: globalAll,
        visibleSkills: sortSkillsEnabledFirst(globalAll.filter((s) => visibleKeys.has(s.key))),
      });
    }

    const projectOrder = new Map(snapshot.projects.map((p, idx) => [p.id, idx]));
    const projectGroups = new Map<string, SkillItem[]>();
    for (const item of skills.items) {
      if (item.scope !== "project" || !item.projectId) continue;
      const list = projectGroups.get(item.projectId) ?? [];
      list.push(item);
      projectGroups.set(item.projectId, list);
    }

    const sortedProjectIds = [...projectGroups.keys()].sort((a, b) => {
      if (activeProjectId) {
        if (a === activeProjectId && b !== activeProjectId) return -1;
        if (b === activeProjectId && a !== activeProjectId) return 1;
      }
      const ia = projectOrder.get(a) ?? Number.MAX_SAFE_INTEGER;
      const ib = projectOrder.get(b) ?? Number.MAX_SAFE_INTEGER;
      if (ia !== ib) return ia - ib;
      const nameA = projectGroups.get(a)?.[0]?.projectName ?? a;
      const nameB = projectGroups.get(b)?.[0]?.projectName ?? b;
      return nameA.localeCompare(nameB);
    });

    for (const projectId of sortedProjectIds) {
      const all = projectGroups.get(projectId)!;
      result.push({
        id: projectId,
        title: all[0]?.projectName ?? projectId,
        scope: "project",
        projectId,
        isFocused: projectId === activeProjectId,
        allSkills: all,
        visibleSkills: sortSkillsEnabledFirst(all.filter((s) => visibleKeys.has(s.key))),
      });
    }

    return result.filter((g) => g.visibleSkills.length > 0);
  }, [skills.items, filteredSkills, snapshot.projects, activeProjectId, t]);

  const isGroupExpanded = (groupId: string, matchCount: number): boolean => {
    if (trimmedKeyword && matchCount > 0) return true;
    if (groupId in groupToggles) return groupToggles[groupId];
    if (expandAllOverride !== null) return expandAllOverride;
    return activeProjectId !== null && groupId === activeProjectId;
  };

  const toggleGroup = (groupId: string, matchCount: number) => {
    const next = !isGroupExpanded(groupId, matchCount);
    setGroupToggles((prev) => ({ ...prev, [groupId]: next }));
  };

  const focusedFirstSkill = activeProjectId
    ? filteredSkills.find((s) => s.scope === "project" && s.projectId === activeProjectId)
    : undefined;
  const selectedSkill =
    filteredSkills.find((item) => item.key === selectedKey) ??
    focusedFirstSkill ??
    filteredSkills[0];
  const selectedSkillKey = selectedSkill?.key ?? null;

  useEffect(() => {
    setPreviewExpanded(false);
    setAttachmentsExpanded(false);
    setPreview(null);
    setPreviewError(null);
    setPreviewLoading(false);
  }, [selectedSkillKey]);

  useEffect(() => {
    if (!previewExpanded || !selectedSkillKey) {
      setPreviewLoading(false);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);
    window.geminiHub
      .readSkillPreview(selectedSkillKey)
      .then((res) => {
        if (cancelled) return;
        if (res.ok && res.preview) {
          setPreview(res.preview);
        } else {
          setPreview(null);
          setPreviewError(res.error ?? t("skills.preview.loadFailed"));
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setPreview(null);
          setPreviewError((err as Error).message);
        }
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [previewExpanded, selectedSkillKey, skills.scannedAt, t]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const handleAddInputRoot = async () => {
    const trimmed = rootInput.trim();
    if (!trimmed) return;
    const ok = await onAddRootPath(trimmed);
    if (ok) setRootInput("");
  };

  const handleCopyFullText = async () => {
    if (!selectedSkill || copyingFull) return;
    setCopyingFull(true);
    try {
      const res = await window.geminiHub.readSkillFullText(selectedSkill.key);
      if (!res.ok || !res.fullText) {
        onNotify(
          t("skills.preview.copyFullFailed", {
            error: res.error ?? t("skills.preview.copyFullUnreadable"),
          })
        );
        return;
      }
      onCopy(
        res.fullText.content,
        t("skills.preview.copyFullLabel", { lines: res.fullText.totalLines })
      );
    } catch (err) {
      onNotify(t("skills.preview.copyFullFailed", { error: (err as Error).message }));
    } finally {
      setCopyingFull(false);
    }
  };

  const handleCopyTriggerFor = (skill: SkillItem) => {
    if (!skill.enabled) {
      onNotify(t("skills.preview.copyTriggerDisabled"));
      return;
    }
    onCopy(buildTriggerCommand(skill, t), t("skills.preview.copyTriggerLabel"));
  };

  const handleCopyTrigger = () => {
    if (!selectedSkill) return;
    handleCopyTriggerFor(selectedSkill);
  };

  const projectRootCount = skills.roots.filter((r) => r.kind === "project" && r.exists).length;
  const defaultRootExists = skills.roots.find((r) => r.kind === "default")?.exists ?? false;

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t("skills.title")}</h1>
          <p className="page-desc">
            {t("skills.descPrefix")}
            <strong>{t("skills.descEnabled")}</strong>
            {t("skills.descEnabledTail")}
            <strong>{t("skills.descInvocable")}</strong>
            {t("skills.descInvocableMid")}
            <code>SKILL.md</code>
            {t("skills.descInvocableTail")}
          </p>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button className="btn" onClick={() => void onPickAndAddRoot()}>
            <FolderPlus size={15} /> {t("skills.action.addRoot")}
          </button>
          <button className="btn btn-primary" disabled={refreshing} onClick={() => void handleRefresh()}>
            <RefreshCw size={15} />{" "}
            {refreshing ? t("skills.action.refreshing") : t("skills.action.refresh")}
          </button>
        </div>
      </div>

      <div className={`card skill-roots-card ${rootsExpanded ? "is-expanded" : ""}`}>
        <div
          className="skill-collapse-bar skill-roots-summary"
          role="button"
          tabIndex={0}
          aria-expanded={rootsExpanded}
          onClick={() => setRootsExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setRootsExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="skill-collapse-chevron" />
          <FolderOpen size={15} className="skill-collapse-icon" />
          <strong className="skill-collapse-title">{t("skills.roots.title")}</strong>
          {defaultRootExists ? (
            <span className="pill pill-emerald" title={skills.defaultGlobalRoot}>
              {t("skills.roots.scanned")}
            </span>
          ) : (
            <span className="pill pill-muted" title={skills.defaultGlobalRoot}>
              {t("skills.roots.missing")}
            </span>
          )}
          {skills.extraSkillRoots.length > 0 && (
            <span className="pill pill-blue">
              {t("skills.roots.customCount", { count: skills.extraSkillRoots.length })}
            </span>
          )}
          <span className="skill-collapse-meta">
            {t("skills.roots.meta", {
              time: formatClock(skills.scannedAt, locale, t),
              count: projectRootCount,
            })}
          </span>
          <span className="skill-collapse-hint">
            {rootsExpanded ? t("skills.roots.collapse") : t("skills.roots.manage")}
          </span>
        </div>

        {rootsExpanded && (
          <div className="skill-roots-body">
            <div className="skill-root-row">
              <span className="pill pill-blue">{t("skills.roots.defaultGlobal")}</span>
              <span className="mono-box skill-root-path" title={skills.defaultGlobalRoot}>
                {skills.defaultGlobalRoot}
              </span>
              {defaultRootExists ? (
                <span className="pill pill-emerald">{t("skills.roots.scanned")}</span>
              ) : (
                <span className="pill pill-muted">{t("skills.roots.missingSkipped")}</span>
              )}
            </div>

            {skills.extraSkillRoots.map((root) => {
              const exists = skills.roots.find((r) => r.kind === "extra" && r.path === root)?.exists;
              return (
                <div className="skill-root-row" key={root}>
                  <span className="pill pill-muted">{t("skills.roots.customGlobal")}</span>
                  <span className="mono-box skill-root-path" title={root}>
                    {root}
                  </span>
                  {exists ? (
                    <span className="pill pill-emerald">{t("skills.roots.scanned")}</span>
                  ) : (
                    <span className="pill pill-amber">{t("skills.roots.unavailable")}</span>
                  )}
                  <button
                    className="btn btn-sm btn-ghost"
                    style={{ color: "#fda4af" }}
                    onClick={() => void onRemoveRoot(root)}
                  >
                    <Trash2 size={13} /> {t("skills.roots.remove")}
                  </button>
                </div>
              );
            })}

            <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
              <input
                className="input"
                style={{ flex: 1 }}
                placeholder={t("skills.roots.inputPlaceholder")}
                value={rootInput}
                onChange={(e) => setRootInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleAddInputRoot();
                }}
              />
              <button
                className="btn btn-sm"
                disabled={!rootInput.trim()}
                onClick={() => void handleAddInputRoot()}
              >
                {t("skills.roots.addPath")}
              </button>
            </div>
          </div>
        )}
      </div>

      {skills.warnings.length > 0 && (
        <div className={`card skill-warnings-card ${warningsExpanded ? "is-expanded" : ""}`}>
          <div
            className="skill-collapse-bar"
            role="button"
            tabIndex={0}
            aria-expanded={warningsExpanded}
            onClick={() => setWarningsExpanded((v) => !v)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setWarningsExpanded((v) => !v);
              }
            }}
          >
            <ChevronRight size={14} className="skill-collapse-chevron" />
            <AlertTriangle size={15} style={{ color: "#fcd34d", flexShrink: 0 }} />
            <strong className="skill-collapse-title" style={{ color: "#fcd34d" }}>
              {t("skills.warnings.title", { count: skills.warnings.length })}
            </strong>
            <span className="pill pill-amber">{t("skills.warnings.badge")}</span>
            <span className="skill-collapse-hint">
              {warningsExpanded ? t("skills.roots.collapse") : t("skills.warnings.expand")}
            </span>
          </div>
          {warningsExpanded && (
            <ul className="skill-warnings-list">
              {skills.warnings.map((w, idx) => (
                <li key={`${w.path}-${idx}`}>
                  <span className="pill pill-muted">{t(WARNING_KIND_KEYS[w.kind])}</span>
                  <span className="skill-warning-text">
                    {w.reason}
                    <code>{w.path}</code>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="card skill-toolbar-card">
        <div className="skill-toolbar">
          <div className="skill-search-wrap">
            <Search size={14} />
            <input
              ref={searchInputRef}
              className="input"
              autoFocus
              placeholder={t("skills.search.shortcutPlaceholder")}
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
            />
            {keyword && (
              <button
                type="button"
                className="skill-search-clear"
                title={t("skills.search.clear")}
                aria-label={t("skills.search.clear")}
                onClick={() => {
                  setKeyword("");
                  searchInputRef.current?.focus();
                }}
              >
                <X size={14} />
              </button>
            )}
          </div>
          <div className="skill-filter-chips" role="group" aria-label={t("skills.title")}>
            {FILTER_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`segmented-item ${filter === opt.value ? "active" : ""}`}
                onClick={() => applyFilter(opt.value)}
              >
                {t(opt.labelKey)}
              </button>
            ))}
          </div>
        </div>
        <div className="skill-toolbar skill-toolbar-secondary">
          <div className="skill-focus-picker">
            <span className="skill-focus-label">{t("skills.focus.label")}</span>
            <select
              className={`input skill-focus-select ${activeProjectId ? "has-focus" : ""}`}
              value={activeProjectId ?? ""}
              onChange={(e) => onSelectActiveProject(e.target.value || null)}
              title={t("skills.focus.title")}
            >
              <option value="">{t("skills.focus.none")}</option>
              {snapshot.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.id === activeProjectId ? "★ " : ""}
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          <div style={{ display: "flex", gap: 8, marginLeft: "auto", flexWrap: "wrap" }}>
            <button
              className="btn btn-sm"
              onClick={() => {
                setExpandAllOverride(true);
                setGroupToggles({});
              }}
            >
              <ChevronsUpDown size={13} /> {t("skills.expandAll")}
            </button>
            <button
              className="btn btn-sm"
              onClick={() => {
                setExpandAllOverride(false);
                setGroupToggles({});
              }}
            >
              <ChevronsDownUp size={13} /> {t("skills.collapseAll")}
            </button>
          </div>
        </div>
      </div>

      {skills.items.length === 0 ? (
        <div className="card" style={{ padding: 36, textAlign: "center" }}>
          <LibraryBig size={28} style={{ color: "var(--text-dim)", marginBottom: 10 }} />
          <p style={{ color: "var(--text-muted)", margin: 0, lineHeight: 1.7 }}>
            {t("skills.empty.none")}
            <code>SKILL.md</code>
            {t("skills.empty.middle")}
            <br />
            {t("skills.empty.afterBreak")}
            <code>.agents/skills/&lt;{t("skills.empty.placeholder")}&gt;/SKILL.md</code>
            {t("skills.empty.tail")}
          </p>
        </div>
      ) : (
        <div className={`skills-split${isNarrow ? " is-narrow" : ""}`}>
          <div className="skill-tree">
            {groups.length === 0 ? (
              <div
                className="card"
                style={{ padding: 24, textAlign: "center", color: "var(--text-dim)", fontSize: 13 }}
              >
                {t("skills.empty.noMatches")}
              </div>
            ) : (
              groups.map((group) => {
                const expanded = isGroupExpanded(group.id, group.visibleSkills.length);
                const enabledCount = group.allSkills.filter((s) => s.enabled).length;
                const autoCount = group.allSkills.filter((s) => s.enabled && s.modelInvocable).length;
                const manualEnabledCount = group.allSkills.filter(
                  (s) => s.enabled && !s.modelInvocable
                ).length;
                const visibleKeys = group.visibleSkills.map((s) => s.key);
                return (
                  <section
                    key={group.id}
                    className={`skill-group ${group.isFocused ? "focused" : ""}`}
                  >
                    <div
                      className="skill-group-header"
                      role="button"
                      tabIndex={0}
                      aria-expanded={expanded}
                      onClick={() => toggleGroup(group.id, group.visibleSkills.length)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          toggleGroup(group.id, group.visibleSkills.length);
                        }
                      }}
                    >
                      <div className="skill-group-main">
                        <ChevronRight size={14} className="skill-group-chevron" />
                        {group.scope === "global" ? (
                          <Globe2 size={14} className="skill-group-icon" />
                        ) : (
                          <FolderOpen size={14} className="skill-group-icon" />
                        )}
                        <strong
                          className="skill-group-title"
                          title={
                            group.scope === "project"
                              ? t("skills.group.projectTitle", { name: group.title })
                              : group.title
                          }
                        >
                          {group.title}
                        </strong>
                        {group.isFocused && (
                          <span
                            className="pill pill-blue skill-focus-pill"
                            title={t("skills.group.focusedTitle")}
                          >
                            {t("skills.group.focusedBadge")}
                          </span>
                        )}
                      </div>
                      <div className="skill-group-right">
                        <span
                          className="skill-group-stats"
                          title={t("skills.group.statsTitle", {
                            total: group.allSkills.length,
                            enabled: enabledCount,
                            auto: autoCount,
                            manual: manualEnabledCount,
                          })}
                        >
                          {t("skills.group.stats", {
                            enabled: enabledCount,
                            total: group.allSkills.length,
                          })}
                        </span>
                        <div
                          className="skill-group-actions"
                          onClick={(e) => e.stopPropagation()}
                          onKeyDown={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="skill-group-batch"
                            disabled={visibleKeys.length === 0}
                            title={t("skills.group.enableAllTitle", { count: visibleKeys.length })}
                            onClick={() => void onSetAllSkills(true, group.scope, visibleKeys)}
                          >
                            {t("skills.group.enableAll")}
                          </button>
                          <button
                            type="button"
                            className="skill-group-batch"
                            disabled={visibleKeys.length === 0}
                            title={t("skills.group.disableAllTitle", { count: visibleKeys.length })}
                            onClick={() => void onSetAllSkills(false, group.scope, visibleKeys)}
                          >
                            {t("skills.group.disableAll")}
                          </button>
                        </div>
                      </div>
                    </div>

                    {expanded && (
                      <div className="skill-group-body">
                        {group.visibleSkills.map((skill) => {
                          const active = selectedSkill?.key === skill.key;
                          return (
                            <div
                              key={skill.key}
                              className={`skill-card ${skill.enabled ? (skill.modelInvocable ? "is-enabled" : "is-enabled is-manual") : ""} ${active ? "selected" : ""}`}
                              onClick={() => {
                                setSelectedKey(skill.key);
                                if (isNarrow) setDrawerOpen(true);
                              }}
                            >
                              <div className="skill-card-head">
                                <strong className="skill-card-name">{skill.name}</strong>
                                <button
                                  type="button"
                                  className={`skill-enable-toggle ${skill.enabled ? "on" : "off"}`}
                                  title={
                                    skill.enabled
                                      ? t("skills.card.enableTitle")
                                      : t("skills.card.disableTitle")
                                  }
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void onToggleSkill(skill.key, !skill.enabled);
                                  }}
                                >
                                  {skill.enabled
                                    ? t("skills.card.enabled")
                                    : t("skills.card.disabled")}
                                </button>
                              </div>
                              <div className="skill-card-desc">
                                {skill.description || t("skills.card.noDesc")}
                              </div>
                              <div className="skill-card-meta">
                                <span
                                  className={`pill skill-invoke-pill ${skill.modelInvocable ? "invocable" : "manual-only"}`}
                                  title={
                                    skill.disableModelInvocation
                                      ? t("skills.card.metaDisableTrue")
                                      : t("skills.card.metaAllowDefault")
                                  }
                                >
                                  {skill.modelInvocable
                                    ? t("skills.card.invocable")
                                    : t("skills.card.manualOnly")}
                                  {skill.modelInvocableOverridden
                                    ? t("skills.card.overriddenSuffix")
                                    : ""}
                                </span>
                                {skill.isSymlinkOrJunction && (
                                  <span
                                    className="pill pill-amber"
                                    title={t("skills.card.symlinkTitle", {
                                      target: skill.linkTarget ?? t("skills.card.unknownTarget"),
                                      realPath: skill.realPath,
                                    })}
                                  >
                                    <Link2 size={11} /> {t("skills.card.symlink")}
                                  </span>
                                )}
                                <span className="skill-card-key">{skill.key}</span>
                                {skill.attachments.length > 0 && (
                                  <span style={{ marginLeft: "auto" }}>
                                    {t("skills.card.attachmentsCount", {
                                      count: skill.attachments.length,
                                    })}
                                  </span>
                                )}
                              </div>
                              <div className="skill-card-quick-actions">
                                <button
                                  type="button"
                                  className="skill-quick-btn"
                                  title={t("skills.card.copyNameTitle", { name: skill.name })}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onCopy(skill.name, t("skills.card.copyNameLabel"));
                                  }}
                                >
                                  <Copy size={11} />
                                  <span>{t("skills.card.copyName")}</span>
                                </button>
                                <button
                                  type="button"
                                  className={`skill-quick-btn${skill.enabled ? " is-accent" : ""}`}
                                  title={
                                    skill.enabled
                                      ? t("skills.card.copyTriggerTitle")
                                      : t("skills.preview.copyTriggerDisabled")
                                  }
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleCopyTriggerFor(skill);
                                  }}
                                >
                                  <FileText size={11} />
                                  <span>{t("skills.card.copyTrigger")}</span>
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                );
              })
            )}
          </div>

          {!isNarrow && (
          <div className="card skill-preview-pane">
            {selectedSkill ? (
              <>
                <div className="card-header" style={{ marginBottom: 0 }}>
                  <div style={{ minWidth: 0 }}>
                    <h2 className="card-title">
                      <Eye size={16} /> {selectedSkill.name}
                    </h2>
                    <div className="project-path" style={{ marginTop: 6 }} title={selectedSkill.filePath}>
                      {selectedSkill.filePath}
                    </div>
                    {selectedSkill.isSymlinkOrJunction && (
                      <div className="inline-notice inline-notice-amber" style={{ marginTop: 8 }}>
                        <Link2 size={12} /> {t("skills.preview.linkEntry")}
                        <code>{selectedSkill.path}</code>
                        <br />
                        {t("skills.preview.linkTarget")}
                        <code>{selectedSkill.linkTarget ?? t("skills.card.unknownTarget")}</code>
                      </div>
                    )}
                  </div>
                </div>

                <div className="skill-detail-grid">
                  <div>
                    <span className="skill-detail-label">{t("skills.preview.keyLabel")}</span>
                    <button
                      type="button"
                      className="skill-copy-line"
                      title={t("skills.preview.keyCopyTitle")}
                      onClick={() => onCopy(selectedSkill.key, t("skills.preview.keyLabel"))}
                    >
                      <code>{selectedSkill.key}</code> <Copy size={12} />
                    </button>
                  </div>
                  <div>
                    <span className="skill-detail-label">{t("skills.preview.sourceLabel")}</span>
                    <span>{skillSourceLabel(selectedSkill, t)}</span>
                  </div>
                </div>

                <div
                  className="skill-purpose-summary"
                  title={selectedSkill.description || t("skills.card.noDesc")}
                >
                  <span className="skill-purpose-label">{t("skills.preview.purposeLabel")}</span>
                  <p className="skill-purpose-text">
                    {selectedSkill.description || t("skills.card.noDesc")}
                  </p>
                </div>

                <div className="skill-props-panel">
                  <div className="skill-prop-row">
                    <div className="skill-prop-label">
                      <strong>{t("skills.preview.enabledTitle")}</strong>
                      <small>{t("skills.preview.enabledDesc")}</small>
                    </div>
                    <div className="skill-prop-controls">
                      <div
                        className="segmented"
                        role="group"
                        aria-label={t("skills.preview.enabledAria")}
                      >
                        <button
                          type="button"
                          className={`segmented-item ${selectedSkill.enabled ? "active" : ""}`}
                          onClick={() => {
                            if (!selectedSkill.enabled) void onToggleSkill(selectedSkill.key, true);
                          }}
                        >
                          {t("skills.card.enabled")}
                        </button>
                        <button
                          type="button"
                          className={`segmented-item ${!selectedSkill.enabled ? "active" : ""}`}
                          onClick={() => {
                            if (selectedSkill.enabled) void onToggleSkill(selectedSkill.key, false);
                          }}
                        >
                          {t("skills.card.disabled")}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="skill-prop-row">
                    <div className="skill-prop-label">
                      <strong>{t("skills.preview.invocableTitle")}</strong>
                      <small>
                        <span>
                          {t("skills.preview.invocableSourcePrefix")}
                          {selectedSkill.disableModelInvocation
                            ? t("skills.preview.invocableSourceManual")
                            : t("skills.preview.invocableSourceAuto")}
                        </span>
                        {selectedSkill.modelInvocableOverridden && (
                          <button
                            type="button"
                            className="skill-reset-btn"
                            title={t("skills.preview.resetDefaultTitle")}
                            onClick={() => void onSetSkillModelInvocable(selectedSkill.key, null)}
                          >
                            {t("skills.preview.resetDefault")}
                          </button>
                        )}
                      </small>
                    </div>
                    <div className="skill-prop-controls">
                      <div
                        className="segmented"
                        role="group"
                        aria-label={t("skills.preview.invocableAria")}
                      >
                        <button
                          type="button"
                          className={`segmented-item ${selectedSkill.modelInvocable ? "active" : ""}`}
                          onClick={() => {
                            if (!selectedSkill.modelInvocable) {
                              void onSetSkillModelInvocable(selectedSkill.key, true);
                            }
                          }}
                        >
                          {t("skills.preview.allowAuto")}
                        </button>
                        <button
                          type="button"
                          className={`segmented-item ${!selectedSkill.modelInvocable ? "active warn" : ""}`}
                          onClick={() => {
                            if (selectedSkill.modelInvocable) {
                              void onSetSkillModelInvocable(selectedSkill.key, false);
                            }
                          }}
                        >
                          {t("skills.preview.manualOnly")}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div
                    className={`skill-effect-banner ${
                      selectedSkill.enabled
                        ? selectedSkill.modelInvocable
                          ? "is-auto"
                          : "is-manual"
                        : ""
                    }`}
                  >
                    {selectedSkill.enabled &&
                      selectedSkill.modelInvocable &&
                      t("skills.preview.effect.enabledAuto")}
                    {selectedSkill.enabled &&
                      !selectedSkill.modelInvocable &&
                      t("skills.preview.effect.enabledManual")}
                    {!selectedSkill.enabled &&
                      selectedSkill.modelInvocable &&
                      t("skills.preview.effect.disabledAuto")}
                    {!selectedSkill.enabled &&
                      !selectedSkill.modelInvocable &&
                      t("skills.preview.effect.disabledManual")}
                  </div>
                </div>

                <div className="skill-copy-toolbar">
                  <div className="skill-copy-actions">
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={copyingFull}
                      title={t("skills.preview.copyFullTitle")}
                      onClick={() => void handleCopyFullText()}
                    >
                      <FileText size={13} />{" "}
                      {copyingFull ? t("skills.preview.copyingFull") : t("skills.preview.copyFull")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      title={t("skills.preview.copyPathTitle", { path: selectedSkill.filePath })}
                      onClick={() =>
                        onCopy(selectedSkill.filePath, t("skills.preview.copyPathLabel"))
                      }
                    >
                      <Copy size={13} /> {t("skills.preview.copyPath")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      title={
                        !selectedSkill.enabled
                          ? t("skills.preview.copyTriggerDisabled")
                          : t("skills.preview.copyTriggerTitle")
                      }
                      onClick={handleCopyTrigger}
                    >
                      <Copy size={13} /> {t("skills.preview.copyTrigger")}
                    </button>
                  </div>
                  {!selectedSkill.enabled && (
                    <div className="inline-notice inline-notice-amber skill-copy-off-hint">
                      {t("skills.preview.disabledHint")}
                    </div>
                  )}
                </div>

                <div className={`skill-preview-body ${previewExpanded ? "is-expanded" : ""}`}>
                  <div
                    className="skill-collapse-bar"
                    role="button"
                    tabIndex={0}
                    aria-expanded={previewExpanded}
                    onClick={() => setPreviewExpanded((v) => !v)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setPreviewExpanded((v) => !v);
                      }
                    }}
                  >
                    <ChevronRight size={14} className="skill-collapse-chevron" />
                    <FileText size={14} className="skill-collapse-icon" />
                    <strong className="skill-collapse-title">
                      {t("skills.preview.bodyTitle", { fileName: selectedSkill.skillFileName })}
                    </strong>
                    <span className="skill-collapse-meta">
                      {previewExpanded
                        ? preview
                          ? t("skills.preview.bodyMeta", {
                              lines: preview.totalLines,
                              size: (preview.sizeBytes / 1024).toFixed(1),
                              truncated: preview.truncated
                                ? t("skills.preview.bodyTruncated")
                                : "",
                            })
                          : previewLoading
                            ? t("skills.preview.loading")
                            : t("skills.preview.expandHint")
                        : t("skills.preview.defaultCollapsed")}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost skill-collapse-action"
                      onClick={(e) => {
                        e.stopPropagation();
                        setPreviewExpanded((v) => !v);
                      }}
                    >
                      {previewExpanded ? t("skills.preview.collapse") : t("skills.preview.expand")}
                    </button>
                  </div>
                  {previewExpanded && (
                    <div className="skill-preview-expanded">
                      {previewLoading ? (
                        <div className="skill-preview-empty">{t("skills.preview.loading")}</div>
                      ) : previewError ? (
                        <div className="inline-notice inline-notice-rose">{previewError}</div>
                      ) : (
                        <pre className="skill-preview-content">
                          {preview?.content || t("skills.preview.emptyFile")}
                        </pre>
                      )}
                    </div>
                  )}
                </div>

                <div className={`skill-attachments ${attachmentsExpanded ? "is-expanded" : ""}`}>
                  <div
                    className={`skill-collapse-bar ${selectedSkill.attachments.length === 0 ? "is-static" : ""}`}
                    role={selectedSkill.attachments.length > 0 ? "button" : undefined}
                    tabIndex={selectedSkill.attachments.length > 0 ? 0 : undefined}
                    aria-expanded={
                      selectedSkill.attachments.length > 0 ? attachmentsExpanded : undefined
                    }
                    onClick={() => {
                      if (selectedSkill.attachments.length > 0) setAttachmentsExpanded((v) => !v);
                    }}
                    onKeyDown={(e) => {
                      if (selectedSkill.attachments.length === 0) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setAttachmentsExpanded((v) => !v);
                      }
                    }}
                  >
                    {selectedSkill.attachments.length > 0 && (
                      <ChevronRight size={14} className="skill-collapse-chevron" />
                    )}
                    <FolderOpen size={14} className="skill-collapse-icon" />
                    <strong className="skill-collapse-title">
                      {t("skills.attachments.title", { count: selectedSkill.attachments.length })}
                    </strong>
                    <span className="skill-collapse-meta">
                      {selectedSkill.attachments.length === 0
                        ? t("skills.attachments.empty")
                        : attachmentsExpanded
                          ? t("skills.attachments.collapseHint")
                          : t("skills.attachments.expandHint")}
                    </span>
                    {selectedSkill.attachments.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost skill-collapse-action"
                        onClick={(e) => {
                          e.stopPropagation();
                          setAttachmentsExpanded((v) => !v);
                        }}
                      >
                        {attachmentsExpanded
                          ? t("skills.roots.collapse")
                          : t("skills.attachments.expand")}
                      </button>
                    )}
                  </div>
                  {attachmentsExpanded && selectedSkill.attachments.length > 0 && (
                    <div className="skill-attachment-list">
                      {selectedSkill.attachments.map((rel) => (
                        <div className="skill-attachment-item" key={rel}>
                          <code>{rel}</code>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            title={t("skills.attachments.copyTitle")}
                            onClick={() => onCopy(rel, t("skills.attachments.copyLabel"))}
                          >
                            <Copy size={12} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="skill-preview-empty">{t("skills.preview.selectPrompt")}</div>
            )}
          </div>
          )}

          {isNarrow && drawerOpen && selectedSkill && (
            <div className="detail-drawer-backdrop" onClick={() => setDrawerOpen(false)}>
              <aside
                className="detail-drawer"
                role="dialog"
                aria-modal="true"
                aria-label={t("skills.detailDrawerAria")}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="detail-drawer-header">
                  <div className="detail-drawer-title-wrap">
                    <h2 className="detail-drawer-title">{selectedSkill.name}</h2>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost detail-drawer-close"
                    title={t("drawer.close")}
                    aria-label={t("drawer.close")}
                    onClick={() => setDrawerOpen(false)}
                  >
                    <X size={16} />
                  </button>
                </div>
                <div className="detail-drawer-body">
                  <div className="card skill-preview-pane is-in-drawer">
                    <div className="card-header" style={{ marginBottom: 0 }}>
                      <div style={{ minWidth: 0 }}>
                        <div className="project-path" title={selectedSkill.filePath}>
                          {selectedSkill.filePath}
                        </div>
                        {selectedSkill.isSymlinkOrJunction && (
                          <div className="inline-notice inline-notice-amber" style={{ marginTop: 8 }}>
                            <Link2 size={12} /> {t("skills.preview.linkEntry")}
                            <code>{selectedSkill.path}</code>
                            <br />
                            {t("skills.preview.linkTarget")}
                            <code>{selectedSkill.linkTarget ?? t("skills.card.unknownTarget")}</code>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="skill-detail-grid">
                      <div>
                        <span className="skill-detail-label">{t("skills.preview.keyLabel")}</span>
                        <button
                          type="button"
                          className="skill-copy-line"
                          title={t("skills.preview.keyCopyTitle")}
                          onClick={() => onCopy(selectedSkill.key, t("skills.preview.keyLabel"))}
                        >
                          <code>{selectedSkill.key}</code> <Copy size={12} />
                        </button>
                      </div>
                      <div>
                        <span className="skill-detail-label">{t("skills.preview.sourceLabel")}</span>
                        <span>{skillSourceLabel(selectedSkill, t)}</span>
                      </div>
                    </div>

                    <div
                      className="skill-purpose-summary"
                      title={selectedSkill.description || t("skills.card.noDesc")}
                    >
                      <span className="skill-purpose-label">{t("skills.preview.purposeLabel")}</span>
                      <p className="skill-purpose-text">
                        {selectedSkill.description || t("skills.card.noDesc")}
                      </p>
                    </div>

                    <div className="skill-props-panel">
                      <div className="skill-prop-row">
                        <div className="skill-prop-label">
                          <strong>{t("skills.preview.enabledTitle")}</strong>
                          <small>{t("skills.preview.enabledDesc")}</small>
                        </div>
                        <div className="skill-prop-controls">
                          <div
                            className="segmented"
                            role="group"
                            aria-label={t("skills.preview.enabledAria")}
                          >
                            <button
                              type="button"
                              className={`segmented-item ${selectedSkill.enabled ? "active" : ""}`}
                              onClick={() => {
                                if (!selectedSkill.enabled) void onToggleSkill(selectedSkill.key, true);
                              }}
                            >
                              {t("skills.card.enabled")}
                            </button>
                            <button
                              type="button"
                              className={`segmented-item ${!selectedSkill.enabled ? "active" : ""}`}
                              onClick={() => {
                                if (selectedSkill.enabled) void onToggleSkill(selectedSkill.key, false);
                              }}
                            >
                              {t("skills.card.disabled")}
                            </button>
                          </div>
                        </div>
                      </div>

                      <div className="skill-prop-row">
                        <div className="skill-prop-label">
                          <strong>{t("skills.preview.invocableTitle")}</strong>
                          <small>
                            <span>
                              {t("skills.preview.invocableSourcePrefix")}
                              {selectedSkill.disableModelInvocation
                                ? t("skills.preview.invocableSourceManual")
                                : t("skills.preview.invocableSourceAuto")}
                            </span>
                            {selectedSkill.modelInvocableOverridden && (
                              <button
                                type="button"
                                className="skill-reset-btn"
                                title={t("skills.preview.resetDefaultTitle")}
                                onClick={() => void onSetSkillModelInvocable(selectedSkill.key, null)}
                              >
                                {t("skills.preview.resetDefault")}
                              </button>
                            )}
                          </small>
                        </div>
                        <div className="skill-prop-controls">
                          <div
                            className="segmented"
                            role="group"
                            aria-label={t("skills.preview.invocableAria")}
                          >
                            <button
                              type="button"
                              className={`segmented-item ${selectedSkill.modelInvocable ? "active" : ""}`}
                              onClick={() => {
                                if (!selectedSkill.modelInvocable) {
                                  void onSetSkillModelInvocable(selectedSkill.key, true);
                                }
                              }}
                            >
                              {t("skills.preview.allowAuto")}
                            </button>
                            <button
                              type="button"
                              className={`segmented-item ${!selectedSkill.modelInvocable ? "active warn" : ""}`}
                              onClick={() => {
                                if (selectedSkill.modelInvocable) {
                                  void onSetSkillModelInvocable(selectedSkill.key, false);
                                }
                              }}
                            >
                              {t("skills.preview.manualOnly")}
                            </button>
                          </div>
                        </div>
                      </div>

                      <div
                        className={`skill-effect-banner ${
                          selectedSkill.enabled
                            ? selectedSkill.modelInvocable
                              ? "is-auto"
                              : "is-manual"
                            : ""
                        }`}
                      >
                        {selectedSkill.enabled &&
                          selectedSkill.modelInvocable &&
                          t("skills.preview.effect.enabledAuto")}
                        {selectedSkill.enabled &&
                          !selectedSkill.modelInvocable &&
                          t("skills.preview.effect.enabledManual")}
                        {!selectedSkill.enabled &&
                          selectedSkill.modelInvocable &&
                          t("skills.preview.effect.disabledAuto")}
                        {!selectedSkill.enabled &&
                          !selectedSkill.modelInvocable &&
                          t("skills.preview.effect.disabledManual")}
                      </div>
                    </div>

                    <div className="skill-copy-toolbar">
                      <div className="skill-copy-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={copyingFull}
                          title={t("skills.preview.copyFullTitle")}
                          onClick={() => void handleCopyFullText()}
                        >
                          <FileText size={13} />{" "}
                          {copyingFull ? t("skills.preview.copyingFull") : t("skills.preview.copyFull")}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          title={t("skills.preview.copyPathTitle", { path: selectedSkill.filePath })}
                          onClick={() =>
                            onCopy(selectedSkill.filePath, t("skills.preview.copyPathLabel"))
                          }
                        >
                          <Copy size={13} /> {t("skills.preview.copyPath")}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          title={
                            !selectedSkill.enabled
                              ? t("skills.preview.copyTriggerDisabled")
                              : t("skills.preview.copyTriggerTitle")
                          }
                          onClick={handleCopyTrigger}
                        >
                          <Copy size={13} /> {t("skills.preview.copyTrigger")}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          title={t("skills.card.copyNameTitle", { name: selectedSkill.name })}
                          onClick={() =>
                            onCopy(selectedSkill.name, t("skills.card.copyNameLabel"))
                          }
                        >
                          <Copy size={13} /> {t("skills.card.copyName")}
                        </button>
                      </div>
                      {!selectedSkill.enabled && (
                        <div className="inline-notice inline-notice-amber skill-copy-off-hint">
                          {t("skills.preview.disabledHint")}
                        </div>
                      )}
                    </div>

                    <div className={`skill-preview-body ${previewExpanded ? "is-expanded" : ""}`}>
                      <div
                        className="skill-collapse-bar"
                        role="button"
                        tabIndex={0}
                        aria-expanded={previewExpanded}
                        onClick={() => setPreviewExpanded((v) => !v)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setPreviewExpanded((v) => !v);
                          }
                        }}
                      >
                        <ChevronRight size={14} className="skill-collapse-chevron" />
                        <FileText size={14} className="skill-collapse-icon" />
                        <strong className="skill-collapse-title">
                          {t("skills.preview.bodyTitle", { fileName: selectedSkill.skillFileName })}
                        </strong>
                        <span className="skill-collapse-meta">
                          {previewExpanded
                            ? preview
                              ? t("skills.preview.bodyMeta", {
                                  lines: preview.totalLines,
                                  size: (preview.sizeBytes / 1024).toFixed(1),
                                  truncated: preview.truncated
                                    ? t("skills.preview.bodyTruncated")
                                    : "",
                                })
                              : previewLoading
                                ? t("skills.preview.loading")
                                : t("skills.preview.expandHint")
                            : t("skills.preview.defaultCollapsed")}
                        </span>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost skill-collapse-action"
                          onClick={(e) => {
                            e.stopPropagation();
                            setPreviewExpanded((v) => !v);
                          }}
                        >
                          {previewExpanded ? t("skills.preview.collapse") : t("skills.preview.expand")}
                        </button>
                      </div>
                      {previewExpanded && (
                        <div className="skill-preview-expanded">
                          {previewLoading ? (
                            <div className="skill-preview-empty">{t("skills.preview.loading")}</div>
                          ) : previewError ? (
                            <div className="inline-notice inline-notice-rose">{previewError}</div>
                          ) : (
                            <pre className="skill-preview-content">
                              {preview?.content || t("skills.preview.emptyFile")}
                            </pre>
                          )}
                        </div>
                      )}
                    </div>

                    <div className={`skill-attachments ${attachmentsExpanded ? "is-expanded" : ""}`}>
                      <div
                        className={`skill-collapse-bar ${selectedSkill.attachments.length === 0 ? "is-static" : ""}`}
                        role={selectedSkill.attachments.length > 0 ? "button" : undefined}
                        tabIndex={selectedSkill.attachments.length > 0 ? 0 : undefined}
                        aria-expanded={
                          selectedSkill.attachments.length > 0 ? attachmentsExpanded : undefined
                        }
                        onClick={() => {
                          if (selectedSkill.attachments.length > 0) setAttachmentsExpanded((v) => !v);
                        }}
                        onKeyDown={(e) => {
                          if (selectedSkill.attachments.length === 0) return;
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setAttachmentsExpanded((v) => !v);
                          }
                        }}
                      >
                        {selectedSkill.attachments.length > 0 && (
                          <ChevronRight size={14} className="skill-collapse-chevron" />
                        )}
                        <FolderOpen size={14} className="skill-collapse-icon" />
                        <strong className="skill-collapse-title">
                          {t("skills.attachments.title", { count: selectedSkill.attachments.length })}
                        </strong>
                        <span className="skill-collapse-meta">
                          {selectedSkill.attachments.length === 0
                            ? t("skills.attachments.empty")
                            : attachmentsExpanded
                              ? t("skills.attachments.collapseHint")
                              : t("skills.attachments.expandHint")}
                        </span>
                        {selectedSkill.attachments.length > 0 && (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost skill-collapse-action"
                            onClick={(e) => {
                              e.stopPropagation();
                              setAttachmentsExpanded((v) => !v);
                            }}
                          >
                            {attachmentsExpanded
                              ? t("skills.roots.collapse")
                              : t("skills.attachments.expand")}
                          </button>
                        )}
                      </div>
                      {attachmentsExpanded && selectedSkill.attachments.length > 0 && (
                        <div className="skill-attachment-list">
                          {selectedSkill.attachments.map((rel) => (
                            <div className="skill-attachment-item" key={rel}>
                              <code>{rel}</code>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                title={t("skills.attachments.copyTitle")}
                                onClick={() => onCopy(rel, t("skills.attachments.copyLabel"))}
                              >
                                <Copy size={12} />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </aside>
            </div>
          )}
        </div>
      )}
    </>
  );
};
