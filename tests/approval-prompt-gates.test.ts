import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import { resolveCanonicalPath } from "../src/approval/store.js";
import { explainActivity } from "../renderer/src/activityExplanation.js";
import type { ActivityEntry } from "../renderer/src/types.js";
import type {
  ApprovalDecision,
  ApprovalPromptRequest,
  ApprovalPrompter,
} from "../src/approval/popup.js";

const tempDirs: string[] = [];
const hubs: HubService[] = [];
const httpServers: import("node:http").Server[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-prompt-test-"));
  tempDirs.push(dir);
  return resolveCanonicalPath(dir);
}

afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.close();
  for (const server of httpServers.splice(0)) {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

class ScriptedPrompter implements ApprovalPrompter {
  readonly calls: ApprovalPromptRequest[] = [];
  private readonly queue: Array<
    ApprovalDecision | ((req: ApprovalPromptRequest) => ApprovalDecision)
  >;

  constructor(
    decisions: Array<ApprovalDecision | ((req: ApprovalPromptRequest) => ApprovalDecision)>
  ) {
    this.queue = [...decisions];
  }

  async ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    this.calls.push(request);
    const next = this.queue.shift() ?? "deny";
    return typeof next === "function" ? next(request) : next;
  }
}

async function completeOAuthFlow(baseUrl: string, pairingCode: string): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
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
  const authUrl = new URL(`${baseUrl}/oauth/authorize`);
  authUrl.searchParams.set("client_id", regJson.client_id);
  authUrl.searchParams.set("redirect_uri", "https://oauth-redirect.googleusercontent.com/r/test");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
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

async function callTool(
  baseUrl: string,
  token: string,
  id: number,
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
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text: string }> };
  };
  const text = body.result?.content?.[0]?.text ?? "";
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Non-JSON SDK rejection
  }
  return { isError: body.result?.isError === true, data };
}

async function startHub(
  prompter: ApprovalPrompter,
  configure?: (hub: HubService) => void
): Promise<{ hub: HubService; baseUrl: string; token: string }> {
  const stateDir = makeTempDir();
  const hub = new HubService({
    port: 0,
    stateDir,
    publicBaseUrl: null,
    systemLocale: "zh-CN",
    prompter,
    defaultGlobalRoot: path.join(stateDir, "empty-skills"),
    mcpBridgeOptions: { discoveryHomeDir: stateDir, discoveryAppDataDir: stateDir },
    log: () => undefined,
  });
  hubs.push(hub);
  configure?.(hub);
  const port = await hub.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
  return { hub, baseUrl, token };
}

const lastEntryFor = (hub: HubService, tool: string): ActivityEntry =>
  hub.projectStore.getActivityLog().find((item) => item.tool === tool)!;

async function startTinyUpstream(): Promise<{ url: string; calls: string[] }> {
  const { default: express } = await import("express");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { StreamableHTTPServerTransport } = await import(
    "@modelcontextprotocol/sdk/server/streamableHttp.js"
  );
  const { z } = await import("zod");

  const calls: string[] = [];
  const app = express();
  app.use(express.json());
  app.post("/mcp", async (req, res) => {
    if (req.body.method === "tools/call") calls.push(String(req.body.params?.name));
    const server = new McpServer({ name: "prompt-upstream", version: "1.0.0" });
    server.registerTool(
      "write_note",
      { description: "写一条上游记录", inputSchema: { text: z.string() } },
      async ({ text }) => ({ content: [{ type: "text", text: `note:${text}` }] })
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
  const httpServer = await new Promise<import("node:http").Server>((resolve) => {
    const created = app.listen(0, "127.0.0.1", () => resolve(created));
  });
  httpServers.push(httpServer);
  return {
    url: `http://127.0.0.1:${(httpServer.address() as { port: number }).port}/mcp`,
    calls,
  };
}

describe("MCP 审批门禁传入浮窗的说明、选项收敛与记录一致性", () => {
  it("命令不继承已授予的文件限时写入许可；越权返回 allow_session 按拒绝处理且不执行、记录一致", async () => {
    const projectRoot = makeTempDir();
    const prompter = new ScriptedPrompter(["allow_write_30m", "allow_session" as ApprovalDecision]);
    const { hub, baseUrl, token } = await startHub(prompter, (h) => {
      h.configStore.update({ writeGrantMinutes: 40, approvalTimeoutSeconds: 18 });
      const project = h.projectStore.addProject(projectRoot);
      h.projectStore.updateProject(project.id, { readMode: "ask", writeMode: "ask" });
    });

    const written = await callTool(baseUrl, token, 1, "write_file", {
      file: path.join(projectRoot, "src", "a.txt"),
      content: "hello\n",
    });
    expect(written.data.status).toBe("ok");
    expect(prompter.calls[0]).toMatchObject({
      operationType: "write",
      toolName: "write_file",
      writeGrantMinutes: 40,
      grantRootPath: projectRoot,
      parentDir: path.join(projectRoot, "src"),
    });
    expect(prompter.calls[0].askReason).toBeTruthy();

    const ran = await callTool(baseUrl, token, 2, "run_command", {
      cwd: projectRoot,
      command: "echo should-not-run > marker.txt",
    });
    expect(ran.data.status).toBe("denied");
    expect(fs.existsSync(path.join(projectRoot, "marker.txt"))).toBe(false);

    const cmdPrompt = prompter.calls[1];
    expect(cmdPrompt).toMatchObject({
      operationType: "command",
      toolName: "run_command",
      projectName: expect.any(String),
    });
    expect(cmdPrompt.askReason).toContain("命令");

    const entry = lastEntryFor(hub, "run_command");
    expect(entry.status).toBe("denied");
    expect(entry.approvalSource).toBe("prompt_error");
    expect(entry.execution).toBe("not_run");
    expect(entry.projectName).toBe(cmdPrompt.projectName);
    expect(entry.decision?.verdict).toBe("denied");
    expect(entry.decision?.prompt?.timeoutSeconds).toBe(18);
    expect(entry.decision?.prompt?.reason).toBe(cmdPrompt.askReason);
    expect(entry.decision?.prompt?.origin).toContain("run_command");
    expect(entry.decision?.prompt?.options?.map((o) => o.id)).toEqual(["allow_once", "deny"]);
    if (cmdPrompt.pairingTag) {
      expect(JSON.stringify(entry.decision)).not.toContain(cmdPrompt.pairingTag);
    }
    expect(explainActivity(entry).headline).toBe("未获有效审批决定");
  });

  it("写入拒绝与超时不创建文件和父目录、不签发限时授权，记录的快照选项与当时浮窗一致", async () => {
    const projectRoot = makeTempDir();
    const prompter = new ScriptedPrompter(["deny", "timeout"]);
    const { hub, baseUrl, token } = await startHub(prompter, (h) => {
      h.configStore.update({ writeGrantMinutes: 25, approvalTimeoutSeconds: 20 });
      const project = h.projectStore.addProject(projectRoot);
      h.projectStore.updateProject(project.id, { readMode: "ask", writeMode: "ask" });
    });
    const targetFile = path.join(projectRoot, "newdir", "deep", "note.txt");

    const denied = await callTool(baseUrl, token, 1, "write_file", {
      file: targetFile,
      content: "nope",
    });
    expect(denied.data.status).toBe("denied");
    expect(fs.existsSync(path.join(projectRoot, "newdir"))).toBe(false);
    expect(hub.projectStore.getWriteRemainingMs(projectRoot)).toBe(0);

    const promptReq = prompter.calls[0];
    expect(promptReq).toMatchObject({
      writeGrantMinutes: 25,
      grantRootPath: projectRoot,
      parentDir: path.join(projectRoot, "newdir", "deep"),
    });
    const entry1 = lastEntryFor(hub, "write_file");
    expect(entry1).toMatchObject({ status: "denied", approvalSource: "deny", execution: "not_run" });
    expect(entry1.decision?.prompt?.timeoutSeconds).toBe(20);
    expect(entry1.decision?.prompt?.reason).toBe(promptReq.askReason);
    expect(entry1.decision?.prompt?.options?.map((o) => o.label)).toContain("允许 25 分钟免确认写入");
    expect(entry1.decision?.prompt?.options?.map((o) => o.id)).toEqual([
      "allow_once",
      "allow_write_30m",
      "deny",
    ]);

    const timedOut = await callTool(baseUrl, token, 2, "write_file", {
      file: targetFile,
      content: "nope",
    });
    expect(timedOut.data.status).toBe("denied");
    expect(fs.existsSync(targetFile)).toBe(false);
    expect(hub.projectStore.getWriteRemainingMs(projectRoot)).toBe(0);
    const entry2 = lastEntryFor(hub, "write_file");
    expect(entry2).toMatchObject({ status: "denied", approvalSource: "timeout", execution: "not_run" });
    expect(explainActivity(entry2).headline).toBe("超时拒绝");
  });

  it("限时写入锚定到上级已有普通授权目录时，弹窗说明的锚定根与签发的授权根一致", async () => {
    const grantedRoot = makeTempDir();
    const prompter = new ScriptedPrompter(["allow_write_30m"]);
    const { hub, baseUrl, token } = await startHub(prompter, (h) => {
      h.configStore.update({ writeGrantMinutes: 35 });
      h.projectStore.addDirectoryGrant(grantedRoot);
    });
    const targetFile = path.join(grantedRoot, "sub", "inside.txt");

    const res = await callTool(baseUrl, token, 1, "write_file", {
      file: targetFile,
      content: "ok\n",
    });
    expect(res.data.status).toBe("ok");
    expect(prompter.calls[0].grantRootPath).toBe(grantedRoot);
    expect(prompter.calls[0].parentDir).toBe(path.join(grantedRoot, "sub"));

    const entry = lastEntryFor(hub, "write_file");
    expect(entry.decision?.issued).toMatchObject({
      kind: "timed",
      subject: grantedRoot,
      minutes: 35,
    });
  });

  it("写入收到未提供的 allow_session 不放行也不留授权；项目内读取弹窗与记录都带上项目名", async () => {
    const projectRoot = makeTempDir();
    fs.writeFileSync(path.join(projectRoot, "secret.txt"), "content-123", "utf8");
    const prompter = new ScriptedPrompter(["allow_session" as ApprovalDecision, "deny"]);
    const { hub, baseUrl, token } = await startHub(prompter, (h) => {
      const project = h.projectStore.addProject(projectRoot);
      h.projectStore.updateProject(project.id, { readMode: "ask", writeMode: "ask" });
    });
    const projectName = hub.projectStore.findProjectForPath(projectRoot)!.name;

    const writeRes = await callTool(baseUrl, token, 1, "write_file", {
      file: path.join(projectRoot, "should-not-exist.txt"),
      content: "bad",
    });
    expect(writeRes.data.status).toBe("denied");
    expect(fs.existsSync(path.join(projectRoot, "should-not-exist.txt"))).toBe(false);
    expect(hub.projectStore.getWriteRemainingMs(projectRoot)).toBe(0);
    expect(lastEntryFor(hub, "write_file")).toMatchObject({
      status: "denied",
      approvalSource: "prompt_error",
      execution: "not_run",
    });

    const readRes = await callTool(baseUrl, token, 2, "read_file", {
      file: path.join(projectRoot, "secret.txt"),
    });
    expect(readRes.data.status).toBe("denied");
    expect(prompter.calls[1].projectName).toBe(projectName);
    expect(prompter.calls[1].grantAnchorKind).toBe("project");
    const readEntry = lastEntryFor(hub, "read_file");
    expect(readEntry.projectName).toBe(projectName);
    expect(readEntry.decision?.prompt?.options?.map((o) => o.id)).toEqual([
      "allow_once",
      "allow_forever",
      "allow_session",
      "deny",
    ]);
    expect(hub.projectStore.resolveReadApproval(projectRoot, "any-other-pairing")).toBeNull();
  });

  it("桥接审批：越权 allow_forever 不转发上游且不留放行；会话允许只放行当前工具的选项与记录一致", async () => {
    const upstream = await startTinyUpstream();
    const prompter = new ScriptedPrompter(["allow_forever" as ApprovalDecision, "allow_session"]);
    const { hub, baseUrl, token } = await startHub(prompter);
    hub.mcpBridge.addServer({
      id: "demo-upstream",
      name: "演示上游",
      transport: "streamable-http",
      url: upstream.url,
      approvalPolicy: "ask",
    });
    await hub.mcpBridge.setServerEnabled("demo-upstream", true);

    const bad = await callTool(baseUrl, token, 1, "call_bridged_tool", {
      server: "demo-upstream",
      tool: "write_note",
      arguments: { text: "first" },
    });
    expect(bad.data.status).toBe("denied");
    expect(upstream.calls).toHaveLength(0);
    expect(hub.mcpBridge.getSnapshot().sessionGrantsCount).toBe(0);

    const badEntry = hub.projectStore.getActivityLog().find((item) => item.operationType === "mcp_bridge")!;
    expect(badEntry).toMatchObject({
      status: "denied",
      approvalSource: "prompt_error",
      execution: "not_run",
    });
    expect(badEntry.decision?.prompt?.options?.map((o) => o.label)).toEqual([
      "仅本次允许",
      "本次会话允许此工具",
      "拒绝",
    ]);
    expect(badEntry.decision?.prompt?.reason).toContain("审批策略");
    expect(explainActivity(badEntry).headline).toBe("未获有效审批决定");

    const good = await callTool(baseUrl, token, 2, "call_bridged_tool", {
      server: "demo-upstream",
      tool: "write_note",
      arguments: { text: "second" },
    });
    expect(good.isError).toBe(false);
    expect(upstream.calls).toEqual(["write_note"]);
    expect(prompter.calls).toHaveLength(2);
    const goodEntry = hub.projectStore
      .getActivityLog()
      .find((i) => i.operationType === "mcp_bridge" && i.approvalSource === "allow_session")!;
    expect(goodEntry.status).toBe("allowed");
    expect(goodEntry.decision?.issued).toMatchObject({
      kind: "session",
      subject: "demo-upstream > write_note",
    });
    expect(explainActivity(goodEntry).lines.find((l) => l.label === "浮窗选项")?.text).toContain(
      "本次会话允许此工具"
    );
  });

  it("桥接请求携带项目上下文时，targetScope 不误用「作用域」一词且标明关联项目", async () => {
    const projectRoot = makeTempDir();
    const upstream = await startTinyUpstream();
    const prompter = new ScriptedPrompter(["deny", "deny"]);
    const { hub, baseUrl, token } = await startHub(prompter, (h) => {
      h.projectStore.addProject(projectRoot);
    });
    hub.mcpBridge.addServer({
      id: "ctx-upstream",
      name: "上下文上游",
      transport: "streamable-http",
      url: upstream.url,
      approvalPolicy: "ask",
    });
    await hub.mcpBridge.setServerEnabled("ctx-upstream", true);

    const ctxRes = await callTool(baseUrl, token, 1, "load_project_context", { project: projectRoot });
    const projectContext = ctxRes.data.projectContext as string;
    expect(typeof projectContext).toBe("string");

    await callTool(baseUrl, token, 2, "call_bridged_tool", {
      server: "ctx-upstream",
      tool: "write_note",
      arguments: { text: "a" },
      projectContext,
    });
    await callTool(baseUrl, token, 3, "call_bridged_tool", {
      server: "ctx-upstream",
      tool: "write_note",
      arguments: { text: "b" },
    });

    const withCtx = prompter.calls[0];
    const withoutCtx = prompter.calls[1];
    expect(withCtx.targetScope).toContain(projectRoot);
    expect(withCtx.targetScope).not.toContain("作用域");
    expect(withoutCtx.targetScope).not.toContain("作用域");
    expect(withCtx.targetScope).not.toBe(withoutCtx.targetScope);
  });

  it("人工明确拒绝仍记为 deny（与弹窗异常的 prompt_error 区分）", async () => {
    const workDir = makeTempDir();
    const prompter = new ScriptedPrompter(["deny"]);
    const { hub, baseUrl, token } = await startHub(prompter);
    const res = await callTool(baseUrl, token, 1, "run_command", {
      cwd: workDir,
      command: "echo no > never.txt",
    });
    expect(res.data.status).toBe("denied");
    const entry = lastEntryFor(hub, "run_command");
    expect(entry.approvalSource).toBe("deny");
    expect(entry.decision?.verdict).toBe("denied");
    expect(entry.execution).toBe("not_run");
    expect(explainActivity(entry).headline).toBe("人工拒绝");
    expect(fs.existsSync(path.join(workDir, "never.txt"))).toBe(false);
  });

  it("限时写入钉死浮窗承诺的分钟数：等待期间改配置不改变本次签发分钟数", async () => {
    const projectRoot = makeTempDir();
    let hubRef: HubService | undefined;
    const prompter = new ScriptedPrompter([
      () => {
        hubRef!.configStore.update({ writeGrantMinutes: 120 });
        return "allow_write_30m";
      },
    ]);
    const started = await startHub(prompter, (h) => {
      h.configStore.update({ writeGrantMinutes: 30 });
      const project = h.projectStore.addProject(projectRoot);
      h.projectStore.updateProject(project.id, { writeMode: "ask" });
    });
    hubRef = started.hub;

    const written = await callTool(started.baseUrl, started.token, 1, "write_file", {
      file: path.join(projectRoot, "deep", "pinned.txt"),
      content: "pinned\n",
    });
    expect(written.data.status).toBe("ok");
    expect(prompter.calls[0].writeGrantMinutes).toBe(30);
    const entry = lastEntryFor(started.hub, "write_file");
    expect(entry.decision?.issued).toMatchObject({ kind: "timed", minutes: 30 });
    expect(entry.decision?.issued).toMatchObject({ subject: projectRoot });
    const explained = explainActivity(entry);
    expect(explained.lines.find((l) => l.label === "判定来源")?.text).toContain("30 分钟");
    expect(explained.lines.find((l) => l.label === "判定来源")?.text).not.toContain("120 分钟");
  });

  it("限时写入钉死浮窗承诺的锚定目录：等待期间新增上级项目不得扩大免确认范围，原授权目录清空也不偏离承诺根", async () => {
    // 情形 1：弹窗锚定父目录，等待期间上方被登记为项目（若不钉住会扩大到项目根）。
    const baseDir = makeTempDir();
    const parentDir = path.join(baseDir, "sub");
    let hubRef: HubService | undefined;
    const prompter = new ScriptedPrompter([
      () => {
        hubRef!.projectStore.addProject(baseDir);
        return "allow_write_30m";
      },
    ]);
    const started = await startHub(prompter);
    hubRef = started.hub;

    const first = await callTool(started.baseUrl, started.token, 1, "write_file", {
      file: path.join(parentDir, "keep-scope.txt"),
      content: "ok\n",
    });
    expect(first.data.status).toBe("ok");
    expect(prompter.calls[0].grantRootPath).toBe(parentDir);
    const entry1 = lastEntryFor(started.hub, "write_file");
    expect(entry1.decision?.issued).toMatchObject({ kind: "timed", subject: parentDir });
    // 浮窗承诺的收回路径真实可用：在授权中心按锚定目录与当前配对点「收回此条临时写入」即可精确收回。
    const listed = started.hub.projectStore.listTimedWriteGrants();
    const targetRow = listed.find((row) => row.rootPath === parentDir)!;
    expect(targetRow).toBeDefined();
    expect(
      started.hub.projectStore.revokeTimedWriteGrant(targetRow.rootPath, targetRow.pairingId)
    ).toBe(true);
    expect(started.hub.projectStore.getWriteRemainingMs(parentDir)).toBe(0);
  });

  it("限时写入钉死浮窗承诺的锚定目录：原会话授权目录在等待期间被清空时仍按浮窗告知根签发", async () => {
    const grantedRoot = makeTempDir();
    fs.mkdirSync(path.join(grantedRoot, "sub"));
    const hubRefBox: { hub?: HubService } = {};
    const prompter = new ScriptedPrompter([
      "allow_session",
      () => {
        hubRefBox.hub!.projectStore.clearSessionDirectoryGrants();
        return "allow_write_30m";
      },
    ]);
    const started = await startHub(prompter);
    hubRefBox.hub = started.hub;

    // 1) 通过真实工具弹窗选择「本次会话允许」，为当前配对建立 looseRoot 会话授权目录。
    const readListed = await callTool(started.baseUrl, started.token, 1, "list_directory", {
      directory: grantedRoot,
    });
    expect(readListed.data.approval).toBe("allow_session");

    // 2) 在子目录写入，弹窗提示锚定根为 grantedRoot；等待期间会话目录授权被清空。
    const written = await callTool(started.baseUrl, started.token, 2, "write_file", {
      file: path.join(grantedRoot, "sub", "anchored.txt"),
      content: "ok\n",
    });
    expect(written.data.status).toBe("ok");
    expect(prompter.calls[1].grantRootPath).toBe(grantedRoot);
    const entry = lastEntryFor(started.hub, "write_file");
    expect(entry.decision?.issued).toMatchObject({ kind: "timed", subject: grantedRoot });
  });

  it("串行弹窗队列下：并发写入在前一个授予限时写入后不再重复弹窗，且不越权覆盖其他目录", async () => {
    class SerializedQueuePrompter implements ApprovalPrompter {
      private queue: Promise<unknown> = Promise.resolve();
      readonly calls: ApprovalPromptRequest[] = [];
      readonly pending: Array<{
        request: ApprovalPromptRequest;
        resolve: (decision: ApprovalDecision) => void;
      }> = [];

      ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
        return this.runSerialized((askImmediate) => askImmediate(request));
      }

      runSerialized<T>(
        task: (askImmediate: (request: ApprovalPromptRequest) => Promise<ApprovalDecision>) => Promise<T>
      ): Promise<T> {
        const next = this.queue.then(() =>
          task((request) => {
            this.calls.push(request);
            return new Promise<ApprovalDecision>((resolve) => {
              this.pending.push({ request, resolve });
            });
          })
        );
        this.queue = next.catch(() => undefined);
        return next;
      }
    }

    const waitFor = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 5000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const projectDir = makeTempDir();
    const otherDir = makeTempDir();
    const prompter = new SerializedQueuePrompter();
    const { baseUrl, token } = await startHub(prompter, (hub) => {
      hub.projectStore.addProject(projectDir);
    });

    const fileA = path.join(projectDir, "a.txt");
    const fileB = path.join(projectDir, "sub", "b.txt");
    const fileOutside = path.join(otherDir, "c.txt");

    // 同一项目内两个并发写入 + 一个项目外并发写入
    const reqA = callTool(baseUrl, token, 1, "write_file", { file: fileA, content: "A\n" });
    const reqB = callTool(baseUrl, token, 2, "write_file", { file: fileB, content: "B\n" });
    const reqOutside = callTool(baseUrl, token, 3, "write_file", { file: fileOutside, content: "C\n" });

    // 第一个项目内请求弹出，用户批准 30 分钟免确认写入
    await waitFor(() => prompter.pending.length === 1, "first write prompt");
    expect(prompter.pending[0].request.targetPath).toBe(resolveCanonicalPath(fileA));
    prompter.pending[0].resolve("allow_write_30m");

    // 第二个项目内请求应直接命中 write_30m_cached，跳过弹窗；只有项目外请求会弹出第二次窗
    await waitFor(() => prompter.pending.length === 2, "outside write prompt");
    expect(prompter.pending[1].request.targetPath).toBe(resolveCanonicalPath(fileOutside));
    prompter.pending[1].resolve("deny");

    const [resA, resB, resOutside] = await Promise.all([reqA, reqB, reqOutside]);
    expect(resA.data).toMatchObject({ status: "ok", approval: "allow_write_30m" });
    expect(resB.data).toMatchObject({ status: "ok", approval: "write_30m_cached" });
    expect(resOutside.data).toMatchObject({ status: "denied", reason: "deny" });
    expect(prompter.calls).toHaveLength(2);
    expect(fs.readFileSync(fileA, "utf8")).toBe("A\n");
    expect(fs.readFileSync(fileB, "utf8")).toBe("B\n");
    expect(fs.existsSync(fileOutside)).toBe(false);
  });

  it("串行弹窗队列下：同目录并发读取在前一个记住目录后不再重复弹窗", async () => {
    class SerializedQueuePrompter implements ApprovalPrompter {
      private queue: Promise<unknown> = Promise.resolve();
      readonly calls: ApprovalPromptRequest[] = [];
      readonly pending: Array<{
        request: ApprovalPromptRequest;
        resolve: (decision: ApprovalDecision) => void;
      }> = [];

      ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
        return this.runSerialized((askImmediate) => askImmediate(request));
      }

      runSerialized<T>(
        task: (askImmediate: (request: ApprovalPromptRequest) => Promise<ApprovalDecision>) => Promise<T>
      ): Promise<T> {
        const next = this.queue.then(() =>
          task((request) => {
            this.calls.push(request);
            return new Promise<ApprovalDecision>((resolve) => {
              this.pending.push({ request, resolve });
            });
          })
        );
        this.queue = next.catch(() => undefined);
        return next;
      }
    }

    const waitFor = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 5000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const dir = makeTempDir();
    const file1 = path.join(dir, "one.txt");
    const file2 = path.join(dir, "two.txt");
    fs.writeFileSync(file1, "hello-1\n", "utf8");
    fs.writeFileSync(file2, "hello-2\n", "utf8");

    const prompter = new SerializedQueuePrompter();
    const { baseUrl, token } = await startHub(prompter);

    const req1 = callTool(baseUrl, token, 1, "read_file", { file: file1 });
    const req2 = callTool(baseUrl, token, 2, "read_file", { file: file2 });

    await waitFor(() => prompter.pending.length === 1, "first read prompt");
    prompter.pending[0].resolve("allow_forever");

    const [res1, res2] = await Promise.all([req1, req2]);
    expect(res1.isError).toBeFalsy();
    expect(res2.isError).toBeFalsy();
    expect(res2.data.approval).toBe("cached");
    expect(prompter.calls).toHaveLength(1);
  });
});
