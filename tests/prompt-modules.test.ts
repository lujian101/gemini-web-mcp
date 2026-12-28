import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import { RuntimeEnvironmentProbe } from "../src/core/runtime-environment.js";
import { ToolchainProbe } from "../src/core/toolchain.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";

class MockPrompter implements ApprovalPrompter {
  public calls: ApprovalPromptRequest[] = [];
  private queue: ApprovalDecision[];

  constructor(decisions: ApprovalDecision[] = []) {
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
  const body = (await res.json()) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  return {
    status: res.status,
    isError: Boolean(body.result.isError),
    data: JSON.parse(body.result.content[0].text),
  };
}

describe("组合全局和项目规范并保留旧配置", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(prefix = "gemini-prompt-modules-"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const hub of hubs.splice(0)) await hub.close();
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function createHub(stateDir: string, options: { prompter?: MockPrompter } = {}) {
    const runtimeEnvironment = new RuntimeEnvironmentProbe({
      platform: "win32",
      release: "10.0.19045",
      arch: "x64",
      now: () => Date.UTC(2026, 11, 24, 3, 0, 0),
      runProbe: async () => ({
        stdout: "PS_VERSION=5.1.19041.7940\r\nPS_EDITION=Desktop\r\n",
        exitCode: 0,
        failed: false,
      }),
    });
    const toolchainProbe = new ToolchainProbe({
      platform: "win32",
      now: () => Date.UTC(2026, 11, 24, 3, 0, 0),
      runProbe: async (invocation) => {
        if (invocation.toolId === "node") {
          return { stdout: "v22.14.0\n", exitCode: 0, failed: false };
        }
        return { stdout: "", exitCode: null, missing: true, failed: true };
      },
    });
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: options.prompter ?? new MockPrompter(),
      runtimeEnvironment,
      toolchainProbe,
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      mcpBridgeOptions: {
        discoveryHomeDir: path.join(stateDir, "empty-home"),
        discoveryAppDataDir: path.join(stateDir, "empty-appdata"),
      },
      log: () => undefined,
    });
    hubs.push(hub);
    return hub;
  }

  it("v2 旧配置升级后未编辑项目的正文、顺序与预览逐字一致，停用、重排和限长在预览与实际返回同步体现", async () => {
    const stateDir = makeTempDir();
    const projectDir = makeTempDir("gemini-pm-project-a-");
    const grantDir = makeTempDir("gemini-pm-grant-");
    fs.writeFileSync(path.join(projectDir, "AGENTS.md"), "# Rules A\nUse pnpm.\n", "utf8");
    fs.writeFileSync(path.join(grantDir, "AGENTS.md"), "# Grant Rules\nGrant only.\n", "utf8");

    fs.writeFileSync(
      path.join(stateDir, "hub-state.json"),
      JSON.stringify({
        version: 2,
        globalPrompt: "旧全局规范：先核对目录。",
        globalPromptEnabled: true,
        customRedlines: [],
        projects: [
          {
            id: "proj-a",
            name: "project-a",
            rootPath: projectDir,
            projectPrompt: "项目 A 专属规范：使用 pnpm test。",
            readMode: "auto",
            writeMode: "ask",
            commandMode: "ask",
            enabledRepoGuides: ["AGENTS.md"],
            createdAt: 1700000000000,
          },
        ],
        directoryGrants: [
          {
            id: "grant-1",
            rootPath: grantDir,
            scope: "forever",
            pairingId: null,
            createdAt: 1700000000000,
          },
        ],
      }),
      "utf8"
    );

    // Pre-upgrade baseline computed by a v2-shaped ProjectStore view: compare against the
    // exact legacy merged text contract (global prompt -> identity -> project prompt -> guides).
    const legacyExpected =
      "## 全局提示词\n旧全局规范：先核对目录。\n\n" +
      `## 当前项目\n名称: project-a\n路径: ${projectDir}\n\n` +
      "## 项目专属提示词\n项目 A 专属规范：使用 pnpm test。\n\n" +
      "## 仓库规范文件 (AGENTS.md)\n# Rules A\nUse pnpm.";

    const hub = createHub(stateDir);
    await hub.probeRuntimeEnvironment();
    await hub.start();
    const baseUrl = `http://127.0.0.1:${hub.port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    const beforePreview = hub.previewContext({ kind: "project", projectId: "proj-a" });
    expect(beforePreview.status).toBe("ok");
    const expectedStart = legacyExpected;
    const actualBefore = await callTool(baseUrl, token, 1, "load_project_context", { project: "proj-a" });
    expect(actualBefore.data.mergedText).toBe(beforePreview.mergedText);
    // Legacy prefix (prompt modules + identity + repo guides) is byte-for-byte unchanged.
    expect(actualBefore.data.mergedText.startsWith(expectedStart)).toBe(true);
    expect(beforePreview.sections.map((s) => s.kind).slice(0, 4)).toEqual([
      "global_prompt",
      "project_identity",
      "project_prompt",
      "repo_guide",
    ]);
    expect(beforePreview.sections.slice(0, 4).map((s) => s.text).join("\n\n")).toBe(expectedStart);

    // Persisted hub-state upgrades to v3 with promptModules.
    const disk = JSON.parse(fs.readFileSync(path.join(stateDir, "hub-state.json"), "utf8"));
    expect(disk.version).toBe(3);
    expect(Array.isArray(disk.promptModules)).toBe(true);

    const modules = hub.projectStore.listPromptModules();
    const legacyGlobal = modules.find((m) => m.sourceKind === "global_prompt")!;
    const legacyProject = modules.find((m) => m.sourceKind === "project_prompt")!;
    expect(legacyGlobal).toMatchObject({ scope: "global", enabled: true });
    expect(legacyProject).toMatchObject({ scope: "project", projectId: "proj-a", enabled: true });

    // 1) Disable legacy global prompt module -> gone from preview and actual return.
    hub.projectStore.updatePromptModule(legacyGlobal.id, { enabled: false });
    const disabledPreview = hub.previewContext({ kind: "project", projectId: "proj-a" });
    const actualDisabled = await callTool(baseUrl, token, 2, "load_project_context", { project: "proj-a" });
    expect(disabledPreview.mergedText).not.toContain("旧全局规范");
    expect(actualDisabled.data.mergedText).toBe(disabledPreview.mergedText);
    expect(disabledPreview.sections.some((s) => s.kind === "global_prompt")).toBe(false);

    // 2) Reorder project prompt above identity (order < 200) -> section order matches in both.
    hub.projectStore.updatePromptModule(legacyProject.id, { order: 50 });
    const reorderedPreview = hub.previewContext({ kind: "project", projectId: "proj-a" });
    const actualReordered = await callTool(baseUrl, token, 3, "load_project_context", { project: "proj-a" });
    expect(actualReordered.data.mergedText).toBe(reorderedPreview.mergedText);
    expect(reorderedPreview.sections.map((s) => s.kind).slice(0, 3)).toEqual([
      "project_prompt",
      "project_identity",
      "repo_guide",
    ]);

    // 3) Max chars limit -> truncated in preview and actual return, with truncation location.
    hub.projectStore.updatePromptModule(legacyProject.id, { maxChars: 8 });
    const limitedPreview = hub.previewContext({ kind: "project", projectId: "proj-a" });
    const actualLimited = await callTool(baseUrl, token, 4, "load_project_context", { project: "proj-a" });
    expect(actualLimited.data.mergedText).toBe(limitedPreview.mergedText);
    expect(limitedPreview.mergedText).not.toContain("项目 A 专属规范：使用 pnpm test。");
    expect(limitedPreview.truncations.some((t) => t.unit === "chars" && t.limitChars === 8)).toBe(true);
    const limitedSection = limitedPreview.sections.find((s) => s.kind === "project_prompt")!;
    expect(limitedSection.truncated).toBe(true);
    expect(limitedSection.moduleId).toBe(legacyProject.id);
  });

  it("项目作用范围不串用，普通授权目录不升格，仓库文件勾选保留，移动排序与删除边界正确", async () => {
    const stateDir = makeTempDir();
    const dirA = makeTempDir("gemini-pm-a-");
    const dirB = makeTempDir("gemini-pm-b-");
    const grantDir = makeTempDir("gemini-pm-g-");
    fs.writeFileSync(path.join(dirA, "AGENTS.md"), "RULE_A_MARKER", "utf8");
    fs.writeFileSync(path.join(dirA, "CLAUDE.md"), "CLAUDE_A_MARKER", "utf8");
    fs.writeFileSync(path.join(grantDir, "AGENTS.md"), "GRANT_GUIDE_MARKER", "utf8");

    const hub = createHub(stateDir);
    hub.projectStore.setGlobalPrompt("GLOBAL_RULE_MARKER", true);
    const projA = hub.projectStore.addProject(dirA);
    const projB = hub.projectStore.addProject(dirB);
    hub.projectStore.updateProject(projA.id, { projectPrompt: "LEGACY_PROMPT_A" });
    hub.projectStore.updateProject(projB.id, { projectPrompt: "LEGACY_PROMPT_B" });
    hub.projectStore.updateProject(projA.id, { enabledRepoGuides: ["AGENTS.md"] });
    hub.projectStore.addDirectoryGrant(grantDir);

    const onlyA = hub.projectStore.addPromptModule({
      title: "仅项目A",
      scope: "project",
      projectId: projA.id,
      content: "CUSTOM_ONLY_A",
      order: 120,
    });
    const allProjects = hub.projectStore.addPromptModule({
      title: "全部项目通用",
      scope: "projects",
      content: "ALL_PROJECTS_RULE",
      order: 130,
    });
    const globalModule = hub.projectStore.addPromptModule({
      title: "全局自定义",
      scope: "global",
      content: "GLOBAL_CUSTOM_RULE",
      order: 450,
    });

    // 非法目标项目被拒绝，且不产生任何状态改动。
    const modulesBeforeInvalid = hub.projectStore.listPromptModules();
    expect(() =>
      hub.projectStore.addPromptModule({
        title: "错误项目",
        scope: "project",
        projectId: "no-such-project",
        content: "X",
      })
    ).toThrow(/已登记项目/);
    expect(() =>
      hub.projectStore.addPromptModule({ title: "", content: "X" })
    ).toThrow(/模块名称/);
    expect(() =>
      hub.projectStore.addPromptModule({ title: "坏限长", maxChars: 0, content: "X" })
    ).toThrow(/限长/);
    expect(hub.projectStore.listPromptModules()).toHaveLength(modulesBeforeInvalid.length);

    await hub.start();
    const baseUrl = `http://127.0.0.1:${hub.port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    const aPreview = hub.previewContext({ kind: "project", projectId: projA.id });
    const bPreview = hub.previewContext({ kind: "project", projectId: projB.id });
    const gPreview = hub.previewContext({ kind: "directory", rootPath: grantDir });
    const globalPreview = hub.previewContext({ kind: "global" });

    expect(aPreview.mergedText).toContain("CUSTOM_ONLY_A");
    expect(aPreview.mergedText).not.toContain("CUSTOM_ONLY_B");
    expect(bPreview.mergedText).not.toContain("CUSTOM_ONLY_A");
    expect(aPreview.mergedText).toContain("ALL_PROJECTS_RULE");
    expect(bPreview.mergedText).toContain("ALL_PROJECTS_RULE");
    expect(aPreview.mergedText).toContain("GLOBAL_CUSTOM_RULE");

    // 普通授权目录不被升格：只有 global 作用范围模块，无项目专属/全部项目模块/项目上下文令牌。
    expect(gPreview.mergedText).toContain("GLOBAL_RULE_MARKER");
    expect(gPreview.mergedText).toContain("GLOBAL_CUSTOM_RULE");
    expect(gPreview.mergedText).toContain("GRANT_GUIDE_MARKER");
    expect(gPreview.mergedText).not.toContain("CUSTOM_ONLY_A");
    expect(gPreview.mergedText).not.toContain("ALL_PROJECTS_RULE");
    expect(gPreview.mergedText).not.toContain("LEGACY_PROMPT_A");
    expect(gPreview.mergedText).not.toContain("LEGACY_PROMPT_B");
    expect(globalPreview.mergedText).not.toContain("ALL_PROJECTS_RULE");
    expect(globalPreview.mergedText).not.toContain("CUSTOM_ONLY_A");

    // 仓库文件选择保留：CLAUDE.md 未勾选不进入正文；模块 order=450 排在仓库规范后。
    expect(aPreview.mergedText).toContain("RULE_A_MARKER");
    expect(aPreview.mergedText).not.toContain("CLAUDE_A_MARKER");
    expect(aPreview.mergedText.indexOf("RULE_A_MARKER")).toBeLessThan(
      aPreview.mergedText.indexOf("GLOBAL_CUSTOM_RULE")
    );

    const actualA = await callTool(baseUrl, token, 1, "load_project_context", { project: projA.id });
    const actualGrant = await callTool(baseUrl, token, 2, "load_project_context", { project: grantDir });
    expect(actualA.data.mergedText).toBe(aPreview.mergedText);
    expect(actualGrant.data.mergedText).toBe(gPreview.mergedText);
    expect(actualGrant.data.projectContext).toBeUndefined();
    expect(Object.keys(actualGrant.data.project)).toEqual(["rootPath"]);
    expect(actualGrant.data.projectPrompt).toBeNull();

    // movePromptModule 精确交换相邻模块，不多跨其他模块。
    const orderedBefore = hub.projectStore.listPromptModules().map((m) => m.id);
    const indexOfOnlyA = orderedBefore.indexOf(onlyA.id);
    const expectedAfterDown = [...orderedBefore];
    [expectedAfterDown[indexOfOnlyA], expectedAfterDown[indexOfOnlyA + 1]] = [
      expectedAfterDown[indexOfOnlyA + 1],
      expectedAfterDown[indexOfOnlyA],
    ];
    expect(hub.projectStore.movePromptModule(onlyA.id, "down")).toBe(true);
    expect(hub.projectStore.listPromptModules().map((m) => m.id)).toEqual(expectedAfterDown);
    expect(hub.projectStore.movePromptModule(onlyA.id, "up")).toBe(true);
    expect(hub.projectStore.listPromptModules().map((m) => m.id)).toEqual(orderedBefore);
    void globalModule;

    // 旧模块不可删除，自定义模块可删除；停用旧项目模块后 projectPrompt 字段为 null。
    expect(hub.projectStore.deletePromptModule(onlyA.id)).toBe(true);
    const legacyA = hub.projectStore
      .listPromptModules()
      .find((m) => m.sourceKind === "project_prompt" && m.projectId === projA.id)!;
    expect(hub.projectStore.deletePromptModule(legacyA.id)).toBe(false);
    hub.projectStore.updatePromptModule(legacyA.id, { enabled: false });
    expect(hub.previewContext({ kind: "project", projectId: projA.id }).mergedText).not.toContain(
      "LEGACY_PROMPT_A"
    );

    // setGlobalPrompt 与模块编辑双向同步。
    hub.projectStore.setGlobalPrompt("UPDATED_GLOBAL_TEXT", false);
    expect(hub.projectStore.listPromptModules().find((m) => m.sourceKind === "global_prompt")).toMatchObject(
      { content: "UPDATED_GLOBAL_TEXT", enabled: false }
    );
    expect(hub.previewContext({ kind: "global" }).mergedText).not.toContain("UPDATED_GLOBAL_TEXT");

    // 移除项目清理其项目范围模块，不影响其他项目。
    hub.projectStore.removeProject(projA.id);
    expect(
      hub.projectStore.listPromptModules().some((m) => m.projectId === projA.id)
    ).toBe(false);
    expect(hub.previewContext({ kind: "project", projectId: projB.id }).mergedText).toContain(
      "LEGACY_PROMPT_B"
    );

    // 重启后持久化模块正文保持一致（关闭环境探测字段以排除实例观测时间差异）。
    hub.updateConfig({ runtimeEnvironmentFields: [] });
    const expectedReloadedText = hub.previewContext({ kind: "project", projectId: projB.id }).mergedText;
    const reloaded = createHub(stateDir);
    expect(reloaded.previewContext({ kind: "project", projectId: projB.id }).mergedText).toBe(
      expectedReloadedText
    );
  });

  it("区分系统事实与人工规范，并定位写死版本不一致与相反指令冲突", async () => {
    const stateDir = makeTempDir();
    const projectDir = makeTempDir("gemini-pm-conflict-");
    const hub = createHub(stateDir);
    hub.projectStore.setGlobalPrompt("全局协作规范", true);
    const project = hub.projectStore.addProject(projectDir);
    hub.updateConfig({ toolchainTools: ["node"], runtimeEnvironmentFields: ["interpreter"] });
    await hub.probeRuntimeEnvironment();
    await hub.probeToolchain();

    const wrongVersion = hub.projectStore.addPromptModule({
      title: "运行时版本约定",
      scope: "project",
      projectId: project.id,
      content: "第一行普通说明。\nNode.js 版本固定使用 18.19.0，不要使用其他版本。",
    });
    const posRule = hub.projectStore.addPromptModule({
      title: "测试要求",
      scope: "project",
      projectId: project.id,
      content: "必须运行单元测试后再提交代码。",
    });
    const negRule = hub.projectStore.addPromptModule({
      title: "测试豁免",
      scope: "project",
      projectId: project.id,
      content: "禁止运行单元测试后再提交代码。",
    });

    const preview = hub.previewContext({ kind: "project", projectId: project.id });
    expect(preview.status).toBe("ok");
    const promptSection = preview.sections.find((s) => s.moduleId === wrongVersion.id)!;
    expect(promptSection.nature).toBe("human_rule");
    expect(preview.sections.find((s) => s.kind === "runtime_environment")?.nature).toBe(
      "system_fact"
    );
    expect(preview.sections.find((s) => s.kind === "toolchain")?.nature).toBe("system_fact");
    expect(preview.sections.find((s) => s.kind === "project_identity")?.nature).toBe(
      "context_target"
    );

    const versionConflict = preview.conflicts.find((c) => c.kind === "version_mismatch");
    expect(versionConflict).toBeTruthy();
    expect(versionConflict!.locations[0]).toMatchObject({
      moduleId: wrongVersion.id,
      sectionOrder: promptSection.order,
      line: 3, // heading line + 第一行普通说明 line 2 + 版本行 line 3
      nature: "human_rule",
    });
    expect(versionConflict!.locations[0].snippet).toContain("18.19.0");
    expect(versionConflict!.locations[0].mergedLine).toBe(
      promptSection.mergedStartLine + 2
    );
    expect(versionConflict!.systemFact).toContain("22.14.0");
    expect(preview.mergedText.slice(
      preview.mergedText.split("\n").slice(0, versionConflict!.locations[0].mergedLine - 1).join("\n").length + 1,
      preview.mergedText.split("\n").slice(0, versionConflict!.locations[0].mergedLine).join("\n").length
    )).toContain("18.19.0");

    const polarityConflict = preview.conflicts.find((c) => c.kind === "directive_polarity");
    expect(polarityConflict).toBeTruthy();
    expect(new Set(polarityConflict!.locations.map((l) => l.moduleId))).toEqual(
      new Set([posRule.id, negRule.id])
    );

    // 未勾选发送的解释器字段或工具版本不作为上下文内系统事实参与冲突。
    hub.updateConfig({ runtimeEnvironmentFields: [] });
    hub.projectStore.updatePromptModule(wrongVersion.id, { content: "PowerShell 版本 7.4 即可。" });
    const noInterpreterFact = hub.previewContext({ kind: "project", projectId: project.id });
    expect(
      noInterpreterFact.conflicts.some((c) => c.summary.includes("命令解释器"))
    ).toBe(false);

    void projectDir;
  });
});
