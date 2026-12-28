import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";

interface ListedTool {
  name: string;
  annotations?: Record<string, unknown>;
  inputSchema: { properties?: Record<string, unknown>; required?: string[] };
}

/**
 * Scripted approval window: every call consumes the next decision in order,
 * or hands the request to a callback that resolves it later.
 */
class ScriptedPrompter implements ApprovalPrompter {
  readonly calls: ApprovalPromptRequest[] = [];

  constructor(
    private readonly script: Array<
      ApprovalDecision | ((request: ApprovalPromptRequest) => Promise<ApprovalDecision>)
    > = []
  ) {}

  async ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    this.calls.push(request);
    const next = this.script.shift();
    return typeof next === "function" ? next(request) : Promise.resolve(next ?? "deny");
  }
}

/** Approvals still waiting for the test to decide, so a failing test cannot leave a request hanging. */
const heldApprovals = new Set<(decision: ApprovalDecision) => void>();

/** An approval the test resolves by hand, holding a request inside its approval wait. */
function heldApproval(): { decision: Promise<ApprovalDecision>; decide: (decision: ApprovalDecision) => void } {
  let decide!: (decision: ApprovalDecision) => void;
  const decision = new Promise<ApprovalDecision>((resolve) => {
    decide = resolve;
  });
  const release = (choice: ApprovalDecision) => {
    heldApprovals.delete(release);
    decide(choice);
  };
  heldApprovals.add(release);
  return { decision, decide: release };
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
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

function postMcp(
  baseUrl: string,
  token: string,
  id: number,
  method: string,
  params?: Record<string, unknown>,
  signal?: AbortSignal
) {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    signal,
  });
}

async function callTool(
  baseUrl: string,
  token: string,
  id: number,
  name: string,
  args: Record<string, unknown> = {}
) {
  const res = await postMcp(baseUrl, token, id, "tools/call", { name, arguments: args });
  const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return { status: res.status, isError: Boolean(body.result.isError), data: JSON.parse(body.result.content[0].text) };
}

async function listTools(baseUrl: string, token: string): Promise<ListedTool[]> {
  const res = await postMcp(baseUrl, token, 1, "tools/list");
  const body = (await res.json()) as { result: { tools: ListedTool[] } };
  return body.result.tools;
}

describe("文件写入与局部编辑工具", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-write-edit-"));
    tempDirs.push(dir);
    return dir;
  }

  async function startHub(prompter: ApprovalPrompter, logEvents?: string[]) {
    const stateDir = makeTempDir();
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      systemLocale: "zh-CN",
      prompter,
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log: logEvents ? (event) => void logEvents.push(event) : () => undefined,
    });
    hubs.push(hub);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    return { hub, baseUrl, token };
  }

  afterEach(async () => {
    for (const release of heldApprovals) release("deny");
    for (const hub of hubs.splice(0)) {
      await hub.close();
    }
    for (let attempt = 0; tempDirs.length > 0; attempt++) {
      for (const dir of tempDirs) {
        // Scanners may still hold a just-written file for a moment after a test ends.
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          tempDirs.splice(tempDirs.indexOf(dir), 1);
        } catch (err) {
          if (attempt >= 20) throw err;
        }
      }
      if (tempDirs.length > 0) await new Promise((resolve) => setTimeout(resolve, 50));
    }
  });

  it("tools/list exposes write_file and edit_file as separate write tools without a mode parameter", async () => {
    const { baseUrl, token } = await startHub(new ScriptedPrompter());

    const tools = await listTools(baseUrl, token);
    const write = tools.find((tool) => tool.name === "write_file");
    const edit = tools.find((tool) => tool.name === "edit_file");

    expect(tools.map((tool) => tool.name)).toEqual([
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
    expect(write?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(edit?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(Object.keys(write?.inputSchema.properties ?? {})).toEqual(["file", "content", "expectedSha256"]);
    expect(write?.inputSchema.required).toEqual(["file", "content"]);
    expect(Object.keys(edit?.inputSchema.properties ?? {})).toEqual([
      "file",
      "oldString",
      "newString",
      "replaceAll",
      "expectedSha256",
    ]);
    expect(edit?.inputSchema.required).toEqual(["file", "oldString", "newString"]);
  });

  it("write_file creates a new file after one approval and overwrites it on a later call", async () => {
    const projectDir = makeTempDir();
    const prompter = new ScriptedPrompter(["allow_once", "allow_once"]);
    const { baseUrl, token } = await startHub(prompter);
    const target = path.join(projectDir, "notes.txt");

    const created = await callTool(baseUrl, token, 1, "write_file", {
      file: target,
      content: "line1\nline2\n",
    });
    expect(created.data.status).toBe("ok");
    expect(created.data.approval).toBe("allow_once");
    expect(fs.readFileSync(target, "utf8")).toBe("line1\nline2\n");
    expect(prompter.calls[0].actionLabel).toContain("新建");
    expect(prompter.calls[0].diffPreview).toContain("+ line1");

    const overwritten = await callTool(baseUrl, token, 2, "write_file", {
      file: target,
      content: "rewritten\n",
    });
    expect(overwritten.data.status).toBe("ok");
    expect(fs.readFileSync(target, "utf8")).toBe("rewritten\n");
    expect(prompter.calls[1].actionLabel).toContain("覆盖");
    expect(prompter.calls[1].diffPreview).toContain("- line1");
    expect(fs.readdirSync(projectDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("edit_file replaces one exact match and leaves the rest of the file untouched", async () => {
    const projectDir = makeTempDir();
    const file = path.join(projectDir, "demo.ts");
    fs.writeFileSync(file, "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n", "utf8");
    const prompter = new ScriptedPrompter(["allow_once"]);
    const { baseUrl, token } = await startHub(prompter);

    const edited = await callTool(baseUrl, token, 1, "edit_file", {
      file,
      oldString: "export const b = 2;",
      newString: "export const b = 20;",
    });

    expect(edited.data.status).toBe("ok");
    expect(fs.readFileSync(file, "utf8")).toBe(
      "export const a = 1;\nexport const b = 20;\nexport const c = 3;\n"
    );
    expect(prompter.calls[0].operationType).toBe("write");
    expect(prompter.calls[0].actionLabel).toContain("修改");
    expect(prompter.calls[0].diffPreview).toContain("- export const b = 2;");
    expect(prompter.calls[0].diffPreview).toContain("+ export const b = 20;");
  });

  it("write_file lists the missing parent directories in the approval and creates them with the file once approved", async () => {
    const projectDir = makeTempDir();
    const prompter = new ScriptedPrompter(["allow_once"]);
    const { baseUrl, token } = await startHub(prompter);
    const target = path.join(projectDir, "docs", "guides", "setup", "new.md");

    const result = await callTool(baseUrl, token, 1, "write_file", { file: target, content: "# Guide\n" });

    expect(result.data.status).toBe("ok");
    expect(fs.readFileSync(target, "utf8")).toBe("# Guide\n");
    const detail = prompter.calls[0].detail;
    expect(detail).toContain("将自动新建 3 个目录");
    for (const dir of ["docs", "docs/guides", "docs/guides/setup"]) {
      expect(detail).toContain(path.join(projectDir, ...dir.split("/")));
    }
  });

  it.each(["deny", "timeout"] as const)(
    "write_file leaves no new directories or temp files behind when the approval ends with %s",
    async (decision) => {
      const projectDir = makeTempDir();
      fs.writeFileSync(path.join(projectDir, "keep.txt"), "keep\n", "utf8");
      const prompter = new ScriptedPrompter([decision]);
      const { baseUrl, token } = await startHub(prompter);
      const target = path.join(projectDir, "docs", "guides", "new.md");

      const result = await callTool(baseUrl, token, 1, "write_file", { file: target, content: "x\n" });

      expect(result.data.status).toBe("denied");
      expect(result.data.reason).toBe(decision);
      expect(fs.readdirSync(projectDir)).toEqual(["keep.txt"]);
      expect(fs.readFileSync(path.join(projectDir, "keep.txt"), "utf8")).toBe("keep\n");
    }
  );

  it("write_file refuses a path whose ancestor is a regular file before any approval appears", async () => {
    const projectDir = makeTempDir();
    fs.writeFileSync(path.join(projectDir, "blocker.txt"), "blocker\n", "utf8");
    const prompter = new ScriptedPrompter(["allow_once"]);
    const { baseUrl, token } = await startHub(prompter);

    const result = await callTool(baseUrl, token, 1, "write_file", {
      file: path.join(projectDir, "blocker.txt", "sub", "new.md"),
      content: "x\n",
    });

    expect(result.data.status).toBe("error");
    expect(result.data.reason).toContain("blocker.txt");
    expect(prompter.calls).toEqual([]);
    expect(fs.readdirSync(projectDir)).toEqual(["blocker.txt"]);
    expect(fs.readFileSync(path.join(projectDir, "blocker.txt"), "utf8")).toBe("blocker\n");
  });

  it("a project or path that may not be written is rejected before the target is probed", async () => {
    const projectDir = makeTempDir();
    fs.writeFileSync(path.join(projectDir, "blocker.txt"), "blocker\n", "utf8");
    const prompter = new ScriptedPrompter(["allow_once"]);
    const { hub, baseUrl, token } = await startHub(prompter);
    const project = hub.projectStore.addProject(projectDir);
    hub.projectStore.updateProject(project.id, { writeMode: "deny" });
    // Both targets sit under a regular file, so probing the disk would fail before the policy check.
    const deniedByPolicy = path.join(projectDir, "blocker.txt", "sub", "new.md");
    const deniedByRedline = path.join(projectDir, "secret-area", "blocker.txt", "new.md");
    hub.projectStore.setCustomRedlines(["secret-area"]);

    const byPolicy = await callTool(baseUrl, token, 1, "write_file", { file: deniedByPolicy, content: "x\n" });
    const byRedline = await callTool(baseUrl, token, 2, "write_file", { file: deniedByRedline, content: "x\n" });
    const editInDeniedProject = await callTool(baseUrl, token, 3, "edit_file", {
      file: path.join(projectDir, "missing.txt"),
      oldString: "a",
      newString: "b",
    });

    expect(byPolicy.data.status).toBe("blocked");
    expect(byPolicy.data.reason).toContain("禁止写入");
    expect(byPolicy.data.reason).not.toContain("同名");
    expect(byRedline.data.status).toBe("blocked");
    expect(byRedline.data.reason).toContain("自定义敏感屏蔽规则");
    expect(byRedline.data.reason).not.toContain("同名");
    expect(editInDeniedProject.data.status).toBe("blocked");
    expect(editInDeniedProject.data.reason).toContain("禁止写入");
    expect(prompter.calls).toEqual([]);
    expect(fs.readdirSync(projectDir)).toEqual(["blocker.txt"]);
  });

  function linkDirectory(target: string, linkPath: string): void {
    fs.symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
  }

  it.each([
    ["existing", true],
    ["still missing", false],
  ] as const)(
    "aborts the write when a parent directory that was %s turns into a junction during the approval",
    async (_state, createParent) => {
      const projectDir = makeTempDir();
      const outsideDir = makeTempDir();
      const parentDir = path.join(projectDir, "docs");
      if (createParent) fs.mkdirSync(parentDir);
      const approval = heldApproval();
      const prompter = new ScriptedPrompter([() => approval.decision]);
      const { hub, baseUrl, token } = await startHub(prompter);

      const pending = callTool(baseUrl, token, 1, "write_file", {
        file: path.join(parentDir, "new.md"),
        content: "payload\n",
      });
      await waitFor(() => prompter.calls.length === 1, "the approval window");
      // While the approval is pending the parent path now leads somewhere else entirely.
      if (createParent) fs.rmdirSync(parentDir);
      linkDirectory(outsideDir, parentDir);
      approval.decide("allow_once");
      const result = await pending;

      expect(result.data.status).toBe("error");
      expect(result.data.reason).toContain("等待确认期间");
      expect(fs.readdirSync(outsideDir)).toEqual([]);
      const entry = hub.projectStore.getActivityLog()[0];
      expect(entry.tool).toBe("write_file");
      expect(entry.status).toBe("error");
      expect(entry.summary).toContain("等待确认期间");
    }
  );

  it("a target file changed on disk during the approval is left exactly as the external edit left it", async () => {
    const projectDir = makeTempDir();
    const file = path.join(projectDir, "notes.txt");
    fs.writeFileSync(file, "v1\n", "utf8");
    const approval = heldApproval();
    const prompter = new ScriptedPrompter([() => approval.decision]);
    const { baseUrl, token } = await startHub(prompter);

    const pending = callTool(baseUrl, token, 1, "edit_file", {
      file,
      oldString: "v1",
      newString: "v1-edited",
    });
    await waitFor(() => prompter.calls.length === 1, "the approval window");
    fs.writeFileSync(file, "external edit\n", "utf8");
    approval.decide("allow_once");
    const result = await pending;

    expect(result.data.status).toBe("error");
    expect(result.data.reason).toContain("外部修改");
    expect(fs.readFileSync(file, "utf8")).toBe("external edit\n");
    expect(fs.readdirSync(projectDir)).toEqual(["notes.txt"]);
  });

  it.runIf(process.platform === "win32")(
    "a rename that keeps failing because another program holds the file leaves no temp file behind",
    { timeout: 30_000 },
    async () => {
      const projectDir = makeTempDir();
      const file = path.join(projectDir, "held.txt");
      fs.writeFileSync(file, "original\n", "utf8");
      const approval = heldApproval();
      const prompter = new ScriptedPrompter([() => approval.decision]);
      const { baseUrl, token } = await startHub(prompter);

      const pending = callTool(baseUrl, token, 1, "write_file", { file, content: "replacement\n" });
      await waitFor(() => prompter.calls.length === 1, "the approval window");
      // FileShare.Read lets the hub read the file but denies the delete access a rename needs.
      const holder = spawn("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$ErrorActionPreference = 'Stop'; ` +
          `$fs = [System.IO.File]::Open('${file.replace(/'/g, "''")}', 'Open', 'ReadWrite', 'Read'); ` +
          `[Console]::Out.WriteLine('locked'); Start-Sleep -Seconds 8; $fs.Close()`,
      ]);
      let holderOutput = "";
      holder.stdout.on("data", (chunk: Buffer) => {
        holderOutput += chunk.toString("utf8");
      });
      try {
        await waitFor(() => holderOutput.includes("locked"), "the file to be held");
        approval.decide("allow_once");
        const result = await pending;

        expect(result.data.status).toBe("error");
        expect(fs.readFileSync(file, "utf8")).toBe("original\n");
        expect(fs.readdirSync(projectDir)).toEqual(["held.txt"]);
      } finally {
        // The held file is only released once the holder process is really gone.
        holder.kill();
        await new Promise((resolve) => holder.once("exit", resolve));
      }
    }
  );

  it("the 30-minute write grant covers only the target's own directory when no project card exists", async () => {
    const projectDir = makeTempDir();
    const prompter = new ScriptedPrompter(["allow_write_30m", "deny"]);
    const { baseUrl, token } = await startHub(prompter);
    const grantedDir = path.join(projectDir, "pkg", "deep");

    const granted = await callTool(baseUrl, token, 1, "write_file", {
      file: path.join(grantedDir, "first.md"),
      content: "first\n",
    });
    const aboveAnchor = await callTool(baseUrl, token, 2, "write_file", {
      file: path.join(projectDir, "pkg", "sibling.md"),
      content: "sibling\n",
    });
    const insideAnchor = await callTool(baseUrl, token, 3, "write_file", {
      file: path.join(grantedDir, "nested", "later.md"),
      content: "later\n",
    });

    expect(granted.data.approval).toBe("allow_write_30m");
    // pkg is an ancestor of the granted directory, so it is not covered.
    expect(aboveAnchor.data.status).toBe("denied");
    expect(fs.existsSync(path.join(projectDir, "pkg", "sibling.md"))).toBe(false);
    expect(insideAnchor.data.approval).toBe("write_30m_cached");
    expect(fs.readFileSync(path.join(grantedDir, "nested", "later.md"), "utf8")).toBe("later\n");
    expect(prompter.calls.length).toBe(2);
  });

  it("the 30-minute write grant is not issued when the approved write fails", async () => {
    const projectDir = makeTempDir();
    const target = path.join(projectDir, "notes.txt");
    fs.writeFileSync(target, "v1\n", "utf8");
    const approval = heldApproval();
    const prompter = new ScriptedPrompter([() => approval.decision, "deny"]);
    const { baseUrl, token } = await startHub(prompter);

    const pending = callTool(baseUrl, token, 1, "write_file", { file: target, content: "v2\n" });
    await waitFor(() => prompter.calls.length === 1, "the approval window");
    fs.writeFileSync(target, "changed elsewhere\n", "utf8");
    approval.decide("allow_write_30m");
    const failed = await pending;
    const next = await callTool(baseUrl, token, 2, "write_file", {
      file: path.join(projectDir, "other.txt"),
      content: "other\n",
    });

    expect(failed.data.status).toBe("error");
    expect(fs.readFileSync(target, "utf8")).toBe("changed elsewhere\n");
    // Nothing landed for the first write, so the second one still has to ask.
    expect(next.data.status).toBe("denied");
    expect(prompter.calls.length).toBe(2);
  });

  const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

  it("edit_file keeps the UTF-8 BOM and CRLF line endings of the file it edits", async () => {
    const projectDir = makeTempDir();
    const file = path.join(projectDir, "windows.txt");
    fs.writeFileSync(file, Buffer.concat([UTF8_BOM, Buffer.from("first\r\nsecond\r\nthird\r\n", "utf8")]));
    const prompter = new ScriptedPrompter(["allow_once", "allow_once"]);
    const { baseUrl, token } = await startHub(prompter);

    const midFile = await callTool(baseUrl, token, 1, "edit_file", {
      file,
      oldString: "second",
      newString: "SECOND\nEXTRA",
    });
    // Keep accepting a BOM copied from an external editor or a legacy read_file response.
    const atStart = await callTool(baseUrl, token, 2, "edit_file", {
      file,
      oldString: "\uFEFFfirst",
      newString: "FIRST",
    });

    expect(midFile.data.status).toBe("ok");
    expect(atStart.data.status).toBe("ok");
    const after = fs.readFileSync(file);
    expect(after.subarray(0, 3).equals(UTF8_BOM)).toBe(true);
    expect(after.subarray(3).toString("utf8")).toBe("FIRST\r\nSECOND\r\nEXTRA\r\nthird\r\n");
  });

  it("edit_file falls back to matching without trailing whitespace when that match is unique", async () => {
    const projectDir = makeTempDir();
    const file = path.join(projectDir, "loose.txt");
    fs.writeFileSync(file, ["const a = 1;   ", "const target = 2;  ", "const b = 3;\t", ""].join("\n"), "utf8");
    const prompter = new ScriptedPrompter(["allow_once"]);
    const { baseUrl, token } = await startHub(prompter);

    const edited = await callTool(baseUrl, token, 1, "edit_file", {
      file,
      oldString: "const target = 2;\nconst b = 3;",
      newString: "const target = 20;\nconst b = 3;",
    });

    expect(edited.data.status).toBe("ok");
    expect(edited.data.matchMode).toBe("trailing-whitespace");
    expect(edited.data.replacedCount).toBe(1);
    // The first line is not part of the edit and keeps its trailing spaces; so does the tab after the match.
    expect(fs.readFileSync(file, "utf8")).toBe(
      ["const a = 1;   ", "const target = 20;", "const b = 3;\t", ""].join("\n")
    );
  });

  it("edit_file reports an exact multi-line match and leaves every other line byte-identical", async () => {
    const projectDir = makeTempDir();
    const file = path.join(projectDir, "mixed.txt");
    // Deliberately mixed endings: only the replaced text follows the dominant CRLF style.
    const original = "keep  \tone\r\nremove me\nkeep two  \r\n";
    fs.writeFileSync(file, original, "utf8");
    const prompter = new ScriptedPrompter(["allow_once"]);
    const { baseUrl, token } = await startHub(prompter);

    const edited = await callTool(baseUrl, token, 1, "edit_file", {
      file,
      oldString: "remove me",
      newString: "added a\nadded b",
    });

    expect(edited.data.status).toBe("ok");
    expect(edited.data.matchMode).toBe("exact");
    expect(fs.readFileSync(file, "utf8")).toBe("keep  \tone\r\nadded a\r\nadded b\nkeep two  \r\n");
  });

  it("edit_file rejects ambiguous trailing-whitespace matches before any approval appears", async () => {
    const projectDir = makeTempDir();
    const file = path.join(projectDir, "twice.txt");
    fs.writeFileSync(file, "call()  \nmiddle\ncall()\t\n", "utf8");
    const prompter = new ScriptedPrompter(["allow_once"]);
    const { baseUrl, token } = await startHub(prompter);

    const result = await callTool(baseUrl, token, 1, "edit_file", {
      file,
      oldString: "call()\n",
      newString: "call(1)\n",
    });

    expect(result.data.status).toBe("error");
    expect(result.data.reason).toContain("多处");
    expect(prompter.calls).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).toBe("call()  \nmiddle\ncall()\t\n");
  });

  it.each([
    ["identical strings", "second", "second"],
    ["a newString that only restates the original bytes", "\uFEFFfirst", "first"],
  ])("edit_file rejects %s before any approval appears", async (_case, oldString, newString) => {
    const projectDir = makeTempDir();
    const file = path.join(projectDir, "noop.txt");
    fs.writeFileSync(file, Buffer.concat([UTF8_BOM, Buffer.from("first\r\nsecond\r\n", "utf8")]));
    const prompter = new ScriptedPrompter(["allow_once"]);
    const { baseUrl, token } = await startHub(prompter);

    const result = await callTool(baseUrl, token, 1, "edit_file", { file, oldString, newString });

    expect(result.data.status).toBe("error");
    expect(result.data.reason).toContain("未产生任何修改");
    expect(prompter.calls).toEqual([]);
    expect(fs.readFileSync(file).equals(Buffer.concat([UTF8_BOM, Buffer.from("first\r\nsecond\r\n", "utf8")]))).toBe(true);
  });

  function settleAfter(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  it("edits to the same file run one after another while edits to other files do not wait", async () => {
    const projectDir = makeTempDir();
    const file = path.join(projectDir, "shared.txt");
    const otherFile = path.join(projectDir, "other.txt");
    fs.writeFileSync(file, "alpha\nbeta\n", "utf8");
    fs.writeFileSync(otherFile, "gamma\n", "utf8");
    const first = heldApproval();
    const prompter = new ScriptedPrompter([() => first.decision, "allow_once", "allow_once"]);
    const { baseUrl, token } = await startHub(prompter);

    const editAlpha = callTool(baseUrl, token, 1, "edit_file", { file, oldString: "alpha", newString: "ALPHA" });
    await waitFor(() => prompter.calls.length === 1, "the first approval");
    const editBeta = callTool(baseUrl, token, 2, "edit_file", { file, oldString: "beta", newString: "BETA" });
    const editGamma = callTool(baseUrl, token, 3, "edit_file", { file: otherFile, oldString: "gamma", newString: "GAMMA" });
    await waitFor(() => prompter.calls.length === 2, "the approval for the other file");
    await settleAfter(150);
    // The same-file edit is still queued behind the first one; the other file went straight through.
    expect(prompter.calls.map((call) => call.targetPath)).toEqual([file, otherFile]);
    expect(fs.readFileSync(file, "utf8")).toBe("alpha\nbeta\n");

    first.decide("allow_once");
    const [alpha, beta, gamma] = await Promise.all([editAlpha, editBeta, editGamma]);

    expect([alpha.data.status, beta.data.status, gamma.data.status]).toEqual(["ok", "ok", "ok"]);
    // Both edits landed because the second one was prepared against the first one's result.
    expect(fs.readFileSync(file, "utf8")).toBe("ALPHA\nBETA\n");
    expect(fs.readFileSync(otherFile, "utf8")).toBe("GAMMA\n");
    expect(prompter.calls.length).toBe(3);
  });

  it("a request aborted while queued for the same file never prompts or writes", async () => {
    const projectDir = makeTempDir();
    const file = path.join(projectDir, "shared.txt");
    fs.writeFileSync(file, "alpha\nbeta\n", "utf8");
    const first = heldApproval();
    const prompter = new ScriptedPrompter([() => first.decision, "allow_once"]);
    const logEvents: string[] = [];
    const { baseUrl, token } = await startHub(prompter, logEvents);

    const editAlpha = callTool(baseUrl, token, 1, "edit_file", { file, oldString: "alpha", newString: "ALPHA" });
    await waitFor(() => prompter.calls.length === 1, "the first approval");
    const controller = new AbortController();
    const queued = postMcp(
      baseUrl,
      token,
      2,
      "tools/call",
      { name: "edit_file", arguments: { file, oldString: "beta", newString: "BETA" } },
      controller.signal
    );
    await settleAfter(150);
    controller.abort();
    await expect(queued).rejects.toThrow();
    // Only now does the hub know the caller is gone; until then the race with the first approval is real.
    await waitFor(() => logEvents.includes("mcp.http.client_disconnected"), "the hub to notice the disconnect");
    first.decide("allow_once");
    expect((await editAlpha).data.status).toBe("ok");
    await settleAfter(150);

    expect(prompter.calls.length).toBe(1);
    expect(fs.readFileSync(file, "utf8")).toBe("ALPHA\nbeta\n");

    // The abandoned turn releases the file for the next request.
    const next = await callTool(baseUrl, token, 3, "edit_file", { file, oldString: "beta", newString: "BETA" });
    expect(next.data.status).toBe("ok");
    expect(prompter.calls.length).toBe(2);
    expect(fs.readFileSync(file, "utf8")).toBe("ALPHA\nBETA\n");
  });
});
