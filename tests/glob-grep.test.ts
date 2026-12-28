import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";
import { globFilesSafe, grepSearchSafe, matchGlobPattern } from "../src/core/tools.js";
import { HubService } from "../src/core/hub-service.js";
import { ProjectStore } from "../src/core/projects.js";

const RG_AVAILABLE = spawnSync("rg", ["--version"], { windowsHide: true }).status === 0;

interface ListedTool {
  name: string;
  annotations?: Record<string, unknown>;
  inputSchema: { properties?: Record<string, unknown>; required?: string[] };
}

class AllowForeverPrompter implements ApprovalPrompter {
  readonly calls: ApprovalPromptRequest[] = [];

  async ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    this.calls.push(request);
    return "allow_forever";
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

function postMcp(baseUrl: string, token: string, id: number, method: string, params?: Record<string, unknown>) {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

async function callTool(baseUrl: string, token: string, id: number, name: string, args: Record<string, unknown> = {}) {
  const res = await postMcp(baseUrl, token, id, "tools/call", { name, arguments: args });
  const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return { status: res.status, isError: Boolean(body.result.isError), data: JSON.parse(body.result.content[0].text) };
}

async function listTools(baseUrl: string, token: string): Promise<ListedTool[]> {
  const res = await postMcp(baseUrl, token, 1, "tools/list");
  const body = (await res.json()) as { result: { tools: ListedTool[] } };
  return body.result.tools;
}

/** Fixture tree shared by the dual-engine consistency tests. */
function makeSearchFixture(root: string): void {
  fs.mkdirSync(path.join(root, "src", "util"), { recursive: true });
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.mkdirSync(path.join(root, "vault"), { recursive: true });
  fs.mkdirSync(path.join(root, "blocked-dir"), { recursive: true });
  fs.mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "alpha.ts"), "export const Alpha = 1;\n// needle here\n", "utf8");
  fs.writeFileSync(path.join(root, "src", "util", "helper.ts"), "export function Help() {}\n", "utf8");
  fs.writeFileSync(path.join(root, "src", "beta.ts"), "const beta = NEEDLE;\nexport {};\n", "utf8");
  fs.writeFileSync(path.join(root, "docs", "readme.md"), "# Docs\nneedle in docs\n", "utf8");
  fs.writeFileSync(path.join(root, ".env"), "SECRET=needle\n", "utf8");
  fs.writeFileSync(path.join(root, "vault", "id_rsa"), "needle private key\n", "utf8");
  fs.writeFileSync(path.join(root, "blocked-dir", "secret.txt"), "needle blocked\n", "utf8");
  fs.writeFileSync(path.join(root, ".git", "hooks", "hook.txt"), "needle hook\n", "utf8");
  fs.writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "needle dep\n", "utf8");
}

describe("glob 与 grep_search 端到端契约", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-glob-grep-"));
    tempDirs.push(dir);
    return dir;
  }

  async function startHub(prompter: ApprovalPrompter) {
    const stateDir = makeTempDir();
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter,
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    // The fixture tree contains a redline directory exercised by several cases.
    hub.projectStore.setCustomRedlines(["blocked-dir"]);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    return { hub, baseUrl, token };
  }

  afterEach(async () => {
    for (const hub of hubs.splice(0)) {
      await hub.close();
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tools/list 以只读标注暴露 glob 与 grep_search，且不再提供 search_files", async () => {
    const { baseUrl, token } = await startHub(new AllowForeverPrompter());
    const tools = await listTools(baseUrl, token);
    const names = tools.map((tool) => tool.name);

    expect(names).toContain("glob");
    expect(names).toContain("grep_search");
    expect(names).not.toContain("search_files");
    expect(tools.find((tool) => tool.name === "glob")?.annotations).toEqual({ readOnlyHint: true });
    expect(tools.find((tool) => tool.name === "grep_search")?.annotations).toEqual({ readOnlyHint: true });

    const glob = tools.find((tool) => tool.name === "glob");
    expect(Object.keys(glob?.inputSchema.properties ?? {})).toEqual(["directory", "pattern", "maxResults"]);
    expect(glob?.inputSchema.required).toEqual(["directory", "pattern"]);

    const grep = tools.find((tool) => tool.name === "grep_search");
    expect(Object.keys(grep?.inputSchema.properties ?? {})).toEqual([
      "directory",
      "query",
      "isRegex",
      "caseSensitive",
      "glob",
      "maxMatches",
    ]);
    expect(grep?.inputSchema.required).toEqual(["directory", "query"]);
  });

  it("glob 按模式字典序返回结果、过滤敏感文件并标注条数截断原因", async () => {
    const projectDir = makeTempDir();
    makeSearchFixture(projectDir);
    for (let i = 1; i <= 12; i++) {
      fs.writeFileSync(path.join(projectDir, `gen-${String(i).padStart(2, "0")}.txt`), "data\n", "utf8");
    }
    const { baseUrl, token } = await startHub(new AllowForeverPrompter());

    const tsFiles = await callTool(baseUrl, token, 1, "glob", {
      directory: projectDir,
      pattern: "src/**/*.ts",
    });
    expect(tsFiles.data.status).toBe("ok");
    expect(tsFiles.data.files).toEqual(["src/alpha.ts", "src/beta.ts", "src/util/helper.ts"]);

    const topOnly = await callTool(baseUrl, token, 2, "glob", { directory: projectDir, pattern: "src/*" });
    expect(topOnly.data.files).toEqual(["src/alpha.ts", "src/beta.ts"]);

    const everything = await callTool(baseUrl, token, 3, "glob", { directory: projectDir, pattern: "**/*" });
    expect(everything.data.files).not.toContain(".env");
    expect(everything.data.files).not.toContain("vault/id_rsa");
    expect(everything.data.files).not.toContain("blocked-dir/secret.txt");
    expect(everything.data.filteredSensitive).toBeGreaterThan(0);
    const sorted = [...everything.data.files].sort();
    expect(everything.data.files).toEqual(sorted);

    const capped = await callTool(baseUrl, token, 4, "glob", {
      directory: projectDir,
      pattern: "gen-*.txt",
      maxResults: 5,
    });
    expect(capped.data.files.length).toBe(5);
    expect(capped.data.truncated).toBe(true);
    expect(capped.data.truncatedReason).toBe("count");
  });

  it("glob 拒绝包含 .. 、绝对路径或以 - 开头的注入型模式", async () => {
    const projectDir = makeTempDir();
    makeSearchFixture(projectDir);
    const { baseUrl, token } = await startHub(new AllowForeverPrompter());

    const traversal = await callTool(baseUrl, token, 1, "glob", {
      directory: projectDir,
      pattern: "../outside/*.ts",
    });
    expect(traversal.isError).toBe(true);
    expect(traversal.data.status).toBe("error");
    expect(traversal.data.reason).toContain("..");

    const absolute = await callTool(baseUrl, token, 2, "glob", {
      directory: projectDir,
      pattern: "/etc/passwd",
    });
    expect(absolute.isError).toBe(true);
    expect(absolute.data.reason).toContain("绝对路径");

    const driveAbsolute = await callTool(baseUrl, token, 3, "glob", {
      directory: projectDir,
      pattern: "C:/Windows/*",
    });
    expect(driveAbsolute.isError).toBe(true);

    const flagLike = await callTool(baseUrl, token, 4, "glob", { directory: projectDir, pattern: "-rf" });
    expect(flagLike.isError).toBe(true);
    expect(flagLike.data.reason).toContain("-");
  });

  it("grep_search 支持字面量、大小写开关、glob 过滤与正则，零命中正常返回", async () => {
    const projectDir = makeTempDir();
    makeSearchFixture(projectDir);
    const { baseUrl, token } = await startHub(new AllowForeverPrompter());

    const insensitive = await callTool(baseUrl, token, 1, "grep_search", {
      directory: projectDir,
      query: "needle",
    });
    expect(insensitive.data.status).toBe("ok");
    expect(insensitive.data.matches.length).toBe(3);
    const hitFiles = insensitive.data.matches.map((m: { file: string }) => m.file);
    expect(hitFiles).toContain("docs/readme.md");
    expect(hitFiles).toContain("src/alpha.ts");
    expect(hitFiles).toContain("src/beta.ts");
    // Sensitive and redline files never leak into results, whatever the engine.
    expect(hitFiles).not.toContain(".env");
    expect(hitFiles).not.toContain("vault/id_rsa");
    expect(hitFiles).not.toContain("blocked-dir/secret.txt");

    const caseSensitive = await callTool(baseUrl, token, 2, "grep_search", {
      directory: projectDir,
      query: "needle",
      caseSensitive: true,
    });
    expect(caseSensitive.data.matches.length).toBe(2);
    expect(caseSensitive.data.matches.map((m: { file: string }) => m.file)).not.toContain("src/beta.ts");

    const upperCase = await callTool(baseUrl, token, 3, "grep_search", {
      directory: projectDir,
      query: "NEEDLE",
      caseSensitive: true,
    });
    expect(upperCase.data.matches.length).toBe(1);

    const mdOnly = await callTool(baseUrl, token, 4, "grep_search", {
      directory: projectDir,
      query: "needle",
      glob: "*.md",
    });
    expect(mdOnly.data.matches.map((m: { file: string }) => m.file)).toEqual(["docs/readme.md"]);

    const regex = await callTool(baseUrl, token, 5, "grep_search", {
      directory: projectDir,
      query: "needl[a-z]+ in",
      isRegex: true,
      caseSensitive: true,
    });
    expect(regex.data.matches.map((m: { file: string }) => m.file)).toEqual(["docs/readme.md"]);

    const zeroHits = await callTool(baseUrl, token, 6, "grep_search", {
      directory: projectDir,
      query: "zzz-no-such-string",
    });
    expect(zeroHits.isError).toBe(false);
    expect(zeroHits.data.matches).toEqual([]);
  });

  it("grep_search 对非法正则与非法 glob 过滤给出明确错误", async () => {
    const projectDir = makeTempDir();
    makeSearchFixture(projectDir);
    const { baseUrl, token } = await startHub(new AllowForeverPrompter());

    const badRegex = await callTool(baseUrl, token, 1, "grep_search", {
      directory: projectDir,
      query: "([",
      isRegex: true,
    });
    expect(badRegex.isError).toBe(true);
    expect(badRegex.data.reason).toContain("正则表达式无效");

    const badGlob = await callTool(baseUrl, token, 2, "grep_search", {
      directory: projectDir,
      query: "needle",
      glob: "../escape/*",
    });
    expect(badGlob.isError).toBe(true);
    expect(badGlob.data.status).toBe("error");
  });

  it("grep_search 在大量命中时达到上限即截断，不再因缓冲区溢出静默降级", async () => {
    const projectDir = makeTempDir();
    // ~20k matches produce multiple MiB of rg --json output, far beyond the old 2 MiB maxBuffer.
    const lines = Array.from({ length: 20_000 }, (_, i) => `needle line ${i}`);
    fs.writeFileSync(path.join(projectDir, "big.txt"), `${lines.join("\n")}\n`, "utf8");
    fs.writeFileSync(path.join(projectDir, "small.txt"), "needle tail\n", "utf8");
    const { baseUrl, token } = await startHub(new AllowForeverPrompter());

    const res = await callTool(baseUrl, token, 1, "grep_search", {
      directory: projectDir,
      query: "needle",
      maxMatches: 5,
    });
    expect(res.data.status).toBe("ok");
    expect(["ripgrep", "node"]).toContain(res.data.engine);
    if (RG_AVAILABLE) expect(res.data.engine).toBe("ripgrep");
    expect(res.data.matches.length).toBe(5);
    expect(res.data.truncated).toBe(true);
    expect(res.data.truncatedReason).toBe("count");
  });

  it("活动流水提取 glob 的 files 计数与 grep_search 的命中指标", async () => {
    const projectDir = makeTempDir();
    makeSearchFixture(projectDir);
    const { hub, baseUrl, token } = await startHub(new AllowForeverPrompter());

    await callTool(baseUrl, token, 1, "glob", { directory: projectDir, pattern: "src/**/*.ts" });
    await callTool(baseUrl, token, 2, "grep_search", { directory: projectDir, query: "needle" });

    const activities = hub.getSnapshot(false).activities;
    const globEntry = activities.find((entry) => entry.tool === "glob");
    const grepEntry = activities.find((entry) => entry.tool === "grep_search");
    expect(globEntry?.metrics?.files).toBe(3);
    expect(grepEntry?.metrics?.matches).toBe(3);
  });
});

describe("glob/grep 双引擎一致性（ripgrep 对照纯 Node 降级）", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-search-engines-"));
    tempDirs.push(dir);
    return dir;
  }

  function makeStore(stateDir: string): ProjectStore {
    const store = new ProjectStore(stateDir);
    store.setCustomRedlines(["blocked-dir"]);
    return store;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matchGlobPattern 支持 *、**、? 与 {a,b}，对齐 rg 的 basename 语义", () => {
    expect(matchGlobPattern("*.ts", "a.ts")).toBe(true);
    // Slashless patterns match the basename at any depth, like ripgrep --glob.
    expect(matchGlobPattern("*.ts", "a/b.ts")).toBe(true);
    expect(matchGlobPattern("**/*.ts", "a/b/c.ts")).toBe(true);
    expect(matchGlobPattern("**/*.ts", "c.ts")).toBe(true);
    expect(matchGlobPattern("src/**/x?.ts", "src/a/b/x1.ts")).toBe(true);
    expect(matchGlobPattern("src/**/x?.ts", "src/a/b/xy.ts")).toBe(true);
    expect(matchGlobPattern("src/**/x?.ts", "src/a/b/xyz.ts")).toBe(false);
    expect(matchGlobPattern("*.{ts,md}", "a.md")).toBe(true);
    expect(matchGlobPattern("*.{ts,md}", "a.txt")).toBe(false);
    expect(matchGlobPattern("src/**", "src/a/b/c.ts")).toBe(true);
    expect(matchGlobPattern("docs/*", "docs/readme.md")).toBe(true);
    expect(matchGlobPattern("docs/*", "docs/sub/readme.md")).toBe(false);
  });

  it("glob 双引擎返回一致结果并过滤敏感、红线与符号链接", async () => {
    const root = makeTempDir();
    makeSearchFixture(root);
    const store = makeStore(makeTempDir());

    let symlinkSkipped = false;
    try {
      fs.symlinkSync(path.join(root, "src", "alpha.ts"), path.join(root, "linked.ts"), "file");
      symlinkSkipped = true;
    } catch {
      // No symlink privilege on this machine: the skip assertion is covered by code review.
    }

    const rgResult = await globFilesSafe(root, store, { pattern: "**/*", forceEngine: "ripgrep" });
    const nodeResult = await globFilesSafe(root, store, { pattern: "**/*", forceEngine: "node" });

    expect(rgResult.engine).toBe(RG_AVAILABLE ? "ripgrep" : "node");
    expect(nodeResult.engine).toBe("node");
    expect(rgResult.files).toEqual(nodeResult.files);
    expect(rgResult.files).not.toContain(".env");
    expect(rgResult.files).not.toContain("vault/id_rsa");
    expect(rgResult.files).not.toContain("blocked-dir/secret.txt");
    expect(rgResult.files).not.toContain(".git/hooks/hook.txt");
    expect(rgResult.files).not.toContain("node_modules/pkg/index.js");
    if (symlinkSkipped) {
      expect(rgResult.files).not.toContain("linked.ts");
      expect(nodeResult.files).not.toContain("linked.ts");
    }

    const tsRg = await globFilesSafe(root, store, { pattern: "src/**/*.ts", forceEngine: "ripgrep" });
    const tsNode = await globFilesSafe(root, store, { pattern: "src/**/*.ts", forceEngine: "node" });
    expect(tsRg.files).toEqual(tsNode.files);
    expect(tsRg.files).toEqual(["src/alpha.ts", "src/beta.ts", "src/util/helper.ts"]);
  });

  it("grep_search 双引擎在字面量、大小写、正则与 glob 过滤上语义一致", async () => {
    const root = makeTempDir();
    makeSearchFixture(root);
    const store = makeStore(makeTempDir());

    // Full-result cases: both engines must return byte-identical payloads.
    const cases: Array<{ name: string; opts: Parameters<typeof grepSearchSafe>[2] }> = [
      { name: "字面量（默认忽略大小写）", opts: { query: "needle" } },
      { name: "字面量（区分大小写）", opts: { query: "needle", caseSensitive: true } },
      { name: "字面量（大写查询）", opts: { query: "NEEDLE", caseSensitive: true } },
      { name: "正则", opts: { query: "needl[a-z]+", isRegex: true, caseSensitive: true } },
      { name: "glob 文件过滤", opts: { query: "needle", glob: "*.md" } },
      { name: "强制排除目录", opts: { query: "needle", maxMatches: 10 } },
    ];

    for (const testCase of cases) {
      const rgResult = await grepSearchSafe(root, store, { ...testCase.opts, forceEngine: "ripgrep" });
      const nodeResult = await grepSearchSafe(root, store, { ...testCase.opts, forceEngine: "node" });
      expect(rgResult.engine).toBe(RG_AVAILABLE ? "ripgrep" : "node");
      expect(nodeResult.engine).toBe("node");
      expect(rgResult.matches, testCase.name).toEqual(nodeResult.matches);
      expect(rgResult.truncated, testCase.name).toBe(nodeResult.truncated);
    }

    // Truncated cases: each engine kills/clamps at the cap in its own encounter order,
    // so the surviving subset may differ; both must respect the cap and stay inside
    // the deterministic full result set.
    const full = await grepSearchSafe(root, store, { query: "needle", maxMatches: 10, forceEngine: "node" });
    for (const engine of ["ripgrep", "node"] as const) {
      const capped = await grepSearchSafe(root, store, { query: "needle", maxMatches: 2, forceEngine: engine });
      expect(capped.truncated, engine).toBe(true);
      expect(capped.matches.length, engine).toBe(2);
      for (const match of capped.matches) {
        expect(
          full.matches.some((m) => m.file === match.file && m.line === match.line && m.text === match.text),
          `${engine}: ${match.file}:${match.line}`
        ).toBe(true);
      }
    }
  });

  it("grep_search 双引擎遵守每文件命中上限与敏感文件过滤", async () => {
    const root = makeTempDir();
    const store = makeStore(makeTempDir());
    const manyLines = Array.from({ length: 30 }, () => "needle repeated").join("\n");
    fs.writeFileSync(path.join(root, "many.ts"), `${manyLines}\n`, "utf8");
    fs.writeFileSync(path.join(root, ".env"), "needle=secret\n", "utf8");
    fs.writeFileSync(path.join(root, "id_rsa"), "needle key material\n", "utf8");

    const rgResult = await grepSearchSafe(root, store, { query: "needle", forceEngine: "ripgrep" });
    const nodeResult = await grepSearchSafe(root, store, { query: "needle", forceEngine: "node" });

    expect(rgResult.matches.length).toBe(20); // per-file cap, same as rg --max-count 20
    expect(nodeResult.matches.length).toBe(20);
    expect(rgResult.matches).toEqual(nodeResult.matches);
    expect(rgResult.matches.every((m) => m.file === "many.ts")).toBe(true);
  });
});
