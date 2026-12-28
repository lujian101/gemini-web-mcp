import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import {
  RUNTIME_ENVIRONMENT_FIELD_IDS,
  RuntimeEnvironmentProbe,
  buildRuntimeEnvironmentContext,
  normalizeRuntimeEnvironmentFields,
  probeRuntimeEnvironment,
  type RuntimeEnvironmentSnapshot,
} from "../src/core/runtime-environment.js";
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

const SAMPLE_SNAPSHOT: RuntimeEnvironmentSnapshot = {
  observedAt: Date.UTC(2026, 11, 23, 1, 2, 3),
  system: "Windows 10.0.19045",
  architecture: "x64",
  interpreter: {
    program: "powershell.exe",
    version: "5.1.19041.7940",
    flavor: "Desktop",
    status: "ok",
  },
  encoding: "UTF-8（命令解释器输入/输出）",
  limits: "非交互；超时 5-120 秒（默认 30 秒）",
};

describe("按实际执行程序探测并选择环境字段", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-hub-runtime-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const h of hubs.splice(0)) await h.close();
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("按固定顺序归一化环境字段选择并保留空选择", () => {
    expect(normalizeRuntimeEnvironmentFields(undefined)).toBeUndefined();
    expect(normalizeRuntimeEnvironmentFields("system")).toBeUndefined();
    expect(normalizeRuntimeEnvironmentFields(["limits", "system", "system", "unknown"])).toEqual([
      "system",
      "limits",
    ]);
    expect(normalizeRuntimeEnvironmentFields([])).toEqual([]);
  });

  it("仅返回已启用字段且关闭字段不出现在摘要与返回对象中", () => {
    const context = buildRuntimeEnvironmentContext(SAMPLE_SNAPSHOT, ["system", "interpreter"]);
    expect(context?.fields.map((field) => field.id)).toEqual(["system", "interpreter"]);
    expect(context?.sectionText).toContain("Windows 10.0.19045");
    expect(context?.sectionText).toContain("powershell.exe 5.1.19041.7940（Desktop）");
    expect(context?.sectionText).not.toContain("x64");
    expect(context?.sectionText).not.toContain("UTF-8");
    expect(context?.sectionText).not.toContain("超时");
    expect(buildRuntimeEnvironmentContext(SAMPLE_SNAPSHOT, [])).toBeNull();
  });

  it("Windows 探测复用实际启动的 powershell.exe 并解析自报版本", async () => {
    let seenProgram = "";
    const snapshot = await probeRuntimeEnvironment({
      platform: "win32",
      release: "10.0.19045",
      arch: "x64",
      runProbe: async (invocation) => {
        seenProgram = invocation.program;
        expect(invocation.program).toBe("powershell.exe");
        expect(invocation.args).toContain("-NoProfile");
        expect(invocation.args).toContain("-NonInteractive");
        return {
          stdout: "PS_VERSION=5.1.19041.7940\r\nPS_EDITION=Desktop\r\n",
          exitCode: 0,
          failed: false,
        };
      },
    });
    expect(seenProgram).toBe("powershell.exe");
    expect(snapshot.interpreter).toEqual({
      program: "powershell.exe",
      version: "5.1.19041.7940",
      flavor: "Desktop",
      status: "ok",
    });
    expect(snapshot.system).toBe("Windows 10.0.19045");
    expect(snapshot.architecture).toBe("x64");
  });

  it("非 Windows 按实际启动的 sh 报告并在版本未知时标记未知", async () => {
    const snapshot = await probeRuntimeEnvironment({
      platform: "linux",
      release: "6.8.0",
      arch: "arm64",
      runProbe: async (invocation) => {
        expect(invocation.program).toBe("sh");
        expect(invocation.args[0]).toBe("-lc");
        return { stdout: "SHELL_FLAVOR=\nSHELL_VERSION=\n", exitCode: 0, failed: false };
      },
    });
    expect(snapshot.interpreter.program).toBe("sh");
    expect(snapshot.interpreter.version).toBeNull();
    expect(snapshot.interpreter.flavor).toBeNull();
    expect(snapshot.interpreter.status).toBe("unknown");
    const context = buildRuntimeEnvironmentContext(snapshot, ["interpreter"]);
    expect(context?.sectionText).toContain("sh（版本未知）");
  });

  it("非 Windows 可从 sh 自报环境变量读取版本", async () => {
    const snapshot = await probeRuntimeEnvironment({
      platform: "darwin",
      release: "24.0.0",
      arch: "arm64",
      runProbe: async () => ({
        stdout: "SHELL_FLAVOR=bash\nSHELL_VERSION=5.2.15\n",
        exitCode: 0,
        failed: false,
      }),
    });
    expect(snapshot.interpreter).toEqual({
      program: "sh",
      version: "5.2.15",
      flavor: "bash",
      status: "ok",
    });
  });

  it("探测失败不抛出异常并为解释器保留未知状态", async () => {
    const snapshot = await probeRuntimeEnvironment({
      platform: "win32",
      release: "10.0.19045",
      arch: "x64",
      runProbe: async () => {
        throw new Error("probe unavailable");
      },
    });
    expect(snapshot.interpreter).toEqual({
      program: "powershell.exe",
      version: null,
      flavor: null,
      status: "unknown",
    });
    const context = buildRuntimeEnvironmentContext(snapshot, RUNTIME_ENVIRONMENT_FIELD_IDS);
    expect(context?.sectionText).toContain("powershell.exe（版本未知）");
    expect(context?.sectionText).toContain("Windows 10.0.19045");
    expect(context?.sectionText).toContain("x64");
  });

  it("环境摘要不包含账号、主机名、地址、路径清单与环境变量", async () => {
    const secret = `runtime-probe-secret-${randomBytes(6).toString("hex")}`;
    process.env.GEMINI_RUNTIME_PROBE_SECRET = secret;
    try {
      const snapshot = await probeRuntimeEnvironment({
        platform: "win32",
        release: "10.0.19045",
        arch: "x64",
        runProbe: async () => ({
          stdout: "PS_VERSION=5.1.19041.7940\r\nPS_EDITION=Desktop\r\n",
          exitCode: 0,
          failed: false,
        }),
      });
      const context = buildRuntimeEnvironmentContext(snapshot, RUNTIME_ENVIRONMENT_FIELD_IDS);
      const serialized = JSON.stringify({ snapshot, context });
      expect(Object.keys(snapshot)).toEqual([
        "observedAt",
        "system",
        "architecture",
        "interpreter",
        "encoding",
        "limits",
        "facts",
      ]);
      expect(snapshot.facts).toEqual({
        platform: "win32",
        commandTimeoutMinSeconds: 5,
        commandTimeoutMaxSeconds: 120,
        commandTimeoutDefaultSeconds: 30,
        outputPreviewKiB: 32,
        logMaxMiB: 8,
      });
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain(os.hostname());
      expect(serialized).not.toContain(os.homedir());
      expect(serialized).not.toContain(os.userInfo().username);
    } finally {
      delete process.env.GEMINI_RUNTIME_PROBE_SECRET;
    }
  });

  it("持久化环境字段选择并对旧配置默认启用全部字段", () => {
    const stateDir = makeTempDir();
    const configPath = path.join(stateDir, "config.json");

    const store = new UserConfigStore(stateDir);
    expect(store.get().runtimeEnvironmentFields).toEqual([
      "system",
      "architecture",
      "interpreter",
      "encoding",
      "limits",
    ]);

    const updated = store.update({
      runtimeEnvironmentFields: ["interpreter", "system", "bogus"] as never,
    });
    expect(updated.runtimeEnvironmentFields).toEqual(["system", "interpreter"]);
    expect(new UserConfigStore(stateDir).get().runtimeEnvironmentFields).toEqual([
      "system",
      "interpreter",
    ]);

    store.update({ runtimeEnvironmentFields: [] });
    expect(new UserConfigStore(stateDir).get().runtimeEnvironmentFields).toEqual([]);

    fs.writeFileSync(
      configPath,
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
      }),
      "utf8"
    );
    expect(new UserConfigStore(stateDir, configPath).get().runtimeEnvironmentFields).toEqual([
      "system",
      "architecture",
      "interpreter",
      "encoding",
      "limits",
    ]);
  });

  it("load_project_context 按当前选择返回摘要并立即隐藏已关闭字段", async () => {
    const stateDir = makeTempDir();
    let probeCalls = 0;
    const provider = new RuntimeEnvironmentProbe({
      platform: "win32",
      release: "10.0.19045",
      arch: "x64",
      now: () => Date.UTC(2026, 11, 23, 1, 2, 3),
      runProbe: async () => {
        probeCalls++;
        return {
          stdout: "PS_VERSION=5.1.19041.7940\r\nPS_EDITION=Desktop\r\n",
          exitCode: 0,
          failed: false,
        };
      },
    });
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: new MockPrompter([]),
      runtimeEnvironment: provider,
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    await hub.probeRuntimeEnvironment();
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    const first = await callTool(baseUrl, token, 1, "load_project_context", {});
    expect(first.status).toBe(200);
    expect(first.data.status).toBe("ok");
    expect(first.data.runtimeEnvironment.fields.map((field: { id: string }) => field.id)).toEqual([
      "system",
      "architecture",
      "interpreter",
      "encoding",
      "limits",
    ]);
    expect(first.data.runtimeEnvironment.source).toBe("probe");
    expect(first.data.runtimeEnvironment.observedAt).toBe(Date.UTC(2026, 11, 23, 1, 2, 3));
    expect(first.data.mergedText).toContain("本机执行环境摘要");
    expect(first.data.mergedText).toContain("powershell.exe 5.1.19041.7940（Desktop）");

    hub.updateConfig({ runtimeEnvironmentFields: ["system", "architecture"] });
    const second = await callTool(baseUrl, token, 2, "load_project_context", {});
    expect(second.data.status).toBe("ok");
    expect(second.data.runtimeEnvironment.fields.map((field: { id: string }) => field.id)).toEqual([
      "system",
      "architecture",
    ]);
    const secondText = JSON.stringify(second.data);
    expect(secondText).toContain("Windows 10.0.19045");
    expect(secondText).not.toContain("powershell.exe");
    expect(secondText).not.toContain("5.1.19041.7940");
    expect(secondText).not.toContain("UTF-8");
    expect(secondText).not.toContain("超时");

    hub.updateConfig({ runtimeEnvironmentFields: [] });
    const third = await callTool(baseUrl, token, 3, "load_project_context", {});
    expect(third.data.status).toBe("ok");
    expect(third.data.runtimeEnvironment).toBeUndefined();
    expect(third.data.mergedText).not.toContain("本机执行环境摘要");
    expect(JSON.stringify(third.data)).not.toContain("5.1.19041.7940");
    expect(probeCalls).toBe(1);
  });

  it("探测未完成时上下文立即返回未知版本并在后台完成后更新", async () => {
    const stateDir = makeTempDir();
    let releaseProbe!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const provider = new RuntimeEnvironmentProbe({
      platform: "win32",
      release: "10.0.19045",
      arch: "x64",
      runProbe: async () => {
        await gate;
        return {
          stdout: "PS_VERSION=5.1.19041.7940\r\nPS_EDITION=Desktop\r\n",
          exitCode: 0,
          failed: false,
        };
      },
    });
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: new MockPrompter([]),
      runtimeEnvironment: provider,
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    // Simulate startup prewarming: the probe is in flight while the first request arrives.
    const probePromise = hub.probeRuntimeEnvironment();
    const startedAt = Date.now();
    const first = await callTool(baseUrl, token, 1, "load_project_context", {});
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(first.data.status).toBe("ok");
    expect(first.data.runtimeEnvironment.status).toBe("unknown");
    expect(
      first.data.runtimeEnvironment.fields.find((field: { id: string }) => field.id === "interpreter")
        .value
    ).toContain("版本未知");

    releaseProbe();
    await probePromise;
    const second = await callTool(baseUrl, token, 2, "load_project_context", {});
    expect(second.data.runtimeEnvironment.status).toBe("ok");
    expect(
      second.data.runtimeEnvironment.fields.find((field: { id: string }) => field.id === "interpreter")
        .value
    ).toBe("powershell.exe 5.1.19041.7940（Desktop）");
  });

  it("探测提供方异常时上下文仍正常返回", async () => {
    const stateDir = makeTempDir();
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: new MockPrompter([]),
      runtimeEnvironment: {
        getSnapshot: async () => {
          throw new Error("probe crashed");
        },
      },
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    await hub.probeRuntimeEnvironment();
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    const ctx = await callTool(baseUrl, token, 1, "load_project_context", {});
    expect(ctx.data.status).toBe("ok");
    expect(ctx.data.runtimeEnvironment.status).toBe("unknown");
    const interpreter = ctx.data.runtimeEnvironment.fields.find(
      (field: { id: string }) => field.id === "interpreter"
    );
    expect(interpreter.value).toContain("版本未知");
    expect(ctx.data.mergedText).toContain("本机执行环境摘要");
  });

  it("解释器探测失败不阻断上下文并保留未知标记", async () => {
    const stateDir = makeTempDir();
    const provider = new RuntimeEnvironmentProbe({
      platform: "win32",
      release: "10.0.19045",
      arch: "x64",
      runProbe: async () => ({ stdout: "", exitCode: 1, failed: true }),
    });
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: new MockPrompter([]),
      runtimeEnvironment: provider,
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    await hub.probeRuntimeEnvironment();
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    const ctx = await callTool(baseUrl, token, 1, "load_project_context", {});
    expect(ctx.data.status).toBe("ok");
    expect(ctx.data.runtimeEnvironment.status).toBe("unknown");
    const interpreter = ctx.data.runtimeEnvironment.fields.find(
      (field: { id: string }) => field.id === "interpreter"
    );
    expect(interpreter.value).toContain("powershell.exe");
    expect(interpreter.value).toContain("版本未知");
    expect(ctx.data.mergedText).toContain("Windows 10.0.19045");
    expect(ctx.data.mergedText).toContain("x64");
  });

  it.skipIf(process.platform !== "win32")(
    "Windows 上环境摘要与实际 run_command 自报版本一致",
    async () => {
      const stateDir = makeTempDir();
      const projectDir = makeTempDir();
      const hub = new HubService({
        port: 0,
        stateDir,
        publicBaseUrl: null,
        prompter: new MockPrompter(["allow_once"]),
        defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
        log: () => undefined,
      });
      hubs.push(hub);
      hub.projectStore.addProject(projectDir);
      await hub.probeRuntimeEnvironment();
      const baseUrl = `http://127.0.0.1:${await hub.start()}`;
      const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

      const ctx = await callTool(baseUrl, token, 1, "load_project_context", { project: projectDir });
      expect(ctx.data.status).toBe("ok");
      const interpreter = ctx.data.runtimeEnvironment.fields.find(
        (field: { id: string }) => field.id === "interpreter"
      ) as { value: string };
      expect(interpreter.value.startsWith("powershell.exe ")).toBe(true);

      const command = await callTool(baseUrl, token, 2, "run_command", {
        cwd: projectDir,
        command: "$PSVersionTable.PSVersion.ToString()",
      });
      expect(command.data.status).toBe("ok");
      const actualVersion = String(command.data.stdout).trim();
      expect(actualVersion).toMatch(/^\d+\.\d+/);
      expect(interpreter.value).toContain(actualVersion);
      expect(interpreter.value).toContain("Desktop");
    },
    30_000
  );
});
