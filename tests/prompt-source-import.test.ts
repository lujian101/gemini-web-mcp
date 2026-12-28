import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import { RuntimeEnvironmentProbe } from "../src/core/runtime-environment.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";

class MockPrompter implements ApprovalPrompter {
  public calls: ApprovalPromptRequest[] = [];
  async ask(_request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    this.calls.push(_request);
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
    isError: Boolean(body.result.isError),
    data: JSON.parse(body.result.content[0].text),
  };
}

describe("导入规范副本并受控引用本机文件", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(prefix = "gemini-source-import-"): string {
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
        // Junction cleanup on Windows occasionally needs retry-free force on parent.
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

  it("副本独立于源变化；引用只在审阅差异并确认后生效，审阅后二次改源被拒绝，拒绝更新保留原批准版本", async () => {
    const stateDir = makeTempDir();
    const sourceDir = makeTempDir("gemini-source-dir-");
    const sourceFile = path.join(sourceDir, "shared-rules.md");
    fs.writeFileSync(sourceFile, "# 共享规范\n第一版规则：先写测试。\n", "utf8");

    const hub = createHub(stateDir);
    await hub.probeRuntimeEnvironment();
    const project = hub.projectStore.addProject(makeTempDir("gemini-source-proj-"));
    await hub.start();
    const baseUrl = `http://127.0.0.1:${hub.port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    const previewSource = hub.projectStore.previewExternalSourceFile(sourceFile);
    expect(previewSource.sha256).toMatch(/^[0-9a-f]{64}$/);

    // Import TOCTOU: modify source between preview and import -> rejected with old hash.
    fs.writeFileSync(sourceFile, "# 共享规范\n第二版未审规则。\n", "utf8");
    expect(() =>
      hub.projectStore.importPromptModuleFromFile({
        sourcePath: sourceFile,
        expectedSha256: previewSource.sha256,
        expectedRealPath: previewSource.realPath,
        mode: "reference",
        title: "受控引用",
        scope: "project",
        projectId: project.id,
      })
    ).toThrow(/再次变化|已变化/);
    expect(hub.projectStore.listPromptModules()).toHaveLength(2); // only legacy global + project

    // Restore first version and import a copy + a reference of it.
    const v1Text = "# 共享规范\n第一版规则：先写测试。\n";
    fs.writeFileSync(sourceFile, v1Text, "utf8");
    const p1 = hub.projectStore.previewExternalSourceFile(sourceFile);
    const copyModule = hub.projectStore.importPromptModuleFromFile({
      sourcePath: sourceFile,
      expectedSha256: p1.sha256,
      expectedRealPath: p1.realPath,
      mode: "copy",
      title: "规范副本",
      scope: "project",
      projectId: project.id,
    });
    const refModule = hub.projectStore.importPromptModuleFromFile({
      sourcePath: sourceFile,
      expectedSha256: p1.sha256,
      expectedRealPath: p1.realPath,
      mode: "reference",
      title: "规范引用",
      scope: "project",
      projectId: project.id,
    });
    expect(copyModule.content).toContain("第一版规则");
    expect(refModule.content).toContain("第一版规则");

    const dirsBefore = hub.projectStore.listDirectoryGrantsWithStatus().length;
    const projectsBefore = hub.projectStore.listProjectsWithStatus().length;

    // Source changes -> copy and reference both still send v1 in preview and real tool return.
    const v2Text = "# 共享规范\n第一版规则：先写测试。\n新增未审规则：VERSION_TWO_SECRET。\n";
    fs.writeFileSync(sourceFile, v2Text, "utf8");
    const pBefore = hub.previewContext({ kind: "project", projectId: project.id });
    const rBefore = await callTool(baseUrl, token, 1, "load_project_context", { project: project.id });
    expect(pBefore.mergedText).toBe(rBefore.data.mergedText);
    expect(pBefore.mergedText).toContain("第一版规则");
    expect(pBefore.mergedText).not.toContain("VERSION_TWO_SECRET");

    // Inspect reference shows diff with added line and candidate hash.
    const inspection = hub.projectStore.inspectPromptModuleSource(refModule.id);
    expect(inspection.status).toBe("changed");
    if (inspection.status !== "changed" && inspection.status !== "ok") throw new Error("unexpected status");
    expect(inspection.currentSourceHash).not.toBe(refModule.source!.approvedSourceHash);
    expect(inspection.diff.summary.added).toBe(1);
    expect(inspection.diff.lines.some((l) => l.type === "add" && l.text.includes("VERSION_TWO_SECRET"))).toBe(true);

    // Modify source AGAIN after review -> confirming with the reviewed hash must refuse unreviewed content.
    const v3Text = v2Text + "审阅后追加的未审内容：VERSION_THREE_SECRET\n";
    fs.writeFileSync(sourceFile, v3Text, "utf8");
    expect(() =>
      hub.projectStore.confirmPromptModuleSourceUpdate(refModule.id, {
        expectedCandidateHash: inspection.currentSourceHash,
        expectedCandidateRealPath: inspection.candidateRealPath,
      })
    ).toThrow(/再次变化/);
    expect(hub.projectStore.getPromptModule(refModule.id)!.content).toContain("第一版规则");
    expect(hub.projectStore.getPromptModule(refModule.id)!.content).not.toContain("VERSION_TWO_SECRET");
    expect(hub.projectStore.getPromptModule(refModule.id)!.content).not.toContain("VERSION_THREE_SECRET");

    // Re-inspect v3, then REJECT update -> approved version kept and marked rejected hash.
    const inspection3 = hub.projectStore.inspectPromptModuleSource(refModule.id);
    expect(inspection3.status).toBe("changed");
    hub.projectStore.rejectPromptModuleSourceUpdate(refModule.id, inspection3.currentSourceHash);
    const afterReject = hub.projectStore.getPromptModule(refModule.id)!;
    expect(afterReject.content).toBe(refModule.content);
    expect(afterReject.source!.lastRejectedHash).toBe(inspection3.currentSourceHash);
    const rAfterReject = await callTool(baseUrl, token, 2, "load_project_context", { project: project.id });
    expect(rAfterReject.data.mergedText).not.toContain("VERSION_THREE_SECRET");

    // Re-inspect and CONFIRM -> new version takes effect in subsequent preview and tool return.
    const freshInspection = hub.projectStore.inspectPromptModuleSource(refModule.id);
    expect(freshInspection.status).toBe("changed");
    const confirmed = hub.projectStore.confirmPromptModuleSourceUpdate(refModule.id, {
      expectedCandidateHash: freshInspection.currentSourceHash,
      expectedCandidateRealPath: freshInspection.candidateRealPath,
    });
    expect(confirmed.content).toContain("VERSION_THREE_SECRET");
    const pAfter = hub.previewContext({ kind: "project", projectId: project.id });
    const rAfter = await callTool(baseUrl, token, 3, "load_project_context", { project: project.id });
    expect(rAfter.data.mergedText).toBe(pAfter.mergedText);
    expect(rAfter.data.mergedText).toContain("VERSION_THREE_SECRET");

    // Copy is STILL unaffected by source edits and manual copy edits work.
    hub.projectStore.updatePromptModule(copyModule.id, { content: "副本手工修改后的独立正文" });
    const copySection = hub
      .previewContext({ kind: "project", projectId: project.id })
      .sections.find((s) => s.moduleId === copyModule.id)!;
    expect(copySection.text).toContain("副本手工修改后的独立正文");
    expect(copySection.text).not.toContain("第一版规则");

    // Source directory was never granted to Gemini.
    expect(() =>
      hub.projectStore.updatePromptModule(refModule.id, { content: "绕过审阅直接改引用正文" })
    ).toThrow(/获批快照/);
    expect(hub.projectStore.listDirectoryGrantsWithStatus()).toHaveLength(dirsBefore);
    expect(hub.projectStore.listProjectsWithStatus()).toHaveLength(projectsBefore);
    expect(hub.projectStore.resolveReadApproval(sourceDir, "some-other-pairing")).toBeNull();

    // Persisted approved reference survives restart independent of later source edits.
    fs.writeFileSync(sourceFile, "RESTART_SOURCE_MUTATION", "utf8");
    const reloadedHub = createHub(stateDir);
    const reloadedRef = reloadedHub.projectStore.getPromptModule(refModule.id)!;
    expect(reloadedRef.sourceKind).toBe("file_reference");
    expect(reloadedRef.content).toContain("VERSION_THREE_SECRET");
    expect(reloadedRef.content).not.toContain("RESTART_SOURCE_MUTATION");
    expect(reloadedRef.source!.selectedPath).toBe(refModule.source!.selectedPath);

    // Revoke reference -> reference text gone from preview and real return; source grants still untouched.
    expect(hub.projectStore.deletePromptModule(refModule.id)).toBe(true);
    const pRevoked = hub.previewContext({ kind: "project", projectId: project.id });
    const rRevoked = await callTool(baseUrl, token, 4, "load_project_context", { project: project.id });
    expect(rRevoked.data.mergedText).toBe(pRevoked.mergedText);
    expect(rRevoked.data.mergedText).not.toContain("VERSION_THREE_SECRET");
    expect(rRevoked.data.mergedText).toContain("副本手工修改后的独立正文");
    expect(hub.projectStore.listDirectoryGrantsWithStatus()).toHaveLength(dirsBefore);
    expect(hub.projectStore.listProjectsWithStatus()).toHaveLength(projectsBefore);
  });

  it("文件丢失、命中红线、路径越界或链接改指时停止读取并告警，保留原获批正文且撤销后立即不发送", async () => {
    const stateDir = makeTempDir();
    const sourceDir = makeTempDir("gemini-link-src-a-");
    const targetDirB = makeTempDir("gemini-link-src-b-");
    fs.writeFileSync(path.join(sourceDir, "rules.md"), "# 目录A规范\nJUNCTION_A_CONTENT\n", "utf8");
    fs.writeFileSync(path.join(targetDirB, "rules.md"), "JUNCTION_B_UNREVIEWED_SECRET", "utf8");

    // Windows directory junction does not require admin privileges.
    const parentWithJunction = makeTempDir("gemini-junction-parent-");
    const junctionDir = path.join(parentWithJunction, "link-junction");
    fs.symlinkSync(sourceDir, junctionDir, "junction");
    const linkedFile = path.join(junctionDir, "rules.md");

    const hub = createHub(stateDir);
    await hub.probeRuntimeEnvironment();

    // Reject non-absolute paths and non-Markdown extensions at preview/import.
    expect(() => hub.projectStore.previewExternalSourceFile("relative/rules.md")).toThrow(/绝对路径/);
    const txtFile = path.join(sourceDir, "notes.txt");
    fs.writeFileSync(txtFile, "not markdown", "utf8");
    expect(() => hub.projectStore.previewExternalSourceFile(txtFile)).toThrow(/Markdown|\.md/);

    const pv = hub.projectStore.previewExternalSourceFile(linkedFile);
    const ref = hub.projectStore.importPromptModuleFromFile({
      sourcePath: linkedFile,
      expectedSha256: pv.sha256,
      expectedRealPath: pv.realPath,
      mode: "reference",
      title: "外部链接规范",
      scope: "global",
    });

    // Retarget the junction to directory B: must stop reading B's content, raise warning, keep approved v1.
    fs.unlinkSync(junctionDir);
    fs.symlinkSync(targetDirB, junctionDir, "junction");

    const inspectLink = hub.projectStore.inspectPromptModuleSource(ref.id);
    expect(inspectLink.status).toBe("link_changed");
    expect(JSON.stringify(inspectLink)).not.toContain("JUNCTION_B_UNREVIEWED_SECRET");
    const pLink = hub.previewContext({ kind: "global" });
    expect(pLink.warnings.some((w) => w.includes("外部链接规范") && /改指|链接|路径/.test(w))).toBe(true);
    expect(pLink.mergedText).toContain("JUNCTION_A_CONTENT");
    expect(pLink.mergedText).not.toContain("JUNCTION_B_UNREVIEWED_SECRET");

    // Missing file: delete target source B and point a new reference at a file then delete it.
    const missingSource = path.join(makeTempDir("gemini-missing-src-"), "m.md");
    fs.writeFileSync(missingSource, "MISSING_APPROVED_TEXT", "utf8");
    const pm = hub.projectStore.previewExternalSourceFile(missingSource);
    const refMissing = hub.projectStore.importPromptModuleFromFile({
      sourcePath: missingSource,
      expectedSha256: pm.sha256,
      expectedRealPath: pm.realPath,
      mode: "reference",
      title: "会丢失的引用",
      scope: "global",
    });
    fs.unlinkSync(missingSource);
    const inspectMissing = hub.projectStore.inspectPromptModuleSource(refMissing.id);
    expect(inspectMissing.status).toBe("missing");
    expect(hub.previewContext({ kind: "global" }).warnings.some((w) => w.includes("会丢失的引用"))).toBe(
      true
    );
    expect(hub.previewContext({ kind: "global" }).mergedText).toContain("MISSING_APPROVED_TEXT");

    // Redline boundary: initial approved content is benign; secret marker written after import.
    const redFile = path.join(targetDirB, "red.md");
    fs.writeFileSync(redFile, "REDLINE_APPROVED_BASE_TEXT", "utf8");
    const pr = hub.projectStore.previewExternalSourceFile(redFile);
    const refRed = hub.projectStore.importPromptModuleFromFile({
      sourcePath: redFile,
      expectedSha256: pr.sha256,
      expectedRealPath: pr.realPath,
      mode: "reference",
      title: "事后红线引用",
      scope: "global",
    });
    fs.writeFileSync(redFile, "CUSTOM_REDLINE_SECRET_CONTENT", "utf8");
    const parentTag = path.basename(targetDirB);
    hub.projectStore.setCustomRedlines([parentTag]);

    const readSpy = vi.spyOn(fs, "readFileSync");
    let inspectRed: ReturnType<typeof hub.projectStore.inspectPromptModuleSource>;
    let pRed: ReturnType<typeof hub.previewContext>;
    try {
      inspectRed = hub.projectStore.inspectPromptModuleSource(refRed.id);
      pRed = hub.previewContext({ kind: "global" });
    } finally {
      // Count reads of the redlined file before restoring the spy.
      var redReads = readSpy.mock.calls.filter((args) => {
        const target = String(args[0]);
        return target === redFile || target.toLowerCase() === redFile.toLowerCase();
      }).length;
      readSpy.mockRestore();
    }
    expect(redReads).toBe(0);
    expect(inspectRed.status).toBe("blocked");
    expect(JSON.stringify(inspectRed)).not.toContain("CUSTOM_REDLINE_SECRET_CONTENT");
    expect(pRed.warnings.some((w) => w.includes("事后红线引用") && /红线|拦截|越界/.test(w))).toBe(true);
    expect(pRed.mergedText).not.toContain("CUSTOM_REDLINE_SECRET_CONTENT");
    expect(pRed.mergedText).toContain("REDLINE_APPROVED_BASE_TEXT");

    // NUL binary content and oversized files refused without throwing at import of valid state.
    const binFile = path.join(sourceDir, "bin.md");
    fs.writeFileSync(binFile, Buffer.from([0x41, 0x00, 0x42]));
    expect(() => hub.projectStore.previewExternalSourceFile(binFile)).toThrow(/NUL|二进制/);
    const bigFile = path.join(sourceDir, "big.md");
    fs.writeFileSync(bigFile, "a".repeat(600 * 1024), "utf8");
    expect(() => hub.projectStore.previewExternalSourceFile(bigFile)).toThrow(/大小|上限/);

    // Revoke all three reference modules -> none of their approved text appears, and ordinary directory access unchanged.
    for (const id of [ref.id, refMissing.id, refRed.id]) {
      expect(hub.projectStore.deletePromptModule(id)).toBe(true);
    }
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const after = await callTool(baseUrl, token, 9, "load_project_context", {});
    expect(after.data.mergedText).not.toContain("JUNCTION_A_CONTENT");
    expect(after.data.mergedText).not.toContain("MISSING_APPROVED_TEXT");
    expect(hub.projectStore.listDirectoryGrantsWithStatus()).toHaveLength(0);
    expect(hub.projectStore.listProjectsWithStatus()).toHaveLength(0);
  });
});
