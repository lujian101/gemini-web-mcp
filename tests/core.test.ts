import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probePublicHealth } from "../src/config.js";
import { AuthStore } from "../src/auth/store.js";
import { HubService } from "../src/core/hub-service.js";
import { ProjectStore } from "../src/core/projects.js";
import { UserConfigStore } from "../src/core/user-config.js";
import { buildAgentSetupPrompt } from "../renderer/src/utils/agentSetupPrompt.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";

class MockPrompter implements ApprovalPrompter {
  public calls: ApprovalPromptRequest[] = [];
  private queue: ApprovalDecision[];

  constructor(decisions: ApprovalDecision[]) {
    this.queue = [...decisions];
  }

  async ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    this.calls.push(request);
    return this.queue.shift() ?? "deny";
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
  expect(regRes.status).toBe(201);
  const regJson = (await regRes.json()) as { client_id: string; client_secret: string };

  const { verifier, challenge } = makePkce();
  const authUrl = new URL(`${baseUrl}/oauth/authorize`);
  authUrl.searchParams.set("client_id", regJson.client_id);
  authUrl.searchParams.set("redirect_uri", "https://oauth-redirect.googleusercontent.com/r/test");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", "mcp.tools offline_access");

  const pageRes = await fetch(authUrl);
  expect(pageRes.status).toBe(200);
  expect(pageRes.headers.get("content-security-policy")).toContain("form-action 'self' https:");
  const html = await pageRes.text();
  const requestId = html.match(/name="request_id" value="([^"]+)"/)![1];

  const submitRes = await fetch(`${baseUrl}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ request_id: requestId, pairing_code: pairingCode }),
    redirect: "manual",
  });
  expect(submitRes.status).toBe(302);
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
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  return tokenJson.access_token;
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
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return { status: res.status, isError: Boolean(body.result.isError), data: JSON.parse(body.result.content[0].text) };
}

// The global prompt each earlier release shipped as its default. A hub-state.json that still
// holds one of these verbatim was never customized and is upgraded to the current default on load.
const FIRST_DEFAULT_GLOBAL_PROMPT = [
  "请遵守以下本地工作协作规范：",
  "1. 开始处理具体项目前，先调用 load_project_context 读取全局与项目提示词。",
  "2. 所有结论必须以通过 MCP 实测读取到的文件内容、搜索结果或 Git 信息为准，不凭记忆猜测。",
  "3. 写入修改或执行本机命令前，先用简洁中文说明目的和影响范围，再发起工具调用等待用户桌面确认。",
].join("\n");

const SECOND_DEFAULT_GLOBAL_PROMPT = [
  "请遵守以下本地工作协作规范：",
  "1. 当对话涉及本地项目或目录时，先调用 load_project_context 获取全局与项目专属规范，并严格遵守。",
  "2. 所有结论必须以通过 MCP 实测读取到的文件内容、搜索结果或 Git 信息为准，不凭记忆猜测文件结构或行号。",
  "3. 需要修改文件或执行本机命令前，先用简洁中文说明目的和影响范围，再调用 write_file 或 run_command 等待用户桌面确认；若用户拒绝，改为口头建议。",
].join("\n");

function writeHubState(stateDir: string, globalPrompt: string, globalPromptEnabled = true): void {
  fs.writeFileSync(
    path.join(stateDir, "hub-state.json"),
    JSON.stringify({ version: 1, globalPrompt, globalPromptEnabled, customRedlines: [], projects: [] }),
    "utf8"
  );
}

describe("gemini-web-mcp HubService V1", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-hub-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const h of hubs.splice(0)) {
      await h.close();
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads numbered UTF-8 pages and preserves command output tails with isolated full logs", async () => {
    const stateDir = makeTempDir();
    const projectDir = makeTempDir();
    const prompter = new MockPrompter(["allow_forever", "allow_once", "allow_once"]);
    const hub = new HubService({ port: 0, stateDir, publicBaseUrl: null, prompter,
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"), log: () => undefined });
    hubs.push(hub);
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    await callTool(baseUrl, token, 1, "list_directory", { directory: projectDir });
    const file = path.join(projectDir, "long.txt");
    const original = Buffer.from("\uFEFF" + "中文😀".repeat(12000) + "\nsecond");
    fs.writeFileSync(file, original);
    const first = await callTool(baseUrl, token, 2, "read_file", { file });
    expect(first.data.content).toMatch(/^1: 中文😀/);
    expect(Buffer.byteLength(first.data.content)).toBeLessThanOrEqual(32768);
    expect(first.data.sha256).toBe(createHash("sha256").update(original).digest("hex"));
    expect(first.data.truncatedReason).toBe("bytes");
    expect(first.data.nextPage.startLine).toBe(1);
    expect(first.data.nextPage.startColumn).toBeGreaterThan(1);
    const next = await callTool(baseUrl, token, 3, "read_file", { file, ...first.data.nextPage });
    expect(next.data.content).toMatch(/^1: /);
    expect((await callTool(baseUrl, token, 4, "read_file", { file, startLine: 3 })).isError).toBe(true);

    fs.writeFileSync(file, "short\n".repeat(500));
    const lines = await callTool(baseUrl, token, 7, "read_file", { file });
    expect(lines.data.truncatedReason).toBe("lines");
    expect(lines.data.endLine).toBe(400);
    expect(lines.data.nextPage).toEqual({ startLine: 401 });

    fs.writeFileSync(path.join(projectDir, "output.cjs"), `process.stdout.write('first\\n' + 'x'.repeat(1000) + '\\n');\nfor (let i = 0; i < 2200; i++) process.stdout.write('x'.repeat(1000) + '\\n');\nprocess.stdout.write('中文 "quoted" tail\\n');\nprocess.stderr.write('y'.repeat(9 * 1024 * 1024) + 'error-tail');\nprocess.exitCode = 7;`);
    const command = process.platform === "win32" ? 'Write-Output \'"quoted"\'\nnode ./output.cjs' : 'echo \'"quoted"\'\nnode ./output.cjs';
    const result = await callTool(baseUrl, token, 5, "run_command", { cwd: projectDir, command });
    expect(result.data.exitCode).toBe(7);
    expect(result.data.stdout).toContain('中文 "quoted" tail');
    expect(result.data.stderr).toContain("error-tail");
    expect(result.data.stdoutTruncated).toBe(true);
    expect(result.data.stderrTruncated).toBe(true);
    expect(result.data.stdoutLogTruncated).toBe(false);
    expect(result.data.stderrLogTruncated).toBe(true);
    expect(fs.statSync(result.data.stderrLogPath).size).toBe(8 * 1024 * 1024);
    const logPath = result.data.stdoutLogPath;
    expect(path.basename(path.dirname(logPath))).toBe("gemini-web-mcp-output");
    expect(fs.statSync(logPath).size).toBeGreaterThan(2 * 1024 * 1024);
    const log = await callTool(baseUrl, token, 6, "read_file", { file: logPath, startLine: 2202 });
    expect(log.data.content).toContain('中文 "quoted" tail');
    expect(prompter.calls).toHaveLength(2);
    const expired = new Date(Date.now() - 25 * 60 * 60 * 1000);
    fs.utimesSync(logPath, expired, expired);
    if (process.platform === "win32") {
      const quoted = await callTool(baseUrl, token, 8, "run_command", { cwd: projectDir,
        command: 'Write-Output \'中文 "双引号"\'\nWrite-Output "$env:PYTHONUTF8 $env:PYTHONIOENCODING"' });
      expect(quoted.data.exitCode).toBe(0);
      expect(quoted.data.stdout).toContain('中文 "双引号"');
      expect(quoted.data.stdout).toContain("1 utf-8");
    } else {
      await callTool(baseUrl, token, 8, "run_command", { cwd: projectDir, command: "echo approved" });
    }
    expect(fs.existsSync(logPath)).toBe(false);
    const unrelated = path.join(path.dirname(logPath), `unrelated-${randomBytes(8).toString("hex")}.txt`);
    fs.writeFileSync(unrelated, "private");
    try {
      const denied = await callTool(baseUrl, token, 9, "read_file", { file: unrelated });
      expect(denied.data.status).toBe("denied");
      expect(prompter.calls).toHaveLength(4);
    } finally {
      fs.unlinkSync(unrelated);
    }
    fs.unlinkSync(result.data.stderrLogPath);
  }, 15000);

  it("terminates command descendants on timeout and HTTP request cancellation", async () => {
    const stateDir = makeTempDir();
    const projectDir = makeTempDir();
    const prompter = new MockPrompter(["allow_once", "allow_once"]);
    const hub = new HubService({ port: 0, stateDir, publicBaseUrl: null, prompter,
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"), log: () => undefined });
    hubs.push(hub);
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const heartbeat = path.join(projectDir, "heartbeat.txt");
    fs.writeFileSync(path.join(projectDir, "child.cjs"), "setInterval(() => require('fs').appendFileSync('heartbeat.txt', '.'), 100); setTimeout(() => process.exit(), 40000);");
    fs.writeFileSync(path.join(projectDir, "parent.cjs"), "require('child_process').spawn(process.execPath, ['child.cjs'], { stdio: 'ignore' }); setInterval(() => {}, 1000); setTimeout(() => process.exit(), 40000);");
    const args = { cwd: projectDir, command: "node ./parent.cjs", timeoutSeconds: 5 };
    const result = await callTool(baseUrl, token, 1, "run_command", args);
    expect(result.data.timedOut).toBe(true);
    const sizeAfterTimeout = fs.statSync(heartbeat).size;
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(fs.statSync(heartbeat).size).toBe(sizeAfterTimeout);

    fs.unlinkSync(heartbeat);
    const controller = new AbortController();
    const request = fetch(`${baseUrl}/mcp`, {
      method: "POST", signal: controller.signal,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_command", arguments: { ...args, timeoutSeconds: 30 } } }),
    }).catch(error => error);
    await vi.waitFor(() => expect(fs.existsSync(heartbeat)).toBe(true), { timeout: 30_000 });
    controller.abort();
    await request;
    await vi.waitFor(() => expect(hub.projectStore.getActivityLog().filter(entry => entry.tool === "run_command")).toHaveLength(2), { timeout: 5000 });
    const sizeAfterAbort = fs.statSync(heartbeat).size;
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(fs.statSync(heartbeat).size).toBe(sizeAfterAbort);
  }, 30_000);

  it("supports pause switch, 13 MCP tools, project prompts, 30m write cache, and mandatory command approval", async () => {
    const stateDir = makeTempDir();
    const projectDir = makeTempDir();
    fs.writeFileSync(path.join(projectDir, "AGENTS.md"), "# Repo Rules\nAlways test.", "utf8");
    fs.writeFileSync(path.join(projectDir, "demo.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(projectDir, ".env"), "SECRET=bad\n", "utf8");

    // Sequence of approvals (the project workspace is registered up front):
    // 1. write_file (create) -> allow_write_30m (grants 30m write cache)
    // 2. run_command #1 -> deny
    // 3. run_command #2 -> allow_once (never cached!)
    const prompter = new MockPrompter(["allow_write_30m", "deny", "allow_once"]);
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter,
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    const pair = hub.createPairingWindow();
    const token = await completeOAuthFlow(baseUrl, pair.code);

    // Register the project workspace first; list_directory then needs no popup.
    hub.projectStore.addProject(projectDir);

    // Pause switch returns 503 on /mcp
    hub.setPaused(true);
    const pausedRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(pausedRes.status).toBe(503);
    hub.setPaused(false);

    // tools/list returns all 13 tools (9 core tools + list_skills + read_skill + list_bridged_tools + call_bridged_tool)
    const listToolsRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const toolsJson = (await listToolsRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(toolsJson.result.tools.map((t) => t.name)).toEqual([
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
    ]);

    // 1. list_directory uses the registered project's cached read approval (no popup)
    const listDir = await callTool(baseUrl, token, 3, "list_directory", { directory: projectDir });
    expect(listDir.data.status).toBe("ok");
    expect(listDir.data.approval).toBe("cached");
    expect(listDir.data.entries.map((e: { path: string }) => e.path)).not.toContain(".env");
    expect(hub.projectStore.listProjectsWithStatus().length).toBe(1);

    // Configure project prompt and verify load_project_context merges global + project + AGENTS.md
    const projId = hub.projectStore.listProjectsWithStatus()[0].id;
    hub.projectStore.updateProject(projId, { projectPrompt: "使用 pnpm test 验证" });
    const ctx = await callTool(baseUrl, token, 4, "load_project_context", { project: projectDir });
    expect(ctx.data.status).toBe("ok");
    expect(ctx.data.mergedText).toContain("全局提示词");
    expect(ctx.data.mergedText).toContain("使用 pnpm test 验证");
    expect(ctx.data.mergedText).toContain("Always test.");

    // 2. read_file, glob & grep_search use cached read approval (no extra prompt)
    const readDemo = await callTool(baseUrl, token, 5, "read_file", {
      file: path.join(projectDir, "demo.ts"),
    });
    expect(readDemo.data.approval).toBe("cached");
    expect(readDemo.data.content).toContain("export const x = 1;");

    const globDemo = await callTool(baseUrl, token, 6, "glob", {
      directory: projectDir,
      pattern: "**/*.ts",
    });
    expect(globDemo.data.files).toEqual(["demo.ts"]);

    const searchDemo = await callTool(baseUrl, token, 7, "grep_search", {
      directory: projectDir,
      query: "export const x",
    });
    expect(searchDemo.data.matches.length).toBe(1);
    expect(prompter.calls.length).toBe(0);

    // 3. write_file -> prompts with diffPreview, allow_write_30m caches write grant
    const createdPath = path.join(projectDir, "notes.txt");
    const write1 = await callTool(baseUrl, token, 8, "write_file", {
      file: createdPath,
      content: "line1\nline2\n",
    });
    expect(write1.data.status).toBe("ok");
    expect(write1.data.approval).toBe("allow_write_30m");
    expect(prompter.calls[0].operationType).toBe("write");
    expect(prompter.calls[0].diffPreview).toContain("+ line1");

    // 4. edit_file within 30m window -> skips popup!
    const write2 = await callTool(baseUrl, token, 9, "edit_file", {
      file: createdPath,
      oldString: "line2",
      newString: "line2-updated",
    });
    expect(write2.data.status).toBe("ok");
    expect(write2.data.approval).toBe("write_30m_cached");
    expect(fs.readFileSync(createdPath, "utf8")).toContain("line2-updated");
    expect(prompter.calls.length).toBe(1);

    // 5. run_command ALWAYS prompts even with read + 30m write grants
    const cmdDeny = await callTool(baseUrl, token, 10, "run_command", {
      cwd: projectDir,
      command: "echo denied-test",
    });
    expect(cmdDeny.data.status).toBe("denied");
    expect(prompter.calls[1].operationType).toBe("command");
    expect(prompter.calls[1].commandPreview).toBe("echo denied-test");

    const cmdAllow = await callTool(baseUrl, token, 11, "run_command", {
      cwd: projectDir,
      command: "echo hello-hub",
    });
    expect(cmdAllow.data.status).toBe("ok");
    expect(cmdAllow.data.exitCode).toBe(0);
    expect(cmdAllow.data.stdout).toContain("hello-hub");
    expect(prompter.calls.length).toBe(3);
  });

  it("keeps the full command text in the activity log and caps extreme lengths with a marker", async () => {
    const stateDir = makeTempDir();
    const projectDir = makeTempDir();
    const prompter = new MockPrompter(["allow_forever", "allow_once", "deny"]);
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter,
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    await callTool(baseUrl, token, 1, "list_directory", { directory: projectDir });

    // A command longer than 80 characters is recorded in full for the desktop audit list.
    const longCommand = `echo ${"x".repeat(120)}`;
    const allowed = await callTool(baseUrl, token, 2, "run_command", { cwd: projectDir, command: longCommand });
    expect(allowed.data.status).toBe("ok");
    expect(hub.projectStore.getActivityLog()[0].target).toBe(`${allowed.data.cwd} > ${longCommand}`);

    // Extremely long commands are cut at a fixed cap with an explicit marker.
    const hugeCommand = `echo ${"y".repeat(5000)}`;
    const denied = await callTool(baseUrl, token, 3, "run_command", { cwd: projectDir, command: hugeCommand });
    expect(denied.data.status).toBe("denied");
    expect(hub.projectStore.getActivityLog()[0].target).toBe(
      `${denied.data.cwd} > ${hugeCommand.slice(0, 4000)} …（已截断，共 ${hugeCommand.length} 字符）`
    );
  });

  it("persists external config.json preferences and switches public URL dynamically", async () => {
    const stateDir = makeTempDir();
    const cfgStore = new UserConfigStore(stateDir);
    expect(fs.existsSync(cfgStore.getConfigPath())).toBe(true);
    expect(cfgStore.get().approvalTimeoutSeconds).toBe(15);

    const updated = cfgStore.update({
      approvalTimeoutSeconds: 999, // clamped to 120
      writeGrantMinutes: 45,
      domainMode: "custom",
      customPublicUrl: "laptop.example.ts.net/",
      debugMode: true,
    });
    expect(updated.approvalTimeoutSeconds).toBe(120);
    expect(updated.writeGrantMinutes).toBe(45);
    expect(updated.customPublicUrl).toBe("https://laptop.example.ts.net");
    expect(updated.debugMode).toBe(true);

    // Re-load from disk and attach to HubService
    const hub = new HubService({
      port: 0,
      stateDir,
      prompter: new MockPrompter([]),
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    await hub.start();
    expect(hub.publicBaseUrl).toBe("https://laptop.example.ts.net");

    hub.updateConfig({
      domainMode: "custom",
      customPublicUrl: "https://laptop-2.example.ts.net",
    });
    expect(hub.publicBaseUrl).toBe("https://laptop-2.example.ts.net");

    // 调试模式开关持久化，并可再次关闭。
    expect(hub.configStore.get().debugMode).toBe(true);
    hub.updateConfig({ debugMode: false });
    expect(hub.configStore.get().debugMode).toBe(false);
  });

  it("migrates legacy v1 config with old default approval timeout to v2 default", () => {
    const stateDir = makeTempDir();
    const configPath = path.join(stateDir, "config.json");
    const writeV1 = (approvalTimeoutSeconds: number) => {
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          version: 1,
          host: "127.0.0.1",
          port: 48800,
          domainMode: "tailscale-auto",
          customPublicUrl: "",
          approvalTimeoutSeconds,
          writeGrantMinutes: 30,
          pairingTtlMinutes: 2,
          launchAtLogin: false,
        })
      );
    };

    // v1 且仍为旧默认 50 秒：迁移为 v2 新默认 15 秒。
    writeV1(50);
    const migrated = new UserConfigStore(stateDir, configPath);
    expect(migrated.get().version).toBe(2);
    expect(migrated.get().approvalTimeoutSeconds).toBe(15);

    // v1 但用户显式设置过非默认值：保持不变。
    writeV1(40);
    const preserved = new UserConfigStore(stateDir, configPath);
    expect(preserved.get().version).toBe(2);
    expect(preserved.get().approvalTimeoutSeconds).toBe(40);
  });

  it("enforces per-project read/write/command modes and selective repo guides", async () => {
    const stateDir = makeTempDir();
    const projectDir = makeTempDir();
    fs.writeFileSync(path.join(projectDir, "AGENTS.md"), "# Agents Rule\nUse agents.", "utf8");
    fs.writeFileSync(path.join(projectDir, "GEMINI.md"), "# Gemini Rule\nUse gemini.", "utf8");
    fs.writeFileSync(path.join(projectDir, "demo.ts"), "export const x = 1;\n", "utf8");

    // The project workspace is registered up front (readMode defaults to auto).
    // Popup sequence:
    // 1. read_file (readMode=ask) -> allow_once
    // 2. read_file (readMode=ask) -> allow_session
    // 3. read_file (readMode=ask, new session after switching away & back) -> deny
    const prompter = new MockPrompter(["allow_once", "allow_session", "deny"]);
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter,
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    hub.projectStore.addProject(projectDir);
    const projId = hub.projectStore.listProjectsWithStatus()[0].id;

    // Snapshot reports repo guide existence & defaults
    const listed = hub.projectStore.listProjectsWithStatus()[0];
    expect(listed.readMode).toBe("auto");
    expect(listed.writeMode).toBe("ask");
    expect(listed.commandMode).toBe("ask");
    expect(listed.repoGuides.map((g) => [g.name, g.exists])).toEqual([
      ["AGENTS.md", true],
      ["CLAUDE.md", false],
      ["GEMINI.md", true],
      ["README.md", false],
    ]);

    // Only attach GEMINI.md when selected
    hub.projectStore.updateProject(projId, {
      enabledRepoGuides: ["GEMINI.md"],
      projectPrompt: "项目提示词",
    });
    const ctx = await callTool(baseUrl, token, 2, "load_project_context", { project: projectDir });
    expect(ctx.data.mergedText).toContain("Use gemini.");
    expect(ctx.data.mergedText).not.toContain("Use agents.");

    // writeMode=auto writes without popup
    hub.projectStore.updateProject(projId, { writeMode: "auto" });
    const autoWrite = await callTool(baseUrl, token, 3, "write_file", {
      file: path.join(projectDir, "auto.txt"),
      content: "hello auto",
    });
    expect(autoWrite.data.status).toBe("ok");
    expect(autoWrite.data.approval).toBe("project_write_auto");
    expect(prompter.calls.length).toBe(0);

    // writeMode=deny blocks immediately without popup
    hub.projectStore.updateProject(projId, { writeMode: "deny" });
    const blockedWrite = await callTool(baseUrl, token, 4, "write_file", {
      file: path.join(projectDir, "blocked.txt"),
      content: "nope",
    });
    expect(blockedWrite.data.status).toBe("blocked");
    expect(fs.existsSync(path.join(projectDir, "blocked.txt"))).toBe(false);
    expect(prompter.calls.length).toBe(0);

    // commandMode=deny blocks immediately without popup
    hub.projectStore.updateProject(projId, { commandMode: "deny" });
    const blockedCmd = await callTool(baseUrl, token, 5, "run_command", {
      cwd: projectDir,
      command: "echo nope",
    });
    expect(blockedCmd.data.status).toBe("blocked");
    expect(prompter.calls.length).toBe(0);

    // readMode=ask prompts each time unless session grant is chosen
    hub.projectStore.updateProject(projId, { readMode: "ask" });
    const ask1 = await callTool(baseUrl, token, 6, "read_file", { file: path.join(projectDir, "demo.ts") });
    expect(ask1.data.status).toBe("ok");
    expect(prompter.calls.length).toBe(1);

    const ask2 = await callTool(baseUrl, token, 7, "read_file", { file: path.join(projectDir, "demo.ts") });
    expect(ask2.data.status).toBe("ok");
    expect(prompter.calls.length).toBe(2);

    // Switching to auto clears session grant; switching back to ask requires popup again
    hub.projectStore.updateProject(projId, { readMode: "auto" });
    hub.projectStore.updateProject(projId, { readMode: "ask" });
    const ask3 = await callTool(baseUrl, token, 8, "read_file", { file: path.join(projectDir, "demo.ts") });
    expect(ask3.data.status).toBe("denied");
    expect(prompter.calls.length).toBe(3);

    // readMode=deny blocks immediately without popup
    hub.projectStore.updateProject(projId, { readMode: "deny" });
    const blockedRead = await callTool(baseUrl, token, 9, "read_file", {
      file: path.join(projectDir, "demo.ts"),
    });
    expect(blockedRead.data.status).toBe("blocked");
    expect(prompter.calls.length).toBe(3);
  });

  it("expires bridge contexts without extending them on access or persisting them", () => {
    const dir = makeTempDir();
    const store = new ProjectStore(dir);
    const project = store.addProject(makeTempDir());
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const key = store.issueBridgeContext(project, "pairing")!;
      expect(store.resolveBridgeContext(key, "other")).toBeUndefined();
      expect(new ProjectStore(dir).resolveBridgeContext(key, "pairing")).toBeUndefined();
      clock.mockReturnValue(now + 30 * 60_000 - 1);
      expect(store.resolveBridgeContext(key, "pairing")).toBe(project);
      clock.mockReturnValue(now + 30 * 60_000);
      expect(store.resolveBridgeContext(key, "pairing")).toBeUndefined();
      const replacement = store.issueBridgeContext(project, "pairing")!;
      store.removeProject(project.id);
      expect(store.resolveBridgeContext(replacement, "pairing")).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  it("isolates temporary file grants and keeps permanent project policy shared", () => {
    const store = new ProjectStore(makeTempDir());
    const root = makeTempDir();
    const project = store.addProject(root);
    store.updateProject(project.id, { readMode: "ask", writeMode: "ask" });
    store.grantDirectoryRead(root, "session", "first");
    store.grantWrite30m(root, 30, "first");
    expect(store.isReadApproved(root, "first")).toBe(true);
    expect(store.isWriteApproved(root, "first")).toBe(true);
    expect(store.isReadApproved(root, "second")).toBe(false);
    expect(store.isWriteApproved(root, "second")).toBe(false);
    store.grantDirectoryRead(root, "session", "second");
    store.grantWrite30m(root, 30, "second");
    expect(store.isReadApproved(root, "second")).toBe(true);
    expect(store.isWriteApproved(root, "second")).toBe(true);
    store.updateProject(project.id, { readMode: "ask", writeMode: "ask" });
    for (const owner of ["first", "second"]) {
      expect(store.isReadApproved(root, owner)).toBe(false);
      expect(store.isWriteApproved(root, owner)).toBe(false);
    }
    store.grantDirectoryRead(root, "forever");
    expect(store.getProject(project.id)?.readMode).toBe("auto");
    expect(store.isReadApproved(root, "second")).toBe(true);
  });

  it("keeps pairing identity across refresh but separates new grants for the same OAuth client", () => {
    const store = new AuthStore({ stateDir: makeTempDir() });
    const input = { clientId: "same-client", scopes: ["mcp.tools", "offline_access"] };
    const first = store.issueTokens(input);
    const second = store.issueTokens(input);
    const pairing = (token: string) => {
      const result = store.verifyAccessToken(token);
      if (!result.ok) throw new Error(result.reason);
      return result.record.pairingId;
    };
    const owner = pairing(first.accessToken);
    expect(owner).toBeTruthy();
    expect(pairing(second.accessToken)).not.toBe(owner);
    const refreshed = store.refresh(first.refreshToken!, input.clientId);
    if (!refreshed.ok) throw new Error("Refresh failed");
    expect(pairing(refreshed.tokens.accessToken)).toBe(owner);
  });

  it("migrates legacy hub-state.json fields without losing project cards", () => {
    const stateDir = makeTempDir();
    const projectDir = makeTempDir();
    fs.writeFileSync(
      path.join(stateDir, "hub-state.json"),
      JSON.stringify({
        version: 1,
        globalPrompt: FIRST_DEFAULT_GLOBAL_PROMPT,
        globalPromptEnabled: true,
        customRedlines: [],
        projects: [
          {
            id: "legacy-1",
            name: "legacy-proj",
            rootPath: projectDir,
            projectPrompt: "旧提示词",
            includeRepoGuides: false,
            createdAt: 1700000000000,
          },
        ],
      }),
      "utf8"
    );

    const store = new ProjectStore(stateDir);
    const projects = store.listProjectsWithStatus();
    expect(projects.length).toBe(1);
    expect(projects[0].readMode).toBe("auto");
    expect(projects[0].writeMode).toBe("ask");
    expect(projects[0].commandMode).toBe("ask");
    expect(projects[0].enabledRepoGuides).toEqual([]);
    expect(projects[0].projectPrompt).toBe("旧提示词");
    expect(store.getGlobalPrompt().prompt).toBe(new ProjectStore(makeTempDir()).getGlobalPrompt().prompt);
  });

  it("upgrades stored copies of earlier default global prompts to the current default", () => {
    const currentDefault = new ProjectStore(makeTempDir()).getGlobalPrompt();
    for (const earlierDefault of [FIRST_DEFAULT_GLOBAL_PROMPT, SECOND_DEFAULT_GLOBAL_PROMPT]) {
      const stateDir = makeTempDir();
      writeHubState(stateDir, earlierDefault, false);
      expect(new ProjectStore(stateDir).getGlobalPrompt()).toEqual({
        prompt: currentDefault.prompt,
        enabled: false,
      });
    }
    // The default must steer Gemini Web to the current tool set (spec: core-tools-hardening).
    for (const tool of ["glob", "grep_search", "read_file", "edit_file", "write_file", "run_command"]) {
      expect(currentDefault.prompt).toContain(tool);
    }
    expect(currentDefault.prompt).not.toContain("search_files");
  });

  it("keeps a customized global prompt exactly as stored", () => {
    const customized = SECOND_DEFAULT_GLOBAL_PROMPT.replace("若用户拒绝，改为口头建议。", "被拒绝后先询问用户再决定。");
    const stateDir = makeTempDir();
    writeHubState(stateDir, customized);
    expect(new ProjectStore(stateDir).getGlobalPrompt()).toEqual({ prompt: customized, enabled: true });
  });

  it("serves the upgraded default over /mcp and the default names only tools the hub exposes", async () => {
    const stateDir = makeTempDir();
    writeHubState(stateDir, SECOND_DEFAULT_GLOBAL_PROMPT);
    const hub = new HubService({ port: 0, stateDir, publicBaseUrl: null, prompter: new MockPrompter([]),
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"), log: () => undefined });
    hubs.push(hub);
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    const ctx = await callTool(baseUrl, token, 1, "load_project_context", {});
    expect(ctx.data.status).toBe("ok");
    expect(ctx.data.globalPrompt).toBe(new ProjectStore(makeTempDir()).getGlobalPrompt().prompt);
    expect(ctx.data.mergedText).toContain(ctx.data.globalPrompt);

    const listToolsRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const toolsJson = (await listToolsRes.json()) as { result: { tools: Array<{ name: string }> } };
    const exposed = toolsJson.result.tools.map((t) => t.name);
    // Bare tool names appear in running Chinese text, so pick out the ASCII identifiers only.
    const mentioned = [...new Set(ctx.data.globalPrompt.match(/\b[a-z][a-z_]*\b/g) ?? [])];
    expect(mentioned).toEqual(expect.arrayContaining(["glob", "grep_search", "edit_file", "write_file", "run_command"]));
    expect(mentioned.filter((name) => !exposed.includes(name))).toEqual([]);
  });

  it("loads config.example.json cleanly with UserConfigStore v2 defaults", () => {
    const stateDir = makeTempDir();
    const exampleSrc = path.resolve(process.cwd(), "config.example.json");
    const targetCfg = path.join(stateDir, "config.json");
    fs.copyFileSync(exampleSrc, targetCfg);

    const store = new UserConfigStore(stateDir, targetCfg);
    const cfg = store.get();
    expect(cfg.version).toBe(2);
    expect(cfg.approvalTimeoutSeconds).toBe(15);
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.port).toBe(48800);
    expect(cfg.domainMode).toBe("tailscale-auto");
    expect(cfg.debugMode).toBe(false);
  });

  it("returns actionable Chinese diagnostics from probePublicHealth across failure modes", async () => {
    const emptyRes = await probePublicHealth(null);
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.error).toContain("尚未获取到公网域名");

    let mode: "404" | "503" | "mismatch" | "ok" = "503";
    const srv = http.createServer((_req, res) => {
      if (mode === "404") {
        res.writeHead(404).end();
        return;
      }
      if (mode === "503") {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ service: mode === "mismatch" ? "other-service" : "gemini-web-mcp" }));
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const addr = srv.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const res503 = await probePublicHealth(base);
      expect(res503.ok).toBe(false);
      expect(res503.error).toContain("HTTP 503");

      mode = "404";
      const res404 = await probePublicHealth(base);
      expect(res404.ok).toBe(false);
      expect(res404.error).toContain("HTTP 404");

      mode = "mismatch";
      const resMismatch = await probePublicHealth(base);
      expect(resMismatch.ok).toBe(false);
      expect(resMismatch.error).toContain("服务标识不匹配");

      mode = "ok";
      const resOk = await probePublicHealth(base);
      expect(resOk.ok).toBe(true);
      expect(resOk.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    const closedRes = await probePublicHealth(base);
    expect(closedRes.ok).toBe(false);
    expect(closedRes.error).toMatch(/公网连接被拒绝|公网探测失败/);
  });

  it("tracks refreshTokenCount when access token expires and resets both on revokeAllTokens", async () => {
    const stateDir = makeTempDir();
    const store = new AuthStore({
      stateDir,
      accessTokenTtlMs: 30,
      refreshTokenTtlMs: 60_000,
    });
    const { client } = store.registerClient({
      clientName: "Gemini",
      redirectUris: ["https://oauth-redirect.googleusercontent.com/r/test"],
    });
    const issued = store.issueTokens({
      clientId: client.clientId,
      scopes: ["mcp.tools", "offline_access"],
    });
    expect(store.tokenCount()).toBe(1);
    expect(store.refreshTokenCount()).toBe(1);

    await new Promise((r) => setTimeout(r, 50));
    expect(store.tokenCount()).toBe(0);
    expect(store.refreshTokenCount()).toBe(1);

    const refreshed = store.refresh(issued.refreshToken!, client.clientId);
    expect(refreshed.ok).toBe(true);
    expect(store.tokenCount()).toBe(1);
    expect(store.refreshTokenCount()).toBe(1);

    store.revokeAllTokens();
    expect(store.tokenCount()).toBe(0);
    expect(store.refreshTokenCount()).toBe(0);
  });

  it("builds Agent auto-setup prompt with local endpoint, safety guardrails, and health check", () => {
    const prompt = buildAgentSetupPrompt({
      host: "127.0.0.1",
      port: 48800,
      publicBaseUrl: null,
      config: {
        version: 2,
        host: "127.0.0.1",
        port: 48800,
        domainMode: "tailscale-auto",
        customPublicUrl: "",
        approvalTimeoutSeconds: 15,
        writeGrantMinutes: 30,
        pairingTtlMinutes: 2,
        launchAtLogin: false,
        debugMode: false,
      },
      tailscale: {
        cliInstalled: true,
        cliPath: "tailscale",
        backendState: "Running",
        online: true,
        machineName: "dev-box",
        tailscaleIp: "100.64.0.1",
        dnsName: null,
        detectedPublicUrl: null,
        hasHttpsCap: false,
        hasFunnelCap: false,
        funnelOn443: false,
        issues: ["no dns"],
        issueCodes: ["no_dns"],
      },
    });

    expect(prompt).toContain("http://127.0.0.1:48800/health");
    expect(prompt).toContain("tailscale funnel reset");
    expect(prompt).toContain(`"attr": ["funnel"]`);
    expect(prompt).toContain("https://<公网域名>/mcp");
    expect(prompt).toContain("MagicDNS=未开启");
  });
});
