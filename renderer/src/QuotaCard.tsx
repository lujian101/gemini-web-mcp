import React, { useEffect, useState } from "react";
import {
  ClipboardPaste,
  ExternalLink,
  Gauge,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  X,
} from "lucide-react";
import type { GeminiQuotaSnapshot, GeminiQuotaWindow, GeminiQuotaWindowKind } from "./types";
import { useI18n } from "./i18n";
import type { TranslationKey } from "../../src/core/i18n";
import { formatQuotaError } from "./utils/localeMessages";

interface Props {
  quota: GeminiQuotaSnapshot | null;
  onOpenUsagePage: () => Promise<void>;
  onSaveCookie: (
    rawInput: string
  ) => Promise<{
    ok: boolean;
    error?: string;
    errorCode?: string | null;
    errorDetail?: string | null;
  }>;
  onReadClipboard: () => Promise<string>;
  onRefresh: () => Promise<void>;
  onLogout: () => Promise<void>;
  compact?: boolean;
  onExpandSidebar?: () => void;
}

interface FormError {
  key?: TranslationKey;
  errorCode?: string | null;
  errorDetail?: string | null;
  errorMessage?: string | null;
}

const WINDOW_LABEL_KEY: Record<GeminiQuotaWindowKind, TranslationKey> = {
  five_hour: "quota.window.fiveHour",
  weekly: "quota.window.weekly",
};

type QuotaT = (key: TranslationKey, vars?: Record<string, string | number>) => string;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDurationMs(ms: number, t: QuotaT): string {
  if (ms <= 0) return t("quota.reset.soon");
  const totalMin = Math.ceil(ms / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  let value = "";
  if (days > 0) {
    value = t("quota.reset.days", { days });
    if (hours > 0) value += ` ${t("quota.reset.hours", { hours })}`;
  } else if (hours > 0) {
    value = t("quota.reset.hours", { hours });
    if (mins > 0) value += ` ${t("quota.reset.minutes", { mins })}`;
  } else {
    value = t("quota.reset.minutesOnly", { mins });
  }
  return t("quota.reset.relativeFormat", { value });
}

const WEEKDAY_KEYS: readonly TranslationKey[] = [
  "quota.weekday.0",
  "quota.weekday.1",
  "quota.weekday.2",
  "quota.weekday.3",
  "quota.weekday.4",
  "quota.weekday.5",
  "quota.weekday.6",
];

function formatResetText(window: GeminiQuotaWindow | undefined, now: number, t: QuotaT): string {
  if (!window?.resetsAt) return t("quota.reset.unknown");
  const d = new Date(window.resetsAt);
  const relative = formatDurationMs(window.resetsAt - now, t);
  if (window.kind === "weekly") {
    const weekday = t(WEEKDAY_KEYS[d.getDay()] ?? "quota.weekday.0");
    return t("quota.reset.weeklyAt", { weekday, clock: formatClock(window.resetsAt), relative });
  }
  const today = new Date(now);
  const isTomorrow = d.toDateString() !== today.toDateString();
  const dayPrefix = isTomorrow ? t("quota.reset.dailyTomorrowPrefix") : "";
  return `${dayPrefix}${t("quota.reset.dailyAt", { clock: formatClock(window.resetsAt), relative })}`;
}

function meterTone(remainingPercent: number): "emerald" | "amber" | "rose" {
  if (remainingPercent > 30) return "emerald";
  if (remainingPercent >= 10) return "amber";
  return "rose";
}

export const QuotaCard: React.FC<Props> = ({
  quota,
  onOpenUsagePage,
  onSaveCookie,
  onReadClipboard,
  onRefresh,
  onLogout,
  compact = false,
  onExpandSidebar,
}) => {
  const { t, locale } = useI18n();
  const [busy, setBusy] = useState<"save" | "refresh" | "logout" | null>(null);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [showPasteForm, setShowPasteForm] = useState(false);
  const [cookieInput, setCookieInput] = useState("");
  const [formError, setFormError] = useState<FormError | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const formatFormError = (err: FormError): string =>
    err.key ? t(err.key) : formatQuotaError(err, locale, "quota.error.saveFailed");
  const quotaErrorText =
    quota && (quota.errorCode || quota.errorMessage)
      ? formatQuotaError(quota, locale, "quota.refreshFailed")
      : "";

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const status = quota?.status ?? "logged_out";
  const windows = quota?.windows ?? [];
  const hasWindows = windows.length > 0;
  const isLoggedOut = status === "logged_out";
  const isInitialLoading = status === "loading" && !hasWindows;

  if (compact) {
    const primaryWin = windows.find((w) => w.kind === "five_hour") ?? windows[0];
    const primaryPct = primaryWin?.remainingPercent ?? 0;
    const tone = meterTone(primaryPct);
    const summaryParts = hasWindows
      ? (["five_hour", "weekly"] as const)
          .map((kind) => {
            const win = windows.find((w) => w.kind === kind);
            return win ? `${t(WINDOW_LABEL_KEY[kind])} ${win.remainingPercent}%` : null;
          })
          .filter((item): item is string => Boolean(item))
      : [];
    const miniSummary = isInitialLoading
      ? t("quota.miniLoading")
      : isLoggedOut
        ? t("quota.miniLoggedOut")
        : hasWindows
          ? summaryParts.join(" · ")
          : t("quota.miniError");
    const miniTitle = t("quota.miniTitle", { summary: miniSummary });
    const miniToneClass =
      hasWindows && !isLoggedOut
        ? `quota-pct-${tone}`
        : status === "error" || status === "stale"
          ? "quota-hint-warn"
          : "";

    return (
      <button
        type="button"
        className={`quota-mini-btn${isLoggedOut ? " is-dim" : ""}`}
        title={miniTitle}
        aria-label={miniTitle}
        onClick={() => onExpandSidebar?.()}
      >
        {isInitialLoading ? (
          <Loader2 size={15} className="spin" />
        ) : (
          <Gauge size={15} className={miniToneClass} />
        )}
        <span className={`quota-mini-pct ${miniToneClass}`}>
          {hasWindows ? `${primaryPct}%` : "--"}
        </span>
        {hasWindows && (
          <span className="quota-mini-track" aria-hidden>
            <span
              className={`quota-mini-fill quota-fill-${tone}`}
              style={{ width: `${primaryPct}%` }}
            />
          </span>
        )}
      </button>
    );
  }

  const handleSave = async () => {
    if (!cookieInput.trim()) {
      setFormError({ key: "quota.error.empty" });
      return;
    }
    setBusy("save");
    setFormError(null);
    try {
      const res = await onSaveCookie(cookieInput.trim());
      if (res.ok) {
        setCookieInput("");
        setShowPasteForm(false);
      } else {
        setFormError({
          errorCode: res.errorCode,
          errorDetail: res.errorDetail,
          errorMessage: res.error,
        });
      }
    } catch (err) {
      setFormError({ errorDetail: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handlePasteFromClipboard = async () => {
    const text = await onReadClipboard();
    if (text.trim()) {
      setCookieInput(text.trim());
      setFormError(null);
    } else {
      setFormError({ key: "quota.error.clipboardEmpty" });
    }
  };

  if (showPasteForm) {
    return (
      <section className="quota-card quota-paste-card">
        <div className="quota-header">
          <span className="quota-title">
            <KeyRound size={13} /> {t("quota.pasteForm.title")}
          </span>
          <button
            type="button"
            className="quota-icon-btn"
            title={t("projects.collapse")}
            onClick={() => {
              setShowPasteForm(false);
              setFormError(null);
            }}
          >
            <X size={13} />
          </button>
        </div>
        <ol className="quota-guide">
          <li>
            {t("quota.guide.step1.a")}
            <strong>{t("quota.guide.step1.strong")}</strong>
            {t("quota.guide.step1.c")}
            <button type="button" className="quota-link-btn" onClick={() => void onOpenUsagePage()}>
              <ExternalLink size={11} /> {t("quota.guide.usagePage")}
            </button>{" "}
            {t("quota.guide.step1.d")}
          </li>
          <li>
            {t("quota.guide.step2.a")} <kbd>F12</kbd>
            {t("quota.guide.step2.b")} <code>batchexecute</code>
            {t("quota.guide.step2.c")} <code>usage</code>
            {t("quota.guide.step2.d")}
          </li>
          <li>
            {t("quota.guide.step3.a")}
            <strong>{t("quota.guide.step3.strong")}</strong>
            {t("quota.guide.step3.c")}
          </li>
        </ol>
        <textarea
          className="quota-textarea"
          rows={3}
          placeholder={t("quota.paste.placeholder")}
          value={cookieInput}
          onChange={(e) => setCookieInput(e.target.value)}
        />
        {formError && <div className="quota-form-error">{formatFormError(formError)}</div>}
        <div className="quota-btn-row">
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy !== null}
            onClick={() => void handlePasteFromClipboard()}
          >
            <ClipboardPaste size={12} /> {t("quota.paste.readClipboard")}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy !== null}
            onClick={() => void handleSave()}
          >
            {busy === "save" ? <Loader2 size={12} className="spin" /> : <KeyRound size={12} />}
            {t("quota.paste.save")}
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="quota-card">
      <div className="quota-header">
        <span className="quota-title">
          <Gauge size={13} /> {t("quota.title")}
        </span>
        <div className="quota-actions">
          {hasWindows && !isLoggedOut && (
            <button
              type="button"
              className="quota-icon-btn"
              title={t("quota.refreshTitle")}
              disabled={busy !== null}
              onClick={() => {
                setBusy("refresh");
                void onRefresh().finally(() => setBusy(null));
              }}
            >
              <RefreshCw size={12} className={busy === "refresh" || status === "loading" ? "spin" : undefined} />
            </button>
          )}
          <button
            type="button"
            className="quota-icon-btn"
            title={isLoggedOut ? t("quota.pasteTitle.loggedOut") : t("quota.pasteTitle.update")}
            onClick={() => {
              setFormError(null);
              setShowPasteForm(true);
            }}
          >
            <KeyRound size={12} />
          </button>
          {hasWindows && !isLoggedOut && (
            !confirmLogout ? (
              <button
                type="button"
                className="quota-icon-btn"
                title={t("quota.logoutTitle")}
                disabled={busy !== null}
                onClick={() => setConfirmLogout(true)}
              >
                <LogOut size={12} />
              </button>
            ) : (
              <button
                type="button"
                className="quota-confirm-btn"
                disabled={busy !== null}
                onClick={() => {
                  setBusy("logout");
                  void onLogout().finally(() => {
                    setBusy(null);
                    setConfirmLogout(false);
                  });
                }}
              >
                {t("quota.confirmLogout")}
              </button>
            )
          )}
        </div>
      </div>

      {isInitialLoading ? (
        <div className="quota-status-line">
          <Loader2 size={13} className="spin" /> {t("quota.loading")}
        </div>
      ) : hasWindows ? (
        <>
          <div className="quota-meters">
            {(["five_hour", "weekly"] as const).map((kind) => {
              const win = windows.find((w) => w.kind === kind);
              const pct = win?.remainingPercent ?? 0;
              const tone = meterTone(pct);
              return (
                <div className={`quota-meter${isLoggedOut ? " quota-meter-dim" : ""}`} key={kind}>
                  <div className="quota-meter-row">
                    <span>{t(WINDOW_LABEL_KEY[kind])}</span>
                    <strong className={`quota-pct quota-pct-${tone}`}>{win ? `${pct}%` : "--"}</strong>
                  </div>
                  <div className="quota-track" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                    <div className={`quota-fill quota-fill-${tone}`} style={{ width: `${pct}%` }} />
                  </div>
                  <div className="quota-reset">{formatResetText(win, now, t)}</div>
                </div>
              );
            })}
          </div>
          <div className="quota-footer">
            <span className={`quota-hint${status === "stale" || status === "error" || isLoggedOut ? " quota-hint-warn" : ""}`}>
              {isLoggedOut
                ? quotaErrorText || t("quota.cookieExpired")
                : status === "stale" || status === "error"
                  ? quotaErrorText || t("quota.refreshFailed")
                  : quota?.updatedAt
                    ? t("quota.updatedAt", { time: formatClock(quota.updatedAt) })
                    : ""}
            </span>
          </div>
        </>
      ) : (
        <div className="quota-login-prompt">
          <p>{t("quota.loginPrompt")}</p>
          {quotaErrorText && <p className="quota-hint quota-hint-warn">{quotaErrorText}</p>}
          <div className="quota-btn-row">
            <button type="button" className="btn btn-sm" onClick={() => void onOpenUsagePage()}>
              <ExternalLink size={12} /> {t("quota.openUsage")}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setFormError(null);
                setShowPasteForm(true);
              }}
            >
              <ClipboardPaste size={12} /> {t("quota.pasteCookie")}
            </button>
          </div>
        </div>
      )}
    </section>
  );
};
