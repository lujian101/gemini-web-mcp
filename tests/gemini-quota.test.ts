import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GeminiCookieStore,
  GeminiQuotaAuthError,
  GeminiQuotaService,
  classifyGoogleCookieTarget,
  extractSetCookieUpdates,
  extractWindowsFromUsageElements,
  getGoogleSessionRootId,
  mergeCookieHeader,
  parseCookieHeader,
  parseGeminiCookieInput,
  parseGeminiUsagePayload,
  readSetCookieHeaders,
  serializeCookieMap,
  type GeminiQuotaAdapter,
} from "../src/core/gemini-quota.js";

function buildBatchExecuteBody(payload: unknown, rpcId = "jSf9Qc"): string {
  const frames = JSON.stringify([["wrb.fr", rpcId, JSON.stringify(payload), null, null, null, "generic"]]);
  return `)]}'\n\n${Buffer.byteLength(frames, "utf8")}\n${frames}`;
}

describe("Gemini Web 额度解析与状态管理", () => {
  it("从 batchexecute jSf9Qc 响应解析 5 小时窗口与 7 天周限额的剩余比例和重置时间", () => {
    const payload = [
      2,
      [
        [1800, 0.25, 1, [[1_800_000_000, 0]]],
        [4800, 0.6, 2, [[1_800_500_000, 0]]],
      ],
      false,
      [[true]],
    ];
    const windows = parseGeminiUsagePayload(buildBatchExecuteBody(payload));
    expect(windows).toEqual([
      { kind: "five_hour", remainingPercent: 75, resetsAt: 1_800_000_000_000 },
      { kind: "weekly", remainingPercent: 40, resetsAt: 1_800_500_000_000 },
    ]);
  });

  it("支持从 /usage 服务端渲染 HTML 内嵌的 getUsageInfo 回退解析", () => {
    const html = `<!doctype html><html><body><script>window.getUsageInfo(${JSON.stringify([
      1,
      [
        [300, 0.5, 1, [[1_800_000_100, 0]]],
        [1000, 0.1, 2, [[1_800_400_000, 0]]],
      ],
    ])});</script></body></html>`;
    const windows = parseGeminiUsagePayload(html);
    expect(windows).toHaveLength(2);
    expect(windows[0]).toEqual({ kind: "five_hour", remainingPercent: 50, resetsAt: 1_800_000_100_000 });
    expect(windows[1]).toEqual({ kind: "weekly", remainingPercent: 90, resetsAt: 1_800_400_000_000 });
  });

  it("遇到错误码 7 或缺失用量记录时抛出登录失效错误", () => {
    const rejected = `)]}'\n\n42\n[["wrb.fr","jSf9Qc",null,null,null,[7],"generic"]]`;
    expect(() => parseGeminiUsagePayload(rejected)).toThrow(GeminiQuotaAuthError);
    expect(() => parseGeminiUsagePayload("<html>Sign in to Google</html>")).toThrow(GeminiQuotaAuthError);
  });

  it("未登录时不发起拉取；登录后成功更新为 ready", async () => {
    const adapter: GeminiQuotaAdapter = {
      hasSession: vi.fn().mockResolvedValue(false),
      fetchUsageWindows: vi.fn(),
      saveCookie: vi.fn(),
      clearSession: vi.fn(),
    };
    const service = new GeminiQuotaService(adapter);
    const snap = await service.refresh();
    expect(snap.status).toBe("logged_out");
    expect(adapter.fetchUsageWindows).not.toHaveBeenCalled();

    vi.mocked(adapter.hasSession).mockResolvedValue(true);
    vi.mocked(adapter.fetchUsageWindows).mockResolvedValue(
      parseGeminiUsagePayload(
        buildBatchExecuteBody([2, [[100, 0.1, 1, [[1_800_000_000, 0]]], [500, 0.2, 2, [[1_800_500_000, 0]]]]])
      )
    );
    const ready = await service.refresh();
    expect(ready.status).toBe("ready");
    expect(ready.windows[0].remainingPercent).toBe(90);
    service.dispose();
  });

  it("网络失败时连续尝试 3 次后保留旧数据并标记 stale，会话失效时标记 logged_out 但保留旧数据", async () => {
    const adapter: GeminiQuotaAdapter = {
      hasSession: vi.fn().mockResolvedValue(true),
      fetchUsageWindows: vi
        .fn()
        .mockResolvedValueOnce(
          parseGeminiUsagePayload(
            buildBatchExecuteBody([2, [[100, 0.1, 1, [[1_800_000_000, 0]]], [500, 0.2, 2, [[1_800_500_000, 0]]]]])
          )
        )
        .mockRejectedValue(new Error("网络连接超时")),
      saveCookie: vi.fn(),
      clearSession: vi.fn(),
    };
    const service = new GeminiQuotaService(adapter, { retryDelayMs: 0 });
    await service.refresh();
    expect(adapter.fetchUsageWindows).toHaveBeenCalledTimes(1);

    const stale = await service.refresh();
    expect(adapter.fetchUsageWindows).toHaveBeenCalledTimes(4);
    expect(stale.status).toBe("stale");
    expect(stale.windows[0].remainingPercent).toBe(90);
    expect(stale.errorMessage).toContain("网络连接超时");
    expect(stale.errorMessage).toContain("已连续尝试 3 次失败");

    vi.mocked(adapter.fetchUsageWindows).mockRejectedValue(new GeminiQuotaAuthError());
    const expired = await service.refresh();
    expect(adapter.fetchUsageWindows).toHaveBeenCalledTimes(7);
    expect(expired.status).toBe("logged_out");
    expect(expired.windows).toHaveLength(2);
    expect(expired.errorMessage).toContain("已连续尝试 3 次失败");
  });

  it("单次刷新连续尝试中成功一次即恢复 ready", async () => {
    const adapter: GeminiQuotaAdapter = {
      hasSession: vi.fn().mockResolvedValue(true),
      fetchUsageWindows: vi
        .fn()
        .mockRejectedValueOnce(new Error("网络连接超时"))
        .mockResolvedValueOnce([
          { kind: "five_hour", remainingPercent: 88, resetsAt: 1_800_000_000_000 },
        ]),
      saveCookie: vi.fn(),
      clearSession: vi.fn(),
    };
    const service = new GeminiQuotaService(adapter, { retryDelayMs: 0 });
    const snap = await service.refresh();
    expect(adapter.fetchUsageWindows).toHaveBeenCalledTimes(2);
    expect(snap.status).toBe("ready");
    expect(snap.windows[0].remainingPercent).toBe(88);
    service.dispose();
  });

  it("从官方用量页 DOM 元素解析当前用量与每周限额的剩余比例及重置时间", () => {
    // 2026-12-21 17:20 本地时间
    const now = new Date(2026, 11, 21, 17, 20, 0).getTime();
    const windows = extractWindowsFromUsageElements(
      [
        { testId: "current-usage", text: "当前用量\ninfo\n已使用 3%\n重置时间：18:50", barWidthPercent: 3 },
        { testId: "weekly-usage", text: "每周限额\n重置时间：12月22日11:50\n已使用 7%", barWidthPercent: 7 },
      ],
      now
    );
    expect(windows).toHaveLength(2);
    expect(windows[0].kind).toBe("five_hour");
    expect(windows[0].remainingPercent).toBe(97);
    expect(new Date(windows[0].resetsAt!).getHours()).toBe(18);
    expect(new Date(windows[0].resetsAt!).getMinutes()).toBe(50);
    expect(new Date(windows[0].resetsAt!).getDate()).toBe(21);

    expect(windows[1].kind).toBe("weekly");
    expect(windows[1].remainingPercent).toBe(93);
    expect(new Date(windows[1].resetsAt!).getMonth()).toBe(11);
    expect(new Date(windows[1].resetsAt!).getDate()).toBe(22);
    expect(new Date(windows[1].resetsAt!).getHours()).toBe(11);
  });

  it("当前用量重置时刻早于当前时间时顺延到次日，并兼容英文文案", () => {
    const now = new Date(2026, 11, 21, 19, 0, 0).getTime();
    const windows = extractWindowsFromUsageElements(
      [
        { testId: "current-usage", text: "Current usage\n3% used\nResets at 18:50" },
        { testId: "weekly-usage", text: "Weekly limit\n7% used\nResets Dec 22, 11:50 AM" },
      ],
      now
    );
    expect(windows[0].remainingPercent).toBe(97);
    expect(new Date(windows[0].resetsAt!).getDate()).toBe(22);
    expect(windows[1].remainingPercent).toBe(93);
    expect(new Date(windows[1].resetsAt!).getHours()).toBe(11);
  });

  it("退出登录清除本机会话并清空额度快照", async () => {
    const adapter: GeminiQuotaAdapter = {
      hasSession: vi.fn().mockResolvedValue(true),
      fetchUsageWindows: vi
        .fn()
        .mockResolvedValue([{ kind: "five_hour", remainingPercent: 90, resetsAt: 1_800_000_000_000 }]),
      saveCookie: vi.fn(),
      clearSession: vi.fn().mockResolvedValue(undefined),
    };
    const service = new GeminiQuotaService(adapter);
    await service.refresh();
    const snap = await service.logout();
    expect(adapter.clearSession).toHaveBeenCalledTimes(1);
    expect(snap.status).toBe("logged_out");
    expect(snap.windows).toEqual([]);
  });
});

describe("Gemini Web Cookie 解析与本机存储", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const makeTempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-cookie-test-"));
    tempDirs.push(dir);
    return dir;
  };

  const validCookie = "SID=abc123; HSID=def456; __Secure-1PSID=g.a1b2c3; __Secure-1PSIDTS=sidts-999";

  it("支持直接粘贴 Cookie 值或带 Cookie: 前缀的请求头", () => {
    expect(parseGeminiCookieInput(validCookie)).toBe(validCookie);
    expect(parseGeminiCookieInput(`Cookie: ${validCookie}`)).toBe(validCookie);
    expect(parseGeminiCookieInput(`  cookie: ${validCookie}  `)).toBe(validCookie);
  });

  it("支持从 Chrome 复制的 bash / cmd 多行 cURL 命令中提取 Cookie", () => {
    const bashCurl = `curl 'https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=jSf9Qc' \\\n  -H 'User-Agent: Mozilla/5.0' \\\n  -H 'Cookie: ${validCookie}' \\\n  --data-raw 'f.req=%5B%5B%5B%5D%5D%5D'`;
    expect(parseGeminiCookieInput(bashCurl)).toBe(validCookie);

    const cmdCurl = `curl "https://gemini.google.com/usage" ^\n  -H ^"Cookie: ${validCookie}^" ^\n  -H ^"Accept: text/html^"`;
    expect(parseGeminiCookieInput(cmdCurl)).toBe(validCookie);
  });

  it("拒绝空内容或缺少 __Secure-1PSID 的 document.cookie 片段并给出明确提示", () => {
    expect(() => parseGeminiCookieInput("")).toThrow("粘贴内容为空");
    expect(() => parseGeminiCookieInput("NID=123; SOCS=abc")).toThrow("__Secure-1PSID");
  });

  it("GeminiCookieStore 将凭据保存在状态目录并支持重载与清除", () => {
    const stateDir = makeTempDir();
    const store = new GeminiCookieStore(stateDir);
    expect(store.load()).toBeNull();

    store.save(`Cookie: ${validCookie}`);
    expect(fs.existsSync(path.join(stateDir, "gemini-web-cookie.json"))).toBe(true);
    expect(new GeminiCookieStore(stateDir).load()).toBe(validCookie);

    store.clear();
    expect(new GeminiCookieStore(stateDir).load()).toBeNull();
  });
});

describe("Gemini Web 额度前台感知刷新策略", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("后台不自动刷新；切回前台时仅在数据缺失或超过 3 分钟未更新时补刷", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T10:00:00Z"));
    const windows = [{ kind: "five_hour" as const, remainingPercent: 90, resetsAt: Date.now() + 3600_000 }];
    const adapter: GeminiQuotaAdapter = {
      hasSession: vi.fn().mockResolvedValue(true),
      fetchUsageWindows: vi.fn().mockImplementation(async () => {
        await Promise.resolve();
        return windows;
      }),
      saveCookie: vi.fn(),
      clearSession: vi.fn(),
    };
    const service = new GeminiQuotaService(adapter);
    service.start();

    // 后台驻留 10 分钟：一次都不拉取
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(adapter.fetchUsageWindows).not.toHaveBeenCalled();

    // 切回前台：无历史数据，补刷一次
    service.setForeground(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(adapter.fetchUsageWindows).toHaveBeenCalledTimes(1);

    // 1 分钟后切后台再回前台：数据仍新鲜，不重复拉取
    await vi.advanceTimersByTimeAsync(60_000);
    service.setForeground(false);
    service.setForeground(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(adapter.fetchUsageWindows).toHaveBeenCalledTimes(1);

    // 切后台 5 分钟：不自动拉取；手动刷新在后台依然可用
    service.setForeground(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(adapter.fetchUsageWindows).toHaveBeenCalledTimes(1);
    await service.refresh();
    expect(adapter.fetchUsageWindows).toHaveBeenCalledTimes(2);

    // 再次切回前台：距上次手动刷新仅数秒，不补刷；再过 3 分钟后回前台则补刷
    service.setForeground(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(adapter.fetchUsageWindows).toHaveBeenCalledTimes(2);

    service.setForeground(false);
    await vi.advanceTimersByTimeAsync(3 * 60_000 + 1000);
    service.setForeground(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(adapter.fetchUsageWindows).toHaveBeenCalledTimes(3);

    service.dispose();
  });

  it("前台持续可见时按 3 分钟间隔自动刷新，未接入 Cookie 时不发请求", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T10:00:00Z"));
    const adapter: GeminiQuotaAdapter = {
      hasSession: vi.fn().mockResolvedValue(false),
      fetchUsageWindows: vi.fn().mockResolvedValue([]),
      saveCookie: vi.fn(),
      clearSession: vi.fn(),
    };
    const service = new GeminiQuotaService(adapter);
    service.start();
    service.setForeground(true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(adapter.fetchUsageWindows).not.toHaveBeenCalled();
    service.dispose();
  });

  it("自动刷新失败连续尝试 3 次后停止自动获取，手动刷新可重新尝试", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T10:00:00Z"));
    const adapter: GeminiQuotaAdapter = {
      hasSession: vi.fn().mockResolvedValue(true),
      fetchUsageWindows: vi.fn().mockRejectedValue(new Error("网络连接超时")),
      saveCookie: vi.fn(),
      clearSession: vi.fn(),
    };
    const service = new GeminiQuotaService(adapter, { retryDelayMs: 0 });
    service.start();
    service.setForeground(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(adapter.fetchUsageWindows).toHaveBeenCalledTimes(3);
    expect(service.getSnapshot().status).toBe("error");
    expect(service.getSnapshot().errorMessage).toContain("已连续尝试 3 次失败");

    // 停止后即使停留在前台、重新切回前台也不再自动获取额度。
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    service.setForeground(false);
    service.setForeground(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(adapter.fetchUsageWindows).toHaveBeenCalledTimes(3);

    // 手动刷新仍可重新进行一轮最多 3 次的尝试。
    await service.refresh();
    expect(adapter.fetchUsageWindows).toHaveBeenCalledTimes(6);
    service.dispose();
  });
});

describe("Gemini Web Cookie 作用域、合并与后台自动续签保活", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const makeTempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-cookie-rotate-test-"));
    tempDirs.push(dir);
    return dir;
  };

  it("解析、序列化与合并 Cookie 保留原有字段并准确上报变更", () => {
    const parsed = parseCookieHeader("SID=s1; __Secure-1PSID=p1; __Secure-1PSIDTS=old-ts; empty=");
    expect(parsed.get("SID")).toBe("s1");
    expect(parsed.get("__Secure-1PSIDTS")).toBe("old-ts");
    expect(serializeCookieMap(parsed)).toBe("SID=s1; __Secure-1PSID=p1; __Secure-1PSIDTS=old-ts");

    const unchanged = mergeCookieHeader(
      "SID=s1; __Secure-1PSIDTS=old-ts",
      new Map([["__Secure-1PSIDTS", "old-ts"], ["SID", ""]])
    );
    expect(unchanged.changed).toBe(false);
    expect(unchanged.changedNames).toEqual([]);

    const updated = mergeCookieHeader(
      "SID=s1; __Secure-1PSID=p1; __Secure-1PSIDTS=old-ts",
      { "__Secure-1PSIDTS": "new-ts", "__Secure-1PSIDCC": "new-cc", IGNORED: "" }
    );
    expect(updated.changed).toBe(true);
    expect(updated.changedNames).toEqual(["__Secure-1PSIDTS", "__Secure-1PSIDCC"]);
    expect(updated.cookie).toContain("__Secure-1PSIDTS=new-ts");
    expect(updated.cookie).toContain("__Secure-1PSIDCC=new-cc");
    expect(updated.cookie).toContain("SID=s1");
  });

  it("读取 Set-Cookie 响应头（含折叠逗号与 Expires 日期）并忽略删除/过期指令", () => {
    const now = Date.parse("2026-12-25T00:00:00Z");
    const withGetSetCookie = {
      get: () => null,
      getSetCookie: () => [
        "__Secure-1PSIDTS=sidts-fresh; Expires=Fri, 25 Dec 2027 00:00:00 GMT; Path=/; Domain=.google.com; Secure; HttpOnly",
        "__Secure-1PSIDCC=deleted; Path=/; Max-Age=0",
        "OSID=; Path=/; Secure",
        "SIDCC=expired-val; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/",
      ],
    };
    const headers = readSetCookieHeaders(withGetSetCookie);
    expect(headers).toHaveLength(4);
    const updates = extractSetCookieUpdates(headers, now);
    expect(Array.from(updates.entries())).toEqual([["__Secure-1PSIDTS", "sidts-fresh"]]);

    const folded = readSetCookieHeaders({
      get: (name) =>
        name.toLowerCase() === "set-cookie"
          ? "__Secure-1PSIDTS=ts-1; Expires=Fri, 25 Dec 2027 00:00:00 GMT; Secure, __Secure-3PSIDTS=ts-3; Path=/; Secure"
          : null,
    });
    expect(folded).toHaveLength(2);
    expect(Array.from(extractSetCookieUpdates(folded, now).entries())).toEqual([
      ["__Secure-1PSIDTS", "ts-1"],
      ["__Secure-3PSIDTS", "ts-3"],
    ]);
  });

  it("正确区分 .google.com 根域凭据与 gemini.google.com 主机域 Cookie", () => {
    for (const name of ["__Secure-1PSID", "__Secure-1PSIDTS", "SID", "HSID", "SSID", "SAPISID"]) {
      expect(classifyGoogleCookieTarget(name).domain).toBe(".google.com");
    }
    const psid3 = classifyGoogleCookieTarget("__Secure-3PSIDTS");
    expect(psid3.domain).toBe(".google.com");
    expect(psid3.secure).toBe(true);
    expect(psid3.httpOnly).toBe(true);
    expect(psid3.sameSite).toBe("no_restriction");

    for (const name of ["OSID", "__Secure-OSID", "__Host-GAPS"]) {
      expect(classifyGoogleCookieTarget(name).domain).toBeUndefined();
    }
    expect(getGoogleSessionRootId("SID=s1; __Secure-1PSID=p1")).toBe("p1");
    expect(getGoogleSessionRootId("SID=s1; __Secure-3PSID=p3")).toBe("p3");
    expect(getGoogleSessionRootId("SID=s1")).toBe("s1");
    expect(getGoogleSessionRootId("NID=n1")).toBeNull();
  });

  it("GeminiCookieStore 兼容旧版存档并支持合并回写与续签时间记录", () => {
    const stateDir = makeTempDir();
    const storePath = path.join(stateDir, "gemini-web-cookie.json");
    const store = new GeminiCookieStore(stateDir);
    expect(store.mergeUpdates({ "__Secure-1PSIDTS": "new-ts" })).toBeNull();

    // 模拟没有 rotatedAt 的旧版存档文件
    fs.writeFileSync(
      storePath,
      JSON.stringify({ version: 1, cookie: "__Secure-1PSID=root1; __Secure-1PSIDTS=old-ts", savedAt: 1000 }),
      "utf8"
    );
    const loaded = store.loadRecord();
    expect(loaded).toEqual({
      version: 1,
      cookie: "__Secure-1PSID=root1; __Secure-1PSIDTS=old-ts",
      savedAt: 1000,
    });

    const result = store.mergeUpdates(new Map([["__Secure-1PSIDTS", "new-ts"]]), { markRotated: true, now: 2000 });
    expect(result?.changed).toBe(true);
    const after = store.loadRecord();
    expect(after).toEqual({
      version: 1,
      cookie: "__Secure-1PSID=root1; __Secure-1PSIDTS=new-ts",
      savedAt: 1000,
      rotatedAt: 2000,
    });
  });

  it("后台定时执行 Cookie 自动续签而不触发额度页刷新，遇登录失效后停止并可在更新 Cookie 后恢复", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T00:00:00Z"));
    const adapter: GeminiQuotaAdapter = {
      hasSession: vi.fn().mockResolvedValue(true),
      fetchUsageWindows: vi.fn().mockResolvedValue([{ kind: "five_hour", remainingPercent: 80, resetsAt: null }]),
      saveCookie: vi.fn().mockResolvedValue(undefined),
      clearSession: vi.fn().mockResolvedValue(undefined),
      rotateCookies: vi.fn().mockResolvedValue(true),
      dispose: vi.fn(),
    };
    const service = new GeminiQuotaService(adapter, {
      pollIntervalMs: 60_000,
      cookieRotateIntervalMs: 5 * 60_000,
    });
    service.start();

    // 后台驻留期间仅续签 Cookie，不拉取额度数据
    await vi.advanceTimersByTimeAsync(60_000);
    expect(adapter.rotateCookies).toHaveBeenCalledTimes(1);
    expect(adapter.rotateCookies).toHaveBeenLastCalledWith({ force: false });
    expect(adapter.fetchUsageWindows).not.toHaveBeenCalled();

    // 瞬时网络错误不应停止后续续签
    vi.mocked(adapter.rotateCookies).mockRejectedValueOnce(new Error("网络波动"));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(adapter.rotateCookies).toHaveBeenCalledTimes(2);

    // 收到登录失效错误后停止后台续签
    vi.mocked(adapter.rotateCookies).mockRejectedValueOnce(new GeminiQuotaAuthError("Cookie 已失效"));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(adapter.rotateCookies).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(adapter.rotateCookies).toHaveBeenCalledTimes(3);

    // 重新保存 Cookie 后恢复后台续签
    vi.mocked(adapter.rotateCookies).mockResolvedValue(true);
    await service.saveCookie("__Secure-1PSID=fresh");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(adapter.rotateCookies).toHaveBeenCalledTimes(4);

    service.dispose();
    expect(adapter.dispose).toHaveBeenCalledTimes(1);
  });
});
