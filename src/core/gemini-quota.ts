import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../config.js";

export type GeminiQuotaWindowKind = "five_hour" | "weekly";

export interface GeminiQuotaWindow {
  kind: GeminiQuotaWindowKind;
  /** 剩余额度百分比（0–100） */
  remainingPercent: number;
  /** 下次重置时间（Unix 毫秒时间戳），未知时为 null */
  resetsAt: number | null;
}

export type GeminiQuotaStatus = "logged_out" | "loading" | "ready" | "stale" | "error";

export type GeminiQuotaErrorCode =
  | "cookie_empty"
  | "cookie_curl_missing"
  | "cookie_format"
  | "cookie_missing_psid"
  | "cookie_missing"
  | "cookie_invalid"
  | "cookie_expired"
  | "auth_expired"
  | "usage_unavailable"
  | "usage_timeout"
  | "parse_failed"
  | "response_no_windows";

export interface GeminiQuotaSnapshot {
  status: GeminiQuotaStatus;
  windows: GeminiQuotaWindow[];
  updatedAt: number | null;
  /** Chinese fallback kept for compatibility; UI renders `errorCode` in the active locale. */
  errorMessage: string | null;
  errorCode?: GeminiQuotaErrorCode | null;
  errorDetail?: string | null;
  errorAttempts?: number | null;
}

export class GeminiQuotaError extends Error {
  constructor(
    public readonly code: GeminiQuotaErrorCode,
    message: string,
    public readonly detail: string | null = null
  ) {
    super(message);
    this.name = "GeminiQuotaError";
  }
}

export class GeminiQuotaAuthError extends GeminiQuotaError {
  constructor(
    message = "Gemini Web 登录态已失效，请重新登录",
    code: GeminiQuotaErrorCode = "auth_expired"
  ) {
    super(code, message);
    this.name = "GeminiQuotaAuthError";
  }
}

export interface GeminiQuotaAdapter {
  hasSession(): Promise<boolean>;
  fetchUsageWindows(): Promise<GeminiQuotaWindow[]>;
  saveCookie(rawInput: string): Promise<void>;
  clearSession(): Promise<void>;
  rotateCookies?(options?: { force?: boolean }): Promise<boolean>;
  dispose?(): void;
}

export interface GeminiUsageElementSnapshot {
  testId: string;
  text: string;
  barWidthPercent?: number | null;
}

const MONTHS_EN: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function parseUsedPercent(text: string, barWidthPercent?: number | null): number | null {
  const remainingZh = text.match(/剩余\s*(\d{1,3}(?:\.\d+)?)\s*%/);
  if (remainingZh) return 100 - Number(remainingZh[1]);
  const usedZh = text.match(/已使用\s*(\d{1,3}(?:\.\d+)?)\s*%/);
  if (usedZh) return Number(usedZh[1]);
  const usedEn =
    text.match(/(\d{1,3}(?:\.\d+)?)\s*%\s*used/i) ?? text.match(/used\s*(\d{1,3}(?:\.\d+)?)\s*%/i);
  if (usedEn) return Number(usedEn[1]);
  if (typeof barWidthPercent === "number" && barWidthPercent >= 0 && barWidthPercent <= 100) {
    return barWidthPercent;
  }
  return null;
}

function parseResetTimestamp(text: string, now: number): number | null {
  const nowDate = new Date(now);

  const zhDate = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(\d{1,2}):(\d{2})/);
  if (zhDate) {
    const candidate = new Date(
      nowDate.getFullYear(),
      Number(zhDate[1]) - 1,
      Number(zhDate[2]),
      Number(zhDate[3]),
      Number(zhDate[4]),
      0,
      0
    );
    if (candidate.getTime() < now - 24 * 3600_000) candidate.setFullYear(candidate.getFullYear() + 1);
    return candidate.getTime();
  }

  const enDate = text.match(
    /([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?(\d{1,2}):(\d{2})\s*(AM|PM)?/i
  );
  if (enDate) {
    const month = MONTHS_EN[enDate[1].slice(0, 3).toLowerCase()];
    if (month !== undefined) {
      let hour = Number(enDate[3]);
      const ampm = enDate[5]?.toUpperCase();
      if (ampm === "PM" && hour < 12) hour += 12;
      if (ampm === "AM" && hour === 12) hour = 0;
      const candidate = new Date(nowDate.getFullYear(), month, Number(enDate[2]), hour, Number(enDate[4]), 0, 0);
      if (candidate.getTime() < now - 24 * 3600_000) candidate.setFullYear(candidate.getFullYear() + 1);
      return candidate.getTime();
    }
  }

  const zhTime = text.match(/重置时间[：:]\s*(明日\s*)?(\d{1,2}):(\d{2})/);
  const enTime = text.match(/Resets?(?:\s+at|\s+by)?\s+(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (zhTime) {
    const dayOffset = zhTime[1] ? 1 : 0;
    const candidate = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate() + dayOffset,
      Number(zhTime[2]),
      Number(zhTime[3]),
      0,
      0
    );
    if (!dayOffset && candidate.getTime() <= now) candidate.setDate(candidate.getDate() + 1);
    return candidate.getTime();
  }
  if (enTime) {
    let hour = Number(enTime[1]);
    const ampm = enTime[3]?.toUpperCase();
    if (ampm === "PM" && hour < 12) hour += 12;
    if (ampm === "AM" && hour === 12) hour = 0;
    const candidate = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), hour, Number(enTime[2]), 0, 0);
    if (candidate.getTime() <= now) candidate.setDate(candidate.getDate() + 1);
    return candidate.getTime();
  }
  return null;
}

/**
 * Parse the rendered `/usage` page cards (`data-testid="current-usage"` and
 * `data-testid="weekly-usage"`), immune to Google's rotating batchexecute RPC IDs.
 */
export function extractWindowsFromUsageElements(
  elements: readonly GeminiUsageElementSnapshot[],
  now = Date.now()
): GeminiQuotaWindow[] {
  const byKind = new Map<GeminiQuotaWindowKind, GeminiQuotaWindow>();
  for (const el of elements) {
    const kind: GeminiQuotaWindowKind | null =
      el.testId === "current-usage" ? "five_hour" : el.testId === "weekly-usage" ? "weekly" : null;
    if (!kind) continue;
    const used = parseUsedPercent(el.text, el.barWidthPercent);
    if (used === null) continue;
    byKind.set(kind, {
      kind,
      remainingPercent: clampPercent(100 - used),
      resetsAt: parseResetTimestamp(el.text, now),
    });
  }
  const ordered = (["five_hour", "weekly"] as const)
    .map((k) => byKind.get(k))
    .filter((w): w is GeminiQuotaWindow => Boolean(w));
  if (ordered.length === 0) {
    throw new GeminiQuotaError("parse_failed", "未能从 Gemini Web 用量页解析出额度数据");
  }
  return ordered;
}

/**
 * Accept a raw Cookie header value, a `Cookie: ...` header line, or a full
 * "Copy as cURL" command copied from Chrome/Edge DevTools (bash or Windows cmd).
 * Validates that an HttpOnly Google session credential (`__Secure-1PSID` / `SID`)
 * is present so pasting `document.cookie` output fails with an actionable hint.
 */
export function parseGeminiCookieInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new GeminiQuotaError(
      "cookie_empty",
      "粘贴内容为空，请从浏览器开发者工具的「网络」面板复制 Cookie 或 cURL 命令"
    );
  }

  let candidate = trimmed;
  if (/\bcurl\b/i.test(trimmed)) {
    const flattened = trimmed.replace(/\\\r?\n/g, " ").replace(/\^\r?\n/g, " ");
    const headerPattern = /(?:-H|--header)\s+(?:"([^"]+)"|'([^']+)'|\^"([\s\S]*?)\^")/g;
    let match: RegExpExecArray | null;
    let found: string | null = null;
    while ((match = headerPattern.exec(flattened)) !== null) {
      const value = (match[1] ?? match[2] ?? match[3] ?? "").trim();
      if (/^cookie\s*:/i.test(value)) {
        found = value.replace(/^cookie\s*:\s*/i, "");
        break;
      }
    }
    if (!found) {
      const cookieFlag = /(?:-b|--cookie)\s+(?:"([^"]+)"|'([^']+)')/.exec(flattened);
      if (cookieFlag) found = cookieFlag[1] ?? cookieFlag[2] ?? null;
    }
    if (!found) {
      throw new GeminiQuotaError(
        "cookie_curl_missing",
        "cURL 命令中未找到 Cookie 请求头，请在浏览器「网络」面板确认请求已携带登录 Cookie"
      );
    }
    candidate = found;
  } else {
    candidate = trimmed.replace(/^cookie\s*:\s*/i, "");
  }

  candidate = candidate.trim().replace(/^["']|["']$/g, "").replace(/\^"/g, '"').trim();
  if (!/^[A-Za-z0-9_.-]+=/.test(candidate)) {
    throw new GeminiQuotaError(
      "cookie_format",
      "格式不像有效的 Cookie（应为 key=value; key2=value2），请从「网络 → 标头 → 请求标头」中复制"
    );
  }
  if (!/(?:__Secure-1PSID|__Secure-3PSID|(?:^|;\s*)SID)=/.test(candidate)) {
    throw new GeminiQuotaError(
      "cookie_missing_psid",
      "缺少 Google 登录凭据（__Secure-1PSID）。请勿使用 document.cookie（不含 HttpOnly 凭据），请在 F12「网络」面板右键请求选择「以 cURL 格式复制」"
    );
  }
  return candidate;
}

export interface PersistedGeminiCookie {
  version: 1;
  cookie: string;
  savedAt: number;
  rotatedAt?: number;
}

export interface GoogleCookieTarget {
  url: string;
  domain?: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: "lax" | "no_restriction";
}

const GOOGLE_ROOT_COOKIE_NAMES = new Set([
  "SID",
  "HSID",
  "SSID",
  "APISID",
  "SAPISID",
  "SIDCC",
  "NID",
  "AEC",
  "SOCS",
  "1P_JAR",
  "SEARCH_SAMESITE",
]);

function isGoogleRootCookieName(name: string): boolean {
  if (name.startsWith("__Host-")) return false;
  return (
    GOOGLE_ROOT_COOKIE_NAMES.has(name) ||
    name.startsWith("__Secure-1P") ||
    name.startsWith("__Secure-3P") ||
    name === "__Secure-ENID"
  );
}

/**
 * Determine whether a Google cookie belongs on `.google.com` or as a host-only
 * cookie on `gemini.google.com`, along with Chromium storage attributes.
 */
export function classifyGoogleCookieTarget(name: string): GoogleCookieTarget {
  const isRoot = isGoogleRootCookieName(name);
  return {
    url: "https://gemini.google.com/",
    ...(isRoot ? { domain: ".google.com" } : {}),
    path: "/",
    secure:
      name.startsWith("__Secure-") ||
      name.startsWith("__Host-") ||
      name === "SSID" ||
      name === "SAPISID" ||
      name === "OSID",
    httpOnly:
      name.startsWith("__Secure-1PSID") ||
      name.startsWith("__Secure-3PSID") ||
      name === "__Secure-OSID" ||
      name === "HSID" ||
      name === "SSID" ||
      name === "OSID",
    sameSite: name.startsWith("__Secure-3P") ? "no_restriction" : "lax",
  };
}

export function isTrackedGoogleAuthCookieName(name: string): boolean {
  return isGoogleRootCookieName(name) || name === "OSID" || name === "__Secure-OSID";
}

export function parseCookieHeader(cookieHeader: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name) continue;
    map.set(name, value);
  }
  return map;
}

export function serializeCookieMap(cookies: ReadonlyMap<string, string>): string {
  const parts: string[] = [];
  for (const [name, value] of cookies.entries()) {
    if (!name || !value) continue;
    parts.push(`${name}=${value}`);
  }
  return parts.join("; ");
}

export function getGoogleSessionRootId(cookieHeader: string): string | null {
  const cookies = parseCookieHeader(cookieHeader);
  return cookies.get("__Secure-1PSID") ?? cookies.get("__Secure-3PSID") ?? cookies.get("SID") ?? null;
}

export function readSetCookieHeaders(
  headers: Pick<Headers, "get"> & { getSetCookie?: () => string[] }
): string[] {
  if (typeof headers.getSetCookie === "function") {
    const list = headers.getSetCookie();
    if (Array.isArray(list) && list.length > 0) return list;
  }
  const combined = headers.get("set-cookie");
  if (!combined) return [];
  return combined
    .split(/,(?=\s*[A-Za-z0-9_!#$%&'*+.^`|~-]+=)/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Extract valid non-deleting cookie updates from `Set-Cookie` headers, skipping
 * empty values, `"deleted"` sentinels, `Max-Age<=0`, and expired timestamps.
 */
export function extractSetCookieUpdates(
  setCookieHeaders: readonly string[],
  now = Date.now()
): Map<string, string> {
  const updates = new Map<string, string>();
  for (const header of setCookieHeaders) {
    const segments = header.split(";").map((s) => s.trim()).filter(Boolean);
    if (segments.length === 0) continue;
    const eqIdx = segments[0].indexOf("=");
    if (eqIdx <= 0) continue;
    const name = segments[0].slice(0, eqIdx).trim();
    const value = segments[0].slice(eqIdx + 1).trim();
    if (!name || !value || value === '""' || value.toLowerCase() === "deleted") continue;

    let expired = false;
    for (let i = 1; i < segments.length; i++) {
      const attr = segments[i];
      const attrEq = attr.indexOf("=");
      if (attrEq <= 0) continue;
      const attrName = attr.slice(0, attrEq).trim().toLowerCase();
      const attrValue = attr.slice(attrEq + 1).trim();
      if (attrName === "max-age") {
        const seconds = Number(attrValue);
        if (Number.isFinite(seconds) && seconds <= 0) {
          expired = true;
          break;
        }
      } else if (attrName === "expires") {
        const ts = Date.parse(attrValue);
        if (Number.isFinite(ts) && ts <= now) {
          expired = true;
          break;
        }
      }
    }
    if (!expired) updates.set(name, value);
  }
  return updates;
}

export function mergeCookieHeader(
  existingCookie: string,
  updates: ReadonlyMap<string, string> | Record<string, string>
): { cookie: string; changed: boolean; changedNames: string[] } {
  const merged = parseCookieHeader(existingCookie);
  const changedNames: string[] = [];
  const entries =
    updates instanceof Map ? Array.from(updates.entries()) : Object.entries(updates);

  for (const [rawName, rawValue] of entries) {
    const name = rawName.trim();
    const value = rawValue.trim();
    if (!name || !value) continue;
    if (merged.get(name) !== value) {
      merged.set(name, value);
      changedNames.push(name);
    }
  }

  return {
    cookie: serializeCookieMap(merged),
    changed: changedNames.length > 0,
    changedNames,
  };
}

/**
 * Stores the user's Gemini Web cookie in the per-user state directory (mode 0600),
 * outside the repository and excluded by .gitignore.
 */
export class GeminiCookieStore {
  private readonly filePath: string;

  constructor(stateDir: string) {
    this.filePath = path.join(stateDir, "gemini-web-cookie.json");
  }

  loadRecord(): PersistedGeminiCookie | null {
    try {
      if (!fs.existsSync(this.filePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<PersistedGeminiCookie>;
      if (parsed.version !== 1 || typeof parsed.cookie !== "string" || !parsed.cookie.trim()) {
        return null;
      }
      return {
        version: 1,
        cookie: parsed.cookie,
        savedAt: typeof parsed.savedAt === "number" && Number.isFinite(parsed.savedAt) ? parsed.savedAt : 0,
        ...(typeof parsed.rotatedAt === "number" && Number.isFinite(parsed.rotatedAt)
          ? { rotatedAt: parsed.rotatedAt }
          : {}),
      };
    } catch {
      return null;
    }
  }

  load(): string | null {
    return this.loadRecord()?.cookie ?? null;
  }

  save(rawInput: string): string {
    const cookie = parseGeminiCookieInput(rawInput);
    const payload: PersistedGeminiCookie = { version: 1, cookie, savedAt: Date.now() };
    writeFileAtomic(this.filePath, JSON.stringify(payload, null, 2));
    return cookie;
  }

  mergeUpdates(
    updates: ReadonlyMap<string, string> | Record<string, string>,
    options: { markRotated?: boolean; now?: number } = {}
  ): { cookie: string; changed: boolean; changedNames: string[] } | null {
    const record = this.loadRecord();
    if (!record) return null;
    const merged = mergeCookieHeader(record.cookie, updates);
    if (merged.changed || options.markRotated) {
      const payload: PersistedGeminiCookie = {
        version: 1,
        cookie: merged.cookie,
        savedAt: record.savedAt,
        ...(options.markRotated
          ? { rotatedAt: options.now ?? Date.now() }
          : record.rotatedAt !== undefined
            ? { rotatedAt: record.rotatedAt }
            : {}),
      };
      writeFileAtomic(this.filePath, JSON.stringify(payload, null, 2));
    }
    return merged;
  }

  clear(): void {
    try {
      if (fs.existsSync(this.filePath)) fs.unlinkSync(this.filePath);
    } catch {
      // Best-effort removal on logout.
    }
  }
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function parseWindowRow(row: unknown): GeminiQuotaWindow | null {
  if (!Array.isArray(row)) return null;
  const kindCode = row[2];
  const kind: GeminiQuotaWindowKind | null = kindCode === 1 ? "five_hour" : kindCode === 2 ? "weekly" : null;
  if (!kind) return null;

  const usedRatio = row[1];
  const remainingRaw = row[0];
  let remainingPercent = 0;
  if (typeof usedRatio === "number" && usedRatio >= 0) {
    remainingPercent = clampPercent((1 - usedRatio) * 100);
  } else if (typeof remainingRaw === "number" && remainingRaw >= 0 && remainingRaw <= 1) {
    remainingPercent = clampPercent(remainingRaw * 100);
  }

  const resetSlot = Array.isArray(row[3]) && Array.isArray(row[3][0]) ? row[3][0][0] : null;
  const resetsAt = typeof resetSlot === "number" && resetSlot > 0 ? Math.round(resetSlot * 1000) : null;

  return { kind, remainingPercent, resetsAt };
}

function extractWindowsFromPayload(payload: unknown): GeminiQuotaWindow[] {
  if (!Array.isArray(payload) || payload.length === 0) {
    throw new GeminiQuotaAuthError();
  }
  const rows = Array.isArray(payload[1]) ? payload[1] : [];
  const byKind = new Map<GeminiQuotaWindowKind, GeminiQuotaWindow>();
  for (const row of rows) {
    const parsed = parseWindowRow(row);
    if (parsed) byKind.set(parsed.kind, parsed);
  }
  const ordered = (["five_hour", "weekly"] as const)
    .map((kind) => byKind.get(kind))
    .filter((w): w is GeminiQuotaWindow => Boolean(w));
  if (ordered.length === 0) {
    throw new GeminiQuotaError("response_no_windows", "Gemini Web 响应中未包含可用的额度窗口");
  }
  return ordered;
}

/**
 * Extract the first balanced JSON array literal starting at `startIndex`,
 * respecting string quotes and escape sequences.
 */
function readBalancedArray(source: string, startIndex: number): string | null {
  const open = source.indexOf("[", startIndex);
  if (open < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return null;
}

function parseBatchExecuteFrames(raw: string): GeminiQuotaWindow[] | null {
  const body = raw.startsWith(")]}'") ? raw.slice(4) : raw;
  const lines = body.split(/\r?\n/);
  let sawUsageRpc = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("[")) continue;
    let frames: unknown;
    try {
      frames = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!Array.isArray(frames)) continue;
    for (const frame of frames) {
      if (!Array.isArray(frame) || frame[0] !== "wrb.fr" || frame[1] !== "jSf9Qc") continue;
      sawUsageRpc = true;
      const errorCode = Array.isArray(frame[5]) ? frame[5][0] : null;
      if (errorCode === 7 || frame[2] === null || frame[2] === undefined) {
        throw new GeminiQuotaAuthError();
      }
      const payload = typeof frame[2] === "string" ? JSON.parse(frame[2]) : frame[2];
      return extractWindowsFromPayload(payload);
    }
  }
  return sawUsageRpc ? [] : null;
}

/**
 * Parse Gemini Web usage data from either the `batchexecute` (`jSf9Qc`) envelope
 * or the server-rendered `/usage` HTML (`getUsageInfo` bootstrap call).
 */
export function parseGeminiUsagePayload(raw: string): GeminiQuotaWindow[] {
  if (raw.includes("wrb.fr")) {
    const fromRpc = parseBatchExecuteFrames(raw);
    if (fromRpc && fromRpc.length > 0) return fromRpc;
  }

  const usageInfoIdx = raw.indexOf("getUsageInfo");
  if (usageInfoIdx >= 0) {
    const literal = readBalancedArray(raw, usageInfoIdx);
    if (literal) {
      try {
        return extractWindowsFromPayload(JSON.parse(literal));
      } catch (err) {
        if (err instanceof GeminiQuotaAuthError) throw err;
        // Fall through to generic parse failure below.
      }
    }
  }

  throw new GeminiQuotaAuthError("未获取到 Gemini Web 用量数据，请重新登录或稍后重试", "usage_unavailable");
}

const DEFAULT_CHECK_INTERVAL_MS = 60_000;
const DEFAULT_STALE_THRESHOLD_MS = 180_000;
const DEFAULT_COOKIE_ROTATE_INTERVAL_MS = 20 * 60_000;
const DEFAULT_MAX_REFRESH_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 1000;

export class GeminiQuotaService extends EventEmitter {
  private snapshot: GeminiQuotaSnapshot = {
    status: "logged_out",
    windows: [],
    updatedAt: null,
    errorMessage: null,
    errorCode: null,
    errorDetail: null,
    errorAttempts: null,
  };
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<GeminiQuotaSnapshot> | null = null;
  private foreground = false;
  private lastAttemptAt = 0;
  private autoRefreshStopped = false;
  private lastCookieRotateAt = 0;
  private rotateInFlight: Promise<void> | null = null;
  private cookieRotateStopped = false;

  constructor(
    private readonly adapter: GeminiQuotaAdapter,
    private readonly options: {
      pollIntervalMs?: number;
      staleThresholdMs?: number;
      cookieRotateIntervalMs?: number;
      now?: () => number;
      maxRefreshAttempts?: number;
      retryDelayMs?: number;
    } = {}
  ) {
    super();
  }

  getSnapshot(): GeminiQuotaSnapshot {
    return {
      ...this.snapshot,
      windows: this.snapshot.windows.map((w) => ({ ...w })),
    };
  }

  start(): void {
    if (this.timer) return;
    // Never auto-refresh quota UI data in the background (e.g. minimized to tray).
    // Background cookie keep-alive rotation runs independently so sessions stay valid.
    this.timer = setInterval(() => {
      this.maybeAutoRefresh();
      this.maybeRotateCookies();
    }, this.options.pollIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  setForeground(foreground: boolean): void {
    this.foreground = foreground;
    if (foreground) this.maybeAutoRefresh();
  }

  private maybeAutoRefresh(): void {
    if (!this.foreground || this.inFlight || this.autoRefreshStopped) return;
    if (this.snapshot.status === "logged_out" && this.lastAttemptAt > 0) return;
    const now = (this.options.now ?? Date.now)();
    const threshold = this.options.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
    if (this.snapshot.updatedAt !== null && now - this.snapshot.updatedAt < threshold) return;
    // Back off after a failed attempt so an unreachable network is not hammered.
    const minGap = this.options.pollIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    if (this.lastAttemptAt > 0 && now - this.lastAttemptAt < minGap) return;
    void this.scheduleRefresh();
  }

  private maybeRotateCookies(): void {
    const rotate = this.adapter.rotateCookies;
    if (!rotate || this.rotateInFlight || this.cookieRotateStopped) return;
    if (this.snapshot.status === "logged_out" && this.lastAttemptAt > 0) return;
    const now = (this.options.now ?? Date.now)();
    const interval = this.options.cookieRotateIntervalMs ?? DEFAULT_COOKIE_ROTATE_INTERVAL_MS;
    if (this.lastCookieRotateAt > 0 && now - this.lastCookieRotateAt < interval) return;
    this.lastCookieRotateAt = now;

    this.rotateInFlight = (async () => {
      let hasSession = false;
      try {
        hasSession = await this.adapter.hasSession();
      } catch {
        hasSession = false;
      }
      if (!hasSession) return;
      try {
        await rotate.call(this.adapter, { force: false });
      } catch (err) {
        if (err instanceof GeminiQuotaAuthError) {
          this.cookieRotateStopped = true;
        }
        // Transient network errors leave cookieRotateStopped=false for the next cycle.
      }
    })().finally(() => {
      this.rotateInFlight = null;
    });
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.adapter.dispose?.();
  }

  /** 手动或显式刷新：重置自动刷新停止标记，并按最多 3 次连续尝试拉取。 */
  async refresh(): Promise<GeminiQuotaSnapshot> {
    this.autoRefreshStopped = false;
    this.cookieRotateStopped = false;
    return this.scheduleRefresh();
  }

  private scheduleRefresh(): Promise<GeminiQuotaSnapshot> {
    if (this.inFlight) return this.inFlight;
    this.lastAttemptAt = (this.options.now ?? Date.now)();
    this.inFlight = this.doRefresh().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async doRefresh(): Promise<GeminiQuotaSnapshot> {
    let hasSession = false;
    try {
      hasSession = await this.adapter.hasSession();
    } catch {
      hasSession = false;
    }
    if (!hasSession) {
      this.setSnapshot({
        status: "logged_out",
        windows: [],
        updatedAt: null,
        errorMessage: null,
        errorCode: null,
        errorDetail: null,
        errorAttempts: null,
      });
      return this.getSnapshot();
    }

    if (this.snapshot.status !== "ready" && this.snapshot.status !== "stale") {
      this.setSnapshot({
        ...this.snapshot,
        status: "loading",
        errorMessage: null,
        errorCode: null,
        errorDetail: null,
        errorAttempts: null,
      });
    }

    const maxAttempts = Math.max(1, Math.floor(this.options.maxRefreshAttempts ?? DEFAULT_MAX_REFRESH_ATTEMPTS));
    const retryDelayMs = Math.max(0, this.options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const windows = await this.adapter.fetchUsageWindows();
        this.autoRefreshStopped = false;
        this.setSnapshot({
          status: "ready",
          windows,
          updatedAt: (this.options.now ?? Date.now)(),
          errorMessage: null,
          errorCode: null,
          errorDetail: null,
          errorAttempts: null,
        });
        return this.getSnapshot();
      } catch (err) {
        lastError = err;
        if (attempt < maxAttempts && retryDelayMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs));
        }
      }
    }

    // Stop automatic retries after the consecutive attempts are exhausted; explicit
    // refresh() or saveCookie() starts a fresh round later.
    this.autoRefreshStopped = true;
    const exhaustedNote = `（已连续尝试 ${maxAttempts} 次失败，自动刷新已停止，可手动刷新或更新 Cookie）`;
    if (lastError instanceof GeminiQuotaAuthError) {
      this.setSnapshot({
        status: "logged_out",
        windows: this.snapshot.windows,
        updatedAt: this.snapshot.updatedAt,
        errorMessage: `${lastError.message}${exhaustedNote}`,
        errorCode: lastError.code,
        errorDetail: lastError.detail,
        errorAttempts: maxAttempts,
      });
    } else {
      const hasData = this.snapshot.windows.length > 0;
      const message = lastError instanceof Error ? lastError.message : String(lastError);
      const errorCode = lastError instanceof GeminiQuotaError ? lastError.code : null;
      this.setSnapshot({
        status: hasData ? "stale" : "error",
        windows: this.snapshot.windows,
        updatedAt: this.snapshot.updatedAt,
        errorMessage: `${message}${exhaustedNote}`,
        errorCode,
        errorDetail: lastError instanceof GeminiQuotaError ? lastError.detail : message,
        errorAttempts: maxAttempts,
      });
    }
    return this.getSnapshot();
  }

  async saveCookie(rawInput: string): Promise<GeminiQuotaSnapshot> {
    await this.adapter.saveCookie(rawInput);
    this.inFlight = null;
    this.autoRefreshStopped = false;
    this.cookieRotateStopped = false;
    this.lastCookieRotateAt = 0;
    return this.refresh();
  }

  async logout(): Promise<GeminiQuotaSnapshot> {
    await this.adapter.clearSession();
    this.autoRefreshStopped = false;
    this.cookieRotateStopped = false;
    this.lastCookieRotateAt = 0;
    this.setSnapshot({
      status: "logged_out",
      windows: [],
      updatedAt: null,
      errorMessage: null,
      errorCode: null,
      errorDetail: null,
      errorAttempts: null,
    });
    return this.getSnapshot();
  }

  private setSnapshot(next: GeminiQuotaSnapshot): void {
    this.snapshot = next;
    this.emit("changed", this.getSnapshot());
  }
}
