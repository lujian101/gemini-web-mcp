import { randomBytes, createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { HubService } from "../src/core/hub-service.js";
import { createManagementMcpServer } from "../src/core/management-mcp.js";
import { RuntimeEnvironmentProbe } from "../src/core/runtime-environment.js";
import { ToolchainProbe } from "../src/core/toolchain.js";
import { createManagementExpressApp } from "../src/core/management-server.js";
import { HUB_VERSION } from "../src/version.js";
import type { ManagementCapability } from "../src/core/local-management-auth.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";

const ALL_CAPABILITIES: ManagementCapability[] = [
  "environment:read",
  "modules:read",
  "context:read",
  "activities:read",
  "drafts:propose",
];

const EXPECTED_MANAGEMENT_TOOLS = [
  "management_get_overview",
  "management_get_environment",
  "management_list_modules",
  "management_get_context",
  "management_list_activities",
  "management_get_command_failures",
  "management_submit_draft",
  "management_list_drafts",
  "management_get_draft",
  "management_withdraw_draft",
];

const PUBLIC_BUILTIN_TOOLS = [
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
];

class AllowOncePrompter implements ApprovalPrompter {
  public calls: ApprovalPromptRequest[] = [];
  async ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    this.calls.push(request);
    return "allow_once";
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

function parseRpcPayload(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim());
  if (dataLines.length > 0) {
    return JSON.parse(dataLines[dataLines.length - 1]) as Record<string, unknown>;
  }
  return {};
}

let rawRpcSeq = 10_000;

async function rawManagementRpc(
  port: number,
  token: string | undefined,
  method: string,
  params?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
  rawBody?: string
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...extraHeaders,
  };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  const body =
    rawBody ??
    JSON.stringify({
      jsonrpc: "2.0",
      id: ++rawRpcSeq,
      method,
      ...(params !== undefined ? { params } : {}),
    });
  const res = await fetch(`http://127.0.0.1:${port}/management/v1/mcp`, {
    method: "POST",
    headers,
    body,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = parseRpcPayload(text);
  } catch {
    json = {};
  }
  return { status: res.status, text, json, headers: res.headers };
}

async function httpJson(
  port: number,
  method: string,
  pathSuffix: string,
  token?: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {}
) {
  const headers: Record<string, string> = { ...extraHeaders };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${port}${pathSuffix}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { status: res.status, text, json };
}

interface ToolEnvelope {
  isError: boolean;
  data: Record<string, unknown>;
  rawText: string;
}

async function callMgmtTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
): Promise<ToolEnvelope> {
  const result = (await client.callTool({ name, arguments: args })) as unknown as {
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
  const text = result.content?.find((c) => c.type === "text")?.text;
  expect(text, `tool ${name} must return text content`).toBeTruthy();
  const data = JSON.parse(text!) as Record<string, unknown>;
  if (!result.isError && result.structuredContent !== undefined) {
    expect(result.structuredContent).toEqual(data);
  }
  return { isError: Boolean(result.isError), data, rawText: text! };
}

function expectMcpErrorMatchesHttp(
  mcp: ToolEnvelope,
  http: { status: number; json: Record<string, unknown> },
  expectedStatus?: number,
  expectedCode?: string
) {
  expect(mcp.isError).toBe(true);
  expect(mcp.data.status).toBe(http.status);
  expect(mcp.data.error).toBe(http.json.error);
  expect(mcp.data.message).toBe(http.json.message);
  for (const key of Object.keys(http.json)) {
    if (key === "error" || key === "message") continue;
    expect(mcp.data[key]).toEqual(http.json[key]);
  }
  if (expectedStatus !== undefined) expect(mcp.data.status).toBe(expectedStatus);
  if (expectedCode !== undefined) expect(mcp.data.error).toBe(expectedCode);
}

function withoutGeneratedAt(value: Record<string, unknown>): Record<string, unknown> {
  const cloned = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  const version = cloned.version as Record<string, unknown> | undefined;
  if (version && "generatedAt" in version) delete version.generatedAt;
  return cloned;
}

function expectClientHttpError(err: unknown, status: number) {
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  expect(code === status || message.includes(String(status)), `expected HTTP ${status}, got ${String(code)} ${message}`).toBe(
    true
  );
}

describe("让本机助手通过管理工具复用读取和提议能力", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];
  const clients: Client[] = [];

  function makeTempDir(prefix = "gemini-mgmt-mcp-"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const client of clients.splice(0).reverse()) {
      try {
        await client.close();
      } catch {
        // ignore transport already closed
      }
    }
    for (const hub of hubs.splice(0).reverse()) {
      try {
        await hub.close();
      } catch {
        // ignore close errors during cleanup
      }
    }
    for (const dir of tempDirs.splice(0).reverse()) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });

  async function createHub(
    stateDir: string,
    opts: { now?: () => number; prompter?: ApprovalPrompter } = {}
  ) {
    const logs: Array<{ event: string; meta?: Record<string, unknown> }> = [];
    const fixedObservedAt = Date.UTC(2026, 11, 24, 4, 0, 0);
    const runtimeEnvironment = new RuntimeEnvironmentProbe({
      platform: "win32",
      release: "10.0.19045",
      arch: "x64",
      now: () => fixedObservedAt,
      runProbe: async () => ({
        stdout: "PS_VERSION=5.1.19041.7940\r\nPS_EDITION=Desktop\r\n",
        exitCode: 0,
        failed: false,
      }),
    });
    const toolchainProbe = new ToolchainProbe({
      platform: "win32",
      now: () => fixedObservedAt,
      runProbe: async (invocation) => {
        if (invocation.toolId === "python") {
          return { stdout: "Python 3.11.9\n", exitCode: 0, failed: false };
        }
        return { stdout: "", exitCode: null, missing: true, failed: true };
      },
    });
    const hub = new HubService({
      port: 0,
      managementPort: 0,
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
      log: (event, meta) => {
        logs.push({ event, meta });
      },
    });
    hubs.push(hub);
    await hub.probeRuntimeEnvironment();
    return { hub, logs };
  }

  async function connectClient(port: number, token: string): Promise<Client> {
    const client = new Client({ name: "management-test-assistant", version: "1.0.0" }, { capabilities: {} });
    clients.push(client);
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/management/v1/mcp`),
      { requestInit: { headers: { Authorization: `Bearer ${token}` } } }
    );
    await client.connect(transport);
    return client;
  }

  async function publicMcpTool(baseUrl: string, token: string, name: string, args: Record<string, unknown> = {}) {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rawRpcSeq, method: "tools/call", params: { name, arguments: args } }),
    });
    const text = await res.text();
    const body = parseRpcPayload(text);
    const result = body.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
    const contentText = result?.content?.[0]?.text;
    let data: Record<string, unknown> | null = null;
    if (contentText) {
      try {
        data = JSON.parse(contentText) as Record<string, unknown>;
      } catch {
        data = { rawText: contentText };
      }
    }
    return {
      status: res.status,
      text,
      body,
      data,
    };
  }

  function seedTwoProjects(hub: HubService) {
    const projADir = makeTempDir("gemini-mgmt-mcp-proj-a-");
    const projBDir = makeTempDir("gemini-mgmt-mcp-proj-b-");
    const projA = hub.projectStore.addProject(projADir);
    const projB = hub.projectStore.addProject(projBDir);
    const moduleA = hub.projectStore.addPromptModule({
      title: "项目A规范正文",
      scope: "project",
      projectId: projA.id,
      content: "MOD_A_BASE_CONTENT_第一行规范。\nMOD_A_BASE_LINE2",
    });
    const moduleB = hub.projectStore.addPromptModule({
      title: "项目B隔离规范",
      scope: "project",
      projectId: projB.id,
      content: "MOD_B_SECRET_CONTENT_不可泄露",
    });
    return { projA, projB, projADir, projBDir, moduleA, moduleB };
  }

  it("验证管理 MCP 独立回环挂载、公网隔离与来源令牌门禁矩阵", { timeout: 30_000 }, async () => {
    const stateDir = makeTempDir();
    const { hub, logs } = await createHub(stateDir);
    const hubPort = await hub.start();
    const hubBase = `http://127.0.0.1:${hubPort}`;
    const oauthToken = await completeOAuthFlow(hubBase, hub.createPairingWindow().code);

    // 未开启管理入口时不监听；公网转发入口根本不挂载 /management/v1/mcp。
    const pubBefore = await httpJson(hubPort, "POST", "/management/v1/mcp", oauthToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    expect(pubBefore.status).toBe(404);

    const mgmtPort = await hub.setManagementEnabled(true, 0);
    expect(mgmtPort).toBeGreaterThan(0);
    expect(hub.getSnapshot().management.listening).toBe(true);
    expect(hub.getSnapshot().management.activePort).toBe(mgmtPort);

    const { token } = hub.createManagementToken({
      label: "门禁矩阵助手",
      capabilities: ALL_CAPABILITIES,
      allowedProjectIds: null,
      ttlMinutes: 120,
    });

    // 公网入口（承接 OAuth 与 Funnel 的主应用）即使带有效管理令牌也 404。
    const pubWithMgmt = await httpJson(hubPort, "POST", "/management/v1/mcp", token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    expect(pubWithMgmt.status).toBe(404);
    // 管理令牌不能调用公网 /mcp。
    const pubMcpWithMgmt = await fetch(`${hubBase}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(pubMcpWithMgmt.status).toBe(401);

    // GET / DELETE 返回 405 JSON-RPC 错误（官方 SDK 客户端也依赖 GET 405 表示不支持 SSE 流）。
    for (const method of ["GET", "DELETE"]) {
      const r = await httpJson(mgmtPort, method, "/management/v1/mcp", token, undefined, {
        accept: "application/json, text/event-stream",
      });
      expect(r.status).toBe(405);
      expect((r.json.error as { code?: number } | undefined)?.code).toBe(-32000);
    }

    // 未匹配的 /management/v1 路径与任何发布/批准/回滚路径都返回 JSON 404。
    for (const [method, suffix] of [
      ["POST", "/management/v1/publish"],
      ["POST", "/management/v1/drafts/draft_x/approve"],
      ["POST", "/management/v1/drafts/draft_x/publish"],
      ["POST", "/management/v1/drafts/draft_x/rebase"],
      ["POST", "/management/v1/versions/pv_1/rollback"],
      ["GET", "/management/v1/nonexistent"],
      ["POST", "/management/v1/mcp/extra"],
    ] as const) {
      const r = await httpJson(mgmtPort, method, suffix, token, method === "POST" ? {} : undefined);
      expect(r.status, `${method} ${suffix}`).toBe(404);
      expect(r.json).toEqual({ error: "not_found" });
    }

    // 四种无效/越界凭据对 initialize、tools/list、tools/call 一律 401 并带 WWW-Authenticate。
    const invalidBearers: Array<{ label: string; token?: string }> = [
      { label: "无令牌", token: undefined },
      { label: "伪造令牌", token: "gwm_local_forged_token_0123456789abcdef" },
      { label: "普通 OAuth 令牌", token: oauthToken },
      { label: "桌面 adminToken", token: hub.adminToken },
    ];
    for (const item of invalidBearers) {
      for (const [method, params] of [
        ["initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "probe", version: "1" } }],
        ["tools/list", {}],
        ["tools/call", { name: "management_get_overview", arguments: {} }],
      ] as const) {
        const r = await rawManagementRpc(mgmtPort, item.token, method, params as Record<string, unknown>);
        expect(r.status, `${item.label} ${method}`).toBe(401);
        expect(r.json.error).toBe("invalid_management_token");
        expect(r.headers.get("www-authenticate")).toContain("Bearer");
        expect(r.text).not.toContain("门禁矩阵助手");
      }
    }

    // 五种以上代理转发头全部 404（即使本机回环且令牌有效）。
    const forwardingCases: Record<string, string> = {
      "x-forwarded-for": "203.0.113.5",
      "x-forwarded-host": "public.example.com",
      "x-forwarded-proto": "https",
      forwarded: "for=203.0.113.5;proto=https",
      "x-real-ip": "203.0.113.5",
      "cf-connecting-ip": "203.0.113.5",
      "tailscale-user-login": "external-user",
    };
    for (const [name, value] of Object.entries(forwardingCases)) {
      const r = await rawManagementRpc(mgmtPort, token, "tools/list", {}, { [name]: value });
      expect(r.status, `forwarding header ${name}`).toBe(404);
    }

    // 浏览器 Origin 头一律 403（不要求先过令牌鉴权）。
    for (const origin of ["http://evil.example", "https://gemini.google.com", "null"]) {
      const r = await rawManagementRpc(mgmtPort, token, "tools/call", {
        name: "management_get_overview",
        arguments: {},
      }, { Origin: origin });
      expect(r.status).toBe(403);
      expect(r.json).toEqual({ error: "origin_header_not_allowed" });
    }

    // 非回环 socket 地址 404（通过真实门禁中间件直接注入非回环 remoteAddress 验证）。
    const gateApp = createManagementExpressApp({
      query: hub.managementQuery,
      authStore: hub.managementAuthStore,
      drafts: hub.promptDrafts,
      isEnabled: () => true,
    });
    const routerStack = (gateApp as unknown as {
      router: { stack: Array<{ handle: (req: unknown, res: unknown, next: () => void) => void }> };
    }).router.stack;
    const gateLayer = routerStack.find((layer) => layer.handle.length === 3)!;
    for (const remoteAddress of ["203.0.113.5", "::ffff:198.51.100.9"]) {
      let statusCode = 0;
      let nextCalled = false;
      const fakeReq = {
        socket: { remoteAddress },
        path: "/management/v1/mcp",
        headers: { authorization: `Bearer ${token}` },
      };
      const fakeRes = {
        status(code: number) {
          statusCode = code;
          return fakeRes;
        },
        end() {
          return fakeRes;
        },
        json() {
          return fakeRes;
        },
      };
      gateLayer.handle(fakeReq, fakeRes, () => {
        nextCalled = true;
      });
      expect(statusCode).toBe(404);
      expect(nextCalled).toBe(false);
    }

    // 非法 JSON 与超过 512kb 请求体返回结构化 4xx，不泄漏堆栈或明文令牌。
    const badJson = await rawManagementRpc(mgmtPort, token, "tools/list", undefined, {}, "{invalid-json");
    expect(badJson.status).toBe(400);
    expect(badJson.json).toEqual({ error: "invalid_request" });
    const hugeBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "management_submit_draft", arguments: { rationale: "x".repeat(600_000) } },
    });
    const tooLarge = await rawManagementRpc(mgmtPort, token, "tools/call", undefined, {}, hugeBody);
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.json).toEqual({ error: "invalid_request" });
    expect(tooLarge.text).not.toContain(token);

    // 有效管理令牌可正常 initialize 与 tools/list；日志无令牌明文且带 management.mcp. 前缀。
    const okInit = await rawManagementRpc(mgmtPort, token, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "direct-http-probe", version: "1.0.0" },
    });
    expect(okInit.status).toBe(200);
    expect((okInit.json.result as { serverInfo?: { name?: string } })?.serverInfo?.name).toBe(
      "gemini-web-mcp-management"
    );
    const okList = await rawManagementRpc(mgmtPort, token, "tools/list", {});
    expect(okList.status).toBe(200);
    expect(((okList.json.result as { tools: Array<{ name: string }> }).tools)).toHaveLength(10);

    expect(logs.some((l) => l.event.startsWith("management.mcp."))).toBe(true);
    for (const entry of logs) {
      expect(JSON.stringify(entry)).not.toContain(token);
    }
    const diskAuth = fs.readFileSync(path.join(stateDir, "management-auth.json"), "utf8");
    expect(diskAuth).not.toContain(token);
  });

  it("对照同一令牌在 HTTP 与管理 MCP 两入口的查询与草稿读取内容", { timeout: 30_000 }, async () => {
    const fixedNow = Date.UTC(2026, 11, 24, 6, 0, 0);
    const stateDir = makeTempDir();
    const { hub } = await createHub(stateDir, { now: () => fixedNow });
    const { projA, projB, projADir, projBDir, moduleA } = seedTwoProjects(hub);

    const mgmtPort = await hub.setManagementEnabled(true, 0);
    const hubBase = `http://127.0.0.1:${await hub.start()}`;
    const oauthToken = await completeOAuthFlow(hubBase, hub.createPairingWindow().code);

    // 产生真实活动：A 上下文、A 带凭据样式输出的失败命令、B 失败命令、A 目录列表。
    const ctxA = await publicMcpTool(hubBase, oauthToken, "load_project_context", { project: projA.id });
    expect(ctxA.status).toBe(200);
    expect(ctxA.data?.status).toBe("ok");
    await publicMcpTool(hubBase, oauthToken, "run_command", {
      cwd: projADir,
      command: 'Write-Output "API_TOKEN=supersecrettoken9876543210"; Write-Error "SyntaxError: invalid token A"; exit 7',
    });
    await publicMcpTool(hubBase, oauthToken, "run_command", {
      cwd: projBDir,
      command: 'Write-Output "PROJ_B_RUN_MARK"; exit 5',
    });
    await publicMcpTool(hubBase, oauthToken, "list_directory", { directory: projADir });

    const { token: tokenT1 } = hub.createManagementToken({
      label: "项目A全能力助手",
      capabilities: ALL_CAPABILITIES,
      allowedProjectIds: [projA.id],
      ttlMinutes: 120,
    });
    const client = await connectClient(mgmtPort, tokenT1);

    async function expectPair(
      httpPath: string,
      toolName: string,
      toolArgs: Record<string, unknown>,
      opts: { stripGeneratedAt?: boolean } = {}
    ) {
      const http = await httpJson(mgmtPort, "GET", httpPath, tokenT1);
      expect(http.status, `HTTP GET ${httpPath}`).toBe(200);
      const mcp = await callMgmtTool(client, toolName, toolArgs);
      expect(mcp.isError, `${toolName} must succeed`).toBe(false);
      if (opts.stripGeneratedAt) {
        expect(withoutGeneratedAt(mcp.data)).toEqual(withoutGeneratedAt(http.json));
      } else {
        expect(mcp.data).toEqual(http.json);
      }
      return mcp.data;
    }

    const overview = await expectPair("/management/v1/overview", "management_get_overview", {});
    expect(overview.projects).toHaveLength(1);
    expect((overview.principal as { allowedProjectIds: string[] }).allowedProjectIds).toEqual([projA.id]);
    const catalog = overview.capabilityCatalog as Array<{ id: string; granted: boolean }>;
    expect(catalog.map((c) => c.id).sort()).toEqual([...ALL_CAPABILITIES].sort());
    expect(catalog.every((c) => c.granted)).toBe(true);

    await expectPair("/management/v1/environment", "management_get_environment", {});
    await expectPair(
      `/management/v1/environment?projectId=${encodeURIComponent(projA.id)}`,
      "management_get_environment",
      { projectId: projA.id }
    );

    const modulesAll = await expectPair("/management/v1/modules", "management_list_modules", {});
    expect(JSON.stringify(modulesAll)).not.toContain("MOD_B_SECRET_CONTENT_不可泄露");
    await expectPair(
      `/management/v1/modules?projectId=${encodeURIComponent(projA.id)}`,
      "management_list_modules",
      { projectId: projA.id }
    );

    const ctxGlobal = await expectPair("/management/v1/context", "management_get_context", {}, { stripGeneratedAt: true });
    const ctxProject = (await expectPair(
      `/management/v1/context?projectId=${encodeURIComponent(projA.id)}`,
      "management_get_context",
      { projectId: projA.id },
      { stripGeneratedAt: true }
    )) as unknown as { mergedText: string };
    const httpCtxProject = await httpJson(
      mgmtPort,
      "GET",
      `/management/v1/context?projectId=${encodeURIComponent(projA.id)}`,
      tokenT1
    );
    expect(ctxProject.mergedText).toBe(httpCtxProject.json.mergedText);
    expect(ctxProject.mergedText).toContain("MOD_A_BASE_CONTENT_第一行规范。");
    expect(ctxProject.mergedText).not.toContain("MOD_B_SECRET_CONTENT_不可泄露");
    expect(ctxGlobal).toBeTruthy();

    // 活动过滤与二次凭据脱敏：字符串数字 limit 也按 HTTP 语义一致处理。
    const activities = await expectPair(
      `/management/v1/activities?projectId=${encodeURIComponent(projA.id)}&tool=run_command&limit=5`,
      "management_list_activities",
      { projectId: projA.id, tool: "run_command", limit: 5 }
    );
    expect((activities.activities as unknown[]).length).toBeGreaterThan(0);
    expect(JSON.stringify(activities)).not.toContain("supersecrettoken9876543210");
    expect(JSON.stringify(activities)).not.toContain("PROJ_B_RUN_MARK");
    await expectPair(
      `/management/v1/activities?projectId=${encodeURIComponent(projA.id)}&execution=failed&status=allowed`,
      "management_list_activities",
      { projectId: projA.id, execution: "failed", status: "allowed" }
    );
    await expectPair("/management/v1/activities?limit=3", "management_list_activities", { limit: "3" });
    // HTTP getQueryLimit 对 "0" 放行并由 listActivities 收敛到最小 1 条；MCP 数值 0 与字符串 "0" 保持完全一致。
    const zeroLimit = await expectPair("/management/v1/activities?limit=0", "management_list_activities", { limit: 0 });
    expect((zeroLimit.activities as unknown[]).length).toBe(1);

    const failures = await expectPair(
      `/management/v1/diagnostics/command-failures?projectId=${encodeURIComponent(projA.id)}&limit=10`,
      "management_get_command_failures",
      { projectId: projA.id, limit: 10 },
      { stripGeneratedAt: true }
    );
    expect((failures.failures as unknown[]).length).toBeGreaterThan(0);
    expect(failures.environmentReadIncluded).toBe(true);
    expect(JSON.stringify(failures)).not.toContain("supersecrettoken9876543210");

    // limit 非数字/负数/小数/非数值类型与 HTTP getQueryLimit 400 invalid_limit 完全一致。
    for (const badLimit of ["abc", "-3", "1.5", "", -3, 1.5, null, true]) {
      const http = await httpJson(
        mgmtPort,
        "GET",
        `/management/v1/activities?limit=${encodeURIComponent(String(badLimit))}`,
        tokenT1
      );
      const mcp = await callMgmtTool(client, "management_list_activities", { limit: badLimit });
      expectMcpErrorMatchesHttp(mcp, http, 400, "invalid_limit");
    }
    const failHttpLimit = await httpJson(mgmtPort, "GET", "/management/v1/diagnostics/command-failures?limit=abc", tokenT1);
    expectMcpErrorMatchesHttp(
      await callMgmtTool(client, "management_get_command_failures", { limit: "abc" }),
      failHttpLimit,
      400,
      "invalid_limit"
    );

    // HTTP 与 MCP 混合提交草稿后，列表/详情/状态筛选返回 JSON 逐字段直接深度相等。
    const draftHttpRes = await httpJson(mgmtPort, "POST", "/management/v1/drafts", tokenT1, {
      rationale: "HTTP 通道提交的项目 A 草稿",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "MOD_A_BASE_CONTENT_HTTP_PROPOSED" },
      expectedBaseRevision: moduleA.revision,
    });
    expect(draftHttpRes.status).toBe(201);
    const draftHttpId = (draftHttpRes.json.draft as { id: string }).id;

    const draftMcpSubmit = await callMgmtTool(client, "management_submit_draft", {
      rationale: "MCP 通道提交的项目 A 草稿",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "MOD_A_BASE_CONTENT_MCP_PROPOSED" },
      expectedBaseRevision: moduleA.revision,
    });
    expect(draftMcpSubmit.isError).toBe(false);
    expect(draftMcpSubmit.data.version).toEqual({ apiVersion: "1", hubVersion: HUB_VERSION });
    const draftMcpId = (draftMcpSubmit.data.draft as { id: string }).id;

    for (const id of [draftHttpId, draftMcpId]) {
      const httpGet = await httpJson(mgmtPort, "GET", `/management/v1/drafts/${id}`, tokenT1);
      expect(httpGet.status).toBe(200);
      const mcpGet = await callMgmtTool(client, "management_get_draft", { draftId: id });
      expect(mcpGet.isError).toBe(false);
      expect(mcpGet.data).toEqual(httpGet.json);
    }
    // MCP 提交返回的 draft 与 HTTP GET 同一记录完全一致。
    expect(draftMcpSubmit.data.draft).toEqual(
      (await httpJson(mgmtPort, "GET", `/management/v1/drafts/${draftMcpId}`, tokenT1)).json.draft
    );

    for (const suffix of ["", "?status=pending", "?status=published", "?status=unknown_status"]) {
      const httpList = await httpJson(mgmtPort, "GET", `/management/v1/drafts${suffix}`, tokenT1);
      const mcpList = await callMgmtTool(
        client,
        "management_list_drafts",
        suffix ? { status: new URLSearchParams(suffix).get("status")! } : {}
      );
      expect(mcpList.isError).toBe(false);
      expect(mcpList.data).toEqual(httpList.json);
    }
    expect((await callMgmtTool(client, "management_list_drafts")).data.drafts).toHaveLength(2);

    // 桌面拒绝一份后，status=rejected 两入口筛选一致。
    hub.rejectPromptDraftOnDesktop(draftHttpId, { note: "桌面退回修改措辞" });
    const rejectedHttp = await httpJson(mgmtPort, "GET", "/management/v1/drafts?status=rejected", tokenT1);
    const rejectedMcp = await callMgmtTool(client, "management_list_drafts", { status: "rejected" });
    expect(rejectedMcp.data).toEqual(rejectedHttp.json);
    expect(rejectedMcp.data.drafts).toHaveLength(1);

    // management_withdraw_draft 与 HTTP DELETE 的返回结构一致：分别建一份经 MCP 撤回、一份经 HTTP 撤回。
    const withdrawMcpTarget = await callMgmtTool(client, "management_submit_draft", {
      rationale: "待 MCP 撤回的草稿",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "TO_BE_WITHDRAWN_VIA_MCP" },
    });
    const withdrawTargetId = (withdrawMcpTarget.data.draft as { id: string }).id;
    const twinHttp = await httpJson(mgmtPort, "POST", "/management/v1/drafts", tokenT1, {
      rationale: "对照 HTTP 撤回的草稿",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "TO_BE_WITHDRAWN_VIA_HTTP" },
    });
    expect(twinHttp.status).toBe(201);
    const twinId = (twinHttp.json.draft as { id: string }).id;

    const twinHttpDelete = await httpJson(mgmtPort, "DELETE", `/management/v1/drafts/${twinId}`, tokenT1);
    expect(twinHttpDelete.status).toBe(200);
    const twinMcpDelete = await callMgmtTool(client, "management_withdraw_draft", { draftId: withdrawTargetId });
    expect(twinMcpDelete.isError).toBe(false);
    expect(twinMcpDelete.data).toEqual({ version: twinHttpDelete.json.version, removed: true, id: withdrawTargetId });

    // 重复撤回同一已删草稿：MCP 与 HTTP 一样返回 404 draft_not_found。
    expectMcpErrorMatchesHttp(
      await callMgmtTool(client, "management_withdraw_draft", { draftId: withdrawTargetId }),
      await httpJson(mgmtPort, "DELETE", `/management/v1/drafts/${withdrawTargetId}`, tokenT1),
      404,
      "draft_not_found"
    );

    // 不存在/非字符串/空 draftId 均映射为与 HTTP 缺失草稿一样的 404 draft_not_found。
    for (const badId of ["draft_missing_000", "", 123, { x: 1 }]) {
      const httpPath =
        typeof badId === "string" && badId.length > 0
          ? `/management/v1/drafts/${encodeURIComponent(badId)}`
          : "/management/v1/drafts/draft_definitely_missing";
      const httpMiss = await httpJson(mgmtPort, "GET", httpPath, tokenT1);
      const mcpMiss = await callMgmtTool(client, "management_get_draft", { draftId: badId });
      expectMcpErrorMatchesHttp(mcpMiss, httpMiss, 404, "draft_not_found");
      const mcpWithdrawMiss = await callMgmtTool(client, "management_withdraw_draft", { draftId: badId });
      const httpWithdrawMiss = await httpJson(mgmtPort, "DELETE", httpPath, tokenT1);
      expectMcpErrorMatchesHttp(mcpWithdrawMiss, httpWithdrawMiss, 404, "draft_not_found");
    }
  });

  it("按能力与项目范围逐项对照 HTTP 与管理 MCP 的裁剪和拒绝结果", { timeout: 30_000 }, async () => {
    const fixedNow = Date.UTC(2026, 11, 24, 7, 0, 0);
    const stateDir = makeTempDir();
    const { hub } = await createHub(stateDir, { now: () => fixedNow });
    const { projA, projB, projADir, moduleA, moduleB } = seedTwoProjects(hub);

    const mgmtPort = await hub.setManagementEnabled(true, 0);
    const hubBase = `http://127.0.0.1:${await hub.start()}`;
    const oauthToken = await completeOAuthFlow(hubBase, hub.createPairingWindow().code);
    await publicMcpTool(hubBase, oauthToken, "run_command", {
      cwd: projADir,
      command: 'Write-Output "cap matrix"; exit 4',
    });

    // T2 仅 context:read：两入口上下文都剔除 lastActualReturn 且其余字段一致；调活动/环境/模块与 HTTP 一样 403。
    const contextOnly = hub.createManagementToken({
      label: "仅上下文能力",
      capabilities: ["context:read"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 120,
    }).token;
    const clientContextOnly = await connectClient(mgmtPort, contextOnly);
    const ctxHttp = await httpJson(
      mgmtPort,
      "GET",
      `/management/v1/context?projectId=${encodeURIComponent(projA.id)}`,
      contextOnly
    );
    expect(ctxHttp.status).toBe(200);
    expect(ctxHttp.json.lastActualReturn).toBeUndefined();
    expect(ctxHttp.json.activityEvidenceOmitted).toBeTruthy();
    const ctxMcp = await callMgmtTool(clientContextOnly, "management_get_context", { projectId: projA.id });
    expect(ctxMcp.isError).toBe(false);
    expect(withoutGeneratedAt(ctxMcp.data)).toEqual(withoutGeneratedAt(ctxHttp.json));

    for (const [tool, args, httpPath] of [
      ["management_get_environment", { projectId: projA.id }, `/management/v1/environment?projectId=${projA.id}`],
      ["management_list_modules", { projectId: projA.id }, `/management/v1/modules?projectId=${projA.id}`],
      ["management_list_activities", { projectId: projA.id }, `/management/v1/activities?projectId=${projA.id}`],
      [
        "management_get_command_failures",
        { projectId: projA.id },
        `/management/v1/diagnostics/command-failures?projectId=${projA.id}`,
      ],
    ] as const) {
      const http = await httpJson(mgmtPort, "GET", httpPath, contextOnly);
      expect(http.status).toBe(403);
      expectMcpErrorMatchesHttp(await callMgmtTool(clientContextOnly, tool, args), http, 403, "insufficient_capability");
    }

    const proposeSeedToken = hub.createManagementToken({
      label: "缺失矩阵种子草稿令牌",
      capabilities: ["drafts:propose"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 120,
    }).token;
    const proposeSeedDraft = await httpJson(mgmtPort, "POST", "/management/v1/drafts", proposeSeedToken, {
      rationale: "供只读令牌越权访问测试的种子草稿",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "SEED_DRAFT_FOR_PROPOSE_FORBIDDEN" },
    });
    expect(proposeSeedDraft.status).toBe(201);
    const targetDraftId = (proposeSeedDraft.json.draft as { id: string }).id;

    // 五项能力逐项缺失矩阵：每个令牌只缺一项，其余四项照常授予。
    const readPairs: Array<{
      cap: ManagementCapability;
      tool: string;
      args: Record<string, unknown>;
      httpPath: string;
    }> = [
      {
        cap: "environment:read",
        tool: "management_get_environment",
        args: { projectId: projA.id },
        httpPath: `/management/v1/environment?projectId=${projA.id}`,
      },
      {
        cap: "modules:read",
        tool: "management_list_modules",
        args: { projectId: projA.id },
        httpPath: `/management/v1/modules?projectId=${projA.id}`,
      },
      {
        cap: "context:read",
        tool: "management_get_context",
        args: { projectId: projA.id },
        httpPath: `/management/v1/context?projectId=${projA.id}`,
      },
      {
        cap: "activities:read",
        tool: "management_list_activities",
        args: { projectId: projA.id },
        httpPath: `/management/v1/activities?projectId=${projA.id}`,
      },
    ];
    for (const missing of ALL_CAPABILITIES) {
      const granted = ALL_CAPABILITIES.filter((c) => c !== missing);
      const token = hub.createManagementToken({
        label: `缺少 ${missing} 的令牌`,
        capabilities: granted,
        allowedProjectIds: [projA.id],
        ttlMinutes: 120,
      }).token;
      const client = await connectClient(mgmtPort, token);
      if (missing !== "drafts:propose") {
        const pair = readPairs.find((p) => p.cap === missing)!;
        const http = await httpJson(mgmtPort, "GET", pair.httpPath, token);
        expectMcpErrorMatchesHttp(
          await callMgmtTool(client, pair.tool, pair.args),
          http,
          403,
          "insufficient_capability"
        );
      }
      if (missing === "activities:read") {
        const failHttp = await httpJson(
          mgmtPort,
          "GET",
          `/management/v1/diagnostics/command-failures?projectId=${projA.id}`,
          token
        );
        expectMcpErrorMatchesHttp(
          await callMgmtTool(client, "management_get_command_failures", { projectId: projA.id }),
          failHttp,
          403,
          "insufficient_capability"
        );
      }
      if (missing === "environment:read") {
        // 命令失败诊断仍可读活动，但不附带环境缺项分析（两入口一致）。
        const httpDiag = await httpJson(
          mgmtPort,
          "GET",
          `/management/v1/diagnostics/command-failures?projectId=${projA.id}`,
          token
        );
        const mcpDiag = await callMgmtTool(client, "management_get_command_failures", { projectId: projA.id });
        expect(mcpDiag.isError).toBe(false);
        expect(withoutGeneratedAt(mcpDiag.data)).toEqual(withoutGeneratedAt(httpDiag.json));
        expect(mcpDiag.data.environmentReadIncluded).toBe(false);
        expect(mcpDiag.data.environmentAnalysis).toBeNull();
      }
      if (missing === "drafts:propose") {
        const submitBody = {
          rationale: "无提议能力尝试提交",
          target: { kind: "existing_module", moduleId: moduleA.id },
          changes: { content: "SHOULD_NOT_BE_SUBMITTED" },
        };
        expectMcpErrorMatchesHttp(
          await callMgmtTool(client, "management_submit_draft", submitBody),
          await httpJson(mgmtPort, "POST", "/management/v1/drafts", token, submitBody),
          403,
          "insufficient_capability"
        );
        expectMcpErrorMatchesHttp(
          await callMgmtTool(client, "management_list_drafts", {}),
          await httpJson(mgmtPort, "GET", "/management/v1/drafts", token),
          403,
          "insufficient_capability"
        );
        expectMcpErrorMatchesHttp(
          await callMgmtTool(client, "management_get_draft", { draftId: targetDraftId }),
          await httpJson(mgmtPort, "GET", `/management/v1/drafts/${targetDraftId}`, token),
          403,
          "insufficient_capability"
        );
        expectMcpErrorMatchesHttp(
          await callMgmtTool(client, "management_withdraw_draft", { draftId: targetDraftId }),
          await httpJson(mgmtPort, "DELETE", `/management/v1/drafts/${targetDraftId}`, token),
          403,
          "insufficient_capability"
        );
        // 草稿未被撤回，仍可由提议者本人读到。
        expect(hub.getSnapshot().promptDrafts.some((d) => d.id === targetDraftId)).toBe(true);
      }
    }

    // 项目范围隔离：仅限 A 的令牌请求 B 的各查询端点，两入口拒绝一致且不泄露 B 名称、根路径与正文标记。
    const t1 = hub.createManagementToken({
      label: "限项目A令牌",
      capabilities: ALL_CAPABILITIES,
      allowedProjectIds: [projA.id],
      ttlMinutes: 120,
    }).token;
    const clientA = await connectClient(mgmtPort, t1);
    for (const [tool, httpBasePath] of [
      ["management_get_environment", "/management/v1/environment"],
      ["management_list_modules", "/management/v1/modules"],
      ["management_get_context", "/management/v1/context"],
      ["management_list_activities", "/management/v1/activities"],
      ["management_get_command_failures", "/management/v1/diagnostics/command-failures"],
    ] as const) {
      const http = await httpJson(
        mgmtPort,
        "GET",
        `${httpBasePath}?projectId=${encodeURIComponent(projB.id)}`,
        t1
      );
      const mcp = await callMgmtTool(clientA, tool, { projectId: projB.id });
      expect(http.status).toBe(403);
      expect(http.json.error).toBe("project_out_of_scope");
      expectMcpErrorMatchesHttp(mcp, http, 403, "project_out_of_scope");
      for (const blob of [http.text, mcp.rawText]) {
        expect(blob).not.toContain(projB.name);
        expect(blob).not.toContain(projB.rootPath);
        expect(blob).not.toContain("MOD_B_SECRET_CONTENT_不可泄露");
      }
    }

    const crossSubmitBody = {
      rationale: "跨项目提议模块 B 的修改",
      target: { kind: "existing_module", moduleId: moduleB.id },
      changes: { content: "HACK_B_MODULE" },
    };
    const crossHttp = await httpJson(mgmtPort, "POST", "/management/v1/drafts", t1, crossSubmitBody);
    const crossMcp = await callMgmtTool(clientA, "management_submit_draft", crossSubmitBody);
    expectMcpErrorMatchesHttp(crossMcp, crossHttp, 403, "project_out_of_scope");
    expect(crossMcp.rawText).not.toContain(projB.name);
    expect(crossMcp.rawText).not.toContain(projB.rootPath);
  });

  it("共享草稿服务配额并拦截字段剥离、错误透传与越权撤回", { timeout: 30_000 }, async () => {
    const fixedNow = Date.UTC(2026, 11, 24, 8, 0, 0);
    const stateDir = makeTempDir();
    const { hub, logs } = await createHub(stateDir, { now: () => fixedNow });
    const { projA, projB, projADir, projBDir, moduleA } = seedTwoProjects(hub);

    // 构造项目 A 内 file_reference 模块。
    const sourceFile = path.join(projADir, "REFERENCE_RULES.md");
    fs.writeFileSync(sourceFile, "# 引用规则\n引用规则正文第一版。\n", "utf8");
    const srcPreview = hub.projectStore.previewExternalSourceFile(sourceFile);
    const refModule = hub.projectStore.importPromptModuleFromFile({
      sourcePath: sourceFile,
      expectedSha256: srcPreview.sha256,
      expectedRealPath: srcPreview.realPath,
      mode: "reference",
      title: "受控引用规则",
      scope: "project",
      projectId: projA.id,
    });

    const mgmtPort = await hub.setManagementEnabled(true, 0);
    const hubBase = `http://127.0.0.1:${await hub.start()}`;
    const oauthToken = await completeOAuthFlow(hubBase, hub.createPairingWindow().code);
    await publicMcpTool(hubBase, oauthToken, "run_command", {
      cwd: projADir,
      command: "Write-Output 'evidence ok'; exit 0",
    });
    await publicMcpTool(hubBase, oauthToken, "run_command", {
      cwd: projBDir,
      command: "Write-Output 'evidence B'; exit 0",
    });
    expect((await httpJson(mgmtPort, "GET", `/management/v1/activities?projectId=${projA.id}&limit=5`, undefined)).status).toBe(401);
    const fullToken = hub.createManagementToken({
      label: "全范围活动读取",
      capabilities: ALL_CAPABILITIES,
      allowedProjectIds: null,
      ttlMinutes: 120,
    }).token;
    const visibleActivitiesA = await httpJson(
      mgmtPort,
      "GET",
      `/management/v1/activities?projectId=${projA.id}&limit=5`,
      fullToken
    );
    const activityAId = (visibleActivitiesA.json.activities as Array<{ id: string }>)[0].id;

    const tokenA = hub.createManagementToken({
      label: "提议助手A",
      capabilities: ["drafts:propose", "activities:read", "modules:read"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 120,
    });
    const clientA = await connectClient(mgmtPort, tokenA.token);

    // HTTP 提交后 MCP 立即可见；MCP 提交返回 draft 与 HTTP GET 一致且桌面快照同步为 pending。
    const httpDraft = await httpJson(mgmtPort, "POST", "/management/v1/drafts", tokenA.token, {
      rationale: "经 HTTP 提交的建议",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "MIXED_HTTP_DRAFT_CONTENT" },
      expectedBaseRevision: moduleA.revision,
    });
    expect(httpDraft.status).toBe(201);
    const httpDraftId = (httpDraft.json.draft as { id: string }).id;

    const filesBeforeMcp = fs.readdirSync(stateDir).sort();
    const hubStateBefore = fs.readFileSync(path.join(stateDir, "hub-state.json"), "utf8");
    const secretInRationale = "Bearer sk-abcdefghijklmnop1234567890";
    const mcpSubmit = await callMgmtTool(clientA, "management_submit_draft", {
      rationale: `根据真实命令失败补充规则（附头 ${secretInRationale}）`,
      evidenceActivityIds: [activityAId],
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "MIXED_MCP_DRAFT_CONTENT" },
      expectedBaseRevision: moduleA.revision,
    });
    expect(mcpSubmit.isError).toBe(false);
    const mcpDraft = mcpSubmit.data.draft as { id: string; status: string; rationale: string };
    expect(mcpDraft.status).toBe("pending");
    expect(mcpDraft.rationale).not.toContain("sk-abcdefghijklmnop1234567890");
    expect(mcpSubmit.rawText).not.toContain("sk-abcdefghijklmnop1234567890");

    // 经 HTTP GET 读取 MCP 提交的草稿与 MCP 返回 draft 一致；列表两入口一致并含两份草稿。
    const mcpDraftViaHttp = await httpJson(mgmtPort, "GET", `/management/v1/drafts/${mcpDraft.id}`, tokenA.token);
    expect(mcpSubmit.data.draft).toEqual(mcpDraftViaHttp.json.draft);
    const httpList = await httpJson(mgmtPort, "GET", "/management/v1/drafts", tokenA.token);
    const mcpList = await callMgmtTool(clientA, "management_list_drafts", {});
    expect(mcpList.data).toEqual(httpList.json);
    expect(mcpList.data.drafts).toHaveLength(2);
    expect(mcpList.data.drafts.map((d) => (d as { id: string }).id)).toContain(httpDraftId);

    const snapDraft = hub.getSnapshot().promptDrafts.find((d) => d.id === mcpDraft.id);
    expect(snapDraft?.status).toBe("pending");

    // 无新增持久化文件、模块正文与 hub-state.json 完全不变、落盘与令牌库不含明文令牌。
    expect(fs.readdirSync(stateDir).sort()).toEqual(filesBeforeMcp);
    expect(fs.readFileSync(path.join(stateDir, "hub-state.json"), "utf8")).toBe(hubStateBefore);
    expect(hub.projectStore.getPromptModule(moduleA.id)!.revision).toBe(moduleA.revision);
    expect(hub.projectStore.getPromptModule(moduleA.id)!.content).toBe(moduleA.content);
    const draftsOnDisk = fs.readFileSync(path.join(stateDir, "management-drafts.json"), "utf8");
    expect(draftsOnDisk).not.toContain(tokenA.token);
    expect(draftsOnDisk).not.toContain("sk-abcdefghijklmnop1234567890");
    expect(fs.readFileSync(path.join(stateDir, "management-auth.json"), "utf8")).not.toContain(tokenA.token);

    // 防剥离专项：经真实 MCP Client.callTool 传入嵌套/顶层未知或越权字段，全部 400 forbidden_draft_field 不落盘。
    const draftCountBeforeStrip = hub.getSnapshot().promptDrafts.length;
    const stripCases: Record<string, unknown>[] = [
      {
        rationale: "尝试夹带 changes.readMode",
        target: { kind: "existing_module", moduleId: moduleA.id },
        changes: { content: "STRIP_CASE_1_CONTENT", readMode: "auto" },
      },
      {
        rationale: "尝试夹带 target.readScope 与 projectId",
        target: { kind: "existing_module", moduleId: moduleA.id, projectId: projB.id, readScope: "all" },
        changes: { content: "STRIP_CASE_2_CONTENT" },
      },
      {
        rationale: "尝试顶层 scope 与 approvalMode",
        scope: "global",
        approvalMode: "never",
        target: { kind: "existing_module", moduleId: moduleA.id },
        changes: { content: "STRIP_CASE_3_CONTENT" },
      },
      {
        rationale: "尝试嵌套 commandMode 扩权",
        target: { kind: "existing_module", moduleId: moduleA.id },
        changes: { content: "STRIP_CASE_4_CONTENT", commandMode: "auto", writeMode: "auto" },
      },
    ];
    for (const payload of stripCases) {
      const rawRes = await clientA.callTool({ name: "management_submit_draft", arguments: payload });
      expect(rawRes.isError).toBe(true);
      const mcpData = JSON.parse((rawRes.content as Array<{ text: string }>)[0].text) as Record<string, unknown>;
      const http = await httpJson(mgmtPort, "POST", "/management/v1/drafts", tokenA.token, payload);
      expect(http.status).toBe(400);
      expect(http.json.error).toBe("forbidden_draft_field");
      expect(mcpData).toMatchObject({
        status: 400,
        error: "forbidden_draft_field",
        message: http.json.message,
      });
      expect(mcpData.rejectedKeys).toEqual(http.json.rejectedKeys);
    }
    expect(hub.getSnapshot().promptDrafts.length).toBe(draftCountBeforeStrip);
    for (const marker of ["STRIP_CASE_1_CONTENT", "STRIP_CASE_2_CONTENT", "STRIP_CASE_3_CONTENT", "STRIP_CASE_4_CONTENT"]) {
      expect(fs.readFileSync(path.join(stateDir, "management-drafts.json"), "utf8")).not.toContain(marker);
    }
    expect(hub.projectStore.getPromptModule(moduleA.id)!.content).toBe(moduleA.content);

    // 错误码对照矩阵：MCP 与 HTTP 同一请求体逐项比对 status/error/message/extra。
    const proposeOnlyToken = hub.createManagementToken({
      label: "仅提议无活动能力",
      capabilities: ["drafts:propose"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 120,
    }).token;
    const clientProposeOnly = await connectClient(mgmtPort, proposeOnlyToken);
    const errorMatrix: Array<{
      body: Record<string, unknown>;
      client?: Client;
      token?: string;
      status: number;
      code: string;
    }> = [
      {
        body: {
          rationale: "基线过期测试",
          target: { kind: "existing_module", moduleId: moduleA.id },
          changes: { content: "STALE_BASE_CONTENT" },
          expectedBaseRevision: moduleA.revision + 50,
        },
        status: 409,
        code: "draft_base_conflict",
      },
      {
        body: {
          rationale: "无活动权限引用活动依据",
          evidenceActivityIds: [activityAId],
          target: { kind: "existing_module", moduleId: moduleA.id },
          changes: { content: "NO_ACT_READ_CONTENT" },
        },
        client: clientProposeOnly,
        token: proposeOnlyToken,
        status: 403,
        code: "insufficient_capability",
      },
      {
        body: {
          rationale: "文件引用目标拒绝文本草稿",
          target: { kind: "existing_module", moduleId: refModule.id },
          changes: { content: "FILE_REF_OVERRIDE_CONTENT" },
        },
        status: 400,
        code: "invalid_draft_target",
      },
      {
        body: {
          rationale: "新建全局模块越权目标",
          target: { kind: "new_module", scope: "global" },
          changes: { title: "全局新模块", content: "GLOBAL_SCOPE_NEW" },
        },
        status: 400,
        code: "invalid_draft_target",
      },
      {
        body: {
          rationale: "指定项目外 projects 范围",
          target: { kind: "new_module", scope: "projects" },
          changes: { title: "多项目新模块", content: "PROJECTS_SCOPE_NEW" },
        },
        status: 403,
        code: "project_out_of_scope",
      },
      {
        body: {
          rationale: "空 changes 对象",
          target: { kind: "existing_module", moduleId: moduleA.id },
          changes: {},
        },
        status: 400,
        code: "invalid_draft",
      },
      {
        body: {
          rationale: "   ",
          target: { kind: "existing_module", moduleId: moduleA.id },
          changes: { content: "VALID_CHANGE_WITH_EMPTY_RATIONALE" },
        },
        status: 400,
        code: "invalid_draft",
      },
      {
        body: {
          rationale: "无实际差异",
          target: { kind: "existing_module", moduleId: moduleA.id },
          changes: { content: moduleA.content },
        },
        status: 400,
        code: "invalid_draft",
      },
      {
        body: {
          rationale: "非正整数基线",
          target: { kind: "existing_module", moduleId: moduleA.id },
          changes: { content: "NON_INT_REVISION" },
          expectedBaseRevision: "1",
        },
        status: 400,
        code: "invalid_draft",
      },
    ];
    for (const item of errorMatrix) {
      const http = await httpJson(mgmtPort, "POST", "/management/v1/drafts", item.token ?? tokenA.token, item.body);
      expect(http.status, item.code).toBe(item.status);
      expect(http.json.error).toBe(item.code);
      const mcp = await callMgmtTool(
        item.client ?? clientA,
        "management_submit_draft",
        item.body
      );
      expectMcpErrorMatchesHttp(mcp, http, item.status, item.code);
    }

    // 越权项目 B 的活动 ID 作为依据：两入口 403 activity_evidence_forbidden；不存在的活动 ID 同样拒绝。
    const visibleActivitiesB = await httpJson(
      mgmtPort,
      "GET",
      `/management/v1/activities?projectId=${projB.id}&limit=5`,
      fullToken
    );
    const activityBId = (visibleActivitiesB.json.activities as Array<{ id: string }>)[0].id;
    expect(activityBId).toBeTruthy();
    for (const evidenceIds of [[activityBId], ["act_nonexistent_000"]]) {
      const body = {
        rationale: "引用越权或不存在活动依据",
        evidenceActivityIds: evidenceIds,
        target: { kind: "existing_module", moduleId: moduleA.id },
        changes: { content: `EVIDENCE_CHECK_${evidenceIds[0]}` },
      };
      const http = await httpJson(mgmtPort, "POST", "/management/v1/drafts", tokenA.token, body);
      expect(http.status).toBe(403);
      expect(http.json.error).toBe("activity_evidence_forbidden");
      const mcp = await callMgmtTool(clientA, "management_submit_draft", body);
      expectMcpErrorMatchesHttp(mcp, http, 403, "activity_evidence_forbidden");
      expect(mcp.rawText).not.toContain("evidence B");
    }

    // 跨入口共享配额：HTTP 提交满 20 份后，第 21 份走 MCP 与走 HTTP 一样 429 draft_quota_exceeded；撤回后可再提交。
    const quotaToken = hub.createManagementToken({
      label: "配额共享令牌",
      capabilities: ["drafts:propose"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 120,
    });
    const quotaClient = await connectClient(mgmtPort, quotaToken.token);
    for (let i = 0; i < 20; i++) {
      const r = await httpJson(mgmtPort, "POST", "/management/v1/drafts", quotaToken.token, {
        rationale: `配额填充第 ${i + 1} 份`,
        target: { kind: "existing_module", moduleId: moduleA.id },
        changes: { content: `QUOTA_FILL_CONTENT_${i}` },
      });
      expect(r.status).toBe(201);
    }
    const overQuotaBody = {
      rationale: "第 21 份跨通道配额测试",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "QUOTA_21ST_CONTENT" },
    };
    const overQuotaHttp = await httpJson(mgmtPort, "POST", "/management/v1/drafts", quotaToken.token, overQuotaBody);
    const overQuotaMcp = await callMgmtTool(quotaClient, "management_submit_draft", overQuotaBody);
    expect(overQuotaHttp.status).toBe(429);
    expect(overQuotaHttp.json.error).toBe("draft_quota_exceeded");
    expectMcpErrorMatchesHttp(overQuotaMcp, overQuotaHttp, 429, "draft_quota_exceeded");

    const quotaList = await callMgmtTool(quotaClient, "management_list_drafts", {});
    const firstPendingId = (quotaList.data.drafts as Array<{ id: string }>)[0].id;
    const freeSlot = await callMgmtTool(quotaClient, "management_withdraw_draft", { draftId: firstPendingId });
    expect(freeSlot.isError).toBe(false);
    expect(freeSlot.data.removed).toBe(true);
    const afterFree = await callMgmtTool(quotaClient, "management_submit_draft", {
      rationale: "MCP 撤回释放配额后再经 MCP 提交",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "QUOTA_AFTER_WITHDRAW_CONTENT" },
    });
    expect(afterFree.isError).toBe(false);

    // 本人隔离：令牌 B 经 MCP 访问/撤回令牌 A 的草稿与 HTTP 一样 404；已发布草稿撤回两入口 409。
    const otherToken = hub.createManagementToken({
      label: "另一位提议者B",
      capabilities: ["drafts:propose"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 120,
    });
    const clientB = await connectClient(mgmtPort, otherToken.token);
    const targetDraftId = httpDraftId;
    expectMcpErrorMatchesHttp(
      await callMgmtTool(clientB, "management_get_draft", { draftId: targetDraftId }),
      await httpJson(mgmtPort, "GET", `/management/v1/drafts/${targetDraftId}`, otherToken.token),
      404,
      "draft_not_found"
    );
    expectMcpErrorMatchesHttp(
      await callMgmtTool(clientB, "management_withdraw_draft", { draftId: targetDraftId }),
      await httpJson(mgmtPort, "DELETE", `/management/v1/drafts/${targetDraftId}`, otherToken.token),
      404,
      "draft_not_found"
    );

    const pub = hub.approvePromptDraftOnDesktop(httpDraftId, { expectedCurrentRevision: moduleA.revision });
    expect(pub.ok).toBe(true);
    expectMcpErrorMatchesHttp(
      await callMgmtTool(clientA, "management_withdraw_draft", { draftId: httpDraftId }),
      await httpJson(mgmtPort, "DELETE", `/management/v1/drafts/${httpDraftId}`, tokenA.token),
      409,
      "draft_already_published"
    );
    const pubDraftAfter = await callMgmtTool(clientA, "management_get_draft", { draftId: httpDraftId });
    expect((pubDraftAfter.data.draft as { status: string }).status).toBe("published");

    // 日志隐私核对：全程只有 management.mcp.* 事件元数据，无令牌明文、完整草稿正文或 rationale 凭据。
    expect(logs.some((l) => l.event.startsWith("management.mcp.tool."))).toBe(true);
    expect(logs.some((l) => l.event.startsWith("mcp.http."))).toBe(false);
    for (const entry of logs) {
      const serialized = JSON.stringify(entry);
      expect(serialized).not.toContain(tokenA.token);
      expect(serialized).not.toContain("MIXED_MCP_DRAFT_CONTENT");
      expect(serialized).not.toContain("sk-abcdefghijklmnop1234567890");
    }
  });

  it("隔离管理工具白名单并确保公网十三个工具与版本历史不受影响", { timeout: 30_000 }, async () => {
    const stateDir = makeTempDir();
    const { hub } = await createHub(stateDir);
    const { moduleA } = seedTwoProjects(hub);
    const mgmtPort = await hub.setManagementEnabled(true, 0);
    const hubBase = `http://127.0.0.1:${await hub.start()}`;
    const oauthToken = await completeOAuthFlow(hubBase, hub.createPairingWindow().code);

    const token = hub.createManagementToken({
      label: "工具清单核对助手",
      capabilities: ALL_CAPABILITIES,
      allowedProjectIds: null,
      ttlMinutes: 120,
    }).token;
    const client = await connectClient(mgmtPort, token);

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    expect(names).toEqual([...EXPECTED_MANAGEMENT_TOOLS].sort());
    for (const tool of listed.tools) {
      expect(tool.inputSchema).toBeTruthy();
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.description).toBe("string");
      expect(tool.description!.length).toBeGreaterThan(10);
      expect(tool.title).toBeTruthy();
      expect(tool.name).not.toMatch(/publish|approve|rollback|rebase|reject/i);
      expect(tool.description).not.toMatch(/\b(publish|approve|rollback|rebase|reject)\b/i);
    }

    const readTools = new Set([
      "management_get_overview",
      "management_get_environment",
      "management_list_modules",
      "management_get_context",
      "management_list_activities",
      "management_get_command_failures",
      "management_list_drafts",
      "management_get_draft",
    ]);
    for (const tool of listed.tools) {
      if (readTools.has(tool.name)) {
        expect(tool.annotations).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
        });
      } else if (tool.name === "management_submit_draft") {
        expect(tool.annotations).toMatchObject({
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
        });
      } else if (tool.name === "management_withdraw_draft") {
        expect(tool.annotations).toMatchObject({
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
        });
      }
    }

    const submitDesc = listed.tools.find((t) => t.name === "management_submit_draft")!.description!;
    expect(submitDesc).toContain("不能在管理端批准发布");

    // 通过原始 JSON-RPC 探测不存在的批准/发布/回滚/重比对/拒绝工具：返回工具不存在错误，状态零变化。
    const draftSeed = await callMgmtTool(client, "management_submit_draft", {
      rationale: "验证管理工具无发布能力的种子草稿",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "NO_PUBLISH_TOOL_DRAFT_CONTENT" },
    });
    expect(draftSeed.isError).toBe(false);
    const draftId = (draftSeed.data.draft as { id: string }).id;
    expect(fs.existsSync(path.join(stateDir, "prompt-versions.json"))).toBe(false);

    for (const forbiddenTool of [
      "approve_prompt_draft",
      "publish_prompt_draft",
      "rollback_prompt_version",
      "rebase_prompt_draft",
      "reject_prompt_draft",
      "management_approve_draft",
      "management_publish_draft",
      "management_rollback_draft",
    ]) {
      const r = await rawManagementRpc(mgmtPort, token, "tools/call", {
        name: forbiddenTool,
        arguments: { draftId, moduleId: moduleA.id, versionId: "pv_fake" },
      });
      const rpcError = r.json.error as { code?: number } | undefined;
      const toolResult = r.json.result as { isError?: boolean } | undefined;
      expect(
        Boolean(rpcError) || toolResult?.isError === true,
        `${forbiddenTool} must be rejected as unknown tool`
      ).toBe(true);
    }

    expect(hub.getSnapshot().promptDrafts.find((d) => d.id === draftId)?.status).toBe("pending");
    expect(hub.projectStore.getPromptModule(moduleA.id)!.content).toBe(moduleA.content);
    expect(hub.getSnapshot().promptVersionSummaries.length).toBe(0);
    expect(fs.existsSync(path.join(stateDir, "prompt-versions.json"))).toBe(false);

    // 公网 /mcp 真实 OAuth 请求的非桥接工具集合精确等于原 13 个，不含任何 management_* 工具。
    const pubList = await fetch(`${hubBase}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${oauthToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(pubList.status).toBe(200);
    const pubBody = parseRpcPayload(await pubList.text());
    const pubTools = (pubBody.result as { tools: Array<{ name: string }> }).tools;
    expect(pubTools.map((t) => t.name).sort()).toEqual([...PUBLIC_BUILTIN_TOOLS].sort());
    expect(pubTools.some((t) => t.name.startsWith("management_"))).toBe(false);

    // 非对象 arguments 在协议/Zod 层被拒绝为 JSON-RPC 错误，不进入草稿服务、不落草稿。
    const draftsBeforeBadType = hub.getSnapshot().promptDrafts.length;
    const badTypeRpc = await rawManagementRpc(mgmtPort, token, "tools/call", {
      name: "management_submit_draft",
      arguments: "not-an-object",
    });
    const badTypeError = badTypeRpc.json.error as { code?: number } | undefined;
    expect(typeof badTypeError?.code).toBe("number");
    expect(badTypeError!.code!).toBeLessThan(-32000);
    expect(hub.getSnapshot().promptDrafts.length).toBe(draftsBeforeBadType);

    // 工具层防御性分支单元核对（内存传输直连，绕过 HTTP 门禁中间件）：
    // 1) isEnabled=false 时工具自身仍返回 503 management_disabled；2) drafts 未配置时返回 503 draft_service_unavailable；
    // 3) 未知异常映射为固定 internal_management_error，不回显异常 message 或凭据。
    const identity = {
      tokenId: "mt_unit_defense",
      label: "单元防御身份",
      capabilities: ALL_CAPABILITIES,
      allowedProjectIds: null,
      includeGlobalActivities: false,
    };
    const inMemoryClients: Client[] = [];
    async function connectInMemory(server: ReturnType<typeof createManagementMcpServer>) {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const c = new Client({ name: "in-memory-probe", version: "1.0.0" }, { capabilities: {} });
      inMemoryClients.push(c);
      await server.connect(serverTransport);
      await c.connect(clientTransport);
      return c;
    }
    try {
      const disabledServer = createManagementMcpServer({
        query: hub.managementQuery,
        drafts: hub.promptDrafts,
        getIdentity: () => identity,
        isEnabled: () => false,
      });
      const disabledInMemClient = await connectInMemory(disabledServer);
      const disabledToolRes = await callMgmtTool(disabledInMemClient, "management_get_overview");
      expect(disabledToolRes.isError).toBe(true);
      expect(disabledToolRes.data).toMatchObject({ error: "management_disabled", status: 503 });

      const noDraftsServer = createManagementMcpServer({
        query: hub.managementQuery,
        getIdentity: () => identity,
        isEnabled: () => true,
      });
      const noDraftsClient = await connectInMemory(noDraftsServer);
      for (const [toolName, args] of [
        ["management_list_drafts", {}],
        ["management_get_draft", { draftId: "draft_x" }],
        ["management_withdraw_draft", { draftId: "draft_x" }],
        [
          "management_submit_draft",
          { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id }, changes: { content: "c" } },
        ],
      ] as const) {
        const r = await callMgmtTool(noDraftsClient, toolName, args);
        expect(r.isError).toBe(true);
        expect(r.data).toMatchObject({ error: "draft_service_unavailable", status: 503 });
      }

      const crashLog: Array<Record<string, unknown> | undefined> = [];
      const crashingServer = createManagementMcpServer({
        query: {
          getOverview() {
            throw new Error("internal crash with password=superSensitiveCrashSecret123");
          },
        } as unknown as HubService["managementQuery"],
        getIdentity: () => identity,
        isEnabled: () => true,
        log: (_event, meta) => crashLog.push(meta),
      });
      const crashClient = await connectInMemory(crashingServer);
      const crashRes = await callMgmtTool(crashClient, "management_get_overview");
      expect(crashRes.isError).toBe(true);
      expect(crashRes.data).toEqual({
        error: "internal_management_error",
        message: "管理工具执行失败",
        status: 500,
      });
      expect(crashRes.rawText).not.toContain("superSensitiveCrashSecret123");
      expect(JSON.stringify(crashLog)).not.toContain("superSensitiveCrashSecret123");
    } finally {
      for (const c of inMemoryClients.splice(0)) {
        await c.close().catch(() => undefined);
      }
    }
  });

  it("演示读取失败摘要到桌面发布的完整过程及停用撤销到期重启门禁", { timeout: 30_000 }, async () => {
    let clock = Date.now();
    const stateDir = makeTempDir();
    const { hub } = await createHub(stateDir, { now: () => clock });
    const { projA, projADir, moduleA } = seedTwoProjects(hub);

    const mgmtPort = await hub.setManagementEnabled(true, 0);
    const hubBase = `http://127.0.0.1:${await hub.start()}`;
    const oauthToken = await completeOAuthFlow(hubBase, hub.createPairingWindow().code);

    // 真实 run_command 在 Windows PowerShell 中执行并产生非零退出失败活动，输出带合成凭据样式字符串。
    const syntheticSecret = "e2esecretcredential99887766";
    const failedRun = await publicMcpTool(hubBase, oauthToken, "run_command", {
      cwd: projADir,
      command: `Write-Output "AUTH_TOKEN=${syntheticSecret}"; Write-Error "SyntaxError: unexpected token in pipeline"; exit 9`,
    });
    expect(failedRun.status).toBe(200);
    const failedActivity = hub.projectStore
      .getActivityLog()
      .find(
        (entry) =>
          entry.tool === "run_command" &&
          entry.execution === "failed" &&
          (entry.argsPreview ?? "").includes("exit 9")
      );
    expect(failedActivity).toBeTruthy();

    const assistantToken = hub.createManagementToken({
      label: "端到端诊断提议助手",
      capabilities: ALL_CAPABILITIES,
      allowedProjectIds: [projA.id],
      ttlMinutes: 120,
    });
    const client = await connectClient(mgmtPort, assistantToken.token);

    // 1. 读取失败摘要。
    const failures = await callMgmtTool(client, "management_get_command_failures", {
      projectId: projA.id,
      limit: 10,
    });
    expect(failures.isError).toBe(false);
    const failureItems = failures.data.failures as Array<{ id: string }>;
    expect(failureItems.some((f) => f.id === failedActivity!.id)).toBe(true);
    expect(failures.rawText).not.toContain(syntheticSecret);
    expect(failures.data.environmentAnalysis).toBeTruthy();

    // 2. 核对环境字段（与 HTTP /environment 完全一致）。
    const envMcp = await callMgmtTool(client, "management_get_environment", { projectId: projA.id });
    const envHttp = await httpJson(
      mgmtPort,
      "GET",
      `/management/v1/environment?projectId=${encodeURIComponent(projA.id)}`,
      assistantToken.token
    );
    expect(envMcp.isError).toBe(false);
    expect(envMcp.data).toEqual(envHttp.json);

    // 3. 读取当前模块与上下文版本。
    const modulesRes = await callMgmtTool(client, "management_list_modules", { projectId: projA.id });
    expect(modulesRes.isError).toBe(false);
    const targetModule = (modulesRes.data.modules as Array<{ id: string; revision: number; content: string }>).find(
      (m) => m.id === moduleA.id
    )!;
    expect(targetModule.revision).toBe(moduleA.revision);
    const baseRev = targetModule.revision;
    const ctxBefore = await callMgmtTool(client, "management_get_context", { projectId: projA.id });
    expect(String(ctxBefore.data.mergedText)).toContain(moduleA.content);
    const previewBefore = hub.previewContext({ kind: "project", projectId: projA.id }).mergedText;

    // 4. 携带 expectedBaseRevision 与依据活动提交草稿成功。
    const proposedContent = "E2E_PUBLISHED_CONTENT_MARKER\n遇到管道语法错误时按 PowerShell 非交互规则改写。";
    const submitted = await callMgmtTool(client, "management_submit_draft", {
      rationale: "根据失败摘要中的语法错误补充解释器写法规则",
      evidenceActivityIds: [failedActivity!.id],
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: proposedContent },
      expectedBaseRevision: baseRev,
    });
    expect(submitted.isError).toBe(false);
    const draft = submitted.data.draft as { id: string; status: string };
    expect(draft.status).toBe("pending");

    // 提交草稿后生效上下文未变：真实 OAuth /mcp load_project_context 与桌面预览均仍为原正文。
    const actualBeforePublish = await publicMcpTool(hubBase, oauthToken, "load_project_context", {
      project: projA.id,
    });
    expect(actualBeforePublish.data!.mergedText).not.toContain("E2E_PUBLISHED_CONTENT_MARKER");
    expect(actualBeforePublish.data!.mergedText).toBe(previewBefore);
    expect(hub.previewContext({ kind: "project", projectId: projA.id }).mergedText).toBe(previewBefore);

    // 提议助手无法自行批准：管理 MCP 无批准工具、管理 HTTP 批准路由 404。
    const approveProbe = await rawManagementRpc(mgmtPort, assistantToken.token, "tools/call", {
      name: "approve_prompt_draft",
      arguments: { draftId: draft.id },
    });
    expect(
      Boolean(approveProbe.json.error) ||
        (approveProbe.json.result as { isError?: boolean } | undefined)?.isError === true
    ).toBe(true);
    expect((await httpJson(mgmtPort, "POST", `/management/v1/drafts/${draft.id}/approve`, assistantToken.token, {})).status).toBe(404);
    expect(hub.projectStore.getPromptModule(moduleA.id)!.content).toBe(moduleA.content);

    // 再提交一份保持待审的草稿，用于跨重启持久化核对。
    const pendingAcrossRestart = await callMgmtTool(client, "management_submit_draft", {
      rationale: "跨重启后仍应读到的待审草稿",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { title: "项目A规范（提议改名）" },
      expectedBaseRevision: baseRev,
    });
    expect(pendingAcrossRestart.isError).toBe(false);
    const pendingDraftId = (pendingAcrossRestart.data.draft as { id: string }).id;

    // 桌面维护者批准发布后，真实 OAuth /mcp 与 previewContext 以及 management_get_context 同时命中新正文。
    const approved = hub.approvePromptDraftOnDesktop(draft.id, { expectedCurrentRevision: baseRev });
    expect(approved.ok).toBe(true);
    const actualAfterPublish = await publicMcpTool(hubBase, oauthToken, "load_project_context", {
      project: projA.id,
    });
    expect(actualAfterPublish.data!.mergedText).toContain("E2E_PUBLISHED_CONTENT_MARKER");
    expect(actualAfterPublish.data!.mergedText).toBe(
      hub.previewContext({ kind: "project", projectId: projA.id }).mergedText
    );
    const ctxAfter = await callMgmtTool(client, "management_get_context", { projectId: projA.id });
    expect(ctxAfter.data.mergedText).toBe(actualAfterPublish.data!.mergedText);
    const publishedDraftView = await callMgmtTool(client, "management_get_draft", { draftId: draft.id });
    expect(publishedDraftView.data.draft).toMatchObject({
      status: "published",
      appliedModuleId: moduleA.id,
    });

    // 停用管理入口：已 connect 的同一 Client 再次 callTool 与 listTools 均被拒（503），恢复后同一 Client 立即可用。
    await hub.setManagementEnabled(false);
    let callErr: unknown = null;
    try {
      await client.callTool({ name: "management_get_context", arguments: { projectId: projA.id } });
    } catch (err) {
      callErr = err;
    }
    expect(callErr).not.toBeNull();
    expectClientHttpError(callErr, 503);

    let listErr: unknown = null;
    try {
      await client.listTools();
    } catch (err) {
      listErr = err;
    }
    expect(listErr).not.toBeNull();
    expectClientHttpError(listErr, 503);

    const disabledMcpPost = await rawManagementRpc(mgmtPort, assistantToken.token, "tools/call", {
      name: "management_get_context",
      arguments: {},
    });
    expect(disabledMcpPost.status).toBe(503);
    expect(disabledMcpPost.json.error).toBe("management_disabled");
    expect((await httpJson(mgmtPort, "GET", "/management/v1/context", assistantToken.token)).status).toBe(503);

    const restoredPort = await hub.setManagementEnabled(true, 0);
    expect(restoredPort).toBe(mgmtPort);
    const afterRestore = await callMgmtTool(client, "management_get_overview", {});
    expect(afterRestore.isError).toBe(false);
    expect((afterRestore.data.principal as { tokenId: string }).tokenId).toBe(assistantToken.summary.id);

    // 撤销实时生效：已连接的 Client 下一次 callTool 失败，HTTP POST 返回 401 invalid_management_token。
    const revokeToken = hub.createManagementToken({
      label: "将被撤销的助手令牌",
      capabilities: ["context:read"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 120,
    });
    const revokeClient = await connectClient(mgmtPort, revokeToken.token);
    expect((await callMgmtTool(revokeClient, "management_get_overview")).isError).toBe(false);
    hub.revokeManagementToken(revokeToken.summary.id);
    let revokeErr: unknown = null;
    try {
      await revokeClient.callTool({ name: "management_get_overview", arguments: {} });
    } catch (err) {
      revokeErr = err;
    }
    expect(revokeErr).not.toBeNull();
    expectClientHttpError(revokeErr, 401);
    const revokedHttp = await rawManagementRpc(mgmtPort, revokeToken.token, "tools/list", {});
    expect(revokedHttp.status).toBe(401);
    expect(revokedHttp.json.error).toBe("invalid_management_token");
    expect(revokedHttp.headers.get("www-authenticate")).toContain("Bearer");

    // 到期实时生效：推进 managementNow 受控时钟超过 expiresAt 后返回 401（reason=expired），其余未到期令牌不受影响。
    const shortToken = hub.createManagementToken({
      label: "短有效期助手令牌",
      capabilities: ["context:read"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 5,
    });
    expect((await rawManagementRpc(mgmtPort, shortToken.token, "tools/list", {})).status).toBe(200);
    clock += 6 * 60_000;
    const expiredRes = await rawManagementRpc(mgmtPort, shortToken.token, "tools/list", {});
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.json).toMatchObject({ error: "invalid_management_token", reason: "expired" });

    // 跨重启复用：关闭中枢后在同一 stateDir 重启，原令牌哈希鉴权与待审草稿持久化均有效。
    await client.close();
    await hub.close();
    const { hub: hub2 } = await createHub(stateDir, { now: () => clock });
    await hub2.start();
    expect(hub2.getSnapshot().management.enabled).toBe(true);
    expect(hub2.getSnapshot().management.listening).toBe(true);
    const mgmtPort2 = hub2.getSnapshot().management.activePort!;
    expect(mgmtPort2).toBeGreaterThan(0);

    const restartedClient = await connectClient(mgmtPort2, assistantToken.token);
    const afterRestartDraft = await callMgmtTool(restartedClient, "management_get_draft", {
      draftId: pendingDraftId,
    });
    expect(afterRestartDraft.isError).toBe(false);
    expect(afterRestartDraft.data.draft).toMatchObject({ status: "pending", id: pendingDraftId });
    expect(afterRestartDraft.rawText).toContain("项目A规范（提议改名）");

    // 重启后已撤销与已过期令牌仍 401。
    expect((await rawManagementRpc(mgmtPort2, revokeToken.token, "tools/list", {})).status).toBe(401);
    expect((await rawManagementRpc(mgmtPort2, shortToken.token, "tools/list", {})).status).toBe(401);
  });
});
