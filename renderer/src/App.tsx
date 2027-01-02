import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  BookOpen,
  ChevronDown,
  SlidersHorizontal,
  Eye,
  FolderKanban,
  KeyRound,
  LayoutDashboard,
  Languages,
  LibraryBig,
  Minimize2,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  DEFAULT_RESOLVED_LOCALE,
  LOCALE_PREFERENCES,
  createTranslator,
  translate,
  type LocalePreference,
  type ResolvedLocale,
} from "../../src/core/i18n";
import { I18nProvider } from "./i18n";
import type { HubSnapshot, SkillScope } from "./types";
import { AuthorizationCenterView } from "./views/AuthorizationCenterView";
import { ActivityList } from "./ActivityList";
import { DashboardView } from "./views/DashboardView";
import { GuideView, type AppTabId, type GuideSection } from "./views/GuideView";
import { ContextPreviewView } from "./views/ContextPreviewView";
import { McpBridgeView } from "./views/McpBridgeView";
import { ProjectsView } from "./views/ProjectsView";
import { PromptsView } from "./views/PromptsView";
import { SecurityView } from "./views/SecurityView";
import { SkillsView } from "./views/SkillsView";
import { QuotaCard } from "./QuotaCard";
import {
  formatDraftActionError,
  formatRollbackError,
} from "../../src/core/prompt-view-text";
import {
  loadUiPreferences,
  saveUiPreferences,
  type UiDensityLevel,
} from "./utils/uiPreferences";

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia(query);
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    setMatches(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);

  return matches;
}

export const App: React.FC = () => {
  const initialPrefs = useMemo(() => loadUiPreferences(), []);
  const isNarrowShell = useMediaQuery("(max-width: 819px)");
  const isNarrowSplit = useMediaQuery("(max-width: 859px)");
  const userSwitchedTabRef = useRef(false);
  const appliedInitialSetupCheckRef = useRef(false);

  const [guide, setGuide] = useState<{ initialSection: GuideSection; replayId?: string }>({ initialSection: "通信原理" });
  const [snapshot, setSnapshot] = useState<HubSnapshot | null>(null);
  const [density, setDensity] = useState<UiDensityLevel>(initialPrefs.density);
  const [tab, setTab] = useState<AppTabId>(initialPrefs.lastTab ?? "dashboard");
  const [sidebarPrefCollapsed, setSidebarPrefCollapsed] = useState<boolean>(
    initialPrefs.sidebarCollapsed
  );
  const [sidebarOverlayOpen, setSidebarOverlayOpen] = useState(false);

  const selectTab = (next: AppTabId) => {
    userSwitchedTabRef.current = true;
    setTab(next);
    saveUiPreferences({ lastTab: next });
    if (isNarrowShell) setSidebarOverlayOpen(false);
  };

  function openGuide(initialSection: GuideSection, replayId?: string) {
    setGuide({ initialSection, replayId });
    selectTab("guide");
  }

  useEffect(() => {
    if (!isNarrowShell) setSidebarOverlayOpen(false);
  }, [isNarrowShell]);

  useEffect(() => {
    if (!sidebarOverlayOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSidebarOverlayOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sidebarOverlayOpen]);

  useEffect(() => {
    if (!snapshot || appliedInitialSetupCheckRef.current) return;
    appliedInitialSetupCheckRef.current = true;
    const paired = snapshot.tokenCount > 0 || snapshot.refreshTokenCount > 0;
    const setupNeeded = !snapshot.publicBaseUrl || !paired;
    if (setupNeeded && !userSwitchedTabRef.current) {
      setTab("dashboard");
    }
  }, [snapshot]);
  const [toast, setToast] = useState<string | null>(null);
  const [funnelBusy, setFunnelBusy] = useState(false);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [skillsFocusToken, setSkillsFocusToken] = useState(0);
  const projects = snapshot?.projects;
  const resolvedLocale: ResolvedLocale = snapshot?.resolvedLocale ?? DEFAULT_RESOLVED_LOCALE;
  const t = useMemo(() => createTranslator(resolvedLocale), [resolvedLocale]);
  const densityLevels = [
    t("shell.densityCompact"),
    t("shell.densityStandard"),
    t("shell.densityComfortable"),
  ];

  useEffect(() => {
    document.documentElement.lang = resolvedLocale;
    document.title = translate(
      resolvedLocale,
      snapshot?.paused ? "app.windowTitlePaused" : "app.windowTitle"
    );
  }, [resolvedLocale, snapshot?.paused]);

  useEffect(() => {
    if (!projects) return;
    setActiveProjectId((prev) => {
      if (prev && projects.some((p) => p.id === prev)) return prev;
      return projects[0]?.id ?? null;
    });
  }, [projects]);

  const showToast = (msg: string) => {
    setToast(msg);
  };

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    void window.geminiHub.getSnapshot().then(setSnapshot);
    const offSnap = window.geminiHub.onSnapshot((next) => setSnapshot(next));
    const offActivity = window.geminiHub.onActivity((entry) => {
      setSnapshot((prev) =>
        prev ? { ...prev, activities: [entry, ...prev.activities.filter((a) => a.id !== entry.id)].slice(0, 100) } : prev
      );
    });
    return () => {
      offSnap();
      offActivity();
    };
  }, []);

  if (!snapshot) {
    return (
      <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)" }}>
        {t("app.loading")}
      </div>
    );
  }

  const handleCopy = async (text: string, label: string) => {
    await window.geminiHub.copyText(text);
    showToast(t("toast.copied", { label }));
  };

  const handleOpenExternal = async (url: string) => {
    const ok = await window.geminiHub.openExternal(url);
    if (!ok) {
      showToast(t("toast.openExternalFailed"));
    }
  };

  const handleOpenStateDir = async () => {
    const ok = await window.geminiHub.openStateDir();
    if (!ok) {
      showToast(t("toast.openStateDirFailed"));
    }
  };

  const handleTestPopup = async (scenario?: "read" | "write" | "command" | "mcp_bridge") => {
    const res = await window.geminiHub.testApprovalPopup(scenario);
    showToast(t("toast.testPopupResult", { decision: res.decision }));
  };

  const handleDetectTailscale = async () => {
    const res = await window.geminiHub.detectTailscale();
    setSnapshot(res.snapshot);
    if (res.diagnostics.detectedPublicUrl) {
      showToast(t("toast.tailscaleDomainDetected", { url: res.diagnostics.detectedPublicUrl }));
    } else {
      showToast(t("toast.tailscaleDomainMissing"));
    }
  };

  const isPaired = snapshot.tokenCount > 0 || snapshot.refreshTokenCount > 0;
  const needsSetupGuide = !snapshot.publicBaseUrl || !isPaired;
  const pendingDraftCount = (snapshot.promptDrafts ?? []).filter(
    (draft) => draft.status === "pending"
  ).length;

  const handleTogglePause = async () => {
    const next = await window.geminiHub.setPaused(!snapshot.paused);
    setSnapshot(next);
    showToast(next.paused ? t("toast.paused") : t("toast.resumed"));
  };

  const handleCreatePairing = async () => {
    const res = await window.geminiHub.createPairingCode();
    setSnapshot(res.snapshot);
    showToast(
      t("toast.pairingWindowOpened", { minutes: res.snapshot.config.pairingTtlMinutes })
    );
  };

  const handleToggleFunnel = async () => {
    setFunnelBusy(true);
    try {
      const res = await window.geminiHub.setFunnel(!snapshot.funnel.funnelOn443);
      setSnapshot(res.snapshot);
      const { code, detail, message } = res.result;
      if (code === "enabled") showToast(t("toast.funnel.enabled"));
      else if (code === "disabled") showToast(t("toast.funnel.disabled"));
      else if (code === "cli_missing") showToast(t("toast.funnel.cliMissing"));
      else if (code === "error") {
        showToast(t("toast.funnel.failed", { detail: detail ?? message }));
      } else showToast(message);
    } finally {
      setFunnelBusy(false);
    }
  };

  const handleAddProject = async () => {
    const dir = await window.geminiHub.pickDirectory(t("dialog.pickProjectTitle"));
    if (!dir) return;
    const res = await window.geminiHub.addProject(dir);
    if (!res.ok) {
      showToast(
        t("toast.addProjectFailed", { error: res.error ?? t("toast.directoryInvalid") })
      );
      return;
    }
    if (res.snapshot) setSnapshot(res.snapshot);
    showToast(t("toast.projectAdded", { name: res.project?.name ?? dir }));
  };

  const handleToggleSkill = async (key: string, enabled: boolean) => {
    const res = await window.geminiHub.toggleSkill(key, enabled);
    if (!res.ok || !res.snapshot) {
      showToast(
        t("toast.operationFailed", { error: res.error ?? t("toast.skillToggleFailedDefault") })
      );
      return;
    }
    setSnapshot(res.snapshot);
    const skill = res.snapshot.skills.items.find((s) => s.key === key);
    showToast(
      t(enabled ? "toast.skillEnabled" : "toast.skillDisabled", { name: skill?.name ?? key })
    );
  };

  const handleSetAllSkills = async (
    enabled: boolean,
    scope?: SkillScope,
    keys?: string[]
  ) => {
    const res = await window.geminiHub.setAllSkills(enabled, scope, keys);
    if (!res.ok || !res.snapshot) {
      showToast(t("toast.batchFailed", { error: res.error ?? t("toast.unknownError") }));
      return;
    }
    setSnapshot(res.snapshot);
    showToast(
      keys
        ? t(enabled ? "toast.skillsBatchEnabled" : "toast.skillsBatchDisabled", {
            count: keys.length,
          })
        : t(enabled ? "toast.skillsBatchAllEnabled" : "toast.skillsBatchAllDisabled")
    );
  };

  const handleSetSkillModelInvocable = async (key: string, value: boolean | null) => {
    const res = await window.geminiHub.setSkillModelInvocable(key, value);
    if (!res.ok || !res.snapshot) {
      showToast(
        t("toast.operationFailed", {
          error: res.error ?? t("toast.skillModelInvocableFailedDefault"),
        })
      );
      return;
    }
    setSnapshot(res.snapshot);
    const skill = res.snapshot.skills.items.find((s) => s.key === key);
    if (value === null) {
      showToast(t("toast.skillMetadataDefaultRestored", { name: skill?.name ?? key }));
    } else {
      showToast(
        t("toast.skillModeSet", {
          mode: t(value ? "toast.skillModeAuto" : "toast.skillModeManual"),
          name: skill?.name ?? key,
        })
      );
    }
  };

  const handleOpenSkillsForProject = (projectId: string) => {
    setActiveProjectId(projectId);
    setSkillsFocusToken((n) => n + 1);
    selectTab("skills");
  };

  const handleAddSkillRootPath = async (dirPath: string): Promise<boolean> => {
    const res = await window.geminiHub.addSkillRoot(dirPath);
    if (!res.ok || !res.snapshot) {
      showToast(
        t("toast.skillRootAddFailed", { error: res.error ?? t("toast.directoryInvalid") })
      );
      return false;
    }
    setSnapshot(res.snapshot);
    showToast(t("toast.skillRootAdded"));
    return true;
  };

  const handlePickAndAddSkillRoot = async () => {
    const dir = await window.geminiHub.pickDirectory(t("dialog.pickSkillRootTitle"));
    if (!dir) return;
    await handleAddSkillRootPath(dir);
  };

  const handleUpdateConfig = async (patch: Partial<Omit<HubSnapshot["config"], "version">>) => {
    const res = await window.geminiHub.updateConfig(patch);
    if (!res.ok) {
      showToast(
        t("toast.configSaveFailed", { error: res.error ?? t("toast.invalidParameter") })
      );
      return;
    }
    if (res.snapshot) setSnapshot(res.snapshot);
    showToast(t("toast.configSaved"));
  };

  const handleLocaleChange = async (locale: LocalePreference) => {
    if (!snapshot || locale === snapshot.config.locale) return;
    const res = await window.geminiHub.updateConfig({ locale });
    if (!res.ok) {
      showToast(
        t("toast.configSaveFailed", { error: res.error ?? t("toast.invalidParameter") })
      );
      return;
    }
    if (res.snapshot) setSnapshot(res.snapshot);
    showToast(
      translate(res.snapshot?.resolvedLocale ?? resolvedLocale, "toast.languageChanged")
    );
  };

  const handleProbeRuntimeEnvironment = async (refresh = false) => {
    const next = await window.geminiHub.probeRuntimeEnvironment(refresh);
    if (next) setSnapshot(next);
    showToast(refresh ? t("toast.runtimeEnvironmentReprobed") : t("toast.runtimeEnvironmentUpdated"));
  };

  const handleProbeToolchain = async (refresh = false) => {
    const next = await window.geminiHub.probeToolchain(refresh);
    if (next) setSnapshot(next);
    showToast(refresh ? t("toast.toolchainRefreshed") : t("toast.toolchainUpdated"));
  };

  const sidebarCompact = isNarrowShell ? !sidebarOverlayOpen : sidebarPrefCollapsed;
  const toggleSidebar = () => {
    if (isNarrowShell) {
      setSidebarOverlayOpen((open) => !open);
      return;
    }
    setSidebarPrefCollapsed((prev) => {
      const next = !prev;
      saveUiPreferences({ sidebarCollapsed: next });
      return next;
    });
  };
  const expandSidebarFromQuota = () => {
    if (isNarrowShell) {
      setSidebarOverlayOpen(true);
      return;
    }
    setSidebarPrefCollapsed(false);
    saveUiPreferences({ sidebarCollapsed: false });
  };
  const cycleDensity = () => {
    setDensity((prev) => {
      const next = ((prev + 1) % 3) as UiDensityLevel;
      saveUiPreferences({ density: next });
      return next;
    });
  };

  return (
    <I18nProvider locale={resolvedLocale}>
    <div
      className={`hub-shell${sidebarCompact ? " is-sidebar-compact" : ""}${
        isNarrowShell ? " is-narrow-shell" : ""
      }`}
      data-density={density}
    >
      {isNarrowShell && sidebarOverlayOpen && (
        <div
          className="sidebar-backdrop"
          aria-hidden
          onClick={() => setSidebarOverlayOpen(false)}
        />
      )}
      <aside
        className={`sidebar${sidebarCompact ? " is-compact" : ""}${
          isNarrowShell && sidebarOverlayOpen ? " is-overlay-open" : ""
        }`}
      >
        <div className="brand">
          <img className="brand-logo" src="./icon.png" width="38" height="38" alt="" />
          <div className="brand-text">
            <div className="brand-title">Gemini Web MCP</div>
            <div className="brand-sub" title={snapshot.device}>
              {t("brand.subtitle", { device: snapshot.device })}
            </div>
          </div>
          <button
            type="button"
            className="sidebar-toggle-btn"
            title={sidebarCompact ? t("shell.sidebarExpand") : t("shell.sidebarCollapse")}
            aria-label={sidebarCompact ? t("shell.sidebarExpand") : t("shell.sidebarCollapse")}
            aria-expanded={!sidebarCompact}
            onClick={toggleSidebar}
          >
            {sidebarCompact ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
          </button>
        </div>
        <div className="sidebar-top">
          <QuotaCard
            quota={snapshot.quota}
            compact={sidebarCompact}
            onExpandSidebar={expandSidebarFromQuota}
            onOpenUsagePage={async () => {
              await handleOpenExternal("https://gemini.google.com/usage");
            }}
            onSaveCookie={async (rawInput) => {
              const res = await window.geminiHub.saveGeminiQuotaCookie(rawInput);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (res.ok) showToast(t("toast.quotaConnected"));
              return {
                ok: res.ok,
                error: res.error,
                errorCode: res.errorCode,
                errorDetail: res.errorDetail,
              };
            }}
            onReadClipboard={() => window.geminiHub.readClipboard()}
            onRefresh={async () => {
              try {
                const next = await window.geminiHub.refreshGeminiQuota();
                if (next) setSnapshot(next);
              } catch (err) {
                showToast(t("toast.quotaRefreshFailed", { error: (err as Error).message }));
              }
            }}
            onLogout={async () => {
              try {
                const next = await window.geminiHub.logoutGeminiQuota();
                if (next) setSnapshot(next);
                showToast(t("toast.quotaCookieCleared"));
              } catch (err) {
                showToast(t("toast.quotaCookieClearFailed", { error: (err as Error).message }));
              }
            }}
          />
        </div>
        <nav
          className="nav-list"
          aria-label={t("shell.sidebarNavAria")}
          onClickCapture={e => {
            if (tab === "projects" && (e.target as Element).closest("button:not(.active)") &&
                document.querySelector('.projects-split[data-unsaved="true"]') &&
                !window.confirm(t("shell.unsavedProjectConfirm"))) e.stopPropagation();
          }}
        >
          <span className="nav-group">{t("nav.group.workbench")}</span>
          <button
            className={`nav-item ${tab === "dashboard" ? "active" : ""}`}
            title={t("nav.dashboard")}
            aria-label={t("nav.dashboard")}
            onClick={() => selectTab("dashboard")}
          >
            <LayoutDashboard size={16} />
            <span className="nav-label">{t("nav.dashboard")}</span>
          </button>
          <button
            className={`nav-item ${tab === "activity" ? "active" : ""}`}
            title={t("nav.activity")}
            aria-label={t("nav.activity")}
            onClick={() => selectTab("activity")}
          >
            <Activity size={16} />
            <span className="nav-label">{t("nav.activity")}</span>
          </button>
          <span className="nav-group">{t("nav.group.workspace")}</span>
          <button
            className={`nav-item ${tab === "projects" ? "active" : ""}`}
            title={`${t("nav.projects")} (${snapshot.projects.length})`}
            aria-label={`${t("nav.projects")} (${snapshot.projects.length})`}
            onClick={() => selectTab("projects")}
          >
            <FolderKanban size={16} />
            <span className="nav-label">{t("nav.projects")}</span>
            <span className="nav-badge">{snapshot.projects.length}</span>
          </button>
          <button
            className={`nav-item ${tab === "prompts" ? "active" : ""}`}
            title={
              pendingDraftCount > 0
                ? `${t("nav.prompts")} (${snapshot.promptModules.length}) · ${t("nav.draftsTitle", { count: pendingDraftCount })}`
                : `${t("nav.prompts")} (${snapshot.promptModules.length})`
            }
            aria-label={t("nav.prompts")}
            onClick={() => selectTab("prompts")}
          >
            <Sparkles size={16} />
            <span className="nav-label">{t("nav.prompts")}</span>
            <span className="nav-badge">{snapshot.promptModules.length}</span>
            {pendingDraftCount > 0 && (
              <>
                <span
                  className="nav-badge nav-badge-accent"
                  title={t("nav.draftsTitle", { count: pendingDraftCount })}
                >
                  {t("nav.draftsBadge", { count: pendingDraftCount })}
                </span>
                <span className="nav-dot" aria-hidden />
              </>
            )}
          </button>
          <button
            className={`nav-item ${tab === "context-preview" ? "active" : ""}`}
            title={t("nav.contextPreview")}
            aria-label={t("nav.contextPreview")}
            onClick={() => selectTab("context-preview")}
          >
            <Eye size={16} />
            <span className="nav-label">{t("nav.contextPreview")}</span>
          </button>
          <span className="nav-group">{t("nav.group.extensions")}</span>
          <button
            className={`nav-item ${tab === "skills" ? "active" : ""}`}
            title={t("nav.skillsTitle", {
              enabled: snapshot.skills.enabledCount,
              auto: snapshot.skills.autoVisibleCount,
              manual: snapshot.skills.manualEnabledCount,
              total: snapshot.skills.totalCount,
            })}
            aria-label={`${t("nav.skills")} (${snapshot.skills.enabledCount}/${snapshot.skills.totalCount})`}
            onClick={() => selectTab("skills")}
          >
            <LibraryBig size={16} />
            <span className="nav-label">{t("nav.skills")}</span>
            <span
              className={`nav-badge ${snapshot.skills.enabledCount > 0 ? "nav-badge-accent" : ""}`}
              title={t("nav.skillsTitle", {
                enabled: snapshot.skills.enabledCount,
                auto: snapshot.skills.autoVisibleCount,
                manual: snapshot.skills.manualEnabledCount,
                total: snapshot.skills.totalCount,
              })}
            >
              {snapshot.skills.enabledCount}/{snapshot.skills.totalCount}
            </span>
          </button>
          <button
            className={`nav-item ${tab === "mcp-bridge" ? "active" : ""}`}
            title={t("nav.mcpBridgeTitle", {
              connected: snapshot.mcpBridges.connectedCount,
              enabled: snapshot.mcpBridges.enabledCount,
              total: snapshot.mcpBridges.servers.length,
            })}
            aria-label={`${t("nav.mcpBridge")} (${snapshot.mcpBridges.connectedCount}/${snapshot.mcpBridges.servers.length})`}
            onClick={() => selectTab("mcp-bridge")}
          >
            <Plug size={16} />
            <span className="nav-label">{t("nav.mcpBridge")}</span>
            <span
              className={`nav-badge ${snapshot.mcpBridges.connectedCount > 0 ? "nav-badge-accent" : ""}`}
              title={t("nav.mcpBridgeTitle", {
                connected: snapshot.mcpBridges.connectedCount,
                enabled: snapshot.mcpBridges.enabledCount,
                total: snapshot.mcpBridges.servers.length,
              })}
            >
              {snapshot.mcpBridges.connectedCount}/{snapshot.mcpBridges.servers.length}
            </span>
          </button>
          <span className="nav-group">{t("nav.group.system")}</span>
          <button
            className={`nav-item ${tab === "authorization" ? "active" : ""}`}
            title={t("nav.authorization")}
            aria-label={t("nav.authorization")}
            onClick={() => selectTab("authorization")}
          >
            <KeyRound size={16} />
            <span className="nav-label">{t("nav.authorization")}</span>
          </button>
          <button
            className={`nav-item ${tab === "security" ? "active" : ""}`}
            title={t("nav.security")}
            aria-label={t("nav.security")}
            onClick={() => selectTab("security")}
          >
            <ShieldCheck size={16} />
            <span className="nav-label">{t("nav.security")}</span>
          </button>
          <button
            className={`nav-item ${tab === "guide" ? "active" : ""}`}
            title={t("nav.guide")}
            aria-label={t("nav.guide")}
            onClick={() => openGuide("通信原理")}
          >
            <BookOpen size={16} />
            <span className="nav-label">{t("nav.guide")}</span>
            {needsSetupGuide && (
              <>
                <span className="nav-badge nav-badge-accent">{t("nav.recommended")}</span>
                <span className="nav-dot" aria-hidden />
              </>
            )}
          </button>
        </nav>
        <div className="sidebar-footer">
          <label className="sidebar-control sidebar-control-select" title={t("shell.language")}>
            <Languages size={14} className="sidebar-control-icon" aria-hidden />
            <select
              className="locale-select"
              aria-label={t("shell.language")}
              value={snapshot.config.locale}
              onChange={(e) => void handleLocaleChange(e.target.value as LocalePreference)}
            >
              {LOCALE_PREFERENCES.map((preference) => (
                <option key={preference} value={preference}>
                  {t(
                    preference === "system"
                      ? "shell.languageSystem"
                      : preference === "zh-CN"
                        ? "shell.languageZh"
                        : "shell.languageEn"
                  )}
                </option>
              ))}
            </select>
            <ChevronDown size={13} className="sidebar-control-caret" aria-hidden />
          </label>
          <button
            type="button"
            className="sidebar-control"
            title={t("shell.densityButton", { level: densityLevels[density] })}
            aria-label={t("shell.densityButton", { level: densityLevels[density] })}
            onClick={cycleDensity}
          >
            <SlidersHorizontal size={14} className="sidebar-control-icon" aria-hidden />
            <span className="sidebar-control-label">
              {t("shell.densityButton", { level: densityLevels[density] })}
            </span>
          </button>
          <button
            type="button"
            className="sidebar-control"
            title={t("shell.minimizeToTray")}
            aria-label={t("shell.minimizeToTray")}
            onClick={() => void window.geminiHub.minimizeToTray()}
          >
            <Minimize2 size={14} className="sidebar-control-icon" aria-hidden />
            <span className="sidebar-control-label">{t("shell.minimizeToTray")}</span>
          </button>
        </div>
      </aside>

      <main
        key={tab}
        className={`main-content ${
          tab === "guide" ? "main-content-guide" : tab === "skills" ? "main-content-skills" : tab === "mcp-bridge" ? "main-content-split" : ""
        }`}
      >
        {tab === "activity" && <>
          <h1 className="page-title">{t("nav.activity")}</h1>
          <ActivityList activities={snapshot.activities} onCopy={handleCopy} onReplay={id => openGuide("调用回放", id)} />
        </>}
        {tab === "dashboard" && (
          <DashboardView
            onReplay={(id) => openGuide("调用回放", id)}
            snapshot={snapshot}
            onCopy={(text, label) => void handleCopy(text, label)}
            onOpenExternal={(url) => void handleOpenExternal(url)}
            onGoTab={next => next === "guide" ? openGuide("网络配置") : selectTab(next)}
            onTogglePause={() => void handleTogglePause()}
            onCreatePairing={() => void handleCreatePairing()}
            onToggleFunnel={() => void handleToggleFunnel()}
            onDetectTailscale={handleDetectTailscale}
            onProbePublic={() => window.geminiHub.probePublicHealth()}
            onUpdateConfig={handleUpdateConfig}
            funnelBusy={funnelBusy}
          />
        )}

        {tab === "guide" && (
          <GuideView
            {...guide}
            snapshot={snapshot}
            onCopy={(text, label) => void handleCopy(text, label)}
            onOpenExternal={(url) => void handleOpenExternal(url)}
            onDetectTailscale={handleDetectTailscale}
            onToggleFunnel={handleToggleFunnel}
            onProbePublic={() => window.geminiHub.probePublicHealth()}
            onCreatePairing={handleCreatePairing}
            onTestPopup={handleTestPopup}
            onGoTab={selectTab}
            funnelBusy={funnelBusy}
          />
        )}

        {tab === "projects" && (
          <ProjectsView
            snapshot={snapshot}
            isNarrow={isNarrowSplit}
            activeProjectId={activeProjectId}
            onSelectActiveProject={setActiveProjectId}
            onOpenSkillsForProject={handleOpenSkillsForProject}
            onAddProject={() => void handleAddProject()}
            onUpdateProject={async (id, patch) => {
              const res = await window.geminiHub.updateProject(id, patch);
              setSnapshot(res.snapshot);
              showToast(t("toast.projectSettingsSaved"));
            }}
            onRemoveProject={async (id, options) => {
              const next = await window.geminiHub.removeProject(id, options);
              setSnapshot(next);
              showToast(
                t(
                  options?.keepReadGrant
                    ? "toast.projectRemovedKeepGrant"
                    : "toast.projectRemoved"
                )
              );
            }}
            onRevokeWrite={async (id) => {
              const next = await window.geminiHub.revokeWrite(id);
              setSnapshot(next);
              showToast(t("toast.writeGrantRevoked"));
            }}
            onToggleSkill={handleToggleSkill}
            onCopy={(text, label) => void handleCopy(text, label)}
          />
        )}

        {tab === "prompts" && (
          <PromptsView
            snapshot={snapshot}
            onAddModule={async (input) => {
              const res = await window.geminiHub.addPromptModule(input);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (res.ok) showToast(t("toast.promptModuleAdded"));
              return res;
            }}
            onUpdateModule={async (id, patch) => {
              const res = await window.geminiHub.updatePromptModule(id, patch);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (res.ok) showToast(t("toast.promptModuleSaved"));
              return res;
            }}
            onDeleteModule={async (id) => {
              const res = await window.geminiHub.deletePromptModule(id);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (res.ok) showToast(t("toast.promptModuleDeleted"));
              return res;
            }}
            onMoveModule={async (id, direction) => {
              const res = await window.geminiHub.movePromptModule(id, direction);
              if (res.snapshot) setSnapshot(res.snapshot);
              return res;
            }}
            onPickMarkdownFile={() => window.geminiHub.pickMarkdownFile()}
            onPreviewSourceFile={(filePath) => window.geminiHub.previewPromptSourceFile(filePath)}
            onImportSource={async (input) => {
              const res = await window.geminiHub.importPromptSource(input);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (res.ok) showToast(t("toast.promptModuleImported"));
              return res;
            }}
            onInspectSource={(id) => window.geminiHub.inspectPromptModuleSource(id)}
            onConfirmSource={async (id, input) => {
              const res = await window.geminiHub.confirmPromptModuleSource(id, input);
              if (res.snapshot) setSnapshot(res.snapshot);
              return res;
            }}
            onRejectSource={async (id, rejectedHash) => {
              const res = await window.geminiHub.rejectPromptModuleSource(id, rejectedHash);
              if (res.snapshot) setSnapshot(res.snapshot);
              return res;
            }}
            onPreviewSectionChange={(id, selectors) =>
              window.geminiHub.previewModuleSectionChange(id, selectors)
            }
            onApplySectionChange={async (id, input) => {
              const res = await window.geminiHub.applyModuleSectionChange(id, input);
              if (res.snapshot) setSnapshot(res.snapshot);
              return res;
            }}
            onNotify={(msg) => showToast(msg)}
            onRejectDraft={async (draftId, note) => {
              const res = await window.geminiHub.rejectPromptDraft(draftId, note);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (res.ok) showToast(t("toast.draftRejected"));
              return res;
            }}
            onDeleteDraft={async (draftId) => {
              const res = await window.geminiHub.deletePromptDraft(draftId);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (res.ok) showToast(t("toast.draftDeleted"));
              return res;
            }}
            onApproveDraft={async (draftId, options) => {
              const res = await window.geminiHub.approvePromptDraft(draftId, options);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (res.ok) {
                showToast(
                  t("toast.draftPublished", {
                    title: res.module?.title ?? t("toast.promptModuleFallback"),
                    sequence: res.version?.sequence ?? "?",
                  })
                );
              } else {
                showToast(
                  t("toast.draftPublishNotExecuted", {
                    error: formatDraftActionError(res.code, res.error ?? t("toast.unknownError"), t),
                  })
                );
              }
              return res;
            }}
            onRebaseDraft={async (draftId, options) => {
              const res = await window.geminiHub.rebasePromptDraft(draftId, options);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (res.ok) {
                showToast(t("toast.draftRebased"));
              } else {
                showToast(
                  t("toast.draftRebaseFailed", {
                    error: formatDraftActionError(res.code, res.error ?? t("toast.unknownError"), t),
                  })
                );
              }
              return res;
            }}
            onPreviewRebaseDraft={(draftId) => window.geminiHub.previewPromptDraftRebase(draftId)}
            onGetPromptVersionDetail={(versionId) => window.geminiHub.getPromptVersionDetail(versionId)}
            onRollbackVersion={async (versionId, reason) => {
              const res = await window.geminiHub.rollbackPromptVersion(versionId, reason);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (res.ok) {
                const seqNote = res.version
                  ? t("toast.rollbackVersionNote", { sequence: res.version.sequence })
                  : "";
                showToast(
                  `${res.keptDisabled ? t("versionHistory.rolledBackKeptDisabled") : t("versionHistory.rolledBack")}${seqNote}`
                );
              } else {
                showToast(
                  t("toast.rollbackNotExecuted", {
                    error: formatRollbackError(res.code, res.error ?? t("toast.unknownError"), t),
                  })
                );
              }
              return res;
            }}
            onOpenPreview={() => selectTab("context-preview")}
            onCopy={(text, label) => void handleCopy(text, label)}
          />
        )}

        {tab === "context-preview" && (
          <ContextPreviewView
            snapshot={snapshot}
            onCopy={(text, label) => void handleCopy(text, label)}
          />
        )}

        {tab === "skills" && (
          <SkillsView
            snapshot={snapshot}
            isNarrow={isNarrowSplit}
            activeProjectId={activeProjectId}
            onSelectActiveProject={setActiveProjectId}
            focusProjectToken={skillsFocusToken}
            onRefresh={async () => {
              const next = await window.geminiHub.refreshSkills();
              setSnapshot(next);
              showToast(t("toast.skillsRescanned"));
            }}
            onToggleSkill={handleToggleSkill}
            onSetAllSkills={handleSetAllSkills}
            onSetSkillModelInvocable={handleSetSkillModelInvocable}
            onPickAndAddRoot={handlePickAndAddSkillRoot}
            onAddRootPath={handleAddSkillRootPath}
            onRemoveRoot={async (dirPath) => {
              const res = await window.geminiHub.removeSkillRoot(dirPath);
              if (!res.ok || !res.snapshot) {
                showToast(
                  t("toast.skillRootRemoveFailed", {
                    error: res.error ?? t("toast.unknownError"),
                  })
                );
                return;
              }
              setSnapshot(res.snapshot);
              showToast(t("toast.skillRootRemoved"));
            }}
            onCopy={(text, label) => void handleCopy(text, label)}
            onNotify={showToast}
          />
        )}

        {tab === "mcp-bridge" && (
          <McpBridgeView
            snapshot={snapshot}
            onNotify={showToast}
            onCopy={(text, label) => void handleCopy(text, label)}
          />
        )}

        {tab === "authorization" && (
          <AuthorizationCenterView
            snapshot={snapshot}
            onRevokeToken={async (tokenId, tokenKind) => {
              const res = await window.geminiHub.revokeAuthToken(tokenId);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (!res.ok) {
                showToast(
                  t("toast.revokeFailed", {
                    error: res.error ?? t("toast.tokenMissingOrExpired"),
                  })
                );
                return false;
              }
              showToast(
                t(tokenKind === "refresh" ? "toast.refreshTokenRevoked" : "toast.accessTokenRevoked")
              );
              return true;
            }}
            onRevokeConnection={async (connectionId) => {
              const res = await window.geminiHub.revokeAuthConnection(connectionId);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (!res.ok) {
                showToast(
                  t("toast.revokeConnectionFailed", {
                    error: res.error ?? t("toast.connectionMissingOrRevoked"),
                  })
                );
                return false;
              }
              showToast(
                t("toast.connectionRevoked", {
                  access: res.accessTokens ?? 0,
                  refresh: res.refreshTokens ?? 0,
                })
              );
              return true;
            }}
            onRevokeAllTokens={async () => {
              const next = await window.geminiHub.revokeAllTokens();
              if (next) setSnapshot(next);
              showToast(t("toast.allOAuthRevoked"));
            }}
            onOpenExternal={(url) => void handleOpenExternal(url)}
            onRevokeDirectoryGrant={async (id) => {
              const res = await window.geminiHub.revokeDirectoryGrant(id);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (!res.ok) {
                showToast(t("toast.directoryGrantRevokeFailed"));
                return;
              }
              showToast(t("toast.directoryGrantRevoked"));
            }}
            onRevokeDirectoryGrantWrite={async (id) => {
              const res = await window.geminiHub.revokeDirectoryGrantWrite(id);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (!res.ok) {
                showToast(t("toast.directoryWriteNoGrant"));
                return;
              }
              showToast(t("toast.directoryWriteRevoked"));
            }}
            onRevokeTimedWriteGrant={async (rootPath, pairingId) => {
              const res = await window.geminiHub.revokeTimedWriteGrant(rootPath, pairingId);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (!res.ok) {
                showToast(
                  t("toast.timedWriteRevokeFailed", {
                    error: res.error ?? t("toast.grantMissingOrExpired"),
                  })
                );
                return;
              }
              showToast(t("toast.timedWriteRevoked"));
            }}
            onRevokeProjectSessionReadGrant={async (projectId, pairingId) => {
              const res = await window.geminiHub.revokeProjectSessionReadGrant(projectId, pairingId);
              if (res.snapshot) setSnapshot(res.snapshot);
              if (!res.ok) {
                showToast(
                  t("toast.sessionReadRevokeFailed", {
                    error: res.error ?? t("toast.grantMissingOrInvalid"),
                  })
                );
                return;
              }
              showToast(t("toast.projectSessionReadRevoked"));
            }}
            onRevokeBridgeSessionGrant={async (serverId, toolName, ownerKey) => {
              const res = await window.geminiHub.mcpBridgeRevokeSessionGrant(
                serverId,
                toolName,
                ownerKey
              );
              if (res.snapshot) setSnapshot(res.snapshot);
              if (!res.ok) {
                showToast(
                  t("toast.bridgeSessionRevokeFailed", {
                    error: res.error ?? t("toast.grantMissingOrInvalid"),
                  })
                );
                return;
              }
              showToast(t("toast.bridgeSessionRevoked"));
            }}
            onClearSessionDirectoryGrants={async () => {
              const res = await window.geminiHub.clearSessionDirectoryGrants();
              if (res.snapshot) setSnapshot(res.snapshot);
              showToast(
                t("toast.sessionDirectoryGrantsCleared", { count: res.removed ?? 0 })
              );
            }}
            onClearApprovals={async () => {
              const next = await window.geminiHub.clearApprovals();
              setSnapshot(next);
              showToast(t("toast.allDirectoryGrantsCleared"));
            }}
            onClearBridgeSessionGrants={async () => {
              const res = await window.geminiHub.mcpBridgeClearSessionGrants();
              if (res.snapshot) setSnapshot(res.snapshot);
              if (!res.ok) {
                showToast(
                  t("toast.bridgeSessionClearFailed", {
                    error: res.error ?? t("toast.unknownError"),
                  })
                );
                return;
              }
              showToast(t("toast.bridgeSessionGrantsCleared"));
            }}
            onOpenProjects={() => selectTab("projects")}
          />
        )}

        {tab === "security" && (
          <SecurityView
            snapshot={snapshot}
            onUpdateConfig={handleUpdateConfig}
            onProbeRuntimeEnvironment={handleProbeRuntimeEnvironment}
            onProbeToolchain={handleProbeToolchain}
            onOpenStateDir={() => void handleOpenStateDir()}
            onTestPopup={handleTestPopup}
            onSaveRedlines={async (patterns) => {
              const next = await window.geminiHub.updateCustomRedlines(patterns);
              setSnapshot(next);
              showToast(t("toast.customRedlinesUpdated"));
            }}
            onClearApprovals={async () => {
              const next = await window.geminiHub.clearApprovals();
              setSnapshot(next);
              showToast(t("toast.allDirectoryGrantsCleared"));
            }}
            onAddDirectoryGrant={async () => {
              const dir = await window.geminiHub.pickDirectory(t("dialog.pickDirectoryTitle"));
              if (!dir) return;
              const res = await window.geminiHub.addDirectoryGrant(dir);
              if (!res.ok) {
                showToast(
                  t("toast.directoryGrantAddFailed", {
                    error: res.error ?? t("toast.directoryInvalid"),
                  })
                );
                return;
              }
              if (res.snapshot) setSnapshot(res.snapshot);
              showToast(
                t("toast.directoryGrantRemembered", { path: res.grant?.rootPath ?? dir })
              );
            }}
            onPromoteDirectoryGrant={async (id) => {
              const res = await window.geminiHub.promoteDirectoryGrant(id);
              if (!res.ok || !res.project) {
                showToast(
                  t("toast.promoteGrantFailed", {
                    error: res.error ?? t("toast.directoryGrantMissing"),
                  })
                );
                return;
              }
              if (res.snapshot) setSnapshot(res.snapshot);
              setActiveProjectId(res.project.id);
              selectTab("projects");
              showToast(t("toast.grantPromoted", { name: res.project.name }));
            }}
            onRevokeDirectoryGrant={async (id) => {
              const res = await window.geminiHub.revokeDirectoryGrant(id);
              if (!res.ok) {
                showToast(t("toast.directoryGrantRevokeFailed"));
                return;
              }
              if (res.snapshot) setSnapshot(res.snapshot);
              showToast(t("toast.directoryGrantRevoked"));
            }}
            onClearSessionDirectoryGrants={async () => {
              const res = await window.geminiHub.clearSessionDirectoryGrants();
              if (res.snapshot) setSnapshot(res.snapshot);
              showToast(
                t("toast.sessionDirectoryGrantsCleared", { count: res.removed ?? 0 })
              );
            }}
            onPruneMissingDirectoryGrants={async () => {
              const res = await window.geminiHub.pruneMissingDirectoryGrants();
              if (res.snapshot) setSnapshot(res.snapshot);
              showToast(t("toast.staleDirectoryGrantsPruned", { count: res.removed ?? 0 }));
            }}
            onRevokeDirectoryGrantWrite={async (id) => {
              const res = await window.geminiHub.revokeDirectoryGrantWrite(id);
              if (!res.ok) {
                showToast(t("toast.directoryWriteNoGrant"));
                return;
              }
              if (res.snapshot) setSnapshot(res.snapshot);
              showToast(t("toast.directoryWrite30mRevoked"));
            }}
          />
        )}
      </main>

      {toast && <div className="toast">{toast}</div>}
    </div>
    </I18nProvider>
  );
};

export default App;
