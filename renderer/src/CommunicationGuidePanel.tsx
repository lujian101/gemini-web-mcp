import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Cloud, Globe, Monitor, Fingerprint, Shield, BellRing, Wrench, CornerUpLeft,
  Copy,
  ExternalLink,
  Info,
  Network,
  RefreshCw,
} from "lucide-react";
import type { HubSnapshot, PublicProbeResult } from "./types";
import {
  buildCommunicationGuide,
  formatGuideTimestamp,
  type CommunicationGuideNode,
  type ConfirmationChannelInfo,
  type GuideNodeId,
  type GuideSettingsAction,
  type GuideStatusKind,
  type GuideTargetTab,
  type GuideTone,
} from "../../src/core/communication-guide";
import { useI18n } from "./i18n";
import type { TranslationKey } from "../../src/core/i18n";

export interface CommunicationGuidePanelProps {
  snapshot: HubSnapshot;
  onGoTab: (tab: GuideTargetTab) => void;
  onProbePublic: () => Promise<PublicProbeResult>;
  onTestPopup: () => Promise<void>;
  onCreatePairing: () => Promise<void>;
  onOpenExternal: (url: string) => void;
  onCopy?: (text: string, label: string) => void;
}

type NoticeTone = "info" | "ok" | "warn" | "danger";

const STATUS_KIND_KEYS: Record<GuideStatusKind, TranslationKey> = {
  current: "commGuide.statusKind.current",
  schematic: "commGuide.statusKind.schematic",
  unknown: "commGuide.statusKind.unknown",
};

const CHANNEL_CATEGORY_KEYS: Record<ConfirmationChannelInfo["id"], TranslationKey> = {
  pairing_page: "commGuide.channels.pairing_page",
  gemini_web: "commGuide.channels.gemini_web",
  desktop_popup: "commGuide.channels.desktop_popup",
};

const NODE_SHORT_KEYS: Record<GuideNodeId, TranslationKey> = {
  web: "commGuide.node.web",
  https: "commGuide.node.https",
  loopback: "commGuide.node.loopback",
  auth: "commGuide.node.auth",
  policy: "commGuide.node.policy",
  approval: "commGuide.node.approval",
  execute: "commGuide.node.execute",
  respond: "commGuide.node.respond",
};

function tonePillClass(tone: GuideTone): string {
  switch (tone) {
    case "ok":
      return "pill-emerald";
    case "warn":
      return "pill-amber";
    case "danger":
      return "pill-rose";
    case "unknown":
      return "pill-blue";
    case "muted":
    default:
      return "pill-muted";
  }
}

function statusKindPillClass(kind: GuideStatusKind): string {
  switch (kind) {
    case "current":
      return "pill-emerald";
    case "schematic":
      return "pill-muted";
    case "unknown":
      return "pill-blue";
  }
}

function channelManagerBadgeClass(kind: ConfirmationChannelInfo["managedByKind"]): string {
  switch (kind) {
    case "local_service":
      return "is-service";
    case "google":
      return "is-google";
    case "local_desktop":
      return "is-desktop";
  }
}

function noticeClassName(tone: NoticeTone): string {
  switch (tone) {
    case "ok":
      return "inline-notice inline-notice-emerald";
    case "warn":
      return "inline-notice inline-notice-amber";
    case "danger":
      return "inline-notice inline-notice-rose";
    case "info":
    default:
      return "inline-notice";
  }
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err);
}

/**
 * 通信流程图与状态说明面板：挂载于「学习与指南」首屏核心位置。
 * 所有节点三态与观测时间均从 HubSnapshot 经纯函数 buildCommunicationGuide 映射。
 */
export const CommunicationGuidePanel: React.FC<CommunicationGuidePanelProps> = ({
  snapshot,
  onGoTab,
  onProbePublic,
  onTestPopup,
  onCreatePairing,
  onOpenExternal,
  onCopy,
}) => {
  const { t, locale } = useI18n();
  const [selectedNodeId, setSelectedNodeId] = useState<GuideNodeId>("https");
  const [probing, setProbing] = useState(false);
  const [commandBusy, setCommandBusy] = useState<"test_popup" | "create_pairing" | null>(null);
  const [notice, setNotice] = useState<{ tone: NoticeTone; text: string } | null>(null);

  const fallbackBaseRef = useRef<number | null>(null);
  if (fallbackBaseRef.current === null) {
    fallbackBaseRef.current = snapshot.authConnections?.observedAt ?? snapshot.lastPublicProbe?.observedAt ?? 0;
  }
  const snapshotGeneratedAt = snapshot.generatedAt ?? fallbackBaseRef.current;

  const [countdownNow, setCountdownNow] = useState<number>(() => snapshotGeneratedAt);
  useEffect(() => {
    if (!snapshot.activePairing) return;
    const timer = setInterval(() => setCountdownNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [snapshot.activePairing]);

  const model = useMemo(
    () =>
      buildCommunicationGuide(
        {
          generatedAt: snapshotGeneratedAt,
          now: countdownNow,
          host: snapshot.host,
          port: snapshot.port,
          paused: snapshot.paused,
          publicBaseUrl: snapshot.publicBaseUrl,
          mcpUrl: snapshot.mcpUrl,
          domainMode: snapshot.config.domainMode,
          funnel: snapshot.funnel,
          tailscale: snapshot.tailscale,
          lastPublicProbe: snapshot.lastPublicProbe ?? null,
          tokenCount: snapshot.tokenCount,
          refreshTokenCount: snapshot.refreshTokenCount,
          clientCount: snapshot.clientCount,
          pairingActive: snapshot.pairingActive,
          activePairing: snapshot.activePairing,
          approvalTimeoutSeconds: snapshot.config.approvalTimeoutSeconds,
          writeGrantMinutes: snapshot.config.writeGrantMinutes,
          pairingTtlMinutes: snapshot.config.pairingTtlMinutes,
          recordPayloadPreview: snapshot.config.recordPayloadPreview,
          customRedlinesCount: snapshot.customRedlines.length,
          timedWriteGrantCount: (snapshot.timedWriteGrants ?? []).length,
          projectSessionReadGrantCount: snapshot.sessionProjectReadGrantCount ?? 0,
          directoryGrantCount: snapshot.directoryGrants.length,
          mcpBridges: snapshot.mcpBridges,
          projects: snapshot.projects,
        },
        locale
      ),
    [snapshot, snapshotGeneratedAt, countdownNow, locale]
  );

  const selectedNode: CommunicationGuideNode =
    model.nodes.find((n) => n.id === selectedNodeId) ?? model.nodes[1];

  const handleProbePublic = async (): Promise<void> => {
    if (probing) return;
    setProbing(true);
    try {
      const res = await onProbePublic();
      if (res.ok) {
        setNotice({
          tone: "ok",
          text: t("commGuide.notice.probeOk", {
            url: res.url,
            status: res.status ?? 200,
            ms: res.latencyMs,
          }),
        });
      } else {
        setNotice({
          tone: "danger",
          text: t("commGuide.notice.probeFail", {
            url: res.url || t("commGuide.notice.probeFailUrlFallback"),
            statusText:
              res.status !== undefined
                ? t("commGuide.notice.probeFailStatus", { status: res.status })
                : "",
            error: res.error ?? t("commGuide.notice.probeFailNoError"),
          }),
        });
      }
    } catch (err) {
      setNotice({
        tone: "danger",
        text: t("commGuide.notice.probeError", { error: errorMessageOf(err) }),
      });
    } finally {
      setProbing(false);
    }
  };

  const handleCommand = async (command: "probe_public" | "test_popup" | "create_pairing"): Promise<void> => {
    if (command === "probe_public") {
      await handleProbePublic();
      return;
    }
    if (command === "test_popup") {
      if (commandBusy) return;
      setCommandBusy("test_popup");
      try {
        await onTestPopup();
        setNotice({
          tone: "info",
          text: t("commGuide.notice.popupDone"),
        });
      } catch (err) {
        setNotice({
          tone: "danger",
          text: t("commGuide.notice.popupError", { error: errorMessageOf(err) }),
        });
      } finally {
        setCommandBusy(null);
      }
      return;
    }
    if (commandBusy) return;
    setCommandBusy("create_pairing");
    try {
      await onCreatePairing();
      setNotice({
        tone: "info",
        text: t("commGuide.notice.pairingOpened", {
          minutes: snapshot.config.pairingTtlMinutes,
        }),
      });
    } catch (err) {
      setNotice({
        tone: "danger",
        text: t("commGuide.notice.pairingError", { error: errorMessageOf(err) }),
      });
    } finally {
      setCommandBusy(null);
    }
  };

  const handleSettingsAction = (action: GuideSettingsAction): void => {
    if (action.kind === "tab") {
      onGoTab(action.tab);
      if (action.tab === "guide") {
        const section = document.querySelector<HTMLDetailsElement>("#communication-schemes");
        if (section) {
          section.open = true;
          section.scrollIntoView({ block: "start" });
        }
      }
      return;
    }
    if (action.kind === "external") {
      onOpenExternal(action.url);
      return;
    }
    void handleCommand(action.command);
  };

  const isActionDisabled = (action: GuideSettingsAction): boolean => {
    if (action.kind !== "command") return false;
    if (action.command === "probe_public") return probing;
    return commandBusy !== null;
  };

  const actionLabel = (action: GuideSettingsAction): string => {
    if (action.kind === "command" && action.command === "probe_public" && probing) {
      return t("commGuide.probingBtn");
    }
    if (action.kind === "command" && action.command === "test_popup" && commandBusy === "test_popup") {
      return t("commGuide.testPopupBusy");
    }
    if (action.kind === "command" && action.command === "create_pairing" && commandBusy === "create_pairing") {
      return t("commGuide.createPairingBusy");
    }
    return action.label;
  };

  const renderActionButton = (action: GuideSettingsAction, key: string) => (
    <button
      key={key}
      type="button"
      className={`btn btn-sm ${action.kind === "command" && action.command === "probe_public" ? "btn-primary" : ""}`}
      disabled={isActionDisabled(action)}
      onClick={() => handleSettingsAction(action)}
    >
      {action.kind === "external" && <ExternalLink size={13} />}
      {action.kind === "command" && action.command === "probe_public" && (
        <RefreshCw size={13} className={probing ? "spin" : undefined} />
      )}
      {actionLabel(action)}
    </button>
  );

  const lastProbe = snapshot.lastPublicProbe ?? null;
  const lastProbeIsOldOrigin = (() => {
    if (!lastProbe || !snapshot.publicBaseUrl) return false;
    try {
      return new URL(lastProbe.url).origin !== new URL(snapshot.publicBaseUrl).origin;
    } catch {
      return true;
    }
  })();

  const nodeIcons = {
    web: Cloud,
    https: Globe,
    loopback: Monitor,
    auth: Fingerprint,
    policy: Shield,
    approval: BellRing,
    execute: Wrench,
    respond: CornerUpLeft,
  } as const;

  const openParen = locale === "zh-CN" ? "（" : " (";
  const closeParen = locale === "zh-CN" ? "）" : ")";

  return (
    <section
      className="card communication-guide-card"
      id="communication-guide"
      data-testid="communication-guide-panel"
    >
      <div className="card-header">
        <h2 className="card-title">
          <Network size={16} /> {t("commGuide.title")}
        </h2>
        <div className="comm-guide-legend" aria-label={t("commGuide.legendAria")}>
          <span
            className={`pill ${statusKindPillClass("current")}`}
            title={t("commGuide.legend.currentTitle")}
          >
            {t("commGuide.legend.current")}
          </span>
          <span
            className={`pill ${statusKindPillClass("schematic")}`}
            title={t("commGuide.legend.schematicTitle")}
          >
            {t("commGuide.legend.schematic")}
          </span>
          <span
            className={`pill ${statusKindPillClass("unknown")}`}
            title={t("commGuide.legend.unknownTitle")}
          >
            {t("commGuide.legend.unknown")}
          </span>
        </div>
      </div>

      <div className="comm-observe-bar">
        <div className="comm-observe-meta">
          <div>
            <strong>{t("commGuide.currentEntry")}</strong>
            <code className="comm-url-code">
              {snapshot.publicBaseUrl ?? t("commGuide.unconfigured")}
            </code>
          </div>
          <div data-testid="comm-last-probe-summary">
            <strong>{t("commGuide.lastProbe")}</strong>
            {lastProbe ? (
              <>
                {formatGuideTimestamp(lastProbe.observedAt, locale)}
                {openParen}
                {lastProbe.ok ? t("commGuide.probePassed") : t("commGuide.probeFailed")}
                {lastProbeIsOldOrigin ? t("commGuide.oldOriginSuffix") : ""}
                {closeParen}
              </>
            ) : (
              t("commGuide.notProbedYet")
            )}
          </div>
          <div>{t("commGuide.memoryHint")}</div>
        </div>
        <div className="comm-top-actions">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={probing}
            onClick={() => void handleProbePublic()}
            data-testid="comm-probe-public-btn"
          >
            <RefreshCw size={14} className={probing ? "spin" : undefined} />
            {probing ? t("commGuide.probingBtn") : t("commGuide.probeBtn")}
          </button>
          {onCopy && snapshot.publicBaseUrl && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onCopy(snapshot.mcpUrl, t("commGuide.copyMcpLabel"))}
            >
              <Copy size={13} /> {t("commGuide.copyMcp")}
            </button>
          )}
        </div>
      </div>

      {notice && (
        <div className={noticeClassName(notice.tone)} role="status" data-testid="comm-action-notice">
          <div className="comm-notice-row">
            <span>{notice.text}</span>
            <button
              type="button"
              className="btn btn-sm comm-notice-close"
              aria-label={t("commGuide.dismissNoticeAria")}
              onClick={() => setNotice(null)}
            >
              {t("commGuide.dismissNotice")}
            </button>
          </div>
        </div>
      )}

      <div className="learn-live learn-paper">
        {model.nodes.map((node) => {
          const Icon = nodeIcons[node.id];
          return (
            <button
              type="button"
              key={node.id}
              data-node-id={node.id}
              data-status-kind={node.statusKind}
              aria-pressed={selectedNodeId === node.id}
              onClick={() => setSelectedNodeId(node.id)}
            >
              <strong>
                <Icon size={16} />
                {t(NODE_SHORT_KEYS[node.id])}
              </strong>
              <span className={`pill ${tonePillClass(node.tone)}`} data-testid={`comm-badge-${node.id}`}>
                {node.statusBadge}
              </span>
            </button>
          );
        })}
      </div>

      <div
        className="comm-detail-card"
        id="communication-node-detail"
        data-testid="communication-node-detail"
        data-node-id={selectedNode.id}
        data-status-kind={selectedNode.statusKind}
      >
        <div className="comm-detail-header">
          <h3 className="comm-detail-title">
            <Info size={16} className="comm-detail-title-icon" />
            <span data-testid="comm-detail-title-text">{selectedNode.title}</span>
            <span className="comm-detail-kind-tag">
              {openParen}
              {t(STATUS_KIND_KEYS[selectedNode.statusKind])}
              {closeParen}
            </span>
          </h3>
          <span className={`pill ${tonePillClass(selectedNode.tone)} comm-detail-badge`}>
            {selectedNode.statusBadge}
          </span>
        </div>
        <div className="comm-detail-obs" data-testid="comm-detail-observed-at">
          {selectedNode.observedAt !== null
            ? t("commGuide.detail.observedAt", {
                time: formatGuideTimestamp(selectedNode.observedAt, locale),
              })
            : selectedNode.statusKind === "unknown"
              ? t("commGuide.detail.observedUnknown")
              : t("commGuide.detail.observedSchematic")}
        </div>

        <details key={selectedNode.id} className="learn-evidence">
          <summary>{t("commGuide.detail.expandEvidence")}</summary>
          <div className="comm-detail-section">
            <p>{selectedNode.plainExplanation}</p>
          </div>

          {selectedNode.currentFacts.length > 0 && (
            <div className="comm-detail-section">
              <h4>{t("commGuide.detail.currentFacts")}</h4>
              <ul className="comm-detail-list">
                {selectedNode.currentFacts.map((fact, i) => (
                  <li key={`fact-${i}`}>{fact}</li>
                ))}
              </ul>
            </div>
          )}

          {selectedNode.schematicNotes.length > 0 && (
            <div className="comm-detail-section">
              <h4>{t("commGuide.detail.schematicNotes")}</h4>
              <ul className="comm-detail-list">
                {selectedNode.schematicNotes.map((note, i) => (
                  <li key={`schematic-${i}`}>{note}</li>
                ))}
              </ul>
            </div>
          )}

          {selectedNode.unknownNotes.length > 0 && (
            <div className="comm-detail-section">
              <h4>{t("commGuide.detail.unknownNotes")}</h4>
              <div className="comm-unknown-box">
                <ul className="comm-detail-list">
                  {selectedNode.unknownNotes.map((note, i) => (
                    <li key={`unknown-${i}`}>{note}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </details>
        <div className="comm-detail-section">
          <h4>{t("commGuide.detail.actions")}</h4>
          <div className="comm-actions">
            {selectedNode.settingsActions.map((action, i) =>
              renderActionButton(action, `detail-action-${i}`)
            )}
          </div>
        </div>
      </div>

      <details id="communication-schemes" className="comm-section-anchor learn-evidence">
        <summary>
          <Info size={15} /> {t("commGuide.schemes.summary")}
          <span className="comm-subhead-note">
            {t("commGuide.schemes.currentMode", {
              mode:
                snapshot.config.domainMode === "custom"
                  ? t("commGuide.schemes.modeCustom")
                  : t("commGuide.schemes.modeTailscale"),
            })}
          </span>
        </summary>
        <div className="comm-schemes-grid">
          {model.schemes.map((scheme) => (
            <div
              key={scheme.id}
              className={`guide-option-card comm-scheme-card ${scheme.isActive ? "comm-scheme-active" : ""}`}
              data-scheme-id={scheme.id}
              data-active={scheme.isActive}
            >
              <div className="guide-option-head">
                <strong>{scheme.title}</strong>
                {scheme.isActive ? (
                  <span className="pill pill-emerald">{t("commGuide.schemes.active")}</span>
                ) : (
                  <span className="pill pill-muted">{t("commGuide.schemes.alt")}</span>
                )}
              </div>
              <div className="comm-kv">
                <strong>{t("commGuide.schemes.owner")}</strong>
                {scheme.tlsAndDomainOwner}
              </div>
              <div className="comm-kv">
                <strong>{t("commGuide.schemes.path")}</strong>
                <div className="mono-box comm-forward-path">{scheme.forwardingPath}</div>
              </div>
              <div className="comm-kv">
                <strong>{t("commGuide.schemes.req")}</strong>
                {scheme.localRequirement}
              </div>
              <div className="comm-kv">
                <strong>{t("commGuide.schemes.strengths")}</strong>
                <ul className="guide-bullets">
                  {scheme.strengths.map((item, i) => (
                    <li key={`strength-${i}`}>{item}</li>
                  ))}
                </ul>
              </div>
              <div className="comm-kv">
                <strong>{t("commGuide.schemes.limits")}</strong>
                <ul className="guide-bullets">
                  {scheme.limitations.map((item, i) => (
                    <li key={`limitation-${i}`}>{item}</li>
                  ))}
                </ul>
              </div>
              <div className="comm-kv">
                <strong>{t("commGuide.schemes.trouble")}</strong>
                <ul className="guide-bullets">
                  {scheme.troubleshooting.map((item, i) => (
                    <li key={`trouble-${i}`}>{item}</li>
                  ))}
                </ul>
              </div>
              <div className="comm-actions">
                {scheme.settingsActions.map((action, i) =>
                  renderActionButton(action, `scheme-action-${i}`)
                )}
              </div>
            </div>
          ))}
        </div>
      </details>

      <details id="communication-channels" className="comm-section-anchor learn-evidence">
        <summary>{t("commGuide.channels.summary")}</summary>
        <div className="comm-channels-grid">
          {model.channels.map((ch) => (
            <div
              key={ch.id}
              className="comm-channel-card"
              data-channel-id={ch.id}
              data-status-kind={ch.statusKind}
              data-testid={`channel-${ch.id}`}
            >
              <div className="comm-channel-cat">{t(CHANNEL_CATEGORY_KEYS[ch.id])}</div>
              <h4 className="comm-channel-title">{ch.title}</h4>
              <div className={`comm-manager-badge ${channelManagerBadgeClass(ch.managedByKind)}`}>
                {t("commGuide.channels.manager", { manager: ch.managerLabel })}
              </div>
              <div className={`comm-channel-status ${ch.statusKind === "unknown" ? "is-unknown" : ""}`}>
                <strong>
                  {t("commGuide.channels.status", {
                    kind: t(STATUS_KIND_KEYS[ch.statusKind]),
                  })}
                </strong>
                {ch.currentStatusText}
              </div>
              <div className="comm-channel-kv">
                <strong>{t("commGuide.channels.where")}</strong>
                {ch.whereItAppears}
              </div>
              <div className="comm-channel-kv">
                <strong>{t("commGuide.channels.decides")}</strong>
                {ch.whatItDecides}
              </div>
              <div className="comm-channel-kv">
                <strong>{t("commGuide.channels.cannot")}</strong>
                {ch.whatItCannotDo}
              </div>
              <div className="comm-channel-kv">
                <strong>{t("commGuide.channels.observe")}</strong>
                {ch.observabilityNote}
              </div>
              <div className="comm-channel-actions comm-actions">
                {ch.actions.map((action, i) =>
                  renderActionButton(action, `channel-action-${i}`)
                )}
              </div>
            </div>
          ))}
        </div>
        <div className="inline-notice comm-channel-summary" data-testid="comm-channel-summary">
          <strong>{t("commGuide.channels.summaryLabel")}</strong>
          {model.channelSummary}
        </div>
      </details>
    </section>
  );
};
