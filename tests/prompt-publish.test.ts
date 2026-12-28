import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import { RuntimeEnvironmentProbe } from "../src/core/runtime-environment.js";
import { PromptVersionStore, sha256TextHex } from "../src/core/prompt-versions.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";

class MockPrompter implements ApprovalPrompter {
  calls: ApprovalPromptRequest[] = [];
  decision: ApprovalDecision = "deny";

  async ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    this.calls.push(request);
    return this.decision;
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

async function mcpRequest(
  baseUrl: string,
  token: string,
  id: number,
  method: string,
  params?: Record<string, unknown>
) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // keep empty json for non-JSON error bodies
  }
  return { httpStatus: res.status, text, json };
}

let mcpCallSeq = 1000;

async function callMcpTool(baseUrl: string, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await mcpRequest(baseUrl, token, ++mcpCallSeq, "tools/call", { name, arguments: args });
  const content = (res.json.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]?.text;
  let data: Record<string, unknown> | null = null;
  if (content) {
    try {
      data = JSON.parse(content) as Record<string, unknown>;
    } catch {
      data = { rawText: content };
    }
  }
  return {
    httpStatus: res.httpStatus,
    text: res.text,
    data,
  };
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("在桌面确认发布并回滚规范版本", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(prefix = "gemini-publish-"): string {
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

  async function setupHub(stateDir = makeTempDir()) {
    const runtimeEnvironment = new RuntimeEnvironmentProbe({
      platform: "win32",
      release: "10.0.19045",
      arch: "x64",
      now: () => Date.UTC(2026, 11, 24, 6, 0, 0),
      runProbe: async () => ({ stdout: "PS_VERSION=5.1.19041.7940\n", exitCode: 0, failed: false }),
    });
    const prompter = new MockPrompter();
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter,
      runtimeEnvironment,
      defaultGlobalRoot: path.join(stateDir, "empty-skills"),
      mcpBridgeOptions: {
        discoveryHomeDir: path.join(stateDir, "eh"),
        discoveryAppDataDir: path.join(stateDir, "ea"),
      },
      log: () => undefined,
    });
    hubs.push(hub);
    const projADir = makeTempDir("gemini-pub-proj-a-");
    const projBDir = makeTempDir("gemini-pub-proj-b-");
    const projCDir = makeTempDir("gemini-pub-proj-c-");
    const outsideDir = makeTempDir("gemini-pub-outside-");
    const projA = hub.projectStore.addProject(projADir);
    const projB = hub.projectStore.addProject(projBDir);
    const projC = hub.projectStore.addProject(projCDir);
    const moduleA = hub.projectStore.addPromptModule({
      title: "项目A目标规范",
      scope: "project",
      projectId: projA.id,
      content: "PUB_BASE_V1_A\n项目 A 初始规则第一行。",
    });
    const moduleB = hub.projectStore.addPromptModule({
      title: "项目B隔离规范",
      scope: "project",
      projectId: projB.id,
      content: "PROJ_B_ISOLATED_BODY_不可被A影响",
    });

    const mgmtPort = await hub.setManagementEnabled(true, 0);
    const hubBase = `http://127.0.0.1:${await hub.start()}`;
    const oauthToken = await completeOAuthFlow(hubBase, hub.createPairingWindow().code);
    const verdict = hub.authStore.verifyAccessToken(oauthToken);
    if (!verdict.ok || !verdict.record.pairingId) throw new Error("测试 OAuth 令牌缺少配对标识");
    const pairingId = verdict.record.pairingId;
    return {
      hub,
      prompter,
      stateDir,
      mgmtPort,
      hubBase,
      oauthToken,
      pairingId,
      projA,
      projB,
      projC,
      projADir,
      projBDir,
      projCDir,
      outsideDir,
      moduleA,
      moduleB,
    };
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

  function proposerToken(hub: HubService, projectId: string | null = null, label = "提议助手") {
    return hub.createManagementToken({
      label,
      capabilities: ["drafts:propose", "modules:read", "context:read", "activities:read"],
      allowedProjectIds: projectId === null ? null : [projectId],
      ttlMinutes: 60,
    }).token;
  }

  async function submitDraft(
    mgmtPort: number,
    token: string,
    body: Record<string, unknown>
  ): Promise<{ id: string; raw: Record<string, unknown> }> {
    const res = await reqJson(mgmtPort, "POST", "/management/v1/drafts", token, body);
    expect(res.status, res.text).toBe(201);
    const draft = res.json.draft as Record<string, unknown>;
    return { id: draft.id as string, raw: draft };
  }

  it("桌面批准发布使新请求命中新正文、项目隔离、历史完整，提交助手不能自行批准且不能重复发布", async () => {
    const { hub, mgmtPort, projA, projB, projC, moduleA, hubBase, oauthToken } = await setupHub();
    const token = proposerToken(hub, projA.id, "项目A规范助手");

    const beforeActual = (
      await callMcpTool(hubBase, oauthToken, "load_project_context", { project: projA.id })
    ).data!;
    expect(beforeActual.mergedText).toContain("PUB_BASE_V1_A");
    expect(beforeActual.mergedText).not.toContain("PUB_PUBLISHED_V2_A");
    expect(beforeActual.mergedText).toBe(hub.previewContext({ kind: "project", projectId: projA.id }).mergedText);

    // 无 drafts:propose 能力的身份不能提交草稿，自然也无从触发发布。
    const readOnly = hub.createManagementToken({
      label: "只读诊断令牌",
      capabilities: ["modules:read", "context:read"],
      allowedProjectIds: [projA.id],
      ttlMinutes: 60,
    }).token;
    const roSubmit = await reqJson(mgmtPort, "POST", "/management/v1/drafts", readOnly, {
      rationale: "只读令牌尝试提交",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "不应落草稿" },
    });
    expect(roSubmit.status).toBe(403);

    const { id: draftId } = await submitDraft(mgmtPort, token, {
      rationale: "补充 PowerShell 5.1 语法约束",
      expectedBaseRevision: moduleA.revision,
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "PUB_PUBLISHED_V2_A\n发布后的新规则第一条。" },
    });

    // 提交草稿本身不影响线上请求；助手通过管理端口尝试发布/批准得到 404。
    expect(
      (await reqJson(mgmtPort, "POST", `/management/v1/drafts/${draftId}/publish`, token, {})).status
    ).toBe(404);
    expect(
      (
        await callMcpTool(hubBase, oauthToken, "load_project_context", { project: projA.id })
      ).data!.mergedText
    ).toBe(beforeActual.mergedText);

    const revisionBefore = hub.projectStore.getPromptModule(moduleA.id)!.revision;
    const pub = hub.approvePromptDraftOnDesktop(draftId, {
      expectedCurrentRevision: revisionBefore,
    });
    expect(pub.ok).toBe(true);
    if (!pub.ok) throw new Error(pub.error);
    expect(pub.draft.status).toBe("published");
    expect(pub.draft.decidedBy).toBe("桌面维护者");
    expect(pub.draft.appliedModuleId).toBe(moduleA.id);
    expect(typeof pub.draft.publishVersionId).toBe("string");
    expect(pub.module.content).toBe("PUB_PUBLISHED_V2_A\n发布后的新规则第一条。");
    expect(pub.module.scope).toBe("project");
    expect(pub.module.projectId).toBe(projA.id);
    expect(pub.module.sourceKind).toBe("custom");
    expect(pub.module.revision).toBe(revisionBefore + 1);

    // 轻量快照摘要：有序号、动作、哈希与前后 revision，不携带整段正文快照。
    const snap = hub.getSnapshot();
    expect(snap.promptVersionSummaries).toHaveLength(1);
    const summary = snap.promptVersionSummaries[0];
    expect(summary.sequence).toBe(1);
    expect(summary.action).toBe("publish");
    expect(summary.moduleId).toBe(moduleA.id);
    expect(summary.draftId).toBe(draftId);
    expect(summary.actorLabel).toBe("桌面维护者");
    expect(summary.revisionBefore).toBe(revisionBefore);
    expect(summary.revisionAfter).toBe(revisionBefore + 1);
    expect(summary.rollbackOfVersionId).toBeNull();
    expect(summary.contentHashBefore).toBe(sha256("PUB_BASE_V1_A\n项目 A 初始规则第一行。"));
    expect(summary.contentHashAfter).toBe(sha256("PUB_PUBLISHED_V2_A\n发布后的新规则第一条。"));
    expect(summary.contentAfterChars).toBe([...pub.module.content].length);
    expect("contentBefore" in summary).toBe(false);
    expect("contentAfter" in summary).toBe(false);

    // 版本详情按需返回完整记录与差异。
    const detail = hub.getPromptVersionDetail(summary.versionId);
    expect(detail.ok).toBe(true);
    if (detail.ok) {
      expect(detail.version.contentAfter).toContain("PUB_PUBLISHED_V2_A");
      expect(detail.version.contentBefore).toContain("PUB_BASE_V1_A");
      expect(detail.diff.summary.added).toBeGreaterThanOrEqual(1);
      expect(detail.rollbackDiff).not.toBeNull();
    }

    // 落盘版本文件字段结构独立、带哈希与正文快照。
    const diskVersions = JSON.parse(
      fs.readFileSync(path.join(hub.stateDir, "prompt-versions.json"), "utf8")
    );
    expect(diskVersions.version).toBe(1);
    expect(diskVersions.nextSequence).toBe(2);
    expect(diskVersions.versions).toHaveLength(1);
    expect(diskVersions.versions[0].versionId).toBe(summary.versionId);

    // 发布后的新 HTTP /mcp 请求命中新正文，且与桌面预览一致。
    const afterActual = (
      await callMcpTool(hubBase, oauthToken, "load_project_context", { project: projA.id })
    ).data!;
    expect(afterActual.mergedText).toContain("PUB_PUBLISHED_V2_A");
    expect(afterActual.mergedText).not.toContain("PUB_BASE_V1_A");
    expect(afterActual.mergedText).toBe(hub.previewContext({ kind: "project", projectId: projA.id }).mergedText);

    // 其他项目 B、C 的预览与真实请求均不含 A 的新正文。
    for (const pid of [projB.id, projC.id]) {
      const preview = hub.previewContext({ kind: "project", projectId: pid }).mergedText;
      const actual = (
        await callMcpTool(hubBase, oauthToken, "load_project_context", { project: pid })
      ).data!.mergedText as string;
      expect(preview).not.toContain("PUB_PUBLISHED_V2_A");
      expect(actual).not.toContain("PUB_PUBLISHED_V2_A");
      expect(actual).toBe(preview);
    }
    const bActual = (
      await callMcpTool(hubBase, oauthToken, "load_project_context", { project: projB.id })
    ).data!.mergedText as string;
    expect(bActual).toContain("PROJ_B_ISOLATED_BODY_不可被A影响");

    // 重复批准已发布草稿被拒；已发布草稿不能被拒绝或删除。
    const dup = hub.approvePromptDraftOnDesktop(draftId);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.code).toBe("draft_already_published");
    expect(() => hub.rejectPromptDraftOnDesktop(draftId)).toThrow();
    expect((await reqJson(mgmtPort, "DELETE", `/management/v1/drafts/${draftId}`, token)).status).toBe(409);

    // 新建模块草稿发布：通过 addPromptModule 落 custom 模块，scope 锁在目标项目，记录新模块 ID。
    const newDraft = await submitDraft(mgmtPort, token, {
      rationale: "新增项目 A 专属交付检查规范",
      target: { kind: "new_module", scope: "project", projectId: projA.id },
      changes: { title: "交付检查规范", content: "NEW_MODULE_PUBLISHED_BODY_A", order: 250, maxChars: 4000 },
    });
    const pubNew = hub.approvePromptDraftOnDesktop(newDraft.id, {});
    expect(pubNew.ok).toBe(true);
    if (!pubNew.ok) return;
    expect(pubNew.draft.appliedModuleId).toBeTruthy();
    expect(pubNew.draft.appliedModuleId).not.toBe(moduleA.id);
    expect(pubNew.version.targetKind).toBe("new_module");
    expect(pubNew.version.sequence).toBe(2);
    expect(pubNew.version.moduleId).toBe(pubNew.draft.appliedModuleId);
    const createdMod = hub.projectStore.getPromptModule(pubNew.draft.appliedModuleId!)!;
    expect(createdMod.sourceKind).toBe("custom");
    expect(createdMod.scope).toBe("project");
    expect(createdMod.projectId).toBe(projA.id);
    expect(createdMod.order).toBe(250);
    expect(createdMod.maxChars).toBe(4000);
    expect(createdMod.content).toBe("NEW_MODULE_PUBLISHED_BODY_A");

    const projANext = (
      await callMcpTool(hubBase, oauthToken, "load_project_context", { project: projA.id })
    ).data!.mergedText as string;
    expect(projANext).toContain("NEW_MODULE_PUBLISHED_BODY_A");
    const projBNext = (
      await callMcpTool(hubBase, oauthToken, "load_project_context", { project: projB.id })
    ).data!.mergedText as string;
    expect(projBNext).not.toContain("NEW_MODULE_PUBLISHED_BODY_A");
  }, 30_000);

  it("同基线两份草稿：B 在 A 发布后过期被拒且不覆盖 A，经 rebase 与实时差异确认后才能再批准；expectedCurrentRevision 严格核对", async () => {
    const { hub, mgmtPort, projA, moduleA } = await setupHub();
    const token = proposerToken(hub, projA.id);

    // 提交端 expectedBaseRevision 不符仍 409。
    const badSubmit = await reqJson(mgmtPort, "POST", "/management/v1/drafts", token, {
      rationale: "基线版本错误",
      expectedBaseRevision: moduleA.revision + 3,
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "不会创建" },
    });
    expect(badSubmit.status).toBe(409);
    expect(badSubmit.json.error).toBe("draft_base_conflict");

    const draftA = await submitDraft(mgmtPort, token, {
      rationale: "草稿 A 提议",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "CONCURRENT_BODY_A\n来自草稿A。" },
    });
    const draftB = await submitDraft(mgmtPort, token, {
      rationale: "草稿 B 提议",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "CONCURRENT_BODY_B\n来自草稿B。" },
    });

    const pubA = hub.approvePromptDraftOnDesktop(draftA.id);
    expect(pubA.ok).toBe(true);
    const bodyAfterA = hub.projectStore.getPromptModule(moduleA.id)!;

    const bView = hub.getSnapshot().promptDrafts.find((d) => d.id === draftB.id)!;
    expect(bView.status).toBe("pending");
    expect(bView.freshness.fresh).toBe(false);
    expect(bView.freshness.liveDiff).not.toBeNull();

    // 直接批准过期 B 被拒，A 已发布正文不被覆盖，历史不增加。
    const staleApprove = hub.approvePromptDraftOnDesktop(draftB.id, {
      expectedCurrentRevision: bView.baseRevision!,
    });
    expect(staleApprove.ok).toBe(false);
    if (!staleApprove.ok) expect(staleApprove.code).toBe("draft_stale");
    const staleApproveNoExpected = hub.approvePromptDraftOnDesktop(draftB.id);
    expect(staleApproveNoExpected.ok).toBe(false);
    expect(hub.projectStore.getPromptModule(moduleA.id)!.content).toBe(bodyAfterA.content);
    expect(hub.getSnapshot().promptDrafts.find((d) => d.id === draftB.id)!.status).toBe("pending");
    expect(hub.getSnapshot().promptVersionSummaries).toHaveLength(1);

    // 目标作用范围被改动后 rebase 拒绝（防止草稿跟随目标扩权）；恢复范围后可继续。
    hub.projectStore.updatePromptModule(moduleA.id, { scope: "projects", projectId: null });
    const scopeChangedPreview = hub.previewPromptDraftRebaseOnDesktop(draftB.id);
    expect(scopeChangedPreview.ok).toBe(true);
    if (scopeChangedPreview.ok) expect(scopeChangedPreview.preview.canRebase).toBe(false);
    const scopeChangedRebase = hub.rebasePromptDraftOnDesktop(draftB.id, {});
    expect(scopeChangedRebase.ok).toBe(false);
    expect(hub.projectStore.getPromptModule(moduleA.id)!.scope).toBe("projects");
    hub.projectStore.updatePromptModule(moduleA.id, { scope: "project", projectId: projA.id });

    // 目标模块被删除时批准与 rebase 均拒绝，不自动重建模块。
    const tmpMod = hub.projectStore.addPromptModule({
      title: "将被删除的临时模块",
      scope: "project",
      projectId: projA.id,
      content: "临时模块初始正文",
    });
    const tmpDraft = await submitDraft(mgmtPort, token, {
      rationale: "针对临时模块",
      target: { kind: "existing_module", moduleId: tmpMod.id },
      changes: { content: "临时模块提议正文" },
    });
    expect(hub.projectStore.deletePromptModule(tmpMod.id)).toBe(true);
    const approveDeleted = hub.approvePromptDraftOnDesktop(tmpDraft.id);
    expect(approveDeleted.ok).toBe(false);
    const rebaseDeleted = hub.rebasePromptDraftOnDesktop(tmpDraft.id, {});
    expect(rebaseDeleted.ok).toBe(false);
    expect(hub.projectStore.getPromptModule(tmpMod.id)).toBeUndefined();

    // 预览 rebase：纯读取，不修改生效正文或草稿状态。
    const preview = hub.previewPromptDraftRebaseOnDesktop(draftB.id);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.preview.canRebase).toBe(true);
    expect(preview.preview.currentContent).toBe(bodyAfterA.content);
    expect(preview.preview.proposedContent).toBe("CONCURRENT_BODY_B\n来自草稿B。");
    expect(hub.projectStore.getPromptModule(moduleA.id)!.content).toBe(bodyAfterA.content);

    // 执行 rebase：基线字段更新为当前生效值，提议正文保持提议者原值，模块正文不变。
    const revAtRebase = hub.projectStore.getPromptModule(moduleA.id)!.revision;
    const rebased = hub.rebasePromptDraftOnDesktop(draftB.id, { expectedCurrentRevision: revAtRebase });
    expect(rebased.ok).toBe(true);
    if (!rebased.ok) return;
    expect(rebased.draft.baseContent).toBe(bodyAfterA.content);
    expect(rebased.draft.baseRevision).toBe(revAtRebase);
    expect(rebased.draft.resultingPreview.content).toBe("CONCURRENT_BODY_B\n来自草稿B。");
    expect(rebased.draft.resultingPreview.scope).toBe("project");
    expect(rebased.draft.resultingPreview.projectId).toBe(projA.id);
    expect(rebased.draft.freshness.fresh).toBe(true);
    expect(rebased.draft.rebasedBy).toBe("桌面维护者");
    expect(typeof rebased.draft.rebasedAt).toBe("number");
    expect(rebased.draft.rebaseHistory.length).toBe(1);
    expect(hub.projectStore.getPromptModule(moduleA.id)!.content).toBe(bodyAfterA.content);

    // rebase 后目标版本再次变化且界面传入过期 expectedCurrentRevision -> 拒绝，不覆盖并行修改。
    hub.projectStore.updatePromptModule(moduleA.id, { content: "并行桌面维护者改动正文" });
    const raceReject = hub.approvePromptDraftOnDesktop(draftB.id, {
      expectedCurrentRevision: revAtRebase,
    });
    expect(raceReject.ok).toBe(false);
    if (!raceReject.ok) expect(raceReject.code).toBe("draft_stale");
    expect(hub.projectStore.getPromptModule(moduleA.id)!.content).toBe("并行桌面维护者改动正文");

    // 再次 rebase 到最新版本后批准 B 成功；历史仍保留 A 的发布记录。
    const latestRev = hub.projectStore.getPromptModule(moduleA.id)!.revision;
    const rebaseAgain = hub.rebasePromptDraftOnDesktop(draftB.id, { expectedCurrentRevision: latestRev });
    expect(rebaseAgain.ok).toBe(true);
    const pubB = hub.approvePromptDraftOnDesktop(draftB.id, { expectedCurrentRevision: latestRev });
    expect(pubB.ok).toBe(true);
    expect(hub.projectStore.getPromptModule(moduleA.id)!.content).toBe("CONCURRENT_BODY_B\n来自草稿B。");
    expect(hub.getSnapshot().promptVersionSummaries).toHaveLength(2);
    const seqs = hub.getSnapshot().promptVersionSummaries.map((v) => v.sequence);
    expect([...seqs].sort((a, b) => a - b)).toEqual([1, 2]);

    // 已发布草稿不可再 rebase。
    const rebasePublished = hub.rebasePromptDraftOnDesktop(draftB.id, {});
    expect(rebasePublished.ok).toBe(false);
  }, 30_000);

  it("管理端与公网入口不可发布/回滚：所有发布/批准/回滚路径返回 404，公网 tools/list 保持 13 个工具且不含管理工具", async () => {
    const { hub, mgmtPort, projA, moduleA, hubBase, oauthToken } = await setupHub();
    const token = hub.createManagementToken({
      label: "全能力提议助手",
      capabilities: ["drafts:propose", "modules:read", "context:read", "activities:read", "environment:read"],
      allowedProjectIds: null,
      ttlMinutes: 60,
    }).token;

    // 发布一个 v2，使 v1 的旧标记只存在于历史版本中（验证管理接口不返回历史快照正文）。
    const oldMarkerContent = "HISTORICAL_V1_SECRET_MARKER\n第一版";
    hub.projectStore.updatePromptModule(moduleA.id, { content: oldMarkerContent });
    const cur = hub.projectStore.getPromptModule(moduleA.id)!;
    const d1 = await submitDraft(mgmtPort, token, {
      rationale: "发布第二版",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "CURRENT_V2_PUBLISHED_BODY" },
    });
    void cur;
    const pub1 = hub.approvePromptDraftOnDesktop(d1.id);
    expect(pub1.ok).toBe(true);
    if (!pub1.ok) return;
    const realVersionId = pub1.version.versionId;

    const d2 = await submitDraft(mgmtPort, token, {
      rationale: "待审草稿",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "STILL_PENDING_DRAFT_BODY" },
    });
    const pendingId = d2.id;

    const probes: Array<[string, string]> = [
      ["POST", `/management/v1/drafts/${pendingId}/publish`],
      ["POST", `/management/v1/drafts/${pendingId}/approve`],
      ["POST", `/management/v1/drafts/${pendingId}/rollback`],
      ["POST", "/management/v1/publish"],
      ["POST", "/management/v1/approve"],
      ["POST", "/management/v1/rollback"],
      ["POST", "/management/v1/drafts/publish"],
      ["POST", `/management/v1/versions/${realVersionId}/rollback`],
      ["POST", `/management/v1/versions/${realVersionId}/restore`],
      ["PUT", `/management/v1/drafts/${pendingId}/publish`],
      ["PUT", `/management/v1/drafts/${pendingId}/approve`],
      ["PUT", "/management/v1/publish"],
      ["PUT", `/management/v1/versions/${realVersionId}/rollback`],
      ["PATCH", `/management/v1/drafts/${pendingId}`],
      ["GET", "/management/v1/versions"],
      ["GET", `/management/v1/versions/${realVersionId}`],
    ];
    for (const [method, pathSuffix] of probes) {
      const r = await reqJson(mgmtPort, method, pathSuffix, token, method === "GET" ? undefined : { status: "published" });
      expect(r.status, `${method} ${pathSuffix}`).toBe(404);
    }

    // 管理侧 PATCH/探测均未改变草稿或版本状态。
    const checkPending = await reqJson(mgmtPort, "GET", `/management/v1/drafts/${pendingId}`, token);
    expect(checkPending.json.draft).toMatchObject({ status: "pending" });
    expect(hub.getSnapshot().promptVersionSummaries).toHaveLength(1);

    // 管理 HTTP /context 与 /modules 不含历史版本快照字段或旧版本正文快照。
    for (const p of ["/management/v1/context?projectId=" + projA.id, `/management/v1/modules?projectId=${projA.id}`]) {
      const r = await reqJson(mgmtPort, "GET", p, token);
      expect(r.status).toBe(200);
      expect(r.text).not.toContain("contentHashBefore");
      expect(r.text).not.toContain("contentHashAfter");
      expect(r.text).not.toContain("promptVersionSummaries");
      expect(r.text).not.toContain("rollbackOfVersionId");
      expect(r.text).not.toContain("HISTORICAL_V1_SECRET_MARKER");
    }

    // 管理令牌调用公网 /mcp 401；普通 OAuth access token 调用管理接口 401。
    const mgmtOnMcp = await mcpRequest(hubBase, token, 1, "tools/list");
    expect(mgmtOnMcp.httpStatus).toBe(401);
    const oauthOnMgmt = await reqJson(
      mgmtPort,
      "POST",
      `/management/v1/drafts/${pendingId}/publish`,
      oauthToken,
      {}
    );
    expect(oauthOnMgmt.status).toBe(401);

    // 公网 /mcp tools/list 只有原 13 个工具（无桥接平铺），不含任何发布/批准/回滚/草稿管理工具。
    const toolsRes = await mcpRequest(hubBase, oauthToken, 2, "tools/list");
    expect(toolsRes.httpStatus).toBe(200);
    const tools = (toolsRes.json.result as { tools: Array<{ name: string }> }).tools;
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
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
      ].sort()
    );
    for (const n of names) {
      expect(n).not.toMatch(/publish|approve|rollback|draft/i);
    }
  }, 30_000);

  it("回滚恢复新请求正文且保留变更历史，不恢复已撤销的写入/读取许可，不启用已停用模块，不复活已删除模块", async () => {
    const {
      hub,
      prompter,
      mgmtPort,
      projA,
      projADir,
      outsideDir,
      moduleA,
      hubBase,
      oauthToken,
      pairingId,
    } = await setupHub();
    const token = proposerToken(hub, projA.id);

    // 1) 先授予限时写入与外部目录会话读取，发布 v2、v3，然后撤销授权。
    const grantWrite = hub.projectStore.grantWrite30m(projADir, 30, pairingId);
    expect(hub.projectStore.resolveTimedWriteGrant(projADir, pairingId)).not.toBeNull();
    expect(hub.projectStore.isWriteApproved(projADir, pairingId)).toBe(true);
    const outsideReadGrant = hub.projectStore.grantDirectoryRead(outsideDir, "session", pairingId);
    const outsideFile = path.join(outsideDir, "outside-note.txt");
    fs.writeFileSync(outsideFile, "outside-initial", "utf8");
    expect(hub.projectStore.resolveReadApproval(outsideFile, pairingId)).toMatchObject({
      kind: "directory_session",
    });

    const targetFile = path.join(projADir, "perm-verify.txt");
    fs.writeFileSync(targetFile, "file-before-grant-revoke", "utf8");

    // 有效期内写入免弹窗。
    const writeWithGrant = await callMcpTool(hubBase, oauthToken, "write_file", {
      file: targetFile,
      content: "written-while-grant-valid",
    });
    expect(writeWithGrant.data?.status).toBe("ok");
    expect(writeWithGrant.data?.approval).toBe("write_30m_cached");

    const d1 = await submitDraft(mgmtPort, token, {
      rationale: "发布 v2 正文",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "ROLLBACK_V2_BODY\n第二版正文。" },
    });
    const pub1 = hub.approvePromptDraftOnDesktop(d1.id);
    expect(pub1.ok).toBe(true);
    if (!pub1.ok) return;
    const versionV2 = pub1.version;

    const d2 = await submitDraft(mgmtPort, token, {
      rationale: "发布 v3 正文",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "ROLLBACK_V3_BODY\n第三版正文。" },
    });
    const pub2 = hub.approvePromptDraftOnDesktop(d2.id);
    expect(pub2.ok).toBe(true);
    if (!pub2.ok) return;
    const versionV3 = pub2.version;
    expect(versionV3.sequence).toBeGreaterThan(versionV2.sequence);
    expect(
      (await callMcpTool(hubBase, oauthToken, "load_project_context", { project: projA.id })).data!.mergedText
    ).toContain("ROLLBACK_V3_BODY");

    // 授权中心收回临时写入与普通目录会话授权。
    expect(hub.projectStore.revokeTimedWriteGrant(grantWrite.rootPath, pairingId)).toBe(true);
    expect(hub.projectStore.revokeDirectoryGrant(outsideReadGrant.grant!.id)).toBe(true);
    expect(hub.projectStore.resolveTimedWriteGrant(targetFile, pairingId)).toBeNull();
    expect(hub.projectStore.isWriteApproved(targetFile, pairingId)).toBe(false);
    expect(hub.projectStore.resolveReadApproval(outsideFile, pairingId)).toBeNull();

    // 2) 正常回滚（模块仍启用）：回滚到 v2 发布版本产生的正文（contentAfter）。
    const rb1 = hub.rollbackPromptVersionOnDesktop(versionV2.versionId, { reason: "回滚到 v2 正文" });
    expect(rb1.ok).toBe(true);
    if (!rb1.ok) return;
    expect(rb1.keptDisabled).toBe(false);
    expect(rb1.module.content).toBe("ROLLBACK_V2_BODY\n第二版正文。");
    expect(rb1.module.scope).toBe("project");
    expect(rb1.module.projectId).toBe(projA.id);

    // 新发起的真实 /mcp 请求恢复目标历史正文。
    const afterRbActual = (
      await callMcpTool(hubBase, oauthToken, "load_project_context", { project: projA.id })
    ).data!.mergedText as string;
    expect(afterRbActual).toContain("ROLLBACK_V2_BODY");
    expect(afterRbActual).not.toContain("ROLLBACK_V3_BODY");
    expect(afterRbActual).toBe(hub.previewContext({ kind: "project", projectId: projA.id }).mergedText);

    // 历史 append-only：原两条 publish 记录原样保留，新增一条 rollback 记录，序号严格递增。
    const summariesAfterRb1 = hub.getSnapshot().promptVersionSummaries;
    expect(summariesAfterRb1.length).toBe(3);
    const sequences = summariesAfterRb1.map((v) => v.sequence).sort((a, b) => a - b);
    expect(sequences).toEqual([1, 2, 3]);
    const rbEntry = summariesAfterRb1.find((v) => v.action === "rollback")!;
    expect(rbEntry.rollbackOfVersionId).toBe(versionV2.versionId);
    expect(rbEntry.sequence).toBeGreaterThan(versionV3.sequence);
    expect(rbEntry.contentHashAfter).toBe(sha256("ROLLBACK_V2_BODY\n第二版正文。"));
    const allVersionsDetail = summariesAfterRb1.map((v) => hub.getPromptVersionDetail(v.versionId));
    expect(allVersionsDetail.every((d) => d.ok)).toBe(true);

    // 回滚后权限没有恢复：写入仍然弹出审批，拒绝后磁盘文件不变。
    const callsBeforeWrite = prompter.calls.length;
    const diskBeforeWrite = fs.readFileSync(targetFile, "utf8");
    const deniedWrite = await callMcpTool(hubBase, oauthToken, "write_file", {
      file: targetFile,
      content: "MUST_NOT_BE_WRITTEN_AFTER_ROLLBACK",
    });
    expect(prompter.calls.length).toBe(callsBeforeWrite + 1);
    expect(deniedWrite.data?.status).toBe("denied");
    expect(fs.readFileSync(targetFile, "utf8")).toBe(diskBeforeWrite);

    // 已撤销的外部目录会话读取也不会因回滚恢复：read_file 重新询问且未放行正文。
    const callsBeforeRead = prompter.calls.length;
    const deniedRead = await callMcpTool(hubBase, oauthToken, "read_file", { file: outsideFile });
    expect(prompter.calls.length).toBe(callsBeforeRead + 1);
    expect(deniedRead.text).not.toContain("outside-initial");

    // 3) 停用模块回滚：只恢复正文，不重新启用、不改 scope/order/maxChars，返回 keptDisabled 提示。
    hub.projectStore.updatePromptModule(moduleA.id, { enabled: false, order: 345, maxChars: 8888 });
    const rb2 = hub.rollbackPromptVersionOnDesktop(versionV3.versionId, { reason: "停用状态下回滚正文" });
    expect(rb2.ok).toBe(true);
    if (!rb2.ok) return;
    expect(rb2.keptDisabled).toBe(true);
    expect(rb2.message).toContain("停用");
    expect(rb2.message).toContain("未自动重新启用");
    expect(rb2.module.content).toBe("ROLLBACK_V3_BODY\n第三版正文。");
    expect(rb2.module.enabled).toBe(false);
    expect(rb2.module.order).toBe(345);
    expect(rb2.module.maxChars).toBe(8888);
    expect(rb2.module.scope).toBe("project");
    const contextWhileDisabled = (
      await callMcpTool(hubBase, oauthToken, "load_project_context", { project: projA.id })
    ).data!.mergedText as string;
    expect(contextWhileDisabled).not.toContain("ROLLBACK_V3_BODY");

    // 已发布草稿不会因回滚被重置为 pending。
    const draftsAfterRb = hub.getSnapshot().promptDrafts;
    expect(draftsAfterRb.find((d) => d.id === d1.id)!.status).toBe("published");
    expect(draftsAfterRb.find((d) => d.id === d2.id)!.status).toBe("published");
    expect(hub.approvePromptDraftOnDesktop(d1.id).ok).toBe(false);

    // 4) 模块被删除或所属项目被移除后：回滚拒绝且不重建模块、不写新历史。
    const modDel = hub.projectStore.addPromptModule({
      title: "待删自定义模块",
      scope: "project",
      projectId: projA.id,
      content: "待删模块初始正文",
    });
    const dDel = await submitDraft(mgmtPort, token, {
      rationale: "修改待删模块",
      target: { kind: "existing_module", moduleId: modDel.id },
      changes: { content: "待删模块已发布正文" },
    });
    const pubDel = hub.approvePromptDraftOnDesktop(dDel.id);
    expect(pubDel.ok).toBe(true);
    if (!pubDel.ok) return;
    expect(hub.projectStore.deletePromptModule(modDel.id)).toBe(true);
    const versionCountBeforeDeletedRollback = hub.getSnapshot().promptVersionSummaries.length;
    const rbDeleted = hub.rollbackPromptVersionOnDesktop(pubDel.version.versionId, { reason: "删除后尝试回滚" });
    expect(rbDeleted.ok).toBe(false);
    if (!rbDeleted.ok) expect(rbDeleted.code).toBe("module_deleted");
    expect(hub.projectStore.getPromptModule(modDel.id)).toBeUndefined();
    expect(hub.getSnapshot().promptVersionSummaries.length).toBe(versionCountBeforeDeletedRollback);

    // 不存在版本 ID 的回滚返回 version_not_found。
    const rbMissing = hub.rollbackPromptVersionOnDesktop("pv_does_not_exist_000", {});
    expect(rbMissing.ok).toBe(false);
    if (!rbMissing.ok) expect(rbMissing.code).toBe("version_not_found");
  }, 30_000);

  it("审计与版本历史凭据脱敏：rationale、批准/回滚说明中的凭据样式不进入落盘文件、快照或详情，且快照不含权限/来源路径", async () => {
    const { hub, mgmtPort, projA, moduleA, stateDir } = await setupHub();
    const token = proposerToken(hub, projA.id);

    const secrets = [
      "supersecretvalue123456",
      "abcdsecretvalue",
      "abcdefghij1234567890",
      "publishsecret987654",
      "rollbackcookie999",
      "rollbacktoken888",
      "fake_rollback_11112222",
    ];
    const draft = await submitDraft(mgmtPort, token, {
      rationale:
        "修复规范 TOKEN=supersecretvalue123456 以及 Cookie: __Secure-1PSID=abcdsecretvalue 管理令牌 gwm_local_abcdefghij1234567890",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "SAFE_PUBLISHED_BODY_FOR_REDACTION" },
    });
    // 提交返回的管理端草稿视图里 rationale 也应已脱敏。
    expect(JSON.stringify(draft.raw)).not.toContain("supersecretvalue123456");

    const pub = hub.approvePromptDraftOnDesktop(draft.id, {
      note: "桌面批准备注 TOKEN=publishsecret987654",
    });
    expect(pub.ok).toBe(true);
    if (!pub.ok) return;
    // 当前正文与所选版本正文已一致时不产生空回滚记录。
    const noopRollback = hub.rollbackPromptVersionOnDesktop(pub.version.versionId, {
      reason: "无变化回滚 TOKEN=noopsecret123456789",
    });
    expect(noopRollback.ok).toBe(false);
    if (!noopRollback.ok) expect(noopRollback.code).toBe("no_content_change");
    const pub2Draft = await submitDraft(mgmtPort, token, {
      rationale: "再改一次",
      target: { kind: "existing_module", moduleId: moduleA.id },
      changes: { content: "SAFE_PUBLISHED_BODY_V3_FOR_REDACTION" },
    });
    const pub2 = hub.approvePromptDraftOnDesktop(pub2Draft.id, {});
    expect(pub2.ok).toBe(true);
    const rbOk = hub.rollbackPromptVersionOnDesktop(pub.version.versionId, {
      reason:
        "回滚理由 Cookie: __Secure-1PSID=rollbackcookie999 TOKEN=rollbacktoken888 gwm_local_fake_rollback_11112222",
    });
    expect(rbOk.ok).toBe(true);

    const filesToCheck = ["prompt-versions.json", "management-drafts.json"].map((name) =>
      fs.readFileSync(path.join(stateDir, name), "utf8")
    );
    const snapshots = [
      JSON.stringify(hub.getSnapshot()),
      JSON.stringify(hub.getPromptVersionDetail(pub.version.versionId)),
      JSON.stringify(hub.getPromptVersionDetail(rbOk.ok ? rbOk.version.versionId : "")),
    ];
    for (const blob of [...filesToCheck, ...snapshots]) {
      for (const secret of secrets) {
        expect(blob).not.toContain(secret);
      }
    }

    // 版本记录字段白名单：不含目录授权、三级权限、来源路径、令牌或 Cookie 字段。
    const allowedKeys = new Set([
      "versionId",
      "sequence",
      "action",
      "createdAt",
      "moduleId",
      "moduleTitle",
      "targetKind",
      "scope",
      "projectId",
      "draftId",
      "rollbackOfVersionId",
      "actorLabel",
      "note",
      "revisionBefore",
      "revisionAfter",
      "contentBefore",
      "contentAfter",
      "contentHashBefore",
      "contentHashAfter",
    ]);
    for (const v of hub.promptVersions.listSummaries()) {
      const detail = hub.getPromptVersionDetail(v.versionId);
      expect(detail.ok).toBe(true);
      if (detail.ok) {
        for (const key of Object.keys(detail.version)) {
          expect(allowedKeys.has(key), `unexpected version key ${key}`).toBe(true);
        }
      }
    }
  }, 30_000);

  it("多文件写入故障注入一致性：草稿落盘或版本落盘抛错一次时完整补偿恢复，重试发布成功", async () => {
    const { hub, mgmtPort, projA, moduleA, hubBase, oauthToken } = await setupHub();
    const token = proposerToken(hub, projA.id);

    const makeDraft = async (content: string) =>
      submitDraft(mgmtPort, token, {
        rationale: "故障注入测试草稿",
        target: { kind: "existing_module", moduleId: moduleA.id },
        changes: { content },
      });

    // 场景 A：标记草稿发布/保存草稿文件时抛错一次。
    const d1 = await makeDraft("FAULT_INJECT_BODY_SHOULD_ROLLBACK_A");
    const moduleBefore = hub.projectStore.getPromptModule(moduleA.id)!;
    const hubStateBytesBefore = fs.readFileSync(path.join(hub.stateDir, "hub-state.json"), "utf8");

    const draftsAny = hub.promptDrafts as unknown as { save: () => void };
    const origDraftSave = draftsAny.save.bind(hub.promptDrafts);
    let failDraftSave = true;
    draftsAny.save = () => {
      if (failDraftSave) {
        failDraftSave = false;
        throw new Error("simulated management-drafts.json write failure");
      }
      origDraftSave();
    };
    try {
      const failed = hub.approvePromptDraftOnDesktop(d1.id);
      expect(failed.ok).toBe(false);
      if (!failed.ok) expect(failed.error).toBeTruthy();
    } finally {
      draftsAny.save = origDraftSave;
    }

    expect(hub.projectStore.getPromptModule(moduleA.id)!.content).toBe(moduleBefore.content);
    expect(hub.projectStore.getPromptModule(moduleA.id)!.revision).toBe(moduleBefore.revision);
    expect(hub.getSnapshot().promptDrafts.find((d) => d.id === d1.id)!.status).toBe("pending");
    expect(hub.getSnapshot().promptVersionSummaries).toHaveLength(0);
    expect(fs.readFileSync(path.join(hub.stateDir, "hub-state.json"), "utf8")).toBe(hubStateBytesBefore);
    const diskDraftsAfterFail = JSON.parse(
      fs.readFileSync(path.join(hub.stateDir, "management-drafts.json"), "utf8")
    );
    expect(diskDraftsAfterFail.drafts.find((d: { id: string }) => d.id === d1.id).status).toBe("pending");
    const diskVersionsAfterFail = JSON.parse(
      fs.readFileSync(path.join(hub.stateDir, "prompt-versions.json"), "utf8")
    );
    expect(diskVersionsAfterFail.versions).toHaveLength(0);

    // 故障恢复后重试发布成功，模块、草稿与版本历史一致。
    const retry1 = hub.approvePromptDraftOnDesktop(d1.id);
    expect(retry1.ok).toBe(true);
    expect(hub.getSnapshot().promptVersionSummaries).toHaveLength(1);
    expect(hub.getSnapshot().promptDrafts.find((d) => d.id === d1.id)!.status).toBe("published");
    expect(
      (await callMcpTool(hubBase, oauthToken, "load_project_context", { project: projA.id })).data!.mergedText
    ).toContain("FAULT_INJECT_BODY_SHOULD_ROLLBACK_A");

    // 场景 B：写版本历史文件时抛错一次，模块与草稿同样完整回滚。
    const d2 = await makeDraft("FAULT_INJECT_BODY_SHOULD_ROLLBACK_B");
    const moduleBefore2 = hub.projectStore.getPromptModule(moduleA.id)!;
    const versionsAny = hub.promptVersions as unknown as { save: () => void };
    const origVersionSave = versionsAny.save.bind(hub.promptVersions);
    let failVersionSave = true;
    versionsAny.save = () => {
      if (failVersionSave) {
        failVersionSave = false;
        throw new Error("simulated prompt-versions.json write failure");
      }
      origVersionSave();
    };
    try {
      const failed2 = hub.approvePromptDraftOnDesktop(d2.id);
      expect(failed2.ok).toBe(false);
    } finally {
      versionsAny.save = origVersionSave;
    }
    expect(hub.projectStore.getPromptModule(moduleA.id)!.content).toBe(moduleBefore2.content);
    expect(hub.projectStore.getPromptModule(moduleA.id)!.revision).toBe(moduleBefore2.revision);
    expect(hub.getSnapshot().promptDrafts.find((d) => d.id === d2.id)!.status).toBe("pending");
    expect(hub.getSnapshot().promptVersionSummaries).toHaveLength(1);
    expect(
      JSON.parse(fs.readFileSync(path.join(hub.stateDir, "prompt-versions.json"), "utf8")).versions
    ).toHaveLength(1);

    const retry2 = hub.approvePromptDraftOnDesktop(d2.id);
    expect(retry2.ok).toBe(true);
    expect(hub.getSnapshot().promptVersionSummaries).toHaveLength(2);

    // 回滚过程写版本文件失败时也补偿回模块正文，不留半条回滚历史。
    const firstPubVersionId = retry1.ok ? retry1.version.versionId : "";
    const beforeRbFailContent = hub.projectStore.getPromptModule(moduleA.id)!.content;
    let failVersionSave2 = true;
    versionsAny.save = () => {
      if (failVersionSave2) {
        failVersionSave2 = false;
        throw new Error("simulated prompt-versions.json write failure during rollback");
      }
      origVersionSave();
    };
    try {
      const rbFailed = hub.rollbackPromptVersionOnDesktop(firstPubVersionId, { reason: "故障注入回滚" });
      expect(rbFailed.ok).toBe(false);
    } finally {
      versionsAny.save = origVersionSave;
    }
    expect(hub.projectStore.getPromptModule(moduleA.id)!.content).toBe(beforeRbFailContent);
    expect(hub.getSnapshot().promptVersionSummaries).toHaveLength(2);
    expect(
      JSON.parse(fs.readFileSync(path.join(hub.stateDir, "prompt-versions.json"), "utf8")).versions
    ).toHaveLength(2);
  }, 30_000);

  it("版本历史与草稿附加字段跨重启持久化兼容加载，损坏条目被容错跳过", async () => {
    const first = await setupHub();
    const token = proposerToken(first.hub, first.projA.id);
    const draft = await submitDraft(first.mgmtPort, token, {
      rationale: "跨重启持久化验证",
      target: { kind: "existing_module", moduleId: first.moduleA.id },
      changes: { content: "PERSISTED_PUBLISHED_BODY_AFTER_RESTART" },
    });
    const rev0 = first.hub.projectStore.getPromptModule(first.moduleA.id)!.revision;
    const rebase = first.hub.rebasePromptDraftOnDesktop(draft.id, { expectedCurrentRevision: rev0 });
    // fresh 草稿也允许显式核对基线重记或返回无需重比对？按契约 pending 可 rebase（幂等重记基线）。
    expect(rebase.ok).toBe(true);
    const pub = first.hub.approvePromptDraftOnDesktop(draft.id);
    expect(pub.ok).toBe(true);
    if (!pub.ok) return;
    const appliedModuleId = pub.draft.appliedModuleId!;
    const versionId = pub.version.versionId;
    await first.hub.close();

    // 往版本文件注入坏条目，重启后跳过坏条目且不影响正常版本。
    const versionFile = path.join(first.stateDir, "prompt-versions.json");
    const parsed = JSON.parse(fs.readFileSync(versionFile, "utf8"));
    parsed.versions.push({ versionId: "pv_bad", sequence: "not-a-number", contentAfter: 123 });
    parsed.versions.push({ versionId: "pv_tampered", sequence: 99, action: "publish", moduleId: first.moduleA.id, contentAfter: "TAMPERED", contentHashAfter: "bad-hash" });
    fs.writeFileSync(versionFile, JSON.stringify(parsed), "utf8");

    // 直接用新 HubService 实例（不重复 addProject）读取干净持久化状态。
    const cleanReload = new HubService({
      port: 0,
      stateDir: first.stateDir,
      publicBaseUrl: null,
      prompter: new MockPrompter(),
      defaultGlobalRoot: path.join(first.stateDir, "empty-skills"),
      mcpBridgeOptions: { discoveryHomeDir: path.join(first.stateDir, "eh"), discoveryAppDataDir: path.join(first.stateDir, "ea") },
      log: () => undefined,
    });
    hubs.push(cleanReload);
    const mod = cleanReload.projectStore.getPromptModule(appliedModuleId);
    expect(mod).toBeDefined();
    expect(mod!.content).toBe("PERSISTED_PUBLISHED_BODY_AFTER_RESTART");
    const summaries = cleanReload.getSnapshot().promptVersionSummaries;
    expect(summaries.map((s) => s.versionId)).toEqual([versionId]);
    const detail = cleanReload.getPromptVersionDetail(versionId);
    expect(detail.ok).toBe(true);
    const persistedDraft = cleanReload.getSnapshot().promptDrafts.find((d) => d.id === draft.id)!;
    expect(persistedDraft.status).toBe("published");
    expect(persistedDraft.appliedModuleId).toBe(appliedModuleId);
    expect(persistedDraft.rebaseHistory.length).toBe(1);
    expect(persistedDraft.publishVersionId).toBe(versionId);
  }, 30_000);

  it("版本历史最多保留 200 条且 nextSequence 持久化单调递增，超限淘汰最早条目而不重号", () => {
    const stateDir = makeTempDir("gemini-version-cap-");
    const store = new PromptVersionStore({ stateDir, now: () => Date.UTC(2026, 11, 24, 8, 0, 0) });
    for (let i = 1; i <= 205; i++) {
      const text = `VERSION_BODY_${i}`;
      store.appendVersion({
        action: "publish",
        moduleId: "mod_cap_test",
        moduleTitle: "容量测试模块",
        targetKind: "existing_module",
        scope: "project",
        projectId: "proj_x",
        draftId: null,
        rollbackOfVersionId: null,
        actorLabel: "桌面维护者",
        note: null,
        revisionBefore: i,
        revisionAfter: i + 1,
        contentBefore: i === 1 ? "" : `VERSION_BODY_${i - 1}`,
        contentAfter: text,
        contentHashBefore: i === 1 ? sha256TextHex("") : sha256TextHex(`VERSION_BODY_${i - 1}`),
        contentHashAfter: sha256TextHex(text),
      });
    }
    let summaries = store.listSummaries();
    expect(summaries).toHaveLength(200);
    expect(summaries[0].sequence).toBe(205);
    expect(summaries[summaries.length - 1].sequence).toBe(6);

    // 跨实例重载后 nextSequence 继续为 206，不回退也不与保留条目重号。
    const reloaded = new PromptVersionStore({ stateDir });
    const next = reloaded.appendVersion({
      action: "publish",
      moduleId: "mod_cap_test",
      moduleTitle: "容量测试模块",
      targetKind: "existing_module",
      scope: "project",
      projectId: "proj_x",
      draftId: null,
      rollbackOfVersionId: null,
      actorLabel: "桌面维护者",
      note: null,
      revisionBefore: 205,
      revisionAfter: 206,
      contentBefore: "VERSION_BODY_205",
      contentAfter: "VERSION_BODY_206",
      contentHashBefore: sha256TextHex("VERSION_BODY_205"),
      contentHashAfter: sha256TextHex("VERSION_BODY_206"),
    });
    expect(next.sequence).toBe(206);
    summaries = reloaded.listSummaries();
    expect(summaries).toHaveLength(200);
    expect(new Set(summaries.map((s) => s.sequence)).size).toBe(200);
    expect(summaries[summaries.length - 1].sequence).toBe(7);
  });
});
