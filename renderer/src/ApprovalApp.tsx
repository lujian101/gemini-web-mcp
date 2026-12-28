import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { ApprovalUiPayload, ResolvedLocale } from "./types";
import {
  approvalChannelPoints,
  buildApprovalPromptView,
  formatApprovalCountdownLabel,
  type ApprovalOptionId,
  type ApprovalOptionView,
} from "../../src/core/approval-explanation";
import { DEFAULT_RESOLVED_LOCALE, translate, type TranslationKey } from "../../src/core/i18n";

const BADGE_CLASSES: Record<ApprovalUiPayload["operationType"], string> = {
  read: "pill-blue",
  write: "pill-amber",
  command: "pill-rose",
  mcp_bridge: "pill-amber",
};

const BADGE_KEYS: Record<ApprovalUiPayload["operationType"], TranslationKey> = {
  read: "approval.badge.read",
  write: "approval.badge.write",
  command: "approval.badge.command",
  mcp_bridge: "approval.badge.mcp_bridge",
};

function badgeLabel(locale: ResolvedLocale, operationType: ApprovalUiPayload["operationType"]): string {
  return translate(locale, BADGE_KEYS[operationType]);
}

function defaultHighlightedOption(options: ApprovalOptionView[]): ApprovalOptionId | null {
  const preferredOrder: ApprovalOptionId[] = [
    "allow_write_30m",
    "allow_session",
    "allow_forever",
    "allow_once",
    "deny",
  ];
  for (const id of preferredOrder) {
    if (options.some((item) => item.id === id)) return id;
  }
  return options[0]?.id ?? null;
}

function buttonVisualClass(option: ApprovalOptionView): string {
  if (option.id === "deny") return "approval-btn approval-btn-deny";
  if (option.tone === "amber") return "approval-btn approval-btn-amber";
  if (option.tone === "danger") return "approval-btn approval-btn-danger";
  if (option.tone === "primary") return "approval-btn approval-btn-primary";
  if (option.id === "allow_forever") return "approval-btn approval-btn-forever";
  return "approval-btn approval-btn-secondary";
}

export const ApprovalApp: React.FC = () => {
  const [payload, setPayload] = useState<ApprovalUiPayload | null>(null);
  const [remaining, setRemaining] = useState(15);
  const [activeOptionId, setActiveOptionId] = useState<ApprovalOptionId | null>(null);
  const [locale, setLocale] = useState<ResolvedLocale>(DEFAULT_RESOLVED_LOCALE);

  const view = useMemo(
    () => (payload ? buildApprovalPromptView(payload, locale) : null),
    [payload, locale]
  );

  useEffect(() => {
    let active = true;
    void window.geminiHub.getLocale().then((next) => {
      if (active) setLocale(next);
    });
    const offLocale = window.geminiHub.onLocale((next) => setLocale(next));
    const offPrompt = window.geminiHub.onApprovalPrompt((next) => {
      setPayload(next);
      setRemaining(next.timeoutSeconds);
      setActiveOptionId(null);
    });
    return () => {
      active = false;
      offLocale();
      offPrompt();
    };
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = translate(locale, "window.approvalTitle");
  }, [locale]);

  useEffect(() => {
    if (!view) return;
    setActiveOptionId(defaultHighlightedOption(view.options));
  }, [payload?.requestId, view]);

  useEffect(() => {
    if (!payload) return;
    const timer = setInterval(() => {
      setRemaining((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          void window.geminiHub.submitApprovalDecision(payload.requestId, "timeout");
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [payload?.requestId]);

  const decide = useCallback(
    (decision: string) => {
      if (!payload) return;
      const id = payload.requestId;
      setPayload(null);
      void window.geminiHub.submitApprovalDecision(id, decision);
    },
    [payload]
  );

  useEffect(() => {
    if (!payload) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        decide("deny");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [payload, decide]);

  if (!payload || !view) {
    return (
      <div className="approval-shell" style={{ justifyContent: "center", alignItems: "center" }}>
        <span style={{ color: "var(--text-dim)", fontSize: 13 }}>{translate(locale, "approval.waiting")}</span>
      </div>
    );
  }

  const badge = { label: badgeLabel(locale, payload.operationType), cls: BADGE_CLASSES[payload.operationType] };
  const progressPct = Math.max(0, Math.min(100, (remaining / view.timeoutSeconds) * 100));
  const actionLabel = payload.isTestPreview
    ? translate(locale, "approval.preview.actionLabel")
    : payload.actionLabel;
  const detail = payload.isTestPreview
    ? translate(locale, "approval.preview.detail")
    : payload.detail;
  const denyOption = view.options.find((opt) => opt.id === "deny");
  const allowOptions = view.options.filter((opt) => opt.id !== "deny");
  const activeOption =
    view.options.find((opt) => opt.id === activeOptionId) ?? allowOptions[allowOptions.length - 1] ?? denyOption;

  return (
    <div className="approval-shell">
      <div className={`approval-accent ${payload.operationType}`} />
      <div className="approval-dragbar">
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span className={`pill ${badge.cls}`}>{badge.label}</span>
          {payload.projectName && (
            <span className="pill pill-muted">{translate(locale, "approval.projectPill", { name: payload.projectName })}</span>
          )}
          {view.pairingTag && (
            <span className="pill pill-muted" title={translate(locale, "approval.pairingTitle")}>
              {view.pairingTag}
            </span>
          )}
        </div>
        <button className="approval-close" onClick={() => decide("deny")} title={translate(locale, "approval.closeTitle")}>
          ✕
        </button>
      </div>

      <div className="approval-content">
        <div>
          <div className="approval-action-title">{actionLabel}</div>
          <div className="mono-box approval-target-box">{payload.targetPath}</div>
        </div>

        {detail && <div className="approval-detail-box">{detail}</div>}

        {payload.commandPreview && (
          <div className="preview-box approval-preview-box" style={{ color: "#fda4af", fontWeight: 600 }}>
            $ {payload.commandPreview}
          </div>
        )}

        {payload.argsPreview && (
          <pre className="preview-box approval-preview-box approval-args-preview">{payload.argsPreview}</pre>
        )}

        {payload.diffPreview && (
          <div className="preview-box approval-preview-box">
            {payload.diffPreview.split("\n").map((line, i) => {
              const cls = line.startsWith("+")
                ? "diff-add"
                : line.startsWith("-")
                  ? "diff-del"
                  : line.startsWith("@@")
                    ? "diff-hunk"
                    : "";
              return (
                <div key={i} className={cls}>
                  {line}
                </div>
              );
            })}
          </div>
        )}

        <details className="approval-details">
          <summary className="approval-details-summary">
            {translate(locale, "approval.detailsSummary")}
          </summary>
          <div className="approval-details-body">
            <div className="approval-meta-grid">
              <div className="approval-meta-item">
                <span className="approval-meta-label">{translate(locale, "approval.meta.origin")}</span>
                <span>{view.originText}</span>
              </div>
              <div className="approval-meta-item">
                <span className="approval-meta-label">{translate(locale, "approval.meta.targetScope")}</span>
                <span>{view.targetScopeText}</span>
              </div>
              <div className="approval-meta-item">
                <span className="approval-meta-label">{translate(locale, "approval.meta.reason")}</span>
                <span>{view.reasonText}</span>
              </div>
            </div>

            <div className="approval-details-options">
              {view.options.map((option) => (
                <div key={option.id} className="approval-details-option-item">
                  <div className="approval-details-option-name">{option.label}</div>
                  <div className="approval-option-line">
                    <strong>{translate(locale, "approval.meta.impactLabel")}</strong>
                    {option.impact}
                  </div>
                  <div className="approval-option-line approval-option-validity">
                    <strong>{translate(locale, "approval.meta.validityLabel")}</strong>
                    {option.validity}
                  </div>
                </div>
              ))}
            </div>

            <div className="approval-countdown-note">{view.countdownText}</div>
            <div className="approval-channel-notes">
              {approvalChannelPoints(locale).map((point) => (
                <div key={point.label} className="approval-channel-line">
                  <strong>{point.label}{translate(locale, "approval.channelLineSuffix")}</strong>
                  {point.text}
                </div>
              ))}
            </div>
          </div>
        </details>
      </div>

      <div className="approval-footer">
        <div className="approval-countdown-row">
          <span>{formatApprovalCountdownLabel(remaining, view.timeoutSeconds, locale)}</span>
          <span className="approval-countdown-hint">{translate(locale, "approval.countdownHint")}</span>
        </div>
        <div className="countdown-track">
          <div className="countdown-fill" style={{ width: `${progressPct}%` }} />
        </div>

        {activeOption && (
          <div className="approval-hover-hint" aria-live="polite">
            <span className="approval-hover-hint-tag">{activeOption.label}</span>
            <span className="approval-hover-hint-text">{activeOption.impact}</span>
          </div>
        )}

        <div className="approval-action-bar">
          {denyOption && (
            <button
              type="button"
              className={buttonVisualClass(denyOption)}
              onMouseEnter={() => setActiveOptionId(denyOption.id)}
              onFocus={() => setActiveOptionId(denyOption.id)}
              onClick={() => decide(denyOption.id)}
            >
              <span>{denyOption.label}</span>
              <kbd className="approval-kbd">Esc</kbd>
            </button>
          )}
          <div className="approval-action-allow-group">
            {allowOptions.map((option) => (
              <button
                key={option.id}
                type="button"
                className={buttonVisualClass(option)}
                onMouseEnter={() => setActiveOptionId(option.id)}
                onFocus={() => setActiveOptionId(option.id)}
                onClick={() => decide(option.id)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

export default ApprovalApp;
