import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import {
  ToolchainProbe,
  buildToolchainContext,
  buildToolchainSnapshot,
  createUnprobedToolchainSnapshot,
  filterToolchainSnapshot,
  probeToolchain,
  normalizeToolchainTools,
  normalizeToolchainSuggestions,
  type ToolProbeInvocation,
} from "../src/core/toolchain.js";
import { UserConfigStore } from "../src/core/user-config.js";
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

describe("按需提供开发工具版本与刷新时间", () => {
  it("按固定白名单归一化开发工具选择并保留空选择", () => {
    expect(normalizeToolchainTools(undefined)).toBeUndefined();
    expect(normalizeToolchainTools("git")).toBeUndefined();
    expect(normalizeToolchainTools(["uv", "node", "node", "fake-tool"])).toEqual(["node", "uv"]);
    expect(normalizeToolchainTools([])).toEqual([]);
  });

  it("归一化人工建议时只保留白名单工具与有效文本", () => {
    expect(
      normalizeToolchainSuggestions(
        {
          node: { text: "  建议使用项目指定的 Node 版本  ", updatedAt: 100 },
          python: { text: "只用 python3" },
          git: { text: "   " },
          bogus: { text: "不应保留", updatedAt: 1 },
        },
        () => 999
      )
    ).toEqual({
      node: { text: "建议使用项目指定的 Node 版本", updatedAt: 100 },
      python: { text: "只用 python3", updatedAt: 999 },
    });
    expect(normalizeToolchainSuggestions(null)).toEqual({});
  });

  it("仅探测白名单中的固定工具并解析版本号", async () => {
    const calls: ToolProbeInvocation[] = [];
    const outputs: Record<string, string> = {
      git: "git version 2.41.0.windows.3\n",
      python: "Python 3.13.12\n",
      node: "v22.22.2\n",
      pnpm: "11.16.0\n",
      uv: "uv 0.10.7 (08ab1a344 2026-02-27)\n",
    };
    const snapshot = await probeToolchain(["uv", "git", "python", "node", "pnpm"], {
      platform: "win32",
      now: () => 1_700_000_000_000,
      runProbe: async (invocation) => {
        calls.push(invocation);
        return { stdout: outputs[invocation.toolId], exitCode: 0, failed: false };
      },
    });

    expect(calls.map((call) => call.toolId)).toEqual(["git", "python", "node", "pnpm", "uv"]);
    expect(calls.every((call) => call.args.length === 1 && call.args[0] === "--version")).toBe(true);
    expect(calls.map((call) => call.program)).toEqual(["git", "python", "node", "pnpm", "uv"]);
    expect(snapshot.source).toBe("probe");
    expect(snapshot.observedAt).toBe(1_700_000_000_000);
    expect(snapshot.tools).toEqual([
      {
        id: "git",
        label: "Git",
        program: "git",
        status: "ok",
        version: "2.41.0.windows.3",
        source: "probe",
        observedAt: 1_700_000_000_000,
      },
      {
        id: "python",
        label: "Python",
        program: "python",
        status: "ok",
        version: "3.13.12",
        source: "probe",
        observedAt: 1_700_000_000_000,
      },
      {
        id: "node",
        label: "Node.js",
        program: "node",
        status: "ok",
        version: "22.22.2",
        source: "probe",
        observedAt: 1_700_000_000_000,
      },
      {
        id: "pnpm",
        label: "pnpm",
        program: "pnpm",
        status: "ok",
        version: "11.16.0",
        source: "probe",
        observedAt: 1_700_000_000_000,
      },
      {
        id: "uv",
        label: "uv",
        program: "uv",
        status: "ok",
        version: "0.10.7",
        source: "probe",
        observedAt: 1_700_000_000_000,
      },
    ]);
  });

  it("缺失与超时可辨识且不阻塞其他工具", async () => {
    const startedAt = Date.now();
    const snapshot = await probeToolchain(["git", "python", "node"], {
      platform: "win32",
      now: () => 123,
      timeoutMs: 20,
      runProbe: async (invocation) => {
        if (invocation.toolId === "git") {
          return { stdout: "", exitCode: null, missing: true, failed: true };
        }
        if (invocation.toolId === "python") {
          return await new Promise(() => {
            // Simulate a probe runner that never settles; the per-tool guard must not block.
          });
        }
        return { stdout: "v22.0.0\n", exitCode: 0, failed: false };
      },
    });
    expect(snapshot.tools.map((tool) => ({ id: tool.id, status: tool.status, version: tool.version }))).toEqual([
      { id: "git", status: "missing", version: null },
      { id: "python", status: "timeout", version: null },
      { id: "node", status: "ok", version: "22.0.0" },
    ]);
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it("探测异常按缺失或失败区分且不抛出异常", async () => {
    const snapshot = await probeToolchain(["git", "node"], {
      platform: "win32",
      now: () => 123,
      runProbe: async (invocation) => {
        if (invocation.toolId === "git") {
          const error = new Error("not found") as NodeJS.ErrnoException;
          error.code = "ENOENT";
          throw error;
        }
        return { stdout: "not a version\n", exitCode: 0, failed: false };
      },
    });
    expect(snapshot.tools.map((tool) => tool.status)).toEqual(["missing", "error"]);
  });

  it("刷新后读取新版本且缓存按当前选择过滤", async () => {
    let version = "20.0.0";
    let calls = 0;
    const provider = new ToolchainProbe({
      platform: "win32",
      now: () => 1000,
      runProbe: async (invocation) => {
        calls++;
        expect(invocation.toolId).toBe("node");
        return { stdout: `v${version}\n`, exitCode: 0, failed: false };
      },
    });
    const first = await provider.getSnapshot(["node"]);
    expect(first.tools[0].version).toBe("20.0.0");
    expect(calls).toBe(1);

    const cached = await provider.getSnapshot(["node"]);
    expect(cached.tools[0].version).toBe("20.0.0");
    expect(calls).toBe(1);

    version = "22.0.0";
    const refreshed = await provider.getSnapshot(["node"], true);
    expect(refreshed.tools[0].version).toBe("22.0.0");
    expect(calls).toBe(2);

    expect(provider.peek(["node"])?.tools.map((tool) => tool.id)).toEqual(["node"]);
    expect(provider.peek(["git"])?.tools[0].status).toBe("unknown");
    expect(provider.peek([])).toBeNull();
  });

  it("缓存过期后不再按有效结果读取并在下次探测时更新", async () => {
    let currentTime = 1000;
    let version = "20.0.0";
    let calls = 0;
    const provider = new ToolchainProbe({
      platform: "win32",
      now: () => currentTime,
      ttlMs: 100,
      failureTtlMs: 100,
      runProbe: async () => {
        calls++;
        return { stdout: `v${version}\n`, exitCode: 0, failed: false };
      },
    });
    await provider.getSnapshot(["node"]);
    expect(calls).toBe(1);
    expect(provider.peek(["node"])?.tools[0]).toMatchObject({ status: "ok", version: "20.0.0" });

    currentTime = 1200;
    expect(provider.peek(["node"])?.tools[0]).toMatchObject({
      status: "unknown",
      version: null,
      observedAt: null,
    });
    version = "22.0.0";
    const refreshed = await provider.getSnapshot(["node"]);
    expect(calls).toBe(2);
    expect(refreshed.tools[0]).toMatchObject({ status: "ok", version: "22.0.0" });
  });

  it.skipIf(process.platform !== "win32")(
    "Windows 上带空格的 .cmd 路径也能探测版本",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini toolchain space "));
      const previousPath = process.env.PATH;
      const previousPathAlt = process.env.Path;
      try {
        fs.writeFileSync(
          path.join(dir, "uv.cmd"),
          "@echo off\r\necho uv 1.2.3 (test)\r\n",
          "utf8"
        );
        process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ""}`;
        if (previousPath !== undefined) process.env.Path = process.env.PATH;
        const snapshot = await probeToolchain(["uv"], { platform: "win32", timeoutMs: 5000 });
        expect(snapshot.tools[0]).toMatchObject({ id: "uv", status: "ok", version: "1.2.3" });
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        if (previousPathAlt === undefined) delete process.env.Path;
        else process.env.Path = previousPathAlt;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    10_000
  );

  it("人工建议单独附带且不覆盖探测事实", () => {
    const snapshot = buildToolchainSnapshot([
      {
        id: "node",
        label: "Node.js",
        program: "node",
        status: "ok",
        version: "22.22.2",
        source: "probe",
        observedAt: 1000,
      },
    ]);
    const context = buildToolchainContext(snapshot, {
      node: { text: "建议使用 18.0.0", updatedAt: 500 },
    });
    expect(context?.tools[0].version).toBe("22.22.2");
    expect(context?.tools[0].status).toBe("ok");
    expect(context?.tools[0].suggestion).toEqual({
      text: "建议使用 18.0.0",
      source: "manual",
      updatedAt: 500,
    });
    expect(context?.sectionText).toContain("Node.js：22.22.2（探测事实");
    expect(context?.sectionText).toContain("人工建议（不覆盖探测事实）");
    expect(context?.sectionText).toContain("建议使用 18.0.0");

    const missing = buildToolchainSnapshot([
      {
        id: "git",
        label: "Git",
        program: "git",
        status: "missing",
        version: null,
        source: "probe",
        observedAt: 1000,
      },
    ]);
    const missingContext = buildToolchainContext(missing, {
      git: { text: "请安装 Git", updatedAt: 500 },
    });
    expect(missingContext?.tools[0]).toMatchObject({ status: "missing", version: null });
    expect(missingContext?.sectionText).toContain("Git：未安装（探测事实");
    expect(missingContext?.sectionText).toContain("请安装 Git");
  });

  it("未探测与取消选择时不返回旧缓存", () => {
    const snapshot = buildToolchainSnapshot([
      {
        id: "git",
        label: "Git",
        program: "git",
        status: "ok",
        version: "2.41.0",
        source: "probe",
        observedAt: 1000,
      },
      {
        id: "node",
        label: "Node.js",
        program: "node",
        status: "ok",
        version: "22.22.2",
        source: "probe",
        observedAt: 1000,
      },
    ]);
    expect(filterToolchainSnapshot(snapshot, ["git"])?.tools.map((tool) => tool.id)).toEqual(["git"]);
    expect(filterToolchainSnapshot(snapshot, [])).toBeNull();

    const unprobed = createUnprobedToolchainSnapshot(["node"], { platform: "win32" });
    expect(unprobed.tools[0]).toMatchObject({
      id: "node",
      status: "unknown",
      version: null,
      observedAt: null,
    });
    const unprobedContext = buildToolchainContext(unprobed)?.sectionText;
    expect(unprobedContext).toContain("尚未探测");
    expect(unprobedContext).not.toContain("探测事实");

    const partiallyProbed = buildToolchainSnapshot([
      {
        id: "git",
        label: "Git",
        program: "git",
        status: "ok",
        version: "2.41.0",
        source: "probe",
        observedAt: 1000,
      },
      {
        id: "node",
        label: "Node.js",
        program: "node",
        status: "unknown",
        version: null,
        source: "probe",
        observedAt: null,
      },
    ]);
    expect(partiallyProbed.observedAt).toBeNull();
    const mixedContext = buildToolchainContext(partiallyProbed)?.sectionText;
    expect(mixedContext).not.toContain("刷新时间：");
    expect(mixedContext).toContain("Node.js：尚未探测（尚未获得探测结果）");
  });

  it("工具版本上下文不包含账号、主机名、路径或环境变量", () => {
    const secret = `toolchain-secret-${randomBytes(6).toString("hex")}`;
    process.env.GEMINI_TOOLCHAIN_SECRET = secret;
    try {
      const snapshot = buildToolchainSnapshot([
        {
          id: "git",
          label: "Git",
          program: "git",
          status: "ok",
          version: "2.41.0",
          source: "probe",
          observedAt: 1000,
        },
      ]);
      const context = buildToolchainContext(snapshot, {
        git: { text: "建议提示", updatedAt: 500 },
      });
      const serialized = JSON.stringify(context);
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain(os.hostname());
      expect(serialized).not.toContain(os.homedir());
      expect(serialized).not.toContain(os.userInfo().username);
    } finally {
      delete process.env.GEMINI_TOOLCHAIN_SECRET;
    }
  });

  it("持久化开发工具选择与人工建议并兼容旧配置", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-hub-toolchain-config-"));
    try {
      const store = new UserConfigStore(stateDir);
      expect(store.get().toolchainTools).toEqual([]);
      expect(store.get().toolchainSuggestions).toEqual({});

      const selected = store.update({
        toolchainTools: ["uv", "node", "node", "bogus-tool"] as never,
      });
      expect(selected.toolchainTools).toEqual(["node", "uv"]);
      expect(new UserConfigStore(stateDir).get().toolchainTools).toEqual(["node", "uv"]);

      const suggested = store.update({
        toolchainSuggestions: {
          node: { text: "  建议使用项目指定的 Node 版本  ", updatedAt: 123 },
        },
      });
      const firstUpdatedAt = suggested.toolchainSuggestions.node!.updatedAt;
      expect(suggested.toolchainSuggestions).toEqual({
        node: { text: "建议使用项目指定的 Node 版本", updatedAt: firstUpdatedAt },
      });
      expect(firstUpdatedAt).not.toBe(123);

      const unchanged = store.update({
        toolchainSuggestions: {
          node: { text: "建议使用项目指定的 Node 版本", updatedAt: 999 },
        },
      });
      expect(unchanged.toolchainSuggestions.node!.updatedAt).toBe(firstUpdatedAt);

      const removed = store.update({ toolchainSuggestions: {} });
      expect(removed.toolchainSuggestions).toEqual({});

      const oldConfigPath = path.join(stateDir, "old-config.json");
      fs.writeFileSync(
        oldConfigPath,
        JSON.stringify({
          version: 2,
          host: "127.0.0.1",
          port: 48800,
          domainMode: "tailscale-auto",
          customPublicUrl: "",
          approvalTimeoutSeconds: 15,
          writeGrantMinutes: 30,
          pairingTtlMinutes: 2,
          launchAtLogin: false,
          debugMode: false,
          recordPayloadPreview: true,
          runtimeEnvironmentFields: ["system", "architecture", "interpreter", "encoding", "limits"],
        }),
        "utf8"
      );
      const legacy = new UserConfigStore(stateDir, oldConfigPath).get();
      expect(legacy.toolchainTools).toEqual([]);
      expect(legacy.toolchainSuggestions).toEqual({});
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  describe("上下文与桌面状态", () => {
    const tempDirs: string[] = [];
    const hubs: HubService[] = [];

    function makeTempDir(): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-hub-toolchain-test-"));
      tempDirs.push(dir);
      return dir;
    }

    afterEach(async () => {
      for (const hub of hubs.splice(0)) await hub.close();
      for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    });

    it("load_project_context 按选择返回、刷新后更新并在取消选择后无残留", async () => {
      const stateDir = makeTempDir();
      let gitVersion = "2.40.0";
      let nodeVersion = "20.11.0";
      const probedTools: string[] = [];
      const provider = new ToolchainProbe({
        platform: "win32",
        now: () => Date.UTC(2026, 11, 23, 2, 0, 0),
        runProbe: async (invocation) => {
          probedTools.push(invocation.toolId);
          if (invocation.toolId === "git") {
            return { stdout: `git version ${gitVersion}\n`, exitCode: 0, failed: false };
          }
          if (invocation.toolId === "node") {
            return { stdout: `v${nodeVersion}\n`, exitCode: 0, failed: false };
          }
          return { stdout: "", exitCode: null, missing: true, failed: true };
        },
      });
      const hub = new HubService({
        port: 0,
        stateDir,
        publicBaseUrl: null,
        prompter: new MockPrompter([]),
        toolchainProbe: provider,
        defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
        log: () => undefined,
      });
      hubs.push(hub);
      hub.updateConfig({ toolchainTools: ["git", "node", "pnpm"] });
      await hub.probeToolchain();
      const baseUrl = `http://127.0.0.1:${await hub.start()}`;
      const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

      const first = await callTool(baseUrl, token, 1, "load_project_context", {});
      expect(first.data.status).toBe("ok");
      expect(
        first.data.toolchain.tools.map(
          (tool: { id: string; status: string; version: string | null; source: string }) => ({
            id: tool.id,
            status: tool.status,
            version: tool.version,
            source: tool.source,
          })
        )
      ).toEqual([
        { id: "git", status: "ok", version: "2.40.0", source: "probe" },
        { id: "node", status: "ok", version: "20.11.0", source: "probe" },
        { id: "pnpm", status: "missing", version: null, source: "probe" },
      ]);
      expect(first.data.toolchain.tools.every((tool: { observedAt: number | null }) => typeof tool.observedAt === "number")).toBe(true);
      expect(first.data.mergedText).toContain("本机开发工具版本");
      expect(first.data.mergedText).toContain("Git：2.40.0");
      expect(first.data.mergedText).toContain("pnpm：未安装");
      expect(first.data.mergedText).not.toContain("Python：");
      expect(probedTools).toEqual(["git", "node", "pnpm"]);

      hub.updateConfig({
        toolchainSuggestions: {
          git: { text: "Git 建议提示", updatedAt: 1 },
          node: { text: "建议使用 18.0.0", updatedAt: 1 },
        },
      });
      const withSuggestion = await callTool(baseUrl, token, 2, "load_project_context", {});
      const suggestedNode = withSuggestion.data.toolchain.tools.find(
        (tool: { id: string }) => tool.id === "node"
      );
      expect(suggestedNode.version).toBe("20.11.0");
      expect(suggestedNode.status).toBe("ok");
      expect(suggestedNode.suggestion).toMatchObject({
        text: "建议使用 18.0.0",
        source: "manual",
      });
      expect(withSuggestion.data.mergedText).toContain("人工建议（不覆盖探测事实）");
      expect(withSuggestion.data.mergedText).toContain("建议使用 18.0.0");
      expect(withSuggestion.data.mergedText).toContain("Node.js：20.11.0（探测事实");
      expect(probedTools).toEqual(["git", "node", "pnpm"]);

      gitVersion = "2.41.0";
      nodeVersion = "22.22.2";
      await hub.probeToolchain(true);
      const refreshed = await callTool(baseUrl, token, 3, "load_project_context", {});
      expect(
        refreshed.data.toolchain.tools.find((tool: { id: string }) => tool.id === "git").version
      ).toBe("2.41.0");
      expect(
        refreshed.data.toolchain.tools.find((tool: { id: string }) => tool.id === "node").version
      ).toBe("22.22.2");
      expect(JSON.stringify(refreshed.data)).not.toContain("20.11.0");
      expect(JSON.stringify(refreshed.data)).not.toContain("2.40.0");

      hub.updateConfig({ toolchainTools: ["node"] });
      const narrowed = await callTool(baseUrl, token, 4, "load_project_context", {});
      expect(narrowed.data.toolchain.tools.map((tool: { id: string }) => tool.id)).toEqual([
        "node",
      ]);
      expect(JSON.stringify(narrowed.data.toolchain)).not.toContain("2.41.0");
      expect(JSON.stringify(narrowed.data)).not.toContain("2.41.0");
      expect(JSON.stringify(narrowed.data)).not.toContain("Git 建议提示");
      expect(probedTools).toEqual(["git", "node", "pnpm", "git", "node", "pnpm"]);

      hub.updateConfig({ toolchainTools: [] });
      const none = await callTool(baseUrl, token, 5, "load_project_context", {});
      expect(none.data.status).toBe("ok");
      expect(none.data.toolchain).toBeUndefined();
      expect(none.data.mergedText).not.toContain("本机开发工具版本");
      expect(JSON.stringify(none.data)).not.toContain("22.22.2");
      expect(probedTools).toEqual(["git", "node", "pnpm", "git", "node", "pnpm"]);
    });

    it("工具探测提供方异常时上下文仍正常返回", async () => {
      const stateDir = makeTempDir();
      const hub = new HubService({
        port: 0,
        stateDir,
        publicBaseUrl: null,
        prompter: new MockPrompter([]),
        toolchainProbe: {
          getSnapshot: async () => {
            throw new Error("toolchain probe crashed");
          },
        },
        defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
        log: () => undefined,
      });
      hubs.push(hub);
      hub.updateConfig({ toolchainTools: ["node"] });
      await hub.probeToolchain();
      const baseUrl = `http://127.0.0.1:${await hub.start()}`;
      const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

      const context = await callTool(baseUrl, token, 1, "load_project_context", {});
      expect(context.data.status).toBe("ok");
      expect(context.data.toolchain.tools[0]).toMatchObject({
        id: "node",
        status: "error",
        version: null,
      });
      expect(context.data.mergedText).toContain("本机开发工具版本");
      expect(context.data.mergedText).toContain("Node.js：探测失败");
    });

    it("缓存过期后上下文读取触发后台刷新且不阻塞返回", async () => {
      const stateDir = makeTempDir();
      let currentTime = 1000;
      let version = "20.0.0";
      const provider = new ToolchainProbe({
        platform: "win32",
        now: () => currentTime,
        ttlMs: 100,
        failureTtlMs: 100,
        runProbe: async () => ({ stdout: `v${version}\n`, exitCode: 0, failed: false }),
      });
      const hub = new HubService({
        port: 0,
        stateDir,
        publicBaseUrl: null,
        prompter: new MockPrompter([]),
        toolchainProbe: provider,
        defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
        log: () => undefined,
      });
      hubs.push(hub);
      hub.updateConfig({ toolchainTools: ["node"] });
      await hub.probeToolchain();
      const baseUrl = `http://127.0.0.1:${await hub.start()}`;
      const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

      const first = await callTool(baseUrl, token, 1, "load_project_context", {});
      expect(first.data.toolchain.tools[0].version).toBe("20.0.0");

      version = "22.0.0";
      currentTime = 2000;
      const during = await callTool(baseUrl, token, 2, "load_project_context", {});
      expect(during.data.status).toBe("ok");
      expect(during.data.toolchain.tools[0].status).toBe("unknown");

      for (let attempt = 0; attempt < 50; attempt++) {
        const peeked = provider.peek(["node"]);
        if (peeked?.tools[0].status === "ok" && peeked.tools[0].version === "22.0.0") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const after = await callTool(baseUrl, token, 3, "load_project_context", {});
      expect(after.data.toolchain.tools[0]).toMatchObject({
        status: "ok",
        version: "22.0.0",
      });
    });
  });
});
