import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpBridgeManager } from "../src/core/mcp-bridge.js";
import { exportReviewedScan, planBridgeImport, type BridgePlanRequest } from "../src/core/bridge-import.js";

describe("bridge import plan", () => {
  let root: string;
  let home: string;
  let state: string;
  let project: string;
  let manager: McpBridgeManager;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-import-plan-"));
    home = path.join(root, "home");
    state = path.join(root, "state");
    project = path.join(root, "project");
    fs.mkdirSync(home);
    fs.mkdirSync(state);
    fs.mkdirSync(project);
    manager = new McpBridgeManager({
      stateDir: state,
      discoveryHomeDir: home,
      discoveryAppDataDir: path.join(root, "appdata"),
    });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function plan(request: Partial<BridgePlanRequest>) {
    return planBridgeImport(manager, { source: "paste", scope: { kind: "global" }, ...request }, [project]);
  }

  function writeConfig(relative: string, text: string) {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  }

  it("classifies duplicates and name conflicts within the target scope and retains invalid rows", () => {
    manager.addServer({ id: "existing", name: "same", transport: "stdio", command: "node", args: ["a"] });
    manager.addServer({
      id: "other-scope",
      name: "free",
      transport: "stdio",
      command: "node",
      args: ["b"],
      scope: { kind: "project", root: project },
    });
    const text = JSON.stringify({
      mcpServers: {
        equivalent: { command: "node", args: ["a"] },
        same: { command: "node", args: ["new"] },
        free: { command: "node", args: ["b"] },
        invalid: { url: "ftp://example.com" },
        malformed: false,
      },
    });
    const rows = plan({ text }).rows!;
    expect(rows.map((row) => row.status)).toEqual(["duplicate", "conflict", "ready", "invalid", "invalid"]);
    const result = plan({
      text,
      edits: {
        [rows[1].key]: { name: "renamed" },
        [rows[3].key]: { json: '{"url":"https://example.com/mcp"}' },
      },
    });
    expect(result.rows!.map((row) => row.status)).toEqual([
      "duplicate",
      "ready",
      "ready",
      "ready",
      "invalid",
    ]);
    expect(result.rows!.map((row) => row.key)).toEqual(rows.map((row) => row.key));
    expect(manager.listConfigs()).toHaveLength(2);
  });

  it("scans original Codex bearer references, masks preview and persists only patched selected values", () => {
    writeConfig(
      ".codex/config.toml",
      [
        "[mcp_servers.remote]",
        'url = "https://user:password@example.com/private?token=secret"',
        'bearer_token_env_var = "TOKEN"',
        "[mcp_servers.local]",
        'command = "node"',
        'args = ["--token=argument-secret"]',
        "[mcp_servers.local.env]",
        'API_KEY = "${API_KEY}"',
      ].join("\n"),
    );
    const request = { source: "scan" as const };
    const rows = plan(request).rows!;
    expect(rows.map((row) => row.status)).toEqual(["missing", "missing"]);
    expect(rows[0].fields).toEqual(["headers.Authorization"]);
    expect(rows[1].fields).toEqual(["env.API_KEY"]);
    expect(JSON.stringify(rows)).not.toMatch(/password|private|argument-secret|token=secret/);
    const edits = {
      [rows[0].key]: {
        secrets: { "headers.Authorization": "actual-token", "headers.Unrequested": "ignored" },
      },
    };
    const patched = plan({ ...request, edits }).rows!;
    expect(patched[0].status).toBe("ready");
    expect(JSON.stringify(patched)).not.toContain("actual-token");
    const result = plan({ ...request, edits, commit: [rows[0].key] });
    expect(result.rows!.map((row) => row.status)).toEqual(["imported", "missing"]);
    expect(manager.listConfigs()[0]).toMatchObject({
      enabled: false,
      headers: { Authorization: "Bearer actual-token" },
    });
    expect(manager.listConfigs()[0].headers).not.toHaveProperty("Unrequested");
    expect(manager.getServerStatus(manager.listConfigs()[0].id)).toBe("stopped");
    expect(new McpBridgeManager({ stateDir: state }).listConfigs()).toHaveLength(1);
  });

  it("binds repaired rows to the reviewed config and skips disabled entries", () => {
    const text = '{"mcpServers":{"bad":{},"off":{"command":"node","disabled":true}}}';
    const rows = plan({ text }).rows!;
    expect(rows[1].detail).toContain("停用");
    const key = rows[0].key;
    const edits = { [key]: { json: '{"command":"node"}' } };
    expect(plan({ text, edits }).rows![0].status).toBe("ready");
    edits[key].json = '{"command":"unreviewed"}';
    expect(plan({ text, edits, commit: [key] }).rows![0].status).toBe("failed");
    expect(manager.listConfigs()).toHaveLength(0);
  });

  it("applies the destination cwd and deduplicates identical connections only inside that scope", () => {
    const dest = path.join(root, "destination");
    fs.mkdirSync(dest);
    fs.writeFileSync(path.join(project, ".mcp.json"), '{"mcpServers":{"example":{"command":"node"}}}');
    const request = {
      source: "scan" as const,
      scanRoot: project,
      scope: { kind: "project" as const, root: dest },
    };
    const preview = () => planBridgeImport(manager, request, [project, dest]).rows![0];
    const row = preview();
    expect(row.connection).toContain("目标项目根目录");
    expect(
      planBridgeImport(manager, { ...request, commit: [row.key] }, [project, dest]).rows![0].status,
    ).toBe("imported");
    expect(manager.listConfigs()[0].cwd).toBeUndefined();
    expect(preview().status).toBe("duplicate");
    expect(plan({ ...request, scope: { kind: "global" } }).rows![0].status).toBe("ready");
  });

  it("keeps custom secret fields masked across restart and ordinary edits", async () => {
    const text =
      '{"mcpServers":{"custom":{"url":"https://example.com","env_http_headers":{"X-Access":"VAR"}}}}';
    const key = plan({ text }).rows![0].key;
    const edits = { [key]: { secrets: { "headers.X-Access": "sample-private" } } };
    plan({ text, edits });
    expect(plan({ text, edits, commit: [key] }).rows![0].status).toBe("imported");
    const restored = new McpBridgeManager({ stateDir: state });
    const view = restored.getSnapshot().servers[0];
    expect(JSON.stringify(view)).not.toContain("sample-private");
    expect(view.maskedHeaderKeys).toContain("X-Access");
    await restored.updateServer(view.id, { name: "renamed", headers: view.headers });
    expect(restored.getServerConfig(view.id)?.headers?.["X-Access"]).toBe("sample-private");
  });

  it("rejects a changed scan file even when row key remains unchanged", () => {
    const file = writeConfig(
      ".cursor/mcp.json",
      '{"mcpServers":{"one":{"command":"node","args":["original"]}}}',
    );
    const key = plan({ source: "scan" }).rows![0].key;
    const scan = { source: "scan", scope: { kind: "global" } } as const;
    expect(exportReviewedScan(manager, scan, key)).toContain("original");
    fs.writeFileSync(file, '{"mcpServers":{"one":{"command":"node","args":["substitute"]}}}');
    expect(() => exportReviewedScan(manager, scan, key)).toThrow();
    const result = plan({ source: "scan", commit: [key] });
    expect(result.rows![0]).toMatchObject({ key, status: "failed" });
    expect(manager.listConfigs()).toHaveLength(0);
    expect(plan({ source: "scan" }).rows![0].key).toBe(key);
    expect(plan({ source: "scan", commit: [key] }).rows![0].status).toBe("imported");
  });

  it("rechecks conflicts against newly saved configurations and refuses unpreviewed commits", () => {
    const text = '{"mcpServers":{"one":{"command":"node"}}}';
    const key = plan({ text }).rows![0].key;
    manager.addServer({ id: "concurrent", name: "one", transport: "stdio", command: "different" });
    expect(plan({ text, commit: [key] }).rows![0].status).toBe("conflict");
    expect(plan({ text, scope: { kind: "project", root: project }, commit: [key] }).rows![0].status).toBe(
      "failed",
    );
    expect(plan({ text, scope: { kind: "project", root: path.join(root, "unknown") } }).ok).toBe(false);
  });

  it("does not leave an in-memory configuration or runtime after storage failure and permits retry", () => {
    const text = '{"mcpServers":{"one":{"command":"node"},"two":{"command":"python"}}}';
    const keys = plan({ text }).rows!.map((row) => row.key);
    const statePath = path.join(state, "mcp-bridges.json");
    fs.mkdirSync(statePath);
    expect(plan({ text, commit: keys }).rows!.map((row) => row.status)).toEqual(["failed", "failed"]);
    expect(manager.listConfigs()).toEqual([]);
    expect(manager.getSnapshot().servers).toEqual([]);
    fs.rmdirSync(statePath);
    expect(plan({ text, commit: keys }).rows!.map((row) => row.status)).toEqual(["imported", "imported"]);
    expect(manager.listConfigs()).toHaveLength(2);
  });

  it("keeps prior successful rows when a later write fails and retries only the requested row", () => {
    const text =
      '{"mcpServers":{"first":{"command":"node"},"second":{"command":"python"},"third":{"command":"ruby"}}}';
    const keys = plan({ text }).rows!.map((row) => row.key);
    const originalRename = fs.renameSync;
    let count = 0;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (++count === 2) throw new Error("fixture write failure");
      originalRename(from, to);
    });
    try {
      expect(plan({ text, commit: keys.slice(0, 2) }).rows!.map((row) => row.status)).toEqual([
        "imported",
        "failed",
        "ready",
      ]);
    } finally {
      spy.mockRestore();
    }
    expect(manager.listConfigs().map((config) => config.name)).toEqual(["first"]);
    expect(new McpBridgeManager({ stateDir: state }).listConfigs().map((config) => config.name)).toEqual([
      "first",
    ]);
    expect(plan({ text, commit: [keys[1]] }).rows!.map((row) => row.status)).toEqual([
      "duplicate",
      "imported",
      "ready",
    ]);
    expect(manager.listConfigs().map((config) => config.name)).toEqual(["first", "second"]);
  });

  it("handles inline, table and dotted Codex header references without reading process environment", () => {
    const text = [
      "[mcp_servers.inline]",
      'url = "https://example.invalid/inline"',
      'env_http_headers = { "X-Token" = "PRIVATE_INLINE_NAME" }',
      "[mcp_servers.table]",
      'url = "https://example.invalid/table"',
      "[mcp_servers.table.env_http_headers]",
      'Authorization = "PRIVATE_TABLE_NAME"',
      "[mcp_servers.dotted]",
      'url = "https://example.invalid/dotted"',
      'env_http_headers.Authorization = "PRIVATE_DOTTED_NAME"',
      "[mcp_servers.stdio]",
      'command = "node"',
      'env_vars = ["PRIVATE_ENV_NAME"]',
    ].join("\n");
    const rows = plan({ text }).rows!;
    expect(rows.map((row) => row.status)).toEqual(["missing", "missing", "missing", "missing"]);
    expect(rows.map((row) => row.fields)).toEqual([
      ["headers.X-Token"],
      ["headers.Authorization"],
      ["headers.Authorization"],
      ["env.PRIVATE_ENV_NAME"],
    ]);
    expect(JSON.stringify(rows.slice(0, 3))).not.toContain("PRIVATE_");
  });
});
