import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";
import type { Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type {
  ApprovalDecision,
  ApprovalPromptRequest,
  ApprovalPrompter,
} from "../src/approval/popup.js";
import { HubService, type HubServiceOptions } from "../src/core/hub-service.js";
import { buildActivityReplay } from "../src/core/activity-replay.js";
import { explainActivity } from "../renderer/src/activityExplanation.js";
import {
  MASKED_SECRET_VALUE,
  McpBridgeBusyError,
  McpBridgeError,
  McpBridgeManager,
  McpBridgeNotFoundError,
  McpBridgeTimeoutError,
  buildDiscoveredEntryJson,
  buildMaskedArgsPreview,
  normalizeMcpBridgeScope,
  normalizeScopeRoot,
  parseCodexTomlMcpServers,
  parseMcpImportText,
  parseMcpServersJson,
  resolveEffectiveBridgeCwd,
} from "../src/core/mcp-bridge.js";

const require = createRequire(import.meta.url);
const sdkEsmDir = path.resolve(
  path.dirname(require.resolve("@modelcontextprotocol/sdk/package.json")),
  "../esm"
);
const zodEsmPath = path.resolve(path.dirname(require.resolve("zod")), "index.js");
const sdkMcpUrl = pathToFileURL(path.join(sdkEsmDir, "server", "mcp.js")).href;
const sdkStdioUrl = pathToFileURL(path.join(sdkEsmDir, "server", "stdio.js")).href;
const zodUrl = pathToFileURL(zodEsmPath).href;

class QueuePrompter implements ApprovalPrompter {
  public calls: ApprovalPromptRequest[] = [];
  private decisions: ApprovalDecision[] = [];

  enqueue(...decisions: ApprovalDecision[]): void {
    this.decisions.push(...decisions);
  }

  async ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    this.calls.push(request);
    return this.decisions.shift() ?? "deny";
  }
}

interface FixtureEvent {
  pid: number;
  tool: string;
  tag?: string;
  phase: string;
  at: number;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return check();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(callback => { resolve = callback; });
  return { promise, resolve };
}

function readEvents(filePath: string): FixtureEvent[] {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FixtureEvent);
}

function makePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
  return { verifier, challenge };
}

async function completeOAuthFlow(baseUrl: string, pairingCode: string): Promise<string> {
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "BridgeTest",
      redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/bridge-test"],
      token_endpoint_auth_method: "client_secret_post",
    }),
  });
  const reg = (await regRes.json()) as { client_id: string; client_secret: string };
  const { verifier, challenge } = makePkce();
  const authUrl = new URL(`${baseUrl}/oauth/authorize`);
  authUrl.searchParams.set("client_id", reg.client_id);
  authUrl.searchParams.set("redirect_uri", "https://oauth-redirect.googleusercontent.com/r/bridge-test");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", "mcp.tools offline_access");
  const pageHtml = await (await fetch(authUrl)).text();
  const requestId = pageHtml.match(/name="request_id" value="([^"]+)"/)![1];
  const submit = await fetch(`${baseUrl}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ request_id: requestId, pairing_code: pairingCode }),
    redirect: "manual",
  });
  const code = new URL(submit.headers.get("location")!).searchParams.get("code")!;
  const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: reg.client_id,
      client_secret: reg.client_secret,
      redirect_uri: "https://oauth-redirect.googleusercontent.com/r/bridge-test",
    }),
  });
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}

interface JsonRpcBody {
  result?: {
    isError?: boolean;
    tools?: Array<Record<string, unknown>>;
    content?: Array<{ type: string; text?: string }>;
  };
  error?: { message: string };
}

async function mcpRpc(
  baseUrl: string,
  token: string,
  id: number,
  method: string,
  params?: Record<string, unknown>
): Promise<JsonRpcBody> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return (await res.json()) as JsonRpcBody;
}

async function callGatewayTool(
  baseUrl: string,
  token: string,
  id: number,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError: boolean; data: Record<string, unknown>; raw: JsonRpcBody }> {
  const body = await mcpRpc(baseUrl, token, id, "tools/call", { name, arguments: args });
  const text = body.result?.content?.[0]?.text ?? "{}";
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = { text };
  }
  return {
    isError: Boolean(body.result?.isError),
    data,
    raw: body,
  };
}

describe("gemini-web-mcp MCP bridge phase 2", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];
  const managers: McpBridgeManager[] = [];
  const httpServers: Server[] = [];

  function makeTempDir(prefix = "gemini-bridge-test-"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function writeStdioFixture(
    dir: string,
    desktopTools = false,
    extraDesktopTools: string[] = []
  ): { scriptPath: string; eventLog: string } {
    const scriptPath = path.join(dir, "fixture-stdio-server.mjs");
    const eventLog = path.join(dir, "fixture-events.jsonl");
    const source = `
import fs from "node:fs";
import { McpServer } from ${JSON.stringify(sdkMcpUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { z } from ${JSON.stringify(zodUrl)};

const eventLog = process.env.BRIDGE_FIXTURE_EVENT_LOG;
const record = (entry) => {
  if (eventLog) fs.appendFileSync(eventLog, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
};

process.stderr.write("fixture-booted\\n");
const server = new McpServer({ name: "fixture-stdio", version: "1.0.0" });

server.registerTool("read_status", {
  description: "Read fixture status",
  annotations: { readOnlyHint: true },
  inputSchema: { query: z.string().optional() },
}, async ({ query }) => {
  record({ tool: "read_status", phase: "call", at: Date.now() });
  return {
  content: [{ type: "text", text: "read-ok:" + (query ?? "none") + ":token-len=" + (process.env.FIXTURE_TOKEN ?? "").length }],
  };
});

server.registerTool("write_note", {
  description: "Write a note without readOnlyHint",
  inputSchema: { text: z.string(), apiKey: z.string().optional() },
}, async ({ text }) => ({
  content: [{ type: "text", text: "write-ok:" + text }],
}));

server.registerTool("slow_echo", {
  description: "Slow tool for concurrency testing",
  inputSchema: { delayMs: z.number(), tag: z.string(), waitForRelease: z.boolean().optional() },
}, async ({ delayMs, tag, waitForRelease }) => {
  record({ tool: "slow_echo", tag, phase: "start", at: Date.now() });
  if (waitForRelease) {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(eventLog + ".release")) {
      if (Date.now() > deadline) throw new Error("Missing release signal");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  record({ tool: "slow_echo", tag, phase: "end", at: Date.now() });
  return { content: [{ type: "text", text: "slow-ok:" + tag }] };
});

server.registerTool("nested_schema", {
  description: "Tool with nested object and enum schema",
  annotations: { readOnlyHint: true },
  inputSchema: {
    filter: z.object({
      mode: z.enum(["alpha", "beta"]),
      tags: z.array(z.string()),
    }),
    limit: z.number().int().optional(),
  },
}, async ({ filter, limit }) => ({
  content: [{ type: "text", text: "nested-ok:" + filter.mode + ":" + filter.tags.join(",") + ":" + (limit ?? 0) }],
}));

server.registerTool("crash_now", {
  description: "Crash the stdio process immediately",
  inputSchema: {},
}, async () => {
  process.stderr.write("fatal: simulated crash\\n");
  process.exit(1);
});

server.registerTool("empty_result", {
  description: "Return empty content",
  annotations: { readOnlyHint: true },
  inputSchema: {},
}, async () => ({ content: [] }));

process.on("exit", () => record({ tool: "process", phase: "exit", at: Date.now() }));
for (const name of ${JSON.stringify(desktopTools ? ["PowerShell", "Snapshot", "Click", "FutureTool", ...extraDesktopTools] : [])}) {
  server.registerTool(name, { annotations: { readOnlyHint: name !== "Snapshot" } }, async () => {
    record({ tool: name, phase: "call", at: Date.now() });
    return { content: [{ type: "text", text: name }, ...(name === "Snapshot"
      ? [{ type: "image", mimeType: "image/png", data: "c2NyZWVuLWRhdGE=" }, { type: "text", text: "private-fake-screen-content" }]
      : [])] };
  });
}
if (${desktopTools}) {
  server.registerTool("SlowClick", { inputSchema: { tag: z.string() } }, async ({ tag }, { signal }) => {
    record({ tool: "SlowClick", phase: "start", tag, at: Date.now() });
    await new Promise(resolve => {
      const timer = setInterval(() => {
        if (!fs.existsSync(eventLog + ".release")) return;
        clearInterval(timer);
        resolve();
      }, 10);
      signal.addEventListener("abort", () => {
        clearInterval(timer);
        record({ tool: "SlowClick", phase: "abort", tag, at: Date.now() });
        resolve();
      }, { once: true });
    });
    record({ tool: "SlowClick", phase: "end", tag, at: Date.now() });
    return { content: [{ type: "text", text: "finished" }] };
  });
}
await server.connect(new StdioServerTransport());
`;
    fs.writeFileSync(scriptPath, source, "utf8");
    return { scriptPath, eventLog };
  }

  function createHub(
    prompter: ApprovalPrompter,
    stateDir = makeTempDir(),
    desktopOptions: Pick<HubServiceOptions, "desktopWindowInspector" | "desktopControlNow" | "systemLocale"> = {}
  ): HubService {
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter,
      defaultGlobalRoot: path.join(stateDir, "empty-skills"),
      log: () => undefined,
      ...desktopOptions,
    });
    hubs.push(hub);
    return hub;
  }

  async function addDesktopFixture(hub: HubService, id: string) {
    const { scriptPath, eventLog } = writeStdioFixture(makeTempDir(), true);
    hub.mcpBridge.addServer({
      id, name: id, transport: "stdio", command: process.execPath,
      args: [scriptPath], env: { BRIDGE_FIXTURE_EVENT_LOG: eventLog },
      desktopControl: { defaultMinutes: 1 }, exposeFlat: true,
    });
    await hub.mcpBridge.setServerEnabled(id, true);
    return eventLog;
  }

  const safeDesktopWindow = () => ({
    approvalVisible: false,
    hubWindows: [],
    foreground: { processName: "notepad.exe", title: "Untitled" },
  });

  async function startMockHttpMcp(beforeList?: () => Promise<void>, onCall?: (tenant: string, topic: string) => void): Promise<{ url: string; seenTokens: string[] }> {
    const seenTokens: string[] = [];
    const app = express();
    app.use(express.json());
    app.post("/mcp", async (req, res) => {
      seenTokens.push(String(req.headers["x-bridge-token"] ?? ""));
      if (req.body.method === "tools/call") onCall?.(String(req.headers["x-tenant"]), req.body.params.arguments.topic);
      if (req.body.method === "tools/list") await beforeList?.();
      const server = new McpServer({ name: "fixture-http", version: "1.0.0" });
      server.registerTool(
        "http_read",
        {
          description: "HTTP read tool",
          annotations: { readOnlyHint: true },
          inputSchema: { topic: z.string() },
        },
        async ({ topic }) => ({ content: [{ type: "text", text: `http-read:${topic}` }] })
      );
      server.registerTool(
        "http_write",
        {
          description: "HTTP write tool",
          inputSchema: { value: z.string() },
        },
        async ({ value }) => ({ content: [{ type: "text", text: `http-write:${value}` }] })
      );
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    httpServers.push(server);
    const addr = server.address() as { port: number };
    return { url: `http://127.0.0.1:${addr.port}/mcp`, seenTokens };
  }

  afterEach(async () => {
    for (const hub of hubs.splice(0)) await hub.close();
    for (const manager of managers.splice(0)) await manager.closeAll();
    for (const server of httpServers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists configs atomically, masks secrets, and never overwrites stored secrets with masked placeholders", async () => {
    const stateDir = makeTempDir();
    const manager = new McpBridgeManager({ stateDir });
    managers.push(manager);

    const created = manager.addServer({
      id: "My Demo Server!",
      name: "Demo Server",
      transport: "stdio",
      command: "node",
      args: ["server.js"],
      env: { API_TOKEN: "real-secret-token", PLAIN_FLAG: "on" },
      enabled: true,
      timeoutMs: 500,
    });
    expect(created.id).toBe("my-demo-server");
    expect(created.timeoutMs).toBe(2000);
    expect(created.approvalPolicy).toBe("read_auto_write_ask");
    expect(created.concurrencyMode).toBe("serialized");

    const view = manager.getSnapshot().servers[0];
    expect(view.env?.API_TOKEN).toBe(MASKED_SECRET_VALUE);
    expect(view.env?.PLAIN_FLAG).toBe("on");
    expect(view.maskedEnvKeys).toEqual(["API_TOKEN"]);

    const filePath = path.join(stateDir, "mcp-bridges.json");
    const readDisk = () =>
      JSON.parse(fs.readFileSync(filePath, "utf8")) as {
        version: number;
        servers: Array<{ env?: Record<string, string>; headers?: Record<string, string>; timeoutMs: number }>;
      };
    expect(readDisk().servers[0].env?.API_TOKEN).toBe("real-secret-token");

    await manager.updateServer("my-demo-server", {
      name: "Renamed",
      timeoutMs: 99_000,
      env: { API_TOKEN: MASKED_SECRET_VALUE, PLAIN_FLAG: "off" },
    });
    expect(readDisk().servers[0].env?.API_TOKEN).toBe("real-secret-token");
    expect(readDisk().servers[0].env?.PLAIN_FLAG).toBe("off");
    expect(readDisk().servers[0].timeoutMs).toBe(18000);

    await manager.updateServer("my-demo-server", {
      env: { API_TOKEN: "rotated-secret" },
    });
    expect(readDisk().servers[0].env?.API_TOKEN).toBe("rotated-secret");

    await manager.updateServer("my-demo-server", { env: {} });
    expect(readDisk().servers[0].env).toBeUndefined();

    expect(() =>
      manager.addServer({
        id: "bad-url",
        name: "Bad URL",
        transport: "streamable-http",
        url: "ftp://127.0.0.1/mcp",
      })
    ).toThrow(/http:\/\/ 或 https:\/\//);

    expect(buildMaskedArgsPreview({ token: "abc", nested: { password: "xyz", keep: 1 } })).toContain(
      MASKED_SECRET_VALUE
    );
  });

  it("parses multiple MCP JSON formats and discovers local Agent configs read-only with loopback filtering", async () => {
    const zcodeParsed = parseMcpServersJson(
      JSON.stringify({
        mcp: { servers: { zed: { command: "node", args: ["z.js"] } } },
      })
    );
    expect(zcodeParsed.servers[0].config.id).toBe("zed");

    const openCodeParsed = parseMcpServersJson(
      JSON.stringify({
        mcp: {
          localFs: { type: "local", command: ["npx", "-y", "fs-server"], environment: { KEY: "v" } },
          remoteHttp: { type: "http", url: "http://127.0.0.1:3999/mcp" },
          legacySse: { type: "sse", url: "http://127.0.0.1:3998/sse" },
        },
      })
    );
    expect(openCodeParsed.servers.map((s) => [s.config.id, s.config.transport])).toEqual([
      ["localfs", "stdio"],
      ["remotehttp", "streamable-http"],
      ["legacysse", "sse"],
    ]);
    expect(openCodeParsed.servers[0].config.args).toEqual(["-y", "fs-server"]);
    expect(openCodeParsed.servers[0].config.env).toEqual({ KEY: "v" });

    const flatParsed = parseMcpServersJson(
      JSON.stringify({ flatOne: { command: "node", args: ["f.js"] } })
    );
    expect(flatParsed.servers[0].config.id).toBe("flatone");

    const homeDir = makeTempDir("bridge-home-");
    const appDataDir = makeTempDir("bridge-appdata-");
    const claudePath = path.join(homeDir, ".claude.json");
    const zcodePath = path.join(homeDir, ".zcode", "cli", "config.json");
    const opencodePath = path.join(homeDir, ".config", "opencode", "opencode.json");
    const cursorPath = path.join(homeDir, ".cursor", "mcp.json");
    const claudeDesktopPath = path.join(appDataDir, "Claude", "claude_desktop_config.json");

    for (const p of [claudePath, zcodePath, opencodePath, cursorPath, claudeDesktopPath]) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
    }
    fs.writeFileSync(
      claudePath,
      JSON.stringify({
        mcpServers: {
          "claude-fs": { command: "node", args: ["claude.js"], env: { AUTH_TOKEN: "claude-secret" } },
          "gemini-web-mcp": { url: "http://127.0.0.1:48800/mcp" },
          "self-alias": { url: "http://localhost:48800/mcp" },
        },
      }),
      "utf8"
    );
    fs.writeFileSync(
      zcodePath,
      JSON.stringify({ mcp: { servers: { "zcode-http": { type: "http", url: "http://127.0.0.1:3999/mcp" } } } }),
      "utf8"
    );
    fs.writeFileSync(
      opencodePath,
      JSON.stringify({ mcp: { "oc-local": { type: "local", command: ["node", "oc.js"] } } }),
      "utf8"
    );
    fs.writeFileSync(
      claudeDesktopPath,
      JSON.stringify({ mcpServers: { "desktop-sse": { type: "sse", url: "http://127.0.0.1:3998/sse" } } }),
      "utf8"
    );
    fs.writeFileSync(cursorPath, "{ broken json", "utf8");

    const beforeSnapshot = new Map(
      [claudePath, zcodePath, opencodePath, cursorPath, claudeDesktopPath].map((p) => [
        p,
        { content: fs.readFileSync(p, "utf8"), mtimeMs: fs.statSync(p).mtimeMs },
      ])
    );

    const stateDir = makeTempDir();
    const manager = new McpBridgeManager({ stateDir, discoveryHomeDir: homeDir, discoveryAppDataDir: appDataDir });
    managers.push(manager);
    const discovered = manager.discoverLocalAgentMcps();

    for (const [file, snap] of beforeSnapshot) {
      expect(fs.readFileSync(file, "utf8")).toBe(snap.content);
      expect(fs.statSync(file).mtimeMs).toBe(snap.mtimeMs);
    }

    expect(discovered.filteredSelfCount).toBe(2);
    expect(discovered.servers.map((s) => s.config.id).sort()).toEqual([
      "claude-fs",
      "desktop-sse",
      "oc-local",
      "zcode-http",
    ]);
    expect(discovered.warnings.some((w) => w.source === "Cursor")).toBe(true);
    const claudeEntry = discovered.servers.find((s) => s.config.id === "claude-fs")!;
    expect(claudeEntry.config.env?.AUTH_TOKEN).toBe(MASKED_SECRET_VALUE);

    const imported = manager.importDiscovered(discovered.servers);
    expect(imported.imported.length).toBe(4);
    expect(imported.imported.every((s) => s.enabled === false)).toBe(true);
    const diskState = JSON.parse(fs.readFileSync(path.join(stateDir, "mcp-bridges.json"), "utf8")) as {
      servers: Array<{ id: string; env?: Record<string, string> }>;
    };
    expect(diskState.servers.find((s) => s.id === "claude-fs")?.env?.AUTH_TOKEN).toBe("claude-secret");

    const rescan = manager.discoverLocalAgentMcps();
    expect(rescan.servers.every((s) => s.alreadyImported)).toBe(true);
  });

  it("manages stdio process lifecycle, gateway tools, and project context summary end-to-end", { timeout: 30_000 }, async () => {
    const fixtureDir = makeTempDir();
    const { scriptPath, eventLog } = writeStdioFixture(fixtureDir);
    const prompter = new QueuePrompter();
    const hub = createHub(prompter);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    hub.mcpBridge.addServer({
      id: "fixture",
      name: "Fixture Stdio",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      env: { FIXTURE_TOKEN: "123456", BRIDGE_FIXTURE_EVENT_LOG: eventLog },
      approvalPolicy: "read_auto_write_ask",
    });
    hub.mcpBridge.addServer({
      id: "disabled-one",
      name: "Disabled One",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
    });

    await hub.mcpBridge.setServerEnabled("fixture", true);
    const view = hub.mcpBridge.getSnapshot().servers.find((s) => s.id === "fixture")!;
    expect(view.status).toBe("connected");
    expect(view.tools.length).toBe(6);
    expect(view.stderrTail.join("\n")).toContain("fixture-booted");
    expect(view.pid).toBeTruthy();
    const firstPid = view.pid!;
    expect(isProcessAlive(firstPid)).toBe(true);

    const listRes = await mcpRpc(baseUrl, token, 1, "tools/list");
    const toolNames = listRes.result?.tools?.map((t) => t.name);
    expect(toolNames).toContain("list_bridged_tools");
    expect(toolNames).toContain("call_bridged_tool");

    const bridgedList = await callGatewayTool(baseUrl, token, 2, "list_bridged_tools");
    expect(bridgedList.data.count).toBe(6);
    const serverSummary = (bridgedList.data.servers as Array<Record<string, unknown>>)[0];
    expect(serverSummary.serverId).toBe("fixture");
    expect((serverSummary.tools as Array<Record<string, unknown>>)[0].flatToolName).toBeUndefined();

    const ctx = await callGatewayTool(baseUrl, token, 3, "load_project_context");
    expect(ctx.data.mergedText).toContain("已启用本地桥接 MCP 摘要");
    expect(ctx.data.mergedText).toContain("Fixture Stdio");

    const readRes = await callGatewayTool(baseUrl, token, 4, "call_bridged_tool", {
      server: "fixture",
      tool: "read_status",
      arguments: { query: "hello" },
    });
    expect(readRes.isError).toBe(false);
    expect(readRes.raw.result?.content?.[0]?.text).toBe("read-ok:hello:token-len=6");
    expect(prompter.calls.length).toBe(0);
    // Allowed by the service's read-only policy for this one tool: no popup, nothing waited for.
    expect(hub.projectStore.getActivityLog()[0]).toMatchObject({
      tool: "call_bridged_tool:fixture/read_status",
      approvalSource: "mcp_bridge_read_auto",
      waitMs: 0,
      decision: { verdict: "allowed", effect: { kind: "standing", subject: "fixture > read_status" } },
      execution: "succeeded",
    });
    // The preview keeps the whole validated call (service, tool and arguments), not just the upstream part.
    expect(hub.projectStore.getActivityLog()[0].argsPreview).toContain('"tool": "read_status"');

    const emptyRes = await callGatewayTool(baseUrl, token, 5, "call_bridged_tool", {
      server: "fixture",
      tool: "empty_result",
    });
    expect(emptyRes.raw.result?.content?.[0]?.text).toContain("无返回内容");

    const disabledRes = await callGatewayTool(baseUrl, token, 6, "call_bridged_tool", {
      server: "disabled-one",
      tool: "read_status",
    });
    expect(disabledRes.isError).toBe(true);
    expect(disabledRes.data.status).toBe("disabled");
    expect(hub.projectStore.getActivityLog()[0]).toMatchObject({
      status: "blocked",
      approvalSource: "mcp_bridge_disabled",
      decision: { verdict: "denied" },
      execution: "not_run",
    });

    await hub.mcpBridge.setServerEnabled("fixture", false);
    expect(await waitFor(() => !isProcessAlive(firstPid))).toBe(true);
    expect(hub.mcpBridge.getSnapshot().servers.find((s) => s.id === "fixture")?.tools.length).toBe(0);

    await hub.mcpBridge.setServerEnabled("fixture", true);
    const secondPid = hub.mcpBridge.getSnapshot().servers.find((s) => s.id === "fixture")?.pid;
    expect(secondPid).toBeTruthy();
    expect(isProcessAlive(secondPid!)).toBe(true);
    await hub.close();
    expect(await waitFor(() => !isProcessAlive(secondPid!))).toBe(true);
  });

  it("connects to Streamable HTTP MCP servers with custom headers and disconnects cleanly", async () => {
    const { url, seenTokens } = await startMockHttpMcp();
    const manager = new McpBridgeManager({ stateDir: makeTempDir() });
    managers.push(manager);

    manager.addServer({
      id: "remote-http",
      name: "Remote HTTP",
      transport: "streamable-http",
      url,
      headers: { "x-bridge-token": "header-secret-123" },
      enabled: true,
    });
    await manager.setServerEnabled("remote-http", true);

    const view = manager.getSnapshot().servers[0];
    expect(view.status).toBe("connected");
    expect(view.tools.map((t) => t.name)).toEqual(["http_read", "http_write"]);
    expect(view.maskedHeaderKeys).toEqual(["x-bridge-token"]);
    expect(view.headers?.["x-bridge-token"]).toBe(MASKED_SECRET_VALUE);

    const result = await manager.callTool("remote-http", "http_read", { topic: "mcp" });
    expect(result.content[0]).toMatchObject({ type: "text", text: "http-read:mcp" });
    expect(seenTokens).toContain("header-secret-123");
    const topics = ["alpha", "beta", "gamma"];
    const replies = await Promise.all(topics.map((topic) =>
      manager.callTool("remote-http", "http_read", { topic })
    ));
    expect(replies.map((reply) => reply.content[0])).toEqual(
      topics.map((topic) => ({ type: "text", text: `http-read:${topic}` }))
    );

    await manager.setServerEnabled("remote-http", false);
    expect(manager.getSnapshot().servers[0].status).toBe("stopped");
    expect(manager.getSnapshot().servers[0].tools).toEqual([]);
  });

  async function startMockSse(onCall?: (tenant: string, value: string) => void) {
    const sseTokens: string[] = [];
    const transports = new Map<string, SSEServerTransport>();
    const app = express();
    app.use(express.json());
    app.get("/sse", async (req, res) => {
      sseTokens.push(String(req.headers["x-sse-token"] ?? ""));
      const server = new McpServer({ name: "fixture-sse", version: "1.0.0" });
      server.registerTool(
        "sse_ping",
        {
          description: "SSE ping tool",
          annotations: { readOnlyHint: true },
          inputSchema: { value: z.string() },
        },
        async ({ value }) => {
          onCall?.(String(req.headers["x-tenant"]), value);
          return { content: [{ type: "text", text: `sse-pong:${value}` }] };
        }
      );
      const transport = new SSEServerTransport("/messages", res);
      transports.set(transport.sessionId, transport);
      res.on("close", () => {
        transports.delete(transport.sessionId);
        void server.close();
      });
      await server.connect(transport);
    });
    app.post("/messages", async (req, res) => {
      const sessionId = String(req.query.sessionId ?? "");
      const transport = transports.get(sessionId);
      if (!transport) {
        res.status(404).end();
        return;
      }
      await transport.handlePostMessage(req, res, req.body);
    });
    const httpServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    httpServers.push(httpServer);
    const port = (httpServer.address() as { port: number }).port;
    return { url: `http://127.0.0.1:${port}/sse`, sseTokens };
  }

  it("connects to legacy SSE MCP servers with custom EventSource headers and closes cleanly", async () => {
    const { url, sseTokens } = await startMockSse();
    const manager = new McpBridgeManager({ stateDir: makeTempDir() });
    managers.push(manager);
    manager.addServer({
      id: "legacy-sse",
      name: "Legacy SSE",
      transport: "sse",
      url,
      headers: { "x-sse-token": "sse-secret-456" },
      enabled: true,
    });
    await manager.setServerEnabled("legacy-sse", true);
    expect(manager.getServerStatus("legacy-sse")).toBe("connected");
    expect(sseTokens).toContain("sse-secret-456");
    const values = ["alpha", "beta", "gamma"];
    const replies = await Promise.all(values.map((value) =>
      manager.callTool("legacy-sse", "sse_ping", { value })
    ));
    expect(replies.map((reply) => reply.content[0])).toEqual(
      values.map((value) => ({ type: "text", text: `sse-pong:${value}` }))
    );

    const result = await manager.callTool("legacy-sse", "sse_ping", { value: "hi" });
    expect(result.content[0]).toMatchObject({ type: "text", text: "sse-pong:hi" });
    await manager.setServerEnabled("legacy-sse", false);
    expect(manager.getServerStatus("legacy-sse")).toBe("stopped");
  });

  it("restores only previously enabled servers without blocking on individual failures", async () => {
    const stateDir = makeTempDir();
    const fixtureDir = makeTempDir();
    const { scriptPath } = writeStdioFixture(fixtureDir);
    const now = Date.now();
    fs.writeFileSync(
      path.join(stateDir, "mcp-bridges.json"),
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "auto-a",
            name: "Auto A",
            transport: "stdio",
            command: process.execPath,
            args: [scriptPath],
            enabled: true,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "manual-b",
            name: "Manual B",
            transport: "stdio",
            command: process.execPath,
            args: [scriptPath],
            enabled: false,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "broken-http",
            name: "Broken HTTP",
            transport: "streamable-http",
            url: "http://127.0.0.1:9/mcp",
            enabled: true,
            timeoutMs: 2000,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "auto-c",
            name: "Auto C",
            transport: "stdio",
            command: process.execPath,
            args: [scriptPath],
            enabled: true,
            createdAt: now,
            updatedAt: now,
          },
        ],
      }),
      "utf8"
    );

    const hub = createHub(new QueuePrompter(), stateDir);
    await hub.start();
    await hub.mcpBridge.restoreEnabledServers();

    const views = hub.mcpBridge.getSnapshot().servers;
    expect(views.find((s) => s.id === "auto-a")?.status).toBe("connected");
    expect(views.find((s) => s.id === "auto-c")?.status).toBe("connected");
    expect(views.find((s) => s.id === "manual-b")?.status).toBe("stopped");
    expect(views.find((s) => s.id === "manual-b")?.pid).toBeNull();
    expect(views.find((s) => s.id === "broken-http")?.status).toBe("error");
    expect(views.find((s) => s.id === "broken-http")?.lastError).toBeTruthy();

    const pids = views.filter((s) => s.pid).map((s) => s.pid!);
    expect(pids.length).toBe(2);
    await hub.close();
    for (const pid of pids) {
      expect(await waitFor(() => !isProcessAlive(pid))).toBe(true);
    }
  });

  it("blocks configured tools at the gateway, known flat name and upstream entry after refresh", async () => {
    const { scriptPath, eventLog } = writeStdioFixture(makeTempDir());
    const prompter = new QueuePrompter();
    const hub = createHub(prompter);
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    hub.mcpBridge.addServer({
      id: "fixture", name: "Fixture", transport: "stdio", command: process.execPath,
      args: [scriptPath], env: { BRIDGE_FIXTURE_EVENT_LOG: eventLog },
      exposeFlat: true, approvalPolicy: "auto",
    });
    await hub.mcpBridge.setServerEnabled("fixture", true);
    const flatName = "mcp__fixture__read_status";
    expect((await mcpRpc(baseUrl, token, 1, "tools/list")).result?.tools?.map(t => t.name)).toContain(flatName);

    await hub.mcpBridge.updateServer("fixture", { disabledTools: [" read_status ", "read_status", " "] });
    expect(hub.mcpBridge.getSnapshot().servers[0].disabledTools).toEqual(["read_status"]);
    expect(await hub.mcpBridge.testServerConnection("fixture")).toMatchObject({ ok: true, toolsCount: 5 });
    expect((await callGatewayTool(baseUrl, token, 2, "list_bridged_tools")).data.count).toBe(5);
    const names = (await mcpRpc(baseUrl, token, 3, "tools/list")).result?.tools?.map(t => t.name);
    expect(names).not.toContain(flatName);
    expect(names).toHaveLength(18);

    for (const [name, args] of [
      ["call_bridged_tool", { server: "fixture", tool: "read_status" }],
      [flatName, {}],
    ] as const) {
      const result = await callGatewayTool(baseUrl, token, 4, name, args);
      expect(result.isError).toBe(true);
      expect(result.data.status).toBe("disabled");
      expect(hub.projectStore.getActivityLog()[0]).toMatchObject({
        status: "blocked", decision: { verdict: "denied" }, execution: "not_run",
      });
    }
    await expect(hub.mcpBridge.callTool("fixture", "read_status")).rejects.toThrow(/禁用/);
    expect(prompter.calls).toHaveLength(0);
    expect(readEvents(eventLog).filter(event => event.tool === "read_status")).toHaveLength(0);
  });

  it("enforces the managed desktop policy on save, reload and both public call routes", async () => {
    const { scriptPath, eventLog } = writeStdioFixture(makeTempDir(), true);
    const stateDir = makeTempDir();
    const prompter = new QueuePrompter();
    const hub = createHub(prompter, stateDir);
    hub.mcpBridge.addServer({
      id: "desktop", name: "Desktop fixture", transport: "stdio", command: process.execPath,
      args: [scriptPath], env: { BRIDGE_FIXTURE_EVENT_LOG: eventLog },
      desktopControl: { defaultMinutes: 12 },
      exposeFlat: true, approvalPolicy: "auto", readOnlyTools: ["FutureTool"],
      disabledTools: [" PowerShell ", "read_status"], concurrencyMode: "parallel",
    });
    expect(hub.mcpBridge.getSnapshot().servers[0]).toMatchObject({
      enabled: false, approvalPolicy: "ask", concurrencyMode: "serialized",
      desktopControl: { defaultMinutes: 12 },
      disabledTools: ["PowerShell", "read_status", "FileSystem", "Registry", "Process"],
    });
    await hub.mcpBridge.updateServer("desktop", { approvalPolicy: "auto", disabledTools: [] });
    const file = path.join(stateDir, "mcp-bridges.json");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved.servers[0]).toMatchObject({ approvalPolicy: "ask", desktopControl: { defaultMinutes: 12 } });
    saved.servers[0].approvalPolicy = "auto";
    saved.servers[0].disabledTools = [];
    saved.servers[0].desktopControl.grant = { pairingId: "fake" };
    fs.writeFileSync(file, JSON.stringify(saved), "utf8");

    const reloaded = createHub(prompter, stateDir);
    expect(reloaded.mcpBridge.getSnapshot().servers[0]).toMatchObject({
      approvalPolicy: "ask", disabledTools: ["PowerShell", "FileSystem", "Registry", "Process"],
    });
    expect(reloaded.mcpBridge.getSnapshot().servers[0].desktopControl).toEqual({ defaultMinutes: 12 });
    const baseUrl = `http://127.0.0.1:${await reloaded.start()}`;
    const token = await completeOAuthFlow(baseUrl, reloaded.createPairingWindow().code);
    await reloaded.mcpBridge.setServerEnabled("desktop", true);
    const catalog = await callGatewayTool(baseUrl, token, 1, "list_bridged_tools");
    const [{ tools }] = catalog.data.servers as Array<{ tools: Array<{ tool: string; effectiveReadOnly: boolean }> }>;
    expect(tools.find(tool => tool.tool === "PowerShell")).toBeUndefined();
    for (const [name, observed] of [["Snapshot", true], ["Click", false], ["FutureTool", false]] as const) {
      expect(tools.find(tool => tool.tool === name)?.effectiveReadOnly).toBe(observed);
      const res = await callGatewayTool(baseUrl, token, 2, "call_bridged_tool", { server: "desktop", tool: name });
      expect(res.isError).toBe(true);
    }
    const flat = await callGatewayTool(baseUrl, token, 3, "mcp__desktop__Click");
    expect(flat.isError).toBe(true);
    expect(flat.data.status).toBe("blocked");
    expect((await callGatewayTool(baseUrl, token, 4, "call_bridged_tool", {
      server: "desktop", tool: "PowerShell",
    })).data.status).toBe("disabled");
    expect(prompter.calls).toHaveLength(0);
    expect(readEvents(eventLog).filter(event => event.phase === "call")).toHaveLength(0);
  });

  it("stops an active desktop operation immediately and audits the emergency stop", async () => {
    const prompter = new QueuePrompter();
    prompter.enqueue("allow_desktop_control_timed");
    const hub = createHub(prompter, makeTempDir(), { desktopWindowInspector: safeDesktopWindow });
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const events = await addDesktopFixture(hub, "desk");
    const running = callGatewayTool(baseUrl, token, 1, "call_bridged_tool", {
      server: "desk", tool: "SlowClick", arguments: { tag: "kill" },
    });
    expect(await waitFor(() => readEvents(events).some(event => event.tag === "kill"))).toBe(true);
    hub.emergencyStopDesktop();
    expect(hub.getDesktopPermissions().grant).toBeNull();
    expect((await running).data).toMatchObject({ status: "cancelled", code: "stopped" });
    expect(await waitFor(() => readEvents(events).some(event => event.phase === "abort"))).toBe(true);
    expect(hub.projectStore.getActivityLog()).toContainEqual(expect.objectContaining({
      tool: "desktop_emergency_stop", approvalSource: "desktop_stopped", execution: "succeeded",
    }));
  });

  it("separates desktop observation from control and rechecks the window before forwarding", async () => {
    const { scriptPath, eventLog } = writeStdioFixture(makeTempDir(), true);
    let approvalVisible = false;
    const calls: ApprovalPromptRequest[] = [];
    const hub = createHub({ ask: async (request) => {
      calls.push(request);
      if (request.operationType === "desktop_observe") return "allow_desktop_observe_session";
      approvalVisible = true;
      return "allow_once";
    } }, makeTempDir(), { desktopWindowInspector: () => ({
      ...safeDesktopWindow(), approvalVisible,
    }) });
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    hub.mcpBridge.addServer({
      id: "desktop", name: "Desktop fixture", transport: "stdio", command: process.execPath,
      args: [scriptPath], env: { BRIDGE_FIXTURE_EVENT_LOG: eventLog },
      desktopControl: { defaultMinutes: 12 }, exposeFlat: true,
    });
    await hub.mcpBridge.setServerEnabled("desktop", true);
    const call = (id: number, tool: string) => callGatewayTool(baseUrl, token, id, "call_bridged_tool", { server: "desktop", tool });
    expect((await call(1, "Snapshot")).data.text).toBe("Snapshot");
    expect((await callGatewayTool(baseUrl, token, 2, "mcp__desktop__Snapshot")).data.text).toBe("Snapshot");
    const blockedFrozen = await call(3, "Click");
    expect(blockedFrozen.data).toMatchObject({ status: "blocked", code: "frozen", retryable: false });
    expect(calls.map(request => request.operationType)).toEqual(["desktop_observe", "desktop_control"]);
    expect(readEvents(eventLog).filter(event => event.phase === "call").map(event => event.tool)).toEqual(["Snapshot", "Snapshot"]);
  });

  it("scopes observation and timed control to the current pairing and bridge, with one expiring grant", async () => {
    let now = Date.now();
    const prompter = new QueuePrompter();
    const hub = createHub(prompter, makeTempDir(), { desktopWindowInspector: safeDesktopWindow, desktopControlNow: () => now });
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    await addDesktopFixture(hub, "desk-a");
    await addDesktopFixture(hub, "desk-b");
    const tokenA = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const [pairA] = hub.getDesktopPermissions().pairings;
    expect(hub.setDesktopObservation("desk-a", pairA.id, true)).toBe(true);
    const tokenB = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    let request = 0;
    const call = (token: string, server: string, tool: string) =>
      callGatewayTool(baseUrl, token, ++request, "call_bridged_tool", { server, tool });

    expect((await call(tokenA, "desk-a", "Snapshot")).isError).toBe(false);
    expect(prompter.calls).toHaveLength(0);
    expect((await call(tokenB, "desk-a", "Snapshot")).isError).toBe(true);
    expect((await call(tokenA, "desk-b", "Snapshot")).isError).toBe(true);
    expect(hub.setDesktopObservation("desk-a", pairA.id, false)).toBe(true);
    expect((await call(tokenA, "desk-a", "Snapshot")).isError).toBe(true);

    prompter.enqueue("allow_session", "allow_desktop_control_timed");
    expect((await call(tokenA, "desk-a", "Click")).data.code).toBe("prompt_error");
    expect((await call(tokenA, "desk-a", "Click")).isError).toBe(false);
    const a = hub.getSnapshot().desktopPermissions.grant!;
    expect(a).toMatchObject({ serverId: "desk-a", pairingTag: pairA.tag, expiresAt: now + 60_000 });
    expect(a).not.toHaveProperty("pairingId");
    expect((await call(tokenA, "desk-a", "Snapshot")).isError).toBe(false);
    expect((await call(tokenA, "desk-a", "Click")).isError).toBe(false);
    expect(prompter.calls).toHaveLength(5);
    expect((await call(tokenB, "desk-a", "Click")).isError).toBe(true);

    prompter.enqueue("allow_desktop_control_timed");
    expect((await call(tokenB, "desk-b", "Click")).isError).toBe(false);
    const b = hub.getSnapshot().desktopPermissions.grant!;
    expect(b.serverId).toBe("desk-b");
    expect(hub.revokeDesktopGrant(a.id)).toBe(false);
    expect((await call(tokenA, "desk-a", "Click")).isError).toBe(true);
    now += 60_000;
    expect(hub.getSnapshot().desktopPermissions.grant).toBeNull();
    expect((await call(tokenB, "desk-b", "Click")).isError).toBe(true);

    prompter.enqueue("allow_desktop_control_timed");
    expect((await call(tokenB, "desk-b", "Click")).isError).toBe(false);
    hub.revokeAllTokens();
    expect(hub.getSnapshot().desktopPermissions.grant).toBeNull();
    expect(hub.getSnapshot().desktopPermissions.observations).toEqual([]);
  });

  it("serializes across desktop bridges and records cancellation and observation without leaking payloads", async () => {
    const prompter = new QueuePrompter();
    prompter.enqueue("allow_desktop_control_timed", "allow_once");
    const hub = createHub(prompter, makeTempDir(), { desktopWindowInspector: safeDesktopWindow });
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const aEvents = await addDesktopFixture(hub, "desk-a");
    const bEvents = await addDesktopFixture(hub, "desk-b");
    const call = (id: number, server: string, tool: string, args = {}) =>
      callGatewayTool(baseUrl, token, id, "call_bridged_tool", { server, tool, arguments: args });

    const held = call(1, "desk-a", "SlowClick", { tag: "held" });
    expect(await waitFor(() => readEvents(aEvents).some(event => event.phase === "start"))).toBe(true);
    const dispatch = hub.mcpBridge.pendingDesktopDispatch;
    expect(dispatch).toBeDefined();
    const released = vi.fn();
    void dispatch?.then(released);
    const other = call(2, "desk-b", "Click");
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(readEvents(bEvents).filter(event => event.phase === "call")).toEqual([]);
    expect(released).not.toHaveBeenCalled();
    fs.writeFileSync(aEvents + ".release", "");
    expect((await held).isError).toBe(false);
    expect((await other).isError).toBe(false);
    expect(released).toHaveBeenCalledOnce();
    expect(hub.mcpBridge.pendingDesktopDispatch).toBeUndefined();
    fs.unlinkSync(aEvents + ".release");
    expect(readEvents(aEvents).find(event => event.phase === "end")!.at)
      .toBeLessThanOrEqual(readEvents(bEvents).find(event => event.phase === "call")!.at);

    expect((await call(3, "desk-a", "Snapshot")).isError).toBe(false);
    const observation = hub.projectStore.getActivityLog()[0];
    expect(observation).toMatchObject({ approvalSource: "desktop_control_timed", execution: "succeeded" });
    expect(observation.responsePreview).toContain("image/png");
    expect(observation.responsePreview).not.toContain("c2NyZWVuLWRhdGE=");
    expect(observation.responsePreview).not.toContain("private-fake-screen-content");
    const replay = buildActivityReplay(observation, "en-US");
    expect(JSON.stringify(replay)).toContain("Timed desktop control grant");
    expect(JSON.stringify(explainActivity(observation, "zh-CN"))).toContain("临时操控许可");

    const interrupted = call(4, "desk-a", "SlowClick", { tag: "cancel-me" });
    expect(await waitFor(() => readEvents(aEvents).some(event => event.tag === "cancel-me"))).toBe(true);
    const queued = call(5, "desk-a", "Click");
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(hub.revokeDesktopGrant(hub.getDesktopPermissions().grant!.id)).toBe(true);
    expect((await interrupted).data).toMatchObject({ status: "cancelled", code: "revoked" });
    expect((await queued).data).toMatchObject({ status: "blocked", code: "revoked", retryable: false });
    expect(await waitFor(() => readEvents(aEvents).some(event => event.tag === "cancel-me" && event.phase === "abort"))).toBe(true);
    const cancelled = hub.projectStore.getActivityLog().find(entry => entry.execution === "unknown")!;
    expect(cancelled).toMatchObject({ approvalSource: "desktop_control_timed", decision: { desktopBlock: "revoked" } });
    expect(JSON.stringify(buildActivityReplay(cancelled, "en-US"))).toContain("revoked or replaced");
    expect(readEvents(aEvents).filter(event => event.tool === "Click")).toEqual([]);

    prompter.enqueue("allow_desktop_control_timed");
    const stopped = call(6, "desk-a", "SlowClick", { tag: "stop-me" });
    expect(await waitFor(() => readEvents(aEvents).some(event => event.tag === "stop-me"))).toBe(true);
    hub.stopDesktopControl();
    expect((await stopped).data).toMatchObject({ status: "cancelled", code: "stopped" });
    expect(await waitFor(() => readEvents(aEvents).some(event => event.tag === "stop-me" && event.phase === "abort"))).toBe(true);
    expect(hub.getDesktopPermissions().grant).toBeNull();
  }, 20_000);

  it("rejects a new desktop call immediately while an approval occupies the queue", async () => {
    let approvalVisible = false;
    const gate = deferred<ApprovalDecision>();
    const opened = deferred<void>();
    const hub = createHub({ ask: async () => {
      approvalVisible = true;
      opened.resolve();
      const answer = await gate.promise;
      approvalVisible = false;
      return answer;
    } }, makeTempDir(), {
      desktopWindowInspector: () => ({ ...safeDesktopWindow(), approvalVisible }),
    });
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const events = await addDesktopFixture(hub, "desk");
    const call = (id: number) => callGatewayTool(baseUrl, token, id, "call_bridged_tool", { server: "desk", tool: "Click" });
    const pending = call(1);
    await opened.promise;
    try {
      const second = call(2);
      const immediate = await Promise.race([second, new Promise<null>(resolve => setTimeout(() => resolve(null), 500))]);
      expect(immediate?.data.code).toBe("frozen");
      const entry = hub.projectStore.getActivityLog()[0];
      expect(entry).toMatchObject({
        decision: { desktopBlock: "frozen", desktopGuardStage: "before_enqueue" }, status: "blocked", execution: "not_run",
      });
      expect(JSON.stringify(buildActivityReplay(entry, "en-US"))).toContain("approval window is visible");
      expect(JSON.stringify(explainActivity(entry, "zh-CN"))).toContain("审批窗可见");
    } finally {
      gate.resolve("deny");
      await pending;
    }
    expect(readEvents(events).filter(event => event.phase === "call")).toEqual([]);
  });

  it("blocks protected coordinates, targets and foreground windows without calling the upstream", async () => {
    const ask = vi.fn(async (): Promise<ApprovalDecision> => "allow_once");
    let snapshot: import("../src/core/desktop-control.js").DesktopWindowInspection | null = safeDesktopWindow();
    let finalSnapshot: typeof snapshot | undefined;
    const hub = createHub({ ask }, makeTempDir(), {
      desktopWindowInspector: ({ stage }) => stage === "before_enqueue"
        ? safeDesktopWindow()
        : Promise.resolve(stage === "before_forward" && finalSnapshot !== undefined ? finalSnapshot : snapshot),
    });
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const events = await addDesktopFixture(hub, "desk");
    const call = (id: number, args: Record<string, unknown> = {}) =>
      callGatewayTool(baseUrl, token, id, "call_bridged_tool", { server: "desk", tool: "Click", arguments: args });

    snapshot = { ...safeDesktopWindow(), hubWindows: [{ x: -400, y: -200, width: 100, height: 100 }] };
    expect((await call(1, { moves: [{ loc: [[0, 0], [-399, -199]] }] })).data.code).toBe("protected");
    expect((await call(2, { target: { title: "Gemini Web MCP 配对授权 - Microsoft Edge" } })).data.code).toBe("protected");
    expect((await call(3, { loc: { x: -400, y: -200 } })).data.code).toBe("protected");

    for (const [index, foreground] of [
      { processName: "chrome.exe", title: "与 Gemini 对话 - Google Chrome" },
      { processName: "msedge.exe", title: "Gemini Web MCP 配对授权 - Microsoft Edge" },
      { processName: "Gemini Web MCP.exe", title: "Settings" },
      null,
    ].entries()) {
      snapshot = { ...safeDesktopWindow(), foreground };
      expect((await call(4 + index)).data.code).toBe(foreground ? "protected" : "unavailable");
    }
    expect(ask).not.toHaveBeenCalled();
    snapshot = safeDesktopWindow();
    finalSnapshot = null;
    expect((await call(8)).data.code).toBe("unavailable");
    finalSnapshot = { ...safeDesktopWindow(), foreground: { processName: "chrome.exe", title: "Google Gemini" } };
    expect((await call(9)).data.code).toBe("protected");
    const entry = hub.projectStore.getActivityLog()[0];
    expect(entry).toMatchObject({ decision: { desktopGuardStage: "before_forward" }, execution: "not_run" });
    expect(JSON.stringify(buildActivityReplay(entry, "en-US"))).toContain("Before upstream dispatch");
    expect(JSON.stringify(buildActivityReplay(entry, "zh-CN"))).toContain("转发上游前");
    expect(ask).toHaveBeenCalledTimes(2);
    expect(readEvents(events).filter(event => event.phase === "call")).toEqual([]);
  });

  it("drops stale desktop approvals after a tool is disabled and revalidates expiry at dispatch", async () => {
    let now = Date.now();
    let expireBeforeSend = false;
    let protectedTarget = false;
    const gate = deferred<ApprovalDecision>();
    const opened = deferred<void>();
    const asks: ApprovalPromptRequest[] = [];
    const hub = createHub({ ask: async request => {
      asks.push(request);
      if (asks.length === 1) {
        opened.resolve();
        return gate.promise;
      }
      return "allow_desktop_control_timed";
    } }, makeTempDir(), {
      desktopControlNow: () => now,
      desktopWindowInspector: ({ stage }) => {
        if (expireBeforeSend && stage === "before_forward") now += 60_000;
        return { ...safeDesktopWindow(), protectedTarget };
      },
    });
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const eventLog = await addDesktopFixture(hub, "desk");
    const click = (id: number) => callGatewayTool(baseUrl, token, id, "call_bridged_tool", { server: "desk", tool: "Click" });
    const pending = click(1);
    await opened.promise;
    try {
      await hub.mcpBridge.updateServer("desk", { disabledTools: ["Click"] });
    } finally {
      gate.resolve("allow_desktop_control_timed");
    }
    expect((await pending).data.code).toBe("tool_disabled");
    expect(hub.getDesktopPermissions().grant).toBeNull();
    expect(readEvents(eventLog).filter(event => event.tool === "Click")).toEqual([]);

    await hub.mcpBridge.updateServer("desk", { disabledTools: [] });
    protectedTarget = true;
    expect((await click(2)).data.code).toBe("protected");
    expect(JSON.stringify(buildActivityReplay(hub.projectStore.getActivityLog()[0], "en-US"))).toContain("Target window is protected");
    expect(asks).toHaveLength(1);
    protectedTarget = false;
    expect((await click(3)).isError).toBe(false);
    expireBeforeSend = true;
    expect((await click(4)).data.code).toBe("expired");
    expect(asks).toHaveLength(2);
    expect(readEvents(eventLog).filter(event => event.tool === "Click")).toHaveLength(1);
    expect(hub.getDesktopPermissions().grant).toBeNull();
  });

  it("clears the desktop observation switch on stop and invalidates an approved request on disconnect", async () => {
    const gate = deferred<ApprovalDecision>();
    const opened = deferred<void>();
    const hub = createHub({ ask: async () => {
      opened.resolve();
      return gate.promise;
    } }, makeTempDir(), { desktopWindowInspector: safeDesktopWindow });
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const eventLog = await addDesktopFixture(hub, "desk");
    const [pairing] = hub.getDesktopPermissions().pairings;
    expect(hub.setDesktopObservation("desk", pairing.id, true)).toBe(true);
    // The explicit stop must publish a new snapshot even without a timed control grant.
    await new Promise<void>(resolve => queueMicrotask(resolve));
    const stopped = vi.fn();
    hub.on("state-changed", stopped);
    hub.stopDesktopControl();
    await new Promise<void>(resolve => queueMicrotask(resolve));
    hub.off("state-changed", stopped);
    expect(stopped).toHaveBeenCalled();
    expect(hub.getDesktopPermissions().observations).toEqual([]);

    const click = callGatewayTool(baseUrl, token, 1, "call_bridged_tool", { server: "desk", tool: "Click" });
    await opened.promise;
    try {
      const [connection] = hub.getSnapshot().authConnections.connections;
      expect(hub.revokeAuthConnection(connection.id)).not.toBeNull();
    } finally {
      gate.resolve("allow_desktop_control_timed");
    }
    expect((await click).data.code).toBe("disconnected");
    expect(hub.getDesktopPermissions().grant).toBeNull();
    expect(hub.setDesktopObservation("desk", pairing.id, true)).toBe(false);
    expect(readEvents(eventLog).filter(event => event.tool === "Click")).toEqual([]);
  });

  it("audits a tool disabled while its approval was pending as blocked before forwarding", async () => {
    const { scriptPath, eventLog } = writeStdioFixture(makeTempDir());
    let approve!: (decision: ApprovalDecision) => void;
    const answer = new Promise<ApprovalDecision>(resolve => { approve = resolve; });
    let notifyPrompt!: () => void;
    const prompted = new Promise<void>(resolve => { notifyPrompt = resolve; });
    const hub = createHub({ ask: async () => { notifyPrompt(); return answer; } });
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    hub.mcpBridge.addServer({
      id: "fixture", name: "Fixture", transport: "stdio", command: process.execPath,
      args: [scriptPath], env: { BRIDGE_FIXTURE_EVENT_LOG: eventLog }, approvalPolicy: "ask",
    });
    await hub.mcpBridge.setServerEnabled("fixture", true);
    const call = callGatewayTool(baseUrl, token, 1, "call_bridged_tool", { server: "fixture", tool: "read_status" });
    await prompted;
    try {
      await hub.mcpBridge.updateServer("fixture", { disabledTools: ["read_status"] });
    } finally {
      approve("allow_session");
    }
    expect((await call).data.status).toBe("disabled");
    expect(hub.projectStore.getActivityLog()[0]).toMatchObject({
      status: "blocked", decision: { verdict: "denied" }, execution: "not_run",
    });
    expect(hub.mcpBridge.getSessionGrantsCount()).toBe(0);
    expect(readEvents(eventLog).filter(event => event.tool === "read_status")).toHaveLength(0);
  });

  it("exposes flat tools with raw upstream JSON Schema and dispatches flat calls through approval", async () => {
    const fixtureDir = makeTempDir();
    const { scriptPath } = writeStdioFixture(fixtureDir);
    const prompter = new QueuePrompter();
    const hub = createHub(prompter);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    hub.mcpBridge.addServer({
      id: "flatfs",
      name: "Flat FS",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      exposeFlat: true,
      enabled: true,
    });
    await hub.mcpBridge.setServerEnabled("flatfs", true);

    const listRes = await mcpRpc(baseUrl, token, 1, "tools/list");
    const tools = listRes.result?.tools ?? [];
    const flatNames = tools.map((t) => t.name);
    expect(flatNames).toContain("load_project_context");
    expect(flatNames).toContain("mcp__flatfs__read_status");
    expect(flatNames).toContain("mcp__flatfs__nested_schema");

    const nested = tools.find((t) => t.name === "mcp__flatfs__nested_schema") as {
      inputSchema: {
        required?: string[];
        properties: { filter: { properties: { mode: { enum: string[] }; tags: { type: string } } } };
      };
    };
    expect(nested.inputSchema.required).toContain("filter");
    expect(nested.inputSchema.properties.filter.properties.mode.enum).toEqual(["alpha", "beta"]);
    expect(nested.inputSchema.properties.filter.properties.tags.type).toBe("array");

    const bridgedList = await callGatewayTool(baseUrl, token, 2, "list_bridged_tools", { server: "flatfs" });
    const listedTools = (bridgedList.data.servers as Array<{ tools: Array<{ flatToolName: string }> }>)[0].tools;
    expect(listedTools.map((t) => t.flatToolName)).toContain("mcp__flatfs__nested_schema");

    const nestedCall = await callGatewayTool(baseUrl, token, 3, "mcp__flatfs__nested_schema", {
      filter: { mode: "beta", tags: ["x", "y"] },
      limit: 3,
    });
    expect(nestedCall.isError).toBe(false);
    expect(nestedCall.raw.result?.content?.[0]?.text).toBe("nested-ok:beta:x,y:3");
    expect(prompter.calls.length).toBe(0);

    prompter.enqueue("allow_once");
    const writeCall = await callGatewayTool(baseUrl, token, 4, "mcp__flatfs__write_note", {
      text: "hello-flat",
      apiKey: "flat-secret-key",
    });
    expect(writeCall.isError).toBe(false);
    expect(writeCall.raw.result?.content?.[0]?.text).toBe("write-ok:hello-flat");
    expect(prompter.calls.length).toBe(1);
    expect(prompter.calls[0].operationType).toBe("mcp_bridge");
    expect(prompter.calls[0].argsPreview).toContain(MASKED_SECRET_VALUE);
    expect(prompter.calls[0].argsPreview).not.toContain("flat-secret-key");
  });

  it("aligns flat readOnlyHint with effective read-only classification including readOnlyTools whitelist", async () => {
    const fixtureDir = makeTempDir();
    const { scriptPath } = writeStdioFixture(fixtureDir);
    const prompter = new QueuePrompter();
    const hub = createHub(prompter);
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    hub.mcpBridge.addServer({
      id: "flatro",
      name: "Flat RO",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      exposeFlat: true,
      enabled: true,
      approvalPolicy: "read_auto_write_ask",
      readOnlyTools: ["write_note"],
    });
    await hub.mcpBridge.setServerEnabled("flatro", true);

    const listRes = await mcpRpc(baseUrl, token, 1, "tools/list");
    const flatByName = new Map((listRes.result?.tools ?? []).map(t => [t.name, t]));
    expect((flatByName.get("mcp__flatro__read_status") as { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint).toBe(true);
    // Upstream omitted readOnlyHint for write_note, but local readOnlyTools marks it read-only: flat annotation aligns.
    expect((flatByName.get("mcp__flatro__write_note") as { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint).toBe(true);
    expect((flatByName.get("mcp__flatro__slow_echo") as { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint).toBe(false);

    // Upstream declaration stays untouched in hub's own inspection views.
    const snapshotTool = hub.mcpBridge.getSnapshot().servers.find(s => s.id === "flatro")!
      .tools.find(t => t.name === "write_note")!;
    expect(snapshotTool.readOnlyHint).toBe(false);
    expect(snapshotTool.effectiveReadOnly).toBe(true);
  });

  it("avoids foreground Gemini false positives for non-window and named App tools and returns non-retryable block guidance", async () => {
    const { scriptPath, eventLog } = writeStdioFixture(makeTempDir(), true, ["App", "Clipboard", "Notification"]);
    const asks: ApprovalPromptRequest[] = [];
    const hub = createHub({
      ask: async request => {
        asks.push(request);
        return "allow_once";
      },
    }, makeTempDir(), {
      systemLocale: "zh-CN",
      desktopWindowInspector: () => ({
        approvalVisible: false,
        hubWindows: [{ x: 2400, y: 100, width: 1200, height: 800 }],
        foreground: { processName: "chrome.exe", title: "Gemini - Google Chrome" },
        protectedTarget: false,
      }),
    });
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    hub.mcpBridge.addServer({
      id: "desk",
      name: "Windows-MCP",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      env: { BRIDGE_FIXTURE_EVENT_LOG: eventLog },
      desktopControl: { defaultMinutes: 10 },
      approvalPolicy: "ask",
      exposeFlat: true,
      disabledTools: ["PowerShell", "FileSystem", "Registry", "Process"],
    });
    await hub.mcpBridge.setServerEnabled("desk", true);
    let seq = 0;
    const call = (tool: string, args: Record<string, unknown> = {}) =>
      callGatewayTool(baseUrl, token, ++seq, "call_bridged_tool", { server: "desk", tool, arguments: args });

    // 1. Keyboard/mouse injection while Gemini chat page is foreground: blocked before approval with actionable guidance.
    const clickBlocked = await call("Click", { loc: [10, 20] });
    expect(clickBlocked.isError).toBe(true);
    expect(clickBlocked.data).toMatchObject({
      status: "blocked", code: "protected", blockDetail: "foreground_gemini",
      retryable: false, approvalCannotOverride: true,
    });
    expect(clickBlocked.data.guidance).toContain("App");
    expect(clickBlocked.data.guidance).toContain("switch");
    expect(clickBlocked.data.reason).toContain("当前前台窗口是 Gemini 对话页");
    expect(asks).toHaveLength(0);

    // 2. Notification (even with "Gemini" in its toast title), clipboard and App switch run without foreground false positives.
    for (const [tool, args] of [
      ["Notification", { title: "Gemini", message: "done", app_id: "Test.App" }],
      ["Clipboard", { mode: "get" }],
      ["App", { mode: "switch", name: "Notepad" }],
    ] as const) {
      const res = await call(tool, args);
      expect(res.isError, `${tool} should reach upstream`).toBe(false);
      expect(res.data.text).toBe(tool);
    }
    expect(asks).toHaveLength(3);
    for (const request of asks) {
      expect(request.detail).toContain("安全红线");
    }

    // 3. App pointing at protected target, or resizing unnamed active window (Gemini), stays blocked.
    const appTargetBlocked = await call("App", { mode: "switch", name: "Gemini" });
    expect(appTargetBlocked.data).toMatchObject({ status: "blocked", code: "protected", blockDetail: "argument_target" });
    const appResizeBlocked = await call("App", { mode: "resize" });
    expect(appResizeBlocked.data).toMatchObject({ status: "blocked", code: "protected", blockDetail: "foreground_gemini" });
    expect(asks).toHaveLength(3);

    const calls = readEvents(eventLog).filter(event => event.phase === "call").map(event => event.tool);
    expect(calls).toEqual(["Notification", "Clipboard", "App"]);
    expect(hub.projectStore.getActivityLog()[0]).toMatchObject({
      status: "blocked", decision: { desktopBlock: "protected" }, execution: "not_run",
    });
  });

  it("enforces read_auto_write_ask with deny, allow_once, allow_session, readOnlyTools whitelist, and grant clearing", async () => {
    const fixtureDir = makeTempDir();
    const { scriptPath } = writeStdioFixture(fixtureDir);
    const prompter = new QueuePrompter();
    const hub = createHub(prompter);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    hub.mcpBridge.addServer({
      id: "policy-fs",
      name: "Policy FS",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      enabled: true,
    });
    await hub.mcpBridge.setServerEnabled("policy-fs", true);

    prompter.enqueue("deny", "allow_once", "allow_session");
    const denied = await callGatewayTool(baseUrl, token, 1, "call_bridged_tool", {
      server: "policy-fs",
      tool: "write_note",
      arguments: { text: "nope" },
    });
    expect(denied.data.status).toBe("denied");
    expect(prompter.calls.length).toBe(1);
    expect(hub.projectStore.getActivityLog()[0]).toMatchObject({
      approvalSource: "deny",
      decision: { verdict: "denied", prompt: { timeoutSeconds: 15 } },
      execution: "not_run",
    });

    const once = await callGatewayTool(baseUrl, token, 2, "call_bridged_tool", {
      server: "policy-fs",
      tool: "write_note",
      arguments: { text: "once", apiKey: "write-secret" },
    });
    expect(once.isError).toBe(false);
    expect(once.raw.result?.content?.[0]?.text).toBe("write-ok:once");
    expect(prompter.calls.length).toBe(2);
    expect(prompter.calls[1].argsPreview).not.toContain("write-secret");
    expect(hub.mcpBridge.getSnapshot().sessionGrantsCount).toBe(0);

    const session = await callGatewayTool(baseUrl, token, 3, "call_bridged_tool", {
      server: "policy-fs",
      tool: "write_note",
      arguments: { text: "session" },
    });
    expect(session.isError).toBe(false);
    expect(session.raw.result?.content?.[0]?.text).toBe("write-ok:session");
    expect(prompter.calls.length).toBe(3);
    expect(hub.mcpBridge.getSnapshot().sessionGrantsCount).toBe(1);
    // The popup covered this call only; the session grant it created is recorded as issued.
    expect(hub.projectStore.getActivityLog()[0]).toMatchObject({
      approvalSource: "allow_session",
      decision: {
        verdict: "allowed",
        effect: { kind: "single" },
        prompt: { timeoutSeconds: 15 },
        issued: { kind: "session", subject: "policy-fs > write_note" },
      },
      execution: "succeeded",
    });

    const cachedSession = await callGatewayTool(baseUrl, token, 4, "call_bridged_tool", {
      server: "policy-fs",
      tool: "write_note",
      arguments: { text: "session-2" },
    });
    expect(cachedSession.isError).toBe(false);
    expect(prompter.calls.length).toBe(3);
    expect(hub.projectStore.getActivityLog()[0]).toMatchObject({
      approvalSource: "mcp_bridge_session",
      waitMs: 0,
      decision: { verdict: "allowed", effect: { kind: "session", subject: "policy-fs > write_note" } },
      execution: "succeeded",
    });

    hub.mcpBridge.clearSessionGrants();
    await hub.mcpBridge.updateServer("policy-fs", { readOnlyTools: ["write_note"] });
    const whitelisted = await callGatewayTool(baseUrl, token, 5, "call_bridged_tool", {
      server: "policy-fs",
      tool: "write_note",
      arguments: { text: "whitelisted" },
    });
    expect(whitelisted.isError).toBe(false);
    expect(prompter.calls.length).toBe(3);
    expect(hub.projectStore.getActivityLog()[0]).toMatchObject({
      approvalSource: "mcp_bridge_read_auto",
      decision: { verdict: "allowed", effect: { kind: "standing", subject: "policy-fs > write_note" } },
      execution: "succeeded",
    });

    const clearRes = await fetch(`${baseUrl}/admin/approvals/clear`, {
      method: "POST",
      headers: { authorization: `Bearer ${hub.adminToken}` },
    });
    expect(clearRes.status).toBe(200);
    expect(hub.mcpBridge.getSnapshot().sessionGrantsCount).toBe(0);
  });

  it("scopes approvals to a pairing and invalidates them on target or policy changes", async () => {
    const prompter = new QueuePrompter();
    prompter.enqueue("allow_session", "deny", "allow_session", "deny");
    const hub = createHub(prompter);
    const base = `http://127.0.0.1:${await hub.start()}`;
    const first = await completeOAuthFlow(base, hub.createPairingWindow().code);
    const second = await completeOAuthFlow(base, hub.createPairingWindow().code);
    const bridge = hub.mcpBridge;
    const { url } = await startMockHttpMcp();
    bridge.addServer({ id: "shared", name: "Shared", transport: "streamable-http", url, approvalPolicy: "ask" });
    await bridge.setServerEnabled("shared", true);
    const write = (token: string) => callGatewayTool(base, token, 1, "call_bridged_tool", {
      server: "shared", tool: "http_write", arguments: { value: "test" },
    });
    expect((await write(first)).data.text).toBe("http-write:test");
    expect((await write(first)).data.text).toBe("http-write:test");
    expect((await write(second)).data.status).toBe("denied");
    expect(prompter.calls).toHaveLength(2);
    await bridge.updateServer("shared", { url: (await startMockHttpMcp()).url });
    expect(bridge.getSessionGrantsCount()).toBe(0);
    expect((await write(first)).data.text).toBe("http-write:test");
    await bridge.updateServer("shared", { approvalPolicy: "read_auto_write_ask" });
    expect((await write(first)).data.status).toBe("denied");
    expect(prompter.calls).toHaveLength(4);
  });

  it("rejects approval completed after a target change and never grants the replacement", async () => {
    const replacement = await startMockHttpMcp();
    const prompter = new QueuePrompter();
    const hub = createHub(prompter);
    const base = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(base, hub.createPairingWindow().code);
    const bridge = hub.mcpBridge;
    bridge.addServer({
      id: "changing", name: "Changing", transport: "streamable-http",
      url: (await startMockHttpMcp()).url, approvalPolicy: "ask",
    });
    await bridge.setServerEnabled("changing", true);
    prompter.ask = async () => {
      await bridge.updateServer("changing", { url: replacement.url });
      return "allow_session";
    };
    const result = await callGatewayTool(base, token, 1, "call_bridged_tool", {
      server: "changing", tool: "http_write", arguments: { value: "test" },
    });
    expect(result.isError).toBe(true);
    expect(result.data.reason).toContain("授权已变更");
    expect(bridge.getSessionGrantsCount()).toBe(0);
  });

  it("retires an initializing connection when its target changes", async () => {
    let release!: () => void;
    let started = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const old = await startMockHttpMcp(async () => { started = true; await gate; });
    const next = await startMockHttpMcp();
    const bridge = new McpBridgeManager({ stateDir: makeTempDir() });
    managers.push(bridge);
    bridge.addServer({ id: "race", name: "Race", transport: "streamable-http", url: old.url });
    const enabling = bridge.setServerEnabled("race", true);
    try {
      expect(await waitFor(() => started)).toBe(true);
      await bridge.updateServer("race", { url: next.url });
    } finally {
      release();
    }
    await enabling;
    expect(bridge.getServerStatus("race")).toBe("connected");
    const count = next.seenTokens.length;
    await bridge.callTool("race", "http_read", { topic: "new" });
    expect(next.seenTokens).toHaveLength(count + 1);
  }, 10000);

  it("drops queued calls after revocation without interrupting the running call", async () => {
    const bridge = new McpBridgeManager({ stateDir: makeTempDir() });
    managers.push(bridge);
    const { scriptPath, eventLog } = writeStdioFixture(makeTempDir());
    bridge.addServer({
      id: "queue", name: "Queue", transport: "stdio", command: process.execPath,
      args: [scriptPath], env: { BRIDGE_FIXTURE_EVENT_LOG: eventLog },
    });
    await bridge.setServerEnabled("queue", true);
    const active = bridge.callTool("queue", "slow_echo", { tag: "active", delayMs: 0, waitForRelease: true });
    const queued = bridge.callTool("queue", "slow_echo", { tag: "queued", delayMs: 0 });
    const rejected = expect(queued).rejects.toThrow("授权已变更");
    const controller = new AbortController();
    const cancelled = bridge.callTool("queue", "slow_echo", { tag: "cancelled", delayMs: 0 },
      bridge.approvalRevision("queue"), controller.signal);
    const aborted = expect(cancelled).rejects.toThrow("排队中的调用已取消");
    controller.abort();
    try {
      expect(await waitFor(() => readEvents(eventLog).some((e) => e.tag === "active"))).toBe(true);
      await aborted;
      bridge.clearSessionGrants("queue");
    } finally {
      fs.writeFileSync(eventLog + ".release", "");
    }
    await Promise.all([active, rejected]);
    expect(readEvents(eventLog).some((e) => e.tag === "queued" || e.tag === "cancelled")).toBe(false);
  });

  it.each(["serialized", "parallel"] as const)(
    "isolates simultaneous project contexts on one OAuth pairing with %s upstream calls",
    async (concurrencyMode) => {
      const prompt = new QueuePrompter();
      const hub = createHub(prompt);
      const base = `http://127.0.0.1:${await hub.start()}`;
      const token = await completeOAuthFlow(base, hub.createPairingWindow().code);
      const other = await completeOAuthFlow(base, hub.createPairingWindow().code);
      const rpc = (name: string, args: Record<string, unknown> = {}, auth = token) =>
        callGatewayTool(base, auth, 7, name, args);
      const root = makeTempDir();
      const child = path.join(root, "nested");
      fs.mkdirSync(child);
      const projects = [root, child].map(dir => hub.projectStore.addProject(dir));
      const ids = ["alpha", "beta", "common"];
      const fixtures = ids.map(() => writeStdioFixture(makeTempDir()));
      for (const [i, id] of ids.entries()) {
        hub.mcpBridge.addServer({
          id, name: id, transport: "stdio", command: process.execPath,
          args: [fixtures[i].scriptPath], env: { BRIDGE_FIXTURE_EVENT_LOG: fixtures[i].eventLog },
          scope: projects[i] ? { kind: "project", root: projects[i].rootPath } : { kind: "global" },
          approvalPolicy: "auto", concurrencyMode, exposeFlat: true,
        });
      }
      await Promise.all(ids.map(id => hub.mcpBridge.setServerEnabled(id, true)));
      const global = await rpc("load_project_context");
      expect(global.data.mergedText).not.toMatch(/alpha|beta/);
      const flat = await mcpRpc(base, token, 7, "tools/list");
      const names = flat.result?.tools?.map(t => t.name);
      expect(names).toContain("mcp__common__slow_echo");
      expect(names?.some(name => /alpha|beta/.test(String(name)))).toBe(false);
      const guessed = await rpc("mcp__beta__slow_echo", { tag: "guess", delayMs: 0 });
      expect(guessed.isError || !!guessed.raw.error).toBe(true);
      const contexts = await Promise.all(projects.map(async (p, i) => {
        const ctx = await rpc("load_project_context", { project: p.id });
        expect(ctx.data.mergedText).toContain(ids[i]);
        expect(ctx.data.mergedText).not.toContain(ids[1 - i]);
        expect(ctx.data.projectContext).toEqual(expect.any(String));
        return ctx.data.projectContext as string;
      }));
      expect(contexts[0]).not.toEqual(contexts[1]);
      const list = async (projectContext?: string) => {
        const res = await rpc("list_bridged_tools", { projectContext });
        return (res.data.servers as { serverId: string }[]).map(s => s.serverId).sort();
      };
      expect(await Promise.all([list(contexts[0]), list(contexts[1]), list()]))
        .toEqual([["alpha", "common"], ["beta", "common"], ["common"]]);
      const echo = (i: number, tag: string, projectContext?: string, auth = token, waitForRelease = false) =>
        rpc("call_bridged_tool", { server: ids[i], tool: "slow_echo", projectContext,
          arguments: { tag, delayMs: 0, waitForRelease } }, auth);
      const denied = await Promise.all([
        echo(0, "missing"), echo(1, "cross", contexts[0]), echo(0, "cross", contexts[1]),
        echo(0, "stolen", contexts[0], other), echo(0, "fake", projects[0].id),
      ]);
      expect(denied.every(x => x.isError)).toBe(true);
      expect(prompt.calls).toHaveLength(0);
      const held = echo(0, "held", contexts[0], token, true);
      try {
        expect(await waitFor(() => readEvents(fixtures[0].eventLog).some(e => e.tag === "held"))).toBe(true);
        expect((await echo(1, "independent", contexts[1])).data.text).toBe("slow-ok:independent");
      } finally {
        fs.writeFileSync(fixtures[0].eventLog + ".release", "");
      }
      expect((await held).data.text).toBe("slow-ok:held");
      const tags = Array.from({ length: 32 }, (_, i) => "overlap-" + i);
      const responses = await Promise.all(tags.map((tag, i) => echo(i % 2, tag, contexts[i % 2])));
      expect(responses.map(x => x.data.text)).toEqual(tags.map(tag => "slow-ok:" + tag));
      for (const i of [0, 1]) {
        const seen = readEvents(fixtures[i].eventLog).filter(e => e.phase === "start");
        expect(seen.map(e => e.tag).sort()).toEqual(
          [i ? "independent" : "held", ...tags.filter((_, j) => j % 2 === i)].sort()
        );
      }
      expect(readEvents(fixtures[0].eventLog)[0].pid).not.toBe(readEvents(fixtures[1].eventLog)[0].pid);
      hub.projectStore.updateProject(projects[0].id, { readMode: "deny" });
      expect((await rpc("load_project_context", { project: projects[0].id })).isError).toBe(true);
      hub.projectStore.updateProject(projects[0].id, { readMode: "auto" });
      expect((await echo(0, "revoked", contexts[0])).isError).toBe(true);
      expect((await echo(1, "still-live", contexts[1])).data.text).toBe("slow-ok:still-live");
      hub.projectStore.removeProject(projects[1].id);
      expect((await rpc("list_bridged_tools", { projectContext: contexts[1] })).isError).toBe(true);
      expect(JSON.stringify(hub.projectStore.getActivityLog())).not.toContain(contexts[0]);
    }, 30_000
  );

  it.each(["streamable-http", "sse"] as const)(
    "routes concurrent projects to independent credentials at one %s endpoint",
    async (transport) => {
      const received: string[] = [];
      const observe = (tenant: string, tag: string) => received.push(tenant + "/" + tag);
      const http = transport === "streamable-http";
      const { url } = http ? await startMockHttpMcp(undefined, observe) : await startMockSse(observe);
      const hub = createHub(new QueuePrompter());
      const base = `http://127.0.0.1:${await hub.start()}`;
      const token = await completeOAuthFlow(base, hub.createPairingWindow().code);
      const tenants = ["east", "west"];
      const contexts = await Promise.all(tenants.map(async id => {
        const project = hub.projectStore.addProject(makeTempDir());
        hub.mcpBridge.addServer({
          id, name: "Shared endpoint", transport, url, headers: { "x-tenant": id },
          scope: { kind: "project", root: project.rootPath }, approvalPolicy: "auto",
        });
        await hub.mcpBridge.setServerEnabled(id, true);
        const ctx = await callGatewayTool(base, token, 9, "load_project_context", { project: project.id });
        return ctx.data.projectContext;
      }));
      const calls = Array.from({ length: 16 }, (_, i) => ({ tag: "payload-" + i, tenant: i % 2 }));
      await Promise.all(calls.map(async ({ tag, tenant }) => {
        const invoke = (index: number) => callGatewayTool(base, token, 9, "call_bridged_tool", {
          server: tenants[index], tool: http ? "http_read" : "sse_ping", projectContext: contexts[tenant],
          arguments: http ? { topic: tag } : { value: tag },
        });
        const [allowed, blocked] = await Promise.all([invoke(tenant), invoke(1 - tenant)]);
        expect(allowed.data.text).toBe((http ? "http-read:" : "sse-pong:") + tag);
        expect(blocked.isError).toBe(true);
      }));
      expect(received.sort()).toEqual(calls.map(c => tenants[c.tenant] + "/" + c.tag).sort());
    }, 15_000
  );

  it("requires sustained project read permission and rejects a malformed project scope", async () => {
    const prompt = new QueuePrompter();
    const hub = createHub(prompt);
    const base = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(base, hub.createPairingWindow().code);
    const project = hub.projectStore.addProject(makeTempDir());
    hub.projectStore.updateProject(project.id, { readMode: "ask" });
    const otherProject = hub.projectStore.addProject(makeTempDir());
    hub.projectStore.updateProject(otherProject.id, { name: project.name });
    const ambiguous = await callGatewayTool(base, token, 1, "load_project_context", { project: project.name });
    expect(ambiguous.data.status).toBe("ambiguous");
    expect(ambiguous.data.projectContext).toBeUndefined();
    expect(() => hub.mcpBridge.addServer({
      name: "broken", id: "broken", command: "node", transport: "stdio",
      scope: { kind: "project", root: " " },
    })).toThrow("归属无效");
    expect(hub.mcpBridge.listConfigs()).toHaveLength(0);
    const load = () => callGatewayTool(base, token, 1, "load_project_context", { project: project.id });
    prompt.enqueue("deny", "allow_once", "allow_session");
    expect((await load()).data.status).toBe("denied");
    expect((await load()).data.projectContext).toBeUndefined();
    const ctx = (await load()).data.projectContext;
    expect(ctx).toEqual(expect.any(String));
    const other = await completeOAuthFlow(base, hub.createPairingWindow().code);
    expect((await callGatewayTool(base, other, 1, "load_project_context", { project: project.id })).data.status).toBe("denied");
    expect(prompt.calls).toHaveLength(4);
  });

  it("restarts a service moved between projects even with a fixed cwd and keeps its scope on disk failure", async () => {
    const manager = new McpBridgeManager({ stateDir: makeTempDir() });
    managers.push(manager);
    const cwd = makeTempDir();
    const { scriptPath } = writeStdioFixture(cwd);
    const a = { kind: "project" as const, root: makeTempDir() };
    const b = { kind: "project" as const, root: makeTempDir() };
    manager.addServer({ id: "move", name: "Move", transport: "stdio", command: process.execPath,
      args: [scriptPath], cwd, scope: a });
    await manager.setServerEnabled("move", true);
    const before = manager.getSnapshot().servers[0].pid!;
    expect(isProcessAlive(before)).toBe(true);
    const revision = manager.approvalRevision("move");
    const save = vi.spyOn(manager as unknown as { save: () => void }, "save")
      .mockImplementationOnce(() => { throw new Error("read only"); });
    await expect(manager.updateServer("move", { scope: b })).rejects.toThrow("read only");
    save.mockRestore();
    expect(manager.getServerConfig("move")?.scope).toEqual(a);
    expect(manager.approvalRevision("move")).toBe(revision);
    expect(manager.getSnapshot().servers[0].pid).toBe(before);
    await manager.updateServer("move", { scope: b });
    expect(manager.getServerConfig("move")?.scope).toEqual(b);
    expect(manager.approvalRevision("move")).not.toBe(revision);
    expect(manager.getServerStatus("move")).toBe("connected");
    expect(manager.getSnapshot().servers[0].pid).not.toBe(before);
    expect(await waitFor(() => !isProcessAlive(before))).toBe(true);
  }, 15_000);

  it("separates global upstream approvals by project and rechecks permission after a prompt", async () => {
    const prompt = new QueuePrompter();
    const hub = createHub(prompt);
    const base = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(base, hub.createPairingWindow().code);
    const upstream = await startMockHttpMcp();
    hub.mcpBridge.addServer({
      id: "shared-web", name: "Shared Web", transport: "streamable-http",
      url: upstream.url, approvalPolicy: "ask", exposeFlat: true,
    });
    await hub.mcpBridge.setServerEnabled("shared-web", true);
    const projects = [makeTempDir(), makeTempDir()].map(dir => hub.projectStore.addProject(dir));
    const [a, b] = await Promise.all(projects.map(async project =>
      (await callGatewayTool(base, token, 1, "load_project_context", { project: project.id })).data.projectContext
    ));
    const write = (projectContext?: unknown) => callGatewayTool(base, token, 1, "call_bridged_tool", {
      server: "shared-web", tool: "http_write", projectContext, arguments: { value: "test" },
    });
    prompt.enqueue("allow_session", "deny", "deny", "deny");
    expect((await write(a)).data.text).toBe("http-write:test");
    const [again, different, global] = await Promise.all([write(a), write(b), write()]);
    expect(again.data.text).toBe("http-write:test");
    expect(different.data.status).toBe("denied");
    expect(global.data.status).toBe("denied");
    const flat = await callGatewayTool(base, token, 1, "mcp__shared-web__http_write", { value: "flat" });
    expect(flat.data.status).toBe("denied");
    expect(prompt.calls).toHaveLength(4);
    expect(prompt.calls[0].detail).toContain(projects[0].rootPath);
    const before = upstream.seenTokens.length;
    prompt.ask = async () => {
      hub.projectStore.removeProject(projects[1].id);
      return "allow_session";
    };
    expect((await write(b)).isError).toBe(true);
    expect(upstream.seenTokens.length).toBe(before);
  });

  it("blocks queued calls when their project is removed while another tool is running", async () => {
    const hub = createHub(new QueuePrompter());
    const base = `http://127.0.0.1:${await hub.start()}`;
    const token = await completeOAuthFlow(base, hub.createPairingWindow().code);
    const project = hub.projectStore.addProject(makeTempDir());
    const { scriptPath, eventLog } = writeStdioFixture(makeTempDir());
    hub.mcpBridge.addServer({
      id: "queue-project", name: "Project queue", transport: "stdio", command: process.execPath,
      args: [scriptPath], env: { BRIDGE_FIXTURE_EVENT_LOG: eventLog },
      scope: { kind: "project", root: project.rootPath }, approvalPolicy: "auto",
    });
    await hub.mcpBridge.setServerEnabled("queue-project", true);
    const ctx = await callGatewayTool(base, token, 1, "load_project_context", { project: project.id });
    const call = (tag: string) => callGatewayTool(base, token, 1, "call_bridged_tool", {
      server: "queue-project", tool: "slow_echo", projectContext: ctx.data.projectContext,
      arguments: { tag, waitForRelease: tag === "held", delayMs: 0 },
    });
    const spy = vi.spyOn(hub.mcpBridge, "callTool");
    const held = call("held");
    expect(await waitFor(() => readEvents(eventLog).some(e => e.tag === "held"))).toBe(true);
    const queued = call("queued");
    try {
      expect(await waitFor(() => spy.mock.calls.length === 2)).toBe(true);
      hub.projectStore.removeProject(project.id);
    } finally {
      fs.writeFileSync(eventLog + ".release", "");
      spy.mockRestore();
    }
    expect((await held).data.text).toBe("slow-ok:held");
    expect((await queued).isError).toBe(true);
    expect(readEvents(eventLog).some(e => e.tag === "queued")).toBe(false);
  }, 15_000);

  it("routes overlapping calls with the same RPC id from two paired clients to their own responses", async () => {
    const hub = createHub(new QueuePrompter());
    const baseUrl = `http://127.0.0.1:${await hub.start()}`;
    const first = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const second = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    expect(first).not.toEqual(second);
    const { scriptPath, eventLog } = writeStdioFixture(makeTempDir());
    hub.mcpBridge.addServer({
      id: "shared",
      name: "Shared echo",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      env: { BRIDGE_FIXTURE_EVENT_LOG: eventLog },
      approvalPolicy: "auto",
      concurrencyMode: "parallel",
    });
    await hub.mcpBridge.setServerEnabled("shared", true);
    const echo = (token: string, tag: string, waitForRelease: boolean) =>
      callGatewayTool(baseUrl, token, 1, "call_bridged_tool", {
        server: "shared",
        tool: "slow_echo",
        arguments: { tag, delayMs: 0, waitForRelease },
      });
    const slow = echo(first, "first", true);
    const fast = (async () => {
      try {
        expect(await waitFor(() =>
          readEvents(eventLog).some((e) => e.tag === "first" && e.phase === "start")
        )).toBe(true);
        return await echo(second, "second", false);
      } finally {
        fs.writeFileSync(eventLog + ".release", "");
      }
    })();
    const results = await Promise.all([slow, fast]);
    expect(results.map((r) => r.raw.result?.content?.[0]?.text)).toEqual([
      "slow-ok:first",
      "slow-ok:second",
    ]);
    const events = readEvents(eventLog).filter((e) => e.tool === "slow_echo");
    expect(new Set(events.map((e) => e.pid)).size).toBe(1);
    expect(events.filter((e) => e.phase === "end").map((e) => e.tag)).toEqual(["second", "first"]);

    const tags = Array.from({ length: 24 }, (_, index) => `burst-${index}`);
    const burst = await Promise.all(tags.map((tag, index) => echo(index % 2 ? first : second, tag, false)));
    expect(burst.map((reply) => reply.data.text)).toEqual(tags.map((tag) => `slow-ok:${tag}`));
    const completed = readEvents(eventLog).filter((e) => e.phase === "end" && e.tag?.startsWith("burst-"));
    expect(completed.map((e) => e.tag).sort()).toEqual([...tags].sort());
    await hub.mcpBridge.setServerEnabled("shared", false);
    expect(await waitFor(() => !isProcessAlive(events[0].pid))).toBe(true);
  }, 15000);

  it("serializes stdio calls with busy queue timeout and supports parallel HTTP/SSE-style concurrency and timeouts", async () => {
    const fixtureDir = makeTempDir();
    const { scriptPath, eventLog } = writeStdioFixture(fixtureDir);
    const prompter = new QueuePrompter();
    const hub = createHub(prompter);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    hub.mcpBridge.addServer({
      id: "serial",
      name: "Serial Stdio",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      env: { BRIDGE_FIXTURE_EVENT_LOG: eventLog },
      approvalPolicy: "auto",
      concurrencyMode: "serialized",
      timeoutMs: 2000,
      enabled: true,
    });
    await hub.mcpBridge.setServerEnabled("serial", true);

    const slowC = hub.mcpBridge.callTool("serial", "slow_echo", { delayMs: 1300, tag: "C" });
    await new Promise((r) => setTimeout(r, 60));
    const busyRes = await callGatewayTool(baseUrl, token, 1, "call_bridged_tool", {
      server: "serial",
      tool: "slow_echo",
      arguments: { delayMs: 50, tag: "D" },
    });
    expect(busyRes.isError).toBe(true);
    expect(busyRes.data.status).toBe("busy");
    // The service policy did allow the call; what stopped it was the busy queue, so it never ran.
    expect(hub.projectStore.getActivityLog()[0]).toMatchObject({
      status: "error",
      approvalSource: "mcp_bridge_auto",
      waitMs: 0,
      decision: { verdict: "allowed" },
      execution: "not_run",
    });
    expect(hub.projectStore.getActivityLog()[0].summary).toContain("忙碌");
    expect((await slowC).content[0]).toMatchObject({ text: "slow-ok:C" });

    const beforeSerial = readEvents(eventLog).length;
    const [resA, resB] = await Promise.all([
      hub.mcpBridge.callTool("serial", "slow_echo", { delayMs: 300, tag: "A" }),
      hub.mcpBridge.callTool("serial", "slow_echo", { delayMs: 50, tag: "B" }),
    ]);
    expect(resA.content[0]).toMatchObject({ text: "slow-ok:A" });
    expect(resB.content[0]).toMatchObject({ text: "slow-ok:B" });
    const serialEvents = readEvents(eventLog)
      .slice(beforeSerial)
      .filter((e) => e.tag === "A" || e.tag === "B");
    expect(serialEvents.map((e) => `${e.tag}:${e.phase}`)).toEqual([
      "A:start",
      "A:end",
      "B:start",
      "B:end",
    ]);

    const parallelDir = makeTempDir();
    const parallelFixture = writeStdioFixture(parallelDir);
    hub.mcpBridge.addServer({
      id: "parallel",
      name: "Parallel Stdio",
      transport: "stdio",
      command: process.execPath,
      args: [parallelFixture.scriptPath],
      env: { BRIDGE_FIXTURE_EVENT_LOG: parallelFixture.eventLog },
      approvalPolicy: "auto",
      concurrencyMode: "parallel",
      timeoutMs: 4000,
      enabled: true,
    });
    await hub.mcpBridge.setServerEnabled("parallel", true);
    const startedAt = Date.now();
    await Promise.all([
      hub.mcpBridge.callTool("parallel", "slow_echo", { delayMs: 400, tag: "X" }),
      hub.mcpBridge.callTool("parallel", "slow_echo", { delayMs: 400, tag: "Y" }),
    ]);
    expect(Date.now() - startedAt).toBeLessThan(750);
    const parallelEvents = readEvents(parallelFixture.eventLog).filter((e) => e.phase === "start");
    expect(Math.abs(parallelEvents[0].at - parallelEvents[1].at)).toBeLessThan(200);
  }, 15_000);

  it("times out slow upstream tool calls with a clear McpBridgeTimeoutError and busy error type", async () => {
    const fixtureDir = makeTempDir();
    const { scriptPath } = writeStdioFixture(fixtureDir);
    const manager = new McpBridgeManager({ stateDir: makeTempDir() });
    managers.push(manager);
    manager.addServer({
      id: "timeout-fs",
      name: "Timeout FS",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      approvalPolicy: "auto",
      timeoutMs: 2000,
      enabled: true,
    });
    await manager.setServerEnabled("timeout-fs", true);
    await expect(
      manager.callTool("timeout-fs", "slow_echo", { delayMs: 3500, tag: "T" })
    ).rejects.toBeInstanceOf(McpBridgeTimeoutError);
    const next = await manager.callTool("timeout-fs", "slow_echo", { delayMs: 1700, tag: "next" });
    expect(next.content[0]).toMatchObject({ text: "slow-ok:next" });
    expect(new McpBridgeBusyError("busy").name).toBe("McpBridgeBusyError");
  }, 10_000);

  it("tests disabled servers without leaving processes behind and recovers from unexpected stdio crashes", async () => {
    const fixtureDir = makeTempDir();
    const { scriptPath } = writeStdioFixture(fixtureDir);
    const prompter = new QueuePrompter();
    const hub = createHub(prompter);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    hub.mcpBridge.addServer({
      id: "crashy",
      name: "Crashy Stdio",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      approvalPolicy: "read_auto_write_ask",
    });

    const testResult = await hub.mcpBridge.testServerConnection("crashy");
    expect(testResult.ok).toBe(true);
    expect(testResult.toolsCount).toBe(6);
    const afterTest = hub.mcpBridge.getSnapshot().servers[0];
    expect(afterTest.status).toBe("stopped");
    expect(afterTest.pid).toBeNull();

    await hub.mcpBridge.setServerEnabled("crashy", true);
    const originalPid = hub.mcpBridge.getSnapshot().servers[0].pid!;
    prompter.enqueue("allow_once");
    const crashed = await callGatewayTool(baseUrl, token, 1, "call_bridged_tool", {
      server: "crashy",
      tool: "crash_now",
    });
    expect(crashed.isError).toBe(true);
    // The user did allow this call; the crash came after. The record keeps both facts apart.
    expect(hub.projectStore.getActivityLog()[0]).toMatchObject({
      status: "error",
      approvalSource: "allow_once",
      decision: { verdict: "allowed", effect: { kind: "single" }, prompt: { timeoutSeconds: 15 } },
      execution: "failed",
    });
    expect(await waitFor(() => hub.mcpBridge.getServerStatus("crashy") === "error")).toBe(true);
    expect(await waitFor(() => !isProcessAlive(originalPid))).toBe(true);
    const errorView = hub.mcpBridge.getSnapshot().servers[0];
    expect(errorView.status).toBe("error");
    expect(errorView.lastError).toBeTruthy();
    expect(errorView.stderrTail.join("\n")).toContain("fatal: simulated crash");

    // Calling an enabled errored server auto-reconnects in-place.
    const recovered = await callGatewayTool(baseUrl, token, 2, "call_bridged_tool", {
      server: "crashy",
      tool: "read_status",
      arguments: { query: "back" },
    });
    expect(recovered.isError).toBe(false);
    expect(recovered.raw.result?.content?.[0]?.text).toBe("read-ok:back:token-len=0");
    expect(hub.mcpBridge.getServerStatus("crashy")).toBe("connected");

    // Explicit reconnect also replaces a killed child process.
    const killedPid = hub.mcpBridge.getSnapshot().servers[0].pid!;
    process.kill(killedPid);
    expect(await waitFor(() => hub.mcpBridge.getServerStatus("crashy") === "error")).toBe(true);
    await hub.mcpBridge.reconnectServer("crashy");
    const reconnected = hub.mcpBridge.getSnapshot().servers[0];
    expect(reconnected.status).toBe("connected");
    expect(reconnected.pid).not.toBe(killedPid);
    expect(isProcessAlive(reconnected.pid!)).toBe(true);
  });

  it("normalizes scopes, loads legacy configs without scope, and preserves scope across updates", async () => {
    const stateDir = makeTempDir("bridge-scope-");
    const rawProjectDir = makeTempDir("bridge-proj-");
    const trailingProjectDir = `${rawProjectDir}${path.sep}`;
    const expectedRoot = normalizeScopeRoot(rawProjectDir);

    expect(normalizeMcpBridgeScope({ kind: "global" })).toEqual({ kind: "global" });
    expect(normalizeMcpBridgeScope({ kind: "project", root: trailingProjectDir })).toEqual({
      kind: "project",
      root: expectedRoot,
    });
    expect(normalizeMcpBridgeScope({ kind: "project", root: "   " })).toBeUndefined();

    // Legacy version 1 file without `scope` loads cleanly as global (undefined scope).
    fs.writeFileSync(
      path.join(stateDir, "mcp-bridges.json"),
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "legacy-one",
            name: "Legacy One",
            transport: "stdio",
            command: "node",
            args: ["legacy.js"],
            enabled: false,
            exposeFlat: false,
            approvalPolicy: "read_auto_write_ask",
            readOnlyTools: [],
            concurrencyMode: "serialized",
            timeoutMs: 15000,
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
      }),
      "utf8"
    );

    const manager = new McpBridgeManager({ stateDir });
    managers.push(manager);
    expect(manager.listConfigs()[0].scope).toBeUndefined();

    const scoped = manager.addServer({
      id: "proj-srv",
      name: "Project Server",
      transport: "stdio",
      command: "node",
      args: ["p.js"],
      scope: { kind: "project", root: trailingProjectDir },
    });
    expect(scoped.scope).toEqual({ kind: "project", root: expectedRoot });

    // Omitting `scope` in updateServer keeps existing project scope intact.
    const updatedName = await manager.updateServer("proj-srv", { name: "Renamed Project Server" });
    expect(updatedName.scope).toEqual({ kind: "project", root: expectedRoot });

    // Explicit `global` clears project scope cleanly.
    const movedGlobal = await manager.updateServer("proj-srv", { scope: { kind: "global" } });
    expect(movedGlobal.scope).toBeUndefined();
  });

  it("parses Codex TOML, scans global + project configs without false warnings, and exports standard JSON", async () => {
    const homeDir = makeTempDir("bridge-codex-home-");
    const appDataDir = makeTempDir("bridge-codex-appdata-");
    const projectRoot = makeTempDir("bridge-codex-project-");
    const normalizedRoot = normalizeScopeRoot(projectRoot);

    const globalCodexPath = path.join(homeDir, ".codex", "config.toml");
    const globalClaudePath = path.join(homeDir, ".claude.json");
    const dedicatedProjectPath = path.join(projectRoot, ".gemini-web-mcp", "mcp.json");
    const projectClaudePath = path.join(projectRoot, ".mcp.json");
    const projectCodexPath = path.join(projectRoot, ".codex", "config.toml");
    const projectZcodePath = path.join(projectRoot, ".zcode", "config.json");
    const projectVscodePath = path.join(projectRoot, ".vscode", "mcp.json");
    const projectGeminiSettingsPath = path.join(projectRoot, ".gemini", "settings.json");

    for (const filePath of [
      globalCodexPath,
      globalClaudePath,
      dedicatedProjectPath,
      projectClaudePath,
      projectCodexPath,
      projectZcodePath,
      projectVscodePath,
      projectGeminiSettingsPath,
    ]) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    }

    fs.writeFileSync(
      globalCodexPath,
      [
        'model = "gpt-5.4"',
        "",
        "[features]",
        "shell_tool = true",
        "",
        "[mcp_servers.win_stdio]",
        `command = 'C:\\Tools\\mcp-runner.exe'`,
        "args = [",
        '  "--stdio",',
        `  'D:\\Data\\repo'`,
        "]",
        "",
        "[mcp_servers.win_stdio.env]",
        'API_KEY = "codex-global-secret"',
        'PLAIN_MODE = "read"',
        "",
        "[mcp_servers.remote_api]",
        'url = "http://127.0.0.1:4100/mcp"',
        'http_headers = { Authorization = "Bearer codex-http-secret", X-Env = "prod" }',
        "",
        "[mcp_servers.disabled_codex]",
        'command = "node"',
        'args = ["off.js"]',
        "enabled = false",
        "",
        `[projects.'C:\\Projects\\example-repo']`,
        'trust_level = "trusted"',
      ].join("\n"),
      "utf8"
    );

    // Same connection appears in both global Claude and project Claude; both scopes must display it.
    fs.writeFileSync(
      globalClaudePath,
      JSON.stringify({
        mcpServers: {
          shared: { type: "http", url: "http://127.0.0.1:4200/mcp", headers: { Authorization: "Bearer shared-sec" } },
          filesystem: { command: "node", args: ["global-fs.js"] },
        },
      }),
      "utf8"
    );
    fs.writeFileSync(
      dedicatedProjectPath,
      JSON.stringify({
        mcpServers: {
          "hub-dedicated": { command: "node", args: ["dedicated.js"], env: { SECRET_KEY: "ded-secret" } },
        },
      }),
      "utf8"
    );
    fs.writeFileSync(
      projectClaudePath,
      JSON.stringify({
        mcpServers: {
          shared: { type: "http", url: "http://127.0.0.1:4200/mcp", headers: { Authorization: "Bearer shared-sec" } },
          filesystem: { command: "node", args: ["project-fs.js"] },
        },
      }),
      "utf8"
    );
    fs.writeFileSync(
      projectCodexPath,
      [
        "[mcp_servers.proj_codex]",
        'command = "uvx"',
        'args = ["mcp-server-sqlite"]',
        "",
        "[mcp_servers.proj_codex.env]",
        'DB_TOKEN = "proj-codex-secret"',
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      projectZcodePath,
      JSON.stringify({
        theme: "dark",
        mcp: {
          servers: {
            "zcode-enabled": { type: "http", url: "http://127.0.0.1:4300/mcp" },
            "zcode-disabled": { type: "http", url: "http://127.0.0.1:4301/mcp", enabled: false },
          },
        },
      }),
      "utf8"
    );
    fs.writeFileSync(
      projectVscodePath,
      JSON.stringify({
        servers: {
          "vscode-sse": { type: "sse", url: "http://127.0.0.1:4400/sse" },
        },
      }),
      "utf8"
    );
    // Mixed settings file without any MCP block must not emit warnings.
    fs.writeFileSync(
      projectGeminiSettingsPath,
      JSON.stringify({ theme: "Default", selectedAuthType: "oauth-personal" }),
      "utf8"
    );

    const tomlDirect = parseCodexTomlMcpServers(fs.readFileSync(globalCodexPath, "utf8"));
    expect(tomlDirect.servers.map((s) => s.config.id)).toEqual(["win_stdio", "remote_api"]);
    expect(tomlDirect.servers[0].config.command).toBe("C:\\Tools\\mcp-runner.exe");
    expect(tomlDirect.servers[0].config.args).toEqual(["--stdio", "D:\\Data\\repo"]);
    expect(tomlDirect.servers[0].config.env).toEqual({ API_KEY: "codex-global-secret", PLAIN_MODE: "read" });
    expect(tomlDirect.servers[1].config.headers).toEqual({
      Authorization: "Bearer codex-http-secret",
      "X-Env": "prod",
    });

    const stateDir = makeTempDir("bridge-scope-state-");
    const manager = new McpBridgeManager({
      stateDir,
      discoveryHomeDir: homeDir,
      discoveryAppDataDir: appDataDir,
    });
    managers.push(manager);

    // Pre-import global `filesystem` to verify project `filesystem` (different args/cwd) is NOT blocked.
    manager.addServer({
      id: "filesystem",
      name: "filesystem",
      transport: "stdio",
      command: "node",
      args: ["global-fs.js"],
    });

    const discovery = manager.discoverLocalAgentMcps({ projectRoot });
    expect(discovery.warnings).toEqual([]);

    const globalEntries = discovery.servers.filter((s) => s.scope.kind === "global");
    const projectEntries = discovery.servers.filter((s) => s.scope.kind === "project");
    expect(globalEntries.map((s) => s.config.id).sort()).toEqual([
      "filesystem",
      "remote_api",
      "shared",
      "win_stdio",
    ]);
    expect(projectEntries.map((s) => s.config.id).sort()).toEqual([
      "filesystem",
      "hub-dedicated",
      "proj_codex",
      "shared",
      "vscode-sse",
      "zcode-enabled",
    ]);

    // Project `filesystem` has distinct args + projectRoot default cwd, so it must NOT be marked alreadyImported.
    const projFs = projectEntries.find((s) => s.config.id === "filesystem")!;
    expect(projFs.alreadyImported).toBe(false);
    expect(projFs.config.cwd).toBe(normalizedRoot);
    expect(projFs.scope).toEqual({ kind: "project", root: normalizedRoot });

    // Global `filesystem` IS already imported.
    const globalFs = globalEntries.find((s) => s.config.id === "filesystem")!;
    expect(globalFs.alreadyImported).toBe(true);

    // ZCode `enabled: false` and Codex `enabled = false` are skipped.
    expect(discovery.servers.some((s) => s.config.id === "zcode-disabled")).toBe(false);
    expect(discovery.servers.some((s) => s.config.id === "disabled_codex")).toBe(false);

    // Verify masked vs plaintext JSON export & whitelist protection.
    const maskedDedicated = manager.getDiscoveredEntryJson(dedicatedProjectPath, "hub-dedicated", {
      masked: true,
    });
    const parsedMasked = JSON.parse(maskedDedicated) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(parsedMasked.mcpServers["hub-dedicated"].env).toEqual({ SECRET_KEY: MASKED_SECRET_VALUE });
    expect(parsedMasked.mcpServers["hub-dedicated"].cwd).toBe(normalizedRoot);
    expect(parsedMasked.mcpServers["hub-dedicated"].approvalPolicy).toBeUndefined();

    const plainTomlJson = manager.getDiscoveredEntryJson(globalCodexPath, "win_stdio", {
      masked: false,
    });
    const parsedPlainToml = JSON.parse(plainTomlJson) as {
      mcpServers: Record<string, { env?: Record<string, string> }>;
    };
    expect(parsedPlainToml.mcpServers["win_stdio"].env?.API_KEY).toBe("codex-global-secret");

    expect(() =>
      manager.getDiscoveredEntryJson(path.join(projectRoot, "unscanned.json"), "x", { masked: true })
    ).toThrow(McpBridgeError);
    expect(() =>
      buildDiscoveredEntryJson(path.join(projectRoot, "missing.json"), "x", { masked: true })
    ).toThrow(McpBridgeError);
    expect(() =>
      buildDiscoveredEntryJson(dedicatedProjectPath, "nonexistent", { masked: true })
    ).toThrow(McpBridgeNotFoundError);

    // Importing both global `shared` and project `shared` deduplicates across scopes cleanly.
    const sharedGlobal = globalEntries.find((s) => s.config.id === "shared")!;
    const sharedProj = projectEntries.find((s) => s.config.id === "shared")!;
    const dedicatedItem = projectEntries.find((s) => s.config.id === "hub-dedicated")!;
    const importRes = manager.importDiscovered([sharedGlobal, sharedProj, dedicatedItem]);
    expect(importRes.imported.map((s) => s.id)).toEqual(["shared", "hub-dedicated"]);
    expect(importRes.skipped.length).toBe(1);
    expect(importRes.imported[1].scope).toEqual({ kind: "project", root: normalizedRoot });

    // Imported server export strips hub metadata and respects masked vs plaintext.
    const serverPlainJson = JSON.parse(
      manager.buildServerConfigJson("hub-dedicated", { masked: false })
    ) as { mcpServers: Record<string, { env?: Record<string, string>; approvalPolicy?: unknown }> };
    expect(serverPlainJson.mcpServers["hub-dedicated"].env?.SECRET_KEY).toBe("ded-secret");
    expect(serverPlainJson.mcpServers["hub-dedicated"].approvalPolicy).toBeUndefined();

    const serverMaskedJson = JSON.parse(
      manager.buildServerConfigJson("hub-dedicated", { masked: true })
    ) as { mcpServers: Record<string, { env?: Record<string, string> }> };
    expect(serverMaskedJson.mcpServers["hub-dedicated"].env?.SECRET_KEY).toBe(MASKED_SECRET_VALUE);
  });

  it("batch toggles project-scoped servers via setServersEnabled", async () => {
    const fixtureDir = makeTempDir("bridge-batch-");
    const { scriptPath } = writeStdioFixture(fixtureDir);
    const stateDir = makeTempDir("bridge-batch-state-");
    const manager = new McpBridgeManager({ stateDir });
    managers.push(manager);

    const scope = { kind: "project" as const, root: fixtureDir };
    manager.addServer({
      id: "batch-a",
      name: "Batch A",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      scope,
      enabled: false,
    });
    manager.addServer({
      id: "batch-b",
      name: "Batch B",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      scope,
      enabled: true,
    });

    const enableRes = await manager.setServersEnabled(["batch-a", "batch-b", "missing-id"], true);
    expect(enableRes.changedIds).toEqual(["batch-a"]);
    expect(enableRes.failed).toEqual([]);
    expect(manager.getServerStatus("batch-a")).toBe("connected");
    expect(manager.getServerConfig("batch-b")?.enabled).toBe(true);

    const disableRes = await manager.setServersEnabled(["batch-a", "batch-b"], false);
    expect(disableRes.changedIds).toEqual(["batch-a", "batch-b"]);
    expect(disableRes.failed).toEqual([]);
    expect(manager.getServerConfig("batch-a")?.enabled).toBe(false);
    expect(manager.getServerConfig("batch-b")?.enabled).toBe(false);
    expect(manager.getServerStatus("batch-a")).toBe("stopped");
  });

  it("imports single-server JSON, property fragments, JSONC comments, and Codex TOML via importFromJson", () => {
    const stateDir = makeTempDir("bridge-paste-");
    const projectDir = makeTempDir("bridge-paste-proj-");
    const manager = new McpBridgeManager({ stateDir });
    managers.push(manager);

    // 1. Single-server object without outer wrapper
    const singleParsed = parseMcpImportText(
      JSON.stringify({ name: "OpenViking", command: "node", args: ["router.mjs", "mcp"] })
    );
    expect(singleParsed.servers[0].config.id).toBe("openviking");
    expect(singleParsed.servers[0].config.args).toEqual(["router.mjs", "mcp"]);

    // 2. Unwrapped property fragment with trailing comma (common when copying from mcp_config.json)
    const fragmentRes = manager.importFromJson(
      `"openviking-local": {
        "command": "node",
        "args": ["C:/Projects/example-mcp/router.mjs", "--agent", "example", "mcp"],
      },`
    );
    expect(fragmentRes.imported.map((s) => s.id)).toEqual(["openviking-local"]);
    expect(fragmentRes.imported[0].scope).toBeUndefined();

    // 3. JSONC with line/block comments (preserving http:// inside strings) and trailing commas
    const jsoncRes = manager.importFromJson(`{
      // OpenViking HTTP endpoint
      "mcpServers": {
        "ov-http": {
          "type": "http", /* Streamable HTTP */
          "url": "http://127.0.0.1:4123/mcp",
        },
      },
    }`);
    expect(jsoncRes.imported.map((s) => s.id)).toEqual(["ov-http"]);
    expect(jsoncRes.imported[0].url).toBe("http://127.0.0.1:4123/mcp");

    // 4. Codex TOML snippet pasted directly with project scope
    const tomlRes = manager.importFromJson(
      [
        "[mcp_servers.openviking_proj]",
        'command = "node"',
        'args = ["router.mjs", "--agent", "codex", "mcp"]',
      ].join("\n"),
      { scope: { kind: "project", root: projectDir } }
    );
    expect(tomlRes.imported.map((s) => s.id)).toEqual(["openviking_proj"]);
    expect(tomlRes.imported[0].scope).toEqual({
      kind: "project",
      root: normalizeScopeRoot(projectDir),
    });
  });

  it("defaults project-scoped stdio cwd to scope.root and reconnects when project scope changes", async () => {
    const scriptDir = makeTempDir("bridge-cwd-script-");
    const projectA = makeTempDir("bridge-cwd-a-");
    const projectB = makeTempDir("bridge-cwd-b-");
    const explicitDir = makeTempDir("bridge-cwd-explicit-");
    const scriptPath = path.join(scriptDir, "cwd-echo-server.mjs");

    fs.writeFileSync(
      scriptPath,
      `
import { McpServer } from ${JSON.stringify(sdkMcpUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};

const server = new McpServer({ name: "cwd-echo", version: "1.0.0" });
server.registerTool("get_cwd", { description: "Return process cwd" }, async () => ({
  content: [{ type: "text", text: process.cwd() }],
}));
await server.connect(new StdioServerTransport());
`,
      "utf8"
    );

    expect(resolveEffectiveBridgeCwd({ cwd: undefined, scope: { kind: "global" } })).toBeUndefined();
    expect(resolveEffectiveBridgeCwd({ cwd: undefined, scope: { kind: "project", root: projectA } })).toBe(
      normalizeScopeRoot(projectA)
    );
    expect(resolveEffectiveBridgeCwd({ cwd: explicitDir, scope: { kind: "project", root: projectA } })).toBe(
      explicitDir
    );

    const stateDir = makeTempDir("bridge-cwd-state-");
    const manager = new McpBridgeManager({ stateDir });
    managers.push(manager);

    manager.addServer({
      id: "cwd-probe",
      name: "CWD Probe",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      scope: { kind: "project", root: projectA },
      approvalPolicy: "auto",
    });

    await manager.setServerEnabled("cwd-probe", true);
    const firstPid = manager.getSnapshot().servers[0].pid!;
    const resA = await manager.callTool("cwd-probe", "get_cwd", {});
    expect(fs.realpathSync((resA.content[0] as { text: string }).text)).toBe(
      fs.realpathSync(projectA)
    );

    // Changing project scope while `cwd` is blank must reconnect the child process in projectB.
    await manager.updateServer("cwd-probe", { scope: { kind: "project", root: projectB } });
    const secondPid = manager.getSnapshot().servers[0].pid!;
    expect(secondPid).not.toBe(firstPid);
    const resB = await manager.callTool("cwd-probe", "get_cwd", {});
    expect(fs.realpathSync((resB.content[0] as { text: string }).text)).toBe(
      fs.realpathSync(projectB)
    );
  });
});
