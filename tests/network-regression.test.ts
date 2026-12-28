import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import express, { type Response } from "express";
import { afterEach, describe, expect, it } from "vitest";
import { McpBridgeManager } from "../src/core/mcp-bridge.js";

const tool = {
  name: "write_value",
  inputSchema: { type: "object", properties: { value: { type: "string" } } },
  annotations: { readOnlyHint: false, idempotentHint: false },
};

interface RpcMessage {
  id?: number | string;
  method: string;
  params?: { cursor?: string; protocolVersion?: string; arguments?: { value?: string } };
}

function rpcReply(message: RpcMessage) {
  const result = message.method === "initialize"
    ? {
        protocolVersion: message.params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "network-fixture", version: "1.0.0" },
      }
    : message.method === "tools/list"
      ? { tools: [tool] }
      : { content: [{ type: "text", text: `written:${message.params?.arguments?.value}` }] };
  return { jsonrpc: "2.0", id: message.id, result };
}

describe("MCP bridge network regression", () => {
  const servers: Server[] = [];
  const managers: McpBridgeManager[] = [];
  const tempDirs: string[] = [];

  async function listen(app: express.Express): Promise<string> {
    const server = await new Promise<Server>((resolve, reject) => {
      const bound = app.listen(0, "127.0.0.1", () => resolve(bound));
      bound.once("error", reject);
    });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing TCP address");
    return `http://127.0.0.1:${address.port}`;
  }

  async function connect(url: string, transport: "streamable-http" | "sse") {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-network-regression-"));
    tempDirs.push(stateDir);
    const manager = new McpBridgeManager({ stateDir });
    managers.push(manager);
    manager.addServer({ id: "fixture", name: "Network fixture", transport, url, timeoutMs: 2000 });
    await manager.setServerEnabled("fixture", true);
    expect(manager.getServerStatus("fixture")).toBe("connected");
    return manager;
  }

  async function startStatefulHttp(pagination?: "normal" | "repeat") {
    const app = express();
    app.use(express.json());
    let sessionCount = 0;
    let activeSession: string | undefined;
    const posts: Array<{ method: string; session?: string; value?: string }> = [];
    const deletions: Array<string | undefined> = [];
    const writes: string[] = [];

    app.get("/mcp", (_req, res) => res.sendStatus(405));
    app.delete("/mcp", (req, res) => {
      const session = req.get("mcp-session-id");
      deletions.push(session);
      if (!activeSession || session !== activeSession) {
        res.sendStatus(404);
        return;
      }
      activeSession = undefined;
      res.sendStatus(204);
    });
    app.post("/mcp", (req, res) => {
      const message: RpcMessage = req.body;
      const session = req.get("mcp-session-id");
      const value = message.params?.arguments?.value;
      posts.push({ method: message.method, session, value });
      if (message.method === "initialize" && !session) {
        activeSession = `session-${++sessionCount}`;
        res.set("mcp-session-id", activeSession).json(rpcReply(message));
        return;
      }
      if (!activeSession || session !== activeSession) {
        res.sendStatus(404);
        return;
      }
      if (message.id === undefined) {
        res.sendStatus(202);
        return;
      }
      if (pagination && message.method === "tools/list") {
        const more = !message.params?.cursor || pagination === "repeat";
        res.json({ jsonrpc: "2.0", id: message.id, result: {
          tools: [message.params?.cursor ? { ...tool, name: "second_tool" } : tool],
          ...(more ? { nextCursor: "next" } : {}),
        } });
        return;
      }
      if (message.method === "tools/call") writes.push(value ?? "");
      res.json(rpcReply(message));
    });
    const url = `${await listen(app)}/mcp`;
    return { url, posts, deletions, writes, expire: () => { activeSession = undefined; } };
  }

  afterEach(async () => {
    try {
      await Promise.all(managers.splice(0).map((manager) => manager.closeAll()));
    } finally {
      await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      })));
      for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps every tool page when rechecking an active connection", async () => {
    const upstream = await startStatefulHttp("normal");
    const manager = await connect(upstream.url, "streamable-http");
    expect((await manager.testServerConnection("fixture")).toolsCount).toBe(2);
    expect(manager.getSnapshot().servers[0].tools.map((item) => item.name)).toEqual([tool.name, "second_tool"]);
  });

  it("stops a repeating tools cursor and releases the failed session", async () => {
    const upstream = await startStatefulHttp("repeat");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-pages-"));
    tempDirs.push(dir);
    const manager = new McpBridgeManager({ stateDir: dir });
    managers.push(manager);
    manager.addServer({ id: "pages", name: "Pages", transport: "streamable-http", url: upstream.url });
    const result = await manager.testServerConnection("pages");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("重复分页游标");
    expect(upstream.deletions).toEqual(["session-1"]);
  });

  it("initializes a stateful HTTP session, reuses its ID and deletes it on disable", async () => {
    const upstream = await startStatefulHttp();
    const manager = await connect(upstream.url, "streamable-http");
    expect(manager.getSnapshot().servers[0].tools.map(({ name }) => name)).toEqual([tool.name]);
    for (const value of ["first", "second"]) {
      const reply = await manager.callTool("fixture", tool.name, { value });
      expect(reply.content).toEqual([{ type: "text", text: `written:${value}` }]);
    }
    expect(upstream.posts.map(({ method, session }) => [method, session])).toEqual([
      ["initialize", undefined],
      ["notifications/initialized", "session-1"],
      ["tools/list", "session-1"],
      ["tools/call", "session-1"],
      ["tools/call", "session-1"],
    ]);
    expect(upstream.writes).toEqual(["first", "second"]);
    await manager.setServerEnabled("fixture", false);
    expect(upstream.deletions).toEqual(["session-1"]);
    expect(manager.getServerStatus("fixture")).toBe("stopped");
  });

  it("reconnects on the next call after HTTP 404 without replaying a failed write", async () => {
    const upstream = await startStatefulHttp();
    const manager = await connect(upstream.url, "streamable-http");
    upstream.expire();

    await expect(manager.callTool("fixture", tool.name, { value: "failed" })).rejects.toThrow();
    expect(upstream.posts.filter(({ method }) => method === "initialize")).toHaveLength(1);
    expect(upstream.writes).toEqual([]);

    const reply = await manager.callTool("fixture", tool.name, { value: "next" });
    expect(reply.content).toEqual([{ type: "text", text: "written:next" }]);
    expect(upstream.posts.filter(({ method }) => method === "initialize").map(({ session }) => session))
      .toEqual([undefined, undefined]);
    expect(upstream.posts.filter(({ method }) => method === "tools/call")).toEqual([
      { method: "tools/call", session: "session-1", value: "failed" },
      { method: "tools/call", session: "session-2", value: "next" },
    ]);
    expect(upstream.writes).toEqual(["next"]);
  });

  it("recovers a legacy SSE connection after the upstream stream disconnects", async () => {
    const app = express();
    app.use(express.json());
    const streams = new Map<string, Response>();
    let connections = 0;
    const initialized: string[] = [];
    const calls: Array<{ session: string; value?: string }> = [];
    app.get("/sse", (_req, res) => {
      const session = `sse-${++connections}`;
      streams.set(session, res);
      res.on("close", () => streams.delete(session));
      res.set("content-type", "text/event-stream");
      res.write(`event: endpoint\ndata: /messages?sessionId=${session}\n\n`);
    });
    app.post("/messages", (req, res) => {
      const session = String(req.query.sessionId);
      const stream = streams.get(session);
      if (!stream) {
        res.sendStatus(404);
        return;
      }
      const message: RpcMessage = req.body;
      if (message.method === "initialize") initialized.push(session);
      if (message.method === "tools/call") calls.push({ session, value: message.params?.arguments?.value });
      if (message.id !== undefined) stream.write(`data: ${JSON.stringify(rpcReply(message))}\n\n`);
      res.sendStatus(202);
    });

    const manager = await connect(`${await listen(app)}/sse`, "sse");
    const first = await manager.callTool("fixture", tool.name, { value: "before" });
    expect(first.content).toEqual([{ type: "text", text: "written:before" }]);
    const stream = streams.get("sse-1");
    expect(stream).toBeDefined();
    stream?.destroy();
    await expect.poll(() => manager.getServerStatus("fixture"), { timeout: 2000 }).toBe("error");

    const next = await manager.callTool("fixture", tool.name, { value: "after" });
    expect(next.content).toEqual([{ type: "text", text: "written:after" }]);
    expect(initialized).toEqual(["sse-1", "sse-2"]);
    expect(calls).toEqual([
      { session: "sse-1", value: "before" },
      { session: "sse-2", value: "after" },
    ]);
    expect(manager.getServerStatus("fixture")).toBe("connected");
  });
});
