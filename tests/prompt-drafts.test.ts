import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import { RuntimeEnvironmentProbe } from "../src/core/runtime-environment.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";

class MockPrompter implements ApprovalPrompter {
  async ask(_request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    return "deny";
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
  const body = (await res.json()) as { result?: { content?: Array<{ text: string }> } };
  return body.result?.content?.[0]?.text ? JSON.parse(body.result.content[0].text) : null;
}

describe("允许助手提交可比较的规范草稿", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(prefix = "gemini-drafts-"): string {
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
        // ignore
      }
    }
  });

  async function setupHub(stateDir: string) {
    const runtimeEnvironment = new RuntimeEnvironmentProbe({
      platform: "win32",
      release: "10.0.19045",
      arch: "x64",
      now: () => Date.UTC(2026, 11, 24, 4, 0, 0),
      runProbe: async () => ({ stdout: "PS_VERSION=5.1.19041.7940\n", exitCode: 0, failed: false }),
    });
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: new MockPrompter(),
      runtimeEnvironment,
      defaultGlobalRoot: path.join(stateDir, "empty-skills"),
      mcpBridgeOptions: {
        discoveryHomeDir: path.join(stateDir, "eh"),
        discoveryAppDataDir: path.join(stateDir, "ea"),
      },
      log: () => undefined,
    });
    hubs.push(hub);
    const projADir = makeTempDir("gemini-draft-proj-a-");
    const projBDir = makeTempDir("gemini-draft-proj-b-");
    const projA = hub.projectStore.addProject(projADir);
    const projB = hub.projectStore.addProject(projBDir);
    const moduleA = hub.projectStore.addPromptModule({
      title: "项目A规范",
      scope: "project",
      projectId: projA.id,
      content: "项目 A 现行规范第一行。\n项目 A 现行规范第二行。",
    });
    const moduleB = hub.projectStore.addPromptModule({
      title: "项目B规范",
      scope: "project",
      projectId: projB.id,
      content: "项目 B 专有正文不可被 A 助手改。",
    });

    const mgmtPort = await hub.setManagementEnabled(true, 0);
    const hubBase = `http://127.0.0.1:${await hub.start()}`;
    const oauthToken = await completeOAuthFlow(hubBase, hub.createPairingWindow().code);
    // 在 A 产生一条真实命令失败活动，在 B 也产生一条。
    await callMcp(hubBase, oauthToken, 1, "run_command", {
      cwd: projADir,
      command: "powershell -Command \"Write-Error 'ERR_A_SAMPLE'; exit 2\"",
    });
    await callMcp(hubBase, oauthToken, 2, "run_command", {
      cwd: projBDir,
      command: "powershell -Command \"Write-Error 'ERR_B_SAMPLE'; exit 3\"",
    });
    return { hub, mgmtPort, projA, projB, projADir, moduleA, moduleB, hubBase, oauthToken };
  }

  async function reqJson(
    port: number,
    method: string,
    pathSuffix: string,
    token?: string,
    body?: unknown
  ) {
    const headers: Record<string, string> = {};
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
      // ignore
    }
    return { status: res.status, text, json };
  }

  it("只读身份不能提交；字段白名单拦截权限/审批/探测/路径篡改与跨项目目标；草稿可只凭提议能力提交", async () => {
    const stateDir = makeTempDir();
    const { hub, mgmtPort, projA, projB, moduleA, moduleB } = await setupHub(stateDir);

    // 只读身份（四项读能力齐全，唯独无 drafts:propose）不能提交也不能列出草稿。
    const readOnlyToken = hub.createManagementToken({
      label: "只读诊断",
      capabilities: ["environment:read", "modules:read", "context:read", "activities:read"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 60,
    }).token;
    const roSubmit = await reqJson(mgmtPort, "POST", "/management/v1/drafts", readOnlyToken, {
      rationale: "测试只读提交",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "不应生效" },
    });
    expect(roSubmit.status).toBe(403);
    expect((await reqJson(mgmtPort, "GET", "/management/v1/drafts", readOnlyToken)).status).toBe(403);

    // 只授予 drafts:propose 的助手可以提交（不引用活动记录），但不能读模块正文列表或引用活动 ID。
    const proposer = hub.createManagementToken({
      label: "只提议助手",
      capabilities: ["drafts:propose"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 60,
    });
    const proposerToken = proposer.token;
    expect((await reqJson(mgmtPort, "GET", `/management/v1/modules?projectId=${projA.id}`, proposerToken)).status).toBe(403);
    const noActivityDraft = await reqJson(mgmtPort, "POST", "/management/v1/drafts", proposerToken, {
      rationale: "仅文字依据即可提议，不引用活动记录",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "仅提议能力提交的草稿正文" },
    });
    expect(noActivityDraft.status).toBe(201);
    // 之后通过删除把这份草稿清掉，验证权限逻辑不依赖它存在。
    const noActId = (noActivityDraft.json.draft as { id: string }).id;
    expect((await reqJson(mgmtPort, "DELETE", `/management/v1/drafts/${noActId}`, proposerToken)).status).toBe(200);

    // 各种禁止字段逐一拒绝（均 4xx，且不创建任何草稿）。
    const badPayloads: unknown[] = [
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id }, changes: { content: "x", readMode: "auto" } },
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id }, changes: { writeMode: "auto" } },
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id }, changes: { commandMode: "auto" } },
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id }, changes: { approvalPolicy: "auto" } },
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id }, changes: { probeFacts: { interpreterVersion: "7.0" } } },
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id }, changes: { toolchainSuggestions: { python: "x" } } },
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id }, changes: { sourcePath: "C:\\Windows\\secret.md" } },
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id }, changes: { path: "C:\\other.md", content: "y" } },
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id }, changes: { scope: "global", content: "y" } },
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id }, changes: { projectId: projB.id, content: "y" } },
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id, path: "C:\\x" }, changes: { content: "y" } },
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id }, changes: { content: "y" }, redlines: [] },
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id }, changes: { content: "y" }, directoryGrants: ["C:\\"] },
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleA.id }, changes: {} },
      {
        rationale: "无变化",
        target: { kind: "existing_module", moduleId: moduleA.id },
        changes: { content: moduleA.content },
      },
      { rationale: "r", target: { kind: "new_module", scope: "global" }, changes: { title: "t", content: "c" } },
      { rationale: "r", target: { kind: "new_module", scope: "project", projectId: projB.id }, changes: { title: "越权项目", content: "c" } },
      { rationale: "r", target: { kind: "existing_module", moduleId: moduleB.id }, changes: { content: "改B项目正文" } },
      { rationale: "", target: { kind: "existing_module", moduleId: moduleA.id }, changes: { content: "空依据" } },
      {
        rationale: "引用不存在活动",
        target: { kind: "existing_module", moduleId: moduleA.id },
        evidenceActivityIds: ["nonexistent-activity-id"],
        changes: { content: "引用假证据" },
      },
    ];
    const draftsBefore = hub.getSnapshot().promptDrafts.length;
    for (const bad of badPayloads) {
      const r = await reqJson(mgmtPort, "POST", "/management/v1/drafts", proposerToken, bad);
      expect(r.status, JSON.stringify(bad)).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
    }
    expect(hub.getSnapshot().promptDrafts).toHaveLength(draftsBefore);

    // 跨项目引用 B 的活动作为依据也被拒绝（且响应不泄露 B 的活动标记）。
    const projBActivity = hub.projectStore
      .getActivityLog()
      .find((a) => a.tool === "run_command" && a.projectName === projB.name);
    expect(projBActivity).toBeTruthy();
    const citeB = await reqJson(mgmtPort, "POST", "/management/v1/drafts", proposerToken, {
      rationale: "引用越权项目活动",
      target: { kind: "existing_module", moduleId: moduleA.id },
      evidenceActivityIds: [projBActivity!.id],
      changes: { content: "内容修改" },
    });
    expect([400, 403]).toContain(citeB.status);
    expect(citeB.text).not.toContain("ERR_B_SAMPLE");

    // 只有提议能力但无 activities:read 时引用活动 ID 被拒绝（不能借草稿依据摘要旁路读活动）。
    const projAActivity = hub.projectStore
      .getActivityLog()
      .find((a) => a.tool === "run_command" && a.projectName === projA.name)!;
    expect(projAActivity).toBeTruthy();
    const citeWithoutActRead = await reqJson(mgmtPort, "POST", "/management/v1/drafts", proposerToken, {
      rationale: "无活动权限却引用活动 ID",
      target: { kind: "existing_module", moduleId: moduleA.id },
      evidenceActivityIds: [projAActivity.id],
      changes: { content: "内容修改" },
    });
    expect([400, 403]).toContain(citeWithoutActRead.status);

    // 提议 + 活动读取双能力的身份可引用授权范围内活动；跨项目引用 B 活动被拒且不泄露 B 活动文本。
    const proposerAct = hub.createManagementToken({
      label: "提议兼读活动助手",
      capabilities: ["drafts:propose", "activities:read"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 60,
    });
    const citeBAct = await reqJson(mgmtPort, "POST", "/management/v1/drafts", proposerAct.token, {
      rationale: "跨项目引用 B 活动",
      target: { kind: "existing_module", moduleId: moduleA.id },
      evidenceActivityIds: [projBActivity!.id],
      changes: { content: "跨项目引用测试正文" },
    });
    expect([400, 403]).toContain(citeBAct.status);
    expect(citeBAct.text).not.toContain("ERR_B_SAMPLE");

    const okRes = await reqJson(mgmtPort, "POST", "/management/v1/drafts", proposerAct.token, {
      rationale: "A 项目命令失败提示未说明 PowerShell 版本语法限制，建议补充明确语法要求",
      evidenceActivityIds: [projAActivity.id],
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "项目 A 现行规范第一行。\n项目 A 现行规范第二行。\n新增：使用 PowerShell 5.1 兼容语法。" },
    });
    expect(okRes.status).toBe(201);
    const draft = okRes.json.draft as Record<string, unknown>;
    expect(draft.status).toBe("pending");
    expect(draft.proposerLabel).toBe("提议兼读活动助手");
    expect(draft.proposerTokenId).toBe(proposerAct.summary.id);
    expect(draft.evidenceActivityIds).toEqual([projAActivity.id]);
    expect(JSON.stringify(draft.evidenceSummaries)).toContain(projAActivity.id);
    expect((draft.diff as { summary: { added: number } }).summary.added).toBe(1);
    expect(JSON.stringify(draft.fieldChanges)).toContain("content");

    // 目标 B 专属模块（虽不在 proposer 项目范围但目标模块非 project 指向 B 的测试）与文件引用来源不可通过 draft 改 source。
    // 文件引用模块正文拒绝文本草稿覆盖：
    const srcFile = path.join(makeTempDir("gemini-draft-src-"), "ref.md");
    fs.writeFileSync(srcFile, "## 规则\n引用快照正文", "utf8");
    const pv = hub.projectStore.previewExternalSourceFile(srcFile);
    const refMod = hub.projectStore.importPromptModuleFromFile({
      sourcePath: srcFile,
      expectedSha256: pv.sha256,
      expectedRealPath: pv.realPath,
      mode: "reference",
      title: "外部引用模块",
      scope: "project",
      projectId: projA.id,
    });
    const refDraft = await reqJson(mgmtPort, "POST", "/management/v1/drafts", proposerToken, {
      rationale: "试图绕过来源确认改引用正文",
      target: { kind: "existing_module", moduleId: refMod.id },
      changes: { content: "被草稿篡改的引用正文" },
    });
    expect(refDraft.status).toBe(400);
  }, 30_000);

  it("草稿创建、拒绝、撤回删除与桌面删除均不改变实际上下文与 hub-state.json，桌面可见完整比较信息且草稿按提议者隔离", async () => {
    const stateDir = makeTempDir();
    const { hub, mgmtPort, projA, moduleA, hubBase, oauthToken } = await setupHub(stateDir);

    const tDraft = hub.createManagementToken({
      label: "助手甲",
      capabilities: ["drafts:propose"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 60,
    }).token;
    const tOther = hub.createManagementToken({
      label: "助手乙",
      capabilities: ["drafts:propose"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 60,
    }).token;

    const baselinePreview = hub.previewContext({ kind: "project", projectId: projA.id }).mergedText;
    const baselineActual = (await callMcp(hubBase, oauthToken, 50, "load_project_context", { project: projA.id }))
      .mergedText;
    expect(baselineActual).toBe(baselinePreview);
    const readHubConfigOnly = () => {
      const raw = JSON.parse(fs.readFileSync(path.join(stateDir, "hub-state.json"), "utf8"));
      return {
        globalPrompt: raw.globalPrompt,
        globalPromptEnabled: raw.globalPromptEnabled,
        promptModules: raw.promptModules,
        // lastAccessedAt 由正常工具访问更新，与草稿无关，排除后比较权限与正文配置。
        projects: raw.projects.map(({ lastAccessedAt: _la, ...rest }: Record<string, unknown>) => rest),
        directoryGrants: raw.directoryGrants,
        customRedlines: raw.customRedlines,
      };
    };
    const hubConfigBefore = JSON.stringify(readHubConfigOnly());
    const moduleRevisionBefore = hub.projectStore.getPromptModule(moduleA.id)!.revision;

    const createBody = {
      rationale: "根据失败样例补充语法约定",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "项目 A 现行规范第一行。\n改进后的第二行。\n补充第三条验证步骤。", maxChars: 5000 },
    };
    const createdRes = await reqJson(mgmtPort, "POST", "/management/v1/drafts", tDraft, createBody);
    expect(createdRes.status).toBe(201);
    const draft = createdRes.json.draft as Record<string, unknown>;
    const draftId = draft.id as string;

    // 草稿独立存于 management-drafts.json，hub-state.json 字节未变，预览与真实返回正文不变。
    expect(fs.existsSync(path.join(stateDir, "management-drafts.json"))).toBe(true);
    expect(JSON.stringify(readHubConfigOnly())).toBe(hubConfigBefore);
    expect(hub.projectStore.getPromptModule(moduleA.id)!.revision).toBe(moduleRevisionBefore);
    expect(hub.previewContext({ kind: "project", projectId: projA.id }).mergedText).toBe(baselinePreview);
    expect((await callMcp(hubBase, oauthToken, 51, "load_project_context", { project: projA.id })).mergedText).toBe(
      baselinePreview
    );

    // 桌面快照包含提议者、依据、目标范围、基线与当前差异。
    const snapDraft = hub.getSnapshot().promptDrafts.find((d) => d.id === draftId)!;
    expect(snapDraft.proposerLabel).toBe("助手甲");
    expect(snapDraft.rationale).toBe("根据失败样例补充语法约定");
    expect(snapDraft.targetLabel).toContain("项目A规范");
    expect(snapDraft.freshness.fresh).toBe(true);
    expect(snapDraft.baseContent).toContain("第二行");
    expect(snapDraft.resultingPreview.content).toContain("补充第三条验证步骤");
    expect(snapDraft.fieldChanges.some((f) => f.field === "maxChars")).toBe(true);

    // 助手只能看到自己的草稿：甲可见，乙不可见也不可删。
    const ownList = await reqJson(mgmtPort, "GET", "/management/v1/drafts", tDraft);
    expect(ownList.status).toBe(200);
    expect((ownList.json.drafts as Array<Record<string, unknown>>).some((d) => d.id === draftId)).toBe(true);
    const otherList = await reqJson(mgmtPort, "GET", "/management/v1/drafts", tOther);
    expect((otherList.json.drafts as Array<Record<string, unknown>>).some((d) => d.id === draftId)).toBe(false);
    expect((await reqJson(mgmtPort, "GET", `/management/v1/drafts/${draftId}`, tOther)).status).toBe(404);
    expect((await reqJson(mgmtPort, "DELETE", `/management/v1/drafts/${draftId}`, tOther)).status).toBe(404);

    // 桌面拒绝：状态变 rejected，正文与上下文不变，重复拒绝幂等。
    const rejected = hub.rejectPromptDraftOnDesktop(draftId, { note: "需要先确认影响面" });
    expect(rejected.status).toBe("rejected");
    expect(rejected.decidedBy).toBeTruthy();
    expect(rejected.note).toBe("需要先确认影响面");
    expect(hub.getSnapshot().promptDrafts.find((d) => d.id === draftId)!.status).toBe("rejected");
    expect(JSON.stringify(readHubConfigOnly())).toBe(hubConfigBefore);
    expect(hub.projectStore.getPromptModule(moduleA.id)!.revision).toBe(moduleRevisionBefore);
    expect(hub.previewContext({ kind: "project", projectId: projA.id }).mergedText).toBe(baselinePreview);

    // 提议者撤回删除自己待审草稿 -> 记录消失；上下文不变。
    const second = await reqJson(mgmtPort, "POST", "/management/v1/drafts", tDraft, createBody);
    const secondId = (second.json.draft as { id: string }).id;
    const delByCreator = await reqJson(mgmtPort, "DELETE", `/management/v1/drafts/${secondId}`, tDraft);
    expect(delByCreator.status).toBe(200);
    expect(hub.getSnapshot().promptDrafts.some((d) => d.id === secondId)).toBe(false);

    // 桌面删除草稿记录 -> 记录消失；实际上下文完全不变。
    const third = await reqJson(mgmtPort, "POST", "/management/v1/drafts", tDraft, createBody);
    const thirdId = (third.json.draft as { id: string }).id;
    hub.deletePromptDraftOnDesktop(thirdId);
    expect(hub.getSnapshot().promptDrafts.some((d) => d.id === thirdId)).toBe(false);
    expect(JSON.stringify(readHubConfigOnly())).toBe(hubConfigBefore);
    expect(hub.projectStore.getPromptModule(moduleA.id)!.revision).toBe(moduleRevisionBefore);
    expect(hub.previewContext({ kind: "project", projectId: projA.id }).mergedText).toBe(baselinePreview);
    expect((await callMcp(hubBase, oauthToken, 52, "load_project_context", { project: projA.id })).mergedText).toBe(
      baselinePreview
    );
  }, 30_000);

  it("提交时基线版本不符返回 409；并行修改目标正文、来源更新或同范围模块变化使草稿标记过期并给出原因", async () => {
    const stateDir = makeTempDir();
    const { hub, mgmtPort, projA, moduleA } = await setupHub(stateDir);
    const tDraft = hub.createManagementToken({
      label: "并发测试助手",
      capabilities: ["drafts:propose"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 60,
    }).token;

    // 提交时 expectedBaseRevision 已与当前生效版本不符 -> 409 冲突，不落草稿。
    const staleSubmit = await reqJson(mgmtPort, "POST", "/management/v1/drafts", tDraft, {
      rationale: "基线版本不符测试",
      expectedBaseRevision: moduleA.revision + 5,
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: moduleA.content + "\n新提议内容" },
    });
    expect(staleSubmit.status).toBe(409);
    expect(staleSubmit.json.error).toBe("draft_base_conflict");
    expect(hub.getSnapshot().promptDrafts).toHaveLength(0);

    // 正确基线提交成功 -> 随后桌面并行修改目标模块正文，草稿变过期。
    const base = hub.projectStore.getPromptModule(moduleA.id)!;
    const ok = await reqJson(mgmtPort, "POST", "/management/v1/drafts", tDraft, {
      rationale: "补充规则",
      expectedBaseRevision: base.revision,
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: base.content + "\n助手提议补充的条目" },
    });
    expect(ok.status).toBe(201);
    const draftId = (ok.json.draft as { id: string }).id;
    expect(hub.getSnapshot().promptDrafts.find((d) => d.id === draftId)!.freshness.fresh).toBe(true);

    hub.projectStore.updatePromptModule(moduleA.id, { content: "维护者在桌面并行修改了项目 A 正文" });
    const afterEdit = hub.getSnapshot().promptDrafts.find((d) => d.id === draftId)!;
    expect(afterEdit.freshness.fresh).toBe(false);
    expect(afterEdit.freshness.currentRevision).not.toBe(afterEdit.baseRevision);
    expect(afterEdit.freshness.conflictReasons.join("\n")).toMatch(/版本|并行|修改/);
    // 助手通过自身草稿列表也能看到过期与冲突原因，方便重新提议。
    const apiList = await reqJson(mgmtPort, "GET", "/management/v1/drafts", tDraft);
    const ownView = (apiList.json.drafts as Array<{ id: string; freshness: { fresh: boolean } }>).find(
      (d) => d.id === draftId
    )!;
    expect(ownView.freshness.fresh).toBe(false);

    // 新建模块草稿：同目标范围新增其他模块后基线范围指纹变化 -> 过期。
    const newDraftRes = await reqJson(mgmtPort, "POST", "/management/v1/drafts", tDraft, {
      rationale: "提议新增项目 A 检查模块",
      target: { kind: "new_module", scope: "project", projectId: projA.id },
      changes: { title: "新增检查模块", content: "新增检查内容正文" },
    });
    expect(newDraftRes.status).toBe(201);
    const newDraftId = (newDraftRes.json.draft as { id: string }).id;
    expect(hub.getSnapshot().promptDrafts.find((d) => d.id === newDraftId)!.freshness.fresh).toBe(true);
    hub.projectStore.addPromptModule({
      title: "维护者并行加入的同项目模块",
      scope: "project",
      projectId: projA.id,
      content: "并行加入正文",
    });
    const newAfter = hub.getSnapshot().promptDrafts.find((d) => d.id === newDraftId)!;
    expect(newAfter.freshness.fresh).toBe(false);
    expect(newAfter.freshness.conflictReasons.length).toBeGreaterThan(0);

    // 所有草稿与过期状态变化都未改动实际模块正文。
    expect(hub.projectStore.getPromptModule(moduleA.id)!.content).toBe("维护者在桌面并行修改了项目 A 正文");
  }, 30_000);
});
