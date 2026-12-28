import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";
import { resolveCanonicalPath } from "../src/approval/store.js";
import { HubService } from "../src/core/hub-service.js";
import type { ActivityEntry } from "../src/core/projects.js";
import { buildActivityReplay, redactReplayText } from "../src/core/activity-replay.js";

// Historical replay is pure and read-only: every check below either replays a recorded entry or
// proves that real state (approvals, upstream calls, files, persisted logs) did not change.

const require = createRequire(import.meta.url);
const sdkEsmDir = path.resolve(
  path.dirname(require.resolve("@modelcontextprotocol/sdk/package.json")),
  "../esm"
);
const zodEsmPath = path.resolve(path.dirname(require.resolve("zod")), "index.js");
const sdkMcpUrl = pathToFileURL(path.join(sdkEsmDir, "server", "mcp.js")).href;
const sdkStdioUrl = pathToFileURL(path.join(sdkEsmDir, "server", "stdio.js")).href;
const zodUrl = pathToFileURL(zodEsmPath).href;

const EXPECTED_STEP_IDS = [
  "web_request",
  "reach_hub",
  "entry_check",
  "permission_decision",
  "desktop_prompt",
  "tool_execution",
  "response_return",
] as const;

class QueuePrompter implements ApprovalPrompter {
  readonly calls: ApprovalPromptRequest[] = [];
  private readonly queue: Array<{ decision: ApprovalDecision; delayMs: number }> = [];

  enqueue(...items: Array<ApprovalDecision | { decision: ApprovalDecision; delayMs: number }>): void {
    for (const item of items) {
      if (typeof item === "string") this.queue.push({ decision: item, delayMs: 0 });
      else this.queue.push(item);
    }
  }

  async ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    this.calls.push(request);
    const next = this.queue.shift() ?? { decision: "deny" as ApprovalDecision, delayMs: 0 };
    if (next.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, next.delayMs));
    }
    return next.decision;
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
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
      client_name: "ReplayTest",
      redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/replay-test"],
      token_endpoint_auth_method: "client_secret_post",
    }),
  });
  const reg = (await regRes.json()) as { client_id: string; client_secret: string };
  const { verifier, challenge } = makePkce();
  const authUrl = new URL(`${baseUrl}/oauth/authorize`);
  authUrl.searchParams.set("client_id", reg.client_id);
  authUrl.searchParams.set("redirect_uri", "https://oauth-redirect.googleusercontent.com/r/replay-test");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", "mcp.tools offline_access");
  const html = await (await fetch(authUrl)).text();
  const requestId = html.match(/name="request_id" value="([^"]+)"/)![1];
  const submit = await fetch(`${baseUrl}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ request_id: requestId, pairing_code: pairingCode }),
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
      client_id: reg.client_id,
      client_secret: reg.client_secret,
      redirect_uri: "https://oauth-redirect.googleusercontent.com/r/replay-test",
    }),
  });
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}

interface ToolReply {
  isError: boolean;
  text: string;
  data: Record<string, unknown>;
}

let rpcSeq = 5000;

async function callTool(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<ToolReply> {
  rpcSeq += 1;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcSeq,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
    error?: { message: string };
  };
  const text = body.result?.content?.[0]?.text ?? body.error?.message ?? "";
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = { rawText: text };
  }
  return { isError: body.result?.isError === true, text, data };
}

function baseEntry(overrides: Partial<ActivityEntry> = {}): ActivityEntry {
  return {
    id: overrides.id ?? "entry-replay-1",
    timestamp: Date.parse("2026-12-24T10:00:00Z"),
    tool: "write_file",
    operationType: "write",
    target: "D:\\demo\\src\\a.ts",
    projectName: "demo",
    status: "allowed",
    approvalSource: "allow_once",
    waitMs: 120,
    summary: "写入成功 (+1/-0)",
    ...overrides,
  };
}

function stepOf(replay: ReturnType<typeof buildActivityReplay>, id: (typeof EXPECTED_STEP_IDS)[number]) {
  const found = replay.steps.find((step) => step.id === id);
  expect(found, `缺少回放步骤 ${id}`).toBeDefined();
  return found!;
}

/** Structural checks shared by every replay model produced in this suite. */
function expectFixedShape(replay: ReturnType<typeof buildActivityReplay>, entry: ActivityEntry): void {
  expect(replay.steps).toHaveLength(7);
  expect(replay.steps.map((step) => step.id)).toEqual([...EXPECTED_STEP_IDS]);
  expect(replay.steps.map((step) => step.order)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  for (const step of replay.steps) {
    expect(step).not.toHaveProperty("durationMs");
    if (step.id !== "desktop_prompt") {
      expect(step).not.toHaveProperty("promptWaitMs");
      expect(step.promptWaitMs).toBeUndefined();
    }
  }
  expect(stepOf(replay, "web_request").status).toBe("unknown");
  expect(stepOf(replay, "web_request").statusLabel).toBe("未知");
  expect(stepOf(replay, "reach_hub").status).toBe("passed");
  expect(typeof replay.verdictTitle).toBe("string");
  expect(replay.verdictTitle.length).toBeGreaterThan(0);
  expect(typeof replay.principleNote).toBe("string");
  expect(replay.principleNote).toContain("不读取当前权限");
  expect(replay.principleNote).toContain("不能相互替代");
  expect(typeof replay.totalDurationMs === "number" || replay.totalDurationMs === null).toBe(true);
  expect(entry).toBeDefined();
}

/** Strips derived remainingMs so timed grant snapshots do not tick between reads. */
function stableTimedGrants(hub: HubService): Array<Omit<ReturnType<typeof hub.projectStore.listTimedWriteGrants>[number], "remainingMs">> {
  return hub.projectStore.listTimedWriteGrants().map(({ remainingMs: _ignored, ...rest }) => rest);
}

function writeStdioFixture(dir: string): { scriptPath: string; eventLog: string } {
  const scriptPath = path.join(dir, "replay-stdio-fixture.mjs");
  const eventLog = path.join(dir, "replay-fixture-events.jsonl");
  const source = `
import fs from "node:fs";
import { McpServer } from ${JSON.stringify(sdkMcpUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { z } from ${JSON.stringify(zodUrl)};

const eventLog = process.env.REPLAY_FIXTURE_EVENT_LOG;
const record = (entry) => {
  if (eventLog) fs.appendFileSync(eventLog, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
};

const server = new McpServer({ name: "replay-fixture", version: "1.0.0" });

server.registerTool("fail_tool", {
  description: "Always returns an upstream tool error result",
  inputSchema: {},
}, async () => {
  record({ tool: "fail_tool", phase: "call", at: Date.now() });
  return { content: [{ type: "text", text: "upstream boom failure" }], isError: true };
});

server.registerTool("slow_tool", {
  description: "Sleeps longer than the bridge timeout",
  inputSchema: { delayMs: z.number() },
}, async ({ delayMs }) => {
  record({ tool: "slow_tool", phase: "start", at: Date.now() });
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  record({ tool: "slow_tool", phase: "end", at: Date.now() });
  return { content: [{ type: "text", text: "slow-done" }] };
});

await server.connect(new StdioServerTransport());
`;
  fs.writeFileSync(scriptPath, source, "utf8");
  return { scriptPath, eventLog };
}

describe("按真实活动回放一次操作的判定过程", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(prefix = "gemini-replay-test-"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return resolveCanonicalPath(dir);
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const hub of hubs.splice(0)) {
      try {
        await hub.close();
      } catch {
        // Close best-effort; cleanup of temp dirs continues below.
      }
      try {
        await hub.mcpBridge.closeAll();
      } catch {
        // ignore
      }
    }
    for (const dir of tempDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore Windows file handle lag
      }
    }
  });

  async function startHub(prompter: ApprovalPrompter, stateDir = makeTempDir()) {
    const configDir = makeTempDir("gemini-replay-config-");
    const configPath = path.join(configDir, "isolated-config.json");
    const discoveryDir = makeTempDir("gemini-replay-discovery-");
    const hub = new HubService({
      port: 0,
      stateDir,
      configPath,
      publicBaseUrl: null,
      systemLocale: "zh-CN",
      prompter,
      defaultGlobalRoot: path.join(stateDir, "empty-skills"),
      mcpBridgeOptions: { discoveryHomeDir: discoveryDir, discoveryAppDataDir: discoveryDir },
      log: () => undefined,
    });
    hubs.push(hub);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    return { hub, baseUrl, token, stateDir, configPath };
  }

  it("回放写入免审路径（限时命中与项目免写）时不重执行、不改状态，撤销授权后结果逐字节一致", { timeout: 30_000 }, async () => {
    const prompter = new QueuePrompter();
    const { hub, baseUrl, token, stateDir, configPath } = await startHub(prompter);
    const projDir = makeTempDir("gemini-replay-proj-");
    const project = hub.projectStore.addProject(projDir);
    expect(project.writeMode).toBe("ask");

    // First write prompts once and issues a timed write grant anchored at the project root.
    prompter.enqueue({ decision: "allow_write_30m", delayMs: 20 });
    const file1 = path.join(projDir, "first.txt");
    const first = await callTool(baseUrl, token, "write_file", { file: file1, content: "alpha-v1\n" });
    expect(first.isError).toBe(false);
    expect(prompter.calls).toHaveLength(1);

    // Second write in the same project hits write_30m_cached without any popup.
    const file2 = path.join(projDir, "second.txt");
    const second = await callTool(baseUrl, token, "write_file", { file: file2, content: "beta-cached\n" });
    expect(second.isError).toBe(false);
    expect(second.data.approval).toBe("write_30m_cached");
    expect(prompter.calls).toHaveLength(1);

    const cachedEntry = hub.projectStore
      .getActivityLog()
      .find((item) => item.tool === "write_file" && item.target === resolveCanonicalPath(file2));
    expect(cachedEntry).toBeDefined();
    expect(cachedEntry).toMatchObject({
      approvalSource: "write_30m_cached",
      waitMs: 0,
      status: "allowed",
      decision: { verdict: "allowed" },
      execution: "succeeded",
    });

    hub.projectStore.flushActivities();
    const activityFile = path.join(stateDir, "activity-log.json");
    const stateFile = path.join(stateDir, "hub-state.json");
    const configOnDisk = fs.existsSync(configPath);

    const snapshotState = () => ({
      prompterCalls: prompter.calls.length,
      activitiesLength: hub.getSnapshot(false).activities.length,
      activitiesJson: JSON.stringify(hub.projectStore.getActivityLog()),
      file1Content: fs.readFileSync(file1, "utf8"),
      file1Mtime: fs.statSync(file1).mtimeMs,
      file2Content: fs.readFileSync(file2, "utf8"),
      file2Mtime: fs.statSync(file2).mtimeMs,
      timedGrants: JSON.stringify(stableTimedGrants(hub)),
      hubStateBytes: fs.readFileSync(stateFile),
      activityLogBytes: fs.readFileSync(activityFile),
      configPathBytes: fs.existsSync(configPath) ? fs.readFileSync(configPath) : null,
    });

    const before = snapshotState();
    expect(before.file2Content).toBe("beta-cached\n");

    const frozenEntry = deepFreeze(structuredClone(cachedEntry!));
    const firstReplay = buildActivityReplay(frozenEntry);
    expectFixedShape(firstReplay, cachedEntry!);
    expect(firstReplay.totalDurationMs).toBe(cachedEntry!.durationMs);
    expect(firstReplay.promptWaitMs).toBe(0);
    expect(firstReplay.legacySimplified).toBe(false);
    expect(firstReplay.hasDecision).toBe(true);
    expect(firstReplay.hasExecutionField).toBe(true);
    expect(stepOf(firstReplay, "entry_check").status).toBe("passed");
    expect(stepOf(firstReplay, "permission_decision").status).toBe("passed");
    expect(stepOf(firstReplay, "permission_decision").statusLabel).toBe("已放行");
    const cachedPrompt = stepOf(firstReplay, "desktop_prompt");
    expect(cachedPrompt.status).toBe("skipped");
    expect(cachedPrompt.statusLabel).toContain("跳过");
    expect(cachedPrompt.detail).toContain("waitMs");
    expect(cachedPrompt.detail).toContain("限时免确认写入有效期内");
    expect(cachedPrompt.promptWaitMs).toBe(0);
    expect(stepOf(firstReplay, "tool_execution").status).toBe("passed");
    expect(stepOf(firstReplay, "tool_execution").statusLabel).toBe("执行成功");
    expect(stepOf(firstReplay, "response_return").status).toBe("passed");
    expect(stepOf(firstReplay, "response_return").unknownNotes.join("\n")).toContain(
      "Google 网页是否实际收到该返回"
    );

    // Pure calls: three invocations on a deeply frozen entry do not touch clock, prompter, disk or grants.
    const clockSpy = vi.spyOn(Date, "now");
    let secondReplay: ReturnType<typeof buildActivityReplay>;
    let thirdReplay: ReturnType<typeof buildActivityReplay>;
    try {
      secondReplay = buildActivityReplay(frozenEntry);
      thirdReplay = buildActivityReplay(frozenEntry);
    } finally {
      expect(clockSpy).not.toHaveBeenCalled();
      clockSpy.mockRestore();
    }
    expect(secondReplay).toEqual(firstReplay);
    expect(thirdReplay).toEqual(firstReplay);
    expect(JSON.stringify(thirdReplay)).toBe(JSON.stringify(firstReplay));
    expect(snapshotState()).toEqual(before);
    expect(configOnDisk).toBe(fs.existsSync(configPath));

    // Revoke the timed grant alone (project still writeMode=ask): replay of history stays identical.
    const grant = hub.projectStore.listTimedWriteGrants()[0];
    expect(grant).toBeDefined();
    expect(hub.projectStore.revokeTimedWriteGrant(grant.rootPath, grant.pairingId)).toBe(true);
    expect(hub.projectStore.resolveTimedWriteGrant(path.dirname(file2)) ).toBeNull();
    expect(hub.projectStore.getWriteDenial(resolveCanonicalPath(file2))).toBeNull();
    const afterRevoke = buildActivityReplay(cachedEntry!);
    expect(afterRevoke).toEqual(firstReplay);
    expect(JSON.stringify(afterRevoke)).toBe(JSON.stringify(firstReplay));

    // Now switch project write policy to deny: current permission rejects writes, old replay is unchanged.
    hub.projectStore.updateProject(project.id, { writeMode: "deny" });
    expect(hub.projectStore.getWriteDenial(resolveCanonicalPath(file2))?.approvalSource).toBe("project_policy");
    expect(hub.projectStore.isWriteAutoApproved(path.dirname(file2))).toBe(false);
    expect(buildActivityReplay(cachedEntry!)).toEqual(firstReplay);

    // A separate project with writeMode=auto produces project_write_auto and replays with skipped prompt.
    const autoProjDir = makeTempDir("gemini-replay-autoproj-");
    const autoProject = hub.projectStore.addProject(autoProjDir);
    hub.projectStore.updateProject(autoProject.id, { writeMode: "auto" });
    const autoFile = path.join(autoProjDir, "auto.txt");
    const autoWrite = await callTool(baseUrl, token, "write_file", { file: autoFile, content: "auto-ok\n" });
    expect(autoWrite.isError).toBe(false);
    const autoEntry = hub.projectStore
      .getActivityLog()
      .find((item) => item.tool === "write_file" && item.target === resolveCanonicalPath(autoFile))!;
    expect(autoEntry.approvalSource).toBe("project_write_auto");
    expect(autoEntry.waitMs).toBe(0);
    expect(autoEntry.execution).toBe("succeeded");
    const autoReplay = buildActivityReplay(autoEntry);
    expectFixedShape(autoReplay, autoEntry);
    expect(stepOf(autoReplay, "desktop_prompt").status).toBe("skipped");
    expect(stepOf(autoReplay, "tool_execution").status).toBe("passed");
    expect(autoReplay.verdictTitle).toContain("免确认放行并执行成功");
  });

  it("回放命令拒绝与前置策略拦截路径时定位真实拒绝层且不重执行命令", { timeout: 30_000 }, async () => {
    const prompter = new QueuePrompter();
    const { hub, baseUrl, token, stateDir } = await startHub(prompter);
    const projDir = makeTempDir("gemini-replay-cmdproj-");
    const project = hub.projectStore.addProject(projDir);
    const markerFile = path.join(projDir, "must-not-be-created.txt").replace(/\\/g, "/");
    const command = `"${process.execPath}" -e "require('node:fs').writeFileSync('${markerFile}','ran')"`;

    // Human denial in the desktop prompt.
    prompter.enqueue({ decision: "deny", delayMs: 25 });
    const deniedReply = await callTool(baseUrl, token, "run_command", {
      cwd: projDir,
      command,
      timeoutSeconds: 30,
    });
    expect(deniedReply.isError).toBe(false);
    expect(deniedReply.data.status).toBe("denied");
    expect(prompter.calls).toHaveLength(1);
    expect(fs.existsSync(markerFile)).toBe(false);

    const deniedEntry = hub.projectStore
      .getActivityLog()
      .find((item) => item.operationType === "command" && item.approvalSource === "deny")!;
    expect(deniedEntry).toMatchObject({
      status: "denied",
      decision: { verdict: "denied" },
      // recordAndEmit fills execution from status when a verdict implies non-execution.
      execution: "not_run",
    });
    expect(deniedEntry.waitMs).toBeGreaterThan(0);
    expect(deniedEntry.decision?.prompt?.options?.map((o) => o.label)).toEqual(
      expect.arrayContaining(["拒绝"])
    );

    const deniedReplay = buildActivityReplay(deepFreeze(structuredClone(deniedEntry)));
    expectFixedShape(deniedReplay, deniedEntry);
    expect(stepOf(deniedReplay, "entry_check").status).toBe("passed");
    expect(stepOf(deniedReplay, "permission_decision").status).toBe("rejected");
    expect(stepOf(deniedReplay, "permission_decision").statusLabel).toContain("拒绝");
    const denyPrompt = stepOf(deniedReplay, "desktop_prompt");
    expect(denyPrompt.status).toBe("passed");
    expect(denyPrompt.statusLabel).toContain("人工拒绝");
    expect(denyPrompt.promptWaitMs).toBe(deniedEntry.waitMs);
    expect(denyPrompt.promptOptionLabels).toEqual(
      expect.arrayContaining(deniedEntry.decision!.prompt!.options!.map((o) => o.label))
    );
    expect(denyPrompt.detail).toContain(`${deniedEntry.waitMs} ms`);
    expect(denyPrompt.detail).toContain(`${deniedEntry.decision!.prompt!.timeoutSeconds} 秒`);
    const denyExec = stepOf(deniedReplay, "tool_execution");
    expect(denyExec.status).toBe("skipped");
    expect(denyExec.statusLabel).toContain("未执行");
    expect(denyExec.basisLabel).toContain("not_run");
    expect(deniedReplay.verdictTitle).toContain("命令执行被拒绝");
    expect(deniedReplay.verdictTitle).toContain("未执行");

    // Policy denial (commandMode=deny): prompter is never called, redline vs policy layers differ.
    hub.projectStore.updateProject(project.id, { commandMode: "deny" });
    expect(hub.projectStore.getProjectPermissionDenial(projDir, "command")).not.toBeNull();
    const callsBeforePolicy = prompter.calls.length;
    const policyReply = await callTool(baseUrl, token, "run_command", {
      cwd: projDir,
      command,
      timeoutSeconds: 30,
    });
    expect(policyReply.data.status).toBe("blocked");
    expect(prompter.calls.length).toBe(callsBeforePolicy);
    expect(fs.existsSync(markerFile)).toBe(false);

    const policyEntry = hub.projectStore.getActivityLog()[0];
    expect(policyEntry).toMatchObject({
      operationType: "command",
      status: "blocked",
      approvalSource: "project_policy",
      waitMs: 0,
      decision: { verdict: "denied" },
      execution: "not_run",
    });

    hub.projectStore.flushActivities();
    const activityFile = path.join(stateDir, "activity-log.json");
    const stateFile = path.join(stateDir, "hub-state.json");
    const beforeState = {
      prompterCalls: prompter.calls.length,
      activityCount: hub.projectStore.getActivityLog().length,
      activityLogBytes: fs.readFileSync(activityFile),
      hubStateBytes: fs.readFileSync(stateFile),
    };

    const policyReplay = buildActivityReplay(deepFreeze(structuredClone(policyEntry)));
    expectFixedShape(policyReplay, policyEntry);
    expect(stepOf(policyReplay, "entry_check").status).toBe("passed");
    expect(stepOf(policyReplay, "permission_decision").status).toBe("rejected");
    expect(stepOf(policyReplay, "desktop_prompt").status).toBe("skipped");
    expect(stepOf(policyReplay, "desktop_prompt").detail).toContain("未弹出桌面审批浮窗");
    expect(stepOf(policyReplay, "tool_execution").status).toBe("skipped");
    expect(stepOf(policyReplay, "tool_execution").detail).toContain("权限/策略未放行");

    // Redline interception puts its failure point at entry_check, not permission_decision.
    const redlineEntry: ActivityEntry = baseEntry({
      tool: "write_file",
      operationType: "write",
      target: path.join(projDir, ".env"),
      status: "blocked",
      approvalSource: "redline",
      waitMs: 0,
      summary: "命中内置敏感文件红线",
      decision: { verdict: "denied" },
      execution: "not_run",
    });
    const redlineReplay = buildActivityReplay(deepFreeze(redlineEntry));
    expect(stepOf(redlineReplay, "entry_check").status).toBe("rejected");
    expect(stepOf(redlineReplay, "entry_check").statusLabel).toContain("红线");
    expect(stepOf(redlineReplay, "permission_decision").status).toBe("skipped");
    expect(stepOf(redlineReplay, "desktop_prompt").status).toBe("skipped");

    // Pure replay itself does not write hub-state.json, activity-log.json, prompt again or execute.
    expect(buildActivityReplay(policyEntry)).toEqual(policyReplay);
    expect(buildActivityReplay(deniedEntry)).toEqual(deniedReplay);
    expect(buildActivityReplay(policyEntry)).toEqual(policyReplay);
    expect(fs.existsSync(markerFile)).toBe(false);
    expect(hub.projectStore.getActivityLog()).toHaveLength(beforeState.activityCount);
    expect(prompter.calls).toHaveLength(beforeState.prompterCalls);
    expect(fs.readFileSync(activityFile)).toEqual(beforeState.activityLogBytes);
    expect(fs.readFileSync(stateFile)).toEqual(beforeState.hubStateBytes);

    // Restoring project policy back to allow-prompt changes current permission but not old denial replays.
    hub.projectStore.updateProject(project.id, { commandMode: "ask" });
    expect(hub.projectStore.getProjectPermissionDenial(projDir, "command")).toBeNull();
    expect(buildActivityReplay(policyEntry)).toEqual(policyReplay);
    expect(buildActivityReplay(deniedEntry)).toEqual(deniedReplay);
    expect(fs.existsSync(markerFile)).toBe(false);
    expect(prompter.calls).toHaveLength(beforeState.prompterCalls);
  });

  it("回放桥接上游失败与超时未知路径时失败点落在执行层且不重复调用上游", { timeout: 30_000 }, async () => {
    const prompter = new QueuePrompter();
    const { hub, baseUrl, token, stateDir } = await startHub(prompter);
    const fixtureDir = makeTempDir("gemini-replay-fixture-");
    const { scriptPath, eventLog } = writeStdioFixture(fixtureDir);

    hub.mcpBridge.addServer({
      id: "replay-bridge",
      name: "Replay Bridge",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      env: { REPLAY_FIXTURE_EVENT_LOG: eventLog },
      approvalPolicy: "auto",
      enabled: true,
      timeoutMs: 2000,
    });
    await hub.mcpBridge.setServerEnabled("replay-bridge", true);

    // Sub-path 1: upstream returns isError=true after permission is auto-allowed -> execution failed.
    const failReply = await callTool(baseUrl, token, "call_bridged_tool", {
      server: "replay-bridge",
      tool: "fail_tool",
      arguments: {},
    });
    expect(failReply.isError).toBe(true);

    const failEntry = hub.projectStore
      .getActivityLog()
      .find((item) => item.operationType === "mcp_bridge" && item.target.includes("fail_tool"))!;
    expect(failEntry).toMatchObject({
      status: "error",
      approvalSource: "mcp_bridge_auto",
      execution: "failed",
      decision: { verdict: "allowed" },
    });
    expect(prompter.calls).toHaveLength(0);

    // Sub-path 2: upstream call times out after forwarding -> execution unknown.
    const slowReply = await callTool(baseUrl, token, "call_bridged_tool", {
      server: "replay-bridge",
      tool: "slow_tool",
      arguments: { delayMs: 3500 },
    });
    expect(slowReply.isError).toBe(true);
    expect(slowReply.data.status).toBe("timeout");

    const timeoutEntry = hub.projectStore
      .getActivityLog()
      .find((item) => item.operationType === "mcp_bridge" && item.target.includes("slow_tool"))!;
    expect(timeoutEntry).toMatchObject({
      status: "error",
      approvalSource: "mcp_bridge_auto",
      execution: "unknown",
      decision: { verdict: "allowed" },
    });

    hub.projectStore.flushActivities();
    const countUpstreamCalls = () =>
      fs
        .readFileSync(eventLog, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { tool: string; phase: string })
        .filter((evt) => evt.phase === "call" || evt.phase === "start").length;

    const upstreamCallsBefore = countUpstreamCalls();
    expect(upstreamCallsBefore).toBe(2);
    const activityFile = path.join(stateDir, "activity-log.json");
    const bridgeFile = path.join(stateDir, "mcp-bridges.json");
    const activityLogBefore = fs.readFileSync(activityFile);
    const bridgeFileBefore = fs.readFileSync(bridgeFile);
    const activitiesBefore = hub.projectStore.getActivityLog().length;
    const prompterCallsBefore = prompter.calls.length;

    const failReplay = buildActivityReplay(deepFreeze(structuredClone(failEntry)));
    expectFixedShape(failReplay, failEntry);
    expect(stepOf(failReplay, "entry_check").status).toBe("passed");
    expect(stepOf(failReplay, "permission_decision").status).toBe("passed");
    expect(stepOf(failReplay, "permission_decision").statusLabel).toBe("已放行");
    expect(stepOf(failReplay, "desktop_prompt").status).toBe("skipped");
    const failExec = stepOf(failReplay, "tool_execution");
    expect(failExec.status).toBe("failed");
    expect(failExec.statusLabel).toContain("执行失败");
    expect(failExec.detail).toContain("权限裁决已放行");
    expect(failExec.detail).toContain("上游桥接");
    expect(failExec.detail).not.toContain("因权限/策略未放行");
    expect(failReplay.verdictTitle).toBe("权限已放行，桥接调用失败");

    const timeoutReplay = buildActivityReplay(deepFreeze(structuredClone(timeoutEntry)));
    expectFixedShape(timeoutReplay, timeoutEntry);
    expect(stepOf(timeoutReplay, "permission_decision").status).toBe("passed");
    const timeoutExec = stepOf(timeoutReplay, "tool_execution");
    expect(timeoutExec.status).toBe("unknown");
    expect(timeoutExec.statusLabel).toContain("未知");
    expect(timeoutExec.detail).toContain("不能当作成功，也不能当作未执行");
    expect(timeoutReplay.verdictTitle).toBe("权限已放行，桥接结果未知");

    // Replaying neither called upstream again nor prompted nor changed logs or persisted state.
    expect(countUpstreamCalls()).toBe(upstreamCallsBefore);
    expect(prompter.calls.length).toBe(prompterCallsBefore);
    expect(hub.projectStore.getActivityLog().length).toBe(activitiesBefore);
    expect(fs.readFileSync(activityFile)).toEqual(activityLogBefore);
    expect(fs.readFileSync(bridgeFile)).toEqual(bridgeFileBefore);
  });

  it("兼容 0.13–0.17 旧记录与缺失字段：不从 status 倒推执行结果，旧 error 不猜权限", () => {
    // 0.13–0.14 legacy cached write: no decision, no execution, no durationMs, no previews.
    const legacyCached = deepFreeze(
      baseEntry({
        status: "allowed",
        approvalSource: "cached",
        waitMs: 0,
        decision: undefined,
        execution: undefined,
        durationMs: undefined,
      })
    );
    const legacyCachedReplay = buildActivityReplay(legacyCached);
    expectFixedShape(legacyCachedReplay, legacyCached);
    expect(legacyCachedReplay.legacySimplified).toBe(true);
    expect(legacyCachedReplay.hasDecision).toBe(false);
    expect(legacyCachedReplay.hasExecutionField).toBe(false);
    expect(stepOf(legacyCachedReplay, "tool_execution").status).toBe("unknown");
    expect(stepOf(legacyCachedReplay, "tool_execution").detail).toContain("不能仅凭");
    expect(stepOf(legacyCachedReplay, "desktop_prompt").status).toBe("skipped");
    expect(stepOf(legacyCachedReplay, "desktop_prompt").detail).toContain("旧版缓存");
    expect(stepOf(legacyCachedReplay, "response_return").status).toBe("unknown");
    expect(legacyCachedReplay.totalDurationMs).toBeNull();
    expect(legacyCachedReplay.hasAnyPreview).toBe(false);
    expect(legacyCachedReplay.verdictTitle).toBe("历史记录（部分环节信息不足）");

    // Red-line guard: status allowed + decision allowed but execution missing is STILL unknown.
    const missingExecAllowed = deepFreeze(
      baseEntry({
        status: "allowed",
        approvalSource: "allow_once",
        waitMs: 100,
        decision: { verdict: "allowed" },
        execution: undefined,
      })
    );
    const missingExecReplay = buildActivityReplay(missingExecAllowed);
    expect(missingExecReplay.hasDecision).toBe(true);
    expect(missingExecReplay.hasExecutionField).toBe(false);
    expect(missingExecReplay.legacySimplified).toBe(false);
    expect(stepOf(missingExecReplay, "tool_execution").status).toBe("unknown");
    expect(stepOf(missingExecReplay, "tool_execution").basisLabel).toContain("缺少 execution 字段");

    // Old allow_once with waitMs=150 but no decision/execution.
    const oldAllowOnce = buildActivityReplay(
      baseEntry({ status: "allowed", approvalSource: "allow_once", waitMs: 150, decision: undefined, execution: undefined })
    );
    const oldPrompt = stepOf(oldAllowOnce, "desktop_prompt");
    expect(oldPrompt.status).toBe("passed");
    expect(oldPrompt.statusLabel).toBe("人工允许");
    expect(oldPrompt.detail).toContain("150");
    expect(oldPrompt.unknownNotes.join("\n")).toContain("未记录");
    expect(stepOf(oldAllowOnce, "permission_decision").status).toBe("passed");
    expect(stepOf(oldAllowOnce, "permission_decision").detail).toContain("未保存 decision");
    expect(stepOf(oldAllowOnce, "tool_execution").status).toBe("unknown");

    // Unknown source with missing or NaN waitMs: desktop_prompt must be unknown, promptWaitMs null.
    for (const badWait of [undefined, Number.NaN, -1] as unknown as number[]) {
      const unknownPrompt = buildActivityReplay(
        baseEntry({
          status: "allowed",
          approvalSource: "some_old_source",
          waitMs: badWait,
          decision: undefined,
          execution: undefined,
        })
      );
      expect(unknownPrompt.promptWaitMs).toBeNull();
      expect(stepOf(unknownPrompt, "desktop_prompt").status).toBe("unknown");
      expect(stepOf(unknownPrompt, "desktop_prompt").statusLabel).toBe("未知");
      expect(stepOf(unknownPrompt, "tool_execution").status).toBe("unknown");
    }

    // Manual-allow source with waitMs=0 and no prompt snapshot is contradictory -> unknown, not skipped.
    const contradictoryPrompt = buildActivityReplay(
      baseEntry({ approvalSource: "allow_once", waitMs: 0, decision: undefined, execution: undefined })
    );
    expect(stepOf(contradictoryPrompt, "desktop_prompt").status).toBe("unknown");

    // Legacy status=error without decision: permission_decision unknown; with execution=failed -> failed.
    const legacyError = buildActivityReplay(
      baseEntry({ status: "error", approvalSource: "project_read_auto", waitMs: 0, decision: undefined, execution: undefined })
    );
    expect(stepOf(legacyError, "permission_decision").status).toBe("unknown");
    expect(stepOf(legacyError, "tool_execution").status).toBe("unknown");

    const legacyErrorFailed = buildActivityReplay(
      baseEntry({ status: "error", approvalSource: "project_read_auto", waitMs: 0, decision: undefined, execution: "failed" })
    );
    expect(stepOf(legacyErrorFailed, "permission_decision").status).toBe("unknown");
    expect(stepOf(legacyErrorFailed, "tool_execution").status).toBe("failed");

    // 0.15–0.16 sample: decision exists without prompt snapshot, allow_once with waitMs=120, succeeded.
    const midSample = buildActivityReplay(
      baseEntry({
        approvalSource: "allow_once",
        waitMs: 120,
        decision: { verdict: "allowed", effect: { kind: "single" } },
        execution: "succeeded",
      })
    );
    expect(midSample.hasDecision).toBe(true);
    expect(midSample.hasExecutionField).toBe(true);
    expect(midSample.legacySimplified).toBe(false);
    expect(stepOf(midSample, "desktop_prompt").status).toBe("passed");
    expect(stepOf(midSample, "desktop_prompt").unknownNotes.join("\n")).toContain("未记录");
    expect(stepOf(midSample, "tool_execution").status).toBe("passed");
    expect(midSample.hasAnyPreview).toBe(false);
    expect(stepOf(midSample, "response_return").detail).toContain("不会读取磁盘");

    // 0.17 sample: previews + truncation metadata + durationMs kept only at top level.
    const lateSample = buildActivityReplay(
      baseEntry({
        argsPreview: "{\"file\":\"D:\\\\demo\\\\a.ts\"}",
        responsePreview: "截断后的返回内容",
        responseTruncated: true,
        responseChars: 9000,
        durationMs: 12345,
        decision: { verdict: "allowed" },
        execution: "succeeded",
      })
    );
    expect(lateSample.totalDurationMs).toBe(12345);
    expect(lateSample.responseTruncated).toBe(true);
    expect(lateSample.responseChars).toBe(9000);
    expect(lateSample.hasAnyPreview).toBe(true);
    for (const step of lateSample.steps) {
      expect(step).not.toHaveProperty("durationMs");
      expect(step.detail).not.toContain("12345 ms 单步");
    }
    expect(stepOf(lateSample, "response_return").detail).toContain("12345");

    // not_decided before permission: failed entry -> skipped permission -> skipped prompt -> skipped execution.
    const notDecided = buildActivityReplay(
      baseEntry({
        tool: "call_bridged_tool",
        operationType: "mcp_bridge",
        status: "error",
        approvalSource: "not_decided",
        waitMs: 0,
        summary: "桥接服务不存在：missing-srv",
        decision: undefined,
        execution: "not_run",
      })
    );
    expect(stepOf(notDecided, "entry_check").status).toBe("failed");
    expect(stepOf(notDecided, "entry_check").statusLabel).toContain("失败点");
    expect(stepOf(notDecided, "permission_decision").status).toBe("skipped");
    expect(stepOf(notDecided, "desktop_prompt").status).toBe("skipped");
    expect(stepOf(notDecided, "desktop_prompt").statusLabel).toContain("未进入审批");
    expect(stepOf(notDecided, "tool_execution").status).toBe("skipped");
    expect(stepOf(notDecided, "tool_execution").detail).toContain("权限判定前");
    expect(notDecided.verdictTitle).toContain("权限判定");

    // Contradictory not_decided with decision present -> permission_decision unknown.
    const contradictoryNd = buildActivityReplay(
      baseEntry({
        approvalSource: "not_decided",
        decision: { verdict: "allowed" },
        execution: "not_run",
      })
    );
    expect(stepOf(contradictoryNd, "permission_decision").status).toBe("unknown");

    // Dirty numeric fields and empty approvalSource are tolerated without throwing.
    const dirty = buildActivityReplay(
      deepFreeze(baseEntry({ durationMs: -5, waitMs: -1, approvalSource: "", execution: "unknown" }))
    );
    expect(dirty.totalDurationMs).toBeNull();
    expect(dirty.promptWaitMs).toBeNull();
    expect(stepOf(dirty, "entry_check").status).toBe("unknown");
    expect(stepOf(dirty, "permission_decision").status).toBe("unknown");
    expect(stepOf(dirty, "desktop_prompt").status).toBe("unknown");
    expect(stepOf(dirty, "tool_execution").status).toBe("unknown");

    // Missing decision but status=blocked or status=denied legacy records.
    const legacyBlocked = buildActivityReplay(
      baseEntry({ status: "blocked", approvalSource: "project_policy", waitMs: 0, decision: undefined, execution: undefined })
    );
    expect(stepOf(legacyBlocked, "permission_decision").status).toBe("rejected");
    expect(stepOf(legacyBlocked, "permission_decision").detail).toContain("未保存 decision");

    const legacyDenied = buildActivityReplay(
      baseEntry({ status: "denied", approvalSource: "deny", waitMs: 80, decision: undefined, execution: undefined })
    );
    expect(stepOf(legacyDenied, "permission_decision").status).toBe("rejected");
    expect(stepOf(legacyDenied, "permission_decision").detail).toContain("未保存 decision");

    // Signature takes exactly one argument and is deterministic.
    expect(buildActivityReplay).toHaveLength(1);
  });

  it("对回放输出做二次凭据脱敏并截断异常超长文本，同时保留普通业务文字", () => {
    const secretSamples = [
      "Bearer secret-bearer-token-123456",
      "gwm_local_FakeToken1234567890",
      '"access_token": "at_secret_987654"',
      '"password": "pw-secret-777"',
      "sk-FAKEKEY1234567890abcdefghij",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart123456",
      "https://example.test/callback?access_token=querysecret123456&next=ok",
      'client_secret: "cs_secret_abcdefgh"',
      "refresh_token='rt_secret_999999'",
      'apiKey="ak_secret_555555"',
      "projectContext: pc_secret_ctx_123",
    ];
    const secretFragments = [
      "secret-bearer-token-123456",
      "FakeToken1234567890",
      "at_secret_987654",
      "pw-secret-777",
      "FAKEKEY1234567890abcdefghij",
      "signaturepart123456",
      "querysecret123456",
      "cs_secret_abcdefgh",
      "rt_secret_999999",
      "ak_secret_555555",
      "pc_secret_ctx_123",
    ];

    const dirtyEntry = deepFreeze(
      baseEntry({
        target: `D:\\业务目录\\normal-file.txt -- ${secretSamples.join(" ")}`,
        projectName: `业务项目 Alpha ${secretSamples[0]}`,
        summary: `普通说明文字：已完成校验；原始上下文 ${secretSamples[2]} 与 ${secretSamples[6]}`,
        argsPreview: JSON.stringify({
          note: "普通业务备注保留",
          token: "at_secret_987654",
          nested: { password: "pw-secret-777", keep: "visible-value" },
          authHeader: `Bearer secret-bearer-token-123456`,
        }),
        responsePreview: secretSamples.join("\n") + "\n结尾普通业务标记 KEEP_TAIL_TOKEN",
        decision: {
          verdict: "allowed",
          effect: { kind: "standing", subject: `D:\\业务目录 ${secretSamples[1]}` },
          prompt: {
            timeoutSeconds: 20,
            options: [{ id: "allow_once", label: `仅本次 ${secretSamples[4]}`, impact: secretSamples[3], validity: "仅本次" }],
          },
        },
        execution: "failed",
        metrics: { exitCode: 2, "bad-key\n": "should-not-render", safeNote: `gwm_local_FakeToken1234567890` },
      })
    );

    const replay = buildActivityReplay(dirtyEntry);
    const serialized = JSON.stringify(replay);
    for (const fragment of secretFragments) {
      expect(serialized, `回放输出泄漏秘密片段 ${fragment}`).not.toContain(fragment);
    }
    expect(serialized).toContain("••••••••");
    expect(serialized).toContain("gwm_local_••••••••");
    expect(serialized).toContain("sk-••••••••");
    expect(serialized).toContain("普通业务备注保留");
    expect(serialized).toContain("普通说明文字");
    expect(serialized).toContain("visible-value");
    expect(serialized).toContain("KEEP_TAIL_TOKEN");
    expect(serialized).toContain("normal-file.txt");
    expect(serialized).toContain("业务项目 Alpha");
    expect(serialized).not.toContain("bad-key");
    expect(replay.argsPreview).toBeDefined();
    expect(replay.responsePreview).toContain("KEEP_TAIL_TOKEN");
    expect(stepOf(replay, "desktop_prompt").promptOptionLabels?.[0]).toContain("仅本次 sk-••••••••");

    // Direct redactReplayText checks and 8 KB bound for abnormally huge fields.
    const maskedPair = redactReplayText('"password":"abc123xyz"');
    expect(maskedPair).not.toContain("abc123xyz");
    expect(maskedPair).toContain("password");
    expect(maskedPair).toContain("••••••••");
    // Plain Chinese prose without credentials must not be mangled.
    const prose = "普通中文说明：参数校验通过，共 42 行，token 数量未提供。";
    expect(redactReplayText(prose)).toBe(prose);

    const huge = buildActivityReplay(
      baseEntry({ responsePreview: `前缀${"甲".repeat(20_000)}${"secret-bearer-token-123456"}`, argsPreview: `x=${"b".repeat(15_000)}` })
    );
    expect(huge.responsePreview!.length).toBeLessThan(8_300);
    expect(huge.responsePreview).toContain("截断");
    expect(huge.argsPreview!.length).toBeLessThan(8_300);
  });

  it("无预览历史记录绝不读取目标文件补内容：readFileSync 与系统时钟均零调用", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-replay-nopreview-"));
    tempDirs.push(dir);
    const realFile = path.join(dir, "existing-sensitive.txt");
    fs.writeFileSync(realFile, "DISK_SECRET_CONTENT_987654321", "utf8");

    const noPreviewEntry = deepFreeze(
      baseEntry({
        tool: "write_file",
        operationType: "write",
        target: realFile,
        status: "allowed",
        approvalSource: "write_30m_cached",
        waitMs: 0,
        summary: "写入成功 (+2/-0)",
        decision: {
          verdict: "allowed",
          effect: { kind: "timed", subject: dir, minutes: 30, expiresAt: Date.parse("2026-12-24T11:00:00Z") },
        },
        execution: "succeeded",
        durationMs: 42,
        argsPreview: undefined,
        responsePreview: undefined,
      })
    );

    const readSpy = vi.spyOn(fs, "readFileSync");
    const writeSpy = vi.spyOn(fs, "writeFileSync");
    const existsSpy = vi.spyOn(fs, "existsSync");
    const clockSpy = vi.spyOn(Date, "now");
    let replay: ReturnType<typeof buildActivityReplay>;
    try {
      replay = buildActivityReplay(noPreviewEntry);
    } finally {
      expect(readSpy).not.toHaveBeenCalled();
      expect(writeSpy).not.toHaveBeenCalled();
      expect(existsSpy).not.toHaveBeenCalled();
      expect(clockSpy).not.toHaveBeenCalled();
      readSpy.mockRestore();
      writeSpy.mockRestore();
      existsSpy.mockRestore();
      clockSpy.mockRestore();
    }

    expect(replay.argsPreview).toBeUndefined();
    expect(replay.responsePreview).toBeUndefined();
    expect(replay.hasAnyPreview).toBe(false);
    expect(JSON.stringify(replay)).not.toContain("DISK_SECRET_CONTENT_987654321");
    const combinedText = JSON.stringify(replay);
    expect(combinedText).toContain("不会读取磁盘");
    expect(combinedText).toContain("可能因记录时关闭了内容预览开关");
  });
});
