import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import { RuntimeEnvironmentProbe } from "../src/core/runtime-environment.js";
import {
  extractSectionsBySelectors,
  parseMarkdownSections,
  selectorToLabel,
  selectorsEqual,
  type SectionSelector,
} from "../src/core/markdown-sections.js";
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

async function callLoadContext(baseUrl: string, token: string, id: number, projectId: string) {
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
      params: { name: "load_project_context", arguments: { project: projectId } },
    }),
  });
  const body = (await res.json()) as { result: { content: Array<{ text: string }> } };
  return JSON.parse(body.result.content[0].text) as { status: string; mergedText: string };
}

function selectorFor(markdown: string, titlesPath: string[]): SectionSelector {
  const all = parseMarkdownSections(markdown);
  const target = all.find((node) => {
    if (node.selector.path.length !== titlesPath.length) return false;
    return node.selector.path.every((seg, i) => seg.title === titlesPath[i]);
  });
  if (!target) throw new Error("测试未找到标题: " + titlesPath.join(" > "));
  return target.selector;
}

describe("只复用指定章节并审阅来源变化", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(prefix = "gemini-sections-"): string {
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
        // ignore cleanup race on temp dirs
      }
    }
  });

  function createHub(stateDir: string) {
    const runtimeEnvironment = new RuntimeEnvironmentProbe({
      platform: "win32",
      release: "10.0.19045",
      arch: "x64",
      now: () => Date.UTC(2026, 11, 24, 3, 0, 0),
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
    return hub;
  }

  it("标题解析区分同名层级、嵌套子节、围栏代码块内标题与代码缩进行，拒绝重叠或歧义选择", () => {
    const md = [
      "# 顶层",
      "前言正文。",
      "## 通用",
      "前端通用规则。",
      "### 同名细节",
      "前端细节。",
      "### 同名细节",
      "前端第二个同名兄弟细节（同父同名 -> 歧义）。",
      "## 代码演示",
      "```markdown",
      "## 通用",
      "# 围栏内假标题",
      "```",
      "~~~~",
      "## 波浪围栏内假标题",
      "```",
      "~~~~",
      "    # 四空格缩进代码不是标题",
      "## 通用 ",
      "## 通用（已改名后同名不同层）",
      "## 后端通用",
      "### 同名细节",
      "后端细节唯一。",
      "Setext 标题甲",
      "=======",
      "Setext 子标题",
      "----",
      "## 文末",
      "文末正文。",
    ].join("\r\n");

    const nodes = parseMarkdownSections(md);
    const titles = nodes.map((n) => n.title);
    expect(titles).not.toContain("围栏内假标题");
    expect(titles).not.toContain("波浪围栏内假标题");
    expect(titles).not.toContain("四空格缩进代码不是标题");
    expect(titles).toContain("Setext 标题甲");
    expect(titles).toContain("Setext 子标题");

    // 同名「通用」在顶层下有两个同父兄弟（## 通用 出现两次） -> 同 selector 均标 ambiguous。
    const topGu = nodes.filter(
      (n) => n.title === "通用" && n.selector.path.length === 2
    );
    expect(topGu.length).toBe(2);
    expect(topGu.every((n) => n.ambiguous)).toBe(true);

    // 不同父路径下的「同名细节」通过祖先链区分：前端同父有两个同名兄弟（歧义），后端唯一。
    const details = nodes.filter((n) => n.title === "同名细节");
    expect(details).toHaveLength(3);
    const feDetails = details.filter(
      (n) => n.selector.path[0]?.title === "顶层" && n.selector.path[1]?.title === "通用"
    );
    expect(feDetails).toHaveLength(2);
    expect(feDetails.every((n) => n.ambiguous)).toBe(true);
    const beDetail = details.find((n) => selectorToLabel(n.selector).includes("后端通用"))!;
    expect(beDetail.ambiguous).toBe(false);

    // 嵌套提取：选「后端通用」包含其子节「同名细节」与「后端细节唯一」，不含前端内容或文末。
    const beSectionSel = selectorFor(md, ["顶层", "后端通用"]);
    const extractedBe = extractSectionsBySelectors(md, [beSectionSel]);
    expect(extractedBe.ok).toBe(true);
    if (!extractedBe.ok) return;
    expect(extractedBe.text).toContain("后端通用");
    expect(extractedBe.text).toContain("后端细节唯一");
    expect(extractedBe.text).not.toContain("前端细节");
    expect(extractedBe.text).not.toContain("文末正文");
    expect(extractedBe.sections).toHaveLength(1);
    expect(extractedBe.sections[0].endLine).toBeGreaterThan(extractedBe.sections[0].startLine);

    // 子章节选择不含父章节其他正文，也不含兄弟子节。
    const childSel = beDetail.selector;
    const childExtract = extractSectionsBySelectors(md, [childSel]);
    expect(childExtract.ok).toBe(true);
    if (childExtract.ok) {
      expect(childExtract.text).toContain("后端细节唯一");
      expect(childExtract.text).not.toContain("前端细节");
      expect(childExtract.text.startsWith("### 同名细节")).toBe(true);
    }

    // 重叠选择（父 + 其子）返回 overlap，不抛异常也不返回部分结果；歧义选择器返回 ambiguous；不存在返回 missing。
    const overlap = extractSectionsBySelectors(md, [beSectionSel, childSel]);
    expect(overlap.ok).toBe(false);
    if (!overlap.ok) expect(overlap.status).toBe("overlap");

    const ambSel = feDetails[0].selector;
    const amb = extractSectionsBySelectors(md, [ambSel]);
    expect(amb.ok).toBe(false);
    if (!amb.ok) expect(amb.status).toBe("ambiguous");

    const missing = extractSectionsBySelectors(md, [
      { path: [{ level: 2, title: "不存在的标题" }] },
    ]);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.status).toBe("missing");

    // 同名标题顺序交换或插入新同名标题后原序号无法消歧：一律判歧义而非按序号选错章节。
    const dupAmd = ["# P", "## 规则", "A版", "## 规则", "B版"].join("\n");
    const dupA = extractSectionsBySelectors(dupAmd, [
      { path: [{ level: 1, title: "P" }, { level: 2, title: "规则" }] },
    ]);
    expect(dupA.ok).toBe(false);
    expect(selectorsEqual(beSectionSel, beSectionSel)).toBe(true);
  });

  it("文件引用只复用所选章节并排除人设与专属协议；未选章节变更不触发更新，删除/改名/同名歧义提示重选且不扩全文", async () => {
    const stateDir = makeTempDir();
    const sourceDir = makeTempDir("gemini-sec-src-");
    const sourceFile = path.join(sourceDir, "other-agent-rules.md");
    const buildSource = (opts: {
      persona?: string;
      mainRule?: string;
      subRule?: string;
      mainTitle?: string;
      extraDuplicateMain?: string;
      extraBackendDetail?: string;
    }) =>
      [
        "# 助手全局配置",
        "## 人设与身份",
        opts.persona ?? "PERSONA_ORIGINAL_MARKER：你是某特定助手，用特定人设说话。",
        "## 前端规范",
        "### 测试细节",
        "FE_DETAIL_MARKER 前端测试细节。",
        "## 专属调用协议",
        "PROTOCOL_SECRET_MARKER 必须调用私有内部命令 secret-tool。",
        `# 通用章节分组`,
        `## ${opts.mainTitle ?? "编码规范"}`,
        opts.mainRule ?? "COMMON_RULE_ALPHA：提交前运行 pnpm test。",
        "### 测试细节",
        opts.subRule ?? "TEST_SUB_ALPHA：测试使用临时目录。",
        ...(opts.extraDuplicateMain
          ? ["## 编码规范", opts.extraDuplicateMain]
          : []),
        "## 未选杂项",
        "UNSELECTED_NOTE_MARKER 与本次复用无关的说明。",
      ].join("\n") + "\n";

    const initialSource = buildSource({});
    fs.writeFileSync(sourceFile, initialSource, "utf8");

    const hub = createHub(stateDir);
    await hub.probeRuntimeEnvironment();
    const projectDir = makeTempDir("gemini-sec-proj-");
    const project = hub.projectStore.addProject(projectDir);
    await hub.start();
    const baseUrl = `http://127.0.0.1:${hub.port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    // 用标题树拿到「通用章节分组 > 编码规范」的精确选择器（也含嵌套子节）。
    const mainSelector = selectorFor(initialSource, ["通用章节分组", "编码规范"]);
    const preview = hub.projectStore.previewExternalSourceFile(sourceFile);
    expect(preview.headings.length).toBeGreaterThan(0);

    const ref = hub.projectStore.importPromptModuleFromFile({
      sourcePath: sourceFile,
      expectedSha256: preview.sha256,
      expectedRealPath: preview.realPath,
      mode: "reference",
      title: "只复用编码规范",
      scope: "project",
      projectId: project.id,
      selectors: [mainSelector],
    });

    expect(ref.sectionSelection?.selectors).toHaveLength(1);
    const p0 = hub.previewContext({ kind: "project", projectId: project.id });
    const r0 = await callLoadContext(baseUrl, token, 1, project.id);
    expect(r0.mergedText).toBe(p0.mergedText);
    for (const text of [ref.content, p0.mergedText, r0.mergedText]) {
      expect(text).toContain("COMMON_RULE_ALPHA");
      expect(text).toContain("TEST_SUB_ALPHA"); // 选中父章节的嵌套子节包含在内
      expect(text).not.toContain("PERSONA_ORIGINAL_MARKER");
      expect(text).not.toContain("PROTOCOL_SECRET_MARKER");
      expect(text).not.toContain("FE_DETAIL_MARKER");
      expect(text).not.toContain("UNSELECTED_NOTE_MARKER");
    }

    // 仅未选的人设章节修改 -> 所选章节正文未变，不进入 changed 待更新，也不带出新人设内容。
    const personaChanged = buildSource({ persona: "PERSONA_V2_UNSELECTED_CHANGED" });
    fs.writeFileSync(sourceFile, personaChanged, "utf8");
    const inspectUnselected = hub.projectStore.inspectPromptModuleSource(ref.id);
    expect(inspectUnselected.status).toBe("ok");
    expect(inspectUnselected.sourceChangedOutsideSelection).toBe(true);
    expect(inspectUnselected.diff?.summary.added).toBe(0);
    expect(hub.previewContext({ kind: "project", projectId: project.id }).mergedText).not.toContain(
      "PERSONA_V2_UNSELECTED_CHANGED"
    );

    // 所选章节内容修改（未选协议仍存在） -> inspect 给出仅所选章节差异，candidateContent 不含未选内容。
    const selectedChanged = buildSource({
      persona: "PERSONA_V2_UNSELECTED_CHANGED",
      mainRule: "COMMON_RULE_BETA：提交前运行 pnpm test 与 typecheck。",
    });
    fs.writeFileSync(sourceFile, selectedChanged, "utf8");
    const inspectChanged = hub.projectStore.inspectPromptModuleSource(ref.id);
    expect(inspectChanged.status).toBe("changed");
    expect(inspectChanged.candidateContent).toContain("COMMON_RULE_BETA");
    expect(inspectChanged.candidateContent).toContain("TEST_SUB_ALPHA");
    expect(inspectChanged.candidateContent).not.toContain("PERSONA_V2_UNSELECTED_CHANGED");
    expect(inspectChanged.candidateContent).not.toContain("PROTOCOL_SECRET_MARKER");
    const confirmed = hub.projectStore.confirmPromptModuleSourceUpdate(ref.id, {
      expectedCandidateHash: inspectChanged.currentSourceHash!,
      expectedCandidateRealPath: inspectChanged.candidateRealPath!,
    });
    expect(confirmed.content).toContain("COMMON_RULE_BETA");
    expect(confirmed.sectionSelection?.selectors).toHaveLength(1);
    const r1 = await callLoadContext(baseUrl, token, 2, project.id);
    expect(r1.mergedText).toContain("COMMON_RULE_BETA");
    expect(r1.mergedText).not.toContain("COMMON_RULE_ALPHA");
    expect(r1.mergedText).not.toContain("PERSONA_V2_UNSELECTED_CHANGED");
    expect(r1.mergedText).not.toContain("PROTOCOL_SECRET_MARKER");

    // 章节改名 -> section_missing，提示重选，确认被拒绝且不扩大到全文，保留原批准正文。
    const renamed = buildSource({ mainTitle: "编码通则", mainRule: "RENAMED_SECTION_BODY" });
    fs.writeFileSync(sourceFile, renamed, "utf8");
    const inspectMissing = hub.projectStore.inspectPromptModuleSource(ref.id);
    expect(inspectMissing.status).toBe("section_missing");
    expect(inspectMissing.sectionIssues).toHaveLength(1);
    expect(inspectMissing.sectionIssues![0].kind).toBe("missing");
    expect(inspectMissing.candidateContent).toBeUndefined();
    expect(JSON.stringify(inspectMissing.candidateContent ?? "")).not.toContain("PERSONA");
    expect(() =>
      hub.projectStore.confirmPromptModuleSourceUpdate(ref.id, {
        expectedCandidateHash: inspectMissing.currentSourceHash ?? "0".repeat(64),
        expectedCandidateRealPath: inspectMissing.candidateRealPath ?? preview.realPath,
      })
    ).toThrow();
    expect(hub.previewContext({ kind: "project", projectId: project.id }).mergedText).toContain(
      "COMMON_RULE_BETA"
    );
    expect(hub.previewContext({ kind: "project", projectId: project.id }).warnings.some((w) => w.includes("章节") && /重选|选择|删除|改名/.test(w))).toBe(true);

    // 重新选择改名后的章节：先预览差异，再绑定哈希确认应用，核对最终正文。
    const selPreview = hub.projectStore.previewPromptModuleSectionChange(ref.id, [
      selectorFor(renamed, ["通用章节分组", "编码通则"]),
    ]);
    expect(selPreview.status).toBe("ready");
    if (selPreview.status !== "ready") return;
    expect(selPreview.nextContent).toContain("RENAMED_SECTION_BODY");
    expect(selPreview.nextContent).not.toContain("PROTOCOL_SECRET_MARKER");
    // 在应用前再改一次源文件 -> 过期 expectedSourceHash 必须失败。
    fs.writeFileSync(sourceFile, renamed.replace("RENAMED_SECTION_BODY", "RENAMED_AFTER_PREVIEW"), "utf8");
    expect(() =>
      hub.projectStore.applyPromptModuleSectionChange(ref.id, {
        selectors: selPreview.selectors,
        expectedSourceHash: selPreview.sourceHash,
        expectedNextContentHash: selPreview.nextContentHash,
      })
    ).toThrow(/再次变化|哈希|不一致/);
    expect(hub.projectStore.getPromptModule(ref.id)!.content).toContain("COMMON_RULE_BETA");

    // 恢复改名后源并正式应用重选。
    fs.writeFileSync(sourceFile, renamed, "utf8");
    const selPreviewFresh = hub.projectStore.previewPromptModuleSectionChange(ref.id, [
      selectorFor(renamed, ["通用章节分组", "编码通则"]),
    ]);
    expect(selPreviewFresh.status).toBe("ready");
    if (selPreviewFresh.status !== "ready") return;
    const reapplied = hub.projectStore.applyPromptModuleSectionChange(ref.id, {
      selectors: selPreviewFresh.selectors,
      expectedSourceHash: selPreviewFresh.sourceHash,
      expectedNextContentHash: selPreviewFresh.nextContentHash,
    });
    expect(reapplied.content).toContain("RENAMED_SECTION_BODY");

    // 在原父分组插入同名「编码通则」兄弟 -> section_ambiguous，不能确认、不能按序号选错、不能扩全文。
    const dupInserted = renamed.replace(
      "## 编码通则",
      "## 编码通则\nDUPLICATE_SIBLING_UNSELECTED_SECRET\n## 编码通则"
    );
    // 上面构造在同父下先插入内容再开同名标题，形成两个同级同名「编码通则」。
    const normDup = [
      "# 助手全局配置",
      "# 通用章节分组",
      "## 编码通则",
      "FIRST_SAME_NAME_BODY",
      "## 编码通则",
      "SECOND_SAME_NAME_BODY",
    ].join("\n");
    fs.writeFileSync(sourceFile, normDup, "utf8");
    void dupInserted;
    const inspectAmb = hub.projectStore.inspectPromptModuleSource(ref.id);
    expect(inspectAmb.status).toBe("section_ambiguous");
    expect(inspectAmb.sectionIssues![0]).toMatchObject({ kind: "ambiguous", matchCount: 2 });
    expect(inspectAmb.candidateContent).toBeUndefined();
    expect(() =>
      hub.projectStore.confirmPromptModuleSourceUpdate(ref.id, {
        expectedCandidateHash: inspectAmb.currentSourceHash!,
        expectedCandidateRealPath: inspectAmb.candidateRealPath!,
      })
    ).toThrow(/歧义|同名|重新选择/);
    const pAmb = hub.previewContext({ kind: "project", projectId: project.id });
    expect(pAmb.mergedText).toContain("RENAMED_SECTION_BODY");
    expect(pAmb.mergedText).not.toContain("FIRST_SAME_NAME_BODY");
    expect(pAmb.mergedText).not.toContain("SECOND_SAME_NAME_BODY");

    // 选择器预览对缺失/歧义返回 selection_issue 并附可用标题列表供重选，不返回全文候选。
    const selIssuePreview = hub.projectStore.previewPromptModuleSectionChange(
      ref.id,
      [{ path: [{ level: 1, title: "通用章节分组" }, { level: 2, title: "编码通则" }] }]
    );
    expect(selIssuePreview.status).toBe("selection_issue");
    if (selIssuePreview.status === "selection_issue") {
      expect(selIssuePreview.issues[0].kind).toBe("ambiguous");
      expect(selIssuePreview.headings.length).toBeGreaterThan(0);
    }
  });
});
