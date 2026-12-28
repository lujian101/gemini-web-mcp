import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SERVICE_NAME } from "../src/config.js";
import { APPROVAL_CHANNEL_NOTE } from "../src/core/approval-explanation.js";
import {
  GUIDE_NODE_ORDER,
  buildCommunicationGuide,
  formatGuideTimestamp,
  type CommunicationGuideInput,
  type GuideNodeId,
} from "../src/core/communication-guide.js";
import { HubService, type HubSnapshot } from "../src/core/hub-service.js";
import { createUnprobedRuntimeEnvironmentSnapshot } from "../src/core/runtime-environment.js";
import { createUnprobedToolchainSnapshot } from "../src/core/toolchain.js";
import type { ApprovalDecision, ApprovalPrompter } from "../src/approval/popup.js";

const T0 = Date.UTC(2026, 11, 24, 12, 0, 0);

const VALID_TABS = [
  "dashboard",
  "guide",
  "projects",
  "prompts",
  "context-preview",
  "skills",
  "mcp-bridge",
  "authorization",
  "security",
] as const;

function makeBaseInput(overrides: Partial<CommunicationGuideInput> = {}): CommunicationGuideInput {
  return {
    generatedAt: T0,
    host: "127.0.0.1",
    port: 4872,
    paused: false,
    publicBaseUrl: "https://example.tailnet.ts.net",
    mcpUrl: "https://example.tailnet.ts.net/mcp",
    domainMode: "tailscale-auto",
    funnel: {
      available: true,
      funnelOn443: true,
      publicUrl: "https://example.tailnet.ts.net",
    },
    tailscale: {
      cliInstalled: true,
      online: true,
      funnelOn443: true,
      hasFunnelCap: true,
      dnsName: "example.tailnet.ts.net",
    },
    lastPublicProbe: null,
    tokenCount: 2,
    refreshTokenCount: 1,
    clientCount: 1,
    pairingActive: false,
    activePairing: null,
    approvalTimeoutSeconds: 15,
    writeGrantMinutes: 30,
    pairingTtlMinutes: 2,
    recordPayloadPreview: true,
    customRedlinesCount: 3,
    timedWriteGrantCount: 2,
    projectSessionReadGrantCount: 1,
    directoryGrantCount: 4,
    mcpBridges: {
      connectedCount: 1,
      enabledCount: 2,
      sessionGrantsCount: 2,
      totalToolsCount: 8,
      servers: [
        { id: "bridge-a", enabled: true, status: "connected" },
        { id: "bridge-b", enabled: true, status: "stopped" },
      ],
    },
    projects: [
      { id: "p1", name: "项目甲", readMode: "auto", writeMode: "ask", commandMode: "ask" },
      { id: "p2", name: "项目乙", readMode: "ask", writeMode: "auto", commandMode: "deny" },
      { id: "p3", name: "项目丙", readMode: "deny", writeMode: "deny", commandMode: "ask" },
    ],
    ...overrides,
  };
}

function guideInputFromSnapshot(snapshot: HubSnapshot): CommunicationGuideInput {
  return {
    generatedAt: snapshot.generatedAt ?? snapshot.authConnections.observedAt,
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
  };
}

function nodeById(input: CommunicationGuideInput, id: GuideNodeId) {
  const node = buildCommunicationGuide(input).nodes.find((n) => n.id === id);
  if (!node) throw new Error(`缺少节点 ${id}`);
  return node;
}

function allNodeText(node: { currentFacts: string[]; schematicNotes: string[]; unknownNotes: string[]; plainExplanation: string; statusBadge: string }) {
  return [
    node.statusBadge,
    node.plainExplanation,
    ...node.currentFacts,
    ...node.schematicNotes,
    ...node.unknownNotes,
  ].join("\n");
}

class DenyPrompter implements ApprovalPrompter {
  async ask(): Promise<ApprovalDecision> {
    return "deny";
  }
}

async function completeLocalOAuth(baseUrl: string, pairingCode: string): Promise<string> {
  const redirectUri = "https://oauth-redirect.googleusercontent.com/r/guide-test";
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "GuideTest",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "client_secret_post",
    }),
  });
  expect(regRes.status).toBe(201);
  const reg = (await regRes.json()) as { client_id: string; client_secret: string };

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
  const authUrl = new URL(`${baseUrl}/oauth/authorize`);
  authUrl.searchParams.set("client_id", reg.client_id);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  const pageHtml = await (await fetch(authUrl)).text();
  const requestId = pageHtml.match(/name="request_id" value="([^"]+)"/)?.[1];
  expect(requestId).toBeTruthy();

  const submitRes = await fetch(`${baseUrl}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ request_id: requestId!, pairing_code: pairingCode }),
    redirect: "manual",
  });
  const location = submitRes.headers.get("location");
  expect(location).toBeTruthy();
  const code = new URL(location!).searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      code_verifier: verifier,
      client_id: reg.client_id,
      client_secret: reg.client_secret,
      redirect_uri: redirectUri,
    }),
  });
  expect(tokenRes.status).toBe(200);
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}

describe("通信流程说明图与公网探测快照", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];
  const servers: http.Server[] = [];

  function makeTempDir(prefix = "gemini-guide-"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const hub of hubs.splice(0)) {
      try {
        await hub.close();
      } catch {
        // ignore teardown errors
      }
    }
    for (const server of servers.splice(0)) {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
      await closed;
    }
    for (const dir of tempDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup races on Windows file locks
      }
    }
  });

  async function startHealthServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("listening", () => resolve());
      server.once("error", reject);
      server.listen(0, "127.0.0.1");
    });
    const { port } = server.address() as AddressInfo;
    return { server, port, origin: `http://127.0.0.1:${port}` };
  }

  async function createIsolatedHub(publicBaseUrl: string | null) {
    const stateDir = makeTempDir("gemini-guide-state-");
    const configDir = makeTempDir("gemini-guide-config-");
    const hub = new HubService({
      port: 0,
      stateDir,
      configPath: path.join(configDir, "config.json"),
      publicBaseUrl,
      prompter: new DenyPrompter(),
      defaultGlobalRoot: path.join(stateDir, "empty-skills"),
      mcpBridgeOptions: {
        discoveryHomeDir: path.join(stateDir, "eh"),
        discoveryAppDataDir: path.join(stateDir, "ea"),
      },
      runtimeEnvironment: {
        peek: () => createUnprobedRuntimeEnvironmentSnapshot(),
        getSnapshot: async () => createUnprobedRuntimeEnvironmentSnapshot(),
      },
      toolchainProbe: {
        peek: (ids) => createUnprobedToolchainSnapshot(ids),
        getSnapshot: async (ids) => createUnprobedToolchainSnapshot(ids),
      },
      log: () => undefined,
    });
    hubs.push(hub);
    await hub.start();
    return hub;
  }

  it("本机在线且本地 Funnel 开启但公网未探测时将公网节点标为未知并保持纯函数", () => {
    const input = makeBaseInput();
    const nowSpy = vi.spyOn(Date, "now");
    let first;
    try {
      first = buildCommunicationGuide(input);
      const second = buildCommunicationGuide(input);
      expect(first).toEqual(second);
      expect(nowSpy).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }

    expect(first.nodes.map((n) => n.id)).toEqual([
      "web",
      "https",
      "loopback",
      "auth",
      "policy",
      "approval",
      "execute",
      "respond",
    ]);
    expect(GUIDE_NODE_ORDER).toEqual(first.nodes.map((n) => n.id));

    const loopback = first.nodes.find((n) => n.id === "loopback")!;
    expect(loopback.statusKind).toBe("current");
    expect(loopback.tone).toBe("ok");

    const https = first.nodes.find((n) => n.id === "https")!;
    expect(https.statusKind).toBe("unknown");
    expect(https.tone).toBe("unknown");
    expect(https.observedAt).toBeNull();
    expect(https.statusBadge).toContain("未知");
    expect(https.statusBadge).toContain("尚未做公网探测");
    expect(https.statusBadge).not.toContain("已连通");
    expect(https.statusBadge).not.toContain("公网可达");

    const facts = https.currentFacts.join("\n");
    expect(facts).toContain("Funnel 443 已开启");
    expect(facts).toContain("本地");
    expect(allNodeText(https)).toContain("不代表公网端到端可达");
  });

  it("按探测结果、地址 origin 匹配与时效精确判定公网节点三态并脱敏错误", () => {
    const okProbe = {
      ok: true,
      url: "https://example.tailnet.ts.net/health",
      status: 200,
      latencyMs: 38,
      observedAt: T0,
    };

    const freshOk = nodeById(makeBaseInput({ lastPublicProbe: okProbe, generatedAt: T0 + 60_000 }), "https");
    expect(freshOk.statusKind).toBe("current");
    expect(freshOk.tone).toBe("ok");
    expect(freshOk.observedAt).toBe(T0);
    expect(freshOk.statusBadge).toContain("探测通过");
    expect(allNodeText(freshOk)).toContain("38");
    expect(allNodeText(freshOk)).toContain("/health");
    expect(allNodeText(freshOk)).toContain("不保证");
    expect(allNodeText(freshOk)).not.toContain("该探测距今已较久");

    const staleOk = nodeById(
      makeBaseInput({ lastPublicProbe: okProbe, generatedAt: T0 + 6 * 60_000 }),
      "https"
    );
    expect(staleOk.statusKind).toBe("current");
    expect(staleOk.tone).toBe("ok");
    expect(allNodeText(staleOk)).toContain("该探测距今已较久");

    const trailingSlash = nodeById(
      makeBaseInput({ publicBaseUrl: "https://example.tailnet.ts.net/", lastPublicProbe: okProbe }),
      "https"
    );
    expect(trailingSlash.statusKind).toBe("current");
    expect(trailingSlash.tone).toBe("ok");

    const t1 = T0 + 10_000;
    const failed = nodeById(
      makeBaseInput({
        lastPublicProbe: {
          ok: false,
          url: "https://example.tailnet.ts.net/health",
          status: 503,
          latencyMs: 120,
          error: `fetch failed https://user:secretpass@example.tailnet.ts.net/health?token=topsecret ECONNREFUSED ${"长".repeat(300)}`,
          observedAt: t1,
        },
      }),
      "https"
    );
    expect(failed.statusKind).toBe("current");
    expect(failed.tone).toBe("danger");
    expect(failed.statusBadge).toContain("未通过");
    expect(failed.observedAt).toBe(t1);
    const failedText = allNodeText(failed);
    expect(failedText).not.toContain("secretpass");
    expect(failedText).not.toContain("topsecret");
    const errorFact = failed.currentFacts.find((f) => f.includes("错误")) ?? "";
    expect(errorFact.length).toBeGreaterThan(0);
    expect(errorFact.length).toBeLessThanOrEqual(215);

    const changed = nodeById(
      makeBaseInput({ publicBaseUrl: "https://other.example.com", lastPublicProbe: okProbe }),
      "https"
    );
    expect(changed.statusKind).toBe("unknown");
    expect(changed.tone).toBe("warn");
    expect(changed.statusBadge).toContain("需重新探测");
    expect(changed.observedAt).toBe(T0);
    expect(allNodeText(changed)).toContain("other.example.com");
    expect(changed.statusBadge).not.toContain("探测通过");

    const noBase = nodeById(makeBaseInput({ publicBaseUrl: null, lastPublicProbe: null }), "https");
    expect(noBase.statusKind).toBe("unknown");
    expect(noBase.observedAt).toBeNull();
    expect(noBase.statusBadge).toContain("未配置公网入口");

    const noBaseWithOldOk = nodeById(
      makeBaseInput({ publicBaseUrl: null, lastPublicProbe: okProbe }),
      "https"
    );
    expect(noBaseWithOldOk.statusKind).toBe("unknown");
    expect(noBaseWithOldOk.statusBadge).not.toContain("探测通过");

    expect(() =>
      nodeById(
        makeBaseInput({
          lastPublicProbe: { ok: true, url: "not a url", status: 200, latencyMs: 5, observedAt: T0 },
        }),
        "https"
      )
    ).not.toThrow();
    expect(
      nodeById(
        makeBaseInput({
          lastPublicProbe: { ok: true, url: "not a url", status: 200, latencyMs: 5, observedAt: T0 },
        }),
        "https"
      ).statusKind
    ).toBe("unknown");
  });

  it("准确反映服务暂停、审批超时风险、项目策略与桥接计数并完整标注所有节点三态", () => {
    const pausedLoopback = nodeById(makeBaseInput({ paused: true }), "loopback");
    expect(pausedLoopback.tone).toBe("warn");
    expect(pausedLoopback.statusBadge).toContain("暂停");
    expect(allNodeText(pausedLoopback)).toContain("service_paused");
    expect(allNodeText(pausedLoopback)).toContain("503");

    const model = buildCommunicationGuide(
      makeBaseInput({ approvalTimeoutSeconds: 25, writeGrantMinutes: 45, recordPayloadPreview: false })
    );
    const approval = model.nodes.find((n) => n.id === "approval")!;
    const approvalText = allNodeText(approval);
    expect(approval.statusKind).toBe("schematic");
    expect(approval.statusBadge).toContain("按需触发");
    expect(approvalText).toContain("25");
    expect(approvalText).toContain("45");
    expect(approvalText).toContain("20");
    expect(approvalText).toMatch(/风险|超出|大于|超过/);

    const policy = model.nodes.find((n) => n.id === "policy")!;
    const policyFacts = policy.currentFacts.join("\n");
    expect(policyFacts).toContain("自动允许 1");
    expect(policyFacts).toContain("每次询问 1");
    expect(policyFacts).toContain("禁止读取 1");
    expect(policyFacts).toContain("免确认写入 1");
    expect(policyFacts).toContain("禁止执行 1");
    expect(policyFacts).toContain("3");
    expect(policyFacts).toContain("2");
    expect(policyFacts).toContain("1");

    const fallbackPolicy = nodeById(makeBaseInput({ projects: [{ id: "only-id" }] }), "policy");
    expect(fallbackPolicy.currentFacts.join("\n")).toContain("自动允许 1");

    const execute = model.nodes.find((n) => n.id === "execute")!;
    expect(allNodeText(execute)).toContain("13");
    expect(execute.currentFacts.join("\n")).toContain("1");
    expect(execute.currentFacts.join("\n")).toContain("2");

    const web = model.nodes.find((n) => n.id === "web")!;
    expect(web.statusKind).toBe("schematic");
    expect(web.observedAt).toBeNull();
    expect(web.unknownNotes.join("\n")).toMatch(/Google|网页内部/);
    expect(web.unknownNotes.join("\n")).toMatch(/不可观测|无法观测/);
    expect(web.currentFacts.join("\n")).toContain("20");

    const respond = model.nodes.find((n) => n.id === "respond")!;
    expect(respond.observedAt).toBeNull();
    expect(allNodeText(respond)).toContain("关闭");
    expect(allNodeText(respond)).toContain("activity-log.json");
    expect(allNodeText(respond)).toContain("100");

    for (const node of model.nodes) {
      expect(["current", "schematic", "unknown"]).toContain(node.statusKind);
      expect(["ok", "warn", "danger", "muted", "unknown"]).toContain(node.tone);
      expect(node.plainExplanation.length).toBeGreaterThan(10);
      const expectedPrefix =
        node.statusKind === "current" ? "当前状态" : node.statusKind === "schematic" ? "示意" : "未知";
      expect(node.statusBadge.startsWith(expectedPrefix)).toBe(true);
      expect(node.settingsActions.length).toBeGreaterThanOrEqual(1);
      for (const action of node.settingsActions) {
        if (action.kind === "tab") {
          expect(VALID_TABS as readonly string[]).toContain(action.tab);
        } else if (action.kind === "external") {
          expect(action.url.startsWith("https://")).toBe(true);
        }
      }
    }
  });

  it("互斥高亮默认隧道与自备反向代理并给出完整对比与排障要点", () => {
    const tsModel = buildCommunicationGuide(makeBaseInput({ domainMode: "tailscale-auto" }));
    expect(tsModel.schemes).toHaveLength(2);
    const tsA = tsModel.schemes.find((s) => s.id === "tailscale-auto")!;
    const customA = tsModel.schemes.find((s) => s.id === "custom")!;
    expect(tsA.isActive).toBe(true);
    expect(customA.isActive).toBe(false);

    const customModel = buildCommunicationGuide(makeBaseInput({ domainMode: "custom" }));
    expect(customModel.schemes.find((s) => s.id === "tailscale-auto")!.isActive).toBe(false);
    expect(customModel.schemes.find((s) => s.id === "custom")!.isActive).toBe(true);

    for (const scheme of tsModel.schemes) {
      expect(scheme.forwardingPath).toContain("127.0.0.1:4872");
      expect(scheme.tlsAndDomainOwner.length).toBeGreaterThan(5);
      expect(scheme.localRequirement.length).toBeGreaterThan(5);
      expect(scheme.strengths.length).toBeGreaterThanOrEqual(1);
      expect(scheme.limitations.length).toBeGreaterThanOrEqual(1);
      expect(scheme.troubleshooting.length).toBeGreaterThanOrEqual(1);
      expect(scheme.settingsActions.length).toBeGreaterThanOrEqual(1);
    }

    const tsAll = JSON.stringify(tsA);
    expect(tsAll).toContain("443");
    expect(tsAll).toContain("reset");
    expect(tsA.limitations.join("\n")).toContain("严禁");
    expect(tsA.tlsAndDomainOwner).toContain("Tailscale");

    expect(customA.tlsAndDomainOwner).toMatch(/自有|用户/);
    expect(customA.limitations.join("\n")).toMatch(/证书|域名/);
    expect(customA.localRequirement).toMatch(/反代|代理|隧道/);
  });

  it("按管理方区分三类确认界面并动态反映配对窗口状态与互不替代结论", () => {
    const model = buildCommunicationGuide(
      makeBaseInput({ pairingActive: true, activePairing: { expiresAt: T0 + 90_000 } })
    );
    expect(model.channels).toHaveLength(3);

    const pairing = model.channels.find((c) => c.id === "pairing_page")!;
    expect(pairing.managedByKind).toBe("local_service");
    expect(pairing.managerLabel).toContain("本机");
    expect(pairing.statusKind).toBe("current");
    expect(pairing.currentStatusText).toContain("开启");
    expect(pairing.currentStatusText).toContain("90");
    expect(pairing.actions.some((a) => a.kind === "tab" && a.tab === "dashboard")).toBe(true);
    expect(pairing.actions.some((a) => a.kind === "tab" && a.tab === "authorization")).toBe(true);

    const geminiWeb = model.channels.find((c) => c.id === "gemini_web")!;
    expect(geminiWeb.managedByKind).toBe("google");
    expect(geminiWeb.managerLabel).toContain("Google");
    expect(geminiWeb.statusKind).toBe("unknown");
    expect(geminiWeb.currentStatusText).toContain("未知");
    expect(
      geminiWeb.actions.some((a) => a.kind === "external" && a.url === "https://gemini.google.com")
    ).toBe(true);
    expect(geminiWeb.actions.some((a) => a.kind === "tab" && a.tab === "authorization")).toBe(true);

    const popup = model.channels.find((c) => c.id === "desktop_popup")!;
    expect(popup.managedByKind).toBe("local_desktop");
    expect(popup.managerLabel).toContain("桌面");
    expect(popup.statusKind).toBe("current");
    expect(popup.currentStatusText).toContain("15");
    expect(popup.currentStatusText).toContain("30");
    expect(popup.actions.some((a) => a.kind === "command" && a.command === "test_popup")).toBe(true);
    expect(popup.actions.some((a) => a.kind === "tab" && a.tab === "security")).toBe(true);
    expect(popup.actions.some((a) => a.kind === "tab" && a.tab === "authorization")).toBe(true);

    for (const ch of model.channels) {
      expect(ch.whatItCannotDo.length).toBeGreaterThan(10);
      expect(ch.whereItAppears.length).toBeGreaterThan(5);
      expect(ch.whatItDecides.length).toBeGreaterThan(5);
      expect(ch.observabilityNote.length).toBeGreaterThan(5);
      expect(ch.actions.length).toBeGreaterThanOrEqual(1);
    }
    expect(model.channelSummary).toContain(APPROVAL_CHANNEL_NOTE);
    expect(model.channelSummary).toContain("互不替代");

    const laterInput = makeBaseInput({
      generatedAt: T0,
      now: T0 + 30_000,
      pairingActive: true,
      activePairing: { expiresAt: T0 + 90_000 },
    });
    const laterModel = buildCommunicationGuide(laterInput);
    const laterPairing = laterModel.channels.find((c) => c.id === "pairing_page")!;
    expect(laterPairing.currentStatusText).toContain("60");
    expect(laterModel.nodes).toEqual(buildCommunicationGuide(makeBaseInput({ pairingActive: true, activePairing: { expiresAt: T0 + 90_000 } })).nodes);

    const inactive = buildCommunicationGuide(
      makeBaseInput({ pairingActive: false, activePairing: null })
    ).channels.find((c) => c.id === "pairing_page")!;
    expect(inactive.currentStatusText).toContain("未开启");
    expect(inactive.currentStatusText).not.toContain("开启中");

    const expired = buildCommunicationGuide(
      makeBaseInput({ pairingActive: true, activePairing: { expiresAt: T0 - 1000 } })
    ).channels.find((c) => c.id === "pairing_page")!;
    expect(expired.currentStatusText).toMatch(/已过期|已到期/);
  });

  it("格式化时间为确定性的本地日期时间格式", () => {
    const ts = new Date(2026, 11, 24, 3, 4, 5).getTime();
    expect(formatGuideTimestamp(ts)).toBe("2026-12-24 03:04:05");
  });

  it(
    "HubService 在隔离环境下记录最近一次公网探测、防旧覆盖、不落盘且重启归零",
    { timeout: 30_000 },
    async () => {
        let mode: "ok" | "503" | "concurrent" = "ok";
        let concurrentCount = 0;
        let firstConcurrentArrived: (() => void) | null = null;

        const healthServer = await startHealthServer((req, res) => {
          if (req.url !== "/health") {
            res.statusCode = 404;
            res.end("not found");
            return;
          }
          const send = (status: number, body: unknown) => {
            res.statusCode = status;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(body));
          };
          if (mode === "ok") {
            send(200, { ok: true, service: SERVICE_NAME });
            return;
          }
          if (mode === "503") {
            send(503, { ok: false, error: "temporarily unavailable" });
            return;
          }
          concurrentCount += 1;
          const idx = concurrentCount;
          if (idx === 1) {
            firstConcurrentArrived?.();
            setTimeout(() => send(503, { ok: false }), 300);
          } else {
            send(200, { ok: true, service: SERVICE_NAME });
          }
        });

        const hub = await createIsolatedHub(healthServer.origin);
        // Force hub-state.json creation with a known byte payload before probing.
        hub.projectStore.setCustomRedlines(["guide-test-redline"]);
        const hubStatePath = path.join(hub.stateDir, "hub-state.json");
        expect(fs.existsSync(hubStatePath)).toBe(true);
        const beforeBytes = fs.readFileSync(hubStatePath);
        const beforeFiles = fs.readdirSync(hub.stateDir).sort();

        const initialSnap = hub.getSnapshot(false);
        expect(initialSnap.generatedAt).toBeTypeOf("number");
        expect(initialSnap.lastPublicProbe).toBeNull();

        let stateChangedEvents = 0;
        hub.on("state-changed", () => {
          stateChangedEvents += 1;
        });

        const first = await hub.probePublicUrl();
        expect(first.ok).toBe(true);
        expect(first.status).toBe(200);
        expect(typeof first.observedAt).toBe("number");
        expect(stateChangedEvents).toBe(1);
        expect(hub.getSnapshot(false).lastPublicProbe).toEqual(first);

        const beforeSecondProbe = stateChangedEvents;
        mode = "503";
        const second = await hub.probePublicUrl();
        expect(second.ok).toBe(false);
        expect(second.status).toBe(503);
        expect(second.observedAt).toBeGreaterThanOrEqual(first.observedAt);
        expect(stateChangedEvents).toBe(beforeSecondProbe + 1);
        const afterFailSnap = hub.getSnapshot(false);
        expect(afterFailSnap.lastPublicProbe).toEqual(second);
        const httpsAfterFail = buildCommunicationGuide(guideInputFromSnapshot(afterFailSnap)).nodes.find(
          (n) => n.id === "https"
        )!;
        expect(httpsAfterFail.statusKind).toBe("current");
        expect(httpsAfterFail.tone).toBe("danger");
        expect(httpsAfterFail.statusBadge).toContain("未通过");
        expect(httpsAfterFail.observedAt).toBe(second.observedAt);

        // Concurrency guard: first request hangs 300ms then fails 503; second request starts after
        // the server received the first and finishes immediately with 200. Slow old result must not overwrite.
        mode = "concurrent";
        concurrentCount = 0;
        const arrivedPromise = new Promise<void>((resolve) => {
          firstConcurrentArrived = resolve;
        });
        const slowPromise = hub.probePublicUrl();
        await arrivedPromise;
        const fastPromise = hub.probePublicUrl();
        const fastResult = await fastPromise;
        expect(fastResult.ok).toBe(true);
        expect(hub.getSnapshot(false).lastPublicProbe).toEqual(fastResult);

        const eventsBeforeSlowSettles = stateChangedEvents;
        const slowResult = await slowPromise;
        expect(slowResult.ok).toBe(false);
        expect(hub.getSnapshot(false).lastPublicProbe).toEqual(fastResult);
        // Stale probe completion must not push a stale snapshot.
        expect(stateChangedEvents).toBe(eventsBeforeSlowSettles);

        expect(fs.readFileSync(hubStatePath).equals(beforeBytes)).toBe(true);
        expect(fs.readdirSync(hub.stateDir).sort()).toEqual(beforeFiles);

        // Restart from same stateDir/configPath: lastPublicProbe is memory-only and must reset to null.
        const stateDir = hub.stateDir;
        const configPath = hub.getSnapshot(false).configPath;
        await hub.close();
        hubs.splice(hubs.indexOf(hub), 1);

        // Re-create with explicit configPath matching the original config file to prove no persistence.
        const hubWithSameConfig = new HubService({
          port: 0,
          stateDir,
          configPath,
          publicBaseUrl: healthServer.origin,
          prompter: new DenyPrompter(),
          defaultGlobalRoot: path.join(stateDir, "empty-skills"),
          mcpBridgeOptions: {
            discoveryHomeDir: path.join(stateDir, "eh"),
            discoveryAppDataDir: path.join(stateDir, "ea"),
          },
          log: () => undefined,
        });
        hubs.push(hubWithSameConfig);
    expect(hubWithSameConfig.getSnapshot(false).lastPublicProbe).toBeNull();
    }
  );

  it("公网 MCP 保持 13 个非桥接工具且公网与管理平面无说明图专用路由", async () => {
    const hub = await createIsolatedHub(null);
    const baseUrl = `http://127.0.0.1:${hub.port}`;
    const pairing = hub.createPairingWindow();
    const accessToken = await completeLocalOAuth(baseUrl, pairing.code);

    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("www-authenticate")).toContain("Bearer");

    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { result?: { tools?: Array<{ name: string }> } };
    const names = (listJson.result?.tools ?? []).map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "load_project_context",
        "list_directory",
        "read_file",
        "glob",
        "grep_search",
        "git_info",
        "write_file",
        "edit_file",
        "run_command",
        "list_skills",
        "read_skill",
        "list_bridged_tools",
        "call_bridged_tool",
      ].sort()
    );
    expect(names.some((n) => n.startsWith("management_"))).toBe(false);
    expect(names.some((n) => n.includes("guide") || n.includes("replay"))).toBe(false);

    for (const pathSuffix of ["/management/v1/overview", "/management/v1/guide", "/management/v1/mcp"]) {
      const res = await fetch(`${baseUrl}${pathSuffix}`);
      expect(res.status).toBe(404);
    }

    // Snapshot fed through real mapping stays consistent end to end.
    const snap = hub.getSnapshot(false);
    const guide = buildCommunicationGuide(guideInputFromSnapshot(snap));
    expect(guide.nodes).toHaveLength(8);
  });
});
