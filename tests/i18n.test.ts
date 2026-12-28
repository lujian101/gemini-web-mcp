import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import {
  DICTIONARIES,
  LOCALE_PREFERENCES,
  RESOLVED_LOCALES,
  enUS,
  extractTranslationPlaceholders,
  normalizeLocalePreference,
  resolveLocale,
  translate,
  zhCN,
  type TranslationKey,
} from "../src/core/i18n.js";
import { UserConfigStore } from "../src/core/user-config.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";
import {
  buildTrayDebugNote,
  buildTrayMenuTexts,
  buildTrayQuotaContent,
  buildTrayTooltip,
} from "../src/electron/tray-content.js";
import { buildCommunicationGuide, type CommunicationGuideInput } from "../src/core/communication-guide.js";
import { buildActivityReplay, redactReplayText } from "../src/core/activity-replay.js";
import type { ActivityEntry } from "../src/core/projects.js";
import { buildAgentSetupPrompt } from "../renderer/src/utils/agentSetupPrompt.js";
import {
  buildLesson,
  getApprovalInfo,
  getCases,
  getReturnExplanation,
  getStationInfo,
  type Scenario,
} from "../renderer/src/learning/lessons.js";

const CJK_PATTERN = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;
const REDIRECT_URI = "https://oauth-redirect.googleusercontent.com/r/i18n-test";

class DenyPrompter implements ApprovalPrompter {
  async ask(_request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    return "deny";
  }
}

function makeTempDir(prefix = "gemini-i18n-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
  return { verifier, challenge };
}

async function startHub(stateDir: string, systemLocale: string) {
  const hub = new HubService({
    port: 0,
    stateDir,
    configPath: path.join(stateDir, "config.json"),
    publicBaseUrl: null,
    defaultGlobalRoot: path.join(stateDir, "skills"),
    systemLocale,
    prompter: new DenyPrompter(),
    log: () => undefined,
  });
  const port = await hub.start();
  return { hub, baseUrl: `http://127.0.0.1:${port}` };
}

async function registerOAuthClient(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "I18nTest",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "client_secret_post",
    }),
  });
  expect(res.status).toBe(201);
  const json = (await res.json()) as { client_id: string };
  return json.client_id;
}

async function fetchAuthorizePage(baseUrl: string, clientId: string): Promise<string> {
  const { challenge } = makePkce();
  const url = new URL(`${baseUrl}/oauth/authorize`);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", REDIRECT_URI);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  const res = await fetch(url);
  expect(res.status).toBe(200);
  return await res.text();
}

describe("共享中英文词典与语言偏好", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  afterEach(async () => {
    for (const hub of hubs.splice(0)) {
      try {
        await hub.close();
      } catch {
        // ignore cleanup failure in tests
      }
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("中英文词典键集合、插值占位符完全对称且无空值", () => {
    expect(LOCALE_PREFERENCES).toEqual(["system", "zh-CN", "en-US"]);
    expect(RESOLVED_LOCALES).toEqual(["zh-CN", "en-US"]);
    expect(Object.keys(DICTIONARIES).sort()).toEqual([...RESOLVED_LOCALES].sort());
    const zhKeys = Object.keys(zhCN).sort();
    const enKeys = Object.keys(enUS).sort();
    expect(enKeys).toEqual(zhKeys);
    expect(Object.keys(DICTIONARIES["zh-CN"]).sort()).toEqual(zhKeys);
    expect(Object.keys(DICTIONARIES["en-US"]).sort()).toEqual(zhKeys);

    for (const key of zhKeys as TranslationKey[]) {
      expect(zhCN[key].trim().length, `中文词条 ${key} 不能为空`).toBeGreaterThan(0);
      expect(enUS[key].trim().length, `英文词条 ${key} 不能为空`).toBeGreaterThan(0);
      expect(extractTranslationPlaceholders(enUS[key]), `词条 ${key} 占位符应一致`).toEqual(
        extractTranslationPlaceholders(zhCN[key])
      );
      expect(enUS[key], `英文词条 ${key} 不应残留中文`).not.toMatch(CJK_PATTERN);
    }
  });

  it("翻译函数按目标语言插值并保留未知占位符", () => {
    expect(translate("zh-CN", "toast.pairingWindowOpened", { minutes: 2 })).toBe(
      "已开启 2 分钟配对窗口"
    );
    expect(translate("en-US", "toast.pairingWindowOpened", { minutes: 2 })).toBe(
      "Opened a 2-minute pairing window"
    );
    expect(translate("en-US", "oauth.requestLine", { device: "demo-box" })).toBe(
      "Gemini Web is requesting to connect to this device: demo-box."
    );
    expect(translate("en-US", "toast.copied")).toContain("{label}");
    expect(translate("zh-CN", "oauth.error.requestExpired")).toContain("授权请求已过期");
    expect(translate("zh-CN", "oauth.error.unknownClient")).toContain("client_id");
    expect(translate("en-US", "oauth.error.requestExpired")).toContain(
      "Authorization request expired"
    );
    expect(translate("en-US", "toast.quotaConnected")).toBe("Gemini Web quota connected");
  });

  it("语言偏好只接受系统与两种受支持语言，非法值回退为跟随系统", () => {
    expect(normalizeLocalePreference("system")).toBe("system");
    expect(normalizeLocalePreference("zh-CN")).toBe("zh-CN");
    expect(normalizeLocalePreference("en-US")).toBe("en-US");
    expect(normalizeLocalePreference("fr-FR")).toBe("system");
    expect(normalizeLocalePreference("")).toBe("system");
    expect(normalizeLocalePreference(null)).toBe("system");
    expect(normalizeLocalePreference(42)).toBe("system");
    expect(normalizeLocalePreference({ locale: "en-US" })).toBe("system");
  });

  it("跟随系统时中文系统解析为 zh-CN，其余系统解析为 en-US", () => {
    expect(resolveLocale("system", "zh-CN")).toBe("zh-CN");
    expect(resolveLocale("system", "zh-TW")).toBe("zh-CN");
    expect(resolveLocale("system", "ZH-Hans-CN")).toBe("zh-CN");
    expect(resolveLocale("system", "zh")).toBe("zh-CN");
    expect(resolveLocale("system", "en-US")).toBe("en-US");
    expect(resolveLocale("system", "fr-FR")).toBe("en-US");
    expect(resolveLocale("system", "ja-JP")).toBe("en-US");
    expect(resolveLocale("system", "")).toBe("en-US");
    expect(resolveLocale("system", "en")).toBe("en-US");
    expect(resolveLocale("zh-CN", "en-US")).toBe("zh-CN");
    expect(resolveLocale("en-US", "zh-CN")).toBe("en-US");
    expect(resolveLocale("invalid", "zh-CN")).toBe("zh-CN");
  });

  it("外部配置持久化 locale 偏好，非法值加载与更新都回退为 system", () => {
    const stateDir = makeTempDir();
    tempDirs.push(stateDir);
    const configPath = path.join(stateDir, "config.json");
    const store = new UserConfigStore(stateDir);
    expect(store.getConfigPath()).toBe(configPath);
    expect(store.get().locale).toBe("system");

    store.update({ locale: "en-US" });
    expect(store.get().locale).toBe("en-US");
    expect(new UserConfigStore(stateDir, configPath).get().locale).toBe("en-US");

    store.update({ locale: "zh-CN" });
    expect(new UserConfigStore(stateDir, configPath).get().locale).toBe("zh-CN");

    // 直接写盘非法值与更新接口非法值均安全回退
    fs.writeFileSync(configPath, JSON.stringify({ ...store.get(), locale: "fr-FR" }, null, 2));
    expect(new UserConfigStore(stateDir, configPath).get().locale).toBe("system");
    store.update({ locale: "not-a-locale" as never });
    expect(store.get().locale).toBe("system");
  });

  it("示例配置文件包含默认 system 语言偏好并可被配置存储读取", () => {
    const example = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "config.example.json"), "utf8")
    ) as { locale?: unknown };
    expect(example.locale).toBe("system");

    const stateDir = makeTempDir();
    tempDirs.push(stateDir);
    const target = path.join(stateDir, "config.json");
    fs.copyFileSync(path.resolve(process.cwd(), "config.example.json"), target);
    expect(new UserConfigStore(stateDir, target).get().locale).toBe("system");
  });

  it("HubService 快照暴露解析后的语言，切换偏好后热更新", async () => {
    const stateDir = makeTempDir();
    tempDirs.push(stateDir);
    const { hub } = await startHub(stateDir, "en-US");
    hubs.push(hub);

    expect(hub.getSnapshot(false).resolvedLocale).toBe("en-US");
    expect(hub.getSnapshot(false).config.locale).toBe("system");

    hub.updateConfig({ locale: "zh-CN" });
    expect(hub.getSnapshot(false).resolvedLocale).toBe("zh-CN");
    expect(hub.getSnapshot(false).config.locale).toBe("zh-CN");

    hub.updateConfig({ locale: "en-US" });
    expect(hub.getSnapshot(false).resolvedLocale).toBe("en-US");

    hub.updateConfig({ locale: "system" });
    expect(hub.getSnapshot(false).resolvedLocale).toBe("en-US");

    const zhStateDir = makeTempDir();
    tempDirs.push(zhStateDir);
    const { hub: zhHub } = await startHub(zhStateDir, "zh-CN");
    hubs.push(zhHub);
    expect(zhHub.getSnapshot(false).resolvedLocale).toBe("zh-CN");
    zhHub.updateConfig({ locale: "en-US" });
    expect(zhHub.getSnapshot(false).resolvedLocale).toBe("en-US");
    zhHub.updateConfig({ locale: "system" });
    expect(zhHub.getSnapshot(false).resolvedLocale).toBe("zh-CN");
  });

  it("OAuth 配对授权页按当前生效语言输出中英文 HTML 并即时切换", async () => {
    const stateDir = makeTempDir();
    tempDirs.push(stateDir);
    const { hub, baseUrl } = await startHub(stateDir, "en-US");
    hubs.push(hub);
    hub.createPairingWindow();
    const clientId = await registerOAuthClient(baseUrl);

    const enPage = await fetchAuthorizePage(baseUrl, clientId);
    expect(enPage).toContain('lang="en-US"');
    expect(enPage).toContain("<title>Gemini Web MCP Pairing Authorization</title>");
    expect(enPage).toContain("Gemini Web MCP Connection Authorization");
    expect(enPage).toContain("Authorize connection");
    expect(enPage).toContain("Enter the one-time pairing code shown in the desktop hub");
    expect(enPage).not.toMatch(CJK_PATTERN);

    // 热切换为简体中文后下一次请求立即输出中文页面
    hub.updateConfig({ locale: "zh-CN" });
    const zhPage = await fetchAuthorizePage(baseUrl, clientId);
    expect(zhPage).toContain('lang="zh-CN"');
    expect(zhPage).toContain("<title>Gemini Web MCP 配对授权</title>");
    expect(zhPage).toContain("Gemini Web MCP 连接授权");
    expect(zhPage).toContain("授权连接");
    expect(zhPage).toContain("请输入桌面中枢中显示的一次性配对码（用后立即失效）。");

    // 恢复跟随系统后回到英文
    hub.updateConfig({ locale: "system" });
    expect(await fetchAuthorizePage(baseUrl, clientId)).toContain(
      "Gemini Web MCP Connection Authorization"
    );

    // 配对失败错误也按当前语言渲染
    const requestId = enPage.match(/name="request_id" value="([^"]+)"/)![1];
    const failRes = await fetch(`${baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request_id: requestId, pairing_code: "WRONG-CODE" }).toString(),
      redirect: "manual",
    });
    expect(failRes.status).toBe(401);
    const failHtml = await failRes.text();
    expect(failHtml).toContain("Incorrect pairing code.");
    expect(failHtml).toContain('lang="en-US"');
    expect(failHtml).not.toMatch(CJK_PATTERN);

    // 暂停状态提示同样双语
    hub.setPaused(true);
    const pausedEn = await fetchAuthorizePage(baseUrl, clientId);
    expect(pausedEn).toContain("The service is currently paused in the desktop hub.");
    hub.updateConfig({ locale: "zh-CN" });
    const pausedZh = await fetchAuthorizePage(baseUrl, clientId);
    expect(pausedZh).toContain("服务当前已在桌面端暂停接入");
  });

  it("OAuth 配对授权页在中文系统默认语言与显式英文偏好下分别输出对应语言", async () => {
    const zhDir = makeTempDir();
    tempDirs.push(zhDir);
    const { hub: zhHub, baseUrl: zhBaseUrl } = await startHub(zhDir, "zh-CN");
    hubs.push(zhHub);
    zhHub.createPairingWindow();
    const zhClient = await registerOAuthClient(zhBaseUrl);
    const zhPage = await fetchAuthorizePage(zhBaseUrl, zhClient);
    expect(zhPage).toContain('lang="zh-CN"');
    expect(zhPage).toContain("Gemini Web MCP 连接授权");
    expect(zhPage).toContain("授权连接");

    const enDir = makeTempDir();
    tempDirs.push(enDir);
    const { hub: enHub, baseUrl: enBaseUrl } = await startHub(enDir, "zh-CN");
    hubs.push(enHub);
    enHub.createPairingWindow();
    const enClient = await registerOAuthClient(enBaseUrl);
    enHub.updateConfig({ locale: "en-US" });
    const enPage = await fetchAuthorizePage(enBaseUrl, enClient);
    expect(enPage).toContain('lang="en-US"');
    expect(enPage).toContain("Authorize connection");
  });
});

describe("系统托盘文案构造函数的双语输出", () => {
  const resetAt = new Date(2026, 11, 26, 14, 30, 0, 0).getTime();

  it("额度剩余摘要与菜单项按中英文输出且英文无中文残留", () => {
    const snapshot = {
      quota: {
        status: "ready" as const,
        windows: [
          { kind: "five_hour" as const, remainingPercent: 75, resetsAt: resetAt },
          { kind: "weekly" as const, remainingPercent: 40, resetsAt: resetAt },
        ],
        updatedAt: resetAt,
        errorMessage: null,
      },
    };

    const zh = buildTrayQuotaContent(snapshot, "zh-CN");
    expect(zh.tooltipSuffix).toBe(" | 5h 75% · 周 40%");
    expect(zh.items.map((item) => item.label)).toEqual([
      "5 小时额度：剩余 75% · 14:30 重置",
      "本周额度：剩余 40% · 12月26日 14:30 重置",
      "刷新额度",
    ]);
    expect(zh.items.map((item) => [item.id, item.enabled])).toEqual([
      ["five-hour", false],
      ["weekly", false],
      ["refresh", true],
    ]);

    const en = buildTrayQuotaContent(snapshot, "en-US");
    expect(en.tooltipSuffix).toBe(" | 5h 75% · weekly 40%");
    expect(en.items.map((item) => item.label)).toEqual([
      "5-hour quota: Remaining 75% · resets at 14:30",
      "Weekly quota: Remaining 40% · resets Dec 26, 14:30",
      "Refresh quota",
    ]);
    expect(JSON.stringify(en)).not.toMatch(CJK_PATTERN);
  });

  it("未接入、加载中、读取失败与待刷新额度状态均支持中英文", () => {
    const loggedOut = {
      quota: { status: "logged_out" as const, windows: [], updatedAt: null, errorMessage: null },
    };
    expect(buildTrayQuotaContent(loggedOut, "zh-CN").items[0]!.label).toBe(
      "Gemini Web 额度：未接入（点击粘贴 Cookie）"
    );
    expect(buildTrayQuotaContent(loggedOut, "en-US").items[0]!.label).toBe(
      "Gemini Web quota: Not connected (click to paste cookie)"
    );
    expect(buildTrayQuotaContent({ quota: null }, "en-US").items[0]!.label).toBe(
      "Gemini Web quota: Not connected (click to paste cookie)"
    );

    const loading = {
      quota: { status: "loading" as const, windows: [], updatedAt: null, errorMessage: null },
    };
    expect(buildTrayQuotaContent(loading, "zh-CN").items.map((item) => item.label)).toEqual([
      "正在读取 Gemini Web 额度…",
      "重试读取额度",
    ]);
    expect(buildTrayQuotaContent(loading, "en-US").items.map((item) => item.label)).toEqual([
      "Loading Gemini Web quota…",
      "Retry reading quota",
    ]);

    const failed = {
      quota: {
        status: "error" as const,
        windows: [],
        updatedAt: null,
        errorMessage: "boom",
      },
    };
    expect(buildTrayQuotaContent(failed, "zh-CN").items[0]!.label).toBe("额度读取失败：boom");
    expect(buildTrayQuotaContent(failed, "en-US").items[0]!.label).toBe(
      "Failed to read quota: boom"
    );

    const stale = {
      quota: {
        status: "stale" as const,
        windows: [{ kind: "five_hour" as const, remainingPercent: 55, resetsAt: null }],
        updatedAt: resetAt,
        errorMessage: null,
      },
    };
    expect(buildTrayQuotaContent(stale, "zh-CN").items[0]!.label).toBe(
      "5 小时额度：剩余 55%（待刷新）"
    );
    const staleEn = buildTrayQuotaContent(stale, "en-US");
    expect(staleEn.items[0]!.label).toBe("5-hour quota: Remaining 55% (stale)");
    expect(staleEn.items[1]!.label).toBe("Weekly quota: No data (stale)");
    expect(staleEn.tooltipSuffix).toBe(" | 5h 55% · weekly --");
    expect(JSON.stringify(staleEn)).not.toMatch(CJK_PATTERN);
  });

  it("悬停提示、调试提示与右键菜单标签随语言切换", () => {
    const quotaZh = buildTrayQuotaContent(
      {
        quota: {
          status: "ready",
          windows: [{ kind: "five_hour", remainingPercent: 80, resetsAt: null }],
          updatedAt: null,
          errorMessage: null,
        },
      },
      "zh-CN"
    );
    const quotaEn = buildTrayQuotaContent(
      {
        quota: {
          status: "ready",
          windows: [{ kind: "five_hour", remainingPercent: 80, resetsAt: null }],
          updatedAt: null,
          errorMessage: null,
        },
      },
      "en-US"
    );

    expect(
      buildTrayTooltip("zh-CN", {
        isPrompting: true,
        paused: false,
        publicBaseUrl: null,
        port: 48800,
        quotaSuffix: quotaZh.tooltipSuffix,
        debugNote: "",
      })
    ).toBe("Gemini Web MCP — 等待桌面审批");
    expect(
      buildTrayTooltip("en-US", {
        isPrompting: true,
        paused: false,
        publicBaseUrl: null,
        port: 48800,
        quotaSuffix: quotaEn.tooltipSuffix,
        debugNote: "",
      })
    ).toBe("Gemini Web MCP — Waiting for desktop approval");

    expect(
      buildTrayTooltip("zh-CN", {
        isPrompting: false,
        paused: true,
        publicBaseUrl: null,
        port: 48800,
        quotaSuffix: "",
        debugNote: "",
      })
    ).toBe("Gemini Web MCP — 已暂停公网接入");
    expect(
      buildTrayTooltip("en-US", {
        isPrompting: false,
        paused: true,
        publicBaseUrl: null,
        port: 48800,
        quotaSuffix: "",
        debugNote: "",
      })
    ).toBe("Gemini Web MCP — Public access paused");

    const zhDebug = buildTrayDebugNote("zh-CN", true, 9222, true);
    const enDebug = buildTrayDebugNote("en-US", true, 9222, false);
    expect(zhDebug).toBe("（调试 CDP 9222 已就绪）");
    expect(enDebug).toBe(" (Debug CDP 9222 not ready)");
    expect(buildTrayDebugNote("en-US", false, 9222, true)).toBe("");

    expect(
      buildTrayTooltip("zh-CN", {
        isPrompting: false,
        paused: false,
        publicBaseUrl: null,
        port: 48800,
        quotaSuffix: quotaZh.tooltipSuffix,
        debugNote: zhDebug,
      })
    ).toBe(
      "Gemini Web MCP — 运行中 (127.0.0.1:48800) | 5h 80% · 周 --（调试 CDP 9222 已就绪）"
    );
    const enRunning = buildTrayTooltip("en-US", {
      isPrompting: false,
      paused: false,
      publicBaseUrl: "https://demo.ts.net",
      port: 48800,
      quotaSuffix: quotaEn.tooltipSuffix,
      debugNote: enDebug,
    });
    expect(enRunning).toBe(
      "Gemini Web MCP — Running (https://demo.ts.net) | 5h 80% · weekly -- (Debug CDP 9222 not ready)"
    );
    expect(enRunning).not.toMatch(CJK_PATTERN);

    const zhMenu = buildTrayMenuTexts("zh-CN", {
      paused: false,
      pairingMinutes: 2,
      funnelOn443: false,
      cdpPort: 9222,
      inspectPort: 9229,
    });
    expect(zhMenu).toEqual({
      openHub: "打开管理中枢",
      togglePause: "暂停公网接入",
      pairingWindow: "开启 2 分钟配对窗口",
      funnel: "开启 Tailscale Funnel (443)",
      debugMode: "调试模式（CDP 9222 + 主进程 9229）",
      quit: "退出 Gemini Web MCP",
    });

    const enMenu = buildTrayMenuTexts("en-US", {
      paused: true,
      pairingMinutes: 2,
      funnelOn443: true,
      cdpPort: 9222,
      inspectPort: 9229,
    });
    expect(enMenu).toEqual({
      openHub: "Open Hub",
      togglePause: "Resume public access",
      pairingWindow: "Open 2-minute pairing window",
      funnel: "Turn off Tailscale Funnel (443)",
      debugMode: "Debug mode (CDP 9222 + main process 9229)",
      quit: "Quit Gemini Web MCP",
    });
    expect(JSON.stringify(enMenu)).not.toMatch(CJK_PATTERN);
  });
});

describe("通信说明图、只读回放、提示词与学习案例的双语一致性", () => {
  const sampleGuideInput: CommunicationGuideInput = {
    generatedAt: Date.UTC(2026, 11, 27, 8, 0, 0),
    host: "127.0.0.1",
    port: 4872,
    paused: false,
    publicBaseUrl: "https://example.tailnet.ts.net",
    mcpUrl: "https://example.tailnet.ts.net/mcp",
    domainMode: "tailscale-auto",
    funnel: { available: true, funnelOn443: true, publicUrl: "https://example.tailnet.ts.net" },
    tailscale: {
      cliInstalled: true,
      online: true,
      funnelOn443: true,
      hasFunnelCap: true,
      dnsName: "example.tailnet.ts.net",
    },
    lastPublicProbe: {
      ok: true,
      url: "https://example.tailnet.ts.net/health",
      status: 200,
      latencyMs: 85,
      observedAt: Date.UTC(2026, 11, 27, 7, 59, 0),
    },
    tokenCount: 1,
    refreshTokenCount: 1,
    clientCount: 1,
    pairingActive: true,
    activePairing: { expiresAt: Date.UTC(2026, 11, 27, 8, 2, 0) },
    approvalTimeoutSeconds: 15,
    writeGrantMinutes: 30,
    pairingTtlMinutes: 2,
    recordPayloadPreview: true,
    customRedlinesCount: 2,
    timedWriteGrantCount: 1,
    projectSessionReadGrantCount: 1,
    directoryGrantCount: 3,
    mcpBridges: {
      connectedCount: 1,
      enabledCount: 1,
      sessionGrantsCount: 1,
      totalToolsCount: 4,
      servers: [{ id: "demo", enabled: true, status: "connected" }],
    },
    projects: [{ id: "p1", name: "Demo", readMode: "auto", writeMode: "ask", commandMode: "ask" }],
  };

  it("通信说明图在英文模式下覆盖全部关键分支且零中文残留、状态一致", () => {
    const scenarios: CommunicationGuideInput[] = [
      sampleGuideInput,
      { ...sampleGuideInput, publicBaseUrl: null, mcpUrl: undefined, lastPublicProbe: null },
      { ...sampleGuideInput, lastPublicProbe: null, pairingActive: false, activePairing: null },
      {
        ...sampleGuideInput,
        publicBaseUrl: "https://custom.example.org",
        mcpUrl: "https://custom.example.org/mcp",
        domainMode: "custom",
        paused: true,
        lastPublicProbe: {
          ok: false,
          url: "https://old.example.tailnet.ts.net/health",
          status: 502,
          latencyMs: 320,
          error: "bad gateway",
          observedAt: Date.UTC(2026, 11, 27, 7, 50, 0),
        },
      },
      {
        ...sampleGuideInput,
        domainMode: "custom",
        lastPublicProbe: {
          ok: false,
          url: "https://example.tailnet.ts.net/health",
          status: 503,
          latencyMs: 140,
          error: "service paused",
          observedAt: Date.UTC(2026, 11, 27, 7, 58, 0),
        },
      },
    ];

    for (const input of scenarios) {
      const zh = buildCommunicationGuide(input, "zh-CN");
      const en = buildCommunicationGuide(input, "en-US");
      expect(en.nodes).toHaveLength(8);
      expect(en.activeSchemeId).toBe(zh.activeSchemeId);
      expect(en.nodes.map((n) => [n.id, n.order, n.statusKind, n.tone, n.observedAt])).toEqual(
        zh.nodes.map((n) => [n.id, n.order, n.statusKind, n.tone, n.observedAt])
      );
      expect(en.schemes.map((s) => [s.id, s.isActive])).toEqual(
        zh.schemes.map((s) => [s.id, s.isActive])
      );
      expect(en.channels.map((c) => [c.id, c.managedByKind, c.statusKind])).toEqual(
        zh.channels.map((c) => [c.id, c.managedByKind, c.statusKind])
      );
      expect(JSON.stringify(en)).not.toMatch(CJK_PATTERN);
    }
  });

  it("只读活动回放保持单参数与零运行时依赖，英文模式覆盖全部分支无中文残留且状态一致", () => {
    expect(buildActivityReplay.length).toBe(1);
    const base: ActivityEntry = {
      id: "replay-i18n-1",
      timestamp: Date.UTC(2026, 11, 27, 8, 0, 0),
      tool: "write_file",
      operationType: "write",
      target: "C:\\Projects\\demo\\README.md",
      projectName: "demo",
      status: "allowed",
      approvalSource: "allow_once",
      waitMs: 120,
      durationMs: 260,
      execution: "succeeded",
      summary: "ok",
      decision: {
        verdict: "allowed",
        effect: { kind: "single", subject: "C:\\Projects\\demo\\README.md" },
        prompt: {
          timeoutSeconds: 15,
          origin: "Gemini Web",
          reason: "Project asks before writing",
          options: [
            { id: "allow_once", label: "Allow once", impact: "One write", validity: "This call" },
            { id: "deny", label: "Deny", impact: "No change", validity: "No grant" },
          ],
        },
      },
      argsPreview: '{"path":"README.md"}',
      responsePreview: "written",
      responseChars: 7,
      responseTruncated: false,
    };

    const entries: ActivityEntry[] = [
      base,
      { ...base, id: "r-not-decided", approvalSource: "not_decided", decision: undefined, execution: "not_run", waitMs: 0, status: "error", summary: "invalid args" },
      { ...base, id: "r-redline", approvalSource: "redline", decision: { verdict: "denied" }, execution: "not_run", waitMs: 0, status: "blocked", summary: "secret file" },
      { ...base, id: "r-timeout", approvalSource: "timeout", decision: { verdict: "denied", prompt: { timeoutSeconds: 15, origin: "Gemini Web", reason: "ask", options: [] } }, execution: "not_run", waitMs: 15000, status: "denied", summary: "timeout" },
      { ...base, id: "r-prompt-err", approvalSource: "prompt_error", decision: { verdict: "denied" }, execution: "not_run", waitMs: 50, status: "denied", summary: "popup error" },
      { ...base, id: "r-bridge-fail", operationType: "mcp_bridge", tool: "call_bridged_tool", approvalSource: "mcp_bridge_auto", waitMs: 0, execution: "failed", status: "error", summary: "upstream error" },
      { ...base, id: "r-bridge-unknown", operationType: "mcp_bridge", tool: "call_bridged_tool", approvalSource: "mcp_bridge_session", waitMs: 0, execution: "unknown", status: "error", summary: "bridge timeout" },
      { ...base, id: "r-legacy", approvalSource: "cached", decision: undefined, execution: undefined, waitMs: 0, durationMs: undefined, argsPreview: undefined, responsePreview: undefined, status: "allowed", summary: "legacy ok" },
    ];

    for (const entry of entries) {
      const zh = buildActivityReplay(entry, "zh-CN");
      const en = buildActivityReplay(entry, "en-US");
      expect(en.steps).toHaveLength(7);
      expect(en.steps.map((s) => [s.id, s.order, s.status, s.promptWaitMs])).toEqual(
        zh.steps.map((s) => [s.id, s.order, s.status, s.promptWaitMs])
      );
      expect(en.totalDurationMs).toBe(zh.totalDurationMs);
      expect(JSON.stringify(en)).not.toMatch(CJK_PATTERN);
    }
    expect(redactReplayText("a".repeat(9_000), "en-US")).not.toMatch(CJK_PATTERN);
  });

  it("Agent 自动配置提示词与学习案例在英文模式下零中文残留", () => {
    const prompt = buildAgentSetupPrompt(
      {
        host: "127.0.0.1",
        port: 4872,
        config: { domainMode: "tailscale-auto" } as never,
        publicBaseUrl: "https://example.tailnet.ts.net",
        tailscale: {
          cliInstalled: true,
          online: true,
          dnsName: "example.tailnet.ts.net",
          hasHttpsCap: true,
          hasFunnelCap: true,
          funnelOn443: true,
        } as never,
      },
      "en-US"
    );
    expect(prompt).not.toMatch(CJK_PATTERN);

    const enCases = getCases("en-US");
    expect(JSON.stringify(enCases)).not.toMatch(CJK_PATTERN);
    expect(JSON.stringify(getStationInfo("en-US"))).not.toMatch(CJK_PATTERN);
    expect(JSON.stringify(getApprovalInfo("en-US"))).not.toMatch(CJK_PATTERN);
    expect(JSON.stringify(getReturnExplanation("en-US"))).not.toMatch(CJK_PATTERN);
    for (const scenario of Object.keys(enCases) as Scenario[]) {
      expect(JSON.stringify(buildLesson(scenario, null, "en-US"))).not.toMatch(CJK_PATTERN);
      expect(JSON.stringify(buildLesson(scenario, "allow", "en-US"))).not.toMatch(CJK_PATTERN);
      expect(JSON.stringify(buildLesson(scenario, "deny", "en-US"))).not.toMatch(CJK_PATTERN);
    }
  });
});
