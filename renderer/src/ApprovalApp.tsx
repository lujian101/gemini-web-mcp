import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ApprovalUiPayload, ResolvedLocale } from "./types";
import {
  approvalChannelPoints,
  buildApprovalPromptView,
  formatApprovalCountdownLabel,
  type ApprovalOperationType,
  type ApprovalOptionId,
  type ApprovalOptionView,
} from "../../src/core/approval-explanation";
import {
  APPROVAL_PREVIEW_SCENARIOS,
  buildApprovalPreviewRequest,
} from "../../src/core/approval-preview";
import { DEFAULT_RESOLVED_LOCALE, translate, type TranslationKey } from "../../src/core/i18n";

const BADGE_CLASSES: Record<ApprovalUiPayload["operationType"], string> = {
  read: "pill-blue",
  write: "pill-amber",
  command: "pill-rose",
  mcp_bridge: "pill-amber",
  desktop_control: "pill-rose",
  desktop_observe: "pill-blue",
};

const BADGE_KEYS: Record<ApprovalUiPayload["operationType"], TranslationKey> = {
  read: "approval.badge.read",
  write: "approval.badge.write",
  command: "approval.badge.command",
  mcp_bridge: "approval.badge.mcp_bridge",
  desktop_control: "approval.desktop.control.badge",
  desktop_observe: "approval.desktop.observe.badge",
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

function buttonVisualClass(option: ApprovalOptionView, totalAllowCount: number): string {
  if (option.id === "deny") return "approval-btn approval-btn-deny";
  if (option.id === "allow_session" || option.id === "allow_write_30m") {
    return "approval-btn approval-btn-primary";
  }
  if (option.id === "allow_once" && totalAllowCount === 1) {
    return "approval-btn approval-btn-allow";
  }
  if (option.id === "allow_forever") return "approval-btn approval-btn-forever";
  return "approval-btn approval-btn-secondary";
}

export const ApprovalApp: React.FC = () => {
  const [payload, setPayload] = useState<ApprovalUiPayload | null>(null);
  const [previewScenario, setPreviewScenario] = useState<ApprovalOperationType>("read");
  const [remaining, setRemaining] = useState(15);
  const [activeOptionId, setActiveOptionId] = useState<ApprovalOptionId | null>(null);
  const [locale, setLocale] = useState<ResolvedLocale>(DEFAULT_RESOLVED_LOCALE);

  const dragbarRef = useRef<HTMLDivElement | null>(null);
  const switcherRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const contentInnerRef = useRef<HTMLDivElement | null>(null);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const lastReportedHeightRef = useRef<{ requestId: string; height: number } | null>(null);

  const activePayload = useMemo<ApprovalUiPayload | null>(() => {
    if (!payload) return null;
    if (!payload.isTestPreview) return payload;
    const sampleRootPath =
      payload.grantRootPath ??
      (payload.operationType === "read" || payload.operationType === "command"
        ? payload.targetPath
        : undefined);
    const previewReq = buildApprovalPreviewRequest(previewScenario, {
      locale,
      timeoutSeconds: payload.timeoutSeconds,
      writeGrantMinutes: payload.writeGrantMinutes,
      sampleRootPath,
    });
    return {
      ...previewReq,
      requestId: payload.requestId,
      timeoutSeconds: payload.timeoutSeconds,
      allowForever: Boolean(previewReq.allowForever),
      allowWrite30m: Boolean(previewReq.allowWrite30m),
    };
  }, [payload, previewScenario, locale]);

  const view = useMemo(
    () => (activePayload ? buildApprovalPromptView(activePayload, locale) : null),
    [activePayload, locale]
  );

  useEffect(() => {
    let active = true;
    void window.geminiHub.getLocale().then((next) => {
      if (active) setLocale(next);
    });
    const offLocale = window.geminiHub.onLocale((next) => setLocale(next));
    const offPrompt = window.geminiHub.onApprovalPrompt((next) => {
      setPayload(next);
      setPreviewScenario(next.operationType);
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
  }, [payload?.requestId, previewScenario, view]);

  useEffect(() => {
    if (!payload || payload.isTestPreview) return;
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
  }, [payload?.requestId, payload?.isTestPreview]);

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

  const reportWindowHeight = useCallback(
    (force = false) => {
      if (!payload) return;
      const content = contentRef.current;
      const inner = contentInnerRef.current;
      const footer = footerRef.current;
      const dragbar = dragbarRef.current;
      if (!content || !inner || !footer || !dragbar) return;

      const style = window.getComputedStyle(content);
      const padTop = Number.parseFloat(style.paddingTop) || 0;
      const padBottom = Number.parseFloat(style.paddingBottom) || 0;
      const switcherHeight = switcherRef.current?.offsetHeight ?? 0;
      // 4px 顶部色条 + 2px 窗口上下边框 + 2px 防次像素取整出滚动条
      const desiredHeight = Math.ceil(
        4 + dragbar.offsetHeight + switcherHeight + padTop + inner.offsetHeight + padBottom + footer.offsetHeight + 4
      );
      const prev = lastReportedHeightRef.current;
      if (!force && prev && prev.requestId === payload.requestId && Math.abs(prev.height - desiredHeight) < 2) {
        return;
      }
      lastReportedHeightRef.current = { requestId: payload.requestId, height: desiredHeight };
      void window.geminiHub.resizeApprovalWindow?.(payload.requestId, desiredHeight);
    },
    [payload]
  );

  useLayoutEffect(() => {
    if (!activePayload) return;
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      reportWindowHeight(true);
      raf2 = window.requestAnimationFrame(() => {
        reportWindowHeight(false);
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [activePayload, locale, reportWindowHeight]);

  useEffect(() => {
    if (!activePayload) return;
    const inner = contentInnerRef.current;
    const footer = footerRef.current;
    if (!inner || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      reportWindowHeight(false);
    });
    observer.observe(inner);
    if (footer) observer.observe(footer);
    return () => observer.disconnect();
  }, [activePayload?.requestId, reportWindowHeight]);

  if (!activePayload || !view) {
    return (
      <div className="approval-shell" style={{ justifyContent: "center", alignItems: "center" }}>
        <span style={{ color: "var(--text-dim)", fontSize: 13 }}>{translate(locale, "approval.waiting")}</span>
      </div>
    );
  }

  const isPreview = Boolean(activePayload.isTestPreview);
  const badge = {
    label: badgeLabel(locale, activePayload.operationType),
    cls: BADGE_CLASSES[activePayload.operationType],
  };
  const progressPct = isPreview ? 100 : Math.max(0, Math.min(100, (remaining / view.timeoutSeconds) * 100));
  const actionLabel = activePayload.actionLabel;
  const detail = activePayload.detail;
  const denyOption = view.options.find((opt) => opt.id === "deny");
  const allowOptions = view.options.filter((opt) => opt.id !== "deny");
  const activeOption =
    view.options.find((opt) => opt.id === activeOptionId) ?? allowOptions[allowOptions.length - 1] ?? denyOption;

  return (
    <div className="approval-shell">
      <div className={`approval-accent ${activePayload.operationType}`} />
      <div className="approval-dragbar" ref={dragbarRef}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span className={`pill ${badge.cls}`}>{badge.label}</span>
          {isPreview && (
            <span className="pill pill-blue">{translate(locale, "approval.preview.badge")}</span>
          )}
          {activePayload.projectName && (
            <span className="pill pill-muted">
              {translate(locale, "approval.projectPill", { name: activePayload.projectName })}
            </span>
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

      {isPreview && (
        <div
          className="approval-preview-switcher"
          ref={switcherRef}
          role="tablist"
          aria-label={translate(locale, "approval.preview.switchLabel")}
        >
          <span className="approval-preview-switch-label">{translate(locale, "approval.preview.switchLabel")}</span>
          <div className="approval-preview-switch-tabs">
            {APPROVAL_PREVIEW_SCENARIOS.map((scenario) => (
              <button
                key={scenario}
                type="button"
                role="tab"
                aria-selected={previewScenario === scenario}
                className={`approval-preview-tab ${previewScenario === scenario ? "is-active" : ""}`}
                onClick={() => setPreviewScenario(scenario)}
              >
                {badgeLabel(locale, scenario)}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="approval-content" ref={contentRef}>
        <div className="approval-content-inner" ref={contentInnerRef}>
        <div>
          <div className="approval-action-title">{actionLabel}</div>
          <div className="mono-box approval-target-box">{activePayload.targetPath}</div>
        </div>

        {detail && <div className="approval-detail-box">{detail}</div>}

        {activePayload.commandPreview && (
          <div className="preview-box approval-preview-box" style={{ color: "#fda4af", fontWeight: 600 }}>
            $ {activePayload.commandPreview}
          </div>
        )}

        {activePayload.argsPreview && (
          <pre className="preview-box approval-preview-box approval-args-preview">{activePayload.argsPreview}</pre>
        )}

        {activePayload.diffPreview && (
          <div className="preview-box approval-preview-box">
            {activePayload.diffPreview.split("\n").map((line, i) => {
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

        <details
          key={`${activePayload.requestId}-${activePayload.operationType}`}
          className="approval-details"
          onToggle={() => {
            window.requestAnimationFrame(() => reportWindowHeight(false));
          }}
        >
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
      </div>

      <div className="approval-footer" ref={footerRef}>
        <div className="approval-countdown-row">
          <span>
            {isPreview
              ? translate(locale, "approval.preview.countdownLabel", { limit: view.timeoutSeconds })
              : formatApprovalCountdownLabel(remaining, view.timeoutSeconds, locale)}
          </span>
          <span className="approval-countdown-hint">
            {isPreview
              ? translate(locale, "approval.preview.countdownHint")
              : translate(locale, "approval.countdownHint")}
          </span>
        </div>
        <div className="countdown-track">
          <div
            className={`countdown-fill ${isPreview ? "is-preview" : ""}`}
            style={{ width: `${progressPct}%` }}
          />
        </div>

        {isPreview && activeOption && (
          <div className="approval-hover-hint" aria-live="polite">
            <span className="approval-hover-hint-tag">{activeOption.label}</span>
            <span className="approval-hover-hint-text">{activeOption.impact}</span>
          </div>
        )}

        <div className={`approval-action-bar ${allowOptions.length === 1 ? "is-binary" : ""}`}>
          {denyOption && (
            <button
              type="button"
              className={buttonVisualClass(denyOption, allowOptions.length)}
              onMouseEnter={() => setActiveOptionId(denyOption.id)}
              onFocus={() => setActiveOptionId(denyOption.id)}
              onClick={() => decide(denyOption.id)}
            >
              <span>{denyOption.label}</span>
              <kbd className="approval-kbd">Esc</kbd>
            </button>
          )}
          {allowOptions.map((option) => (
            <button
              key={option.id}
              type="button"
              className={buttonVisualClass(option, allowOptions.length)}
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
  );
};

export default ApprovalApp;
