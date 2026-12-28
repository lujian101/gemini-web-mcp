import React, { useRef, useState } from "react";
import {
  ChevronRight,
  Copy,
  KeyRound,
  Lock,
  ShieldCheck,
  ShieldOff,
  Terminal,
  Trash2,
} from "lucide-react";
import type {
  HubSnapshot,
  ManagementCapability,
  ManagementTokenSummary,
} from "./types";
import { useI18n } from "./i18n";
import type { ResolvedLocale, TranslationKey } from "../../src/core/i18n";

interface Props {
  snapshot: HubSnapshot;
}

type Translate = (key: TranslationKey, vars?: Record<string, string | number>) => string;

const CAPABILITY_OPTIONS: Array<{
  id: ManagementCapability;
  labelKey: TranslationKey;
  descriptionKey: TranslationKey;
}> = [
  {
    id: "environment:read",
    labelKey: "management.create.cap.environmentRead.label",
    descriptionKey: "management.create.cap.environmentRead.desc",
  },
  {
    id: "modules:read",
    labelKey: "management.create.cap.modulesRead.label",
    descriptionKey: "management.create.cap.modulesRead.desc",
  },
  {
    id: "context:read",
    labelKey: "management.create.cap.contextRead.label",
    descriptionKey: "management.create.cap.contextRead.desc",
  },
  {
    id: "activities:read",
    labelKey: "management.create.cap.activitiesRead.label",
    descriptionKey: "management.create.cap.activitiesRead.desc",
  },
  {
    id: "drafts:propose",
    labelKey: "management.create.cap.draftsPropose.label",
    descriptionKey: "management.create.cap.draftsPropose.desc",
  },
];

function scopeSummary(
  summary: ManagementTokenSummary,
  projects: HubSnapshot["projects"],
  t: Translate
): string {
  if (summary.allowedProjectIds === null) return t("management.scope.all");
  const names = summary.allowedProjectIds.map(
    (id) => projects.find((p) => p.id === id)?.name ?? t("management.scope.removed", { id })
  );
  return t("management.scope.selected", {
    count: names.length,
    names: names.join(t("management.scope.separator")),
  });
}

function tokenStatePill(
  state: ManagementTokenSummary["state"],
  t: Translate
): { label: string; cls: string } {
  if (state === "active") return { label: t("management.tokenState.active"), cls: "pill-emerald" };
  if (state === "expired") return { label: t("management.tokenState.expired"), cls: "pill-amber" };
  return { label: t("management.tokenState.revoked"), cls: "pill-muted" };
}

function formatLocaleDateTime(timestamp: number, locale: ResolvedLocale): string {
  return new Date(timestamp).toLocaleString(locale, {
    hour12: false,
  });
}

export const ManagementAccessCard: React.FC<Props> = ({ snapshot }) => {
  const { t, locale } = useI18n();
  const mgmt = snapshot.management;
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyWithNotice = (text: string, label: string) => {
    void window.geminiHub.copyText(text).then(() => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      setNotice(t("management.notice.copied", { label }));
      noticeTimerRef.current = setTimeout(() => setNotice(null), 2600);
    });
  };
  const [expanded, setExpanded] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [label, setLabel] = useState("");
  const [selectedCaps, setSelectedCaps] = useState<ManagementCapability[]>(["environment:read", "activities:read"]);
  const [scopeMode, setScopeMode] = useState<"all" | "selected">("all");
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
  const [includeGlobalActivities, setIncludeGlobalActivities] = useState(false);
  const [ttlMinutes, setTtlMinutes] = useState("10080");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issuedToken, setIssuedToken] = useState<{ token: string; label: string } | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [confirmRevokeAll, setConfirmRevokeAll] = useState(false);

  // 快照更新时不清空刚签发的令牌横幅，用户手动关闭才隐藏。
  if (!mgmt) return null;

  const toggleCap = (cap: ManagementCapability) => {
    setSelectedCaps((prev) =>
      prev.includes(cap) ? prev.filter((c) => c !== cap) : [...prev, cap]
    );
  };

  const toggleProject = (id: string) => {
    setSelectedProjectIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const handleToggleEnabled = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await window.geminiHub.setManagementEnabled(enabled);
      if (!res.ok) setError(res.error ?? t("management.error.toggleFailed"));
    } catch (err) {
      setError(
        t("management.error.toggleException", { error: (err as Error)?.message || String(err) })
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCreateToken = async () => {
    setError(null);
    if (!label.trim()) {
      setError(t("management.error.labelRequired"));
      return;
    }
    const ttl = Number(ttlMinutes.trim());
    if (!/^\d+$/.test(ttlMinutes.trim()) || !Number.isInteger(ttl) || ttl < 5 || ttl > 129600) {
      setError(t("management.error.ttlInvalid"));
      return;
    }
    if (selectedCaps.length === 0) {
      setError(t("management.error.capRequired"));
      return;
    }
    if (scopeMode === "selected" && selectedProjectIds.length === 0) {
      setError(t("management.error.projectRequired"));
      return;
    }
    setBusy(true);
    try {
      const res = await window.geminiHub.createManagementToken({
        label: label.trim(),
        capabilities: selectedCaps,
        allowedProjectIds: scopeMode === "all" ? null : selectedProjectIds,
        includeGlobalActivities,
        ttlMinutes: ttl,
      });
      if (!res.ok || !res.token || !res.summary) {
        setError(res.error ?? t("management.error.createFailed"));
      } else {
        setIssuedToken({ token: res.token, label: res.summary.label });
        setLabel("");
        setShowCreate(false);
      }
    } finally {
      setBusy(false);
    }
  };

  const managementOrigin =
    mgmt.enabled && (mgmt.activePort || mgmt.configuredPort)
      ? `http://127.0.0.1:${mgmt.activePort ?? mgmt.configuredPort}`
      : null;
  const portStatusText =
    mgmt.enabled && mgmt.listening
      ? t("management.port.listening", { port: mgmt.activePort ?? mgmt.configuredPort })
      : !mgmt.enabled && mgmt.listening
        ? t("management.port.retained", { port: mgmt.activePort ?? mgmt.configuredPort })
        : t("management.port.notListening", { port: mgmt.configuredPort });
  const baseUrl = managementOrigin ? `${managementOrigin}/management/v1` : null;
  const mcpUrl = managementOrigin ? `${managementOrigin}/management/v1/mcp` : null;
  const mcpConfigExample = mcpUrl
    ? JSON.stringify(
        {
          mcpServers: {
            "gemini-web-mcp-management": {
              url: mcpUrl,
              headers: {
                Authorization: `Bearer ${t("management.config.authPlaceholder")}`,
              },
            },
          },
        },
        null,
        2
      )
    : null;

  const activeTokenCount = mgmt.tokens.filter((t) => t.state === "active").length;
  const isOpen = expanded || Boolean(issuedToken) || confirmRevokeAll || showCreate;

  return (
    <div className={`card collapse-card ${isOpen ? "is-expanded" : ""}`}>
      <div
        className="collapse-card-bar"
        role="button"
        tabIndex={0}
        aria-expanded={isOpen}
        onClick={() => setExpanded((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setExpanded((v) => !v);
          }
        }}
      >
        <ChevronRight size={14} className="collapse-card-chevron" />
        <h2 className="collapse-card-title">
          <Terminal size={16} /> {t("management.title")}
        </h2>
        <div className="collapse-card-right">
          <span className={`pill ${mgmt.enabled ? "pill-emerald" : "pill-muted"}`}>
            {mgmt.enabled ? t("management.status.on") : t("management.status.off")}
          </span>
          <span className="pill pill-muted">{t("management.activeTokens", { count: activeTokenCount })}</span>
          <span className="pill pill-blue">{t("management.boundLoopback")}</span>
        </div>
      </div>

      {isOpen && (
        <div className="collapse-card-body">

      <p style={{ margin: 0, fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.65 }}>
        {t("management.intro.prefix", { status: portStatusText })}
        <strong>{t("management.intro.strong")}</strong>
        {t("management.intro.suffix")}
      </p>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={mgmt.enabled}
            disabled={busy}
            onChange={(e) => void handleToggleEnabled(e.target.checked)}
          />
          {t("management.enableLabel")}
        </label>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {mgmt.tokens.some((t) => t.state === "active") && !confirmRevokeAll && (
            <button type="button" className="btn btn-sm" onClick={() => setConfirmRevokeAll(true)}>
              <ShieldOff size={13} /> {t("management.revokeAll")}
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm btn-primary"
            style={{ whiteSpace: "nowrap" }}
            onClick={() => setShowCreate((v) => !v)}
          >
            <KeyRound size={13} /> {showCreate ? t("management.collapseCreate") : t("management.createToken")}
          </button>
        </div>
      </div>

      {baseUrl && (
        <div className="prompt-source-preview-box">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div style={{ fontSize: 12.5 }}>
              {t("management.baseUrl.prefix")}<code>{baseUrl}</code>{t("management.baseUrl.suffix")}
            </div>
            <button type="button" className="btn btn-sm" onClick={() => copyWithNotice(baseUrl, t("management.copy.baseUrlLabel"))}>
              <Copy size={12} /> {t("management.copy.address")}
            </button>
          </div>
          <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.7 }}>
            {t("management.endpoints.readonlyPrefix")}<code>Authorization: Bearer {t("management.config.authPlaceholder")}</code>{t("management.endpoints.readonlySuffix")}
            <div><code>GET /overview</code> · <code>GET /environment?projectId=…</code> · <code>GET /modules?projectId=…</code></div>
            <div><code>GET /context?projectId=…</code> · <code>GET /activities?projectId=…&amp;tool=run_command&amp;execution=failed</code></div>
            <div><code>GET /diagnostics/command-failures?projectId=…</code>{t("management.endpoints.commandFailuresNote")}</div>
          </div>
          {mcpUrl && mcpConfigExample && (
            <div
              data-testid="management-mcp-section"
              style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid rgba(148, 163, 184, 0.22)", display: "flex", flexDirection: "column", gap: 8 }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <div style={{ fontSize: 12.5, minWidth: 0, wordBreak: "break-all" }}>
                  {t("management.mcp.labelPrefix")}<code data-testid="management-mcp-url">{mcpUrl}</code>
                </div>
                <button type="button" className="btn btn-sm" onClick={() => copyWithNotice(mcpUrl, t("management.copy.mcpUrlLabel"))}>
                  <Copy size={12} /> {t("management.copy.address")}
                </button>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.65 }}>
                {t("management.mcp.intro")}
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("management.mcp.sampleLabel")}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => copyWithNotice(mcpConfigExample, t("management.copy.mcpConfigLabel"))}
                >
                  <Copy size={12} /> {t("management.copy.config")}
                </button>
              </div>
              <pre className="mono-box" style={{ margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: 11.5, overflowWrap: "anywhere" }}>
                {mcpConfigExample}
              </pre>
            </div>
          )}
        </div>
      )}

      {error && <div className="inline-notice inline-notice-rose">{error}</div>}
      {notice && <div className="inline-notice inline-notice-emerald">{notice}</div>}

      {issuedToken && (
        <div className="inline-notice inline-notice-amber" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
          <div style={{ fontWeight: 600 }}>
            {t("management.issued.title", { label: issuedToken.label })}
          </div>
          <div style={{ fontSize: 12 }}>
            {t("management.issued.body")}
          </div>
          <code className="mono-box" style={{ userSelect: "all", wordBreak: "break-all", fontSize: 12.5 }}>
            {issuedToken.token}
          </code>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button type="button" className="btn btn-sm" onClick={() => copyWithNotice(issuedToken.token, t("management.copy.tokenLabel"))}>
              <Copy size={12} /> {t("management.copy.token")}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setIssuedToken(null)}>
              {t("management.hideToken")}
            </button>
          </div>
        </div>
      )}

      {confirmRevokeAll && (
        <div className="remove-confirm-bar">
          <span>{t("management.revokeAllConfirm")}</span>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              onClick={async () => {
                await window.geminiHub.revokeAllManagementTokens();
                setConfirmRevokeAll(false);
              }}
            >
              {t("management.revokeAllConfirmButton")}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setConfirmRevokeAll(false)}>
              {t("management.cancel")}
            </button>
          </div>
        </div>
      )}

      {showCreate && (
        <div className="section-picker-panel">
          <strong style={{ fontSize: 13 }}>{t("management.create.title")}</strong>
          <div className="mcp-form-grid">
            <div className="mcp-field">
              <label className="mcp-field-label">{t("management.create.labelLabel")}</label>
              <input
                className="input"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={t("management.create.labelPlaceholder")}
                maxLength={80}
              />
            </div>
            <div className="mcp-field">
              <label className="mcp-field-label">{t("management.create.ttlLabel")}</label>
              <input
                className="input"
                value={ttlMinutes}
                onChange={(e) => setTtlMinutes(e.target.value)}
                inputMode="numeric"
              />
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <span className="mcp-field-label">{t("management.create.capabilitiesLabel")}</span>
            <div className="grid-2">
              {CAPABILITY_OPTIONS.map((opt) => (
                <label key={opt.id} className="mcp-field" style={{ flexDirection: "row", gap: 8, alignItems: "flex-start" }}>
                  <input
                    type="checkbox"
                    checked={selectedCaps.includes(opt.id)}
                    onChange={() => toggleCap(opt.id)}
                    style={{ marginTop: 3 }}
                  />
                  <span>
                    <strong style={{ fontSize: 12.5 }}>{t(opt.labelKey)}</strong>
                    <span style={{ display: "block", fontSize: 11.5, color: "var(--text-muted)" }}>{t(opt.descriptionKey)}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <span className="mcp-field-label">{t("management.create.scopeLabel")}</span>
            <select className="input" value={scopeMode} onChange={(e) => setScopeMode(e.target.value as "all" | "selected")}>
              <option value="all">{t("management.create.scopeAll")}</option>
              <option value="selected">{t("management.create.scopeSelected")}</option>
            </select>
            {scopeMode === "selected" && (
              <div className="section-tree-picker" style={{ maxHeight: 180 }}>
                {snapshot.projects.length === 0 && (
                  <div style={{ fontSize: 12.5, color: "var(--text-dim)", padding: 6 }}>{t("management.create.noProjects")}</div>
                )}
                {snapshot.projects.map((project) => (
                  <label key={project.id} className="section-tree-row">
                    <input
                      type="checkbox"
                      checked={selectedProjectIds.includes(project.id)}
                      onChange={() => toggleProject(project.id)}
                    />
                    <span className="section-tree-title">{project.name}</span>
                    <span className="section-tree-meta">{project.rootPath}</span>
                  </label>
                ))}
              </div>
            )}
            {selectedCaps.includes("activities:read") && (
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--text-muted)" }}>
                <input
                  type="checkbox"
                  checked={includeGlobalActivities}
                  onChange={(e) => setIncludeGlobalActivities(e.target.checked)}
                />
                {t("management.create.includeGlobal")}
              </label>
            )}
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={() => void handleCreateToken()}
            >
              <Lock size={13} /> {busy ? t("management.create.generating") : t("management.create.submit")}
            </button>
          </div>
        </div>
      )}

      {mgmt.tokens.length === 0 ? (
        <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>{t("management.tokens.empty")}</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {mgmt.tokens.map((token) => {
            const pill = tokenStatePill(token.state, t);
            return (
              <div key={token.id} className="auth-token-row" style={{ alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13 }}>{token.label}</strong>
                    <span className={`pill ${pill.cls}`}>{pill.label}</span>
                    <span className="pill pill-muted">{token.id}</span>
                  </div>
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 4 }}>
                    {token.capabilities.map((cap) => (
                      <span key={cap} className="pill pill-blue">
                        {CAPABILITY_OPTIONS.find((c) => c.id === cap)
                          ? t(CAPABILITY_OPTIONS.find((c) => c.id === cap)!.labelKey)
                          : cap}
                      </span>
                    ))}
                  </div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4, lineHeight: 1.6 }}>
                    {scopeSummary(token, snapshot.projects, t)}
                    {token.includeGlobalActivities && token.capabilities.includes("activities:read") ? t("management.token.includeGlobalSuffix") : ""}
                    <br />
                    {t("management.token.expiresAt", { time: formatLocaleDateTime(token.expiresAt, locale) })}
                    {token.state === "active" ? t("management.token.remainingHours", { hours: Math.ceil(token.remainingMs / 3600000) }) : ""}
                    {" · "}{t("management.token.lastUsed", { time: token.lastUsedAt ? formatLocaleDateTime(token.lastUsedAt, locale) : t("management.token.neverUsed") })}
                  </div>
                </div>
                {token.state === "active" &&
                  (confirmRevokeId === token.id ? (
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={async () => {
                          await window.geminiHub.revokeManagementToken(token.id);
                          setConfirmRevokeId(null);
                        }}
                      >
                        {t("management.token.confirmRevoke")}
                      </button>
                      <button type="button" className="btn btn-sm" onClick={() => setConfirmRevokeId(null)}>
                        {t("management.cancel")}
                      </button>
                    </div>
                  ) : (
                    <button type="button" className="btn btn-sm" onClick={() => setConfirmRevokeId(token.id)}>
                      <Trash2 size={12} /> {t("management.token.revokeThis")}
                    </button>
                  ))}
              </div>
            );
          })}
        </div>
      )}

      <div style={{ fontSize: 11.5, color: "var(--text-dim)", display: "flex", alignItems: "center", gap: 6 }}>
        <ShieldCheck size={13} /> {t("management.footer")}
      </div>
        </div>
      )}
    </div>
  );
};
