import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";
import { HubService } from "../src/core/hub-service.js";

/** 审批窗替身：按入队顺序给出决定，耗尽后一律拒绝；`calls` 记录每一次工具层的询问。 */
class ScriptedPrompter implements ApprovalPrompter {
  public calls: ApprovalPromptRequest[] = [];
  private queue: ApprovalDecision[];

  constructor(decisions: ApprovalDecision[] = []) {
    this.queue = [...decisions];
  }

  enqueue(...decisions: ApprovalDecision[]): void {
    this.queue.push(...decisions);
  }

  async ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    this.calls.push(request);
    return this.queue.shift() ?? "deny";
  }
}

interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

interface PairedClient extends OAuthClient {
  accessToken: string;
  refreshToken: string;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
}

const REDIRECT_URI = "https://oauth-redirect.googleusercontent.com/r/test";
const FORM_HEADERS = { "content-type": "application/x-www-form-urlencoded" };

async function registerClient(baseUrl: string): Promise<OAuthClient> {
  const res = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Gemini Web",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "client_secret_post",
    }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { client_id: string; client_secret: string };
  return { clientId: body.client_id, clientSecret: body.client_secret };
}

/** 打开配对页，返回浏览器此时持有的待确认请求标识与本地的 PKCE 校验串。 */
async function openPairingPage(baseUrl: string, client: OAuthClient): Promise<{ requestId: string; verifier: string }> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
  const url = new URL(`${baseUrl}/oauth/authorize`);
  url.searchParams.set("client_id", client.clientId);
  url.searchParams.set("redirect_uri", REDIRECT_URI);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("scope", "mcp.tools offline_access");
  const res = await fetch(url);
  expect(res.status).toBe(200);
  const requestId = (await res.text()).match(/name="request_id" value="([^"]+)"/)![1];
  return { requestId, verifier };
}

async function submitPairingCode(
  baseUrl: string,
  requestId: string,
  pairingCode: string
): Promise<{ status: number; text: string; code: string | null }> {
  const res = await fetch(`${baseUrl}/oauth/authorize`, {
    method: "POST",
    headers: FORM_HEADERS,
    body: new URLSearchParams({ request_id: requestId, pairing_code: pairingCode }),
    redirect: "manual",
  });
  const location = res.headers.get("location");
  return {
    status: res.status,
    text: await res.text(),
    code: location ? new URL(location).searchParams.get("code") : null,
  };
}

async function exchangeCode(baseUrl: string, client: OAuthClient, code: string, verifier: string) {
  const res = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: FORM_HEADERS,
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: REDIRECT_URI,
    }),
  });
  return { status: res.status, body: (await res.json()) as TokenResponse };
}

async function refreshToken(baseUrl: string, client: OAuthClient, token: string) {
  const res = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: FORM_HEADERS,
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: token,
      client_id: client.clientId,
      client_secret: client.clientSecret,
    }),
  });
  return { status: res.status, body: (await res.json()) as TokenResponse };
}

/** 走完一次独立配对：开启配对窗口、登记客户端、打开配对页、提交配对码、兑换令牌。 */
async function pair(baseUrl: string, hub: HubService): Promise<PairedClient> {
  const pairing = hub.createPairingWindow();
  const client = await registerClient(baseUrl);
  const page = await openPairingPage(baseUrl, client);
  const submitted = await submitPairingCode(baseUrl, page.requestId, pairing.code);
  expect(submitted.status).toBe(302);
  const exchanged = await exchangeCode(baseUrl, client, submitted.code!, page.verifier);
  expect(exchanged.status).toBe(200);
  return {
    ...client,
    accessToken: exchanged.body.access_token!,
    refreshToken: exchanged.body.refresh_token!,
  };
}

/** 把配对码的首字符换成另一个合法字符，得到一个必然不正确的配对码。 */
function wrongPairingCode(code: string): string {
  return (code[0] === "Z" ? "Y" : "Z") + code.slice(1);
}

interface ToolReply {
  isError: boolean;
  data: Record<string, unknown>;
}

async function callTool(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<ToolReply> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
  };
  const text = body.result?.content?.[0]?.text ?? "{}";
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = { text };
  }
  return { isError: Boolean(body.result?.isError), data };
}

async function listTools(baseUrl: string, token: string): Promise<{ status: number; challenge: string | null }> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  return { status: res.status, challenge: res.headers.get("www-authenticate") };
}

describe("验证各类授权的期限与清除边界", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];
  const httpServers: Server[] = [];

  // 受控时钟的起点：2026-12-23 00:00:00 UTC。只接管 Date，定时器与网络 I/O 仍走真实时间。
  const START = Date.UTC(2026, 11, 23);
  const SECOND = 1_000;
  const MINUTE = 60 * SECOND;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  function makeTempDir(prefix = "gemini-hub-lifetime-"): string {
    // 返回规范路径，使测试持有的目录与授权存储落盘的路径逐字一致。
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  }

  function advance(ms: number): void {
    vi.setSystemTime(Date.now() + ms);
  }

  function readHubState(stateDir: string): string {
    return fs.readFileSync(path.join(stateDir, "hub-state.json"), "utf8");
  }

  /** 配对窗口开启期间打开配对页并提交配对码，返回尚未兑换的授权码及其校验串。 */
  async function obtainCode(baseUrl: string, hub: HubService) {
    const pairing = hub.createPairingWindow();
    const client = await registerClient(baseUrl);
    const page = await openPairingPage(baseUrl, client);
    const submitted = await submitPairingCode(baseUrl, page.requestId, pairing.code);
    expect(submitted.status).toBe(302);
    return { client, code: submitted.code!, verifier: page.verifier };
  }

  function pairingOf(hub: HubService, accessToken: string): string {
    const verdict = hub.authStore.verifyAccessToken(accessToken);
    if (!verdict.ok) throw new Error(`访问令牌不可用：${verdict.reason}`);
    return verdict.record.pairingId!;
  }

  /** 单个配对发起请求的便捷入口。 */
  function caller(baseUrl: string, token: string) {
    return {
      list: (directory: string) => callTool(baseUrl, token, "list_directory", { directory }),
      write: (file: string) => callTool(baseUrl, token, "write_file", { file, content: "note" }),
      bridge: (tool: string, args: Record<string, unknown> = {}, projectContext?: string) =>
        callTool(baseUrl, token, "call_bridged_tool", {
          server: "upstream",
          tool,
          arguments: args,
          ...(projectContext ? { projectContext } : {}),
        }),
    };
  }

  /**
   * 铺满一整套授权：长期授权目录、会话授权目录（带临时写入）、每次询问的项目（带项目根会话放行、
   * 项目专属提示词与临时写入）、桥接工具会话放行。返回各目录、项目与所用配对。
   */
  async function seedGrants(hub: HubService, baseUrl: string, prompter: ScriptedPrompter) {
    const foreverDir = makeTempDir();
    const sessionDir = makeTempDir();
    const projectDir = makeTempDir();
    const project = hub.projectStore.addProject(projectDir);
    hub.projectStore.updateProject(project.id, {
      readMode: "ask",
      writeMode: "ask",
      projectPrompt: "项目专属提示词-保留",
    });
    const client = await pair(baseUrl, hub);
    const requests = caller(baseUrl, client.accessToken);

    prompter.enqueue("allow_forever");
    expect((await requests.list(foreverDir)).data.approval).toBe("allow_forever");
    prompter.enqueue("allow_session");
    expect((await requests.list(sessionDir)).data.approval).toBe("allow_session");
    prompter.enqueue("allow_write_30m");
    expect((await requests.write(path.join(sessionDir, "a.txt"))).data.approval).toBe("allow_write_30m");
    prompter.enqueue("allow_session");
    expect((await requests.list(projectDir)).data.approval).toBe("allow_session");
    prompter.enqueue("allow_write_30m");
    expect((await requests.write(path.join(projectDir, "a.txt"))).data.approval).toBe("allow_write_30m");
    prompter.enqueue("allow_session");
    expect((await requests.bridge("write_note", { text: "note" })).data.text).toBe("note:note");

    expect(hub.projectStore.listDirectoryGrantsWithStatus().map((grant) => grant.scope).sort()).toEqual([
      "forever",
      "session",
    ]);
    expect(hub.projectStore.getSessionProjectReadGrantCount()).toBe(1);
    expect(hub.mcpBridge.getSnapshot().sessionGrantsCount).toBe(1);
    expect(prompter.calls).toHaveLength(6);
    return { foreverDir, sessionDir, projectDir, project, client, requests };
  }

  async function bootHub(stateDir: string, prompter: ApprovalPrompter): Promise<{ hub: HubService; baseUrl: string }> {
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      systemLocale: "zh-CN",
      prompter,
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    return { hub, baseUrl: `http://127.0.0.1:${await hub.start()}` };
  }

  /** 关闭后在同一状态目录重新启动，代表一次服务进程重启。 */
  async function restartHub(hub: HubService, stateDir: string, prompter: ApprovalPrompter) {
    hubs.splice(hubs.indexOf(hub), 1);
    await hub.close();
    return bootHub(stateDir, prompter);
  }

  async function startUpstream(): Promise<{ url: string; calls: string[] }> {
    const calls: string[] = [];
    const app = express();
    app.use(express.json());
    app.post("/mcp", async (req, res) => {
      if (req.body.method === "tools/call") calls.push(String(req.body.params?.name));
      const server = new McpServer({ name: "lifetime-fixture", version: "1.0.0" });
      server.registerTool(
        "read_status",
        { description: "读取上游状态", annotations: { readOnlyHint: true }, inputSchema: {} },
        async () => ({ content: [{ type: "text", text: "status-ok" }] })
      );
      server.registerTool(
        "write_note",
        { description: "向上游写入一条记录", inputSchema: { text: z.string() } },
        async ({ text }) => ({ content: [{ type: "text", text: `note:${text}` }] })
      );
      server.registerTool(
        "erase_note",
        { description: "清除上游记录", inputSchema: {} },
        async () => ({ content: [{ type: "text", text: "note-erased" }] })
      );
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
    const server = await new Promise<Server>((resolve) => {
      const created = app.listen(0, "127.0.0.1", () => resolve(created));
    });
    httpServers.push(server);
    const { port } = server.address() as { port: number };
    return { url: `http://127.0.0.1:${port}/mcp`, calls };
  }

  /** 启动中枢并挂上一条审批策略为“每次弹窗”的上游桥接服务。 */
  async function bootWithUpstream(stateDir: string, prompter: ApprovalPrompter) {
    const running = await bootHub(stateDir, prompter);
    const upstream = await startUpstream();
    running.hub.mcpBridge.addServer({
      id: "upstream",
      name: "Lifetime upstream",
      transport: "streamable-http",
      url: upstream.url,
      approvalPolicy: "ask",
    });
    await running.hub.mcpBridge.setServerEnabled("upstream", true);
    return { ...running, upstream };
  }

  /** 在工作目录放一个写出标记文件的脚本；标记文件存在即代表命令真的执行过。 */
  function markerCommand(cwd: string): { marker: string; command: string } {
    fs.writeFileSync(
      path.join(cwd, "leave-marker.cjs"),
      "require('node:fs').writeFileSync('command-ran.txt', 'yes');\n",
      "utf8"
    );
    return { marker: path.join(cwd, "command-ran.txt"), command: "node ./leave-marker.cjs" };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
  });

  afterEach(async () => {
    for (const hub of hubs.splice(0)) await hub.close();
    for (const server of httpServers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
    }
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  describe("配对码", () => {
    it("配对码用后即失效：同一配对码不能建立第二个连接，先建立的连接不受影响", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const pairing = hub.createPairingWindow();
      const client = await registerClient(baseUrl);
      const page = await openPairingPage(baseUrl, client);
      // 第二个配对页在窗口仍开启时打开，相当于另一个浏览器早已停在配对页上。
      const secondPage = await openPairingPage(baseUrl, await registerClient(baseUrl));
      const first = await submitPairingCode(baseUrl, page.requestId, pairing.code);
      expect(first.status).toBe(302);

      const reused = await submitPairingCode(baseUrl, secondPage.requestId, pairing.code);
      expect(reused.status).toBe(410);
      expect(reused.code).toBeNull();
      expect(reused.text).toContain("当前未开启配对窗口");
      expect(hub.getSnapshot(false)).toMatchObject({ pairingActive: false, activePairing: null });

      const exchanged = await exchangeCode(baseUrl, client, first.code!, page.verifier);
      expect(exchanged.status).toBe(200);
      expect((await listTools(baseUrl, exchanged.body.access_token!)).status).toBe(200);
    });

    it("开启新的配对窗口后旧配对码不能再完成配对，新配对码仍可用", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const oldWindow = hub.createPairingWindow();
      const stalePage = await openPairingPage(baseUrl, await registerClient(baseUrl));
      const newWindow = hub.createPairingWindow();
      expect(oldWindow.code).not.toBe(newWindow.code);

      const stale = await submitPairingCode(baseUrl, stalePage.requestId, oldWindow.code);
      expect(stale.status).toBe(401);
      expect(stale.code).toBeNull();

      const freshPage = await openPairingPage(baseUrl, await registerClient(baseUrl));
      expect((await submitPairingCode(baseUrl, freshPage.requestId, newWindow.code)).status).toBe(302);
    });

    it("连续输错 5 次后配对码作废，此后输入正确配对码也不能完成配对", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const pairing = hub.createPairingWindow();
      const client = await registerClient(baseUrl);
      const page = await openPairingPage(baseUrl, client);
      const wrong = wrongPairingCode(pairing.code);

      const attempts: number[] = [];
      for (let i = 0; i < 5; i++) {
        attempts.push((await submitPairingCode(baseUrl, page.requestId, wrong)).status);
      }
      expect(attempts).toEqual([401, 401, 401, 401, 410]);

      const correct = await submitPairingCode(baseUrl, page.requestId, pairing.code);
      expect(correct.status).toBe(410);
      expect(correct.code).toBeNull();
      expect(hub.getSnapshot(false).pairingActive).toBe(false);
    });

    it("配对码默认 2 分钟有效，到期后不能再完成配对；有效期可配 1 到 30 分钟", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const pairing = hub.createPairingWindow();
      expect(pairing.expiresAt - START).toBe(2 * MINUTE);
      const page = await openPairingPage(baseUrl, await registerClient(baseUrl));

      advance(2 * MINUTE - SECOND);
      expect(hub.getSnapshot(false).pairingActive).toBe(true);

      advance(2 * SECOND);
      const expired = await submitPairingCode(baseUrl, page.requestId, pairing.code);
      expect(expired.status).toBe(410);
      // 配对窗口关闭后页面统一提示未开启窗口，不再区分“已过期”与“错误次数过多”。
      expect(expired.text).toContain("当前未开启配对窗口");
      expect(expired.code).toBeNull();
      expect(hub.getSnapshot(false)).toMatchObject({ pairingActive: false, activePairing: null });

      hub.updateConfig({ pairingTtlMinutes: 0 });
      expect(hub.createPairingWindow().expiresAt - Date.now()).toBe(1 * MINUTE);
      hub.updateConfig({ pairingTtlMinutes: 999 });
      expect(hub.createPairingWindow().expiresAt - Date.now()).toBe(30 * MINUTE);
    });

    it("同一来源地址每分钟最多校验 15 次配对码，超限后提示稍后再试，一分钟后恢复", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      // 每个窗口最多容许 4 次输错，逐个换窗口凑满 15 次校验。
      const attempt = async () => {
        const pairing = hub.createPairingWindow();
        const page = await openPairingPage(baseUrl, await registerClient(baseUrl));
        const wrong = wrongPairingCode(pairing.code);
        return submitPairingCode(baseUrl, page.requestId, wrong);
      };

      for (let i = 0; i < 15; i++) {
        expect((await attempt()).status).toBe(401);
      }
      const limited = await attempt();
      expect(limited.status).toBe(410);
      expect(limited.text).toContain("尝试过于频繁");

      advance(61 * SECOND);
      expect((await attempt()).status).toBe(401);
    });
  });

  describe("授权码", () => {
    it("授权码只能兑换一次，重复兑换被拒", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const { client, code, verifier } = await obtainCode(baseUrl, hub);

      const first = await exchangeCode(baseUrl, client, code, verifier);
      expect(first.status).toBe(200);
      expect(first.body.expires_in).toBe(24 * 60 * 60);
      const second = await exchangeCode(baseUrl, client, code, verifier);
      expect(second.status).toBe(400);
      expect(second.body.error).toBe("invalid_grant");
    });

    it("授权码 5 分钟内有效，过期后不能兑换", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const { client, code, verifier } = await obtainCode(baseUrl, hub);

      advance(5 * MINUTE + SECOND);
      const late = await exchangeCode(baseUrl, client, code, verifier);
      expect(late.status).toBe(400);
      expect(late.body.error).toBe("invalid_grant");
    });

    it("公钥校验失败的兑换同样作废该授权码，持正确校验串再试也被拒", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const { client, code, verifier } = await obtainCode(baseUrl, hub);

      const forged = await exchangeCode(baseUrl, client, code, randomBytes(32).toString("base64url"));
      expect(forged.status).toBe(400);
      expect(forged.body.error).toBe("invalid_grant");
      const genuine = await exchangeCode(baseUrl, client, code, verifier);
      expect(genuine.status).toBe(400);
      expect(genuine.body.error).toBe("invalid_grant");
    });

    it("授权码只存在于内存：服务重启后未兑换的授权码与待确认的配对页请求都失效", async () => {
      const prompter = new ScriptedPrompter();
      const stateDir = makeTempDir();
      let running = await bootHub(stateDir, prompter);
      const client = await registerClient(running.baseUrl);
      const firstWindow = running.hub.createPairingWindow();
      const page = await openPairingPage(running.baseUrl, client);
      const submitted = await submitPairingCode(running.baseUrl, page.requestId, firstWindow.code);
      expect(submitted.code).toBeTruthy();
      const fresh = await obtainCode(running.baseUrl, running.hub);

      running = await restartHub(running.hub, stateDir, prompter);
      for (const pending of [
        { code: submitted.code!, verifier: page.verifier },
        { code: fresh.code, verifier: fresh.verifier },
      ]) {
        const late = await exchangeCode(running.baseUrl, client, pending.code, pending.verifier);
        expect(late.status).toBe(400);
        expect(late.body.error).toBe("invalid_grant");
      }
      const replayed = await submitPairingCode(running.baseUrl, page.requestId, "AAAA-AAAA");
      expect(replayed.status).toBe(400);
      expect(replayed.text).toMatch(/Authorization request expired|授权请求已过期/);
    });
  });

  describe("访问令牌与刷新令牌", () => {
    it("访问令牌 24 小时内有效，过期后被拒绝，但刷新令牌仍可换出新访问令牌", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const client = await pair(baseUrl, hub);
      expect((await listTools(baseUrl, client.accessToken)).status).toBe(200);

      advance(DAY - SECOND);
      expect((await listTools(baseUrl, client.accessToken)).status).toBe(200);

      advance(2 * SECOND);
      const rejected = await listTools(baseUrl, client.accessToken);
      expect(rejected.status).toBe(401);
      expect(rejected.challenge).toContain('error="invalid_token"');
      expect(rejected.challenge).toContain("Token expired");

      const renewed = await refreshToken(baseUrl, client, client.refreshToken);
      expect(renewed.status).toBe(200);
      expect(renewed.body.expires_in).toBe(24 * 60 * 60);
      expect((await listTools(baseUrl, renewed.body.access_token!)).status).toBe(200);
    });

    it("刷新时轮换刷新令牌：旧刷新令牌立即作废，旧访问令牌在自身到期前仍可用，配对身份保持不变", async () => {
      const prompter = new ScriptedPrompter(["allow_session"]);
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const client = await pair(baseUrl, hub);
      const dir = makeTempDir();
      const granted = await callTool(baseUrl, client.accessToken, "list_directory", { directory: dir });
      expect(granted.data.approval).toBe("allow_session");

      const renewed = await refreshToken(baseUrl, client, client.refreshToken);
      expect(renewed.status).toBe(200);
      expect(renewed.body.access_token).not.toBe(client.accessToken);
      expect(renewed.body.refresh_token).not.toBe(client.refreshToken);

      const reused = await refreshToken(baseUrl, client, client.refreshToken);
      expect(reused.status).toBe(400);
      expect(reused.body.error).toBe("invalid_grant");
      expect((await listTools(baseUrl, client.accessToken)).status).toBe(200);

      // 新访问令牌沿用原配对身份：上一条连接留下的会话读取放行继续有效。
      const cached = await callTool(baseUrl, renewed.body.access_token!, "list_directory", { directory: dir });
      expect(cached.data.approval).toBe("cached");
      expect(prompter.calls).toHaveLength(1);
    });

    it("刷新令牌有效期为 30 天，每次续期从续期时刻重新计 30 天，到期未续即作废并被清理", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const client = await pair(baseUrl, hub);

      advance(29 * DAY);
      const second = await refreshToken(baseUrl, client, client.refreshToken);
      expect(second.status).toBe(200);

      // 距首次配对已 58 天：若期限固定自首次配对起算，此时早已不可续期。
      advance(29 * DAY);
      const third = await refreshToken(baseUrl, client, second.body.refresh_token!);
      expect(third.status).toBe(200);

      advance(30 * DAY + SECOND);
      const lapsed = await refreshToken(baseUrl, client, third.body.refresh_token!);
      expect(lapsed.status).toBe(400);
      expect(lapsed.body.error).toBe("invalid_grant");
      expect(hub.getSnapshot(false)).toMatchObject({ tokenCount: 0, refreshTokenCount: 0 });

      // 对照：同一时刻新配对得到的刷新令牌可以正常续期。
      const fresh = await pair(baseUrl, hub);
      expect((await refreshToken(baseUrl, fresh, fresh.refreshToken)).status).toBe(200);
    });

    it("已登记客户端与令牌跨服务重启保留：重启后原访问令牌仍可用，原刷新令牌仍可续期", async () => {
      const prompter = new ScriptedPrompter();
      const stateDir = makeTempDir();
      let running = await bootHub(stateDir, prompter);
      const client = await pair(running.baseUrl, running.hub);

      running = await restartHub(running.hub, stateDir, prompter);
      expect((await listTools(running.baseUrl, client.accessToken)).status).toBe(200);
      const renewed = await refreshToken(running.baseUrl, client, client.refreshToken);
      expect(renewed.status).toBe(200);
      expect((await listTools(running.baseUrl, renewed.body.access_token!)).status).toBe(200);
    });
  });

  describe("审批等待", () => {
    it("审批超时按拒绝处理：读取、写入、桥接调用与命令都不执行，也不留下任何授权", async () => {
      const workDir = makeTempDir();
      const prompter = new ScriptedPrompter(["timeout", "timeout", "timeout", "timeout", "allow_once"]);
      const { hub, baseUrl, upstream } = await bootWithUpstream(makeTempDir(), prompter);
      const client = await pair(baseUrl, hub);
      const { marker, command } = markerCommand(workDir);
      const target = path.join(workDir, "notes.txt");
      const timedOut = { data: { status: "denied", reason: "timeout" } };

      for (const reply of [
        await callTool(baseUrl, client.accessToken, "list_directory", { directory: workDir }),
        await callTool(baseUrl, client.accessToken, "write_file", { file: target, content: "note" }),
        await callTool(baseUrl, client.accessToken, "call_bridged_tool", {
          server: "upstream",
          tool: "write_note",
          arguments: { text: "unsent" },
        }),
        await callTool(baseUrl, client.accessToken, "run_command", { cwd: workDir, command }),
      ]) {
        expect(reply).toMatchObject(timedOut);
      }

      expect(fs.existsSync(target)).toBe(false);
      expect(fs.existsSync(marker)).toBe(false);
      expect(upstream.calls).toEqual([]);
      expect(hub.projectStore.listDirectoryGrantsWithStatus()).toEqual([]);
      expect(hub.projectStore.getWriteRemainingMs(workDir)).toBe(0);
      expect(hub.mcpBridge.getSnapshot().sessionGrantsCount).toBe(0);
      expect(hub.projectStore.getActivityLog().slice(0, 4).map((entry) => [entry.tool, entry.status, entry.approvalSource]))
        .toEqual([
          ["run_command", "denied", "timeout"],
          ["call_bridged_tool:upstream/write_note", "denied", "timeout"],
          ["write_file", "denied", "timeout"],
          ["list_directory", "denied", "timeout"],
        ]);

      // 对照：同一条命令得到人工同意后确实会执行，说明上面的“未执行”不是因为命令本身跑不起来。
      const allowed = await callTool(baseUrl, client.accessToken, "run_command", { cwd: workDir, command });
      expect(allowed.data.status).toBe("ok");
      expect(fs.existsSync(marker)).toBe(true);
    }, 30_000);

    it("人工拒绝与审批超时的结果写明拒绝但不标记为错误；红线与项目策略的拦截才标记为错误", async () => {
      const workDir = makeTempDir();
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootWithUpstream(makeTempDir(), prompter);
      const client = await pair(baseUrl, hub);

      for (const decision of ["deny", "timeout"] as const) {
        prompter.enqueue(decision, decision, decision, decision);
        const read = await callTool(baseUrl, client.accessToken, "list_directory", { directory: workDir });
        const write = await callTool(baseUrl, client.accessToken, "write_file", {
          file: path.join(workDir, "notes.txt"),
          content: "note",
        });
        const bridged = await callTool(baseUrl, client.accessToken, "call_bridged_tool", {
          server: "upstream",
          tool: "write_note",
          arguments: { text: "unsent" },
        });
        const ran = await callTool(baseUrl, client.accessToken, "run_command", { cwd: workDir, command: "echo hi" });

        for (const reply of [read, write, bridged, ran]) {
          expect(reply.data).toMatchObject({ status: "denied", reason: decision });
        }
        expect([read.isError, write.isError, bridged.isError, ran.isError]).toEqual([false, false, false, false]);
      }

      // 同为读取，命中自定义红线属于策略拦截，结果带有错误标记。
      hub.projectStore.setCustomRedlines([path.basename(workDir)]);
      const blocked = await callTool(baseUrl, client.accessToken, "list_directory", { directory: workDir });
      expect(blocked.isError).toBe(true);
      expect(blocked.data.status).toBe("blocked");
      expect(String(blocked.data.reason)).toContain("敏感屏蔽规则");
      expect(prompter.calls).toHaveLength(8);
    });

    it("审批等待秒数取自配置并限制在 15 到 120 秒，修改后对下一次询问立即生效", async () => {
      const workDir = makeTempDir();
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const client = await pair(baseUrl, hub);
      const ask = () => callTool(baseUrl, client.accessToken, "list_directory", { directory: workDir });

      expect(hub.getSnapshot(false).config.approvalTimeoutSeconds).toBe(15);
      await ask();
      hub.updateConfig({ approvalTimeoutSeconds: 5 });
      await ask();
      hub.updateConfig({ approvalTimeoutSeconds: 45 });
      await ask();
      hub.updateConfig({ approvalTimeoutSeconds: 999 });
      await ask();
      expect(prompter.calls.map((call) => call.timeoutSeconds)).toEqual([15, 15, 45, 120]);

      // 各类操作交给审批窗的可选项：读取可长期记住，写入可临时放行，命令只有单次。
      expect(prompter.calls[0]).toMatchObject({ operationType: "read", allowForever: true });
      prompter.enqueue("deny");
      await callTool(baseUrl, client.accessToken, "write_file", { file: path.join(workDir, "x.txt"), content: "x" });
      expect(prompter.calls[4]).toMatchObject({ operationType: "write", allowForever: false, allowWrite30m: true });
      prompter.enqueue("deny");
      await callTool(baseUrl, client.accessToken, "run_command", { cwd: workDir, command: "echo hi" });
      expect(prompter.calls[5]).toMatchObject({ operationType: "command", allowForever: false, allowWrite30m: false });
    });
  });

  describe("临时写入", () => {
    it("临时写入在写入成功后发放，默认 30 分钟，到期后同一目录再次写入需重新确认", async () => {
      const workDir = makeTempDir();
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const client = await pair(baseUrl, hub);
      const file = (name: string) => path.join(workDir, name);
      const write = (name: string) =>
        callTool(baseUrl, client.accessToken, "write_file", { file: file(name), content: name });

      prompter.enqueue("allow_write_30m");
      const first = await write("a.txt");
      expect(first.data).toMatchObject({ status: "ok", approval: "allow_write_30m" });
      expect(hub.projectStore.getWriteRemainingMs(workDir)).toBe(30 * MINUTE);

      advance(29 * MINUTE);
      const cached = await write("b.txt");
      expect(cached.data).toMatchObject({ status: "ok", approval: "write_30m_cached" });
      expect(prompter.calls).toHaveLength(1);

      advance(2 * MINUTE);
      const again = await write("c.txt");
      expect(again.data).toMatchObject({ status: "denied", reason: "deny" });
      expect(prompter.calls).toHaveLength(2);
      expect(fs.existsSync(file("c.txt"))).toBe(false);
      expect(hub.projectStore.getWriteRemainingMs(workDir)).toBe(0);
    });

    it("临时写入时长取自发放时的配置（1 到 240 分钟），事后调短配置不影响已发放的许可", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const client = await pair(baseUrl, hub);
      const earlier = makeTempDir();
      const later = makeTempDir();
      const write = (dir: string, name: string) =>
        callTool(baseUrl, client.accessToken, "write_file", { file: path.join(dir, name), content: name });

      prompter.enqueue("allow_write_30m");
      expect((await write(earlier, "a.txt")).data.approval).toBe("allow_write_30m");

      hub.updateConfig({ writeGrantMinutes: 0 });
      expect(hub.getSnapshot(false).config.writeGrantMinutes).toBe(1);
      expect(hub.projectStore.getWriteRemainingMs(earlier)).toBe(30 * MINUTE);
      advance(2 * MINUTE);
      expect((await write(earlier, "b.txt")).data.approval).toBe("write_30m_cached");
      expect(hub.projectStore.getWriteRemainingMs(earlier)).toBe(28 * MINUTE);

      prompter.enqueue("allow_write_30m");
      expect((await write(later, "a.txt")).data.approval).toBe("allow_write_30m");
      expect(hub.projectStore.getWriteRemainingMs(later)).toBe(1 * MINUTE);
      advance(61 * SECOND);
      prompter.enqueue("deny");
      expect((await write(later, "b.txt")).data.status).toBe("denied");

      hub.updateConfig({ writeGrantMinutes: 999 });
      expect(hub.getSnapshot(false).config.writeGrantMinutes).toBe(240);
    });

    it("临时写入只免去写入确认：同一目录的读取与命令仍需分别确认", async () => {
      const workDir = makeTempDir();
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const client = await pair(baseUrl, hub);

      prompter.enqueue("allow_write_30m");
      const write = (name: string) =>
        callTool(baseUrl, client.accessToken, "write_file", { file: path.join(workDir, name), content: name });
      expect((await write("a.txt")).data.approval).toBe("allow_write_30m");

      prompter.enqueue("deny");
      const read = await callTool(baseUrl, client.accessToken, "list_directory", { directory: workDir });
      expect(read.data.status).toBe("denied");
      prompter.enqueue("deny");
      const ran = await callTool(baseUrl, client.accessToken, "run_command", { cwd: workDir, command: "echo hi" });
      expect(ran.data.status).toBe("denied");

      expect((await write("b.txt")).data.approval).toBe("write_30m_cached");
      expect(prompter.calls.map((call) => call.operationType)).toEqual(["write", "read", "command"]);
    });
  });

  describe("读取授权", () => {
    it("读取可单次放行、本次会话放行或长期记住：单次只管一次，会话放行只对本配对且没有时间期限，长期记住对所有配对生效", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const first = await pair(baseUrl, hub);
      const second = await pair(baseUrl, hub);
      const onceDir = makeTempDir();
      const sessionDir = makeTempDir();
      const foreverDir = makeTempDir();
      const list = (token: string, directory: string) =>
        callTool(baseUrl, token, "list_directory", { directory });

      prompter.enqueue("allow_once");
      expect((await list(first.accessToken, onceDir)).data.approval).toBe("allow_once");
      prompter.enqueue("deny");
      expect((await list(first.accessToken, onceDir)).data.status).toBe("denied");

      prompter.enqueue("allow_session");
      expect((await list(first.accessToken, sessionDir)).data.approval).toBe("allow_session");
      expect((await list(first.accessToken, sessionDir)).data.approval).toBe("cached");
      prompter.enqueue("deny");
      expect((await list(second.accessToken, sessionDir)).data.status).toBe("denied");
      expect(prompter.calls).toHaveLength(4);

      // 会话放行没有时间期限：7 天后（期间访问令牌过期，续期后仍是同一配对）依然免确认。
      advance(7 * DAY);
      const renewed = await refreshToken(baseUrl, first, first.refreshToken);
      expect(renewed.status).toBe(200);
      expect((await list(renewed.body.access_token!, sessionDir)).data.approval).toBe("cached");
      expect(prompter.calls).toHaveLength(4);

      prompter.enqueue("allow_forever");
      expect((await list(renewed.body.access_token!, foreverDir)).data.approval).toBe("allow_forever");
      const secondRenewed = await refreshToken(baseUrl, second, second.refreshToken);
      expect((await list(secondRenewed.body.access_token!, foreverDir)).data.approval).toBe("cached");
      expect(prompter.calls).toHaveLength(5);
    });

    it("自动读取的项目对所有配对免确认；每次询问的项目按配对区分会话放行且不改策略，长期记住后切换为自动读取", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const projectDir = makeTempDir();
      const project = hub.projectStore.addProject(projectDir);
      const first = await pair(baseUrl, hub);
      const second = await pair(baseUrl, hub);
      const list = (token: string) =>
        callTool(baseUrl, token, "list_directory", { directory: projectDir });

      expect((await list(first.accessToken)).data.approval).toBe("cached");
      expect((await list(second.accessToken)).data.approval).toBe("cached");

      hub.projectStore.updateProject(project.id, { readMode: "ask" });
      prompter.enqueue("allow_session");
      expect((await list(first.accessToken)).data.approval).toBe("allow_session");
      expect((await list(first.accessToken)).data.approval).toBe("cached");
      prompter.enqueue("deny");
      expect((await list(second.accessToken)).data.status).toBe("denied");
      expect(hub.projectStore.getProject(project.id)?.readMode).toBe("ask");

      prompter.enqueue("allow_forever");
      expect((await list(second.accessToken)).data.approval).toBe("allow_forever");
      expect(hub.projectStore.getProject(project.id)?.readMode).toBe("auto");
      expect((await list(first.accessToken)).data.approval).toBe("cached");
      expect(prompter.calls).toHaveLength(3);
    });
  });

  describe("桥接放行", () => {
    const bridged = (
      baseUrl: string,
      token: string,
      tool: string,
      args: Record<string, unknown> = {},
      projectContext?: string
    ) =>
      callTool(baseUrl, token, "call_bridged_tool", {
        server: "upstream",
        tool,
        arguments: args,
        ...(projectContext ? { projectContext } : {}),
      });
    const writeNote = (baseUrl: string, token: string) =>
      bridged(baseUrl, token, "write_note", { text: "note" });

    it("桥接工具的会话放行按配对、工具区分，没有时间期限，访问令牌续期后仍然有效", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl, upstream } = await bootWithUpstream(makeTempDir(), prompter);
      const first = await pair(baseUrl, hub);
      const second = await pair(baseUrl, hub);

      prompter.enqueue("allow_once");
      expect((await writeNote(baseUrl, first.accessToken)).data.text).toBe("note:note");
      prompter.enqueue("allow_session");
      expect((await writeNote(baseUrl, first.accessToken)).data.text).toBe("note:note");
      // 同一配对再次调用同一工具免确认
      expect((await writeNote(baseUrl, first.accessToken)).data.text).toBe("note:note");
      // 另一配对、同一服务的另一工具仍需确认
      prompter.enqueue("deny");
      expect((await writeNote(baseUrl, second.accessToken)).data.status).toBe("denied");
      prompter.enqueue("deny");
      expect((await bridged(baseUrl, first.accessToken, "erase_note")).data.status).toBe("denied");
      expect(prompter.calls).toHaveLength(4);

      // 会话放行没有时间期限：7 天后续期（仍是同一配对）依然免确认。
      advance(7 * DAY);
      const renewed = await refreshToken(baseUrl, first, first.refreshToken);
      expect((await writeNote(baseUrl, renewed.body.access_token!)).data.text).toBe("note:note");
      expect(prompter.calls).toHaveLength(4);
      expect(hub.mcpBridge.getSnapshot().sessionGrants).toEqual([{ serverId: "upstream", toolName: "write_note" }]);
      expect(upstream.calls).toEqual(["write_note", "write_note", "write_note", "write_note"]);
    });

    it("停用桥接服务优先于会话放行：停用后调用直接被拒且不转发上游，重新启用后需重新确认；仅改服务名称不影响放行", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl, upstream } = await bootWithUpstream(makeTempDir(), prompter);
      const client = await pair(baseUrl, hub);

      prompter.enqueue("allow_session");
      expect((await writeNote(baseUrl, client.accessToken)).data.text).toBe("note:note");
      await hub.mcpBridge.updateServer("upstream", { name: "Renamed upstream" });
      expect((await writeNote(baseUrl, client.accessToken)).data.text).toBe("note:note");
      expect(prompter.calls).toHaveLength(1);

      await hub.mcpBridge.setServerEnabled("upstream", false);
      const forwarded = upstream.calls.length;
      const disabled = await writeNote(baseUrl, client.accessToken);
      expect(disabled.data).toMatchObject({ status: "disabled", serverId: "upstream", tool: "write_note" });
      expect(prompter.calls).toHaveLength(1);
      expect(upstream.calls).toHaveLength(forwarded);

      await hub.mcpBridge.setServerEnabled("upstream", true);
      prompter.enqueue("deny");
      expect((await writeNote(baseUrl, client.accessToken)).data.status).toBe("denied");
      expect(prompter.calls).toHaveLength(2);
    });

    it("项目上下文令牌 30 分钟后到期，到期后携带它的桥接调用被拒且不再询问", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootWithUpstream(makeTempDir(), prompter);
      const projectDir = makeTempDir();
      hub.projectStore.addProject(projectDir);
      const client = await pair(baseUrl, hub);
      const loaded = await callTool(baseUrl, client.accessToken, "load_project_context", { project: projectDir });
      const context = String(loaded.data.projectContext);
      expect(context).toMatch(/^[0-9a-f-]{36}$/);

      prompter.enqueue("allow_once", "allow_once");
      expect((await writeNote(baseUrl, client.accessToken)).data.text).toBe("note:note");
      const withContext = () => bridged(baseUrl, client.accessToken, "write_note", { text: "note" }, context);
      expect((await withContext()).data.text).toBe("note:note");
      expect(prompter.calls).toHaveLength(2);

      advance(31 * MINUTE);
      const expired = await withContext();
      expect(expired.isError).toBe(true);
      expect(expired.data).toMatchObject({ status: "denied" });
      expect(String(expired.data.reason)).toContain("项目上下文无效或已过期");
      expect(prompter.calls).toHaveLength(2);
    });
  });

  describe("拒绝策略优先", () => {
    it("项目设为禁止读取后，此前发放的项目根会话放行与更深一层的会话授权目录都不能再读取", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const projectDir = makeTempDir();
      const innerDir = path.join(projectDir, "inner");
      const deeperDir = path.join(innerDir, "deeper");
      for (const dir of [innerDir, deeperDir]) fs.mkdirSync(dir);
      const project = hub.projectStore.addProject(projectDir);
      hub.projectStore.updateProject(project.id, { readMode: "ask" });
      const client = await pair(baseUrl, hub);
      const list = (directory: string) =>
        callTool(baseUrl, client.accessToken, "list_directory", { directory });

      prompter.enqueue("allow_session", "allow_session");
      expect((await list(innerDir)).data.approval).toBe("allow_session");
      expect((await list(projectDir)).data.approval).toBe("allow_session");
      expect(hub.projectStore.listDirectoryGrantsWithStatus().map((grant) => grant.scope)).toEqual(["session"]);
      expect(hub.projectStore.getSessionProjectReadGrantCount()).toBe(1);

      hub.projectStore.updateProject(project.id, { readMode: "deny" });
      for (const directory of [projectDir, innerDir, deeperDir]) {
        const blocked = await list(directory);
        expect(blocked).toMatchObject({ isError: true, data: { status: "blocked" } });
        expect(String(blocked.data.reason)).toContain("禁止读取");
      }
      expect(prompter.calls).toHaveLength(2);
      expect(hub.projectStore.getActivityLog().slice(0, 3).map((entry) => [entry.status, entry.approvalSource]))
        .toEqual([
          ["blocked", "project_policy"],
          ["blocked", "project_policy"],
          ["blocked", "project_policy"],
        ]);
    });

    it("上层的长期授权目录不能绕过其内项目的禁止读取，上层目录其余部分仍可读", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const parentDir = makeTempDir();
      const nestedDir = path.join(parentDir, "nested");
      fs.mkdirSync(nestedDir);
      const nested = hub.projectStore.addProject(nestedDir);
      hub.projectStore.updateProject(nested.id, { readMode: "deny" });
      const client = await pair(baseUrl, hub);
      const list = (directory: string) =>
        callTool(baseUrl, client.accessToken, "list_directory", { directory });

      prompter.enqueue("allow_forever");
      expect((await list(parentDir)).data.approval).toBe("allow_forever");
      expect((await list(nestedDir)).data.status).toBe("blocked");
      expect((await list(parentDir)).data.approval).toBe("cached");
      expect(prompter.calls).toHaveLength(1);
    });

    it("项目设为禁止写入或禁止执行命令后，已发放的临时写入许可立即失效，写入与命令都不再经确认也不会执行", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const projectDir = makeTempDir();
      const project = hub.projectStore.addProject(projectDir);
      hub.projectStore.updateProject(project.id, { writeMode: "ask" });
      const client = await pair(baseUrl, hub);
      const { marker, command } = markerCommand(projectDir);
      const write = (name: string) =>
        callTool(baseUrl, client.accessToken, "write_file", { file: path.join(projectDir, name), content: name });

      prompter.enqueue("allow_write_30m");
      expect((await write("a.txt")).data.approval).toBe("allow_write_30m");
      expect((await write("b.txt")).data.approval).toBe("write_30m_cached");

      hub.projectStore.updateProject(project.id, { writeMode: "deny" });
      const blockedWrite = await write("c.txt");
      expect(blockedWrite).toMatchObject({ isError: true, data: { status: "blocked" } });
      expect(fs.existsSync(path.join(projectDir, "c.txt"))).toBe(false);
      expect(hub.projectStore.getWriteRemainingMs(projectDir)).toBe(0);

      hub.projectStore.updateProject(project.id, { writeMode: "ask", commandMode: "deny" });
      const blockedCommand = await callTool(baseUrl, client.accessToken, "run_command", { cwd: projectDir, command });
      expect(blockedCommand).toMatchObject({ isError: true, data: { status: "blocked" } });
      expect(fs.existsSync(marker)).toBe(false);

      // 恢复为“每次询问”后临时写入许可不会复原，需要重新确认。
      prompter.enqueue("deny");
      expect((await write("d.txt")).data).toMatchObject({ status: "denied", reason: "deny" });
      expect(prompter.calls).toHaveLength(2);
    });

    it("读取的禁止覆盖整棵子树；写入与命令的禁止只看最贴近目标的那层项目", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const parentDir = makeTempDir();
      const nestedDir = path.join(parentDir, "nested");
      fs.mkdirSync(nestedDir);
      const parent = hub.projectStore.addProject(parentDir);
      hub.projectStore.updateProject(parent.id, { writeMode: "deny" });
      const nested = hub.projectStore.addProject(nestedDir);
      hub.projectStore.updateProject(nested.id, { writeMode: "auto" });
      const client = await pair(baseUrl, hub);
      const write = (dir: string, name: string) =>
        callTool(baseUrl, client.accessToken, "write_file", { file: path.join(dir, name), content: name });

      // 嵌套项目自身设为自动写入：不受上层项目“禁止写入”的约束。
      expect((await write(nestedDir, "a.txt")).data.approval).toBe("project_write_auto");
      expect((await write(parentDir, "b.txt")).data.status).toBe("blocked");

      // 上层项目设为禁止读取后，嵌套项目即使自身为自动读取也被拦。
      hub.projectStore.updateProject(parent.id, { readMode: "deny" });
      const blocked = await callTool(baseUrl, client.accessToken, "list_directory", { directory: nestedDir });
      expect(blocked.data.status).toBe("blocked");
      expect(prompter.calls).toHaveLength(0);
    });

    it("自定义红线保存后立即生效：已有的长期授权目录、自动读取项目与临时写入许可都不能绕过，解除后恢复", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const zone = makeTempDir("gemini-hub-lifetime-redzone-");
      const grantDir = path.join(zone, "granted");
      const projectDir = path.join(zone, "project");
      for (const dir of [grantDir, projectDir]) fs.mkdirSync(dir);
      hub.projectStore.addProject(projectDir);
      const client = await pair(baseUrl, hub);
      const list = (directory: string) =>
        callTool(baseUrl, client.accessToken, "list_directory", { directory });
      const write = (name: string) =>
        callTool(baseUrl, client.accessToken, "write_file", { file: path.join(projectDir, name), content: name });

      prompter.enqueue("allow_forever", "allow_write_30m");
      expect((await list(grantDir)).data.approval).toBe("allow_forever");
      expect((await write("a.txt")).data.approval).toBe("allow_write_30m");
      expect((await write("b.txt")).data.approval).toBe("write_30m_cached");

      hub.projectStore.setCustomRedlines(["redzone"]);
      for (const dir of [grantDir, projectDir]) {
        expect(await list(dir)).toMatchObject({ isError: true, data: { status: "blocked" } });
      }
      expect((await write("c.txt")).data.status).toBe("blocked");
      expect(fs.existsSync(path.join(projectDir, "c.txt"))).toBe(false);
      const blockedCommand = await callTool(baseUrl, client.accessToken, "run_command", {
        cwd: projectDir,
        command: "echo hi",
      });
      expect(blockedCommand.data.status).toBe("blocked");
      expect(prompter.calls).toHaveLength(2);
      expect(hub.projectStore.getWriteRemainingMs(projectDir)).toBe(0);

      // 授权记录本身未被删除：解除红线后按原授权继续放行。
      hub.projectStore.setCustomRedlines([]);
      expect((await list(grantDir)).data.approval).toBe("cached");
      expect((await write("d.txt")).data.approval).toBe("write_30m_cached");
      expect(prompter.calls).toHaveLength(2);
    });
  });

  describe("跨配对隔离", () => {
    it("临时写入许可只对获得它的配对有效，另一配对写同一目录仍需确认", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
      const first = await pair(baseUrl, hub);
      const second = await pair(baseUrl, hub);
      const workDir = makeTempDir();
      const write = (token: string, name: string) =>
        callTool(baseUrl, token, "write_file", { file: path.join(workDir, name), content: name });

      prompter.enqueue("allow_write_30m");
      expect((await write(first.accessToken, "a.txt")).data.approval).toBe("allow_write_30m");
      prompter.enqueue("deny");
      expect((await write(second.accessToken, "b.txt")).data.status).toBe("denied");
      expect((await write(first.accessToken, "c.txt")).data.approval).toBe("write_30m_cached");
      expect(prompter.calls.map((call) => call.operationType)).toEqual(["write", "write"]);

      // 按配对查询时另一配对没有余量；桌面状态视图不区分配对，汇总显示同一份余量。
      const store = hub.projectStore;
      expect(store.getWriteRemainingMs(workDir, pairingOf(hub, second.accessToken))).toBe(0);
      expect(store.getWriteRemainingMs(workDir, pairingOf(hub, first.accessToken))).toBe(30 * MINUTE);
      expect(store.getWriteRemainingMs(workDir)).toBe(30 * MINUTE);
    });

    it("项目上下文令牌只对签发它的配对有效，另一配对拿它调用桥接工具会被拒", async () => {
      const prompter = new ScriptedPrompter();
      const { hub, baseUrl } = await bootWithUpstream(makeTempDir(), prompter);
      const first = await pair(baseUrl, hub);
      const second = await pair(baseUrl, hub);
      const projectDir = makeTempDir();
      hub.projectStore.addProject(projectDir);
      const loaded = await callTool(baseUrl, first.accessToken, "load_project_context", { project: projectDir });
      const context = String(loaded.data.projectContext);

      const foreign = await caller(baseUrl, second.accessToken).bridge("write_note", { text: "note" }, context);
      expect(foreign.data).toMatchObject({ status: "denied" });
      expect(String(foreign.data.reason)).toContain("项目上下文无效或已过期");
      expect(prompter.calls).toHaveLength(0);
    });
  });

  describe("清除边界", () => {
    it("清空所有普通目录授权：清掉会话与长期授权目录、全部临时写入和桥接会话放行，保留项目与提示词", async () => {
      const prompter = new ScriptedPrompter();
      const stateDir = makeTempDir();
      const { hub, baseUrl } = await bootWithUpstream(stateDir, prompter);
      const seeded = await seedGrants(hub, baseUrl, prompter);
      const { requests } = seeded;
      const store = hub.projectStore;

      const res = await fetch(`${baseUrl}/admin/approvals/clear`, {
        method: "POST",
        headers: { authorization: `Bearer ${hub.adminToken}` },
      });
      expect(res.status).toBe(200);

      expect(store.listDirectoryGrantsWithStatus()).toEqual([]);
      expect(store.getSessionProjectReadGrantCount()).toBe(0);
      expect(hub.mcpBridge.getSnapshot().sessionGrantsCount).toBe(0);
      expect(store.listProjectsWithStatus().map((p) => [p.id, p.projectPrompt, p.readMode, p.writeMode])).toEqual([
        [seeded.project.id, "项目专属提示词-保留", "ask", "ask"],
      ]);
      for (const dir of [seeded.sessionDir, seeded.projectDir]) {
        expect(store.getWriteRemainingMs(dir)).toBe(0);
      }
      const persisted = JSON.parse(readHubState(stateDir)) as {
        directoryGrants: unknown[];
        projects: Array<{ projectPrompt: string }>;
      };
      expect(persisted.directoryGrants).toEqual([]);
      expect(persisted.projects.map((p) => p.projectPrompt)).toEqual(["项目专属提示词-保留"]);

      // 清空后新发起的请求逐项需要重新确认。
      prompter.enqueue("deny", "deny", "deny", "deny", "deny");
      const before = prompter.calls.length;
      for (const directory of [seeded.foreverDir, seeded.sessionDir, seeded.projectDir]) {
        expect((await requests.list(directory)).data.status).toBe("denied");
      }
      expect((await requests.write(path.join(seeded.projectDir, "b.txt"))).data.status).toBe("denied");
      expect((await requests.bridge("write_note", { text: "note" })).data.status).toBe("denied");
      expect(prompter.calls).toHaveLength(before + 5);
    });

    it("清空会话临时授权只清会话读取放行与挂在会话授权目录上的临时写入，不动长期授权目录、项目、其余临时写入与桥接放行，且不写盘", async () => {
      const prompter = new ScriptedPrompter();
      const stateDir = makeTempDir();
      const { hub, baseUrl } = await bootWithUpstream(stateDir, prompter);
      const seeded = await seedGrants(hub, baseUrl, prompter);
      const { requests } = seeded;
      const store = hub.projectStore;
      const diskBefore = readHubState(stateDir);

      // 1 条会话授权目录 + 1 条项目根会话放行
      expect(store.clearSessionDirectoryGrants()).toBe(2);
      expect(readHubState(stateDir)).toBe(diskBefore);

      prompter.enqueue("deny", "deny", "deny");
      const before = prompter.calls.length;
      expect((await requests.list(seeded.sessionDir)).data.status).toBe("denied");
      expect((await requests.list(seeded.projectDir)).data.status).toBe("denied");
      expect(prompter.calls).toHaveLength(before + 2);
      expect((await requests.list(seeded.foreverDir)).data.approval).toBe("cached");
      expect((await requests.bridge("write_note", { text: "note" })).data.text).toBe("note:note");
      expect(store.listProjectsWithStatus().map((p) => p.projectPrompt)).toEqual(["项目专属提示词-保留"]);
      expect(store.listDirectoryGrantsWithStatus().map((grant) => grant.rootPath)).toEqual([seeded.foreverDir]);

      // 挂在已清掉的会话授权目录上的临时写入随会话授权目录一并收回，新写入需要重新确认。
      expect(store.getWriteRemainingMs(seeded.sessionDir)).toBe(0);
      expect((await requests.write(path.join(seeded.sessionDir, "b.txt"))).data.status).toBe("denied");
      expect(prompter.calls).toHaveLength(before + 3);
      // 项目上的临时写入仍显示在项目行上、可以单独收回，不受会话清空影响。
      expect(store.getWriteRemainingMs(seeded.projectDir)).toBe(30 * MINUTE);
      expect((await requests.write(path.join(seeded.projectDir, "b.txt"))).data.approval).toBe("write_30m_cached");
      expect(prompter.calls).toHaveLength(before + 3);
    });

    it("收回临时写入与桥接会话放行只改内存：授权目录、项目与状态文件保持不变", async () => {
      const prompter = new ScriptedPrompter();
      const stateDir = makeTempDir();
      const { hub, baseUrl } = await bootWithUpstream(stateDir, prompter);
      const seeded = await seedGrants(hub, baseUrl, prompter);
      const { requests } = seeded;
      const store = hub.projectStore;
      const diskBefore = readHubState(stateDir);
      const owner = pairingOf(hub, seeded.client.accessToken);

      expect(store.revokeWriteForProject(seeded.project.id)).toBe(true);
      expect(store.getWriteRemainingMs(seeded.projectDir)).toBe(0);
      expect(store.getWriteRemainingMs(seeded.sessionDir)).toBe(30 * MINUTE);
      expect(store.isReadApproved(seeded.projectDir, owner)).toBe(true);

      hub.mcpBridge.clearSessionGrants();
      expect(hub.mcpBridge.getSnapshot().sessionGrantsCount).toBe(0);
      expect(readHubState(stateDir)).toBe(diskBefore);
      expect(store.listDirectoryGrantsWithStatus()).toHaveLength(2);
      expect(store.getSessionProjectReadGrantCount()).toBe(1);

      prompter.enqueue("deny", "deny");
      const before = prompter.calls.length;
      expect((await requests.write(path.join(seeded.projectDir, "b.txt"))).data.status).toBe("denied");
      expect((await requests.bridge("write_note", { text: "note" })).data.status).toBe("denied");
      expect((await requests.list(seeded.projectDir)).data.approval).toBe("cached");
      expect((await requests.list(seeded.sessionDir)).data.approval).toBe("cached");
      expect((await requests.write(path.join(seeded.sessionDir, "b.txt"))).data.approval).toBe("write_30m_cached");
      expect(prompter.calls).toHaveLength(before + 2);
    });

    it("吊销所有访问令牌只清令牌与未兑换的授权码：目录、写入与桥接授权记录原样保留，但旧凭据与新配对都无法沿用", async () => {
      const prompter = new ScriptedPrompter();
      const stateDir = makeTempDir();
      const { hub, baseUrl } = await bootWithUpstream(stateDir, prompter);
      const seeded = await seedGrants(hub, baseUrl, prompter);
      const pending = await obtainCode(baseUrl, hub);
      const store = hub.projectStore;

      hub.authStore.revokeAllTokens();
      expect(hub.getSnapshot(false)).toMatchObject({ tokenCount: 0, refreshTokenCount: 0 });
      expect((await exchangeCode(baseUrl, pending.client, pending.code, pending.verifier)).status).toBe(400);
      expect((await listTools(baseUrl, seeded.client.accessToken)).status).toBe(401);
      expect((await refreshToken(baseUrl, seeded.client, seeded.client.refreshToken)).status).toBe(400);

      // 授权记录本身留在内存里，直到到期、被清空或服务重启。
      expect(store.listDirectoryGrantsWithStatus()).toHaveLength(2);
      expect(store.getWriteRemainingMs(seeded.projectDir)).toBe(30 * MINUTE);
      expect(hub.mcpBridge.getSnapshot().sessionGrantsCount).toBe(1);

      // 旧凭据已不可用；新配对是另一个身份，不继承旧配对的会话级授权。
      const newcomer = caller(baseUrl, (await pair(baseUrl, hub)).accessToken);
      prompter.enqueue("deny", "deny", "deny");
      const before = prompter.calls.length;
      expect((await newcomer.list(seeded.sessionDir)).data.status).toBe("denied");
      expect((await newcomer.write(path.join(seeded.projectDir, "c.txt"))).data.status).toBe("denied");
      expect((await newcomer.bridge("write_note", { text: "note" })).data.status).toBe("denied");
      expect(prompter.calls).toHaveLength(before + 3);
      // 长期授权目录本就面向所有配对，新配对照常免确认。
      expect((await newcomer.list(seeded.foreverDir)).data.approval).toBe("cached");
    });
  });

  describe("服务重启", () => {
    it("服务重启只保留落盘的授权：会话读取放行、临时写入、桥接会话放行与项目上下文清零，长期授权目录、项目、提示词与配置保留", async () => {
      const prompter = new ScriptedPrompter();
      const stateDir = makeTempDir();
      let running = await bootWithUpstream(stateDir, prompter);
      const seeded = await seedGrants(running.hub, running.baseUrl, prompter);
      const loaded = await callTool(running.baseUrl, seeded.client.accessToken, "load_project_context", {
        project: seeded.projectDir,
      });
      const context = String(loaded.data.projectContext);
      running.hub.updateConfig({ approvalTimeoutSeconds: 40, writeGrantMinutes: 7 });
      running.hub.createPairingWindow();

      running = await restartHub(running.hub, stateDir, prompter);
      const { hub, baseUrl } = running;
      // 重启后监听端口可能变化，请求入口要按新的地址重建。
      const requests = caller(baseUrl, seeded.client.accessToken);
      const store = hub.projectStore;

      // 只存在于内存的授权全部清零。
      expect(hub.getSnapshot(false)).toMatchObject({ pairingActive: false, sessionProjectReadGrantCount: 0 });
      expect(hub.mcpBridge.getSnapshot().sessionGrantsCount).toBe(0);
      expect(store.listDirectoryGrantsWithStatus().map((grant) => grant.rootPath)).toEqual([seeded.foreverDir]);
      expect(store.getWriteRemainingMs(seeded.sessionDir)).toBe(0);
      expect(store.getWriteRemainingMs(seeded.projectDir)).toBe(0);

      // 落盘的内容保留：项目、提示词、权限模式、设备配置与原访问令牌。
      expect(store.listProjectsWithStatus().map((p) => [p.id, p.projectPrompt, p.readMode, p.writeMode])).toEqual([
        [seeded.project.id, "项目专属提示词-保留", "ask", "ask"],
      ]);
      expect(hub.getSnapshot(false).config).toMatchObject({ approvalTimeoutSeconds: 40, writeGrantMinutes: 7 });

      // 重启后的请求逐项需要重新确认，等待秒数沿用重启前保存的配置。
      prompter.enqueue("deny", "deny", "deny", "deny");
      const before = prompter.calls.length;
      expect((await requests.list(seeded.sessionDir)).data).toMatchObject({ status: "denied", reason: "deny" });
      expect((await requests.list(seeded.projectDir)).data.status).toBe("denied");
      expect((await requests.write(path.join(seeded.projectDir, "b.txt"))).data.status).toBe("denied");
      expect((await requests.bridge("write_note", { text: "note" })).data.status).toBe("denied");
      expect(prompter.calls).toHaveLength(before + 4);
      expect(prompter.calls[before].timeoutSeconds).toBe(40);
      const staleContext = await requests.bridge("write_note", { text: "note" }, context);
      expect(String(staleContext.data.reason)).toContain("项目上下文无效或已过期");
      expect(prompter.calls).toHaveLength(before + 4);
      expect((await requests.list(seeded.foreverDir)).data.approval).toBe("cached");

      // 重启后新发放的临时写入按重启前保存的时长计。
      prompter.enqueue("allow_write_30m");
      expect((await requests.write(path.join(seeded.projectDir, "b.txt"))).data.approval).toBe("allow_write_30m");
      expect(store.getWriteRemainingMs(seeded.projectDir)).toBe(7 * MINUTE);
    });
  });
});

describe("无界面模式的备用审批窗", () => {
  const request: ApprovalPromptRequest = {
    operationType: "read",
    title: "Gemini Web MCP 读取授权",
    actionLabel: "读取目录",
    targetPath: "C:\\work",
    detail: "读取目录",
    timeoutSeconds: 15,
    allowForever: true,
  };

  // 备用弹窗通过启动 PowerShell 脚本工作；这里用假的脚本进程替代，只保留计时与输出解析逻辑。
  let script = fakeScript();
  vi.doMock("node:child_process", () => ({ spawn: () => script }));

  function fakeScript() {
    const fake = new EventEmitter() as EventEmitter & { stdout: PassThrough; kill: ReturnType<typeof vi.fn> };
    fake.stdout = new PassThrough();
    fake.kill = vi.fn(() => true);
    return fake;
  }

  let createPrompter: () => ApprovalPrompter;

  beforeAll(async () => {
    // 主 describe 已用真实的子进程模块加载过审批窗，这里重置后按替身重新加载。
    vi.resetModules();
    const popup = await import("../src/approval/popup.js");
    createPrompter = () => new popup.WindowsPopupPrompter("unused.ps1");
  });

  beforeEach(() => {
    script = fakeScript();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(() => {
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  async function withPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T>): Promise<T> {
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    try {
      return await fn();
    } finally {
      if (original) {
        Object.defineProperty(process, "platform", original);
      }
    }
  }

  it("弹窗脚本在等待秒数之外又过 3 秒仍未返回时按超时处理，并结束该脚本", () =>
    withPlatform("win32", async () => {
      let settled: ApprovalDecision | undefined;
      const pending = createPrompter()
        .ask(request)
        .then((decision) => {
          settled = decision;
          return decision;
        });

      await vi.advanceTimersByTimeAsync(15 * 1000 + 3 * 1000 - 1);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toBe("timeout");
      expect(script.kill).toHaveBeenCalledTimes(1);
    }));

  it("弹窗脚本在倒计时内返回决定时采用该决定，并撤掉兜底计时", () =>
    withPlatform("win32", async () => {
      const pending = createPrompter().ask(request);
      await vi.advanceTimersByTimeAsync(0);
      script.stdout.write('{"decision":"allow_session"}\n');
      script.emit("exit", 0);

      expect(await pending).toBe("allow_session");
      expect(vi.getTimerCount()).toBe(0);
      expect(script.kill).not.toHaveBeenCalled();
    }));

  it("弹窗脚本输出无法识别、返回越权选项或无法启动时返回 prompt_error（不伪装成人工拒绝）", () =>
    withPlatform("win32", async () => {
      const garbled = createPrompter().ask(request);
      await vi.advanceTimersByTimeAsync(0);
      script.stdout.write("脚本内部错误\n");
      script.emit("exit", 1);
      expect(await garbled).toBe("prompt_error");

      const unoffered = createPrompter().ask(request);
      await vi.advanceTimersByTimeAsync(0);
      script.stdout.write('{"decision":"allow_write_30m"}\n');
      script.emit("exit", 0);
      expect(await unoffered).toBe("prompt_error");

      const failed = createPrompter().ask(request);
      await vi.advanceTimersByTimeAsync(0);
      script.emit("error", new Error("spawn failed"));
      expect(await failed).toBe("prompt_error");
    }));

  it("非 Windows 系统没有备用弹窗，返回 prompt_error 按拒绝处理", () =>
    withPlatform("linux", async () => {
      expect(await createPrompter().ask(request)).toBe("prompt_error");
    }));
});
