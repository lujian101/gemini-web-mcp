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

function writeSkill(root: string, dirName: string, name: string, description: string): void {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n正文`,
    "utf8"
  );
}

describe("对照最终上下文预览与实际工具返回", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(prefix = "gemini-hub-context-preview-"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const hub of hubs.splice(0)) await hub.close();
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function createPreviewHub(stateDir: string, options: { globalSkillRoot?: string; prompter?: MockPrompter } = {}) {
    const runtimeEnvironment = new RuntimeEnvironmentProbe({
      platform: "win32",
      release: "10.0.19045",
      arch: "x64",
      now: () => Date.UTC(2026, 11, 23, 3, 0, 0),
      runProbe: async () => ({
        stdout: "PS_VERSION=5.1.19041.7940\r\nPS_EDITION=Desktop\r\n",
        exitCode: 0,
        failed: false,
      }),
    });
    const toolchainProbe = new ToolchainProbe({
      platform: "win32",
      now: () => Date.UTC(2026, 11, 23, 3, 0, 0),
      runProbe: async (invocation) => {
        if (invocation.toolId === "git") {
          return { stdout: "git version 2.41.0.windows.3\n", exitCode: 0, failed: false };
        }
        return { stdout: "", exitCode: null, missing: true, failed: true };
      },
    });
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      systemLocale: "zh-CN",
      prompter: options.prompter ?? new MockPrompter(),
      runtimeEnvironment,
      toolchainProbe,
      defaultGlobalRoot:
        options.globalSkillRoot ?? path.join(stateDir, "empty-global-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    return hub;
  }

  it("全局、项目和普通授权目录的预览正文与实际工具返回一致且普通目录无项目专属内容", async () => {
    const stateDir = makeTempDir();
    const projectDir = makeTempDir("gemini-preview-project-");
    const grantDir = makeTempDir("gemini-preview-grant-");
    const globalSkillRoot = makeTempDir("gemini-preview-skills-");
    fs.writeFileSync(path.join(projectDir, "AGENTS.md"), "# Project Rules\nAlways test.\n", "utf8");
    fs.writeFileSync(path.join(grantDir, "AGENTS.md"), "# Grant Rules\nFollow grants.\n", "utf8");
    writeSkill(globalSkillRoot, "global-preview-skill", "global-preview-skill", "全局预览技能描述");
    writeSkill(
      path.join(projectDir, ".agents", "skills"),
      "project-preview-skill",
      "project-preview-skill",
      "项目预览技能描述"
    );

    const prompter = new MockPrompter();
    const hub = createPreviewHub(stateDir, { globalSkillRoot, prompter });
    hub.projectStore.setGlobalPrompt("全局共享规则：先读规范再行动。", true);
    const project = hub.projectStore.addProject(projectDir);
    hub.projectStore.updateProject(project.id, { projectPrompt: "项目专属约束：执行 pnpm test。" });
    hub.projectStore.addDirectoryGrant(grantDir);
    const skills = hub.skillStore.refresh();
    for (const name of ["global-preview-skill", "project-preview-skill"]) {
      const item = skills.items.find((skill) => skill.name === name);
      expect(item).toBeTruthy();
      hub.skillStore.setSkillEnabled(item!.key, true);
    }
    hub.updateConfig({ toolchainTools: ["git", "pnpm"] });
    await hub.probeRuntimeEnvironment();
    await hub.probeToolchain();

    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    // Enabled but stopped bridges exercise the summary section without spawning anything.
    hub.mcpBridge.addServer({
      id: "global-bridge",
      name: "Global Bridge",
      transport: "streamable-http",
      url: "http://127.0.0.1:9/mcp",
      enabled: true,
    });
    hub.mcpBridge.addServer({
      id: "project-bridge",
      name: "Project Bridge",
      transport: "streamable-http",
      url: "http://127.0.0.1:9/mcp",
      enabled: true,
      scope: { kind: "project", root: project.rootPath },
    });

    const projectBefore = hub.projectStore.getProject(project.id)!;
    const lastAccessedBefore = projectBefore.lastAccessedAt;
    const activitiesBefore = hub.projectStore.getActivityLog().length;

    const globalPreview = hub.previewContext({ kind: "global" });
    const projectPreview = hub.previewContext({ kind: "project", projectId: project.id });
    const directoryPreview = hub.previewContext({ kind: "directory", rootPath: grantDir });

    // Preview is a pure read: no prompt, no activity, no grant, no bridge scope, no touch.
    expect(prompter.calls).toHaveLength(0);
    expect(hub.projectStore.getActivityLog()).toHaveLength(activitiesBefore);
    expect(hub.projectStore.getProject(project.id)!.lastAccessedAt).toBe(lastAccessedBefore);
    expect(hub.projectStore.getSessionProjectReadGrantCount()).toBe(0);
    expect(hub.projectStore.listDirectoryGrantsWithStatus()).toHaveLength(1);
    expect(hub.mcpBridge.getSnapshot().sessionGrantsCount).toBe(0);

    expect(globalPreview.status).toBe("ok");
    expect(globalPreview.target.query).toBeUndefined();
    expect(globalPreview.access.state).toBe("allowed");
    expect(projectPreview.status).toBe("ok");
    expect(projectPreview.target.query).toBe(project.id);
    expect(projectPreview.access.state).toBe("allowed");
    expect(directoryPreview.status).toBe("ok");
    expect(directoryPreview.target.query).toBe(grantDir);
    expect(directoryPreview.access.state).toBe("allowed");

    expect(globalPreview.mergedText).toContain("全局共享规则：先读规范再行动。");
    expect(projectPreview.mergedText).toContain("项目专属约束：执行 pnpm test。");
    expect(projectPreview.mergedText).toContain("Always test.");
    expect(projectPreview.mergedText).toContain("project-preview-skill");
    expect(projectPreview.mergedText).toContain("global-preview-skill");
    expect(projectPreview.mergedText).toContain("本机执行环境摘要");
    expect(projectPreview.mergedText).toContain("本机开发工具版本");
    expect(globalPreview.mergedText).toContain("Global Bridge");
    expect(globalPreview.mergedText).not.toContain("Project Bridge");
    expect(projectPreview.mergedText).toContain("Global Bridge");
    expect(projectPreview.mergedText).toContain("Project Bridge");
    expect(directoryPreview.mergedText).toContain("Global Bridge");
    expect(directoryPreview.mergedText).not.toContain("Project Bridge");
    expect(projectPreview.sections.map((section) => section.kind)).toContain("bridge_summary");
    expect(projectPreview.sections.find((section) => section.kind === "bridge_summary")?.source).toContain(
      "本项目"
    );
    expect(directoryPreview.sections.find((section) => section.kind === "bridge_summary")?.source).toBe(
      "全局桥接服务"
    );
    expect(projectPreview.sections.map((section) => section.kind)).toContain("repo_guide");
    expect(projectPreview.sections.find((section) => section.kind === "repo_guide")?.sourcePath).toBe(
      path.join(projectDir, "AGENTS.md")
    );
    const projectOrder = projectPreview.sections.map((section) => section.kind);
    expect(projectOrder.indexOf("global_prompt")).toBeLessThan(projectOrder.indexOf("project_identity"));
    expect(projectOrder.indexOf("project_identity")).toBeLessThan(projectOrder.indexOf("project_prompt"));
    expect(projectOrder.indexOf("project_prompt")).toBeLessThan(projectOrder.indexOf("repo_guide"));
    expect(projectOrder.indexOf("repo_guide")).toBeLessThan(projectOrder.indexOf("skill_index"));

    // Ordinary directory gets global prompt + directory identity + its own guides + global skills only.
    expect(directoryPreview.mergedText).toContain("## 当前目录");
    expect(directoryPreview.mergedText).toContain("Follow grants.");
    expect(directoryPreview.mergedText).toContain("global-preview-skill");
    expect(directoryPreview.mergedText).not.toContain("项目专属约束");
    expect(directoryPreview.mergedText).not.toContain("project-preview-skill");
    expect(directoryPreview.mergedText).not.toContain("Always test.");
    expect(directoryPreview.mergedText).not.toContain("当前项目");
    expect(directoryPreview.mergedText).not.toContain(project.name);

    const actualGlobal = await callTool(baseUrl, token, 1, "load_project_context", {});
    const actualProject = await callTool(baseUrl, token, 2, "load_project_context", {
      project: project.id,
    });
    const actualDirectory = await callTool(baseUrl, token, 3, "load_project_context", {
      project: grantDir,
    });

    expect(actualGlobal.data.status).toBe("ok");
    expect(actualGlobal.data.mergedText).toBe(globalPreview.mergedText);
    expect(actualProject.data.status).toBe("ok");
    expect(actualProject.data.projectContext).toEqual(expect.any(String));
    expect(actualProject.data.mergedText).toBe(projectPreview.mergedText);
    expect(actualDirectory.data.status).toBe("ok");
    expect(actualDirectory.data.projectContext).toBeUndefined();
    expect(Object.keys(actualDirectory.data.project)).toEqual(["rootPath"]);
    expect(actualDirectory.data.mergedText).toBe(directoryPreview.mergedText);
  });

  it("对超长与重复文本给出影响位置并标明估算不是精确计费", () => {
    const stateDir = makeTempDir();
    const projectDir = makeTempDir("gemini-preview-long-");
    const duplicateRule = "共享规则：提交前必须运行全部自动化测试。";
    const spacedRuleA = "共享规则：提交前 必须运行全部自动化测试。";
    const spacedRuleB = "共享规则：提交前  必须运行全部自动化测试。";
    const inlineDuplicate = "重复句：先备份数据。重复句：先备份数据。";
    const longLines = [duplicateRule, spacedRuleA, spacedRuleB, inlineDuplicate];
    for (let i = 0; i < 320; i++) {
      longLines.push(`第 ${i + 1} 行补充规范：这是为了让仓库规范文件明显超过单文件上限的内容。`);
    }
    const rawAgents = longLines.join("\n");
    expect(Buffer.byteLength(rawAgents, "utf8")).toBeGreaterThan(6 * 1024);
    fs.writeFileSync(path.join(projectDir, "AGENTS.md"), rawAgents, "utf8");

    const hub = createPreviewHub(stateDir);
    hub.projectStore.setGlobalPrompt(duplicateRule, true);
    const project = hub.projectStore.addProject(projectDir);
    hub.projectStore.updateProject(project.id, { projectPrompt: duplicateRule });

    const preview = hub.previewContext({ kind: "project", projectId: project.id });
    expect(preview.status).toBe("ok");

    expect(preview.truncations).toHaveLength(1);
    const truncation = preview.truncations[0];
    expect(truncation.file).toBe("AGENTS.md");
    expect(truncation.sourcePath).toBe(path.join(projectDir, "AGENTS.md"));
    expect(truncation.limitBytes).toBe(6 * 1024);
    expect(truncation.originalBytes).toBe(Buffer.byteLength(rawAgents, "utf8"));
    expect(truncation.keptBytes).toBe(6 * 1024);
    expect(truncation.omittedBytes).toBe(truncation.originalBytes - truncation.keptBytes);
    expect(truncation.omittedBytes).toBeGreaterThan(0);
    expect(truncation.cutAtLine).toEqual(expect.any(Number));
    expect(truncation.cutAtLine!).toBeGreaterThan(1);
    expect(truncation.mergedLine).toEqual(expect.any(Number));
    expect(truncation.message).toContain("第");
    expect(truncation.message).toContain("字节");
    expect(truncation.message).toContain("截断");
    const guideSection = preview.sections.find((section) => section.kind === "repo_guide");
    expect(guideSection?.truncated).toBe(true);
    expect(guideSection?.truncation?.file).toBe("AGENTS.md");

    const duplicateGroup = preview.duplicates.find((group) => group.text === duplicateRule);
    expect(duplicateGroup).toBeTruthy();
    expect(duplicateGroup!.occurrences).toHaveLength(3);
    expect(duplicateGroup!.occurrences.map((item) => item.sectionLabel)).toEqual([
      "全局提示词",
      "项目专属提示词",
      "仓库规范文件 AGENTS.md",
    ]);
    for (const occurrence of duplicateGroup!.occurrences) {
      expect(occurrence.line).toBeGreaterThan(0);
      expect(occurrence.mergedLine).toBeGreaterThan(0);
      expect(preview.mergedText.slice(occurrence.charStart, occurrence.charEnd)).toBe(duplicateRule);
    }
    const whitespaceGroup = preview.duplicates.find(
      (group) => group.text === "共享规则：提交前 必须运行全部自动化测试。"
    );
    expect(whitespaceGroup).toBeTruthy();
    expect(whitespaceGroup!.occurrences).toHaveLength(2);
    expect(
      whitespaceGroup!.occurrences.every(
        (item) => item.sectionLabel === "仓库规范文件 AGENTS.md"
      )
    ).toBe(true);
    const inlineGroup = preview.duplicates.find((group) => group.text === "重复句：先备份数据。");
    expect(inlineGroup).toBeTruthy();
    expect(inlineGroup!.occurrences).toHaveLength(2);
    expect(inlineGroup!.occurrences[0].line).toBe(inlineGroup!.occurrences[1].line);
    expect(inlineGroup!.occurrences[0].charStart).not.toBe(inlineGroup!.occurrences[1].charStart);
    for (const occurrence of inlineGroup!.occurrences) {
      expect(preview.mergedText.slice(occurrence.charStart, occurrence.charEnd)).toBe(
        "重复句：先备份数据。"
      );
    }
    expect(preview.duplicateSummary.groups).toBeGreaterThanOrEqual(3);
    expect(preview.duplicateSummary.occurrences).toBeGreaterThanOrEqual(7);

    expect(preview.usage.label).toContain("估算用量");
    expect(preview.usage.label).toContain("非精确计费");
    expect(preview.usage.note).toContain("非精确计费");
    expect(preview.usage.estimatedTokens).toBeGreaterThan(0);
    expect(preview.usage.bytes).toBe(Buffer.byteLength(preview.mergedText, "utf8"));
    expect(preview.usage.lines).toBeGreaterThan(1);
    for (const section of preview.sections) {
      expect(section.estimatedTokens).toBeGreaterThan(0);
      expect(section.chars).toBeGreaterThan(0);
    }

    expect(preview.observability.modelAdoptionStatus).toBe("unknown");
    expect(preview.observability.modelAdoption).toContain("未知");
    expect(preview.observability.preview).toContain("不会调用真实工具");
    expect(preview.observability.actualReturn).toContain("load_project_context");
    expect(preview.lastActualReturn.recorded).toBe(false);
  });

  it("未请求上下文的会话不产生实际返回记录，预览不伪造已返回或模型已采用", async () => {
    const stateDir = makeTempDir();
    const hub = createPreviewHub(stateDir);
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    const listed = await callTool(baseUrl, token, 1, "list_skills", {});
    expect(listed.data.status).toBe("ok");
    expect(hub.projectStore.getActivityLog().some((entry) => entry.tool === "load_project_context")).toBe(
      false
    );

    const before = hub.previewContext({ kind: "global" });
    expect(before.lastActualReturn.recorded).toBe(false);
    expect(before.lastActualReturn.returnedBody).toBe(false);
    expect(before.lastActualReturn.targetMatches).toBeNull();
    expect(before.lastActualReturn.note).toContain("未请求上下文");
    expect(before.observability.modelAdoptionStatus).toBe("unknown");
    expect(
      hub.projectStore.getActivityLog().some((entry) => entry.tool === "load_project_context")
    ).toBe(false);

    const actual = await callTool(baseUrl, token, 2, "load_project_context", {});
    expect(actual.data.status).toBe("ok");
    expect(hub.projectStore.getActivityLog().filter((entry) => entry.tool === "load_project_context"))
      .toHaveLength(1);

    const after = hub.previewContext({ kind: "global" });
    expect(after.lastActualReturn.recorded).toBe(true);
    expect(after.lastActualReturn.returnedBody).toBe(true);
    expect(after.lastActualReturn.targetMatches).toBe(true);
    expect(after.lastActualReturn.status).toBe("allowed");
    expect(after.lastActualReturn.target).toBe("(global)");
    expect(after.lastActualReturn.execution).toBe("succeeded");
    expect(after.lastActualReturn.note).toContain("不能证明当前预览已被再次发送");
    expect(after.mergedText).toBe(actual.data.mergedText);
  });

  it("找不到项目或目录时明确返回未找到且不改变状态", () => {
    const stateDir = makeTempDir();
    const hub = createPreviewHub(stateDir);
    const missingProject = hub.previewContext({ kind: "project", projectId: "missing-project" });
    expect(missingProject.status).toBe("not_found");
    expect(missingProject.access.state).toBe("unavailable");
    expect(missingProject.sections).toEqual([]);
    expect(missingProject.reason).toContain("未找到");

    const missingDir = path.join(stateDir, "does-not-exist");
    const missingDirectory = hub.previewContext({ kind: "directory", rootPath: missingDir });
    expect(missingDirectory.status).toBe("not_found");
    expect(missingDirectory.access.state).toBe("unavailable");
    expect(missingDirectory.reason).toContain("目录不存在");
    expect(hub.projectStore.getActivityLog()).toHaveLength(0);
  });

  it("权限受限或命中红线时不读取正文，需确认时标明与工具返回的关系", async () => {
    const stateDir = makeTempDir();
    const projectDir = makeTempDir("gemini-preview-denied-");
    const askDir = makeTempDir("gemini-preview-ask-");
    const blockedDir = makeTempDir("gemini-preview-redline-hit-");
    for (const dir of [projectDir, askDir, blockedDir]) {
      fs.writeFileSync(
        path.join(dir, "AGENTS.md"),
        "Secret rule: must not leak to blocked preview.",
        "utf8"
      );
    }
    const hub = createPreviewHub(stateDir);
    const deniedProject = hub.projectStore.addProject(projectDir);
    hub.projectStore.updateProject(deniedProject.id, { readMode: "deny" });
    const askProject = hub.projectStore.addProject(askDir);
    hub.projectStore.updateProject(askProject.id, { readMode: "ask" });
    hub.projectStore.setCustomRedlines(["gemini-preview-redline-hit-"]);

    const denied = hub.previewContext({ kind: "project", projectId: deniedProject.id });
    expect(denied.status).toBe("blocked");
    expect(denied.access.state).toBe("blocked");
    expect(denied.access.reason).toContain("禁止读取");
    expect(denied.mergedText).toBe("");
    expect(denied.sections).toEqual([]);

    const ask = hub.previewContext({ kind: "project", projectId: askProject.id });
    expect(ask.status).toBe("ok");
    expect(ask.access.state).toBe("needs_approval");
    expect(ask.mergedText).toContain("Secret rule");
    expect(ask.access.note).toContain("允许后返回的正文与下方一致");

    const redline = hub.previewContext({ kind: "directory", rootPath: blockedDir });
    expect(redline.status).toBe("blocked");
    expect(redline.access.state).toBe("blocked");
    expect(redline.access.reason).toContain("自定义敏感屏蔽规则");
    expect(redline.mergedText).toBe("");
    expect(redline.sections).toEqual([]);

    const ungrantedDir = makeTempDir("gemini-preview-ungranted-");
    fs.writeFileSync(path.join(ungrantedDir, "AGENTS.md"), "Ask rule.", "utf8");
    const ungranted = hub.previewContext({ kind: "directory", rootPath: ungrantedDir });
    expect(ungranted.status).toBe("ok");
    expect(ungranted.access.state).toBe("needs_approval");
    expect(ungranted.mergedText).toContain("Ask rule.");

    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const deniedCall = await callTool(baseUrl, token, 1, "load_project_context", {
      project: deniedProject.id,
    });
    expect(deniedCall.isError).toBe(true);
    expect(deniedCall.data.status).toBe("blocked");
    const afterDenied = hub.previewContext({ kind: "project", projectId: deniedProject.id });
    expect(afterDenied.lastActualReturn.recorded).toBe(true);
    expect(afterDenied.lastActualReturn.returnedBody).toBe(false);
    expect(afterDenied.lastActualReturn.status).toBe("blocked");
    expect(afterDenied.lastActualReturn.note).toContain("未返回上下文正文");
  });
});
