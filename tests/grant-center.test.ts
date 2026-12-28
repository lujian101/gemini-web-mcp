import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  ApprovalDecision,
  ApprovalPromptRequest,
  ApprovalPrompter,
} from "../src/approval/popup.js";
import { HubService } from "../src/core/hub-service.js";
import { McpBridgeManager } from "../src/core/mcp-bridge.js";
import { ProjectStore } from "../src/core/projects.js";

class ScriptedPrompter implements ApprovalPrompter {
  public calls: ApprovalPromptRequest[] = [];
  private queue: ApprovalDecision[] = [];

  enqueue(...decisions: ApprovalDecision[]): void {
    this.queue.push(...decisions);
  }

  async ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    this.calls.push(request);
    return this.queue.shift() ?? "deny";
  }
}

interface PairedClient {
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken: string;
}

const REDIRECT_URI = "https://oauth-redirect.googleusercontent.com/r/test";
const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 24, 0, 0, 0);

function makePkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
  return { verifier, challenge };
}

async function pair(baseUrl: string, hub: HubService): Promise<PairedClient> {
  const pairing = hub.createPairingWindow();
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Gemini Web",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "client_secret_post",
    }),
  });
  const regJson = (await regRes.json()) as { client_id: string; client_secret: string };
  const { verifier, challenge } = makePkce();
  const authUrl = new URL(`${baseUrl}/oauth/authorize`);
  authUrl.searchParams.set("client_id", regJson.client_id);
  authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", "mcp.tools offline_access");
  const page = await (await fetch(authUrl)).text();
  const requestId = page.match(/name="request_id" value="([^"]+)"/)![1];
  const submit = await fetch(`${baseUrl}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ request_id: requestId, pairing_code: pairing.code }),
    redirect: "manual",
  });
  const code = new URL(submit.headers.get("location")!).searchParams.get("code")!;
  const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: regJson.client_id,
      client_secret: regJson.client_secret,
      redirect_uri: REDIRECT_URI,
    }),
  });
  const tokenJson = (await tokenRes.json()) as { access_token: string; refresh_token: string };
  return {
    clientId: regJson.client_id,
    clientSecret: regJson.client_secret,
    accessToken: tokenJson.access_token,
    refreshToken: tokenJson.refresh_token,
  };
}

function pairingOf(hub: HubService, accessToken: string): string {
  const verdict = hub.authStore.verifyAccessToken(accessToken);
  if (!verdict.ok) throw new Error(`访问令牌不可用：${verdict.reason}`);
  return verdict.record.pairingId!;
}

async function callTool(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {}
) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = (await res.json()) as {
    result: { isError?: boolean; content: Array<{ text?: string }> };
  };
  const text = body.result?.content?.[0]?.text ?? "{}";
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = { text };
  }
  return {
    status: res.status,
    isError: Boolean(body.result?.isError),
    data,
  };
}

describe("查看并撤销目录写入与桥接授权", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];
  const httpServers: Server[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-hub-grant-center-"));
    tempDirs.push(dir);
    return dir;
  }

  function readHubState(stateDir: string): string {
    return fs.readFileSync(path.join(stateDir, "hub-state.json"), "utf8");
  }

  async function bootHub(
    stateDir: string,
    prompter: ApprovalPrompter
  ): Promise<{ hub: HubService; baseUrl: string }> {
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter,
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    return { hub, baseUrl: `http://127.0.0.1:${await hub.start()}` };
  }

  async function restartHub(
    hub: HubService,
    stateDir: string,
    prompter: ApprovalPrompter
  ): Promise<{ hub: HubService; baseUrl: string }> {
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
      const server = new McpServer({ name: "grant-fixture", version: "1.0.0" });
      server.registerTool(
        "write_note",
        { description: "写入记录", inputSchema: { text: z.string() } },
        async ({ text }) => ({ content: [{ type: "text", text: `note:${text}` }] })
      );
      server.registerTool(
        "erase_note",
        { description: "清除记录", inputSchema: {} },
        async () => ({ content: [{ type: "text", text: "note-erased" }] })
      );
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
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

  async function bootWithUpstream(stateDir: string, prompter: ApprovalPrompter) {
    const running = await bootHub(stateDir, prompter);
    const upstream = await startUpstream();
    running.hub.mcpBridge.addServer({
      id: "upstream",
      name: "Grant upstream",
      transport: "streamable-http",
      url: upstream.url,
      approvalPolicy: "ask",
    });
    await running.hub.mcpBridge.setServerEnabled("upstream", true);
    return { ...running, upstream };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
  });

  afterEach(async () => {
    for (const hub of hubs.splice(0)) await hub.close();
    for (const server of httpServers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  it("列出临时写入的实际锚定位置、配对与到期时刻，并按配对单独收回", () => {
    const store = new ProjectStore(makeTempDir());
    const foreverDir = makeTempDir();
    const orphanDir = makeTempDir();
    const projectDir = makeTempDir();
    const project = store.addProject(projectDir);
    store.grantDirectoryRead(foreverDir, "forever");
    store.grantWrite30m(foreverDir, 30, "pairing-1");
    store.grantWrite30m(foreverDir, 15, "pairing-2");
    store.grantWrite30m(orphanDir, 30, "pairing-1");
    store.grantWrite30m(projectDir, 20, "pairing-2");

    const listed = store.listTimedWriteGrants();
    expect(listed).toHaveLength(4);
    const find = (rootPath: string, pairingId: string) =>
      listed.find((g) => g.rootPath === rootPath && g.pairingId === pairingId)!;
    expect(find(foreverDir, "pairing-1")).toMatchObject({
      anchorKind: "directory",
      anchorId: store.listDirectoryGrantsWithStatus()[0].id,
      minutes: 30,
      expiresAt: START + 30 * MINUTE,
      remainingMs: 30 * MINUTE,
      blocked: false,
    });
    expect(find(foreverDir, "pairing-2")).toMatchObject({
      anchorKind: "directory",
      minutes: 15,
      expiresAt: START + 15 * MINUTE,
    });
    expect(find(orphanDir, "pairing-1")).toMatchObject({
      anchorKind: "path",
      anchorName: "普通路径",
      expiresAt: START + 30 * MINUTE,
    });
    expect(find(projectDir, "pairing-2")).toMatchObject({
      anchorKind: "project",
      anchorId: project.id,
      anchorName: project.name,
      expiresAt: START + 20 * MINUTE,
    });

    // 只收回 pairing-1 的写入，pairing-2 与项目上的写入保持有效。
    expect(store.revokeTimedWriteGrant(foreverDir, "pairing-1")).toBe(true);
    expect(store.getWriteRemainingMs(foreverDir, "pairing-1")).toBe(0);
    expect(store.getWriteRemainingMs(foreverDir, "pairing-2")).toBe(15 * MINUTE);
    expect(store.revokeTimedWriteGrant(orphanDir, "pairing-1")).toBe(true);
    expect(store.revokeTimedWriteGrant(orphanDir, "pairing-1")).toBe(false);
    expect(store.listTimedWriteGrants().map((g) => [path.basename(g.rootPath), g.pairingId])).toEqual([
      [path.basename(foreverDir), "pairing-2"],
      [path.basename(projectDir), "pairing-2"],
    ]);
  });

  it("会话授权目录只按自己的配对展示并收回临时写入，不牵连同路径其他配对", () => {
    const store = new ProjectStore(makeTempDir());
    const dir = makeTempDir();
    const g1 = store.grantDirectoryRead(dir, "session", "pairing-1").grant!;
    const g2 = store.grantDirectoryRead(dir, "session", "pairing-2").grant!;
    store.grantWrite30m(dir, 30, "pairing-1");
    store.grantWrite30m(dir, 30, "pairing-2");

    const status = store.listDirectoryGrantsWithStatus();
    expect(status.find((g) => g.id === g1.id)!.writeRemainingMs).toBe(30 * MINUTE);
    expect(status.find((g) => g.id === g2.id)!.writeRemainingMs).toBe(30 * MINUTE);

    expect(store.revokeDirectoryGrant(g1.id)).toBe(true);
    expect(store.isReadApproved(dir, "pairing-1")).toBe(false);
    expect(store.isReadApproved(dir, "pairing-2")).toBe(true);
    expect(store.getWriteRemainingMs(dir, "pairing-1")).toBe(0);
    expect(store.getWriteRemainingMs(dir, "pairing-2")).toBe(30 * MINUTE);

    // 按授权目录行收回写入同样只作用于该行的配对。
    expect(store.revokeWriteForDirectoryGrant(g2.id)).toBe(true);
    expect(store.getWriteRemainingMs(dir, "pairing-2")).toBe(0);
    expect(store.listTimedWriteGrants()).toEqual([]);
  });

  it("清空会话临时授权同时收回挂在会话授权目录上的临时写入，且不动项目、提示词与长期授权", () => {
    const stateDir = makeTempDir();
    const store = new ProjectStore(stateDir);
    const sessionDir = makeTempDir();
    const foreverDir = makeTempDir();
    const projectDir = makeTempDir();
    const project = store.addProject(projectDir);
    store.updateProject(project.id, { readMode: "ask", projectPrompt: "保留项目提示词" });
    store.grantDirectoryRead(sessionDir, "session", "pairing-1");
    store.grantDirectoryRead(foreverDir, "forever");
    store.grantWrite30m(sessionDir, 30, "pairing-1");
    store.grantWrite30m(foreverDir, 30, "pairing-1");
    store.grantWrite30m(projectDir, 30, "pairing-1");
    store.grantDirectoryRead(projectDir, "session", "pairing-1");
    const diskBefore = readHubState(stateDir);

    // 1 条会话授权目录 + 1 条项目根会话放行
    expect(store.clearSessionDirectoryGrants()).toBe(2);
    expect(readHubState(stateDir)).toBe(diskBefore);
    expect(store.getWriteRemainingMs(sessionDir, "pairing-1")).toBe(0);
    expect(store.getWriteRemainingMs(foreverDir, "pairing-1")).toBe(30 * MINUTE);
    expect(store.getWriteRemainingMs(projectDir, "pairing-1")).toBe(30 * MINUTE);
    expect(store.listTimedWriteGrants()).toHaveLength(2);
    expect(store.listProjectsWithStatus().map((p) => [p.name, p.projectPrompt, p.readMode])).toEqual([
      [project.name, "保留项目提示词", "ask"],
    ]);
    expect(store.listDirectoryGrantsWithStatus().map((g) => g.scope)).toEqual(["forever"]);
  });

  it("清空会话授权目录只收回该会话配对挂在其上的写入，同目录其他配对的无锚定写入保留", () => {
    const store = new ProjectStore(makeTempDir());
    const dir = makeTempDir();
    store.grantDirectoryRead(dir, "session", "pairing-1");
    store.grantWrite30m(dir, 30, "pairing-1");
    // 另一配对没有该目录的读取授权，写入成功时只能锚定回目录路径本身。
    store.grantWrite30m(dir, 30, "pairing-3");
    expect(store.listTimedWriteGrants().map((g) => [g.pairingId, g.anchorKind]).sort()).toEqual([
      ["pairing-1", "directory"],
      ["pairing-3", "path"],
    ]);

    expect(store.clearSessionDirectoryGrants()).toBe(1);
    expect(store.getWriteRemainingMs(dir, "pairing-1")).toBe(0);
    expect(store.getWriteRemainingMs(dir, "pairing-3")).toBe(30 * MINUTE);
    expect(store.listTimedWriteGrants()).toEqual([
      expect.objectContaining({ pairingId: "pairing-3", anchorKind: "path" }),
    ]);
  });

  it("目录授权行只展示直接锚定在该目录上的写入，不借用祖先写入也不出现无法收回的按钮", () => {
    const store = new ProjectStore(makeTempDir());
    const parent = makeTempDir();
    const child = path.join(parent, "child");
    fs.mkdirSync(child);
    store.grantDirectoryRead(parent, "forever");
    store.grantDirectoryRead(child, "session", "pairing-1");
    store.grantWrite30m(parent, 30, "pairing-1");

    const status = store.listDirectoryGrantsWithStatus();
    const parentRow = status.find((g) => g.rootPath === parent)!;
    const childRow = status.find((g) => g.rootPath === child)!;
    expect(parentRow.writeRemainingMs).toBe(30 * MINUTE);
    expect(childRow.writeRemainingMs).toBe(0);
    // 子目录行没有直接锚定的写入，按行收回不应误报成功或删除祖先写入。
    expect(store.revokeWriteForDirectoryGrant(childRow.id)).toBe(false);
    expect(store.getWriteRemainingMs(parent, "pairing-1")).toBe(30 * MINUTE);
  });

  it("清空会话授权目录也收回先于该会话目录发放、落在其子树内的同配对写入", () => {
    const store = new ProjectStore(makeTempDir());
    const root = makeTempDir();
    const child = path.join(root, "sub");
    fs.mkdirSync(child);
    store.grantWrite30m(child, 30, "pairing-1");
    store.grantWrite30m(child, 30, "pairing-2");
    store.grantDirectoryRead(root, "session", "pairing-1");
    expect(
      store.listTimedWriteGrants().find((g) => g.pairingId === "pairing-1")?.anchorKind
    ).toBe("path");

    expect(store.clearSessionDirectoryGrants()).toBe(1);
    expect(store.getWriteRemainingMs(child, "pairing-1")).toBe(0);
    expect(store.getWriteRemainingMs(child, "pairing-2")).toBe(30 * MINUTE);
    expect(store.listTimedWriteGrants().map((g) => g.pairingId)).toEqual(["pairing-2"]);
  });

  it("按项目和配对列出并单独收回 ask 项目根的会话读取放行", () => {
    const store = new ProjectStore(makeTempDir());
    const projectDir = makeTempDir();
    const project = store.addProject(projectDir);
    store.updateProject(project.id, { readMode: "ask" });
    store.grantDirectoryRead(projectDir, "session", "pairing-1");
    store.grantDirectoryRead(projectDir, "session", "pairing-2");

    expect(store.listProjectSessionReadGrants()).toEqual([
      { projectId: project.id, projectName: project.name, rootPath: project.rootPath, pairingId: "pairing-1" },
      { projectId: project.id, projectName: project.name, rootPath: project.rootPath, pairingId: "pairing-2" },
    ]);
    expect(store.revokeProjectSessionReadGrant(project.id, "pairing-1")).toBe(true);
    expect(store.revokeProjectSessionReadGrant(project.id, "pairing-1")).toBe(false);
    expect(store.isReadApproved(projectDir, "pairing-1")).toBe(false);
    expect(store.isReadApproved(projectDir, "pairing-2")).toBe(true);
    expect(store.listProjectSessionReadGrants().map((g) => g.pairingId)).toEqual(["pairing-2"]);
  });

  it("桥接会话放行按服务、工具、配对与项目作用域列明细并逐条收回", async () => {
    const manager = new McpBridgeManager({ stateDir: makeTempDir() });
    manager.addServer({
      id: "svc",
      name: "本地服务",
      transport: "stdio",
      command: "node",
      args: ["svc.js"],
      enabled: false,
    });
    manager.grantToolSessionApproval("svc", "write_note", "pairing-1");
    manager.grantToolSessionApproval("svc", "write_note", "pairing-2");
    manager.grantToolSessionApproval("svc", "erase_note", "pairing-1");
    manager.grantToolSessionApproval(
      "svc",
      "write_note",
      JSON.stringify(["pairing-1", "project-9"])
    );

    const snapshot = manager.getSnapshot();
    expect(snapshot.sessionGrantsCount).toBe(4);
    // 兼容旧视图：按服务与工具去重。
    expect(snapshot.sessionGrants).toEqual([
      { serverId: "svc", toolName: "write_note" },
      { serverId: "svc", toolName: "erase_note" },
    ]);
    expect(snapshot.sessionGrantDetails).toHaveLength(4);
    expect(
      snapshot.sessionGrantDetails.find((g) => g.pairingId === "pairing-1" && g.projectId === "project-9")
    ).toMatchObject({
      serverId: "svc",
      serverName: "本地服务",
      toolName: "write_note",
      ownerKey: JSON.stringify(["pairing-1", "project-9"]),
    });

    // 只收回全局 write_note 的 pairing-1：pairing-2、erase_note 与项目作用域放行仍保留。
    expect(manager.revokeToolSessionGrant("svc", "write_note", "pairing-1")).toBe(true);
    expect(manager.revokeToolSessionGrant("svc", "write_note", "pairing-1")).toBe(false);
    expect(manager.isToolSessionApproved("svc", "write_note", "pairing-1")).toBe(false);
    expect(manager.isToolSessionApproved("svc", "write_note", "pairing-2")).toBe(true);
    expect(manager.isToolSessionApproved("svc", "erase_note", "pairing-1")).toBe(true);
    expect(
      manager.isToolSessionApproved(
        "svc",
        "write_note",
        JSON.stringify(["pairing-1", "project-9"])
      )
    ).toBe(true);
    expect(manager.getSnapshot().sessionGrantsCount).toBe(3);
    await manager.closeAll();
  });

  it("撤销会话读取后仍被更上层长期授权放行时，新请求与活动记录说明来源", async () => {
    const prompter = new ScriptedPrompter();
    const { hub, baseUrl } = await bootHub(makeTempDir(), prompter);
    const parentDir = makeTempDir();
    const childDir = path.join(parentDir, "child");
    fs.mkdirSync(childDir);
    const client = await pair(baseUrl, hub);
    const owner = pairingOf(hub, client.accessToken);
    hub.projectStore.grantDirectoryRead(parentDir, "forever");
    const sessionGrant = hub.projectStore.grantDirectoryRead(childDir, "session", owner).grant!;

    const list = () =>
      callTool(baseUrl, client.accessToken, "list_directory", { directory: childDir });
    expect((await list()).data.approval).toBe("cached");
    expect(hub.getSnapshot(false).directoryGrants.map((g) => [g.scope, g.pairingId])).toEqual([
      ["forever", null],
      ["session", owner],
    ]);

    expect(hub.projectStore.revokeDirectoryGrant(sessionGrant.id)).toBe(true);
    expect(hub.getSnapshot(false).directoryGrants.map((g) => g.scope)).toEqual(["forever"]);
    // 撤销后仍由父目录长期授权放行：新请求成功，并留下可解释来源的判定记录。
    const after = await list();
    expect(after.data.approval).toBe("cached");
    const latest = hub.projectStore.getActivityLog()[0];
    expect(latest).toMatchObject({
      tool: "list_directory",
      status: "allowed",
      approvalSource: "directory_read_forever",
      decision: {
        verdict: "allowed",
        effect: { kind: "standing", subject: hub.projectStore.listDirectoryGrantsWithStatus()[0].rootPath, anchor: "directory" },
      },
    });
    expect(prompter.calls).toHaveLength(0);
  });

  it("快照分开展示项目策略、普通目录、配对会话读取、临时写入与桥接放行，重启后只保留落盘内容", async () => {
    const prompter = new ScriptedPrompter();
    const stateDir = makeTempDir();
    const foreverDir = makeTempDir();
    const sessionDir = makeTempDir();
    const orphanDir = makeTempDir();
    const projectDir = makeTempDir();
    let running = await bootHub(stateDir, prompter);
    let { hub, baseUrl } = running;
    hub.mcpBridge.addServer({
      id: "svc",
      name: "Svc",
      transport: "stdio",
      command: "node",
      args: ["svc.js"],
      enabled: false,
    });
    const project = hub.projectStore.addProject(projectDir);
    hub.projectStore.updateProject(project.id, {
      readMode: "ask",
      writeMode: "ask",
      commandMode: "ask",
      projectPrompt: "项目提示词",
    });
    const client = await pair(baseUrl, hub);
    const owner = pairingOf(hub, client.accessToken);
    hub.projectStore.grantDirectoryRead(foreverDir, "forever");
    hub.projectStore.grantDirectoryRead(sessionDir, "session", owner);
    hub.projectStore.grantDirectoryRead(projectDir, "session", owner);
    hub.projectStore.grantWrite30m(sessionDir, 30, owner);
    hub.projectStore.grantWrite30m(orphanDir, 30, owner);
    hub.mcpBridge.grantToolSessionApproval("svc", "write_note", owner);

    const before = hub.getSnapshot(false);
    expect(before.projects[0]).toMatchObject({
      name: project.name,
      projectPrompt: "项目提示词",
      readMode: "ask",
      writeMode: "ask",
      commandMode: "ask",
    });
    expect(before.directoryGrants.map((g) => [g.scope, g.pairingId])).toEqual([
      ["forever", null],
      ["session", owner],
    ]);
    expect(before.projectSessionReadGrants).toEqual([
      { projectId: project.id, projectName: project.name, rootPath: project.rootPath, pairingId: owner },
    ]);
    expect(before.timedWriteGrants).toHaveLength(2);
    const writeByRoot = new Map(before.timedWriteGrants.map((g) => [g.rootPath, g]));
    expect(writeByRoot.get(sessionDir)).toMatchObject({ pairingId: owner, anchorKind: "directory" });
    expect(writeByRoot.get(orphanDir)).toMatchObject({ pairingId: owner, anchorKind: "path" });
    expect(before.timedWriteGrants.every((g) => g.remainingMs === 30 * MINUTE && g.expiresAt === START + 30 * MINUTE)).toBe(true);
    expect(before.mcpBridges.sessionGrantsCount).toBe(1);
    expect(before.mcpBridges.sessionGrantDetails).toEqual([
      { serverId: "svc", serverName: "Svc", toolName: "write_note", ownerKey: owner, pairingId: owner },
    ]);

    // 重启后内存授权清零，项目策略、提示词与长期授权目录保留且显示一致。
    ({ hub, baseUrl } = await restartHub(hub, stateDir, prompter));
    const after = hub.getSnapshot(false);
    expect(after.directoryGrants.map((g) => g.scope)).toEqual(["forever"]);
    expect(after.directoryGrants[0].writeRemainingMs).toBe(0);
    expect(after.projectSessionReadGrants).toEqual([]);
    expect(after.sessionProjectReadGrantCount).toBe(0);
    expect(after.timedWriteGrants).toEqual([]);
    expect(after.mcpBridges.sessionGrantsCount).toBe(0);
    expect(after.mcpBridges.sessionGrantDetails).toEqual([]);
    expect(after.projects[0]).toMatchObject({
      id: project.id,
      projectPrompt: "项目提示词",
      writeMode: "ask",
    });
    expect((await callTool(baseUrl, client.accessToken, "list_directory", { directory: foreverDir })).data.approval).toBe("cached");
    prompter.enqueue("deny", "deny", "deny");
    expect((await callTool(baseUrl, client.accessToken, "list_directory", { directory: sessionDir })).data.status).toBe("denied");
    expect((await callTool(baseUrl, client.accessToken, "write_file", { file: path.join(sessionDir, "a.txt"), content: "a" })).data.status).toBe("denied");
    expect((await callTool(baseUrl, client.accessToken, "list_directory", { directory: projectDir })).data.status).toBe("denied");
  });

  it("清空所有普通目录授权保留项目与提示词，并清空写入和桥接会话放行", () => {
    const stateDir = makeTempDir();
    const store = new ProjectStore(stateDir);
    const projectDir = makeTempDir();
    const foreverDir = makeTempDir();
    const sessionDir = makeTempDir();
    const project = store.addProject(projectDir);
    store.updateProject(project.id, { projectPrompt: "保留提示词", readMode: "ask" });
    store.grantDirectoryRead(foreverDir, "forever");
    store.grantDirectoryRead(sessionDir, "session", "pairing-1");
    store.grantDirectoryRead(projectDir, "session", "pairing-1");
    store.grantWrite30m(sessionDir, 30, "pairing-1");
    store.grantWrite30m(projectDir, 30, "pairing-1");

    store.clearAllDirectoryGrants();
    expect(store.listDirectoryGrantsWithStatus()).toEqual([]);
    expect(store.listProjectSessionReadGrants()).toEqual([]);
    expect(store.listTimedWriteGrants()).toEqual([]);
    expect(store.listProjectsWithStatus().map((p) => [p.name, p.projectPrompt, p.readMode])).toEqual([
      [project.name, "保留提示词", "ask"],
    ]);
    const persisted = JSON.parse(readHubState(stateDir)) as {
      directoryGrants: unknown[];
      projects: Array<{ projectPrompt: string }>;
    };
    expect(persisted.directoryGrants).toEqual([]);
    expect(persisted.projects.map((p) => p.projectPrompt)).toEqual(["保留提示词"]);
  });

  it("桥接会话放行撤销后只影响指定配对与工具，新请求需要重新确认", async () => {
    const prompter = new ScriptedPrompter();
    const { hub, baseUrl, upstream } = await bootWithUpstream(makeTempDir(), prompter);
    const first = await pair(baseUrl, hub);
    const second = await pair(baseUrl, hub);
    const firstOwner = pairingOf(hub, first.accessToken);
    const bridged = (token: string, tool: string, args: Record<string, unknown> = {}) =>
      callTool(baseUrl, token, "call_bridged_tool", {
        server: "upstream",
        tool,
        arguments: args,
      });

    prompter.enqueue("allow_session");
    expect((await bridged(first.accessToken, "write_note", { text: "a" })).data.text).toBe("note:a");
    prompter.enqueue("allow_session");
    expect((await bridged(first.accessToken, "erase_note")).data.text).toBe("note-erased");
    prompter.enqueue("allow_session");
    expect((await bridged(second.accessToken, "write_note", { text: "b" })).data.text).toBe("note:b");
    const firstDetails = hub
      .getSnapshot(false)
      .mcpBridges.sessionGrantDetails.map((g) => [g.toolName, g.pairingId])
      .sort();
    expect(firstDetails).toEqual(
      [
        ["erase_note", firstOwner],
        ["write_note", firstOwner],
        ["write_note", pairingOf(hub, second.accessToken)],
      ].sort()
    );

    expect(
      hub.mcpBridge.revokeToolSessionGrant("upstream", "write_note", firstOwner)
    ).toBe(true);
    prompter.enqueue("deny");
    expect((await bridged(first.accessToken, "write_note", { text: "c" })).data.status).toBe("denied");
    expect((await bridged(first.accessToken, "erase_note")).data.text).toBe("note-erased");
    expect((await bridged(second.accessToken, "write_note", { text: "d" })).data.text).toBe("note:d");
    expect(upstream.calls.filter((name) => name === "write_note")).toHaveLength(3);
    expect(hub.getSnapshot(false).mcpBridges.sessionGrantDetails).toHaveLength(2);
  });
});
