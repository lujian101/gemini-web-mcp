import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import { ProjectStore } from "../src/core/projects.js";
import { summarizeToolResult, buildActivityArgsPreview } from "../src/core/activity-preview.js";
import type { ApprovalDecision, ApprovalPrompter } from "../src/approval/popup.js";

class AllowPrompter implements ApprovalPrompter {
  constructor(private readonly decision: ApprovalDecision = "allow_once") {}
  async ask(): Promise<ApprovalDecision> {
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
  const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return { status: res.status, isError: Boolean(body.result.isError), data: JSON.parse(body.result.content[0].text) };
}

describe("工具调用审计与动态持久化", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-audit-test-"));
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

  it("将最近 100 条动态滚动写入 activity-log.json 并在重启后恢复", () => {
    const stateDir = makeTempDir();
    const store = new ProjectStore(stateDir);
    for (let i = 1; i <= 105; i++) {
      store.recordActivity({
        tool: "read_file",
        operationType: "read",
        target: `file-${i}.ts`,
        status: "allowed",
        approvalSource: "cached",
        waitMs: 0,
        summary: `第 ${i} 次读取`,
      });
    }
    store.flushActivities();

    const persistedPath = path.join(stateDir, "activity-log.json");
    expect(fs.existsSync(persistedPath)).toBe(true);

    const reloaded = new ProjectStore(stateDir);
    const entries = reloaded.getActivityLog();
    expect(entries).toHaveLength(100);
    expect(entries[0].target).toBe("file-105.ts");
    expect(entries[99].target).toBe("file-6.ts");
  });

  it("activity-log.json 损坏时回退为空列表且不阻断启动", () => {
    const stateDir = makeTempDir();
    fs.writeFileSync(path.join(stateDir, "activity-log.json"), "{broken json", "utf8");
    const store = new ProjectStore(stateDir);
    expect(store.getActivityLog()).toEqual([]);
  });

  it("summarizeToolResult 截取前 4096 字符、标注总长度并提取关键指标", () => {
    const longContent = "x".repeat(5000);
    const summary = summarizeToolResult({
      isError: false,
      content: [{ type: "text", text: JSON.stringify({ status: "ok", totalLines: 120, content: longContent }) }],
    });
    expect(summary.responseChars).toBeGreaterThan(5000);
    expect(summary.responseTruncated).toBe(true);
    expect(summary.responsePreview.length).toBeLessThanOrEqual(4096 + 80);
    expect(summary.responsePreview).toContain("已截断");
    expect(summary.metrics.totalLines).toBe(120);
    expect(summary.metrics.status).toBe("ok");
  });

  it("summarizeToolResult 折叠超长内联 base64 数据并提取命令退出码", () => {
    const base64 = "A".repeat(2000);
    const summary = summarizeToolResult({
      content: [
        {
          type: "text",
          text: JSON.stringify({ status: "ok", exitCode: 0, durationMs: 42, image: `data:image/png;base64,${base64}` }),
        },
      ],
    });
    expect(summary.responsePreview).not.toContain(base64);
    expect(summary.responsePreview).toContain("内联数据已省略");
    expect(summary.metrics.exitCode).toBe(0);
  });

  it("参数与返回预览均脱敏 projectContext 等临时凭据", () => {
    const secret = "55678258-c92c-427e-8d87-c25bdc5fe117";
    const argsPreview = buildActivityArgsPreview({ projectContext: secret, nested: { projectContext: secret } });
    expect(argsPreview).not.toContain(secret);

    const resultSummary = summarizeToolResult({
      content: [{ type: "text", text: JSON.stringify({ status: "ok", projectContext: secret }) }],
    });
    expect(resultSummary.responsePreview).not.toContain(secret);
  });

  it("MCP 调用在出口统一记录脱敏参数、返回预览与耗时，并随存储重启保留", async () => {
    const stateDir = makeTempDir();
    const projectDir = makeTempDir();
    fs.writeFileSync(path.join(projectDir, "demo.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");

    const prompter = new AllowPrompter("allow_forever");
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter,
      defaultGlobalRoot: path.join(stateDir, "empty-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    await callTool(baseUrl, token, 1, "read_file", { file: path.join(projectDir, "demo.ts") });
    const entry = hub.getSnapshot(false).activities[0];
    expect(entry.tool).toBe("read_file");
    expect(entry.argsPreview).toContain("demo.ts");
    expect(entry.responsePreview).toContain("export const a = 1;");
    expect(entry.responseTruncated).toBe(false);
    expect(entry.durationMs).toBeGreaterThanOrEqual(0);
    expect(entry.metrics?.totalLines).toBe(3); // 末尾换行符按 readTextFileSafe 契约计为空行

    await hub.close();
    const reloaded = new ProjectStore(stateDir);
    expect(reloaded.getActivityLog()[0]?.responsePreview).toContain("export const a = 1;");
  });

  it("关闭记录内容预览开关后不保存参数与返回原文，但保留关键指标", async () => {
    const stateDir = makeTempDir();
    const projectDir = makeTempDir();
    fs.writeFileSync(path.join(projectDir, "demo.ts"), "export const a = 1;\n", "utf8");

    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: new AllowPrompter("allow_forever"),
      defaultGlobalRoot: path.join(stateDir, "empty-skills"),
      log: () => undefined,
    });
    hubs.push(hub);
    hub.updateConfig({ recordPayloadPreview: false });
    const port = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    await callTool(baseUrl, token, 1, "read_file", { file: path.join(projectDir, "demo.ts") });
    const entry = hub.getSnapshot(false).activities[0];
    expect(entry.argsPreview).toBeUndefined();
    expect(entry.responsePreview).toBeUndefined();
    expect(entry.metrics?.totalLines).toBe(2);
    expect(entry.durationMs).toBeGreaterThanOrEqual(0);
  });
});
