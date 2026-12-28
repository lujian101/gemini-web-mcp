import type { GeminiQuotaSnapshot, GeminiQuotaWindow } from "../core/gemini-quota.js";
import { translate, type ResolvedLocale } from "../core/i18n.js";
import { formatQuotaErrorText } from "../core/quota-error-text.js";

/** 托盘额度区文案与菜单项的纯数据模型，不依赖 Electron，便于单元测试。 */
export type TrayQuotaItemId =
  | "open"
  | "status"
  | "retry"
  | "five-hour"
  | "weekly"
  | "refresh";

export interface TrayQuotaItem {
  id: TrayQuotaItemId;
  label: string;
  enabled: boolean;
}

export interface TrayQuotaContent {
  tooltipSuffix: string;
  items: TrayQuotaItem[];
}

export interface TrayQuotaSnapshotLike {
  quota: GeminiQuotaSnapshot | null;
}

const EN_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatQuotaWindow(window: GeminiQuotaWindow | undefined, locale: ResolvedLocale): string {
  if (!window) return translate(locale, "tray.quota.noData");
  if (!window.resetsAt) {
    return translate(locale, "tray.quota.remaining", { percent: window.remainingPercent });
  }
  const date = new Date(window.resetsAt);
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (window.kind === "five_hour") {
    return translate(locale, "tray.quota.remainingResetsTime", {
      percent: window.remainingPercent,
      time,
    });
  }
  return translate(locale, "tray.quota.remainingResetsDate", {
    percent: window.remainingPercent,
    month:
      locale === "en-US"
        ? (EN_MONTHS[date.getMonth()] ?? String(date.getMonth() + 1))
        : date.getMonth() + 1,
    day: date.getDate(),
    time,
  });
}

export function buildTrayQuotaContent(
  snapshot: TrayQuotaSnapshotLike,
  locale: ResolvedLocale
): TrayQuotaContent {
  const quota = snapshot.quota;
  if (!quota || (quota.status === "logged_out" && quota.windows.length === 0)) {
    return {
      tooltipSuffix: "",
      items: [
        {
          id: "open",
          label: translate(locale, "tray.quota.notConnected"),
          enabled: true,
        },
      ],
    };
  }

  if (quota.windows.length === 0) {
    return {
      tooltipSuffix: "",
      items: [
        {
          id: "status",
          label:
            quota.status === "loading"
              ? translate(locale, "tray.quota.loading")
              : translate(locale, "tray.quota.loadFailed", {
                  error: formatQuotaErrorText(quota, locale, "toast.unknownError"),
                }),
          enabled: false,
        },
        {
          id: "retry",
          label: translate(locale, "tray.quota.retry"),
          enabled: true,
        },
      ],
    };
  }

  const fiveHour = quota.windows.find((window) => window.kind === "five_hour");
  const weekly = quota.windows.find((window) => window.kind === "weekly");
  const staleTag =
    quota.status === "stale"
      ? translate(locale, "tray.quota.staleTag")
      : quota.status === "logged_out"
        ? translate(locale, "tray.quota.expiredTag")
        : "";
  const fiveHourDetail = `${formatQuotaWindow(fiveHour, locale)}${staleTag}`;
  const weeklyDetail = `${formatQuotaWindow(weekly, locale)}${staleTag}`;

  return {
    tooltipSuffix: translate(locale, "tray.quota.tooltipSuffix", {
      fiveHour: fiveHour ? `${fiveHour.remainingPercent}%` : "--",
      weekly: weekly ? `${weekly.remainingPercent}%` : "--",
    }),
    items: [
      {
        id: "five-hour",
        label: translate(locale, "tray.quota.fiveHour", { detail: fiveHourDetail }),
        enabled: false,
      },
      {
        id: "weekly",
        label: translate(locale, "tray.quota.weekly", { detail: weeklyDetail }),
        enabled: false,
      },
      {
        id: "refresh",
        label:
          quota.status === "loading"
            ? translate(locale, "tray.quota.refreshing")
            : translate(locale, "tray.quota.refresh"),
        enabled: quota.status !== "loading",
      },
    ],
  };
}

export function buildTrayDebugNote(
  locale: ResolvedLocale,
  debugMode: boolean,
  cdpPort: number,
  cdpReachable: boolean
): string {
  if (!debugMode) return "";
  return translate(locale, "tray.debug.note", {
    cdpPort,
    status: translate(locale, cdpReachable ? "tray.debug.ready" : "tray.debug.notReady"),
  });
}

export interface TrayTooltipOptions {
  isPrompting: boolean;
  paused: boolean;
  publicBaseUrl: string | null;
  port: number;
  quotaSuffix: string;
  debugNote: string;
}

export function buildTrayTooltip(locale: ResolvedLocale, options: TrayTooltipOptions): string {
  if (options.isPrompting) return translate(locale, "tray.tooltip.prompting");
  if (options.paused) return translate(locale, "tray.tooltip.paused");
  return translate(locale, "tray.tooltip.running", {
    url: options.publicBaseUrl ?? `127.0.0.1:${options.port}`,
    quotaSuffix: options.quotaSuffix,
    debugNote: options.debugNote,
  });
}

export interface TrayMenuTexts {
  openHub: string;
  togglePause: string;
  pairingWindow: string;
  funnel: string;
  debugMode: string;
  quit: string;
}

export interface TrayMenuOptions {
  paused: boolean;
  pairingMinutes: number;
  funnelOn443: boolean;
  cdpPort: number;
  inspectPort: number;
}

export function buildTrayMenuTexts(locale: ResolvedLocale, options: TrayMenuOptions): TrayMenuTexts {
  return {
    openHub: translate(locale, "tray.menu.openHub"),
    togglePause: translate(locale, options.paused ? "tray.menu.resume" : "tray.menu.pause"),
    pairingWindow: translate(locale, "tray.menu.pairingWindow", {
      minutes: options.pairingMinutes,
    }),
    funnel: translate(locale, options.funnelOn443 ? "tray.menu.funnelOff" : "tray.menu.funnelOn"),
    debugMode: translate(locale, "tray.menu.debugMode", {
      cdpPort: options.cdpPort,
      inspectPort: options.inspectPort,
    }),
    quit: translate(locale, "tray.menu.quit"),
  };
}
