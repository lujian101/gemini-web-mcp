import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MASKED_SECRET_VALUE, McpBridgeManager, parseMcpImportText } from "../src/core/mcp-bridge.js";

describe("MCP import regression", () => {
  let root: string;
  let manager: McpBridgeManager;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-import-regression-"));
    manager = new McpBridgeManager({
      stateDir: root,
      discoveryHomeDir: path.join(root, "home"),
      discoveryAppDataDir: path.join(root, "appdata"),
    });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeConfig(relativePath: string, source: string): string {
    const file = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    return file;
  }

  it("deduplicates within a pasted batch and repeated project-default cwd imports", () => {
    const scope = { kind: "project" as const, root: path.join(root, "project") };
    const entry = { command: "node", args: ["server.js"] };
    const source = JSON.stringify({ mcpServers: { first: entry, second: { ...entry, cwd: scope.root } } });
    expect(parseMcpImportText(source, { scope }).servers.map(item => item.alreadyImported)).toEqual([false, true]);
    expect(manager.importFromJson(source, { scope }).imported).toHaveLength(1);
    expect(manager.importFromJson(source, { scope }).imported).toHaveLength(0);
    expect(manager.importFromJson(source, { scope }).skipped).toHaveLength(2);
    expect(manager.importFromJson(JSON.stringify(entry), { scope: { ...scope, root: path.join(root, "other") } }).imported).toHaveLength(1);
  });

  it("preserves case-sensitive URL paths, queries, and distinct account or environment values", () => {
    const http = { url: "https://EXAMPLE.invalid/Mcp?account=A", headers: { Authorization: "Bearer fake-a", "X-Env": "prod" } };
    const local = { command: "node", env: { API_TOKEN: "fake-a", MODE: "prod" } };
    const source = JSON.stringify({ mcpServers: {
      http,
      same: { url: "https://example.invalid/Mcp?account=A", headers: { "x-env": "prod", authorization: "Bearer fake-a" } },
      pathCase: { ...http, url: "https://example.invalid/mcp?account=A" },
      queryCase: { ...http, url: "https://example.invalid/Mcp?account=a" },
      otherAccount: { ...http, headers: { ...http.headers, Authorization: "Bearer fake-b" } },
      local,
      localSame: { ...local, env: { MODE: "prod", API_TOKEN: "fake-a" } },
      localAccount: { ...local, env: { ...local.env, API_TOKEN: "fake-b" } },
      localMode: { ...local, env: { ...local.env, MODE: "dev" } },
    } });
    const result = manager.importFromJson(source);
    expect(result.imported.map(item => item.id)).toEqual(["http", "pathcase", "querycase", "otheraccount", "local", "localaccount", "localmode"]);
    expect(result.skipped).toHaveLength(2);
    expect(manager.importFromJson(source).imported).toHaveLength(0);
  });

  it("keeps discovered accounts distinct while re-reading secrets and matching imported entries", () => {
    const projectRoot = path.join(root, "project");
    const entry = { command: "node", env: { API_TOKEN: "fixture-a" } };
    writeConfig("project/.mcp.json", JSON.stringify({ mcpServers: {
      first: entry,
      alias: { ...entry, cwd: projectRoot },
      second: { ...entry, env: { API_TOKEN: "fixture-b" } },
    } }));
    const discovery = manager.discoverLocalAgentMcps({ projectRoot });
    expect(discovery.servers).toHaveLength(2);
    expect(discovery.servers.every(item => item.config.env?.API_TOKEN === MASKED_SECRET_VALUE)).toBe(true);
    expect(JSON.stringify(discovery)).not.toContain("fixture-a");
    expect(manager.importDiscovered(discovery.servers).imported).toHaveLength(2);
    expect(manager.listConfigs().map(item => item.env?.API_TOKEN)).toEqual(["fixture-a", "fixture-b"]);
    expect(manager.discoverLocalAgentMcps({ projectRoot }).servers.every(item => item.alreadyImported)).toBe(true);
    expect(manager.importDiscovered(discovery.servers).imported).toHaveLength(0);
    expect(manager.importFromJson(JSON.stringify(entry), { scope: { kind: "project", root: projectRoot } }).imported).toHaveLength(0);
  });

  it("diagnoses unsupported Codex authentication references without exposing their values", () => {
    const source = [
      '[mcp_servers.bearer]', 'url = "https://example.invalid/mcp"', 'bearer_token_env_var = "PRIVATE_FIXTURE_NAME"',
      '[mcp_servers.inline]', 'url = "https://example.invalid/mcp"', 'env_http_headers = { Authorization = "PRIVATE_INLINE_NAME" }',
      '[mcp_servers.table]', 'url = "https://example.invalid/mcp"', '[mcp_servers.table.env_http_headers]', 'Authorization = "PRIVATE_TABLE_NAME"',
      '[mcp_servers.dotted]', 'url = "https://example.invalid/mcp"', 'env_http_headers.Authorization = "PRIVATE_DOTTED_NAME"',
      '[mcp_servers.supported]', 'url = "https://example.invalid/mcp"', 'http_headers = { Authorization = "Bearer fixture" }',
    ].join("\n");
    writeConfig("home/.codex/config.toml", source);
    const parsed = parseMcpImportText(source);
    expect(parsed.servers.map(item => item.config.id)).toEqual(["supported"]);
    expect(parsed.warnings).toHaveLength(4);
    expect(parsed.warnings.join("\n")).toContain("bearer_token_env_var");
    expect(parsed.warnings.join("\n")).toContain("env_http_headers");
    expect(parsed.warnings.join("\n")).not.toContain("PRIVATE_");
    const discovered = manager.discoverLocalAgentMcps();
    expect(discovered.warnings.map(item => item.reason)).toEqual(parsed.warnings);
    expect(discovered.servers[0].config.headers?.Authorization).toBe(MASKED_SECRET_VALUE);
    expect(manager.importFromJson(source).imported).toHaveLength(1);
    expect(manager.importDiscovered(discovered.servers).imported).toHaveLength(0);
  });

  it("skips stale or unapproved discovered sources instead of importing masked credentials", () => {
    const source = writeConfig("home/.mcp.json", JSON.stringify({ mcpServers: { hidden: { command: "node" } } }));
    const approved = writeConfig("home/.claude.json", JSON.stringify({ mcpServers: { known: { command: "node", env: { API_TOKEN: "fixture" } } } }));
    const [entry] = manager.discoverLocalAgentMcps().servers;
    expect(manager.importDiscovered([{ ...entry, sourcePath: source }]).imported).toHaveLength(0);
    fs.unlinkSync(approved);
    expect(manager.importDiscovered([entry]).imported).toHaveLength(0);
  });
});
