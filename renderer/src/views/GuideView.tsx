import React, { useEffect, useState } from "react";
import {
  BellRing,
  Bot,
  CheckCircle2,
  Circle,
  Copy,
  ExternalLink,
  FolderPlus,
  Globe,
  KeyRound,
  Network,
  Radio,
  RefreshCw,
  ShieldCheck,
  Stethoscope,
  Terminal,
} from "lucide-react";
import type { HubSnapshot, PublicProbeResult } from "../types";
import { buildAgentSetupPrompt } from "../utils/agentSetupPrompt";
import { Lesson } from "../learning/Lesson";
import { ReplayBrowser } from "../learning/ReplayBrowser";
import { CommunicationGuidePanel } from "../CommunicationGuidePanel";
import { useI18n } from "../i18n";
import type { TranslationKey } from "../../../src/core/i18n";

export type AppTabId =
  | "dashboard"
  | "activity"
  | "guide"
  | "projects"
  | "prompts"
  | "context-preview"
  | "skills"
  | "mcp-bridge"
  | "authorization"
  | "security";

export type GuideSection = "通信原理" | "授权实验" | "当前状态" | "调用回放" | "网络配置";

const GUIDE_SECTIONS: readonly GuideSection[] = [
  "通信原理",
  "授权实验",
  "当前状态",
  "调用回放",
  "网络配置",
];

const GUIDE_SECTION_KEYS: Record<GuideSection, TranslationKey> = {
  "通信原理": "guide.tab.principles",
  "授权实验": "guide.tab.experiment",
  "当前状态": "guide.tab.status",
  "调用回放": "guide.tab.replay",
  "网络配置": "guide.tab.network",
};

interface Props {
  initialSection: GuideSection;
  replayId?: string;
  snapshot: HubSnapshot;
  onCopy: (text: string, label: string) => void;
  onOpenExternal: (url: string) => void;
  onDetectTailscale: () => Promise<void>;
  onToggleFunnel: () => Promise<void>;
  onProbePublic: () => Promise<PublicProbeResult>;
  onCreatePairing: () => Promise<void>;
  onTestPopup: (scenario?: "read" | "write" | "command" | "mcp_bridge") => Promise<void>;
  onGoTab: (tab: AppTabId) => void;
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

export const GuideView: React.FC<Props> = ({
  initialSection,
  replayId,
  snapshot,
  onCopy,
  onOpenExternal,
  onDetectTailscale,
  onToggleFunnel,
  onProbePublic,
  onCreatePairing,
  onTestPopup,
  onGoTab,
  funnelBusy,
}) => {
  const { t, locale } = useI18n();
  const [section, setSection] = useState(initialSection);
  const [detecting, setDetecting] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<PublicProbeResult | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (!snapshot.activePairing) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [snapshot.activePairing]);

  const ts = snapshot.tailscale;
  const pairingSecondsLeft = snapshot.activePairing
    ? Math.max(0, Math.ceil((snapshot.activePairing.expiresAt - now) / 1000))
    : 0;

  const sampleProjectPath = snapshot.projects[0]?.rootPath ?? "C:\\Projects\\my-app";
  const samplePrompt = t("guide.test.samplePrompt", { path: sampleProjectPath });

  const cloudflaredCmd = `cloudflared tunnel --url http://${snapshot.host}:${snapshot.port}`;
  const caddySnippet = `your-domain.example.com {\n  reverse_proxy ${snapshot.host}:${snapshot.port}\n}`;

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
      setProbeResult(await onProbePublic());
    } finally {
      setProbing(false);
    }
  };

  const stepCliOk = Boolean(ts?.cliInstalled && ts?.online);
  const stepDnsHttpsOk = Boolean(ts?.dnsName && ts?.hasHttpsCap);
  const stepFunnelAclOk = Boolean(ts?.hasFunnelCap);
  const stepChannelOk =
    snapshot.config.domainMode === "custom" ? Boolean(snapshot.publicBaseUrl) : Boolean(ts?.funnelOn443);
  const isPaired = snapshot.tokenCount > 0 || snapshot.refreshTokenCount > 0;
  const agentSetupPrompt = buildAgentSetupPrompt(snapshot, locale);

  return (
    <>
      <div className="learn-header">
        <h1 className="page-title">{t("guide.title")}</h1>
        <button className="btn btn-sm" onClick={() => onGoTab("dashboard")}>
          {t("guide.backToDashboard")}
        </button>
      </div>
      <nav className="learn-tabs" aria-label={t("guide.tabsAria")}>
        {GUIDE_SECTIONS.map((name) => (
          <button key={name} aria-pressed={section === name} onClick={() => setSection(name)}>
            {t(GUIDE_SECTION_KEYS[name])}
          </button>
        ))}
      </nav>
      {(section === "通信原理" || section === "授权实验") && (
        <Lesson key={section} experiment={section === "授权实验"} />
      )}
      {section === "调用回放" && (
        <ReplayBrowser
          snapshot={snapshot}
          initialId={replayId}
          onGuide={() => setSection("通信原理")}
        />
      )}
      {section === "当前状态" && (
        <CommunicationGuidePanel
          snapshot={snapshot}
          onGoTab={onGoTab}
          onProbePublic={onProbePublic}
          onCreatePairing={onCreatePairing}
          onTestPopup={onTestPopup}
          onOpenExternal={onOpenExternal}
          onCopy={onCopy}
        />
      )}
      {section === "网络配置" && (
        <>
          <div className="card agent-prompt-card">
            <div className="card-header">
              <h2 className="card-title">
                <Bot size={16} /> {t("guide.agent.title")}
              </h2>
              <span className="pill pill-blue">{t("guide.agent.badge")}</span>
            </div>

            <p className="guide-lead">
              {t("guide.agent.leadPrefix")}
              <strong>Claude Code / Codex / Antigravity / Cursor / OpenCode</strong>
              {t("guide.agent.leadSuffix")}
            </p>

            <div className="toolbar" style={{ marginTop: 12 }}>
              <button
                className="btn btn-primary"
                onClick={() => onCopy(agentSetupPrompt, t("guide.agent.copyLabel"))}
              >
                <Copy size={14} /> {t("guide.agent.copyBtn")}
              </button>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                {t("guide.agent.autoHintPrefix")}
                <code>
                  {snapshot.host}:{snapshot.port}
                </code>
                {t("guide.agent.autoHintSuffix")}
              </span>
            </div>

            <details className="guide-details">
              <summary>{t("guide.agent.detailsSummary", { count: agentSetupPrompt.length })}</summary>
              <div className="guide-details-body">
                <div className="code-block-wrap">
                  <pre className="code-block">{agentSetupPrompt}</pre>
                  <button
                    className="btn btn-sm"
                    onClick={() => onCopy(agentSetupPrompt, t("guide.agent.copyLabel"))}
                  >
                    <Copy size={13} /> {t("guide.agent.copyShort")}
                  </button>
                </div>
              </div>
            </details>
          </div>

          <div className="card">
            <div className="card-header">
              <h2 className="card-title">
                <Network size={16} /> {t("guide.net.title")}
              </h2>
              <span className="pill pill-blue">{t("guide.net.badge")}</span>
            </div>

            <p className="guide-lead">
              {t("guide.net.lead1")}
              <code>gemini.google.com</code>
              {t("guide.net.lead2")}
              <strong>{t("guide.net.leadStrong")}</strong> <code>http://127.0.0.1</code>
              {locale === "zh-CN" ? "、" : ", "}
              {t("guide.net.lead3")}
            </p>

            <div className="grid-2" style={{ marginTop: 12 }}>
              <div className="guide-option-card recommended">
                <div className="guide-option-head">
                  <strong>{t("guide.net.planATitle")}</strong>
                  <span className="pill pill-emerald">{t("guide.net.planABadge")}</span>
                </div>
                <ul className="guide-bullets">
                  <li>{t("guide.net.planA1")}</li>
                  <li>
                    {t("guide.net.planA2a")}
                    <code>*.ts.net</code>
                    {t("guide.net.planA2b")}
                  </li>
                  <li>
                    {t("guide.net.planA3a")}
                    <code>*.ts.net</code>
                    {t("guide.net.planA3b")}
                  </li>
                </ul>
              </div>

              <div className="guide-option-card">
                <div className="guide-option-head">
                  <strong>{t("guide.net.planBTitle")}</strong>
                  <span className="pill pill-muted">Cloudflare Tunnel / Caddy / Nginx</span>
                </div>
                <ul className="guide-bullets">
                  <li>{t("guide.net.planB1")}</li>
                  <li>
                    {t("guide.net.planB2")}
                    <code>
                      http://{snapshot.host}:{snapshot.port}
                    </code>
                    {locale === "zh-CN" ? "。" : "."}
                  </li>
                  <li>{t("guide.net.planB3")}</li>
                </ul>
              </div>
            </div>

            <div className="inline-notice" style={{ marginTop: 12 }}>
              <strong>{t("guide.net.timeoutNoticePrefix")}</strong>
              {t("guide.net.timeoutNotice1")}
              <strong>{t("guide.net.timeoutNotice2")}</strong>
              {t("guide.net.timeoutNotice3")}
              <strong>
                {t("guide.net.timeoutNotice4", { seconds: snapshot.config.approvalTimeoutSeconds })}
              </strong>
              {t("guide.net.timeoutNotice5")}
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <h2 className="card-title">
                <Globe size={16} /> {t("guide.tunnel.title")}
              </h2>
              <span className={`pill ${stepChannelOk ? "pill-emerald" : "pill-amber"}`}>
                {stepChannelOk ? t("guide.tunnel.ready") : t("guide.tunnel.pending")}
              </span>
            </div>

            <div className="guide-steps">
              <div className={`guide-step ${stepCliOk ? "done" : ""}`}>
                <div className="guide-step-icon">
                  {stepCliOk ? <CheckCircle2 size={16} /> : <Circle size={16} />}
                </div>
                <div className="guide-step-body">
                  <div className="guide-step-title">{t("guide.tunnel.a1Title")}</div>
                  <div className="guide-step-desc">{t("guide.tunnel.a1Desc")}</div>
                </div>
                <button
                  className="btn btn-sm"
                  onClick={() => onOpenExternal("https://tailscale.com/download")}
                >
                  <ExternalLink size={13} /> {t("guide.tunnel.downloadTs")}
                </button>
              </div>

              <div className={`guide-step ${stepDnsHttpsOk ? "done" : ""}`}>
                <div className="guide-step-icon">
                  {stepDnsHttpsOk ? <CheckCircle2 size={16} /> : <Circle size={16} />}
                </div>
                <div className="guide-step-body">
                  <div className="guide-step-title">{t("guide.tunnel.a2Title")}</div>
                  <div className="guide-step-desc">
                    {t("guide.tunnel.a2Desc1")}
                    <strong>DNS</strong>
                    {t("guide.tunnel.a2Desc2")}
                    <strong>MagicDNS</strong>
                    {t("guide.tunnel.a2Desc3")}
                    <strong>HTTPS Certificates</strong>
                    {t("guide.tunnel.a2Desc4")}
                    <code>*.ts.net</code>
                    {t("guide.tunnel.a2Desc5")}
                  </div>
                </div>
                <button
                  className="btn btn-sm"
                  onClick={() => onOpenExternal("https://login.tailscale.com/admin/dns")}
                >
                  <ExternalLink size={13} /> {t("guide.tunnel.openDns")}
                </button>
              </div>

              <div className={`guide-step ${stepFunnelAclOk ? "done" : ""}`}>
                <div className="guide-step-icon">
                  {stepFunnelAclOk ? <CheckCircle2 size={16} /> : <Circle size={16} />}
                </div>
                <div className="guide-step-body">
                  <div className="guide-step-title">{t("guide.tunnel.a3Title")}</div>
                  <div className="guide-step-desc">
                    {t("guide.tunnel.a3Desc1")}
                    <strong>Access Controls</strong>
                    {t("guide.tunnel.a3Desc2")}
                    <code>nodeAttrs</code>
                    {t("guide.tunnel.a3Desc3")}
                    <code>&quot;funnel&quot;</code>
                    {t("guide.tunnel.a3Desc4")}
                  </div>
                  <div className="code-block-wrap">
                    <pre className="code-block">{TAILSCALE_ACL_SNIPPET}</pre>
                    <button
                      className="btn btn-sm"
                      onClick={() => onCopy(TAILSCALE_ACL_SNIPPET, t("guide.tunnel.copyAclLabel"))}
                    >
                      <Copy size={13} /> {t("guide.tunnel.copyAcl")}
                    </button>
                  </div>
                </div>
                <button
                  className="btn btn-sm"
                  onClick={() => onOpenExternal("https://login.tailscale.com/admin/acls")}
                >
                  <ExternalLink size={13} /> {t("guide.tunnel.openAcl")}
                </button>
              </div>

              <div className={`guide-step ${stepChannelOk ? "done" : ""}`}>
                <div className="guide-step-icon">
                  {stepChannelOk ? <CheckCircle2 size={16} /> : <Circle size={16} />}
                </div>
                <div className="guide-step-body">
                  <div className="guide-step-title">{t("guide.tunnel.a4Title")}</div>
                  <div className="guide-step-desc">{t("guide.tunnel.a4Desc")}</div>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button
                    className="btn btn-sm"
                    disabled={detecting}
                    onClick={() => void handleDetect()}
                  >
                    <RefreshCw size={13} />{" "}
                    {detecting ? t("guide.tunnel.detecting") : t("guide.tunnel.detect")}
                  </button>
                  <button
                    className={`btn btn-sm ${snapshot.funnel.funnelOn443 ? "" : "btn-primary"}`}
                    disabled={funnelBusy}
                    onClick={() => void onToggleFunnel()}
                  >
                    <Radio size={13} />{" "}
                    {snapshot.funnel.funnelOn443
                      ? t("guide.tunnel.funnelOff")
                      : t("guide.tunnel.funnelOn")}
                  </button>
                  <button
                    className="btn btn-sm"
                    disabled={probing}
                    onClick={() => void handleProbe()}
                  >
                    <Stethoscope size={13} />{" "}
                    {probing ? t("guide.tunnel.probing") : t("guide.tunnel.probe")}
                  </button>
                </div>
              </div>
            </div>

            {probeResult && (
              <div
                className={`inline-notice ${probeResult.ok ? "inline-notice-emerald" : "inline-notice-rose"}`}
                style={{ marginTop: 10 }}
              >
                {probeResult.ok
                  ? t("guide.tunnel.probeOk", {
                      url: probeResult.url,
                      ms: probeResult.latencyMs,
                    })
                  : t("guide.tunnel.probeFail", {
                      error: probeResult.error ?? t("guide.tunnel.unknownError"),
                    })}
              </div>
            )}

            <details className="guide-details">
              <summary>{t("guide.tunnel.planBSummary")}</summary>
              <div className="guide-details-body">
                <div className="code-block-wrap">
                  <pre className="code-block">{`${t("guide.tunnel.cfComment")}\n${cloudflaredCmd}`}</pre>
                  <button
                    className="btn btn-sm"
                    onClick={() => onCopy(cloudflaredCmd, t("guide.tunnel.copyCmdLabel"))}
                  >
                    <Copy size={13} /> {t("guide.tunnel.copyCmd")}
                  </button>
                </div>
                <div className="code-block-wrap">
                  <pre className="code-block">{`${t("guide.tunnel.caddyComment")}\n${caddySnippet}`}</pre>
                  <button
                    className="btn btn-sm"
                    onClick={() => onCopy(caddySnippet, t("guide.tunnel.copyCfgLabel"))}
                  >
                    <Copy size={13} /> {t("guide.tunnel.copyCfg")}
                  </button>
                </div>
                <div>
                  <button className="btn btn-sm" onClick={() => onGoTab("dashboard")}>
                    {t("guide.tunnel.goCustom")}
                  </button>
                </div>
              </div>
            </details>
          </div>

          <div className="card">
            <div className="card-header">
              <h2 className="card-title">
                <KeyRound size={16} /> {t("guide.pair.title")}
              </h2>
              <span className={`pill ${isPaired ? "pill-emerald" : "pill-blue"}`}>
                {snapshot.tokenCount > 0
                  ? t("guide.pair.activeTokens", { count: snapshot.tokenCount })
                  : snapshot.refreshTokenCount > 0
                    ? t("guide.pair.refreshTokens", { count: snapshot.refreshTokenCount })
                    : t("guide.pair.unpaired")}
              </span>
            </div>

            <ol className="guide-ordered">
              <li>
                {t("guide.pair.step1a")}
                <strong>gemini.google.com</strong>
                {t("guide.pair.step1b")}
                <strong>Settings</strong> → <strong>Connected Apps</strong> →{" "}
                <strong>Custom apps</strong> → <strong>Add a custom app</strong>
                {locale === "zh-CN" ? "。" : "."}
              </li>
              <li>
                {t("guide.pair.step2")}
                <div className="url-bar" style={{ marginTop: 8 }}>
                  <span className="url-bar-text" title={snapshot.mcpUrl}>
                    {snapshot.mcpUrl}
                  </span>
                  {!snapshot.publicBaseUrl && (
                    <span className="pill pill-amber">{t("guide.pair.localOnly")}</span>
                  )}
                  <button
                    className="btn btn-sm url-bar-copy"
                    onClick={() => onCopy(snapshot.mcpUrl, t("guide.pair.copyMcpLabel"))}
                  >
                    <Copy size={13} /> {t("guide.pair.copyMcp")}
                  </button>
                </div>
              </li>
              <li>{t("guide.pair.step3")}</li>
              <li>{t("guide.pair.step4")}</li>
            </ol>

            <div className="toolbar" style={{ marginTop: 12 }}>
              {snapshot.activePairing && pairingSecondsLeft > 0 ? (
                <div className="code-banner" style={{ width: "100%" }}>
                  <div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 4 }}>
                      {t("guide.pair.codeLabel", { seconds: pairingSecondsLeft })}
                    </div>
                    <div className="pairing-code">{snapshot.activePairing.code}</div>
                  </div>
                  <button
                    className="btn btn-primary btn-sm"
                    onClick={() => onCopy(snapshot.activePairing!.code, t("guide.pair.copyCodeLabel"))}
                  >
                    <Copy size={14} /> {t("guide.pair.copyCode")}
                  </button>
                </div>
              ) : (
                <button className="btn btn-primary" onClick={() => void onCreatePairing()}>
                  <KeyRound size={15} />{" "}
                  {t("guide.pair.openWindow", { minutes: snapshot.config.pairingTtlMinutes })}
                </button>
              )}

              <button className="btn" onClick={() => onOpenExternal("https://gemini.google.com")}>
                <ExternalLink size={14} /> {t("guide.pair.openGemini")}
              </button>
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <h2 className="card-title">
                <Terminal size={16} /> {t("guide.test.title")}
              </h2>
              <span className="pill pill-muted">{t("guide.test.badge")}</span>
            </div>

            <p className="guide-lead">{t("guide.test.lead")}</p>

            <div className="code-block-wrap" style={{ marginTop: 10 }}>
              <pre className="code-block">{samplePrompt}</pre>
              <button
                className="btn btn-sm"
                onClick={() => onCopy(samplePrompt, t("guide.test.copyPromptLabel"))}
              >
                <Copy size={13} /> {t("guide.test.copyPrompt")}
              </button>
            </div>

            <div className="toolbar" style={{ marginTop: 12 }}>
              <button className="btn btn-sm" onClick={() => void onTestPopup()}>
                <BellRing size={14} /> {t("guide.test.previewPopup")}
              </button>
              <button className="btn btn-sm" onClick={() => onGoTab("projects")}>
                <FolderPlus size={14} /> {t("guide.test.addProject")}
              </button>
              <button className="btn btn-sm" onClick={() => onGoTab("security")}>
                <ShieldCheck size={14} /> {t("guide.test.viewSecurity")}
              </button>
            </div>
          </div>
        </>
      )}
    </>
  );
};
