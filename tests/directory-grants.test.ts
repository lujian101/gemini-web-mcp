import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import { ProjectStore } from "../src/core/projects.js";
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

describe("拆分项目工作区与普通授权目录", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-hub-grants-test-"));
    tempDirs.push(dir);
    return dir;
  }

  function samePath(a: string, b: string): boolean {
    const norm = (p: string) => path.normalize(p).replace(/[\\/]+$/, "").toLowerCase();
    return norm(a) === norm(b);
  }

  afterEach(async () => {
    for (const h of hubs.splice(0)) {
      await h.close();
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // (a) 弹窗 session/forever 读取授权不新增 ProjectRecord。
  it("弹窗会话与长期读取授权只产生授权目录，不产生任何项目记录", () => {
    const store = new ProjectStore(makeTempDir());
    const dirA = makeTempDir();
    const dirB = makeTempDir();

    const session = store.grantDirectoryRead(dirA, "session", "pairing-1");
    expect(session.grant?.scope).toBe("session");
    expect(session.project).toBeUndefined();

    const forever = store.grantDirectoryRead(dirB, "forever", "pairing-1");
    expect(forever.grant?.scope).toBe("forever");
    expect(forever.project).toBeUndefined();

    expect(store.listProjectsWithStatus()).toHaveLength(0);
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(2);
    // 授权目录不出现在项目上下文的项目清单里
    expect(store.findProjectForPath(dirA)).toBeUndefined();
    expect(store.findProjectByQuery(dirB)).toBeUndefined();
    // 重复授予幂等：同一路径同作用域不膨胀
    store.grantDirectoryRead(dirB, "forever", "pairing-2");
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(2);
  });

  // (b) load_project_context 传入普通授权目录路径时仅返回全局提示词 + 仓库规范文件。
  it("对已授权的普通目录加载上下文时不签发 projectContext、不返回项目级技能", async () => {
    const stateDir = makeTempDir();
    const grantDir = makeTempDir();
    fs.writeFileSync(path.join(grantDir, "AGENTS.md"), "# Grant Dir Rules\nFollow grants.", "utf8");
    const projectDir = makeTempDir();
    fs.mkdirSync(path.join(projectDir, "my-skill"));
    fs.writeFileSync(
      path.join(projectDir, "my-skill", "SKILL.md"),
      "---\nname: my-skill\ndescription: 项目技能\n---\n正文",
      "utf8"
    );

    // 弹窗：list_directory(授权目录) -> allow_forever；list_directory(项目) -> allow_forever
    const prompter = new MockPrompter(["allow_forever", "allow_forever"]);
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter,
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    // 授权目录：弹窗 allow_forever 后只产生授权目录，不产生项目
    const listed = await callTool(baseUrl, token, 1, "list_directory", { directory: grantDir });
    expect(listed.data.status).toBe("ok");
    expect(hub.projectStore.listProjectsWithStatus()).toHaveLength(0);
    expect(hub.projectStore.listDirectoryGrantsWithStatus()).toHaveLength(1);

    const grantCtx = await callTool(baseUrl, token, 2, "load_project_context", { project: grantDir });
    expect(grantCtx.data.status).toBe("ok");
    expect(grantCtx.data.projectContext).toBeUndefined();
    expect(Object.keys(grantCtx.data.project)).toEqual(["rootPath"]);
    expect(samePath(grantCtx.data.project.rootPath, grantDir)).toBe(true);
    expect(grantCtx.data.projectPrompt).toBeNull();
    expect(grantCtx.data.mergedText).toContain("全局提示词");
    expect(grantCtx.data.mergedText).toContain("Follow grants.");

    // 已登记项目：正常签发 projectContext；无参 registeredProjects 只列正式项目
    hub.projectStore.addProject(projectDir);
    const projectCtx = await callTool(baseUrl, token, 3, "load_project_context", { project: projectDir });
    expect(projectCtx.data.status).toBe("ok");
    expect(projectCtx.data.projectContext).toBeTruthy();

    const globalCtx = await callTool(baseUrl, token, 4, "load_project_context", {});
    expect(globalCtx.data.registeredProjects).toHaveLength(1);
    expect(samePath(globalCtx.data.registeredProjects[0].rootPath, projectDir)).toBe(true);
  });

  // (c) 跨双表最深路径优先裁决。
  it("按跨双表最深路径优先裁决：子项目策略不被父级授权目录绕过，项目 deny 对子树绝对生效", () => {
    const store = new ProjectStore(makeTempDir());
    const parent = makeTempDir();
    const denyChild = path.join(parent, "deny-child");
    const askChild = path.join(parent, "ask-child");
    const freeChild = path.join(parent, "free-child");
    for (const dir of [denyChild, askChild, freeChild]) fs.mkdirSync(dir);

    store.grantDirectoryRead(parent, "forever");
    // 父级 forever 授权目录放行未覆盖的子树
    expect(store.isReadApproved(path.join(parent, "plain.txt"))).toBe(true);

    // 子项目 deny：父级授权不得绕过
    const denyProject = store.addProject(denyChild);
    store.updateProject(denyProject.id, { readMode: "deny" });
    expect(store.isReadApproved(path.join(denyChild, "deep.txt"))).toBe(false);

    // 子项目 ask：父级 forever 授权不得绕过
    const askProject = store.addProject(askChild);
    store.updateProject(askProject.id, { readMode: "ask" });
    expect(store.isReadApproved(path.join(askChild, "deep.txt"))).toBe(false);
    expect(store.getProjectPermissionDenial(path.join(askChild, "deep.txt"), "read")).toBeNull();

    // 子授权目录在祖先 ask 项目内按授权范围放行（deny 子项目内不放行）
    const grant = store.grantDirectoryRead(freeChild, "forever").grant!;
    expect(store.isReadApproved(path.join(freeChild, "deep.txt"))).toBe(true);
    expect(store.isReadApproved(path.join(askChild, "other.txt"))).toBe(false);
    const denyInner = path.join(denyChild, "inner");
    fs.mkdirSync(denyInner);
    store.grantDirectoryRead(denyInner, "forever");
    expect(store.isReadApproved(path.join(denyInner, "deep.txt"))).toBe(false);
    expect(grant.scope).toBe("forever");
  });

  // (d) session 授权目录严格按 pairingId 隔离。
  it("会话授权目录严格按配对隔离，长期授权目录对所有配对生效", () => {
    const store = new ProjectStore(makeTempDir());
    const sessionDir = makeTempDir();
    const foreverDir = makeTempDir();

    store.grantDirectoryRead(sessionDir, "session", "pairing-A");
    expect(store.isReadApproved(sessionDir, "pairing-A")).toBe(true);
    expect(store.isReadApproved(sessionDir, "pairing-B")).toBe(false);
    expect(store.isReadApproved(sessionDir)).toBe(false);

    store.grantDirectoryRead(foreverDir, "forever", "pairing-A");
    expect(store.isReadApproved(foreverDir, "pairing-B")).toBe(true);
    expect(store.isReadApproved(foreverDir)).toBe(true);
  });

  // (e) readMode="ask" 项目弹窗放行。
  it("每次询问项目放行：会话授权不改项目策略，长期记住根目录切 auto，长期记住子目录只建子目录授权", () => {
    const store = new ProjectStore(makeTempDir());
    const root = makeTempDir();
    const sub = path.join(root, "sub");
    fs.mkdirSync(sub);

    const project = store.addProject(root);
    store.updateProject(project.id, { readMode: "ask" });

    // allow_session：仅按目标目录 + pairingId 授会话读取，不改项目策略、不新建项目，
    // 且会话放行走独立内存结构，不混入授权目录表（两表严格同路径互斥）。
    const session = store.grantDirectoryRead(root, "session", "pairing-A");
    expect(session.project?.id).toBe(project.id);
    expect(session.grant).toBeUndefined();
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(0);
    expect(store.getProject(project.id)?.readMode).toBe("ask");
    expect(store.isReadApproved(root, "pairing-A")).toBe(true);
    expect(store.isReadApproved(root, "pairing-B")).toBe(false);

    // allow_forever 命中项目根目录：直接切该项目 readMode="auto"
    const foreverRoot = store.grantDirectoryRead(root, "forever", "pairing-B");
    expect(foreverRoot.project?.id).toBe(project.id);
    expect(foreverRoot.grant).toBeUndefined();
    expect(store.getProject(project.id)?.readMode).toBe("auto");
    expect(store.isReadApproved(root, "pairing-B")).toBe(true);
    expect(store.listDirectoryGrantsWithStatus().filter((g) => g.rootPath === root)).toHaveLength(0);

    // allow_forever 命中子目录：仅对该子目录建 forever 授权目录，不放大整个项目
    store.updateProject(project.id, { readMode: "ask" });
    const foreverSub = store.grantDirectoryRead(sub, "forever", "pairing-B");
    expect(foreverSub.project).toBeUndefined();
    expect(samePath(foreverSub.grant!.rootPath, sub)).toBe(true);
    expect(store.getProject(project.id)?.readMode).toBe("ask");
    expect(store.isReadApproved(sub, "pairing-A")).toBe(true);
    expect(store.isReadApproved(root, "pairing-A")).toBe(false);
    expect(store.isReadApproved(path.join(root, "other.txt"), "pairing-A")).toBe(false);
  });

  // (f) forever 父级授权目录自动合并清理被覆盖的 forever 子授权目录。
  it("长期记住父级授权目录时合并清理被覆盖的长期子授权目录，不删项目、不跨 ask/deny 子项目边界", () => {
    const store = new ProjectStore(makeTempDir());
    const parent = makeTempDir();
    const covered = path.join(parent, "covered");
    const freeInner = path.join(parent, "free", "inner");
    const askShield = path.join(parent, "shielded");
    const askShieldInner = path.join(askShield, "inner");
    const autoZone = path.join(parent, "auto-zone");
    const autoZoneInner = path.join(autoZone, "inner");
    for (const dir of [covered, freeInner, askShield, askShieldInner, autoZone, autoZoneInner]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    store.grantDirectoryRead(covered, "forever");
    store.grantDirectoryRead(freeInner, "forever");
    store.grantDirectoryRead(askShieldInner, "forever");
    store.grantDirectoryRead(autoZoneInner, "forever");
    // ask 子项目与 deny 子项目构成隔断
    const askProject = store.addProject(askShield);
    store.updateProject(askProject.id, { readMode: "ask" });
    const autoProject = store.addProject(autoZone);
    store.updateProject(autoProject.id, { readMode: "auto" });
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(4);

    store.grantDirectoryRead(parent, "forever");
    const remaining = store.listDirectoryGrantsWithStatus().map((g) => g.rootPath);
    const hasPath = (target: string) => remaining.some((p) => samePath(p, target));
    // 被覆盖的普通子授权目录被合并；ask/deny 子项目之下的子授权目录保留
    expect(hasPath(covered)).toBe(false);
    expect(hasPath(freeInner)).toBe(false);
    expect(hasPath(askShieldInner)).toBe(true);
    // auto 项目之下的授权目录属于冗余覆盖，一并合并清理
    expect(hasPath(autoZoneInner)).toBe(false);
    expect(hasPath(parent)).toBe(true);
    // 绝不删除正式项目
    expect(store.listProjectsWithStatus().map((p) => p.id).sort()).toEqual(
      [askProject.id, autoProject.id].sort()
    );
    // ask 子项目隔断语义仍生效：子项目自身未被授权，子树内仍按子项目策略裁决
    expect(store.isReadApproved(path.join(askShield, "x.txt"))).toBe(false);
    expect(store.isReadApproved(path.join(askShieldInner, "x.txt"))).toBe(true);
  });

  // (g) 同路径互斥与降级/升格。
  it("同路径互斥：addProject 自动迁移授权目录为正式项目，removeProject 可降级保留只读授权", () => {
    const store = new ProjectStore(makeTempDir());
    const dir = makeTempDir();

    // 授权目录升格为项目：移除授权目录记录，创建 readMode=auto 的正式项目
    const grant = store.grantDirectoryRead(dir, "forever").grant!;
    const project = store.addProject(dir);
    expect(project.readMode).toBe("auto");
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(0);
    expect(store.isReadApproved(dir, "any-pairing")).toBe(true);

    // 项目已存在时再次 addProject 幂等返回既有项目
    expect(store.addProject(dir).id).toBe(project.id);
    expect(store.listProjectsWithStatus()).toHaveLength(1);

    // grantDirectoryRead(forever) 命中项目根目录：切 auto 且不产生授权目录记录
    store.updateProject(project.id, { readMode: "ask" });
    const again = store.grantDirectoryRead(dir, "forever");
    expect(again.project?.id).toBe(project.id);
    expect(store.getProject(project.id)?.readMode).toBe("auto");
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(0);

    // promoteDirectoryGrantToProject：从授权目录一键升格
    const other = makeTempDir();
    const otherGrant = store.grantDirectoryRead(other, "forever").grant!;
    const promoted = store.promoteDirectoryGrantToProject(otherGrant.id)!;
    expect(promoted.rootPath).toBe(other);
    expect(promoted.readMode).toBe("auto");
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(0);
    expect(store.promoteDirectoryGrantToProject("missing-id")).toBeUndefined();

    // removeProject 默认收回授权：项目与其上的授权目录、临时写入一并清理
    const third = makeTempDir();
    const thirdProject = store.addProject(third);
    store.updateProject(thirdProject.id, { readMode: "ask" });
    store.grantDirectoryRead(third, "session", "pairing-A");
    store.grantWrite30m(third, 30, "pairing-A");
    expect(store.removeProject(thirdProject.id)).toBe(true);
    expect(store.getProject(thirdProject.id)).toBeUndefined();
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(0);
    expect(store.isReadApproved(third, "pairing-A")).toBe(false);
    expect(store.isWriteApproved(third, "pairing-A")).toBe(false);
    expect(store.removeProject(thirdProject.id)).toBe(false);

    // removeProject keepReadGrant：删除项目配置并降级为 forever 普通授权目录
    const fourth = makeTempDir();
    const fourthProject = store.addProject(fourth);
    expect(store.removeProject(fourthProject.id, { keepReadGrant: true })).toBe(true);
    expect(store.getProject(fourthProject.id)).toBeUndefined();
    const kept = store.listDirectoryGrantsWithStatus();
    expect(kept).toHaveLength(1);
    expect(samePath(kept[0].rootPath, fourth)).toBe(true);
    expect(kept[0].scope).toBe("forever");
    expect(store.isReadApproved(fourth, "pairing-Z")).toBe(true);
  });

  // 红线与非法路径边界。
  it("授权目录全链路遵守红线与磁盘失效边界", () => {
    const store = new ProjectStore(makeTempDir());
    const zone = makeTempDir();
    fs.mkdirSync(path.join(zone, "secret-zone"));
    const redlined = path.join(zone, "secret-zone", "docs");
    fs.mkdirSync(redlined);
    store.setCustomRedlines(["secret-zone"]);

    expect(() => store.grantDirectoryRead(redlined, "forever")).toThrow(/敏感屏蔽规则/);
    expect(() => store.addProject(redlined)).toThrow(/敏感屏蔽规则/);
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(0);
    expect(store.listProjectsWithStatus()).toHaveLength(0);

    // 失效路径：pruneMissingDirectoryGrants 只清理普通授权目录，不动正式项目
    const staleDir = path.join(zone, "stale");
    fs.mkdirSync(staleDir);
    const staleProjectDir = path.join(zone, "stale-project");
    fs.mkdirSync(staleProjectDir);
    store.grantDirectoryRead(staleDir, "forever");
    const liveSessionDir = path.join(zone, "live-session");
    fs.mkdirSync(liveSessionDir);
    store.grantDirectoryRead(liveSessionDir, "session", "p1");
    const staleProject = store.addProject(staleProjectDir);
    fs.rmSync(staleDir, { recursive: true, force: true });
    fs.rmSync(staleProjectDir, { recursive: true, force: true });

    expect(store.pruneMissingDirectoryGrants()).toBe(1);
    const remaining = store.listDirectoryGrantsWithStatus();
    expect(remaining).toHaveLength(1); // 会话授权目录保留
    expect(remaining[0].scope).toBe("session");
    expect(remaining[0].exists).toBe(true);
    expect(store.getProject(staleProject.id)).toBeDefined();
  });

  // 清理手段精确性。
  it("清空会话授权、清空全部授权目录与按路径收回临时写入均不触碰正式项目", () => {
    const store = new ProjectStore(makeTempDir());
    const sessionDir = makeTempDir();
    const foreverDir = makeTempDir();
    const projectDir = makeTempDir();

    store.grantDirectoryRead(sessionDir, "session", "p1");
    store.grantDirectoryRead(foreverDir, "forever");
    const project = store.addProject(projectDir);
    store.grantWrite30m(foreverDir, 30, "p1");
    store.grantWrite30m(projectDir, 30, "p1");

    // 清空会话授权：不动 forever 与项目
    expect(store.clearSessionDirectoryGrants()).toBe(1);
    expect(store.listDirectoryGrantsWithStatus().map((g) => g.rootPath)).toHaveLength(1);
    expect(samePath(store.listDirectoryGrantsWithStatus()[0].rootPath, foreverDir)).toBe(true);

    // 收回挂在 forever 授权目录上的 30 分钟临时写入
    const grant = store.listDirectoryGrantsWithStatus()[0];
    expect(grant.writeRemainingMs).toBeGreaterThan(0);
    expect(store.revokeWriteForDirectoryGrant(grant.id)).toBe(true);
    expect(store.getWriteRemainingMs(foreverDir)).toBe(0);
    // 项目上的临时写入不受影响
    expect(store.getWriteRemainingMs(projectDir)).toBeGreaterThan(0);

    // 撤销 forever 授权目录本身
    expect(store.revokeDirectoryGrant(grant.id)).toBe(true);
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(0);

    // 清空全部普通授权目录 + 临时写入：保留正式项目
    store.grantDirectoryRead(makeTempDir(), "forever");
    store.clearAllDirectoryGrants();
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(0);
    expect(store.getWriteRemainingMs(projectDir)).toBe(0);
    expect(store.getProject(project.id)).toBeDefined();
    expect(store.listProjectsWithStatus()).toHaveLength(1);
  });

  // (h) 存量迁移：v1→v2 全量保留项目，旧 approvals.json readRoots 迁入授权目录。
  it("hub-state v1 全量保留存量项目并升级 v3 规范模块，旧版 approvals.json readRoots 迁入授权目录", () => {
    const stateDir = makeTempDir();
    const projectDir = makeTempDir();
    const legacyGrantDir = makeTempDir();
    const redlinedDir = path.join(makeTempDir(), "secret-zone");
    fs.mkdirSync(redlinedDir);

    fs.writeFileSync(
      path.join(stateDir, "hub-state.json"),
      JSON.stringify({
        version: 1,
        globalPrompt: "自定义全局提示词",
        globalPromptEnabled: true,
        customRedlines: ["secret-zone"],
        projects: [
          {
            id: "legacy-project",
            name: "legacy-proj",
            rootPath: projectDir,
            projectPrompt: "旧项目提示词",
            readMode: "ask",
            writeMode: "deny",
            commandMode: "deny",
            enabledRepoGuides: ["AGENTS.md"],
            createdAt: 1700000000000,
          },
        ],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(stateDir, "approvals.json"),
      JSON.stringify({ version: 1, readRoots: [legacyGrantDir, projectDir, redlinedDir] }),
      "utf8"
    );

    const store = new ProjectStore(stateDir);
    // 存量项目全量保留为正式项目，提示词与权限模式不丢失
    const projects = store.listProjectsWithStatus();
    expect(projects).toHaveLength(1);
    expect(projects[0].id).toBe("legacy-project");
    expect(projects[0].projectPrompt).toBe("旧项目提示词");
    expect(projects[0].readMode).toBe("ask");
    expect(projects[0].writeMode).toBe("deny");
    // readRoots 迁移为 forever 授权目录：命中既有项目与红线的跳过，不造项目
    const grants = store.listDirectoryGrantsWithStatus();
    expect(grants).toHaveLength(1);
    expect(samePath(grants[0].rootPath, legacyGrantDir)).toBe(true);
    expect(grants[0].scope).toBe("forever");
    expect(projects).toHaveLength(1);
    // 旧 approvals.json 已归档，避免重复迁移
    expect(fs.existsSync(path.join(stateDir, "approvals.json"))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, "approvals.migrated.json"))).toBe(true);

    // 存档升级为 v3（含规范模块）且授权目录持久化：重载后仍完整
    const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, "hub-state.json"), "utf8"));
    expect(persisted.version).toBe(3);
    expect(persisted.directoryGrants).toHaveLength(1);
    expect(persisted.projects).toHaveLength(1);
    expect(Array.isArray(persisted.promptModules)).toBe(true);

    const reloaded = new ProjectStore(stateDir);
    expect(reloaded.listProjectsWithStatus()).toHaveLength(1);
    expect(reloaded.listDirectoryGrantsWithStatus()).toHaveLength(1);
    expect(reloaded.isReadApproved(legacyGrantDir, "pairing-X")).toBe(true);
  });

  // 快照字段：授权目录附带 exists 与 writeRemainingMs 派生状态。
  it("授权目录快照附带存在性与临时写入余量状态", () => {
    const store = new ProjectStore(makeTempDir());
    const alive = makeTempDir();
    store.grantDirectoryRead(alive, "forever");
    store.grantWrite30m(alive, 30, "p1");

    const status = store.listDirectoryGrantsWithStatus();
    expect(status).toHaveLength(1);
    expect(status[0].exists).toBe(true);
    expect(status[0].writeRemainingMs).toBeGreaterThan(0);

    const missing = path.join(makeTempDir(), "gone");
    // 手动注入一条指向失效路径的 forever 授权目录（模拟磁盘目录事后被删除）
    store.grantDirectoryRead(missing, "forever");
    const withMissing = store.listDirectoryGrantsWithStatus();
    const missingEntry = withMissing.find((g) => g.rootPath === missing)!;
    expect(missingEntry.exists).toBe(false);
  });

  // 修复 1：ask 项目内部的父目录合并子授权目录，不受祖先项目隔断条件误伤。
  it("ask 项目内部的父目录长期记住时正常合并其子授权目录", () => {
    const store = new ProjectStore(makeTempDir());
    const workspace = makeTempDir();
    const docs = path.join(workspace, "docs");
    const dirA = path.join(docs, "a");
    const dirB = path.join(docs, "b");
    for (const dir of [docs, dirA, dirB]) fs.mkdirSync(dir, { recursive: true });

    // D:\Workspace 为 ask 项目，其内部的 docs 父目录合并 a/b 子授权目录
    const project = store.addProject(workspace);
    store.updateProject(project.id, { readMode: "ask" });
    store.grantDirectoryRead(dirA, "forever");
    store.grantDirectoryRead(dirB, "forever");
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(2);

    store.grantDirectoryRead(docs, "forever");
    const remaining = store.listDirectoryGrantsWithStatus().map((g) => g.rootPath);
    expect(remaining).toHaveLength(1);
    expect(samePath(remaining[0], docs)).toBe(true);
    // 祖先 ask 项目不被删除、权限不被改动
    expect(store.getProject(project.id)?.readMode).toBe("ask");
    expect(store.listProjectsWithStatus()).toHaveLength(1);
    // 隔断语义仍生效：docs 自身可放行，项目根仍需按 ask 策略裁决
    expect(store.isReadApproved(path.join(docs, "x.txt"))).toBe(true);
    expect(store.isReadApproved(path.join(workspace, "other.txt"))).toBe(false);
  });

  // 修复 2 联动：清空会话授权同时回收 ask 项目根的会话放行并计入返回数。
  it("清空会话授权同时回收项目根会话放行，且不影响 forever 与项目", () => {
    const store = new ProjectStore(makeTempDir());
    const root = makeTempDir();
    const plain = makeTempDir();
    const project = store.addProject(root);
    store.updateProject(project.id, { readMode: "ask" });

    store.grantDirectoryRead(root, "session", "p1");
    store.grantDirectoryRead(root, "session", "p2");
    store.grantDirectoryRead(plain, "session", "p3");
    store.grantDirectoryRead(makeTempDir(), "forever");
    expect(store.isReadApproved(root, "p1")).toBe(true);

    // 1 条会话授权目录 + 2 条项目根会话放行
    expect(store.clearSessionDirectoryGrants()).toBe(3);
    expect(store.isReadApproved(root, "p1")).toBe(false);
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(1);
    expect(store.listDirectoryGrantsWithStatus()[0].scope).toBe("forever");
    expect(store.getProject(project.id)?.readMode).toBe("ask");
  });

  // 修复 3：手动添加授权目录命中已登记项目被拒且项目权限不被篡改。
  it("手动添加授权目录命中已登记项目时明确拒绝且不篡改项目权限", () => {
    const store = new ProjectStore(makeTempDir());
    const askDir = makeTempDir();
    const denyDir = makeTempDir();
    const askProject = store.addProject(askDir);
    store.updateProject(askProject.id, { readMode: "ask" });
    const denyProject = store.addProject(denyDir);
    store.updateProject(denyProject.id, { readMode: "deny" });

    expect(() => store.addDirectoryGrant(askDir)).toThrow(/已是已登记项目/);
    expect(() => store.addDirectoryGrant(denyDir)).toThrow(/已是已登记项目/);
    expect(store.getProject(askProject.id)?.readMode).toBe("ask");
    expect(store.getProject(denyProject.id)?.readMode).toBe("deny");
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(0);

    // grantDirectoryRead 命中 deny 项目同样拒绝，避免直接调用绕过 deny
    expect(() => store.grantDirectoryRead(denyDir, "forever")).toThrow(/禁止读取/);
    expect(store.getProject(denyProject.id)?.readMode).toBe("deny");

    // 普通目录手动添加为 forever 授权目录不受影响
    const plain = makeTempDir();
    const grant = store.addDirectoryGrant(plain);
    expect(grant.scope).toBe("forever");
    expect(store.isReadApproved(plain, "any-pairing")).toBe(true);
  });

  // 修复 3：升格授权目录前校验红线，落盘路径事后命中红线时拒绝升格并保留记录。
  it("升格授权目录前校验红线：事后命中自定义红线时拒绝升格", () => {
    const store = new ProjectStore(makeTempDir());
    const zone = makeTempDir();
    const dir = path.join(zone, "docs");
    fs.mkdirSync(dir);
    const grant = store.grantDirectoryRead(dir, "forever").grant!;

    // 授权目录创建后，自定义红线覆盖该路径
    store.setCustomRedlines(["docs"]);
    expect(() => store.promoteDirectoryGrantToProject(grant.id)).toThrow(/敏感屏蔽规则/);
    // 拒绝升格后授权目录记录保留，且仍持久化
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(1);
    expect(store.listProjectsWithStatus()).toHaveLength(0);

    // 红线解除后可正常升格
    store.setCustomRedlines([]);
    const project = store.promoteDirectoryGrantToProject(grant.id)!;
    expect(samePath(project.rootPath, dir)).toBe(true);
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(0);
    expect(store.listProjectsWithStatus()).toHaveLength(1);
  });

  // 修复 4a：移除项目保留只读授权时合并被覆盖的冗余子授权目录。
  it("移除项目保留为只读授权目录时合并被其覆盖的子授权目录", () => {
    const store = new ProjectStore(makeTempDir());
    const root = makeTempDir();
    const sub = path.join(root, "sub");
    fs.mkdirSync(sub);

    // 先授权子目录，再登记整个目录为项目（同路径互斥只约束精确路径，子授权目录保留）
    store.grantDirectoryRead(sub, "forever");
    const project = store.addProject(root);
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(1);

    expect(store.removeProject(project.id, { keepReadGrant: true })).toBe(true);
    const remaining = store.listDirectoryGrantsWithStatus().map((g) => g.rootPath);
    expect(remaining).toHaveLength(1);
    expect(samePath(remaining[0], root)).toBe(true);
    expect(store.isReadApproved(sub, "any-pairing")).toBe(true);
  });

  // 修复 4b：会话授权目录锚定 30 分钟临时写入，可按授权目录收回，且不跨配对展示。
  it("会话授权目录锚定 30 分钟临时写入并可随授权目录收回", () => {
    const store = new ProjectStore(makeTempDir());
    const sessionDir = makeTempDir();
    const sub = path.join(sessionDir, "sub");
    fs.mkdirSync(sub);

    store.grantDirectoryRead(sessionDir, "session", "p1");
    store.grantWrite30m(sub, 30, "p1");

    const status = store.listDirectoryGrantsWithStatus();
    expect(status).toHaveLength(1);
    expect(status[0].writeRemainingMs).toBeGreaterThan(0);
    // 其他配对看不到该会话授权目录上的写入余量
    expect(store.getWriteRemainingMs(sub, "p2")).toBe(0);

    expect(store.revokeWriteForDirectoryGrant(status[0].id)).toBe(true);
    expect(store.getWriteRemainingMs(sub, "p1")).toBe(0);
    // 收回写入不影响读取授权本身
    expect(store.isReadApproved(sub, "p1")).toBe(true);
  });

  // 修复 5b：未放行的读取探测不污染 ask 项目的最近访问时间。
  it("未放行的读取探测不更新 ask 项目的最近访问时间", () => {
    const store = new ProjectStore(makeTempDir());
    const root = makeTempDir();
    const project = store.addProject(root);
    store.updateProject(project.id, { readMode: "ask" });
    project.lastAccessedAt = 1234;

    expect(store.isReadApproved(path.join(root, "probe.txt"), "nobody")).toBe(false);
    expect(store.getProject(project.id)?.lastAccessedAt).toBe(1234);

    // 会话放行后读取被批准，最近访问时间恢复更新
    store.grantDirectoryRead(root, "session", "p1");
    expect(store.isReadApproved(root, "p1")).toBe(true);
    expect(store.getProject(project.id)!.lastAccessedAt).toBeGreaterThan(1234);
  });

  // 双轴审查回归 1：普通授权目录加载上下文不得泄露其他已登记项目的项目级技能。
  it("普通授权目录加载上下文不返回任何项目级技能，仅正式项目返回自身技能", async () => {
    const stateDir = makeTempDir();
    const grantDir = makeTempDir();
    fs.writeFileSync(path.join(grantDir, "AGENTS.md"), "# Grant Rules", "utf8");
    const projectDir = makeTempDir();
    const skillDir = path.join(projectDir, ".agents", "skills", "proj-only-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: proj-only-skill\ndescription: 仅限所属项目的技能\n---\n正文",
      "utf8"
    );

    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: new MockPrompter(["allow_forever"]),
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    const project = hub.projectStore.addProject(projectDir);
    hub.skillStore.refresh();
    const skillKey = `project:${project.id}:proj-only-skill`;
    hub.skillStore.setSkillEnabled(skillKey, true);

    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    const grantCtx = await callTool(baseUrl, token, 1, "load_project_context", { project: grantDir });
    expect(grantCtx.data.status).toBe("ok");
    expect(grantCtx.data.projectContext).toBeUndefined();
    expect(
      (grantCtx.data.enabledSkills as Array<{ name: string }>).some((s) => s.name === "proj-only-skill")
    ).toBe(false);
    expect(grantCtx.data.mergedText).not.toContain("proj-only-skill");

    const projCtx = await callTool(baseUrl, token, 2, "load_project_context", { project: projectDir });
    expect(projCtx.data.status).toBe("ok");
    expect(
      (projCtx.data.enabledSkills as Array<{ name: string }>).some((s) => s.name === "proj-only-skill")
    ).toBe(true);
  });

  // 双轴审查回归 2：父级合并同步清理被覆盖子授权目录上的孤儿临时写入。
  it("长期记住父级授权目录合并子目录时同步清理孤儿临时写入且不放大到父目录", () => {
    const store = new ProjectStore(makeTempDir());
    const parent = makeTempDir();
    const covered = path.join(parent, "covered");
    fs.mkdirSync(covered);

    store.grantDirectoryRead(covered, "forever");
    store.grantWrite30m(covered, 30, "p1");
    expect(store.getWriteRemainingMs(covered, "p1")).toBeGreaterThan(0);

    store.grantDirectoryRead(parent, "forever");
    const remaining = store.listDirectoryGrantsWithStatus();
    expect(remaining).toHaveLength(1);
    expect(samePath(remaining[0].rootPath, parent)).toBe(true);
    expect(store.getWriteRemainingMs(covered, "p1")).toBe(0);
    expect(store.getWriteRemainingMs(parent, "p1")).toBe(0);
  });

  // 双轴审查回归 3：ask 项目根会话放行计数与清空返回值一致。
  it("快照统计 ask 项目根会话放行条目并与清空返回值保持一致", () => {
    const store = new ProjectStore(makeTempDir());
    const root = makeTempDir();
    const project = store.addProject(root);
    store.updateProject(project.id, { readMode: "ask" });

    expect(store.getSessionProjectReadGrantCount()).toBe(0);
    store.grantDirectoryRead(root, "session", "p1");
    expect(store.getSessionProjectReadGrantCount()).toBe(1);
    expect(store.listDirectoryGrantsWithStatus()).toHaveLength(0);

    expect(store.clearSessionDirectoryGrants()).toBe(1);
    expect(store.getSessionProjectReadGrantCount()).toBe(0);
  });
});
