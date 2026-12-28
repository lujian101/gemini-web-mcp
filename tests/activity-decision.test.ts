import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import { ProjectStore } from "../src/core/projects.js";
import { resolveCanonicalPath } from "../src/approval/store.js";
import { explainActivity } from "../renderer/src/activityExplanation.js";
import type { ActivityEntry } from "../renderer/src/types.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";

// Evidence behind a local allow or deny. The first two blocks check the recorded evidence and
// its wording on their own; the last block goes through the hub the same way Gemini Web does.

const tempDirs: string[] = [];
const hubs: HubService[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-decision-test-"));
  tempDirs.push(dir);
  return resolveCanonicalPath(dir);
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const hub of hubs.splice(0)) await hub.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function waitFor(condition: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

class ScriptedPrompter implements ApprovalPrompter {
  readonly calls: ApprovalPromptRequest[] = [];
  private readonly queue: ApprovalDecision[];

  constructor(decisions: ApprovalDecision[]) {
    this.queue = [...decisions];
  }

  async ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    this.calls.push(request);
    return this.queue.shift() ?? "deny";
  }
}

/** Answers in a fixed order, each after a pause, so approval waits are visible in the record. */
class DelayedPrompter extends ScriptedPrompter {
  constructor(decisions: ApprovalDecision[], private readonly pauseMs: number) {
    super(decisions);
  }

  override async ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    const decision = await super.ask(request);
    await new Promise((resolve) => setTimeout(resolve, this.pauseMs));
    return decision;
  }
}

interface HeldPopup {
  request: ApprovalPromptRequest;
  decide: (decision: ApprovalDecision) => void;
}

/** Shows every popup at once; the test answers each when it chooses. */
class ConcurrentPrompter implements ApprovalPrompter {
  readonly held: HeldPopup[] = [];

  ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    return new Promise((resolve) => {
      this.held.push({ request, decide: resolve });
    });
  }

  forFile(file: string): HeldPopup {
    const popup = this.held.find((item) => item.request.targetPath === file);
    if (!popup) throw new Error(`No approval window was shown for ${file}`);
    return popup;
  }
}

/** Shows one popup at a time like the desktop window does; `held` only lists windows already shown. */
class QueuedPrompter extends ConcurrentPrompter {
  private tail: Promise<unknown> = Promise.resolve();

  ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    const next = this.tail.then(() => super.ask(request));
    this.tail = next.catch(() => undefined);
    return next;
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
  const pageRes = await fetch(authUrl);
  const html = await pageRes.text();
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
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  return tokenJson.access_token;
}

interface ToolReply {
  isError: boolean;
  text: string;
  data: Record<string, unknown>;
}

async function callTool(
  baseUrl: string,
  token: string,
  id: number,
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
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text: string }> };
    error?: { message: string };
  };
  const text = body.result?.content?.[0]?.text ?? body.error?.message ?? "";
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Plain-text results (SDK rejections) carry no JSON payload.
  }
  return { isError: body.result?.isError === true, text, data };
}

/** Starts a hub with no bridged servers and no skills beyond the empty default root. */
async function startHub(prompter: ApprovalPrompter, configure?: (hub: HubService) => void) {
  const stateDir = makeTempDir();
  const hub = new HubService({
    port: 0,
    stateDir,
    publicBaseUrl: null,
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
  return { hub, baseUrl, token, stateDir };
}

const latest = (hub: HubService, tool: string): ActivityEntry =>
  hub.projectStore.getActivityLog().find((item) => item.tool === tool)!;

function entry(overrides: Partial<ActivityEntry>): ActivityEntry {
  return {
    id: "entry-1",
    timestamp: Date.parse("2026-12-23T10:00:00Z"),
    tool: "read_file",
    operationType: "read",
    target: "D:\\work\\demo\\a.ts",
    projectName: "demo",
    status: "allowed",
    approvalSource: "project_read_auto",
    waitMs: 0,
    summary: "读取第 1-3/3 行",
    decision: { verdict: "allowed", effect: { kind: "standing", subject: "D:\\work\\demo" } },
    execution: "succeeded",
    ...overrides,
  };
}

function lineText(explained: ReturnType<typeof explainActivity>, label: string): string {
  const text = explained.lines.find((line) => line.label === label)?.text;
  expect(text, `缺少「${label}」一行`).toBeTypeOf("string");
  return text!;
}

describe("活动详情用文字说明本机放行与拒绝的来源、作用范围、时间和结果", () => {
  const clock = (ts: number) => new Date(ts).toLocaleTimeString("zh-CN", { hour12: false });

  it("自动放行：指出项目读取策略、覆盖范围与长期有效", () => {
    const explained = explainActivity(entry({ approvalSource: "project_read_auto" }));
    expect(explained.headline).toBe("自动放行");
    expect(explained.incomplete).toBe(false);
    expect(lineText(explained, "判定来源")).toContain("项目「demo」的读取策略为自动允许");
    expect(lineText(explained, "作用范围")).toContain("D:\\work\\demo 及其子目录的读取");
    expect(lineText(explained, "作用范围")).toContain("长期有效");
    expect(lineText(explained, "时间")).toContain("未弹窗");
    expect(lineText(explained, "结果")).toBe("已执行，成功");
  });

  it("临时授权命中：指出锚定目录、仅本次配对与到期时刻", () => {
    const expiresAt = Date.parse("2026-12-23T10:28:00Z");
    const explained = explainActivity(
      entry({
        tool: "write_file",
        operationType: "write",
        approvalSource: "write_30m_cached",
        decision: {
          verdict: "allowed",
          effect: { kind: "timed", subject: "D:\\work\\demo", minutes: 28, expiresAt },
        },
      })
    );
    expect(explained.headline).toBe("临时授权命中");
    expect(lineText(explained, "判定来源")).toContain("限时免确认写入");
    expect(lineText(explained, "作用范围")).toContain("D:\\work\\demo 内文件的写入");
    expect(lineText(explained, "作用范围")).toContain("本次配对");
    expect(lineText(explained, "作用范围")).toContain(`有效至 ${clock(expiresAt)}`);
    expect(lineText(explained, "结果")).toBe("已执行，成功");
  });

  it("人工同意：指出浮窗里的选择、仅本次有效、实际等待与倒计时上限", () => {
    const explained = explainActivity(
      entry({
        tool: "run_command",
        operationType: "command",
        approvalSource: "allow_once",
        waitMs: 3200,
        durationMs: 3400,
        decision: { verdict: "allowed", effect: { kind: "single" }, prompt: { timeoutSeconds: 15 } },
      })
    );
    expect(explained.headline).toBe("人工同意");
    expect(lineText(explained, "判定来源")).toContain("仅本次允许");
    expect(lineText(explained, "作用范围")).toContain("仅本次调用");
    expect(lineText(explained, "时间")).toContain("等待 3.2 秒");
    expect(lineText(explained, "时间")).toContain("15 秒");
    expect(lineText(explained, "结果")).toBe("已执行，成功");
  });

  it("选择「本次会话允许」或「记住此目录」时，说明本次放行之外还签发了什么授权", () => {
    const session = explainActivity(
      entry({
        approvalSource: "allow_session",
        waitMs: 2600,
        decision: {
          verdict: "allowed",
          effect: { kind: "single" },
          prompt: { timeoutSeconds: 15 },
          issued: { kind: "session", subject: "D:\\work\\demo", anchor: "project" },
        },
      })
    );
    expect(session.headline).toBe("人工同意");
    expect(lineText(session, "判定来源")).toContain("本次会话允许");
    expect(lineText(session, "作用范围")).toContain("仅本次调用");
    expect(lineText(session, "作用范围")).toContain("D:\\work\\demo 及其子目录的读取，本次配对会话内有效");
    expect(lineText(session, "作用范围")).toContain("项目读取策略不变");

    const remembered = explainActivity(
      entry({
        approvalSource: "allow_forever",
        decision: {
          verdict: "allowed",
          effect: { kind: "single" },
          prompt: { timeoutSeconds: 15 },
          issued: { kind: "standing", subject: "D:\\work\\demo", anchor: "project" },
        },
      })
    );
    expect(lineText(remembered, "作用范围")).toContain("长期有效，对所有已配对连接生效");
    expect(lineText(remembered, "作用范围")).toContain("切换为自动允许");
  });

  it("选择限时免确认写入时，按实际分钟数说明签发的授权，写入失败则说明未签发", () => {
    const expiresAt = Date.parse("2026-12-23T10:45:00Z");
    const issued = explainActivity(
      entry({
        operationType: "write",
        approvalSource: "allow_write_30m",
        decision: {
          verdict: "allowed",
          effect: { kind: "single" },
          prompt: { timeoutSeconds: 15 },
          issued: { kind: "timed", subject: "D:\\work\\demo", minutes: 45, expiresAt },
        },
      })
    );
    expect(lineText(issued, "判定来源")).toContain("允许 45 分钟免确认写入");
    expect(lineText(issued, "作用范围")).toContain(`有效至 ${clock(expiresAt)}`);

    const notIssued = explainActivity(
      entry({
        operationType: "write",
        status: "error",
        approvalSource: "allow_write_30m",
        execution: "failed",
        decision: { verdict: "allowed", effect: { kind: "single" }, prompt: { timeoutSeconds: 15 } },
      })
    );
    expect(lineText(notIssued, "作用范围")).toContain("本次未签发");
  });

  it("拒绝：指出是用户拒绝、不留授权、未执行", () => {
    const explained = explainActivity(
      entry({
        status: "denied",
        approvalSource: "deny",
        waitMs: 5100,
        decision: { verdict: "denied", prompt: { timeoutSeconds: 15 } },
        execution: "not_run",
      })
    );
    expect(explained.headline).toBe("人工拒绝");
    expect(lineText(explained, "判定来源")).toContain("拒绝");
    expect(lineText(explained, "作用范围")).toContain("不留存授权");
    expect(lineText(explained, "结果")).toBe("未执行");
  });

  it("超时：指出倒计时上限、自动拒绝、未执行", () => {
    const explained = explainActivity(
      entry({
        status: "denied",
        approvalSource: "timeout",
        waitMs: 15000,
        decision: { verdict: "denied", prompt: { timeoutSeconds: 15 } },
        execution: "not_run",
      })
    );
    expect(explained.headline).toBe("超时拒绝");
    expect(lineText(explained, "判定来源")).toContain("15 秒");
    expect(lineText(explained, "判定来源")).toContain("超时");
    expect(lineText(explained, "作用范围")).toContain("不留存授权");
    expect(lineText(explained, "时间")).toContain("等待 15 秒");
    expect(lineText(explained, "结果")).toBe("未执行");
  });

  it("放行后执行失败与结果未知分开说明，并带上失败原因", () => {
    const failed = explainActivity(
      entry({ status: "error", execution: "failed", summary: "父目录在等待确认期间已被移除" })
    );
    expect(failed.headline).toBe("自动放行");
    expect(lineText(failed, "结果")).toBe("已尝试执行，未成功：父目录在等待确认期间已被移除");
    expect(failed.lines.map((line) => line.label)).toEqual(["判定来源", "作用范围", "时间", "结果"]);

    const unknown = explainActivity(entry({ status: "error", execution: "unknown", summary: "调用超时" }));
    expect(lineText(unknown, "结果")).toContain("未知");
  });

  it("请求在进入权限判定前结束时如实说明，不编造判定", () => {
    const explained = explainActivity(
      entry({ status: "error", approvalSource: "not_decided", decision: undefined, execution: "not_run", summary: "目录不存在" })
    );
    expect(explained.headline).toBe("未进入权限判定");
    expect(explained.incomplete).toBe(false);
    expect(lineText(explained, "判定来源")).toContain("未进入权限判定");
    expect(lineText(explained, "判定来源")).toContain("目录不存在");
    expect(lineText(explained, "作用范围")).toContain("未产生授权");
    expect(lineText(explained, "结果")).toBe("未执行");
  });

  it("旧版本写入的记录显示信息不足，只转述当时记下的来源", () => {
    const explained = explainActivity(
      entry({ approvalSource: "cached", decision: undefined, execution: undefined })
    );
    expect(explained.headline).toBe("信息不足");
    expect(explained.incomplete).toBe(true);
    expect(lineText(explained, "判定说明")).toContain("旧版本");
    expect(lineText(explained, "判定说明")).toContain("目录已授权，免弹窗");
    expect(explained.lines).toHaveLength(1);
  });

  it("遇到没见过的来源代号时仍按已记录的范围说明，不抛错", () => {
    const explained = explainActivity(
      entry({
        approvalSource: "some_future_rule",
        decision: { verdict: "allowed", effect: { kind: "session", subject: "D:\\work\\demo" } },
      })
    );
    expect(lineText(explained, "判定来源")).toContain("some_future_rule");
    expect(lineText(explained, "作用范围")).toContain("D:\\work\\demo");
  });
});

describe("存储层按裁决当时给出读取、限时写入与红线的判定依据", () => {
  it("读取判定指出是项目自动策略、项目会话放行、长期授权目录还是会话授权目录在放行", () => {
    const store = new ProjectStore(makeTempDir());
    const autoDir = makeTempDir();
    const askDir = makeTempDir();
    const foreverDir = makeTempDir();
    const sessionDir = makeTempDir();
    const denyDir = makeTempDir();
    const untouchedDir = makeTempDir();

    store.addProject(autoDir);
    store.updateProject(store.addProject(askDir).id, { readMode: "ask" });
    store.addDirectoryGrant(foreverDir);
    store.grantDirectoryRead(sessionDir, "session", "pairing-A");
    store.updateProject(store.addProject(denyDir).id, { readMode: "deny" });

    expect(store.resolveReadApproval(path.join(autoDir, "src", "a.ts"), "pairing-B")).toEqual({
      kind: "project_auto",
      rootPath: autoDir,
    });
    // An ask project only reads once its own pairing holds a session grant; the policy itself is untouched.
    expect(store.resolveReadApproval(askDir, "pairing-A")).toBeNull();
    store.grantDirectoryRead(askDir, "session", "pairing-A");
    expect(store.resolveReadApproval(path.join(askDir, "a.ts"), "pairing-A")).toEqual({
      kind: "project_session",
      rootPath: askDir,
    });
    expect(store.getProject(store.findProjectForPath(askDir)!.id)?.readMode).toBe("ask");
    expect(store.resolveReadApproval(path.join(askDir, "a.ts"), "pairing-B")).toBeNull();
    // A remembered directory serves every pairing; a session directory only the one that was granted.
    expect(store.resolveReadApproval(path.join(foreverDir, "a.ts"), "pairing-B")).toEqual({
      kind: "directory_forever",
      rootPath: foreverDir,
    });
    expect(store.resolveReadApproval(sessionDir, "pairing-A")).toEqual({
      kind: "directory_session",
      rootPath: sessionDir,
    });
    expect(store.resolveReadApproval(sessionDir, "pairing-B")).toBeNull();

    for (const pairing of ["pairing-A", "pairing-B"]) {
      expect(store.resolveReadApproval(denyDir, pairing)).toBeNull();
      expect(store.resolveReadApproval(untouchedDir, pairing)).toBeNull();
      // The boolean gate stays the single source of truth for whether the read goes ahead.
      for (const dir of [autoDir, askDir, foreverDir, sessionDir, denyDir, untouchedDir]) {
        expect(store.isReadApproved(dir, pairing)).toBe(store.resolveReadApproval(dir, pairing) !== null);
      }
    }
  });

  it("只有真正放行时才更新最近访问时间", () => {
    const store = new ProjectStore(makeTempDir());
    const askDir = makeTempDir();
    const project = store.addProject(askDir);
    store.updateProject(project.id, { readMode: "ask" });
    const issuedAt = project.lastAccessedAt! + 5000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(issuedAt);
    store.grantDirectoryRead(askDir, "session", "pairing-A");
    const afterGrant = store.getProject(project.id)!.lastAccessedAt;
    expect(afterGrant).toBe(issuedAt);

    // A pairing without the session grant is turned away and leaves the access time alone.
    clock.mockReturnValue(issuedAt + 1000);
    expect(store.resolveReadApproval(askDir, "pairing-B")).toBeNull();
    expect(store.getProject(project.id)?.lastAccessedAt).toBe(afterGrant);

    clock.mockReturnValue(issuedAt + 2000);
    expect(store.resolveReadApproval(askDir, "pairing-A")).toEqual({ kind: "project_session", rootPath: askDir });
    expect(store.getProject(project.id)?.lastAccessedAt).toBe(issuedAt + 2000);
  });

  it("限时写入授权返回锚定目录与到期时刻，缓存命中时按配对报出同一依据", () => {
    const stateDir = makeTempDir();
    const store = new ProjectStore(stateDir);
    const projectDir = makeTempDir();
    const looseDir = makeTempDir();
    store.addProject(projectDir);
    const issuedAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(issuedAt);

    // Inside a project the grant is anchored at the project root, not at the file's own folder.
    expect(store.grantWrite30m(path.join(projectDir, "src", "deep"), 45, "pairing-A")).toEqual({
      rootPath: projectDir,
      minutes: 45,
      expiresAt: issuedAt + 45 * 60_000,
    });
    // Outside any project or grant it is anchored at the directory that was approved itself.
    store.grantWrite30m(looseDir, 10, "pairing-A");

    expect(store.resolveTimedWriteGrant(path.join(projectDir, "docs", "other", "f.ts"), "pairing-A")).toEqual({
      rootPath: projectDir,
      minutes: 45,
      expiresAt: issuedAt + 45 * 60_000,
    });
    expect(store.resolveTimedWriteGrant(path.join(looseDir, "g.ts"), "pairing-A")).toEqual({
      rootPath: looseDir,
      minutes: 10,
      expiresAt: issuedAt + 10 * 60_000,
    });
    // Timed write grants belong to the pairing that was approved.
    expect(store.resolveTimedWriteGrant(projectDir, "pairing-B")).toBeNull();
    expect(store.isWriteApproved(projectDir, "pairing-A")).toBe(true);
    expect(store.isWriteApproved(projectDir, "pairing-B")).toBe(false);

    clock.mockReturnValue(issuedAt + 10 * 60_000);
    expect(store.resolveTimedWriteGrant(path.join(looseDir, "g.ts"), "pairing-A")).toBeNull();
    clock.mockReturnValue(issuedAt + 45 * 60_000);
    expect(store.resolveTimedWriteGrant(projectDir, "pairing-A")).toBeNull();
    clock.mockRestore();
  });

  it("红线判定区分内置规则与自定义屏蔽规则", () => {
    const store = new ProjectStore(makeTempDir());
    const dir = makeTempDir();

    expect(store.checkCombinedRedline(path.join(dir, "plain.ts"))).toEqual({ blocked: false });
    expect(store.checkCombinedRedline(path.join(dir, ".ssh", "id_rsa"))).toMatchObject({
      blocked: true,
      origin: "builtin",
    });

    store.setCustomRedlines(["secret-area"]);
    expect(store.checkCombinedRedline(path.join(dir, "secret-area", "x.ts"))).toMatchObject({
      blocked: true,
      origin: "custom",
    });
    expect(store.checkCombinedRedline(path.join(dir, ".ssh", "id_rsa"))).toMatchObject({
      blocked: true,
      origin: "builtin",
    });
  });
});

describe("经真实配对到达本机的每次工具请求都带着判定依据与执行结果", () => {
  it("五种样例分别说明来源、作用范围、时间与结果，拒绝与超时均未执行", async () => {
    const projectDir = makeTempDir();
    fs.writeFileSync(path.join(projectDir, "demo.ts"), "export const a = 1;\n", "utf8");
    const projectRoot = resolveCanonicalPath(projectDir);
    const prompter = new DelayedPrompter(["allow_write_30m", "deny", "timeout", "allow_once", "allow_once"], 25);
    const { hub, baseUrl, token } = await startHub(prompter, (hub) => {
      hub.updateConfig({ writeGrantMinutes: 20 });
      hub.projectStore.addProject(projectDir);
    });
    const log = () => hub.projectStore.getActivityLog();

    // 1. 自动放行：项目的读取策略本身允许，没有弹窗。
    await callTool(baseUrl, token, 1, "read_file", { file: path.join(projectDir, "demo.ts") });
    const auto = latest(hub, "read_file");
    expect(prompter.calls).toHaveLength(0);
    expect(auto).toMatchObject({
      status: "allowed",
      approvalSource: "project_read_auto",
      waitMs: 0,
      execution: "succeeded",
      decision: { verdict: "allowed", effect: { kind: "standing", subject: projectRoot, anchor: "project" } },
    });

    // 2. 人工同意：浮窗里选了限时免确认写入，按配置签发 20 分钟而不是写死的 30 分钟。
    const firstFile = path.join(projectDir, "one.txt");
    const askedAt = Date.now();
    await callTool(baseUrl, token, 2, "write_file", { file: firstFile, content: "one\n" });
    const consent = latest(hub, "write_file");
    const grantedUntil = (consent.decision?.issued as { expiresAt: number }).expiresAt;
    expect(consent).toMatchObject({
      status: "allowed",
      approvalSource: "allow_write_30m",
      execution: "succeeded",
      decision: {
        verdict: "allowed",
        effect: { kind: "single" },
        prompt: { timeoutSeconds: 15 },
        issued: { kind: "timed", subject: projectRoot, minutes: 20, expiresAt: grantedUntil },
      },
    });
    expect(grantedUntil).toBeGreaterThanOrEqual(askedAt + 20 * 60_000);
    // The wait is the time the window was open, not the whole request.
    expect(consent.waitMs).toBeGreaterThanOrEqual(20);
    expect(consent.durationMs).toBeGreaterThanOrEqual(consent.waitMs);

    // 3. 临时授权命中：同一范围内的第二次写入免弹窗，报出同一份授权的到期时刻。
    await callTool(baseUrl, token, 3, "write_file", { file: path.join(projectDir, "two.txt"), content: "two\n" });
    const cached = latest(hub, "write_file");
    expect(prompter.calls).toHaveLength(1);
    expect(cached).toMatchObject({
      status: "allowed",
      approvalSource: "write_30m_cached",
      waitMs: 0,
      execution: "succeeded",
      decision: {
        verdict: "allowed",
        effect: { kind: "timed", subject: projectRoot, minutes: 20, expiresAt: grantedUntil },
      },
    });

    // 4. 拒绝：收回限时授权后再次询问，用户拒绝。
    hub.projectStore.revokeWriteForProject(hub.projectStore.findProjectForPath(projectRoot)!.id);
    const deniedFile = path.join(projectDir, "three.txt");
    const deniedReply = await callTool(baseUrl, token, 4, "write_file", { file: deniedFile, content: "three\n" });
    const denied = latest(hub, "write_file");
    expect(deniedReply.data.status).toBe("denied");
    expect(denied).toMatchObject({
      status: "denied",
      approvalSource: "deny",
      execution: "not_run",
      decision: { verdict: "denied", prompt: { timeoutSeconds: 15 } },
    });
    expect(fs.existsSync(deniedFile)).toBe(false);

    // 5. 超时：浮窗倒计时内没有选择，按超时拒绝。
    const timedOutFile = path.join(projectDir, "four.txt");
    const timedOutReply = await callTool(baseUrl, token, 5, "write_file", {
      file: timedOutFile,
      content: "four\n",
    });
    const timedOut = latest(hub, "write_file");
    expect(timedOutReply.data.status).toBe("denied");
    expect(timedOut).toMatchObject({
      status: "denied",
      approvalSource: "timeout",
      execution: "not_run",
      decision: { verdict: "denied", prompt: { timeoutSeconds: 15 } },
    });
    expect(fs.existsSync(timedOutFile)).toBe(false);
    expect(fs.readdirSync(projectDir).sort()).toEqual(["demo.ts", "one.txt", "two.txt"]);

    expect([auto, consent, cached, denied, timedOut].map((item) => explainActivity(item).headline)).toEqual([
      "自动放行",
      "人工同意",
      "临时授权命中",
      "人工拒绝",
      "超时拒绝",
    ]);
    expect(JSON.stringify(log())).not.toContain(token);

    // 人工同意命令：退出码非零时放行不变，执行结果标为未成功。
    await callTool(baseUrl, token, 6, "run_command", { cwd: projectDir, command: "echo hello" });
    expect(latest(hub, "run_command")).toMatchObject({
      status: "allowed",
      approvalSource: "allow_once",
      execution: "succeeded",
      decision: { verdict: "allowed", effect: { kind: "single" }, prompt: { timeoutSeconds: 15 } },
    });
    await callTool(baseUrl, token, 7, "run_command", { cwd: projectDir, command: "exit 3" });
    expect(latest(hub, "run_command")).toMatchObject({
      status: "allowed",
      approvalSource: "allow_once",
      execution: "failed",
    });
  }, 30_000);

  it("后弹出的审批先答复时，并发请求仍各记各的判定、参数与返回", async () => {
    const projectDir = makeTempDir();
    const prompter = new ConcurrentPrompter();
    const { hub, baseUrl, token } = await startHub(prompter, (hub) =>
      hub.projectStore.addProject(projectDir)
    );
    const fileA = path.join(projectDir, "a.txt");
    const fileB = path.join(projectDir, "b.txt");

    const callA = callTool(baseUrl, token, 1, "write_file", { file: fileA, content: "AAA\n" });
    const callB = callTool(baseUrl, token, 2, "write_file", { file: fileB, content: "BBB\n" });
    await waitFor(() => prompter.held.length === 2, "both approval windows");
    prompter.forFile(fileB).decide("allow_once");
    const replyB = await callB;
    prompter.forFile(fileA).decide("deny");
    const replyA = await callA;

    expect(replyA.data.status).toBe("denied");
    expect(replyB.data.status).toBe("ok");
    const entries = hub.projectStore.getActivityLog();
    expect(entries).toHaveLength(2);
    const entryA = entries.find((item) => item.target === fileA)!;
    const entryB = entries.find((item) => item.target === fileB)!;
    expect(entryA).toMatchObject({
      status: "denied",
      approvalSource: "deny",
      execution: "not_run",
      decision: { verdict: "denied" },
    });
    expect(entryB).toMatchObject({
      status: "allowed",
      approvalSource: "allow_once",
      execution: "succeeded",
      decision: { verdict: "allowed", effect: { kind: "single" } },
    });
    expect(entryA.argsPreview).toContain("AAA");
    expect(entryA.argsPreview).not.toContain("BBB");
    expect(entryB.argsPreview).toContain("BBB");
    expect(entryB.argsPreview).not.toContain("AAA");
    expect(entryA.responsePreview).toContain("denied");
    expect(entryB.responsePreview).not.toContain("denied");
    expect(fs.existsSync(fileA)).toBe(false);
    expect(fs.readFileSync(fileB, "utf8")).toBe("BBB\n");
  });

  it("桌面浮窗逐个弹出时，排队的并发请求不会串用前一个请求的授权", async () => {
    const projectDir = makeTempDir();
    const looseDir = makeTempDir();
    const projectRoot = resolveCanonicalPath(projectDir);
    const prompter = new QueuedPrompter();
    const { hub, baseUrl, token } = await startHub(prompter, (hub) =>
      hub.projectStore.addProject(projectDir)
    );
    const inProject = path.join(projectDir, "queued-a.txt");
    const outside = path.join(looseDir, "queued-b.txt");
    const answer = (index: number) =>
      prompter.held[index].decide(prompter.held[index].request.targetPath === inProject ? "allow_write_30m" : "deny");

    const first = callTool(baseUrl, token, 1, "write_file", { file: inProject, content: "AAAA\n" });
    const second = callTool(baseUrl, token, 2, "write_file", { file: outside, content: "BBBB\n" });
    // Only one window exists at a time; the other request waits without being shown.
    await waitFor(() => prompter.held.length === 1, "the first approval window");
    expect(prompter.held).toHaveLength(1);
    answer(0);
    await waitFor(() => prompter.held.length === 2, "the second approval window");
    answer(1);
    await Promise.all([first, second]);

    const entryIn = hub.projectStore.getActivityLog().find((item) => item.target === inProject)!;
    const entryOut = hub.projectStore.getActivityLog().find((item) => item.target === outside)!;
    // The timed grant from the first request is anchored at the project and never covers the loose directory.
    expect(entryIn).toMatchObject({
      status: "allowed",
      approvalSource: "allow_write_30m",
      execution: "succeeded",
      decision: { issued: { kind: "timed", subject: projectRoot } },
    });
    expect(entryOut).toMatchObject({
      status: "denied",
      approvalSource: "deny",
      execution: "not_run",
      decision: { verdict: "denied" },
    });
    expect(entryIn.argsPreview).not.toContain("BBBB");
    expect(entryOut.argsPreview).not.toContain("AAAA");
    expect(fs.readFileSync(inProject, "utf8")).toBe("AAAA\n");
    expect(fs.existsSync(outside)).toBe(false);
  });

  it("每个到达本机的请求恰好留下一条记录：找不到目标、参数不合法、工具不存在都不编造判定", async () => {
    const projectDir = makeTempDir();
    fs.writeFileSync(path.join(projectDir, "demo.ts"), "line 1\nline 2\n", "utf8");
    const prompter = new ScriptedPrompter([]);
    const { hub, baseUrl, token } = await startHub(prompter, (hub) =>
      hub.projectStore.addProject(projectDir)
    );
    const log = () => hub.projectStore.getActivityLog();
    let requestId = 0;
    const oneMore = async (name: string, args: Record<string, unknown>) => {
      const before = log().length;
      const reply = await callTool(baseUrl, token, (requestId += 1), name, args);
      expect(log(), `${name} 应恰好新增一条记录`).toHaveLength(before + 1);
      return { entry: log()[0], reply };
    };

    const missingDir = await oneMore("list_directory", { directory: path.join(projectDir, "missing") });
    expect(missingDir.reply.data.status).toBe("not_found");
    expect(missingDir.entry).toMatchObject({
      tool: "list_directory",
      operationType: "read",
      status: "error",
      approvalSource: "not_decided",
      waitMs: 0,
      execution: "not_run",
    });
    expect(missingDir.entry.target).toBe(path.join(projectDir, "missing"));
    expect(missingDir.entry.summary).toContain("目录不存在");
    expect(missingDir.entry.decision).toBeUndefined();

    const unknownTool = await oneMore("write_files", { file: path.join(projectDir, "typo.txt"), content: "x\n" });
    expect(unknownTool.reply.isError).toBe(true);
    expect(unknownTool.entry).toMatchObject({
      tool: "write_files",
      operationType: "unknown",
      approvalSource: "not_decided",
      execution: "not_run",
    });
    expect(unknownTool.entry.target).toContain("typo.txt");

    // Arguments the schema rejects never reach a handler; the record keeps what was asked, minus credentials.
    const secret = "55678258-c92c-427e-8d87-c25bdc5fe117";
    const invalid = await oneMore("call_bridged_tool", { server: "demo", tool: 42, projectContext: secret });
    expect(invalid.reply.text).toContain("Invalid arguments");
    expect(invalid.entry).toMatchObject({
      tool: "call_bridged_tool",
      approvalSource: "not_decided",
      execution: "not_run",
    });
    expect(invalid.entry.argsPreview).toContain('"tool": 42');
    expect(JSON.stringify(log())).not.toContain(secret);

    const missingEdit = await oneMore("edit_file", {
      file: path.join(projectDir, "absent.txt"),
      oldString: "a",
      newString: "b",
    });
    expect(missingEdit.entry).toMatchObject({
      tool: "edit_file",
      status: "error",
      approvalSource: "not_decided",
      execution: "not_run",
    });
    expect(missingEdit.entry.summary).toContain("目标文件不存在");

    const stale = await oneMore("write_file", {
      file: path.join(projectDir, "demo.ts"),
      content: "x\n",
      expectedSha256: "0".repeat(64),
    });
    expect(stale.entry).toMatchObject({ approvalSource: "not_decided", execution: "not_run" });
    expect(stale.entry.summary).toContain("文件版本冲突");

    const catalog = await oneMore("list_bridged_tools", {});
    expect(catalog.entry).toMatchObject({
      tool: "list_bridged_tools",
      status: "allowed",
      approvalSource: "bridge_catalog",
      waitMs: 0,
      execution: "succeeded",
      decision: { verdict: "allowed", effect: { kind: "exempt" } },
    });

    // Approved by the project's read policy, then the read itself failed.
    const tooFar = await oneMore("read_file", { file: path.join(projectDir, "demo.ts"), startLine: 99 });
    expect(tooFar.reply.data.status).toBe("error");
    expect(tooFar.entry).toMatchObject({
      tool: "read_file",
      status: "error",
      approvalSource: "project_read_auto",
      execution: "failed",
      decision: { verdict: "allowed" },
    });
    expect(tooFar.entry.summary).toContain("超出文件总行数");

    expect(prompter.calls).toEqual([]);
    expect(fs.readFileSync(path.join(projectDir, "demo.ts"), "utf8")).toBe("line 1\nline 2\n");
  });
  it("关闭内容预览开关后不保存参数与返回原文，但仍记录判定依据与执行结果", async () => {
    const projectDir = makeTempDir();
    const { hub, baseUrl, token } = await startHub(new ScriptedPrompter([]), (hub) => {
      hub.updateConfig({ recordPayloadPreview: false });
      hub.projectStore.addProject(projectDir);
    });

    await callTool(baseUrl, token, 1, "write_file", { file: path.join(projectDir, "a.txt"), content: "a\n" });
    const denied = latest(hub, "write_file");
    expect(denied).toMatchObject({
      status: "denied",
      approvalSource: "deny",
      execution: "not_run",
      decision: { verdict: "denied", prompt: { timeoutSeconds: 15 } },
    });
    expect(denied.argsPreview).toBeUndefined();
    expect(denied.responsePreview).toBeUndefined();
  });

  it("判定依据与执行结果随活动记录落盘，重启后保留并受 100 条滚动上限约束", async () => {
    const projectDir = makeTempDir();
    const { hub, baseUrl, token, stateDir } = await startHub(new ScriptedPrompter(["allow_once"]), (hub) =>
      hub.projectStore.addProject(projectDir)
    );
    await callTool(baseUrl, token, 1, "write_file", { file: path.join(projectDir, "a.txt"), content: "a\n" });
    const recorded = latest(hub, "write_file");
    await hub.close();

    const reloaded = new ProjectStore(stateDir).getActivityLog();
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]).toMatchObject({
      decision: { verdict: "allowed", effect: { kind: "single" }, prompt: { timeoutSeconds: 15 } },
      execution: "succeeded",
    });
    expect(reloaded[0].argsPreview).toBe(recorded.argsPreview);

    // The rolling cap is unchanged and applies to the new fields like to any other.
    const cappedDir = makeTempDir();
    const store = new ProjectStore(cappedDir);
    for (let index = 1; index <= 105; index++) {
      store.recordActivity({
        tool: "read_file",
        operationType: "read",
        target: `file-${index}.ts`,
        status: "denied",
        approvalSource: "deny",
        waitMs: index,
        summary: `第 ${index} 次拒绝`,
        decision: { verdict: "denied", prompt: { timeoutSeconds: 15 } },
        execution: "not_run",
      });
    }
    store.flushActivities();
    const capped = new ProjectStore(cappedDir).getActivityLog();
    expect(capped).toHaveLength(100);
    expect(capped[0]).toMatchObject({ target: "file-105.ts", execution: "not_run" });
    expect(capped[99]).toMatchObject({ target: "file-6.ts", execution: "not_run" });
  });

  it("旧版本写入的记录原样读回，在详情里显示信息不足", () => {
    const stateDir = makeTempDir();
    fs.writeFileSync(
      path.join(stateDir, "activity-log.json"),
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: "legacy-1",
            timestamp: Date.parse("2026-12-20T08:00:00Z"),
            tool: "read_file",
            operationType: "read",
            target: "D:\\old\\a.ts",
            status: "allowed",
            approvalSource: "cached",
            waitMs: 0,
            summary: "读取第 1-3/3 行",
          },
        ],
      }),
      "utf8"
    );
    const entry = new ProjectStore(stateDir).getActivityLog()[0];
    expect(entry.decision).toBeUndefined();
    expect(entry.execution).toBeUndefined();
    expect(explainActivity(entry)).toMatchObject({ headline: "信息不足", incomplete: true });
  });
});
