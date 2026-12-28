import React, { useEffect, useState } from "react";
import {
  BookOpen,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  ExternalLink,
  Globe,
  KeyRound,
  PauseCircle,
  PlayCircle,
  Radio,
  RefreshCw,
  Stethoscope,
  XCircle,
} from "lucide-react";
import { ActivityList } from "../ActivityList";
import { useI18n } from "../i18n";
import type { HubSnapshot, PublicProbeResult, UserConfig } from "../types";
import { buildAgentSetupPrompt } from "../utils/agentSetupPrompt";
import { formatPublicProbeError, formatTailscaleIssues } from "../utils/localeMessages";
import type { AppTabId } from "./GuideView";

interface Props {
  snapshot: HubSnapshot;
  onCopy: (text: string, label: string) => void;
  onOpenExternal: (url: string) => void;
  onReplay: (id: string) => void;
  onGoTab: (tab: AppTabId) => void;
  onTogglePause: () => void;
  onCreatePairing: () => void;
  onToggleFunnel: () => void;
  onDetectTailscale: () => Promise<void>;
  onProbePublic: () => Promise<PublicProbeResult>;
  onUpdateConfig: (patch: Partial<Omit<UserConfig, "version">>) => Promise<void>;
  funnelBusy: boolean;
}

const TAILSCALE_ACL_SNIPPET = `{
  "nodeAttrs": [
    {
      "target": ["autogroup:member"],
      "attr": ["funnel"]
    }
  ]
}`;

const DiagItem: React.FC<{ ok: boolean; label: string; neutralWhenOff?: boolean }> = ({
  ok,
  label,
  neutralWhenOff = false,
}) => (
  <div className={`diag-item ${ok ? "ok" : neutralWhenOff ? "neutral" : "warn"}`}>
    {ok ? <CheckCircle2 size={14} /> : neutralWhenOff ? <Circle size={14} /> : <XCircle size={14} />}
    <span>{label}</span>
  </div>
);

export const DashboardView: React.FC<Props> = ({
  snapshot,
  onCopy,
  onOpenExternal,
  onReplay,
  onGoTab,
  onTogglePause,
  onCreatePairing,
  onToggleFunnel,
  onDetectTailscale,
  onProbePublic,
  onUpdateConfig,
  funnelBusy,
}) => {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(Date.now());
  const [detecting, setDetecting] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<PublicProbeResult | null>(null);
  const [customUrlDraft, setCustomUrlDraft] = useState(snapshot.config.customPublicUrl);

  const ts = snapshot.tailscale;
  const tailscaleIssues = ts ? formatTailscaleIssues(ts, t) : [];
  const domainReady = Boolean(snapshot.publicBaseUrl);
  const tunnelReady =
    snapshot.config.domainMode === "custom" ? Boolean(snapshot.publicBaseUrl) : Boolean(ts?.funnelOn443);
  const pairedReady = snapshot.tokenCount > 0 || snapshot.refreshTokenCount > 0;
  const projectReady = snapshot.projects.length > 0;
  const coreReady = domainReady && tunnelReady && pairedReady;

  const [guideOpen, setGuideOpen] = useState(!coreReady);
  const [networkDetailsOpen, setNetworkDetailsOpen] = useState(
    () =>
      !domainReady ||
      !tunnelReady ||
      tailscaleIssues.length > 0 ||
      snapshot.config.domainMode === "custom"
  );

  useEffect(() => {
    setCustomUrlDraft(snapshot.config.customPublicUrl);
  }, [snapshot.config.customPublicUrl]);

  useEffect(() => {
    if (!snapshot.activePairing) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [snapshot.activePairing]);

  const pairingSecondsLeft = snapshot.activePairing
    ? Math.max(0, Math.ceil((snapshot.activePairing.expiresAt - now) / 1000))
    : 0;

  const handleDetect = async () => {
    setDetecting(true);
    try {
      await onDetectTailscale();
    } finally {
      setDetecting(false);
    }
  };

  const handleProbe = async () => {
    setProbing(true);
    try {
      const res = await onProbePublic();
      setProbeResult(res);
    } finally {
      setProbing(false);
    }
  };

  const handleSelectCustom = () => {
    if (snapshot.config.domainMode === "custom") return;
    const fallback = customUrlDraft.trim() || snapshot.publicBaseUrl || "";
    void onUpdateConfig({ domainMode: "custom", customPublicUrl: fallback });
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t("dashboard.title")}</h1>
          <p className="page-desc">
            {t("dashboard.desc", {
              device: snapshot.device,
              host: snapshot.host,
              port: snapshot.port,
              minutes: snapshot.config.pairingTtlMinutes,
            })}
          </p>
        </div>
        <button
          className={`btn ${snapshot.paused ? "btn-emerald" : "btn-amber"}`}
          onClick={onTogglePause}
        >
          {snapshot.paused ? <PlayCircle size={16} /> : <PauseCircle size={16} />}
          {snapshot.paused ? t("dashboard.resume") : t("dashboard.pause")}
        </button>
      </div>

      <section className="connection-banner">
        <div>
          <h2>{snapshot.paused ? t("dashboard.banner.paused") : !domainReady || !tunnelReady ? t("dashboard.banner.waitingConfig") : pairedReady ? t("dashboard.banner.ready") : t("dashboard.banner.waitingPairing")}</h2>
          <div className="connection-facts">
            <span>{t("dashboard.fact.port", { port: snapshot.port })}</span>
            <span>{snapshot.paused ? t("dashboard.fact.paused") : !domainReady || !tunnelReady ? t("dashboard.fact.notReady") : snapshot.config.domainMode === "custom" ? t("dashboard.fact.customDomain") : t("dashboard.fact.tunnelOn")}</span>
            <span>{pairedReady ? t("dashboard.fact.paired") : t("dashboard.fact.unpaired")}</span>
          </div>
        </div>
        <div className="connection-map" aria-hidden="true">
          <span>{t("dashboard.map.local")}</span><img src="./icon.png" width="54" height="54" alt="" /><span>Gemini Web</span>
        </div>
      </section>
      <div className="card onboarding-card">
        <div className="onboarding-head">
          <button
            type="button"
            className="onboarding-toggle"
            onClick={() => setGuideOpen((v) => !v)}
          >
            {guideOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            <span>{t("dashboard.checklist.title")}</span>
            <span className={`pill ${coreReady ? "pill-emerald" : "pill-blue"}`}>
              {coreReady
                ? t("dashboard.checklist.ready")
                : t("dashboard.checklist.progress", {
                    done: [domainReady, tunnelReady, pairedReady].filter(Boolean).length,
                  })}
            </span>
          </button>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              className={`btn btn-sm ${!domainReady || !tunnelReady ? "btn-primary" : ""}`}
              onClick={() =>
                onCopy(
                  buildAgentSetupPrompt(snapshot, locale),
                  t("dashboard.checklist.copyAgentPrompt")
                )
              }
            >
              <Bot size={13} /> {t("dashboard.checklist.copyAgentPrompt")}
            </button>
            <button className="btn btn-sm" onClick={() => onGoTab("guide")}>
              <BookOpen size={13} /> {t("dashboard.checklist.openGuide")}
            </button>
          </div>
        </div>

        {guideOpen && (
          <div className="step-grid">
            <div className={`step-item ${domainReady ? "done" : ""}`}>
              <div className="step-title">
                {domainReady ? <CheckCircle2 size={14} /> : <Circle size={14} />}
                <span>{t("dashboard.step.domain.title")}</span>
              </div>
              <div className="step-desc">
                {domainReady ? t("dashboard.step.domain.done") : t("dashboard.step.domain.todo")}
              </div>
            </div>

            <div className={`step-item ${tunnelReady ? "done" : ""}`}>
              <div className="step-title">
                {tunnelReady ? <CheckCircle2 size={14} /> : <Circle size={14} />}
                <span>{t("dashboard.step.tunnel.title")}</span>
              </div>
              <div className="step-desc">
                {tunnelReady ? t("dashboard.step.tunnel.done") : t("dashboard.step.tunnel.todo")}
              </div>
            </div>

            <div className={`step-item ${pairedReady ? "done" : ""}`}>
              <div className="step-title">
                {pairedReady ? <CheckCircle2 size={14} /> : <Circle size={14} />}
                <span>{t("dashboard.step.pairing.title")}</span>
              </div>
              <div className="step-desc">
                {snapshot.tokenCount > 0
                  ? t("dashboard.step.pairing.tokens", { count: snapshot.tokenCount })
                  : snapshot.refreshTokenCount > 0
                    ? t("dashboard.step.pairing.refreshTokens", { count: snapshot.refreshTokenCount })
                    : t("dashboard.step.pairing.todo")}
              </div>
            </div>

            <button
              type="button"
              className={`step-item step-item-btn ${projectReady ? "done" : ""}`}
              onClick={() => onGoTab("projects")}
            >
              <div className="step-title">
                {projectReady ? <CheckCircle2 size={14} /> : <Circle size={14} />}
                <span>{t("dashboard.step.projects.title")}</span>
              </div>
              <div className="step-desc">
                {projectReady
                  ? t("dashboard.step.projects.done", { count: snapshot.projects.length })
                  : t("dashboard.step.projects.todo")}
              </div>
            </button>
          </div>
        )}
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">
              <Globe size={16} /> {t("dashboard.domainCard.title")}
            </h2>
            <span className={`pill ${snapshot.paused ? "pill-amber" : "pill-emerald"}`}>
              {snapshot.paused ? t("dashboard.fact.paused") : t("dashboard.status.running")}
            </span>
          </div>

          <div className="url-bar">
            <span className="url-bar-text" title={snapshot.mcpUrl}>
              {snapshot.mcpUrl}
            </span>
            {!snapshot.publicBaseUrl && (
              <span className="pill pill-amber" title={t("dashboard.url.localOnlyTitle")}>
                {t("dashboard.url.localOnly")}
              </span>
            )}
            <button
              className="btn btn-sm url-bar-copy"
              onClick={() => onCopy(snapshot.mcpUrl, t("dashboard.url.copyLabel"))}
            >
              <Copy size={13} /> {t("dashboard.url.copy")}
            </button>
          </div>

          {!snapshot.publicBaseUrl && (
            <div className="inline-notice inline-notice-amber" style={{ marginTop: 8 }}>
              {t("dashboard.url.localOnlyNotice")}
            </div>
          )}

          <div className="toolbar">
            <button
              className={`btn btn-sm ${snapshot.funnel.funnelOn443 ? "" : "btn-primary"}`}
              disabled={funnelBusy}
              onClick={onToggleFunnel}
            >
              <Radio size={14} />
              {funnelBusy
                ? t("dashboard.action.switching")
                : snapshot.funnel.funnelOn443
                  ? t("dashboard.action.funnelOff")
                  : t("dashboard.action.funnelOn")}
            </button>
            <button className="btn btn-sm" disabled={probing} onClick={() => void handleProbe()}>
              <Stethoscope size={14} /> {probing ? t("dashboard.action.probing") : t("dashboard.action.probe")}
            </button>
            <button className="btn btn-sm" disabled={detecting} onClick={() => void handleDetect()}>
              <RefreshCw size={14} /> {detecting ? t("dashboard.action.detecting") : t("dashboard.action.detect")}
            </button>
          </div>

          <button
            type="button"
            className="collapse-inline-toggle"
            aria-expanded={networkDetailsOpen}
            onClick={() => setNetworkDetailsOpen((v) => !v)}
          >
            <ChevronRight size={14} />
            <span>
              {t("dashboard.details.toggle")}
              {!networkDetailsOpen &&
                (tailscaleIssues.length > 0
                  ? ` · ${t("dashboard.details.issues", { count: tailscaleIssues.length })}`
                  : domainReady && tunnelReady
                    ? ` · ${t("dashboard.details.allOk")}`
                    : ` · ${t("dashboard.details.expandHint")}`)}
            </span>
          </button>

          {networkDetailsOpen && (
            <>
              <div className="domain-mode-row">
                <span className="domain-mode-label">{t("dashboard.details.modeLabel")}</span>
                <div className="segmented">
                  <button
                    className={`segmented-item ${snapshot.config.domainMode === "tailscale-auto" ? "active" : ""}`}
                    onClick={() => void onUpdateConfig({ domainMode: "tailscale-auto" })}
                  >
                    {t("dashboard.details.modeAuto")}
                  </button>
                  <button
                    className={`segmented-item ${snapshot.config.domainMode === "custom" ? "active" : ""}`}
                    onClick={handleSelectCustom}
                  >
                    {t("dashboard.details.modeCustom")}
                  </button>
                </div>
              </div>

              {snapshot.config.domainMode === "custom" && (
                <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                  <input
                    className="input"
                    placeholder="https://my-laptop.your-tailnet.ts.net"
                    value={customUrlDraft}
                    onChange={(e) => setCustomUrlDraft(e.target.value)}
                  />
                  <button
                    className="btn btn-sm btn-primary"
                    style={{ whiteSpace: "nowrap" }}
                    onClick={() => void onUpdateConfig({ domainMode: "custom", customPublicUrl: customUrlDraft })}
                  >
                    {t("dashboard.details.saveDomain")}
                  </button>
                </div>
              )}

              {ts && (
                <div className="diag-grid">
                  <DiagItem ok={ts.cliInstalled} label={ts.cliInstalled ? t("dashboard.diag.cliOk") : t("dashboard.diag.cliMissing")} />
                  <DiagItem ok={ts.online} label={ts.online ? t("dashboard.diag.online") : t("dashboard.diag.offline")} />
                  <DiagItem
                    ok={ts.hasHttpsCap && ts.hasFunnelCap}
                    label={ts.hasHttpsCap && ts.hasFunnelCap ? t("dashboard.diag.capsOk") : t("dashboard.diag.capsTodo")}
                  />
                  <DiagItem
                    ok={ts.funnelOn443}
                    neutralWhenOff
                    label={ts.funnelOn443 ? t("dashboard.diag.funnelOn") : t("dashboard.diag.funnelOff")}
                  />
                </div>
              )}

              {ts && tailscaleIssues.length > 0 && (
                <div className="inline-notice inline-notice-amber" style={{ marginTop: 10 }}>
                  {tailscaleIssues.map((issue, idx) => (
                    <div key={idx}>• {issue}</div>
                  ))}
                  <div className="diag-actions">
                    {ts.issueCodes?.includes("cli_missing") && (
                      <button
                        className="btn btn-sm"
                        onClick={() => onOpenExternal("https://tailscale.com/download")}
                      >
                        <ExternalLink size={12} /> {t("dashboard.issue.downloadTailscale")}
                      </button>
                    )}
                    {(ts.issueCodes?.includes("no_dns") || ts.issueCodes?.includes("no_https")) && (
                      <button
                        className="btn btn-sm"
                        onClick={() => onOpenExternal("https://login.tailscale.com/admin/dns")}
                      >
                        <ExternalLink size={12} /> {t("dashboard.issue.openDns")}
                      </button>
                    )}
                    {ts.issueCodes?.includes("no_funnel_acl") && (
                      <>
                        <button
                          className="btn btn-sm"
                          onClick={() => onOpenExternal("https://login.tailscale.com/admin/acls")}
                        >
                          <ExternalLink size={12} /> {t("dashboard.issue.openAcl")}
                        </button>
                        <button
                          className="btn btn-sm"
                          onClick={() => onCopy(TAILSCALE_ACL_SNIPPET, t("dashboard.issue.copyAclLabel"))}
                        >
                          <Copy size={12} /> {t("dashboard.issue.copyAcl")}
                        </button>
                      </>
                    )}
                    <button className="btn btn-sm" onClick={() => onGoTab("guide")}>
                      <BookOpen size={12} /> {t("dashboard.issue.openGuide")}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {probeResult && (
            <div
              className={`inline-notice ${probeResult.ok ? "inline-notice-emerald" : "inline-notice-rose"}`}
              style={{ marginTop: 10, display: "flex", alignItems: "flex-start", gap: 6 }}
            >
              {probeResult.ok ? (
                <CheckCircle2 size={14} style={{ flexShrink: 0, marginTop: 2 }} />
              ) : (
                <XCircle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
              )}
              <span>
                {probeResult.ok
                  ? t("dashboard.probe.ok", { url: probeResult.url, latency: probeResult.latencyMs })
                  : t("dashboard.probe.fail", {
                      error: formatPublicProbeError(probeResult, t),
                    })}
              </span>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h2 className="card-title">
              <KeyRound size={16} /> {t("dashboard.pairingCard.title")}
            </h2>
            <span className={`pill ${pairedReady ? "pill-emerald" : "pill-blue"}`}>
              {snapshot.tokenCount > 0
                ? t("dashboard.pairingCard.tokens", { count: snapshot.tokenCount })
                : snapshot.refreshTokenCount > 0
                  ? t("dashboard.pairingCard.refreshTokens", { count: snapshot.refreshTokenCount })
                  : t("dashboard.pairingCard.unbound")}
            </span>
          </div>

          <p style={{ margin: "0 0 12px", color: "var(--text-muted)", fontSize: 13, lineHeight: 1.65 }}>
            {t("dashboard.pairingCard.guidePrefix")}
            <strong>Settings → Connected Apps → Custom apps</strong>
            {t("dashboard.pairingCard.guideSuffix")}
          </p>

          {snapshot.activePairing && pairingSecondsLeft > 0 ? (
            <div className="code-banner">
              <div>
                <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 4 }}>
                  {t("dashboard.pairing.codeLabel", { seconds: pairingSecondsLeft })}
                </div>
                <div className="pairing-code">{snapshot.activePairing.code}</div>
              </div>
              <button
                className="btn btn-primary btn-sm"
                onClick={() => onCopy(snapshot.activePairing!.code, t("dashboard.pairing.copyLabel"))}
              >
                <Copy size={14} /> {t("dashboard.pairing.copy")}
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button className="btn btn-primary" onClick={onCreatePairing}>
                <KeyRound size={15} /> {t("tray.menu.pairingWindow", { minutes: snapshot.config.pairingTtlMinutes })}
              </button>
              <button
                className="btn"
                onClick={() => onOpenExternal("https://gemini.google.com")}
              >
                <ExternalLink size={14} /> {t("dashboard.pairing.openGemini")}
              </button>
            </div>
          )}
        </div>
      </div>

      <ActivityList
        activities={snapshot.activities}
        onCopy={onCopy}
        onReplay={onReplay}
      />
    </>
  );
};
