import { BrowserWindow, session, type Cookie, type Session } from "electron";
import {
  GeminiCookieStore,
  GeminiQuotaAuthError,
  GeminiQuotaError,
  classifyGoogleCookieTarget,
  extractSetCookieUpdates,
  extractWindowsFromUsageElements,
  getGoogleSessionRootId,
  isTrackedGoogleAuthCookieName,
  parseCookieHeader,
  parseGeminiUsagePayload,
  readSetCookieHeaders,
  type GeminiQuotaAdapter,
  type GeminiQuotaWindow,
  type GeminiUsageElementSnapshot,
} from "../core/gemini-quota.js";

const GEMINI_PARTITION = "persist:gemini-web";
const GEMINI_ORIGIN = "https://gemini.google.com";
const GOOGLE_ACCOUNTS_ORIGIN = "https://accounts.google.com";
const ROTATE_COOKIES_URL = `${GOOGLE_ACCOUNTS_ORIGIN}/RotateCookies`;
const ROTATE_COOKIES_BODY = '[000,"-0000000000000000000"]';
const ROTATE_MIN_GAP_MS = 60_000;
const ROTATE_INTERVAL_MS = 20 * 60_000;
const PERSISTENT_COOKIE_TTL_SECONDS = 180 * 24 * 3600;
const PAGE_POLL_INTERVAL_MS = 500;
const PAGE_POLL_MAX_ATTEMPTS = 36;

const PROBE_USAGE_PAGE_SCRIPT = `(() => {
  const readItem = (testId) => {
    const el = document.querySelector('[data-testid="' + testId + '"]');
    if (!el) return null;
    const bar = el.querySelector('[style*="--x-width"]');
    const style = bar ? bar.getAttribute('style') || '' : '';
    const m = style.match(/--x-width:\\s*([\\d.]+)%/);
    return { testId, text: el.innerText || '', barWidthPercent: m ? Number(m[1]) : null };
  };
  const items = [readItem('current-usage'), readItem('weekly-usage')].filter(Boolean);
  return {
    href: location.href,
    items,
    bodySample: items.length > 0 ? '' : (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 300),
  };
})()`;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildChromeUserAgent(): string {
  const chromeVersion = process.versions.chrome || "134.0.0.0";
  const major = chromeVersion.split(".")[0] || "134";
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function extractBootstrapString(html: string, key: string): string | null {
  const match = html.match(new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`));
  return match ? match[1] : null;
}

function isGoogleCookieDomain(domain: string | undefined): boolean {
  if (!domain) return false;
  const normalized = domain.toLowerCase();
  return (
    normalized === ".google.com" ||
    normalized === "google.com" ||
    normalized === "gemini.google.com" ||
    normalized === "accounts.google.com"
  );
}

function isRootGoogleDomain(domain: string | undefined): boolean {
  if (!domain) return false;
  const normalized = domain.toLowerCase();
  return normalized === ".google.com" || normalized === "google.com";
}

function getSessionRootIdFromCookies(cookies: readonly Cookie[]): string | null {
  const byName = new Map<string, string>();
  for (const cookie of cookies) {
    if (cookie.value && !byName.has(cookie.name)) {
      byName.set(cookie.name, cookie.value);
    }
  }
  return byName.get("__Secure-1PSID") ?? byName.get("__Secure-3PSID") ?? byName.get("SID") ?? null;
}

/**
 * Reads Gemini Web quota via Electron's network stack (honoring the OS system proxy):
 * 1. Keeps Google cookies scoped to `.google.com` (with host-only exceptions) and
 *    persisted across restarts without downgrading rotated `PSIDTS` values.
 * 2. Rotates short-lived `__Secure-1PSIDTS` / `__Secure-3PSIDTS` tokens via
 *    `accounts.google.com/RotateCookies` and writes updates back to `gemini-web-cookie.json`.
 * 3. Fast path: direct `batchexecute` / SSR HTML fetch with the latest cookie jar.
 * 4. Resilient path: load the official `/usage` SPA in a hidden, short-lived BrowserWindow.
 */
export class ElectronGeminiQuotaAdapter implements GeminiQuotaAdapter {
  private readonly ses: Session;
  private readonly cookieStore: GeminiCookieStore;
  private readonly userAgent = buildChromeUserAgent();
  private cookiesSynced = false;
  private isSyncingCookies = false;
  private disposed = false;

  private readonly handleSessionCookieChanged = (
    _event: Electron.Event,
    cookie: Cookie,
    _cause: string,
    removed: boolean
  ): void => {
    if (this.disposed || this.isSyncingCookies || removed || !cookie.value) return;
    if (!isGoogleCookieDomain(cookie.domain)) return;

    const record = this.cookieStore.loadRecord();
    if (!record) return;

    const existing = parseCookieHeader(record.cookie);
    if (!isTrackedGoogleAuthCookieName(cookie.name) && !existing.has(cookie.name)) return;

    this.cookieStore.mergeUpdates(new Map([[cookie.name, cookie.value]]), {
      markRotated: cookie.name.includes("PSIDTS"),
    });
  };

  constructor(stateDir: string) {
    this.ses = session.fromPartition(GEMINI_PARTITION);
    this.cookieStore = new GeminiCookieStore(stateDir);
    this.ses.cookies.on("changed", this.handleSessionCookieChanged);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ses.cookies.removeListener("changed", this.handleSessionCookieChanged);
  }

  async hasSession(): Promise<boolean> {
    return Boolean(this.cookieStore.load());
  }

  async saveCookie(rawInput: string): Promise<void> {
    this.cookieStore.save(rawInput);
    await this.syncCookiesToSession({ resetExisting: true });
  }

  async fetchUsageWindows(): Promise<GeminiQuotaWindow[]> {
    await this.ensureSessionSynced();
    let cookie = this.cookieStore.load();
    if (!cookie) {
      throw new GeminiQuotaAuthError("尚未接入 Gemini Web Cookie，请从浏览器复制后粘贴", "cookie_missing");
    }

    try {
      const raw = await this.fetchUsageRawViaRpc(cookie);
      const windows = parseGeminiUsagePayload(raw);
      void this.rotateCookies({ force: false }).catch(() => undefined);
      return windows;
    } catch {
      // Retry once after an explicit RotateCookies call in case PSIDTS just rotated.
      let rotated = false;
      try {
        rotated = await this.rotateCookies({ force: true });
      } catch {
        // Fall through to the hidden usage page to produce an authoritative outcome.
      }
      if (rotated) {
        cookie = this.cookieStore.load();
        if (cookie) {
          try {
            const raw = await this.fetchUsageRawViaRpc(cookie);
            return parseGeminiUsagePayload(raw);
          } catch {
            // Fall through to the official SPA renderer.
          }
        }
      }
    }

    return this.fetchUsageViaHiddenPage();
  }

  async rotateCookies(options: { force?: boolean } = {}): Promise<boolean> {
    const record = this.cookieStore.loadRecord();
    if (!record) return false;

    const now = Date.now();
    if (options.force) {
      if (record.rotatedAt && now - record.rotatedAt < ROTATE_MIN_GAP_MS) {
        return false;
      }
    } else {
      const lastTimestamp = record.rotatedAt ?? record.savedAt;
      if (lastTimestamp > 0 && now - lastTimestamp < ROTATE_INTERVAL_MS) {
        return false;
      }
    }

    await this.ensureSessionSynced();
    const cookie = this.cookieStore.load();
    if (!cookie) return false;

    const res = await this.ses.fetch(ROTATE_COOKIES_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        "User-Agent": this.userAgent,
        Origin: GOOGLE_ACCOUNTS_ORIGIN,
        Referer: `${GOOGLE_ACCOUNTS_ORIGIN}/`,
      },
      body: ROTATE_COOKIES_BODY,
      signal: AbortSignal.timeout(10_000),
    });

    if (res.status === 401 || res.status === 403) {
      throw new GeminiQuotaAuthError("Cookie 已失效，请在浏览器重新登录后复制最新 Cookie", "cookie_invalid");
    }
    if (!res.ok) return false;

    await this.captureResponseCookies(res, { markRotated: true });
    await this.pullSessionAuthCookies({ markRotated: true });
    return true;
  }

  private async setSessionCookie(name: string, value: string, expirationDate: number): Promise<void> {
    const target = classifyGoogleCookieTarget(name);
    try {
      await this.ses.cookies.set({
        ...target,
        name,
        value,
        expirationDate,
      });
    } catch {
      // Skip individual malformed cookie pairs without failing the whole sync.
    }
  }

  private async getRelevantSessionCookies(): Promise<Cookie[]> {
    const [googleCookies, geminiCookies] = await Promise.all([
      this.ses.cookies.get({ domain: "google.com" }).catch(() => [] as Cookie[]),
      this.ses.cookies.get({ domain: "gemini.google.com" }).catch(() => [] as Cookie[]),
    ]);
    const seen = new Set<string>();
    const combined: Cookie[] = [];
    for (const c of [...googleCookies, ...geminiCookies]) {
      const key = `${c.domain ?? ""}|${c.path ?? ""}|${c.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push(c);
    }
    return combined;
  }

  private async syncCookiesToSession(options: { resetExisting?: boolean } = {}): Promise<void> {
    const cookie = this.cookieStore.load();
    if (!cookie) {
      this.cookiesSynced = false;
      return;
    }
    const expirationDate = Math.floor(Date.now() / 1000) + PERSISTENT_COOKIE_TTL_SECONDS;
    this.isSyncingCookies = true;
    try {
      if (options.resetExisting) {
        await this.ses.clearStorageData({ storages: ["cookies"] }).catch(() => undefined);
      }
      for (const [name, value] of parseCookieHeader(cookie).entries()) {
        if (!value) continue;
        await this.setSessionCookie(name, value, expirationDate);
      }
      this.cookiesSynced = true;
    } finally {
      this.isSyncingCookies = false;
    }
  }

  private async ensureSessionSynced(): Promise<void> {
    if (this.cookiesSynced) return;
    const record = this.cookieStore.loadRecord();
    if (!record) return;

    const sessionCookies = await this.getRelevantSessionCookies();
    const storeRootId = getGoogleSessionRootId(record.cookie);
    const sessionRootId = getSessionRootIdFromCookies(sessionCookies);

    if (!sessionRootId || !storeRootId || sessionRootId !== storeRootId) {
      await this.syncCookiesToSession({ resetExisting: true });
      return;
    }

    // Same root session: preserve fresher rotated cookies from the persistent jar
    // instead of downgrading them with an older disk snapshot.
    const updatesFromSession = new Map<string, string>();
    const presentRootNames = new Set<string>();
    const presentHostNames = new Set<string>();
    for (const c of sessionCookies) {
      if (!c.value) continue;
      if (isTrackedGoogleAuthCookieName(c.name)) {
        updatesFromSession.set(c.name, c.value);
      }
      if (isRootGoogleDomain(c.domain)) {
        presentRootNames.add(c.name);
      } else if (c.domain?.toLowerCase() === "gemini.google.com") {
        presentHostNames.add(c.name);
      }
    }

    if (updatesFromSession.size > 0) {
      this.cookieStore.mergeUpdates(updatesFromSession);
    }

    const latestCookie = this.cookieStore.load() ?? record.cookie;
    const expirationDate = Math.floor(Date.now() / 1000) + PERSISTENT_COOKIE_TTL_SECONDS;
    this.isSyncingCookies = true;
    try {
      for (const [name, value] of parseCookieHeader(latestCookie).entries()) {
        if (!value) continue;
        const target = classifyGoogleCookieTarget(name);
        if (target.domain === ".google.com") {
          const needsMigration = !presentRootNames.has(name) && presentHostNames.has(name);
          const needsBackfill = !presentRootNames.has(name);
          if (needsMigration) {
            await this.ses.cookies.remove(`${GEMINI_ORIGIN}/`, name).catch(() => undefined);
          }
          if (needsMigration || needsBackfill) {
            await this.setSessionCookie(name, value, expirationDate);
          }
        } else if (!presentHostNames.has(name)) {
          await this.setSessionCookie(name, value, expirationDate);
        }
      }
      this.cookiesSynced = true;
    } finally {
      this.isSyncingCookies = false;
    }
  }

  private async captureResponseCookies(
    res: Response,
    options: { markRotated?: boolean } = {}
  ): Promise<void> {
    const headers = readSetCookieHeaders(res.headers);
    const updates = extractSetCookieUpdates(headers);
    if (updates.size === 0 && !options.markRotated) return;

    this.cookieStore.mergeUpdates(updates, { markRotated: options.markRotated });
    if (updates.size === 0) return;

    const expirationDate = Math.floor(Date.now() / 1000) + PERSISTENT_COOKIE_TTL_SECONDS;
    this.isSyncingCookies = true;
    try {
      for (const [name, value] of updates.entries()) {
        await this.setSessionCookie(name, value, expirationDate);
      }
    } finally {
      this.isSyncingCookies = false;
    }
  }

  private async pullSessionAuthCookies(options: { markRotated?: boolean } = {}): Promise<void> {
    const record = this.cookieStore.loadRecord();
    if (!record) return;
    const existing = parseCookieHeader(record.cookie);
    const sessionCookies = await this.getRelevantSessionCookies();
    const updates = new Map<string, string>();
    for (const c of sessionCookies) {
      if (!c.value || !isGoogleCookieDomain(c.domain)) continue;
      if (isTrackedGoogleAuthCookieName(c.name) || existing.has(c.name)) {
        // Prefer `.google.com` values if both host-only and root copies exist.
        if (!updates.has(c.name) || isRootGoogleDomain(c.domain)) {
          updates.set(c.name, c.value);
        }
      }
    }
    if (updates.size > 0 || options.markRotated) {
      this.cookieStore.mergeUpdates(updates, { markRotated: options.markRotated });
    }
  }

  private async fetchUsageRawViaRpc(cookie: string): Promise<string> {
    const baseHeaders = {
      Cookie: cookie,
      "User-Agent": this.userAgent,
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    };

    const appRes = await this.ses.fetch(`${GEMINI_ORIGIN}/app`, {
      headers: { ...baseHeaders, Accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(10_000),
    });
    await this.captureResponseCookies(appRes);
    const appHtml = await appRes.text();
    const snlM0e = extractBootstrapString(appHtml, "SNlM0e");
    const cfb2h = extractBootstrapString(appHtml, "cfb2h");
    const fdrFJe = extractBootstrapString(appHtml, "FdrFJe");

    if (appRes.ok && snlM0e) {
      const latestCookie = this.cookieStore.load() ?? cookie;
      const params = new URLSearchParams({
        rpcids: "jSf9Qc",
        "source-path": "/usage",
        hl: "zh-CN",
        rt: "c",
      });
      if (cfb2h) params.set("bl", cfb2h);
      if (fdrFJe) params.set("f.sid", fdrFJe);

      const form = new URLSearchParams();
      form.set("f.req", JSON.stringify([[["jSf9Qc", "[]", null, "generic"]]]));
      form.set("at", snlM0e);

      const rpcRes = await this.ses.fetch(`${GEMINI_ORIGIN}/_/BardChatUi/data/batchexecute?${params.toString()}`, {
        method: "POST",
        headers: {
          ...baseHeaders,
          Cookie: latestCookie,
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "X-Same-Domain": "1",
          Origin: GEMINI_ORIGIN,
          Referer: `${GEMINI_ORIGIN}/usage`,
        },
        body: form.toString(),
        signal: AbortSignal.timeout(10_000),
      });
      await this.captureResponseCookies(rpcRes);
      const rpcText = await rpcRes.text();
      if (rpcRes.ok && rpcText.includes("wrb.fr")) {
        // Validate immediately: a rotated RPC returning [7] should skip the SPA HTML
        // shell fetch and fall back straight to the hidden usage page.
        parseGeminiUsagePayload(rpcText);
        return rpcText;
      }
    }

    const latestCookie = this.cookieStore.load() ?? cookie;
    const usageRes = await this.ses.fetch(`${GEMINI_ORIGIN}/usage`, {
      headers: { ...baseHeaders, Cookie: latestCookie, Accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(10_000),
    });
    await this.captureResponseCookies(usageRes);
    return await usageRes.text();
  }

  private async fetchUsageViaHiddenPage(): Promise<GeminiQuotaWindow[]> {
    await this.ensureSessionSynced();

    const win = new BrowserWindow({
      show: false,
      width: 1100,
      height: 800,
      webPreferences: {
        session: this.ses,
        nodeIntegration: false,
        contextIsolation: true,
        backgroundThrottling: false,
      },
    });
    win.webContents.setUserAgent(this.userAgent);

    let lastBodySample = "";
    try {
      void win.loadURL(`${GEMINI_ORIGIN}/usage?hl=zh-CN`).catch(() => undefined);

      for (let attempt = 0; attempt < PAGE_POLL_MAX_ATTEMPTS; attempt++) {
        await delay(PAGE_POLL_INTERVAL_MS);
        if (win.isDestroyed()) break;

        const probe = (await win.webContents
          .executeJavaScript(PROBE_USAGE_PAGE_SCRIPT)
          .catch(() => null)) as {
          href: string;
          items: GeminiUsageElementSnapshot[];
          bodySample: string;
        } | null;

        if (!probe) continue;
        if (/accounts\.google\.com/.test(probe.href)) {
          throw new GeminiQuotaAuthError("Cookie 已过期，请在浏览器重新登录后复制最新 Cookie", "cookie_expired");
        }
        if (probe.items.length > 0) {
          try {
            return extractWindowsFromUsageElements(probe.items);
          } catch {
            // Cards mounted but text still rendering; keep polling briefly.
          }
        }
        lastBodySample = probe.bodySample;
      }

      if (/登录|Sign in/i.test(lastBodySample) && !/发起新对话|New chat/i.test(lastBodySample)) {
        throw new GeminiQuotaAuthError("Cookie 已过期，请在浏览器重新登录后复制最新 Cookie", "cookie_expired");
      }
      const pageHint = lastBodySample ? lastBodySample.slice(0, 80) : null;
      throw new GeminiQuotaError(
        "usage_timeout",
        `读取 Gemini 用量页超时${pageHint ? `（页面提示：${pageHint}）` : "，请确认系统代理可访问 gemini.google.com"}`,
        pageHint
      );
    } finally {
      await this.pullSessionAuthCookies().catch(() => undefined);
      if (!win.isDestroyed()) win.destroy();
    }
  }

  async clearSession(): Promise<void> {
    this.cookieStore.clear();
    this.cookiesSynced = false;
    await this.ses.clearStorageData();
    await this.ses.clearCache();
  }
}
