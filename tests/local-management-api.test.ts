import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import { RuntimeEnvironmentProbe } from "../src/core/runtime-environment.js";
import { ToolchainProbe } from "../src/core/toolchain.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";

class AllowOncePrompter implements ApprovalPrompter {
  public calls: ApprovalPromptRequest[] = [];
  async ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    this.calls.push(request);
    return request.operation === "command" ? "allow_once" : "allow_once";
  }
}

function makePkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
  return { verifier, challenge };
}

async function completeOAuthFlow(baseUrl: string, pairingCode: string): Promise<string> {
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Google",
      redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/test"],
      token_endpoint_auth_method: "client_secret_post",
    }),
  });
  const regJson = (await regRes.json()) as { client_id: string; client_secret: string };
  const { verifier, challenge } = makePkce();
  const authUrl = new URL(`${baseUrl}/oauth/authorize`);
  authUrl.searchParams.set("client_id", regJson.client_id);
  authUrl.searchParams.set("redirect_uri", "https://oauth-redirect.googleusercontent.com/r/test");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", "mcp.tools offline_access");
  const html = await (await fetch(authUrl)).text();
  const requestId = html.match(/name="request_id" value="([^"]+)"/)![1];
  const submitRes = await fetch(`${baseUrl}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ request_id: requestId, pairing_code: pairingCode }),
    redirect: "manual",
  });
  const code = new URL(submitRes.headers.get("location")!).searchParams.get("code")!;
  const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: regJson.client_id,
      client_secret: regJson.client_secret,
      redirect_uri: "https://oauth-redirect.googleusercontent.com/r/test",
    }),
  });
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}

async function callMcp(baseUrl: string, token: string, id: number, name: string, args: Record<string, unknown> = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    result?: { isError?: boolean; content?: Array<{ text: string }> };
  };
  return {
    status: res.status,
    body,
    data: body.result?.content?.[0]?.text ? JSON.parse(body.result.content[0].text) : null,
  };
}

describe("通过本机管理接口读取受限上下文与活动", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(prefix = "gemini-mgmt-api-"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const hub of hubs.splice(0)) await hub.close();
    for (const dir of tempDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });

  async function createManagementHub(
    stateDir: string,
    opts: { interpreterVersion?: string | null; prompter?: AllowOncePrompter; now?: () => number } = {}
  ) {
    const runtimeEnvironment = new RuntimeEnvironmentProbe({
      platform: "win32",
      release: "10.0.19045",
      arch: "x64",
      now: () => Date.UTC(2026, 11, 24, 4, 0, 0),
      runProbe: async () => ({
        stdout:
          opts.interpreterVersion === null
            ? ""
            : `PS_VERSION=${opts.interpreterVersion ?? "5.1.19041.7940"}\r\nPS_EDITION=Desktop\r\n`,
        exitCode: opts.interpreterVersion === null ? 1 : 0,
        failed: opts.interpreterVersion === null,
      }),
    });
    const toolchainProbe = new ToolchainProbe({
      platform: "win32",
      now: () => Date.UTC(2026, 11, 24, 4, 0, 0),
      runProbe: async (invocation) => {
        if (invocation.toolId === "python") {
          return { stdout: "Python 3.11.9\n", exitCode: 0, failed: false };
        }
        return { stdout: "", exitCode: null, missing: true, failed: true };
      },
    });
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: opts.prompter ?? new AllowOncePrompter(),
      managementNow: opts.now,
      runtimeEnvironment,
      toolchainProbe,
      defaultGlobalRoot: path.join(stateDir, "empty-skills"),
      mcpBridgeOptions: {
        discoveryHomeDir: path.join(stateDir, "eh"),
        discoveryAppDataDir: path.join(stateDir, "ea"),
      },
      log: () => undefined,
    });
    hubs.push(hub);
    await hub.probeRuntimeEnvironment();
    return hub;
  }

  async function managementGet(
    port: number,
    pathAndQuery: string,
    token?: string,
    extraHeaders: Record<string, string> = {}
  ) {
    const headers: Record<string, string> = { ...extraHeaders };
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`http://127.0.0.1:${port}${pathAndQuery}`, { headers });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = {};
    }
    return { status: res.status, text, json };
  }

  it("独立回环监听与隔离路由：无凭据、普通 OAuth 令牌、桌面 adminToken、撤销与过期令牌、转发头及公网入口全部拒绝", async () => {
    const stateDir = makeTempDir();
    const hub = await createManagementHub(stateDir);
    const hubBase = `http://127.0.0.1:${await hub.start()}`;
    const oauthToken = await completeOAuthFlow(hubBase, hub.createPairingWindow().code);

    // 默认未开启管理入口：未监听，且公网承接路由 hub.port 上根本没有 /management 路由。
    expect(hub.getSnapshot().management.enabled).toBe(false);
    expect(hub.getSnapshot().management.listening).toBe(false);
    const pubMgmt = await fetch(`${hubBase}/management/v1/overview`, {
      headers: { authorization: `Bearer ${hub.adminToken}` },
    });
    expect(pubMgmt.status).toBe(404);

    const mgmtPort = await hub.setManagementEnabled(true, 0);
    expect(mgmtPort).toBeGreaterThan(0);
    expect(hub.getSnapshot().management.listening).toBe(true);
    expect(hub.getSnapshot().management.activePort).toBe(mgmtPort);

    const created = hub.createManagementToken({
      label: "本机诊断助手",
      capabilities: ["environment:read", "modules:read", "context:read", "activities:read"],
      allowedProjectIds: null,
      ttlMinutes: 60,
    });
    const token = created.token;
    expect(token.startsWith("gwm_local_")).toBe(true);

    // 落盘文件只含哈希，不含明文令牌。
    const diskAuth = fs.readFileSync(path.join(stateDir, "management-auth.json"), "utf8");
    expect(diskAuth).not.toContain(token);
    expect(diskAuth).toContain(created.summary.id);

    // 有效令牌在管理回环端口可用。
    const okRes = await managementGet(mgmtPort, "/management/v1/overview", token);
    expect(okRes.status).toBe(200);
    expect((okRes.json.version as Record<string, unknown>).apiVersion).toBe("1");

    // 无凭据、普通 OAuth 令牌、桌面 adminToken 均 401。
    expect((await managementGet(mgmtPort, "/management/v1/overview")).status).toBe(401);
    expect((await managementGet(mgmtPort, "/management/v1/overview", oauthToken)).status).toBe(401);
    expect((await managementGet(mgmtPort, "/management/v1/overview", hub.adminToken)).status).toBe(401);

    // 反向：管理令牌在公网 /mcp 与普通 admin 接口不可用。
    const mcpWithMgmt = await callMcp(hubBase, token, 1, "load_project_context", {});
    expect(mcpWithMgmt.status).toBe(401);
    const adminWithMgmt = await fetch(`${hubBase}/admin/status`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(adminWithMgmt.status).toBe(404);
    // 管理令牌即使知道 hub adminToken，在 hub.port 请求 /management/* 也 404（路由未挂载）。
    const pubMgmtRealToken = await fetch(`${hubBase}/management/v1/overview`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(pubMgmtRealToken.status).toBe(404);

    // 转发头拒绝（即便本机 socket 回环且令牌有效）：模拟 Funnel / 反代转发到达管理端口。
    for (const headerName of [
      "x-forwarded-for",
      "x-real-ip",
      "forwarded",
      "cf-connecting-ip",
      "tailscale-user-login",
    ]) {
      const r = await managementGet(mgmtPort, "/management/v1/overview", token, {
        [headerName]: headerName === "x-forwarded-for" ? "203.0.113.5" : "forwarded-value",
      });
      expect(r.status, `header ${headerName}`).toBe(404);
      expect(r.text).not.toContain("本机诊断助手");
    }
    // 浏览器跨域 Origin 头拒绝。
    expect(
      (await managementGet(mgmtPort, "/management/v1/overview", token, { origin: "https://evil.example" })).status
    ).toBe(403);

    // 撤销立即生效（无缓存身份）。
    hub.revokeManagementToken(created.summary.id);
    const afterRevoke = await managementGet(mgmtPort, "/management/v1/overview", token);
    expect(afterRevoke.status).toBe(401);
    expect(afterRevoke.text).not.toContain("本机诊断助手");

    // 过期令牌拒绝（通过受控时钟推进验证，读取时实时判断而非仅签发时判断）。
    let fakeNow = Date.now();
    const expStateDir = makeTempDir();
    const expHub = await createManagementHub(expStateDir, { now: () => fakeNow });
    await expHub.setManagementEnabled(true, 0);
    const expPort = expHub.getSnapshot().management.activePort!;
    const shortTtl = expHub.createManagementToken({
      label: "短寿命令牌",
      capabilities: ["environment:read"],
      allowedProjectIds: null,
      ttlMinutes: 5,
    });
    expect((await managementGet(expPort, "/management/v1/environment", shortTtl.token)).status).toBe(200);
    fakeNow += 6 * 60_000;
    expect((await managementGet(expPort, "/management/v1/environment", shortTtl.token)).status).toBe(401);

    // 管理入口禁用后，管理端口的所有请求一律 503，不进入业务处理。
    await hub.setManagementEnabled(false);
    const disabledRes = await managementGet(mgmtPort, "/management/v1/overview", token);
    expect(disabledRes.status).toBe(503);
    expect(disabledRes.json.error).toBe("management_disabled");
  });

  it("活动、正文与环境按四项独立能力裁剪，跨项目读取拒绝且不泄露目标项目标记，版本标识齐全", async () => {
    const stateDir = makeTempDir();
    const hub = await createManagementHub(stateDir);
    const projADir = makeTempDir("gemini-mgmt-proj-a-");
    const projBDir = makeTempDir("gemini-mgmt-proj-b-");
    const projA = hub.projectStore.addProject(projADir);
    const projB = hub.projectStore.addProject(projBDir);
    hub.projectStore.updateProject(projA.id, { projectPrompt: "PROJ_A_PROMPT_BODY_MARK" });
    hub.projectStore.updateProject(projB.id, { projectPrompt: "PROJ_B_PROMPT_BODY_MARK" });

    const mgmtPort = await hub.setManagementEnabled(true, 0);
    const hubBase = `http://127.0.0.1:${await hub.start()}`;
    const oauthToken = await completeOAuthFlow(hubBase, hub.createPairingWindow().code);

    // 产生真实活动记录：A 的上下文返回、A 的失败命令（含凭据样式参数）、B 的失败命令（含 B 标记）。
    const ctxCall = await callMcp(hubBase, oauthToken, 1, "load_project_context", { project: projA.id });
    expect(ctxCall.data.status).toBe("ok");
    expect(ctxCall.data.mergedText).toContain("PROJ_A_PROMPT_BODY_MARK");

    const failA = await callMcp(hubBase, oauthToken, 2, "run_command", {
      cwd: projADir,
      command: 'python -c "import sys; print(\'AUTH_TOKEN=supersecretbearer1234567890\'); sys.exit(3)"',
    });
    expect(failA.data).toBeTruthy();
    const failB = await callMcp(hubBase, oauthToken, 3, "run_command", {
      cwd: projBDir,
      command: 'echo PROJ_B_ACTIVITY_MARK && exit 5',
    });
    expect(failB.data).toBeTruthy();

    // 只授 context:read 的身份。
    const tCtx = hub.createManagementToken({
      label: "仅上下文正文",
      capabilities: ["context:read"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 60,
    }).token;
    const ctxA = await managementGet(mgmtPort, `/management/v1/context?projectId=${projA.id}`, tCtx);
    expect(ctxA.status).toBe(200);
    expect(ctxA.text).toContain("PROJ_A_PROMPT_BODY_MARK");
    expect((ctxA.json.version as Record<string, unknown>).hubVersion).toBeTruthy();
    // 未授 activities:read：活动返回预览字段必须被省略，响应不含活动中的命令输出标记。
    expect(ctxA.json.lastActualReturn).toBeUndefined();
    expect(ctxA.text).not.toContain("supersecretbearer1234567890");

    expect((await managementGet(mgmtPort, "/management/v1/activities", tCtx)).status).toBe(403);
    expect((await managementGet(mgmtPort, "/management/v1/modules", tCtx)).status).toBe(403);
    expect((await managementGet(mgmtPort, "/management/v1/environment", tCtx)).status).toBe(403);

    // 跨项目读取 A 范围令牌查 B：403，且响应不含 B 的名称、路径或正文标记。
    const crossCtx = await managementGet(mgmtPort, `/management/v1/context?projectId=${projB.id}`, tCtx);
    expect(crossCtx.status).toBe(403);
    expect(crossCtx.text).not.toContain("PROJ_B_PROMPT_BODY_MARK");
    expect(crossCtx.text).not.toContain(projBDir);
    expect(crossCtx.text).not.toContain(projB.name);

    // 只授 activities:read 的身份：能读 A 活动但不能读 B 活动、模块正文、上下文正文、环境。
    const tAct = hub.createManagementToken({
      label: "仅脱敏活动",
      capabilities: ["activities:read"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 60,
    }).token;
    const actA = await managementGet(mgmtPort, `/management/v1/activities?projectId=${projA.id}`, tAct);
    expect(actA.status).toBe(200);
    const actEntries = actA.json.activities as Array<Record<string, unknown>>;
    expect(actEntries.some((e) => e.tool === "run_command" && e.execution === "failed")).toBe(true);
    // 凭据样式值脱敏，且 B 的活动不出现。
    expect(actA.text).not.toContain("supersecretbearer1234567890");
    expect(actA.text).not.toContain("PROJ_B_ACTIVITY_MARK");
    expect(actA.text).not.toContain(projBDir);
    // 无凭据/哈希字段泄漏。
    expect(actA.text).not.toContain("tokenHash");

    const crossAct = await managementGet(mgmtPort, `/management/v1/activities?projectId=${projB.id}`, tAct);
    expect(crossAct.status).toBe(403);
    expect(crossAct.text).not.toContain("PROJ_B_ACTIVITY_MARK");
    expect((await managementGet(mgmtPort, `/management/v1/context?projectId=${projA.id}`, tAct)).status).toBe(403);
    expect((await managementGet(mgmtPort, `/management/v1/modules?projectId=${projA.id}`, tAct)).status).toBe(403);
    expect((await managementGet(mgmtPort, "/management/v1/environment", tAct)).status).toBe(403);

    // 只授 modules:read 的身份：返回项目 A 作用域可见模块正文，不含 B 专属模块。
    const tMod = hub.createManagementToken({
      label: "仅模块正文",
      capabilities: ["modules:read"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 60,
    }).token;
    const modA = await managementGet(mgmtPort, `/management/v1/modules?projectId=${projA.id}`, tMod);
    expect(modA.status).toBe(200);
    expect(modA.text).toContain("PROJ_A_PROMPT_BODY_MARK");
    expect(modA.text).not.toContain("PROJ_B_PROMPT_BODY_MARK");
    expect((await managementGet(mgmtPort, `/management/v1/modules?projectId=${projB.id}`, tMod)).status).toBe(403);

    // 显式指定不存在项目返回 404 而非泄漏。
    expect((await managementGet(mgmtPort, "/management/v1/context?projectId=no-such", tCtx)).status).toBe(404);
  }, 30_000);

  it("助手可从命令失败记录定位环境缺项（活动权限与正文权限独立生效）", async () => {
    const stateDir = makeTempDir();
    const hub = await createManagementHub(stateDir, { interpreterVersion: null });
    const projDir = makeTempDir("gemini-mgmt-diag-proj-");
    const project = hub.projectStore.addProject(projDir);
    const mgmtPort = await hub.setManagementEnabled(true, 0);
    const hubBase = `http://127.0.0.1:${await hub.start()}`;
    const oauthToken = await completeOAuthFlow(hubBase, hub.createPairingWindow().code);

    // 关闭解释器字段启用，模拟模型未在上下文中拿到解释器版本。
    hub.updateConfig({ runtimeEnvironmentFields: ["system"], toolchainTools: ["python"] });
    await hub.probeToolchain();

    const fail = await callMcp(hubBase, oauthToken, 1, "run_command", {
      cwd: projDir,
      command: 'powershell -Command "throw \'SYNTAX_MARKER_FAIL_OUTPUT\'"',
    });
    expect(fail.status).toBe(200);

    const bothToken = hub.createManagementToken({
      label: "诊断读权限",
      capabilities: ["activities:read", "environment:read"],
      allowedProjectIds: [project.id],
      ttlMinutes: 60,
    }).token;
    const diag = await managementGet(
      mgmtPort,
      `/management/v1/diagnostics/command-failures?projectId=${project.id}`,
      bothToken
    );
    expect(diag.status).toBe(200);
    expect(diag.json.environmentReadIncluded).toBe(true);
    const analysis = diag.json.environmentAnalysis as Record<string, unknown>;
    expect(Array.isArray(analysis.gaps)).toBe(true);
    const gaps = (analysis.gaps as string[]).join("\n");
    expect(gaps).toContain("解释器");
    expect(gaps).toMatch(/未启用|未开启|未勾选/);
    const failures = diag.json.failures as Array<Record<string, unknown>>;
    expect(failures.some((f) => f.execution === "failed" || (f.exitCode !== undefined && f.exitCode !== 0))).toBe(true);
    expect((diag.json.version as Record<string, unknown>).hubVersion).toBeTruthy();
    expect((diag.json.version as Record<string, unknown>).apiVersion).toBe("1");

    // 只有活动权限：能读失败摘要，但环境分析严格为 null（不串权）。
    const onlyAct = hub.createManagementToken({
      label: "仅活动诊断",
      capabilities: ["activities:read"],
      allowedProjectIds: [project.id],
      ttlMinutes: 60,
    }).token;
    const diagActOnly = await managementGet(
      mgmtPort,
      `/management/v1/diagnostics/command-failures?projectId=${project.id}`,
      onlyAct
    );
    expect(diagActOnly.status).toBe(200);
    expect(diagActOnly.json.environmentReadIncluded).toBe(false);
    expect(diagActOnly.json.environmentAnalysis).toBeNull();
    expect(diagActOnly.text).not.toContain("gaps");

    // 只有环境权限：不能读失败活动日志。
    const onlyEnv = hub.createManagementToken({
      label: "仅环境",
      capabilities: ["environment:read"],
      allowedProjectIds: [project.id],
      ttlMinutes: 60,
    }).token;
    expect(
      (await managementGet(mgmtPort, `/management/v1/diagnostics/command-failures?projectId=${project.id}`, onlyEnv))
        .status
    ).toBe(403);
    const envRes = await managementGet(mgmtPort, `/management/v1/environment?projectId=${project.id}`, onlyEnv);
    expect(envRes.status).toBe(200);
    expect(envRes.json.runtimeEnvironment).toBeTruthy();
  }, 30_000);

  it("管理入口偏好与令牌哈希跨重启保留，撤销在重启后仍生效且重启后仅绑定回环", async () => {
    const stateDir = makeTempDir();
    const hub1 = await createManagementHub(stateDir);
    await hub1.setManagementEnabled(true, 0);
    const active = hub1.createManagementToken({
      label: "重启保留令牌",
      capabilities: ["environment:read"],
      allowedProjectIds: null,
      ttlMinutes: 60,
    });
    const revoked = hub1.createManagementToken({
      label: "重启前撤销令牌",
      capabilities: ["environment:read"],
      allowedProjectIds: null,
      ttlMinutes: 60,
    });
    hub1.revokeManagementToken(revoked.summary.id);
    await hub1.close();

    // 第二次启动通过 managementPort: 0 覆盖监听端口，配置 managementEnabled 已持久化为 true。
    const runtimeEnvironment = new RuntimeEnvironmentProbe({
      platform: "win32",
      now: () => Date.UTC(2026, 11, 24, 4, 0, 0),
      runProbe: async () => ({ stdout: "PS_VERSION=5.1.19041.7940\n", exitCode: 0, failed: false }),
    });
    const hub2 = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: new AllowOncePrompter(),
      runtimeEnvironment,
      managementPort: 0,
      defaultGlobalRoot: path.join(stateDir, "empty-skills"),
      mcpBridgeOptions: { discoveryHomeDir: stateDir, discoveryAppDataDir: stateDir },
      log: () => undefined,
    });
    hubs.push(hub2);
    await hub2.start();

    const snap = hub2.getSnapshot();
    expect(snap.management.enabled).toBe(true);
    expect(snap.management.listening).toBe(true);
    expect(snap.management.loopbackHost).toBe("127.0.0.1");
    const mgmtPort = snap.management.activePort!;
    const r1 = await managementGet(mgmtPort, "/management/v1/environment", active.token);
    expect(r1.status).toBe(200);
    expect((await managementGet(mgmtPort, "/management/v1/environment", revoked.token)).status).toBe(401);
    expect(JSON.stringify(snap.management.tokens)).not.toContain(active.token);
  });
});
