import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowUpCircle,
  BellRing,
  ChevronRight,
  FolderOpen,
  FolderPlus,
  Lock,
  Monitor,
  RefreshCw,
  Save,
  Settings2,
  ShieldAlert,
  ShieldOff,
  Terminal,
  Trash2,
} from "lucide-react";
import type {
  DirectoryGrantStatus,
  HubSnapshot,
  RuntimeEnvironmentFieldId,
  RuntimeEnvironmentSnapshot,
  ToolProbeResult,
  ToolchainSuggestionMap,
  ToolchainToolId,
  UserConfig,
} from "../types";
import { ManagementAccessCard } from "../ManagementAccessCard";
import { useI18n } from "../i18n";
import { formatRemainingWrite } from "../utils/remainingWrite";
type ApprovalOperationType = NonNullable<Parameters<typeof window.geminiHub.testApprovalPopup>[0]>;
import type { ResolvedLocale, TranslationKey } from "../../../src/core/i18n";

const POPUP_PREVIEW_CARDS: ReadonlyArray<{
  scenario: ApprovalOperationType;
  badgeClass: string;
  badgeKey: TranslationKey;
  titleKey: TranslationKey;
  whenKey: TranslationKey;
  optionsKey: TranslationKey;
}> = [
  {
    scenario: "read",
    badgeClass: "pill-blue",
    badgeKey: "approval.badge.read",
    titleKey: "security.popupPreview.card.read.title",
    whenKey: "security.popupPreview.card.read.when",
    optionsKey: "security.popupPreview.card.read.options",
  },
  {
    scenario: "write",
    badgeClass: "pill-amber",
    badgeKey: "approval.badge.write",
    titleKey: "security.popupPreview.card.write.title",
    whenKey: "security.popupPreview.card.write.when",
    optionsKey: "security.popupPreview.card.write.options",
  },
  {
    scenario: "command",
    badgeClass: "pill-rose",
    badgeKey: "approval.badge.command",
    titleKey: "security.popupPreview.card.command.title",
    whenKey: "security.popupPreview.card.command.when",
    optionsKey: "security.popupPreview.card.command.options",
  },
  {
    scenario: "mcp_bridge",
    badgeClass: "pill-amber",
    badgeKey: "approval.badge.mcp_bridge",
    titleKey: "security.popupPreview.card.mcp_bridge.title",
    whenKey: "security.popupPreview.card.mcp_bridge.when",
    optionsKey: "security.popupPreview.card.mcp_bridge.options",
  },
];

const RUNTIME_ENVIRONMENT_FIELD_OPTIONS: Array<{
  id: RuntimeEnvironmentFieldId;
  labelKey: TranslationKey;
  descriptionKey: TranslationKey;
}> = [
  { id: "system", labelKey: "security.env.field.system", descriptionKey: "security.env.field.system.desc" },
  { id: "architecture", labelKey: "security.env.field.architecture", descriptionKey: "security.env.field.architecture.desc" },
  { id: "interpreter", labelKey: "security.env.field.interpreter", descriptionKey: "security.env.field.interpreter.desc" },
  { id: "encoding", labelKey: "security.env.field.encoding", descriptionKey: "security.env.field.encoding.desc" },
  { id: "limits", labelKey: "security.env.field.limits", descriptionKey: "security.env.field.limits.desc" },
];

const TOOLCHAIN_TOOL_OPTIONS: Array<{
  id: ToolchainToolId;
  label: string;
  descriptionKey: TranslationKey;
}> = [
  { id: "git", label: "Git", descriptionKey: "security.toolchain.tool.git.desc" },
  { id: "python", label: "Python", descriptionKey: "security.toolchain.tool.python.desc" },
  { id: "node", label: "Node.js", descriptionKey: "security.toolchain.tool.node.desc" },
  { id: "pnpm", label: "pnpm", descriptionKey: "security.toolchain.tool.pnpm.desc" },
  { id: "uv", label: "uv", descriptionKey: "security.toolchain.tool.uv.desc" },
];

function buildSuggestionDrafts(
  suggestions: ToolchainSuggestionMap | undefined
): Record<ToolchainToolId, string> {
  const drafts = {} as Record<ToolchainToolId, string>;
  for (const option of TOOLCHAIN_TOOL_OPTIONS) {
    drafts[option.id] = suggestions?.[option.id]?.text ?? "";
  }
  return drafts;
}

type SecurityT = (key: TranslationKey, vars?: Record<string, string | number>) => string;

function formatToolProbeResult(tool: ToolProbeResult, t: SecurityT): string {
  switch (tool.status) {
    case "ok":
      return tool.version ?? t("security.toolchain.versionUnknown");
    case "missing":
      return t("security.toolchain.notInstalled");
    case "timeout":
      return t("security.toolchain.probeTimeout");
    case "error":
      return t("security.toolchain.probeFailed");
    case "unknown":
      return t("security.env.notProbed");
  }
}

function describeToolchainStatus(
  enabledIds: readonly ToolchainToolId[],
  results: readonly ToolProbeResult[],
  t: SecurityT
): { label: string; className: string } {
  if (enabledIds.length === 0) return { label: t("security.toolchain.status.notEnabled"), className: "pill-muted" };
  if (results.length < enabledIds.length) return { label: t("security.toolchain.status.waiting"), className: "pill-amber" };
  if (results.some((tool) => tool.status === "unknown")) {
    return { label: t("security.toolchain.status.waiting"), className: "pill-amber" };
  }
  if (results.some((tool) => tool.status !== "ok")) {
    return { label: t("security.toolchain.status.partial"), className: "pill-amber" };
  }
  return { label: t("security.env.facts"), className: "pill-muted" };
}

function formatInterpreterValue(
  interpreter: RuntimeEnvironmentSnapshot["interpreter"],
  t: SecurityT
): string {
  if (!interpreter.version) return `${interpreter.program}${t("security.env.value.versionUnknown")}`;
  return interpreter.flavor
    ? `${interpreter.program} ${interpreter.version}${t("security.env.value.flavorSuffix", { flavor: interpreter.flavor })}`
    : `${interpreter.program} ${interpreter.version}`;
}

function formatEnvironmentFieldValue(
  environment: RuntimeEnvironmentSnapshot | null,
  id: RuntimeEnvironmentFieldId,
  t: SecurityT
): string {
  if (!environment) return t("security.env.notProbed");
  const facts = environment.facts;
  const isWindows = facts?.platform === "win32";
  switch (id) {
    case "system":
      return environment.system;
    case "architecture":
      return environment.architecture;
    case "interpreter":
      return formatInterpreterValue(environment.interpreter, t);
    case "encoding":
      if (!facts) return environment.encoding;
      return t(
        isWindows
          ? "security.env.value.encoding.windows"
          : "security.env.value.encoding.posix"
      );
    case "limits":
      if (!facts) return environment.limits;
      return t(
        isWindows
          ? "security.env.value.limits.windows"
          : "security.env.value.limits.posix",
        {
          min: facts.commandTimeoutMinSeconds,
          max: facts.commandTimeoutMaxSeconds,
          default: facts.commandTimeoutDefaultSeconds,
          previewKiB: facts.outputPreviewKiB,
          logMiB: facts.logMaxMiB,
        }
      );
  }
}

function formatLocaleDateTime(timestamp: number, locale: ResolvedLocale): string {
  return new Date(timestamp).toLocaleString(locale, {
    hour12: false,
  });
}

interface Props {
  snapshot: HubSnapshot;
  onUpdateConfig: (patch: Partial<Omit<UserConfig, "version">>) => Promise<void>;
  onProbeRuntimeEnvironment: (refresh?: boolean) => Promise<void>;
  onProbeToolchain: (refresh?: boolean) => Promise<void>;
  onOpenStateDir: () => void;
  onTestPopup: (scenario?: ApprovalOperationType) => Promise<void>;
  onSaveRedlines: (patterns: string[]) => Promise<void>;
  onClearApprovals: () => Promise<void>;
  onAddDirectoryGrant: () => Promise<void>;
  onPromoteDirectoryGrant: (id: string) => Promise<void>;
  onRevokeDirectoryGrant: (id: string) => Promise<void>;
  onClearSessionDirectoryGrants: () => Promise<void>;
  onPruneMissingDirectoryGrants: () => Promise<void>;
  onRevokeDirectoryGrantWrite: (id: string) => Promise<void>;
}

function formatRelativeTime(timestamp: number | undefined, t: SecurityT): string {
  if (!timestamp) return t("security.grants.neverAccessed");
  const diffMs = Date.now() - timestamp;
  if (diffMs < 60_000) return t("security.grants.justNow");
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return t("security.grants.minutesAgo", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("security.grants.hoursAgo", { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 30) return t("security.grants.daysAgo", { count: days });
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export const SecurityView: React.FC<Props> = ({
  snapshot,
  onUpdateConfig,
  onProbeRuntimeEnvironment,
  onProbeToolchain,
  onOpenStateDir,
  onTestPopup,
  onSaveRedlines,
  onClearApprovals,
  onAddDirectoryGrant,
  onPromoteDirectoryGrant,
  onRevokeDirectoryGrant,
  onClearSessionDirectoryGrants,
  onPruneMissingDirectoryGrants,
  onRevokeDirectoryGrantWrite,
}) => {
  const { t, locale } = useI18n();
  const [redlinesText, setRedlinesText] = useState(snapshot.customRedlines.join("\n"));
  const [confirmClear, setConfirmClear] = useState(false);
  const [popupPreviewExpanded, setPopupPreviewExpanded] = useState(true);
  const [previewBusyScenario, setPreviewBusyScenario] = useState<ApprovalOperationType | null>(null);
  const [envExpanded, setEnvExpanded] = useState(false);
  const [toolchainExpanded, setToolchainExpanded] = useState(false);
  const [prefsExpanded, setPrefsExpanded] = useState(false);
  const [builtinRedlinesExpanded, setBuiltinRedlinesExpanded] = useState(false);
  const [customRedlinesExpanded, setCustomRedlinesExpanded] = useState(false);
  const [directoryGrantsExpanded, setDirectoryGrantsExpanded] = useState(
    () => (snapshot.directoryGrants?.length ?? 0) > 0
  );
  const [emergencyExpanded, setEmergencyExpanded] = useState(false);

  const [timeoutSec, setTimeoutSec] = useState(snapshot.config.approvalTimeoutSeconds);
  const [writeMins, setWriteMins] = useState(snapshot.config.writeGrantMinutes);
  const [pairingMins, setPairingMins] = useState(snapshot.config.pairingTtlMinutes);
  const [launchAtLogin, setLaunchAtLogin] = useState(snapshot.config.launchAtLogin);
  const [recordPayloadPreview, setRecordPayloadPreview] = useState(snapshot.config.recordPayloadPreview);
  const [toolchainSuggestionDrafts, setToolchainSuggestionDrafts] = useState<
    Record<ToolchainToolId, string>
  >(buildSuggestionDrafts(snapshot.config.toolchainSuggestions));
  const toolchainSuggestionsSignature = JSON.stringify(snapshot.config.toolchainSuggestions ?? {});

  useEffect(() => {
    setToolchainSuggestionDrafts(buildSuggestionDrafts(snapshot.config.toolchainSuggestions));
  }, [toolchainSuggestionsSignature]);

  useEffect(() => {
    setRedlinesText(snapshot.customRedlines.join("\n"));
  }, [snapshot.customRedlines]);

  useEffect(() => {
    setTimeoutSec(snapshot.config.approvalTimeoutSeconds);
    setWriteMins(snapshot.config.writeGrantMinutes);
    setPairingMins(snapshot.config.pairingTtlMinutes);
    setLaunchAtLogin(snapshot.config.launchAtLogin);
    setRecordPayloadPreview(snapshot.config.recordPayloadPreview);
  }, [snapshot.config]);

  const handleSaveRedlines = async () => {
    const list = redlinesText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    await onSaveRedlines(list);
  };

  const handleSavePrefs = async () => {
    await onUpdateConfig({
      approvalTimeoutSeconds: Number(timeoutSec),
      writeGrantMinutes: Number(writeMins),
      pairingTtlMinutes: Number(pairingMins),
      launchAtLogin,
      recordPayloadPreview,
    });
  };

  const directoryGrants: DirectoryGrantStatus[] = [...(snapshot.directoryGrants ?? [])].sort(
    (a, b) => (a.scope === b.scope ? 0 : a.scope === "session" ? -1 : 1)
  );
  const sessionGrantCount = directoryGrants.filter((g) => g.scope === "session").length;
  const totalSessionGrantCount = sessionGrantCount + (snapshot.sessionProjectReadGrantCount ?? 0);
  const missingGrantCount = directoryGrants.filter((g) => !g.exists).length;
  const enabledEnvironmentFields = snapshot.config.runtimeEnvironmentFields ?? [];
  const runtimeEnvironment = snapshot.runtimeEnvironment;

  const handleToggleEnvironmentField = async (
    id: RuntimeEnvironmentFieldId,
    checked: boolean
  ) => {
    const next = checked
      ? [...enabledEnvironmentFields.filter((field) => field !== id), id]
      : enabledEnvironmentFields.filter((field) => field !== id);
    await onUpdateConfig({ runtimeEnvironmentFields: next });
  };

  const enabledToolchainTools = snapshot.config.toolchainTools ?? [];
  const toolchainResults = new Map((snapshot.toolchain?.tools ?? []).map((tool) => [tool.id, tool]));
  const selectedToolResults = enabledToolchainTools
    .map((id) => toolchainResults.get(id))
    .filter((tool): tool is ToolProbeResult => Boolean(tool));
  const toolchainStatus = describeToolchainStatus(enabledToolchainTools, selectedToolResults, t);

  const handleToggleToolchainTool = async (id: ToolchainToolId, checked: boolean) => {
    const next = checked
      ? [...enabledToolchainTools.filter((toolId) => toolId !== id), id]
      : enabledToolchainTools.filter((toolId) => toolId !== id);
    await onUpdateConfig({ toolchainTools: next });
    if (checked) await onProbeToolchain(false);
  };

  const handleSaveToolchainSuggestions = async () => {
    const next: ToolchainSuggestionMap = {};
    for (const option of TOOLCHAIN_TOOL_OPTIONS) {
      const text = (toolchainSuggestionDrafts[option.id] ?? "").trim();
      if (!text) continue;
      next[option.id] = {
        text,
        updatedAt: snapshot.config.toolchainSuggestions?.[option.id]?.updatedAt ?? Date.now(),
      };
    }
    await onUpdateConfig({ toolchainSuggestions: next });
  };

  const handlePreviewScenario = async (scenario: ApprovalOperationType) => {
    setPreviewBusyScenario(scenario);
    try {
      await onTestPopup(scenario);
    } finally {
      setPreviewBusyScenario((prev) => (prev === scenario ? null : prev));
    }
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t("nav.security")}</h1>
          <p className="page-desc">{t("security.desc")}</p>
        </div>
      </div>

      <div className={`card collapse-card ${popupPreviewExpanded ? "is-expanded" : ""}`}>
        <div
          className="collapse-card-bar"
          role="button"
          tabIndex={0}
          aria-expanded={popupPreviewExpanded}
          onClick={() => setPopupPreviewExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setPopupPreviewExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="collapse-card-chevron" />
          <h2 className="collapse-card-title">
            <BellRing size={16} /> {t("security.popupPreview.title")}
          </h2>
          <span className="collapse-card-meta">{t("security.popupPreview.meta")}</span>
          <div className="collapse-card-right">
            <span className="pill pill-blue">{t("security.popupPreview.badge")}</span>
          </div>
        </div>

        {popupPreviewExpanded && (
          <div className="collapse-card-body">
            <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 12.5, lineHeight: 1.6 }}>
              {t("security.popupPreview.intro", { seconds: snapshot.config.approvalTimeoutSeconds })}
            </p>
            <div className="popup-preview-grid">
              {POPUP_PREVIEW_CARDS.map((card) => {
                const busy = previewBusyScenario === card.scenario;
                return (
                  <div key={card.scenario} className="popup-preview-card">
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      <div className="popup-preview-card-head">
                        <span className="popup-preview-card-title">{t(card.titleKey)}</span>
                        <span className={`pill ${card.badgeClass}`}>{t(card.badgeKey)}</span>
                      </div>
                      <p className="popup-preview-card-desc">{t(card.whenKey)}</p>
                      <div className="popup-preview-card-opts">
                        {t(card.optionsKey, { minutes: snapshot.config.writeGrantMinutes })}
                      </div>
                    </div>
                    <div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={previewBusyScenario !== null}
                        onClick={() => void handlePreviewScenario(card.scenario)}
                      >
                        <BellRing size={13} />{" "}
                        {busy ? t("security.popupPreview.opening") : t("security.popupPreview.openBtn")}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <div className={`card collapse-card ${envExpanded ? "is-expanded" : ""}`}>
        <div
          className="collapse-card-bar"
          role="button"
          tabIndex={0}
          aria-expanded={envExpanded}
          onClick={() => setEnvExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setEnvExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="collapse-card-chevron" />
          <h2 className="collapse-card-title">
            <Monitor size={16} /> {t("security.env.title")}
          </h2>
          <span className="pill pill-muted">{t("security.env.selected", { count: enabledEnvironmentFields.length })}</span>
          <div
            className="collapse-card-right"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <span
              className={`pill ${
                runtimeEnvironment && runtimeEnvironment.interpreter.status !== "ok"
                  ? "pill-amber"
                  : "pill-muted"
              }`}
            >
              {!runtimeEnvironment
                ? t("security.env.notProbed")
                : runtimeEnvironment.interpreter.status === "ok"
                  ? t("security.env.facts")
                  : t("security.env.interpreterUnknown")}
            </span>
            <button className="btn btn-sm" onClick={() => void onProbeRuntimeEnvironment(true)}>
              <RefreshCw size={12} /> {t("security.env.reprobe")}
            </button>
          </div>
        </div>

        {envExpanded && (
          <div className="collapse-card-body">
            <p style={{ margin: 0, fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.6 }}>
              {t("security.env.introPrefix")}<code>load_project_context</code>{t("security.env.introSuffix")}
            </p>

            {runtimeEnvironment && (
              <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
                {t("security.env.observedAt", { time: formatLocaleDateTime(runtimeEnvironment.observedAt, locale) })}
              </div>
            )}

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
                gap: 10,
              }}
            >
              {RUNTIME_ENVIRONMENT_FIELD_OPTIONS.map((option) => {
                const checked = enabledEnvironmentFields.includes(option.id);
                return (
                  <label
                    key={option.id}
                    style={{
                      border: "1px solid var(--border)",
                      borderRadius: 10,
                      padding: "10px 12px",
                      display: "flex",
                      gap: 10,
                      alignItems: "flex-start",
                      cursor: "pointer",
                      minWidth: 0,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => void handleToggleEnvironmentField(option.id, e.target.checked)}
                    />
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>{t(option.labelKey)}</div>
                      <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                        {t(option.descriptionKey)}
                      </div>
                      <div
                        style={{
                          fontSize: 11.5,
                          color: checked ? "var(--text)" : "var(--text-dim)",
                          marginTop: 4,
                          wordBreak: "break-word",
                        }}
                      >
                        {formatEnvironmentFieldValue(runtimeEnvironment, option.id, t)}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <div className={`card collapse-card ${toolchainExpanded ? "is-expanded" : ""}`}>
        <div
          className="collapse-card-bar"
          role="button"
          tabIndex={0}
          aria-expanded={toolchainExpanded}
          onClick={() => setToolchainExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setToolchainExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="collapse-card-chevron" />
          <h2 className="collapse-card-title">
            <Terminal size={16} /> {t("security.toolchain.title")}
          </h2>
          <span className="pill pill-muted">{t("security.env.selected", { count: enabledToolchainTools.length })}</span>
          <div
            className="collapse-card-right"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <span className={`pill ${toolchainStatus.className}`}>
              {toolchainStatus.label}
            </span>
            <button className="btn btn-sm" onClick={() => void onProbeToolchain(true)}>
              <RefreshCw size={12} /> {t("security.toolchain.refresh")}
            </button>
          </div>
        </div>

        {toolchainExpanded && (
          <div className="collapse-card-body">
            <p style={{ margin: 0, fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.6 }}>
              {t("security.toolchain.introA")}<code>load_project_context</code>{t("security.toolchain.introB")}
            </p>

            {snapshot.toolchain?.observedAt && (
              <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
                {t("security.toolchain.observedAt", { time: formatLocaleDateTime(snapshot.toolchain.observedAt, locale) })}
              </div>
            )}

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
                gap: 10,
              }}
            >
              {TOOLCHAIN_TOOL_OPTIONS.map((option) => {
                const checked = enabledToolchainTools.includes(option.id);
                const result = toolchainResults.get(option.id);
                const suggestion = snapshot.config.toolchainSuggestions?.[option.id];
                return (
                  <div
                    key={option.id}
                    style={{
                      border: "1px solid var(--border)",
                      borderRadius: 10,
                      padding: "10px 12px",
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                      minWidth: 0,
                    }}
                  >
                    <label style={{ display: "flex", gap: 10, alignItems: "flex-start", cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => void handleToggleToolchainTool(option.id, e.target.checked)}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 13, fontWeight: 600 }}>{option.label}</div>
                        <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                          {t(option.descriptionKey)}
                        </div>
                      </div>
                    </label>
                    <div
                      style={{
                        fontSize: 11.5,
                        color: checked ? "var(--text)" : "var(--text-dim)",
                        wordBreak: "break-word",
                      }}
                    >
                      {checked ? (
                        <>
                          <div>{t("security.toolchain.result", { value: result ? formatToolProbeResult(result, t) : t("security.env.notProbed") })}</div>
                          <div>
                            {result && result.status !== "unknown"
                              ? `${t("security.toolchain.sourceFacts")}${
                                  result.observedAt
                                    ? t("security.toolchain.sourceRefreshedSuffix", {
                                        time: formatLocaleDateTime(result.observedAt, locale),
                                      })
                                    : ""
                                }`
                              : t("security.toolchain.sourceNotProbed")}
                          </div>
                        </>
                      ) : (
                        <div>{t("security.toolchain.disabled")}</div>
                      )}
                    </div>
                    <div>
                      <label
                        style={{
                          display: "block",
                          fontSize: 11.5,
                          color: "var(--text-muted)",
                          marginBottom: 4,
                        }}
                      >
                        {t("security.toolchain.suggestionLabelPrefix")}
                        {suggestion ? t("security.toolchain.suggestionUpdatedAt", { time: formatLocaleDateTime(suggestion.updatedAt, locale) }) : ""}
                        {t("security.toolchain.suggestionLabelSuffix")}
                      </label>
                      <input
                        className="input"
                        style={{ fontSize: 12 }}
                        maxLength={500}
                        value={toolchainSuggestionDrafts[option.id] ?? ""}
                        placeholder={t("security.toolchain.suggestionPlaceholder")}
                        onChange={(e) =>
                          setToolchainSuggestionDrafts((prev) => ({
                            ...prev,
                            [option.id]: e.target.value,
                          }))
                        }
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button className="btn btn-primary" onClick={() => void handleSaveToolchainSuggestions()}>
                <Save size={14} /> {t("security.toolchain.saveSuggestions")}
              </button>
            </div>
          </div>
        )}
      </div>

      <div className={`card collapse-card ${prefsExpanded ? "is-expanded" : ""}`}>
        <div
          className="collapse-card-bar"
          role="button"
          tabIndex={0}
          aria-expanded={prefsExpanded}
          onClick={() => setPrefsExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setPrefsExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="collapse-card-chevron" />
          <h2 className="collapse-card-title">
            <Settings2 size={16} /> {t("security.prefs.title")}
          </h2>
          <span className="collapse-card-meta">
            {t("security.prefs.meta", {
              timeout: timeoutSec,
              write: writeMins,
              launch: launchAtLogin ? t("security.prefs.launchAuto") : t("security.prefs.launchManual"),
            })}
          </span>
          <div className="collapse-card-right">
            <span className="pill pill-muted">{t("security.prefs.outOfRepo")}</span>
          </div>
        </div>

        {prefsExpanded && (
          <div className="collapse-card-body">
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <div className="mono-box" style={{ fontSize: 12, flex: 1 }}>
                {t("security.prefs.pathLabel", { path: snapshot.configPath })}
              </div>
              <button className="btn btn-sm" style={{ whiteSpace: "nowrap" }} onClick={onOpenStateDir}>
                <FolderOpen size={13} /> {t("security.prefs.openDir")}
              </button>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 12 }}>
              <div>
                <label style={{ display: "block", fontSize: 12, color: "var(--text-muted)", marginBottom: 6 }}>
                  {t("security.prefs.timeoutLabel")}
                </label>
                <input
                  className="input"
                  type="number"
                  min={15}
                  max={120}
                  value={timeoutSec}
                  onChange={(e) => setTimeoutSec(Number(e.target.value))}
                />
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, color: "var(--text-muted)", marginBottom: 6 }}>
                  {t("security.prefs.writeLabel")}
                </label>
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={240}
                  value={writeMins}
                  onChange={(e) => setWriteMins(Number(e.target.value))}
                />
              </div>
              <div>
                <label style={{ display: "block", fontSize: 12, color: "var(--text-muted)", marginBottom: 6 }}>
                  {t("security.prefs.pairingLabel")}
                </label>
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={30}
                  value={pairingMins}
                  onChange={(e) => setPairingMins(Number(e.target.value))}
                />
              </div>
            </div>

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={launchAtLogin}
                  onChange={(e) => setLaunchAtLogin(e.target.checked)}
                />
                {t("security.prefs.launchAtLoginLabel")}
              </label>
              <button className="btn btn-primary" onClick={() => void handleSavePrefs()}>
                <Save size={14} /> {t("security.prefs.savePrefs")}
              </button>
            </div>

            <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={recordPayloadPreview}
                  onChange={(e) => setRecordPayloadPreview(e.target.checked)}
                />
                {t("security.prefs.previewLabel")}
              </label>
            </div>
          </div>
        )}
      </div>

      <div className={`card collapse-card ${builtinRedlinesExpanded ? "is-expanded" : ""}`}>
        <div
          className="collapse-card-bar"
          role="button"
          tabIndex={0}
          aria-expanded={builtinRedlinesExpanded}
          onClick={() => setBuiltinRedlinesExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setBuiltinRedlinesExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="collapse-card-chevron" />
          <h2 className="collapse-card-title">
            <Lock size={16} /> {t("security.redlines.builtin.title")}
          </h2>
          <span className="collapse-card-meta">{t("security.redlines.builtin.meta")}</span>
          <div className="collapse-card-right">
            <span className="pill pill-emerald">{t("security.redlines.builtin.alwaysOn")}</span>
          </div>
        </div>
        {builtinRedlinesExpanded && (
          <div className="collapse-card-body">
            <ul style={{ margin: 0, paddingLeft: 20, color: "var(--text-muted)", lineHeight: 1.8, fontSize: 13 }}>
              <li>{t("security.redlines.builtin.item1")}</li>
              <li>{t("security.redlines.builtin.item2")}</li>
              <li>{t("security.redlines.builtin.item3")}</li>
              <li>{t("security.redlines.builtin.item4")}</li>
            </ul>
          </div>
        )}
      </div>

      <div className={`card collapse-card ${customRedlinesExpanded ? "is-expanded" : ""}`}>
        <div
          className="collapse-card-bar"
          role="button"
          tabIndex={0}
          aria-expanded={customRedlinesExpanded}
          onClick={() => setCustomRedlinesExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setCustomRedlinesExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="collapse-card-chevron" />
          <h2 className="collapse-card-title">
            <ShieldAlert size={16} /> {t("security.redlines.custom.title")}
          </h2>
          <div className="collapse-card-right">
            <span className="pill pill-muted">{t("security.redlines.custom.count", { count: snapshot.customRedlines.length })}</span>
          </div>
        </div>
        {customRedlinesExpanded && (
          <div className="collapse-card-body">
            <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("security.redlines.custom.hint")}</div>
            <textarea
              className="textarea"
              rows={4}
              placeholder={t("security.redlines.custom.placeholder")}
              value={redlinesText}
              onChange={(e) => setRedlinesText(e.target.value)}
            />
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button className="btn btn-primary" onClick={() => void handleSaveRedlines()}>
                <Save size={14} /> {t("security.redlines.custom.save")}
              </button>
            </div>
          </div>
        )}
      </div>

      <div className={`card collapse-card ${directoryGrantsExpanded ? "is-expanded" : ""}`}>
        <div
          className="collapse-card-bar"
          role="button"
          tabIndex={0}
          aria-expanded={directoryGrantsExpanded}
          onClick={() => setDirectoryGrantsExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setDirectoryGrantsExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="collapse-card-chevron" />
          <h2 className="collapse-card-title">
            <FolderOpen size={16} /> {t("security.grants.title")}
          </h2>
          <span className="pill pill-muted">{directoryGrants.length}</span>
          <div
            className="collapse-card-right"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            {totalSessionGrantCount > 0 && (
              <button className="btn btn-sm" onClick={() => void onClearSessionDirectoryGrants()}>
                {t("security.grants.clearSession", { count: totalSessionGrantCount })}
              </button>
            )}
            {missingGrantCount > 0 && (
              <button className="btn btn-sm" onClick={() => void onPruneMissingDirectoryGrants()}>
                {t("security.grants.pruneMissing", { count: missingGrantCount })}
              </button>
            )}
            <button className="btn btn-sm btn-primary" onClick={() => void onAddDirectoryGrant()}>
              <FolderPlus size={13} /> {t("security.grants.add")}
            </button>
          </div>
        </div>

        {directoryGrantsExpanded && (
          <div className="collapse-card-body">
            <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 12.5, lineHeight: 1.6 }}>
              {t("security.grants.intro")}
            </p>

            {directoryGrants.length === 0 ? (
              <div className="grant-empty">
                {t("security.grants.empty")}
              </div>
            ) : (
              <div className="grant-list">
                {directoryGrants.map((g) => (
                  <div key={g.id} className={`grant-item ${g.exists ? "" : "is-missing"}`}>
                    <div className="grant-info">
                      <div className="grant-path" title={g.rootPath}>
                        {g.rootPath}
                      </div>
                      <div className="grant-meta">
                        {g.scope === "session" ? (
                          <span
                            className="pill pill-blue"
                            title={g.pairingId ? t("security.grants.pairingTitle", { id: g.pairingId }) : t("security.grants.pairingTitleDefault")}
                          >
                            {t("security.grants.sessionTag")}
                            {g.pairingId
                              ? t("security.grants.sessionPairingSuffix", {
                                  tag:
                                    g.pairingId === "local"
                                      ? t("security.grants.localPairing")
                                      : g.pairingId.length > 8
                                        ? `${g.pairingId.slice(0, 8)}…`
                                        : g.pairingId,
                                })
                              : ""}
                          </span>
                        ) : (
                          <span className="pill pill-emerald">{t("security.grants.persistentTag")}</span>
                        )}
                        {!g.exists && <span className="pill pill-rose">{t("security.grants.missingTag")}</span>}
                        {g.writeRemainingMs > 0 && (
                          <span className="pill pill-amber">
                            <ShieldOff size={11} /> {formatRemainingWrite(g.writeRemainingMs, t)}
                          </span>
                        )}
                        <span className="grant-last-access">{t("security.grants.lastAccess", { time: formatRelativeTime(g.lastAccessedAt, t) })}</span>
                      </div>
                    </div>
                    <div className="grant-actions">
                      {g.writeRemainingMs > 0 && (
                        <button
                          className="btn btn-sm btn-amber"
                          onClick={() => void onRevokeDirectoryGrantWrite(g.id)}
                        >
                          <ShieldOff size={12} /> {t("projects.revokeWrite")}
                        </button>
                      )}
                      <button
                        className="btn btn-sm"
                        title={t("security.grants.promoteTitle")}
                        onClick={() => void onPromoteDirectoryGrant(g.id)}
                      >
                        <ArrowUpCircle size={12} /> {t("security.grants.promote")}
                      </button>
                      <button
                        className="btn btn-sm btn-ghost"
                        style={{ color: "#fda4af" }}
                        onClick={() => void onRevokeDirectoryGrant(g.id)}
                      >
                        <Trash2 size={12} /> {t("security.grants.revoke")}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <ManagementAccessCard snapshot={snapshot} />

      <div
        className={`card collapse-card ${emergencyExpanded ? "is-expanded" : ""}`}
        style={{ borderColor: "rgba(244, 63, 94, 0.25)" }}
      >
        <div
          className="collapse-card-bar"
          role="button"
          tabIndex={0}
          aria-expanded={emergencyExpanded}
          onClick={() => setEmergencyExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setEmergencyExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="collapse-card-chevron" />
          <h2 className="collapse-card-title" style={{ color: "#fda4af" }}>
            <AlertTriangle size={16} /> {t("security.emergency.title")}
          </h2>
          <span className="collapse-card-meta">{t("security.emergency.meta")}</span>
        </div>

        {emergencyExpanded && (
          <div className="collapse-card-body">
            <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 12.5, lineHeight: 1.6 }}>
              {t("security.emergency.introA")}
              <strong>{t("security.emergency.introStrong")}</strong>
              {t("security.emergency.introC")}
            </p>

            <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
              {!confirmClear ? (
                <button className="btn" onClick={() => setConfirmClear(true)}>
                  {t("security.emergency.clearAll")}
                </button>
              ) : (
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <button
                    className="btn btn-danger"
                    onClick={async () => {
                      await onClearApprovals();
                      setConfirmClear(false);
                    }}
                  >
                    {t("security.emergency.confirmClear")}
                  </button>
                  <button className="btn btn-sm" onClick={() => setConfirmClear(false)}>
                    {t("projects.cancel")}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </>
  );
};
