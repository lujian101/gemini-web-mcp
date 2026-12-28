import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ApprovalDecision,
  ApprovalPromptRequest,
  ApprovalPrompter,
} from "../src/approval/popup.js";
import { HubService } from "../src/core/hub-service.js";
import { ProjectStore } from "../src/core/projects.js";
import {
  SkillBlockedError,
  SkillNotFoundError,
  SkillStore,
  parseSkillMarkdown,
} from "../src/core/skills.js";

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
  expect(pageRes.status).toBe(200);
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
    data: JSON.parse(body.result.content[0].text) as Record<string, any>,
  };
}

async function listTools(baseUrl: string, token: string, id: number) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" }),
  });
  const body = (await res.json()) as {
    result: { tools: Array<{ name: string; description: string }> };
  };
  return body.result.tools;
}

function writeSkill(
  rootDir: string,
  dirName: string,
  content: string,
  fileName = "SKILL.md"
): string {
  const skillDir = path.join(rootDir, dirName);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, fileName), content, "utf8");
  return skillDir;
}

function tryLink(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP" || code === "UNKNOWN") {
      return false;
    }
    throw err;
  }
}

describe("local skills library integration", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-skills-test-"));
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

  it("scans normal skill directories, parses frontmatter and fallback summaries, and lists safe attachments", () => {
    const stateDir = makeTempDir();
    const globalRoot = makeTempDir();
    const projectStore = new ProjectStore(stateDir);

    const alphaDir = writeSkill(
      globalRoot,
      "alpha-skill",
      [
        "---",
        'name: "alpha-renamed"',
        "description: >",
        "  Alpha skill handles PDF extraction",
        "  and table parsing safely.",
        "---",
        "# Alpha Heading",
        "Full alpha body.",
      ].join("\n")
    );
    fs.mkdirSync(path.join(alphaDir, "references"), { recursive: true });
    fs.writeFileSync(path.join(alphaDir, "references", "guide.md"), "# Guide\nDetails.", "utf8");
    fs.mkdirSync(path.join(alphaDir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(alphaDir, "scripts", "run.py"), "print('ok')\n", "utf8");
    fs.mkdirSync(path.join(alphaDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(alphaDir, "assets", "logo.png"), Buffer.from([0x89, 0x50, 0x00, 0x47]));
    fs.writeFileSync(path.join(alphaDir, ".env"), "SECRET=should-not-leak\n", "utf8");
    fs.mkdirSync(path.join(alphaDir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(alphaDir, ".git", "config"), "[core]\n", "utf8");

    writeSkill(
      globalRoot,
      "beta-skill",
      [
        "# Beta 技能标题",
        "",
        "这是 Beta 技能的**首段有效摘要**，用于测试回退解析。",
        "",
        "## 使用步骤",
        "1. 第一步",
      ].join("\n")
    );

    writeSkill(
      globalRoot,
      "gamma-skill",
      ["---", "name: 'gamma'", "description: |", "  第一行描述。", "  第二行描述。", "---", "正文"].join(
        "\n"
      ),
      "skill.md"
    );

    const plainDir = path.join(globalRoot, "plain-folder");
    fs.mkdirSync(plainDir, { recursive: true });
    fs.writeFileSync(path.join(plainDir, "notes.txt"), "not a skill", "utf8");

    const store = new SkillStore({ stateDir, projectStore, defaultGlobalRoot: globalRoot });
    const snap = store.getSnapshot();

    expect(snap.totalCount).toBe(3);
    expect(snap.enabledCount).toBe(0);
    expect(snap.warnings).toEqual([]);
    expect(snap.items.every((s) => s.enabled === false)).toBe(true);

    const alpha = snap.items.find((s) => s.dirName === "alpha-skill")!;
    expect(alpha.key).toBe("global:alpha-skill");
    expect(alpha.name).toBe("alpha-renamed");
    expect(alpha.description).toBe("Alpha skill handles PDF extraction and table parsing safely.");
    expect(alpha.attachments).toEqual(["references/guide.md", "scripts/run.py"]);

    const beta = snap.items.find((s) => s.dirName === "beta-skill")!;
    expect(beta.name).toBe("beta-skill");
    expect(beta.description).toBe("这是 Beta 技能的首段有效摘要，用于测试回退解析。");

    const gamma = snap.items.find((s) => s.dirName === "gamma-skill")!;
    expect(gamma.name).toBe("gamma");
    expect(gamma.skillFileName).toBe("skill.md");
    expect(gamma.description).toBe("第一行描述。 第二行描述。");

    // Missing default global root is tolerated gracefully and records root status.
    const emptyStore = new SkillStore({
      stateDir: makeTempDir(),
      projectStore,
      defaultGlobalRoot: path.join(globalRoot, "missing-root"),
    });
    expect(emptyStore.getSnapshot().totalCount).toBe(0);
    expect(emptyStore.getSnapshot().roots[0]).toMatchObject({ kind: "default", exists: false });

    // Long descriptions are truncated and unclosed frontmatter falls back safely.
    const longParsed = parseSkillMarkdown(
      `---\ndescription: ${"x".repeat(300)}\n---\nBody`,
      "fallback"
    );
    expect(longParsed.name).toBe("fallback");
    expect(longParsed.description.length).toBeLessThanOrEqual(180);
    expect(longParsed.description.endsWith("…")).toBe(true);
    expect(parseSkillMarkdown("---\nname: broken\n# Only heading", "dir-name").name).toBe("dir-name");
    expect(
      parseSkillMarkdown(
        '---\nname: "quoted" # inline comment\ndescription: \'it\'\'s safe\' # note\ndisable-model-invocation: true # manual only\n---\nBody',
        "dir-name"
      )
    ).toEqual({ name: "quoted", description: "it's safe", disableModelInvocation: true });
    expect(
      parseSkillMarkdown(
        '---\nname: quoted-false\ndisable-model-invocation: "FALSE"\ndisable_model_invocation: true\n---\nBody',
        "dir-name"
      ).disableModelInvocation
    ).toBe(false);
    expect(
      parseSkillMarkdown(
        "---\nname: underscore-alias\ndisable_model_invocation: 'true'\n---\nBody",
        "dir-name"
      ).disableModelInvocation
    ).toBe(true);
    expect(
      parseSkillMarkdown("---\nname: default-invocable\ndescription: normal\n---\nBody", "dir-name")
        .disableModelInvocation
    ).toBe(false);
  });

  it("follows Windows junctions / symlinks, guards against cycles, and tolerates broken links", () => {
    const stateDir = makeTempDir();
    const globalRoot = makeTempDir();
    const externalRoot = makeTempDir();
    const projectStore = new ProjectStore(stateDir);

    const realSkillDir = writeSkill(
      externalRoot,
      "real-skill",
      "---\nname: linked-real\ndescription: Real directory behind a junction\n---\nLinked body."
    );
    fs.mkdirSync(path.join(realSkillDir, "nested"), { recursive: true });
    fs.writeFileSync(path.join(realSkillDir, "nested", "info.md"), "nested info", "utf8");

    // Self-referencing junction inside the skill must not cause infinite attachment recursion.
    const selfLoopCreated = tryLink(realSkillDir, path.join(realSkillDir, "self-loop"));
    const linkCreated = tryLink(realSkillDir, path.join(globalRoot, "linked-skill"));
    if (!linkCreated) {
      // Environment forbids link creation entirely; nothing further to verify here.
      return;
    }
    tryLink(realSkillDir, path.join(globalRoot, "linked-skill-copy"));
    const brokenCreated = tryLink(path.join(externalRoot, "nonexistent-target"), path.join(globalRoot, "broken-link"));

    const store = new SkillStore({ stateDir, projectStore, defaultGlobalRoot: globalRoot });
    const snap = store.getSnapshot();

    expect(snap.totalCount).toBe(1);
    const linked = snap.items[0];
    expect(linked.key).toBe("global:linked-skill");
    expect(linked.name).toBe("linked-real");
    expect(linked.isSymlinkOrJunction).toBe(true);
    expect(typeof linked.linkTarget).toBe("string");
    expect(linked.linkTarget!.length).toBeGreaterThan(0);
    expect(fs.realpathSync(linked.realPath)).toBe(fs.realpathSync(realSkillDir));
    expect(linked.attachments).toEqual(["nested/info.md"]);

    if (selfLoopCreated) {
      // Cycle is skipped silently inside attachments; scan finishes with a single entry.
      expect(linked.attachments).not.toContain("self-loop/SKILL.md");
    }
    if (brokenCreated) {
      expect(snap.warnings.some((w) => w.kind === "broken_link" && w.path.endsWith("broken-link"))).toBe(
        true
      );
    }
    expect(snap.warnings.some((w) => w.kind === "cycle" && w.path.endsWith("linked-skill-copy"))).toBe(
      true
    );
  });

  it("blocks path traversal, escaping links, sensitive redlines, and binary files in readSkillContent", () => {
    const workspace = makeTempDir();
    const stateDir = makeTempDir();
    const globalRoot = path.join(workspace, "skills");
    const outsideDir = path.join(workspace, "outside");
    fs.mkdirSync(globalRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE", "utf8");

    const projectStore = new ProjectStore(stateDir);
    const skillDir = writeSkill(
      globalRoot,
      "secure-skill",
      "---\nname: secure-skill\ndescription: Security test skill\n---\nSecure body."
    );
    writeSkill(globalRoot, "disabled-skill", "---\nname: disabled-skill\n---\nDisabled body.");
    fs.writeFileSync(path.join(skillDir, "safe.md"), "safe content", "utf8");
    fs.writeFileSync(path.join(skillDir, ".env"), "TOKEN=abc", "utf8");
    fs.writeFileSync(path.join(skillDir, "bin.dat"), Buffer.from([0x41, 0x00, 0x42]));
    fs.mkdirSync(path.join(skillDir, "blocked"), { recursive: true });
    fs.writeFileSync(path.join(skillDir, "blocked", "ref.md"), "blocked by custom redline", "utf8");

    const store = new SkillStore({ stateDir, projectStore, defaultGlobalRoot: globalRoot });
    store.setSkillEnabled("global:secure-skill", true);

    expect(store.readSkillContent("secure-skill", { relativePath: "safe.md" }).content).toBe(
      "safe content"
    );

    // 1. ../ traversal escaping both the skill directory and the global root.
    expect(() =>
      store.readSkillContent("secure-skill", { relativePath: "../../outside/secret.txt" })
    ).toThrow(SkillBlockedError);

    // 2. Absolute path escape.
    expect(() =>
      store.readSkillContent("secure-skill", {
        relativePath: path.join(outsideDir, "secret.txt"),
      })
    ).toThrow(SkillBlockedError);

    // 3. Escaping junction/symlink inside the skill directory.
    const escapeLinked = tryLink(outsideDir, path.join(skillDir, "escape-dir"));
    if (escapeLinked) {
      store.refresh();
      const refreshed = store.getSnapshot().items.find((s) => s.key === "global:secure-skill")!;
      expect(refreshed.attachments).not.toContain("escape-dir/secret.txt");
      expect(() =>
        store.readSkillContent("secure-skill", { relativePath: "escape-dir/secret.txt" })
      ).toThrow(SkillBlockedError);
    }

    // 4. Built-in sensitive entry redline and binary NUL check.
    expect(() => store.readSkillContent("secure-skill", { relativePath: ".env" })).toThrow(
      SkillBlockedError
    );
    expect(() => store.readSkillContent("secure-skill", { relativePath: "bin.dat" })).toThrow(
      /二进制|NUL/
    );

    // 5. Custom redline blocks both listing and reading.
    projectStore.setCustomRedlines(["blocked"]);
    const afterRedline = store.getSnapshot().items.find((s) => s.key === "global:secure-skill")!;
    expect(afterRedline.attachments).not.toContain("blocked/ref.md");
    expect(() =>
      store.readSkillContent("secure-skill", { relativePath: "blocked/ref.md" })
    ).toThrow(SkillBlockedError);

    // 6. Disabled skill and missing attachment errors are distinguished.
    expect(() => store.readSkillContent("disabled-skill")).toThrow(SkillBlockedError);
    expect(() => store.readSkillContent("disabled-skill")).toThrow(/停用状态/);
    expect(() => store.readSkillContent("secure-skill", { relativePath: "missing.md" })).toThrow(
      SkillNotFoundError
    );
  });

  it("enforces default-disabled whitelist over real HTTP /mcp and records skill activity logs", async () => {
    const stateDir = makeTempDir();
    const globalRoot = makeTempDir();
    const alphaDir = writeSkill(
      globalRoot,
      "alpha-skill",
      [
        "---",
        "name: alpha-skill",
        "description: Alpha short desc",
        "---",
        "ALPHA_FULL_BODY_MARKER",
        "line2",
        "line3",
        "line4",
        "line5",
        "line6",
      ].join("\n")
    );
    fs.mkdirSync(path.join(alphaDir, "references"), { recursive: true });
    fs.writeFileSync(path.join(alphaDir, "references", "ref.md"), "REF_ATTACHMENT_CONTENT", "utf8");

    const prompter = new MockPrompter();
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter,
      defaultGlobalRoot: globalRoot,
      log: () => undefined,
    });
    hubs.push(hub);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    // 1. Before opting in, no skills appear in load_project_context / list_skills / read_skill.
    const ctxBefore = await callTool(baseUrl, token, 1, "load_project_context");
    expect(ctxBefore.data.status).toBe("ok");
    expect(ctxBefore.data.enabledSkills).toEqual([]);
    expect(ctxBefore.data.mergedText).not.toContain("ALPHA_FULL_BODY_MARKER");
    expect(ctxBefore.data.mergedText).not.toContain("已启用本地技能索引");

    const listBefore = await callTool(baseUrl, token, 2, "list_skills");
    expect(listBefore.data.skills).toEqual([]);

    const readBefore = await callTool(baseUrl, token, 3, "read_skill", { name: "alpha-skill" });
    expect(readBefore.isError).toBe(true);
    expect(readBefore.data.status).toBe("blocked");
    expect(prompter.calls.length).toBe(0);

    // 2. Opt in via whitelist, then index appears without inlining SKILL.md body.
    hub.skillStore.setSkillEnabled("global:alpha-skill", true);
    const ctxAfter = await callTool(baseUrl, token, 4, "load_project_context");
    expect(ctxAfter.data.enabledSkills).toHaveLength(1);
    expect(ctxAfter.data.enabledSkills[0]).toMatchObject({
      key: "global:alpha-skill",
      name: "alpha-skill",
      description: "Alpha short desc",
      scope: "global",
    });
    expect(ctxAfter.data.mergedText).toContain("## 已启用本地技能索引（按需使用 read_skill 读取详情）");
    expect(ctxAfter.data.mergedText).toContain("Alpha short desc");
    expect(ctxAfter.data.mergedText).not.toContain("ALPHA_FULL_BODY_MARKER");

    const listAfter = await callTool(baseUrl, token, 5, "list_skills", { query: "alpha" });
    expect(listAfter.data.count).toBe(1);
    expect(listAfter.data.skills[0]).toMatchObject({
      name: "alpha-skill",
      key: "global:alpha-skill",
      scope: "global",
      attachments: ["references/ref.md"],
    });

    // 3. Paginated SKILL.md read and attachment read succeed without popups.
    const readMain = await callTool(baseUrl, token, 6, "read_skill", {
      name: "alpha-skill",
      startLine: 5,
      endLine: 6,
    });
    expect(readMain.data.status).toBe("ok");
    expect(readMain.data.approval).toBe("skill_whitelist");
    expect(readMain.data.content).toBe("ALPHA_FULL_BODY_MARKER\nline2");
    expect(readMain.data.startLine).toBe(5);
    expect(readMain.data.endLine).toBe(6);
    expect(readMain.data.truncated).toBe(true);

    const readRef = await callTool(baseUrl, token, 7, "read_skill", {
      name: "global:alpha-skill",
      relativePath: "references/ref.md",
    });
    expect(readRef.data.status).toBe("ok");
    expect(readRef.data.content).toBe("REF_ATTACHMENT_CONTENT");
    expect(prompter.calls.length).toBe(0);

    // 4. Desktop preview works even for disabled skills, without exposing them over MCP.
    hub.skillStore.setSkillEnabled("global:alpha-skill", false);
    const preview = hub.skillStore.readSkillPreview("global:alpha-skill");
    expect(preview.content).toContain("ALPHA_FULL_BODY_MARKER");

    const skillActivities = hub.projectStore
      .getActivityLog()
      .filter((a) => a.operationType === "skill");
    expect(skillActivities.some((a) => a.tool === "list_skills" && a.status === "allowed")).toBe(true);
    const allowedReads = skillActivities.filter(
      (a) => a.tool === "read_skill" && a.status === "allowed"
    );
    expect(allowedReads.length).toBe(2);
    expect(allowedReads.every((a) => a.approvalSource === "skill_whitelist")).toBe(true);
    expect(skillActivities.some((a) => a.tool === "read_skill" && a.status === "blocked")).toBe(true);
  });

  it("prioritizes enabled project-level skills over same-name globals and persists opt-in state across reloads", async () => {
    const stateDir = makeTempDir();
    const globalRoot = makeTempDir();
    const projectDir = makeTempDir();
    const otherProjectDir = makeTempDir();

    writeSkill(
      globalRoot,
      "shared-skill",
      "---\nname: shared-skill\ndescription: 全局版本描述\n---\nGLOBAL_SHARED_BODY"
    );
    writeSkill(globalRoot, "global-only", "---\nname: global-only\n---\nGLOBAL_ONLY_BODY");
    writeSkill(
      path.join(projectDir, ".agents", "skills"),
      "shared-skill",
      "---\nname: shared-skill\ndescription: 项目版本描述\n---\nPROJECT_SHARED_BODY"
    );
    writeSkill(
      path.join(projectDir, ".agents", "skills"),
      "proj-only",
      "---\nname: proj-only\ndescription: 仅项目技能\n---\nPROJ_ONLY_BODY"
    );

    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: new MockPrompter(),
      defaultGlobalRoot: globalRoot,
      log: () => undefined,
    });
    hubs.push(hub);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    // Unregistered project skills are not scanned yet.
    expect(hub.skillStore.getSnapshot().totalCount).toBe(2);

    // Registering a project triggers synchronous skill index refresh via ProjectStore.onDidChange.
    const project = hub.projectStore.addProject(projectDir);
    const otherProject = hub.projectStore.addProject(otherProjectDir);
    const projectSkillKey = `project:${project.id}:shared-skill`;
    expect(hub.skillStore.getSnapshot().totalCount).toBe(4);

    hub.skillStore.setSkillEnabled("global:shared-skill", true);
    hub.skillStore.setSkillEnabled(projectSkillKey, true);

    // Name lookup without project hits global; with project hits project override.
    expect(hub.skillStore.readSkillContent("shared-skill").content).toContain("GLOBAL_SHARED_BODY");
    expect(hub.skillStore.readSkillContent("shared-skill").content).not.toContain(
      "PROJECT_SHARED_BODY"
    );
    expect(hub.skillStore.readSkillContent("shared-skill", { project }).content).toContain(
      "PROJECT_SHARED_BODY"
    );
    expect(hub.skillStore.readSkillContent("shared-skill", { project: otherProject }).content).toContain(
      "GLOBAL_SHARED_BODY"
    );

    // MCP end-to-end project-scoped resolution and load_project_context index.
    const projCtx = await callTool(baseUrl, token, 10, "load_project_context", {
      project: project.name,
    });
    expect(projCtx.data.enabledSkills.map((s: { key: string }) => s.key)).toEqual(
      expect.arrayContaining(["global:shared-skill", projectSkillKey])
    );
    expect(projCtx.data.mergedText).toContain("项目版本描述");
    expect(projCtx.data.mergedText).not.toContain("PROJECT_SHARED_BODY");

    const projRead = await callTool(baseUrl, token, 11, "read_skill", {
      name: "shared-skill",
      project: projectDir,
    });
    expect(projRead.data.status).toBe("ok");
    expect(projRead.data.skill.key).toBe(projectSkillKey);
    expect(projRead.data.content).toContain("PROJECT_SHARED_BODY");
    expect(projRead.data.content).not.toContain("GLOBAL_SHARED_BODY");

    // State file persists v3 enabledSkills + modelInvocableOverrides and reloads accurately.
    const persistedRaw = JSON.parse(
      fs.readFileSync(path.join(stateDir, "skills-state.json"), "utf8")
    ) as {
      version: number;
      extraSkillRoots: string[];
      enabledSkills: string[];
      modelInvocableOverrides: Record<string, boolean>;
    };
    expect(persistedRaw.version).toBe(3);
    expect(persistedRaw.enabledSkills).toEqual(["global:shared-skill", projectSkillKey]);
    expect(persistedRaw.modelInvocableOverrides).toEqual({});

    const reloaded = new SkillStore({
      stateDir,
      projectStore: new ProjectStore(stateDir),
      defaultGlobalRoot: globalRoot,
    });
    expect(reloaded.getSnapshot().enabledCount).toBe(2);
    expect(reloaded.getSnapshot().items.find((s) => s.key === "global:global-only")?.enabled).toBe(
      false
    );
    expect(reloaded.getSnapshot().items.find((s) => s.key === projectSkillKey)?.enabled).toBe(true);

    reloaded.setSkillEnabled(projectSkillKey, false);
    const reloadedAgain = new SkillStore({
      stateDir,
      projectStore: new ProjectStore(stateDir),
      defaultGlobalRoot: globalRoot,
    });
    expect(reloadedAgain.getSnapshot().enabledCount).toBe(1);
    expect(reloadedAgain.resolveEnabledSkill("shared-skill").scope).toBe("global");

    // Removing a project drops its project-level skills from the index.
    hub.projectStore.removeProject(project.id);
    expect(hub.skillStore.getSnapshot().items.some((s) => s.projectId === project.id)).toBe(false);
    expect(hub.skillStore.readSkillContent("shared-skill", { project }).content).toContain(
      "GLOBAL_SHARED_BODY"
    );
  });

  it("manages extra global skill roots with collision disambiguation and redline validation", () => {
    const stateDir = makeTempDir();
    const defaultRoot = makeTempDir();
    const extraA = makeTempDir();
    const extraB = makeTempDir();
    const projectStore = new ProjectStore(stateDir);

    writeSkill(extraA, "dup-skill", "---\nname: dup-skill\ndescription: From root A\n---\nBODY_A");
    writeSkill(extraB, "dup-skill", "---\nname: dup-skill\ndescription: From root B\n---\nBODY_B");

    const store = new SkillStore({ stateDir, projectStore, defaultGlobalRoot: defaultRoot });
    store.addExtraSkillRoot(extraA);
    store.addExtraSkillRoot(extraB);

    const dupItems = store.getSnapshot().items.filter((s) => s.dirName === "dup-skill");
    expect(dupItems).toHaveLength(2);
    expect(dupItems[0].key).toBe("global:dup-skill");
    expect(dupItems[1].key).toMatch(/^global:dup-skill:[0-9a-f]{8}$/);
    expect(store.getSnapshot().warnings.some((w) => w.kind === "name_conflict")).toBe(true);

    store.setAllSkills(true, "global");
    expect(store.readSkillContent("dup-skill").content).toContain("BODY_A");
    expect(store.readSkillContent(dupItems[1].key).content).toContain("BODY_B");

    // Reload keeps extra roots.
    const reloaded = new SkillStore({
      stateDir,
      projectStore,
      defaultGlobalRoot: defaultRoot,
    });
    expect(reloaded.getSnapshot().extraSkillRoots).toHaveLength(2);
    expect(reloaded.getSnapshot().totalCount).toBe(2);

    // Redline, relative path, duplicate, and nonexistent roots are rejected.
    projectStore.setCustomRedlines(["forbidden-skill-root"]);
    const forbiddenDir = path.join(makeTempDir(), "forbidden-skill-root");
    fs.mkdirSync(forbiddenDir, { recursive: true });
    expect(() => reloaded.addExtraSkillRoot(forbiddenDir)).toThrow(/红线|屏蔽/);
    expect(() => reloaded.addExtraSkillRoot("relative/skills")).toThrow(/绝对路径/);
    expect(() => reloaded.addExtraSkillRoot(extraA)).toThrow(/已在技能扫描根目录/);
    expect(() => reloaded.addExtraSkillRoot(path.join(extraA, "not-exist"))).toThrow(/不存在/);

    reloaded.removeExtraSkillRoot(extraB);
    expect(reloaded.getSnapshot().extraSkillRoots).toEqual([fs.realpathSync(extraA)]);
    expect(reloaded.getSnapshot().totalCount).toBe(1);
    expect(reloaded.getSnapshot().warnings).toEqual([]);
  });

  it("migrates skills-state.json from v1 and v2 to v3 while keeping enabled and modelInvocable orthogonal", () => {
    const stateDir = makeTempDir();
    const globalRoot = makeTempDir();
    const extraRoot = makeTempDir();
    writeSkill(globalRoot, "legacy-auto", "---\nname: legacy-auto\n---\nLEGACY_AUTO_BODY");
    writeSkill(
      globalRoot,
      "legacy-meta-manual",
      "---\nname: legacy-meta-manual\ndisable-model-invocation: true\n---\nLEGACY_META_MANUAL_BODY"
    );
    writeSkill(globalRoot, "legacy-off", "---\nname: legacy-off\n---\nLEGACY_OFF_BODY");

    // 1. v1 migration: enabledSkills -> enabled, strictly respects SKILL.md metadata.
    fs.writeFileSync(
      path.join(stateDir, "skills-state.json"),
      JSON.stringify({
        version: 1,
        extraSkillRoots: [extraRoot],
        enabledSkills: ["global:legacy-auto", "global:legacy-meta-manual"],
      }),
      "utf8"
    );

    const projectStore = new ProjectStore(stateDir);
    const v1Store = new SkillStore({ stateDir, projectStore, defaultGlobalRoot: globalRoot });
    const v1Snap = v1Store.getSnapshot();
    expect(v1Snap.extraSkillRoots).toEqual([fs.realpathSync(extraRoot)]);
    expect(v1Snap.items.find((s) => s.key === "global:legacy-auto")).toMatchObject({
      enabled: true,
      disableModelInvocation: false,
      metadataModelInvocable: true,
      modelInvocable: true,
      modelInvocableOverridden: false,
    });
    expect(v1Snap.items.find((s) => s.key === "global:legacy-meta-manual")).toMatchObject({
      enabled: true,
      disableModelInvocation: true,
      metadataModelInvocable: false,
      modelInvocable: false,
      modelInvocableOverridden: false,
    });
    expect(v1Snap.enabledCount).toBe(2);
    expect(v1Snap.autoVisibleCount).toBe(1);
    expect(v1Snap.manualEnabledCount).toBe(1);

    // 2. v2 migration: "auto" -> enabled only; "manual" -> enabled + explicit modelInvocable=false override.
    const v2StateDir = makeTempDir();
    fs.writeFileSync(
      path.join(v2StateDir, "skills-state.json"),
      JSON.stringify({
        version: 2,
        extraSkillRoots: [extraRoot],
        skillModes: {
          "global:legacy-auto": "auto",
          "global:legacy-meta-manual": "auto",
          "global:legacy-off": "manual",
        },
      }),
      "utf8"
    );

    const store = new SkillStore({
      stateDir: v2StateDir,
      projectStore: new ProjectStore(v2StateDir),
      defaultGlobalRoot: globalRoot,
    });
    const snap = store.getSnapshot();
    expect(snap.items.find((s) => s.key === "global:legacy-auto")).toMatchObject({
      enabled: true,
      modelInvocable: true,
      modelInvocableOverridden: false,
    });
    expect(snap.items.find((s) => s.key === "global:legacy-meta-manual")).toMatchObject({
      enabled: true,
      disableModelInvocation: true,
      modelInvocable: false,
      modelInvocableOverridden: false,
    });
    expect(snap.items.find((s) => s.key === "global:legacy-off")).toMatchObject({
      enabled: true,
      disableModelInvocation: false,
      modelInvocable: false,
      modelInvocableOverridden: true,
    });
    expect(snap.enabledCount).toBe(3);
    expect(snap.autoVisibleCount).toBe(1);
    expect(snap.manualEnabledCount).toBe(2);

    // Turning a skill off and back on preserves its metadata & override property.
    store.setSkillEnabled("global:legacy-off", false);
    expect(store.getSnapshot().items.find((s) => s.key === "global:legacy-off")).toMatchObject({
      enabled: false,
      modelInvocable: false,
      modelInvocableOverridden: true,
    });
    expect(() => store.resolveReadableSkill("legacy-off")).toThrow(SkillBlockedError);

    store.setSkillEnabled("global:legacy-off", true);
    expect(store.getSnapshot().items.find((s) => s.key === "global:legacy-off")).toMatchObject({
      enabled: true,
      modelInvocable: false,
      modelInvocableOverridden: true,
    });

    // Passing null clears local override and falls back to SKILL.md metadata.
    store.setSkillModelInvocable("global:legacy-off", null);
    expect(store.getSnapshot().items.find((s) => s.key === "global:legacy-off")).toMatchObject({
      enabled: true,
      modelInvocable: true,
      modelInvocableOverridden: false,
    });

    // Persisted v3 file cleanly stores enabledSkills + modelInvocableOverrides without legacy skillModes.
    store.setSkillModelInvocable("global:legacy-meta-manual", true);
    const persisted = JSON.parse(
      fs.readFileSync(path.join(v2StateDir, "skills-state.json"), "utf8")
    ) as Record<string, unknown>;
    expect(persisted.version).toBe(3);
    expect(persisted.skillModes).toBeUndefined();
    expect(persisted.extraSkillRoots).toEqual([fs.realpathSync(extraRoot)]);
    expect(persisted.enabledSkills).toEqual([
      "global:legacy-auto",
      "global:legacy-meta-manual",
      "global:legacy-off",
    ]);
    expect(persisted.modelInvocableOverrides).toEqual({
      "global:legacy-meta-manual": true,
    });

    const reloaded = new SkillStore({
      stateDir: v2StateDir,
      projectStore: new ProjectStore(v2StateDir),
      defaultGlobalRoot: globalRoot,
    });
    expect(reloaded.getSnapshot().enabledCount).toBe(3);
    expect(reloaded.getSnapshot().autoVisibleCount).toBe(3);
    expect(reloaded.getSnapshot().manualEnabledCount).toBe(0);

    reloaded.setAllSkills(false);
    expect(reloaded.getSnapshot().enabledCount).toBe(0);
    expect(reloaded.getSnapshot().items.find((s) => s.key === "global:legacy-meta-manual")).toMatchObject({
      enabled: false,
      modelInvocable: true,
      modelInvocableOverridden: true,
    });
  });

  it("enforces orthogonal enabled and modelInvocable boundaries across MCP tools, descriptions, and audit logs", async () => {
    const stateDir = makeTempDir();
    const globalRoot = makeTempDir();
    const projectDir = makeTempDir();

    // 1. Enabled + modelInvocable (default) -> injected into context & tool descriptions.
    writeSkill(
      globalRoot,
      "auto-global",
      "---\nname: auto-global\ndescription: 全局自动技能描述\n---\nAUTO_GLOBAL_BODY"
    );
    // 2. Enabled + disable-model-invocation: true -> hidden from context/list_skills, readable via read_skill.
    const manualDir = writeSkill(
      globalRoot,
      "manual-global",
      "---\nname: manual-global\ndescription: 全局手动技能描述\ndisable-model-invocation: true\n---\nMANUAL_GLOBAL_BODY"
    );
    fs.mkdirSync(path.join(manualDir, "references"), { recursive: true });
    fs.writeFileSync(path.join(manualDir, "references", "note.md"), "MANUAL_ATTACHMENT_BODY", "utf8");
    // 3. Disabled + modelInvocable (default) -> never injected into context, read_skill blocked.
    writeSkill(
      globalRoot,
      "off-global",
      "---\nname: off-global\ndescription: 全局停用技能描述\n---\nOFF_GLOBAL_BODY"
    );
    // 4. Disabled + disable-model-invocation: true -> neither injected nor readable.
    writeSkill(
      globalRoot,
      "off-manual-global",
      "---\nname: off-manual-global\ndescription: 停用且仅手动描述\ndisable-model-invocation: true\n---\nOFF_MANUAL_BODY"
    );
    writeSkill(
      path.join(projectDir, ".agents", "skills"),
      "manual-global",
      "---\nname: manual-global\ndescription: 项目手动同名技能\ndisable-model-invocation: true\n---\nPROJECT_MANUAL_BODY"
    );
    writeSkill(
      path.join(projectDir, ".agents", "skills"),
      "auto-project",
      "---\nname: auto-project\ndescription: 项目自动技能\n---\nPROJECT_AUTO_BODY"
    );

    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: new MockPrompter(),
      defaultGlobalRoot: globalRoot,
      log: () => undefined,
    });
    hubs.push(hub);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const project = hub.projectStore.addProject(projectDir);

    hub.skillStore.setSkillEnabled("global:auto-global", true);
    hub.skillStore.setSkillEnabled("global:manual-global", true);
    hub.skillStore.setSkillEnabled(`project:${project.id}:manual-global`, true);
    hub.skillStore.setSkillEnabled(`project:${project.id}:auto-project`, true);

    const snap = hub.skillStore.getSnapshot();
    expect(snap.totalCount).toBe(6);
    expect(snap.enabledCount).toBe(4);
    expect(snap.autoVisibleCount).toBe(2);
    expect(snap.manualEnabledCount).toBe(2);
    for (const item of snap.items) {
      expect(item.filePath).toBe(path.join(item.realPath, item.skillFileName));
    }

    // 1. tools/list descriptions expose enabled + modelInvocable global skills only.
    const tools = await listTools(baseUrl, token, 20);
    const readTool = tools.find((t) => t.name === "read_skill")!;
    const listTool = tools.find((t) => t.name === "list_skills")!;
    for (const tool of [readTool, listTool]) {
      expect(tool.description).toContain("auto-global");
      expect(tool.description).toContain("全局自动技能描述");
      expect(tool.description).not.toContain("manual-global");
      expect(tool.description).not.toContain("全局手动技能描述");
      expect(tool.description).not.toContain("off-global");
      expect(tool.description).not.toContain("全局停用技能描述");
      expect(tool.description).not.toContain("off-manual-global");
      expect(tool.description).not.toContain("auto-project");
      expect(tool.description).not.toContain("项目手动同名技能");
    }

    // 2. load_project_context & list_skills only return enabled + modelInvocable skills.
    const globalCtx = await callTool(baseUrl, token, 21, "load_project_context");
    expect(globalCtx.data.enabledSkills.map((s: { key: string }) => s.key).sort()).toEqual(
      ["global:auto-global", `project:${project.id}:auto-project`].sort()
    );
    expect(globalCtx.data.mergedText).toContain("全局自动技能描述");
    expect(globalCtx.data.mergedText).toContain("项目自动技能");
    expect(globalCtx.data.mergedText).not.toContain("manual-global");
    expect(globalCtx.data.mergedText).not.toContain("off-global");
    expect(globalCtx.data.mergedText).not.toContain("off-manual-global");

    const projCtx = await callTool(baseUrl, token, 22, "load_project_context", {
      project: project.name,
    });
    expect(projCtx.data.enabledSkills.map((s: { key: string }) => s.key).sort()).toEqual(
      ["global:auto-global", `project:${project.id}:auto-project`].sort()
    );
    expect(projCtx.data.mergedText).not.toContain("manual-global");

    const listed = await callTool(baseUrl, token, 23, "list_skills", { project: project.name });
    expect(listed.data.skills.map((s: { key: string }) => s.key).sort()).toEqual(
      ["global:auto-global", `project:${project.id}:auto-project`].sort()
    );

    // 3. Disabled skill (even when modelInvocable=true) is blocked with skill_disabled audit entry.
    const readOff = await callTool(baseUrl, token, 24, "read_skill", { name: "off-global" });
    expect(readOff.isError).toBe(true);
    expect(readOff.data.status).toBe("blocked");
    expect(readOff.data.reason).toContain("停用状态");
    const offLog = hub.projectStore
      .getActivityLog()
      .find((a) => a.tool === "read_skill" && a.target === "off-global");
    expect(offLog).toMatchObject({ status: "blocked", approvalSource: "skill_disabled" });

    // 4. Enabled manual-only skill is readable (body + attachment) with skill_manual audit entry,
    //    and project-level skill shadows global same-name skill.
    const readManual = await callTool(baseUrl, token, 25, "read_skill", { name: "manual-global" });
    expect(readManual.isError).toBe(false);
    expect(readManual.data.status).toBe("ok");
    expect(readManual.data.approval).toBe("skill_manual");
    expect(readManual.data.modelInvocable).toBe(false);
    expect(readManual.data.skill).toMatchObject({
      key: "global:manual-global",
      enabled: true,
      modelInvocable: false,
      disableModelInvocation: true,
    });
    expect(readManual.data.content).toContain("MANUAL_GLOBAL_BODY");

    const readManualAttachment = await callTool(baseUrl, token, 26, "read_skill", {
      name: "global:manual-global",
      relativePath: "references/note.md",
    });
    expect(readManualAttachment.data.status).toBe("ok");
    expect(readManualAttachment.data.content).toBe("MANUAL_ATTACHMENT_BODY");

    const readProjManual = await callTool(baseUrl, token, 27, "read_skill", {
      name: "manual-global",
      project: project.name,
    });
    expect(readProjManual.data.status).toBe("ok");
    expect(readProjManual.data.skill.key).toBe(`project:${project.id}:manual-global`);
    expect(readProjManual.data.content).toContain("PROJECT_MANUAL_BODY");

    const manualLogs = hub.projectStore
      .getActivityLog()
      .filter((a) => a.tool === "read_skill" && a.status === "allowed" && a.approvalSource === "skill_manual");
    expect(manualLogs.length).toBe(3);

    // 5. Enabled model-invocable skill keeps skill_whitelist audit label;
    //    disabling it removes it from tool descriptions immediately, and re-enabling restores it.
    const readAuto = await callTool(baseUrl, token, 28, "read_skill", { name: "auto-global" });
    expect(readAuto.data.status).toBe("ok");
    expect(readAuto.data.approval).toBe("skill_whitelist");
    expect(readAuto.data.modelInvocable).toBe(true);
    expect(
      hub.projectStore
        .getActivityLog()
        .some((a) => a.tool === "read_skill" && a.target === "global:auto-global" && a.approvalSource === "skill_whitelist")
    ).toBe(true);

    hub.skillStore.setSkillEnabled("global:auto-global", false);
    const toolsAfterDisable = await listTools(baseUrl, token, 29);
    expect(toolsAfterDisable.find((t) => t.name === "read_skill")!.description).not.toContain(
      "auto-global"
    );
    hub.skillStore.setSkillEnabled("global:auto-global", true);
    const toolsAfterReenable = await listTools(baseUrl, token, 30);
    expect(toolsAfterReenable.find((t) => t.name === "read_skill")!.description).toContain(
      "auto-global"
    );
  });

  it("caps global auto skill description summary at 12 items and 1200 chars with list_skills hint", async () => {
    const stateDir = makeTempDir();
    const globalRoot = makeTempDir();
    for (let i = 0; i < 15; i++) {
      const id = String(i).padStart(2, "0");
      writeSkill(
        globalRoot,
        `bulk-skill-${id}`,
        `---\nname: bulk-skill-${id}\ndescription: ${"长".repeat(140)}${id}\n---\nBODY_${id}`
      );
    }
    writeSkill(
      globalRoot,
      "manual-hidden",
      "---\nname: manual-hidden\ndisable-model-invocation: true\n---\nHIDDEN_BODY"
    );

    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: new MockPrompter(),
      defaultGlobalRoot: globalRoot,
      log: () => undefined,
    });
    hubs.push(hub);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    hub.skillStore.setAllSkills(true, "global");

    const tools = await listTools(baseUrl, token, 31);
    const readDesc = tools.find((t) => t.name === "read_skill")!.description;
    const listDesc = tools.find((t) => t.name === "list_skills")!.description;
    for (const desc of [readDesc, listDesc]) {
      const marker = "当前已开启且允许模型主动调用的全局技能";
      const idx = desc.indexOf(marker);
      expect(idx).toBeGreaterThan(-1);
      const snippet = desc.slice(idx);
      expect(snippet.length).toBeLessThanOrEqual(1200);
      const bulletCount = (snippet.match(/\n- bulk-skill-/g) ?? []).length;
      expect(bulletCount).toBeGreaterThan(0);
      expect(bulletCount).toBeLessThanOrEqual(12);
      expect(snippet).toContain("其余请调用 list_skills 查看");
      expect(desc).not.toContain("manual-hidden");
      expect(desc).not.toContain("bulk-skill-14");
    }

    // Short descriptions hit the 12-item cap before the 1200-char cap.
    const shortRoot = makeTempDir();
    for (let i = 0; i < 14; i++) {
      const id = String(i).padStart(2, "0");
      writeSkill(shortRoot, `short-skill-${id}`, `---\nname: short-skill-${id}\ndescription: 短描述\n---\nBODY`);
    }
    const shortHub = new HubService({
      port: 0,
      stateDir: makeTempDir(),
      publicBaseUrl: null,
      prompter: new MockPrompter(),
      defaultGlobalRoot: shortRoot,
      log: () => undefined,
    });
    hubs.push(shortHub);
    const shortPort = await shortHub.start();
    const shortBase = `http://127.0.0.1:${shortPort}`;
    const shortToken = await completeOAuthFlow(shortBase, shortHub.createPairingWindow().code);
    shortHub.skillStore.setAllSkills(true, "global");

    const shortTools = await listTools(shortBase, shortToken, 32);
    const shortDesc = shortTools.find((t) => t.name === "read_skill")!.description;
    const shortSnippet = shortDesc.slice(shortDesc.indexOf("当前已开启且允许模型主动调用的全局技能"));
    expect(shortSnippet.match(/\n- short-skill-/g)).toHaveLength(12);
    expect(shortSnippet).toContain("short-skill-11");
    expect(shortSnippet).not.toContain("short-skill-12");
    expect(shortSnippet).toContain("其余请调用 list_skills 查看");
  });

  it("reads full SKILL.md without 400-line truncation via readSkillFullText while enforcing NUL and redlines", () => {
    const stateDir = makeTempDir();
    const globalRoot = makeTempDir();
    const projectStore = new ProjectStore(stateDir);

    const longLines = Array.from({ length: 480 }, (_, i) => `line-${i + 1}-content`);
    writeSkill(globalRoot, "long-skill", longLines.join("\n"));
    const nulDir = writeSkill(globalRoot, "nul-skill", "---\nname: nul-skill\n---\nok");
    writeSkill(globalRoot, "oversize-skill", "x".repeat(2 * 1024 * 1024 + 1));

    const store = new SkillStore({ stateDir, projectStore, defaultGlobalRoot: globalRoot });
    const longKey = "global:long-skill";
    expect(store.getSnapshot().items.find((s) => s.key === longKey)?.enabled).toBe(false);

    const preview = store.readSkillPreview(longKey);
    expect(preview.totalLines).toBe(480);
    expect(preview.startLine).toBe(1);
    expect(preview.endLine).toBe(400);
    expect(preview.truncated).toBe(true);
    expect(preview.content.split("\n")).toHaveLength(400);
    expect(preview.content).not.toContain("line-480-content");

    // Full text works even in off mode and returns all 480 lines.
    const full = store.readSkillFullText(longKey);
    expect(full.totalLines).toBe(480);
    expect(full.content).toBe(longLines.join("\n"));
    expect(full.content.split("\n")).toHaveLength(480);
    expect(full.filePath).toBe(path.join(fs.realpathSync(path.join(globalRoot, "long-skill")), "SKILL.md"));
    expect(full.relativePath).toBe("SKILL.md");
    expect(full.sizeBytes).toBe(Buffer.byteLength(longLines.join("\n"), "utf8"));

    // NUL bytes and oversize files are rejected.
    fs.writeFileSync(path.join(nulDir, "SKILL.md"), Buffer.from([0x41, 0x00, 0x42]));
    store.refresh();
    expect(() => store.readSkillFullText("global:nul-skill")).toThrow(SkillBlockedError);
    expect(() => store.readSkillFullText("global:nul-skill")).toThrow(/NUL/);
    expect(() => store.readSkillFullText("global:oversize-skill")).toThrow(/上限/);
    expect(() => store.readSkillFullText("global:missing-skill")).toThrow(SkillNotFoundError);

    // Custom redline on SKILL.md blocks full-text reads even for already-scanned skills.
    projectStore.setCustomRedlines(["SKILL.md"]);
    expect(() => store.readSkillFullText(longKey)).toThrow(SkillBlockedError);
  });

  it("groups skill scan roots and junction hosted roots cleanly in context index and returns local paths in MCP tools", async () => {
    const stateDir = makeTempDir();
    const globalRoot = makeTempDir();
    const extraGlobalRoot = makeTempDir();
    const hostedCloudRoot = makeTempDir();
    const renamedTargetParent = makeTempDir();
    const projectDir = makeTempDir();

    // Direct global skill (name differs from dirName to verify dirName annotation).
    writeSkill(
      globalRoot,
      "direct-dir",
      "---\nname: Direct Skill\ndescription: 直接放在默认全局目录\n---\nDIRECT_BODY"
    );

    // Extra global scan root skill.
    writeSkill(
      extraGlobalRoot,
      "extra-global-skill",
      "---\nname: extra-global-skill\ndescription: 位于额外全局扫描目录\n---\nEXTRA_BODY"
    );

    // Two junction/symlink skills sharing the same real hosted parent directory.
    const hostedOneReal = writeSkill(
      hostedCloudRoot,
      "cloud-one",
      "---\nname: cloud-one\ndescription: 云同步托管技能一\n---\nCLOUD_ONE_BODY"
    );
    const hostedTwoReal = writeSkill(
      hostedCloudRoot,
      "cloud-two",
      "---\nname: cloud-two\ndescription: 云同步托管技能二\n---\nCLOUD_TWO_BODY"
    );
    const linkedOne = tryLink(hostedOneReal, path.join(globalRoot, "cloud-one"));
    const linkedTwo = tryLink(hostedTwoReal, path.join(globalRoot, "cloud-two"));

    // Junction whose real target folder name differs from scan entry dirName.
    const renamedReal = writeSkill(
      renamedTargetParent,
      "actual-folder-name",
      "---\nname: alias-skill\ndescription: 改名软链技能\n---\nRENAMED_BODY"
    );
    const linkedRenamed = tryLink(renamedReal, path.join(globalRoot, "alias-skill"));

    // Project skill.
    writeSkill(
      path.join(projectDir, ".agents", "skills"),
      "proj-local-skill",
      "---\nname: proj-local-skill\ndescription: 项目专属技能\n---\nPROJ_BODY"
    );

    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: new MockPrompter(["allow_once"]),
      defaultGlobalRoot: globalRoot,
      log: () => undefined,
    });
    hubs.push(hub);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    const project = hub.projectStore.addProject(projectDir, {
      name: "skill-path-demo",
      readPolicy: "always_allow",
    });
    hub.skillStore.addExtraSkillRoot(extraGlobalRoot);
    hub.skillStore.setAllSkills(true);

    const canonicalGlobalRoot = fs.realpathSync(globalRoot);
    const canonicalExtraRoot = fs.realpathSync(extraGlobalRoot);
    const canonicalHostedRoot = fs.realpathSync(hostedCloudRoot);
    const canonicalProjRoot = fs.realpathSync(path.join(projectDir, ".agents", "skills"));

    // 1. load_project_context mergedText groups scan roots + junction hosted root without repeating per skill.
    const projCtx = await callTool(baseUrl, token, 41, "load_project_context", {
      project: project.name,
    });
    expect(projCtx.data.status).toBe("ok");
    const mergedText = projCtx.data.mergedText as string;
    expect(mergedText).toContain(`- 全局技能（扫描目录：\`${canonicalGlobalRoot}\`）`);
    expect(mergedText).toContain(`- 全局技能（扫描目录：\`${canonicalExtraRoot}\`）`);
    expect(mergedText).toContain(
      `- 项目「${project.name}」技能（扫描目录：\`${canonicalProjRoot}\`）`
    );
    expect(mergedText).toContain("  - Direct Skill（目录：`direct-dir`）：直接放在默认全局目录");
    expect(mergedText).toContain("  - extra-global-skill：位于额外全局扫描目录");
    expect(mergedText).toContain("  - proj-local-skill：项目专属技能");

    if (linkedOne && linkedTwo) {
      const hostedHeader = `- 全局技能（扫描目录：\`${canonicalGlobalRoot}\`，实际托管：\`${canonicalHostedRoot}\`）`;
      expect(mergedText).toContain(hostedHeader);
      // Hosted parent path appears only once in the shared group header, not repeated on each skill line.
      expect(mergedText.split(canonicalHostedRoot).length - 1).toBe(1);
      expect(mergedText).toContain("  - cloud-one：云同步托管技能一");
      expect(mergedText).toContain("  - cloud-two：云同步托管技能二");
    }

    if (linkedRenamed) {
      const canonicalRenamed = fs.realpathSync(renamedReal);
      expect(mergedText).toContain(`  - alias-skill（实际目录：\`${canonicalRenamed}\`）：改名软链技能`);
    }

    // 2. Structured enabledSkills, list_skills, and read_skill all return local path metadata.
    const directSummary = (
      projCtx.data.enabledSkills as Array<{
        name: string;
        dirName: string;
        rootDir: string;
        path: string;
        realPath: string;
        filePath: string;
        isSymlinkOrJunction: boolean;
      }>
    ).find((s) => s.name === "Direct Skill");
    expect(directSummary).toMatchObject({
      dirName: "direct-dir",
      rootDir: canonicalGlobalRoot,
      path: path.join(canonicalGlobalRoot, "direct-dir"),
      realPath: fs.realpathSync(path.join(globalRoot, "direct-dir")),
      filePath: path.join(fs.realpathSync(path.join(globalRoot, "direct-dir")), "SKILL.md"),
      isSymlinkOrJunction: false,
    });

    const listed = await callTool(baseUrl, token, 42, "list_skills", { project: project.name });
    expect(listed.data.status).toBe("ok");
    const listedProj = (listed.data.skills as Array<Record<string, unknown>>).find(
      (s) => s.name === "proj-local-skill"
    );
    expect(listedProj).toMatchObject({
      dirName: "proj-local-skill",
      rootDir: canonicalProjRoot,
      path: path.join(canonicalProjRoot, "proj-local-skill"),
      realPath: fs.realpathSync(path.join(projectDir, ".agents", "skills", "proj-local-skill")),
      filePath: path.join(
        fs.realpathSync(path.join(projectDir, ".agents", "skills", "proj-local-skill")),
        "SKILL.md"
      ),
      isSymlinkOrJunction: false,
    });

    if (linkedOne) {
      const readCloud = await callTool(baseUrl, token, 43, "read_skill", { name: "cloud-one" });
      expect(readCloud.data.status).toBe("ok");
      expect(readCloud.data.skill).toMatchObject({
        name: "cloud-one",
        dirName: "cloud-one",
        rootDir: canonicalGlobalRoot,
        path: path.join(canonicalGlobalRoot, "cloud-one"),
        realPath: fs.realpathSync(hostedOneReal),
        filePath: path.join(fs.realpathSync(hostedOneReal), "SKILL.md"),
        isSymlinkOrJunction: true,
      });
    }

    // 3. Tool description summary mentions global scan roots.
    const tools = await listTools(baseUrl, token, 44);
    const readToolDesc = tools.find((t) => t.name === "read_skill")!.description;
    expect(readToolDesc).toContain(canonicalGlobalRoot);
    expect(readToolDesc).toContain(canonicalExtraRoot);
  });
});
