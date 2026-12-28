import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import { HUB_SERVER_DESCRIPTION, HUB_SERVER_TITLE } from "../src/core/app-icon.js";
import { SERVICE_NAME } from "../src/config.js";
import { HUB_VERSION } from "../src/version.js";

describe("Connector icon & metadata discovery", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("serves public icon assets, server card, OAuth logo_uri, and MCP serverInfo.icons", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-icon-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const hub = new HubService({
      stateDir: tmpDir,
      port: 0,
      autoDetectTailscale: false,
      systemLocale: "zh-CN",
      prompter: { requestApproval: async () => "deny" },
    });
    await hub.start();
    cleanups.push(() => hub.close());

    const base = `http://127.0.0.1:${hub.port}`;
    const expectedBase = (hub.publicBaseUrl ?? base).replace(/\/+$/, "");

    // 1. Public PNG icons (full + lightweight 128px) with CORS/CORP headers
    for (const iconPath of ["/icon.png", "/icon-128.png", "/favicon.png", "/apple-touch-icon.png"]) {
      const res = await fetch(`${base}${iconPath}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
      const bytes = new Uint8Array(await res.arrayBuffer());
      // PNG magic bytes: 89 50 4E 47
      expect(Array.from(bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    }

    // 1b. Root metadata HTML exposes <link rel="icon"> for favicon crawlers
    const rootRes = await fetch(`${base}/`);
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toContain("text/html");
    const rootHtml = await rootRes.text();
    expect(rootHtml).toContain('href="/favicon.ico"');
    expect(rootHtml).toContain('href="/icon-128.png"');

    // 2. Public favicon.ico
    const icoRes = await fetch(`${base}/favicon.ico`);
    expect(icoRes.status).toBe(200);
    expect(icoRes.headers.get("content-type")).toBe("image/x-icon");
    const icoBytes = new Uint8Array(await icoRes.arrayBuffer());
    // ICO header: 00 00 01 00
    expect(Array.from(icoBytes.slice(0, 4))).toEqual([0x00, 0x00, 0x01, 0x00]);

    // 3. Public MCP server card
    const cardRes = await fetch(`${base}/.well-known/mcp/server-card.json`);
    expect(cardRes.status).toBe(200);
    const card = (await cardRes.json()) as {
      serverInfo: {
        name: string;
        title: string;
        version: string;
        description: string;
        icons: Array<{ src: string; mimeType: string; sizes: string[] }>;
      };
      transport: { type: string; endpoint: string };
    };
    expect(card.serverInfo.name).toBe(SERVICE_NAME);
    expect(card.serverInfo.title).toBe(HUB_SERVER_TITLE);
    expect(card.serverInfo.version).toBe(HUB_VERSION);
    expect(card.serverInfo.description).toBe(HUB_SERVER_DESCRIPTION);
    expect(card.serverInfo.icons).toEqual([
      { src: `${expectedBase}/icon-128.png`, mimeType: "image/png", sizes: ["128x128"] },
      { src: `${expectedBase}/icon.png`, mimeType: "image/png", sizes: ["512x512"] },
    ]);
    expect(card.transport).toEqual({
      type: "streamable-http",
      endpoint: `${expectedBase}/mcp`,
    });

    // 4. OAuth AS metadata includes logo_uri
    const oauthMetaRes = await fetch(`${base}/.well-known/oauth-authorization-server`);
    expect(oauthMetaRes.status).toBe(200);
    const oauthMeta = (await oauthMetaRes.json()) as { logo_uri?: string };
    expect(oauthMeta.logo_uri).toBe(`${expectedBase}/icon.png`);

    // 5. MCP initialize returns serverInfo with title, description, and icons
    const client = hub.authStore.registerClient({
      clientName: "icon-test-client",
      redirectUris: ["http://localhost/cb"],
      tokenEndpointAuthMethod: "none",
    }).client;
    const issued = hub.authStore.issueTokens({
      clientId: client.clientId,
      scopes: ["mcp:tools"],
    });

    const initRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${issued.accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const raw = await initRes.text();
    const dataLine = raw
      .split(/\r?\n/)
      .find((line) => line.startsWith("data:"))
      ?.slice(5)
      .trim();
    const payload = JSON.parse(dataLine ?? raw) as {
      result?: {
        serverInfo?: {
          name?: string;
          title?: string;
          version?: string;
          description?: string;
          icons?: Array<{ src: string; mimeType?: string; sizes?: string[] }>;
        };
      };
    };
    expect(payload.result?.serverInfo?.name).toBe(SERVICE_NAME);
    expect(payload.result?.serverInfo?.title).toBe(HUB_SERVER_TITLE);
    expect(payload.result?.serverInfo?.version).toBe(HUB_VERSION);
    expect(payload.result?.serverInfo?.description).toBe(HUB_SERVER_DESCRIPTION);
    expect(payload.result?.serverInfo?.icons).toEqual([
      { src: `${expectedBase}/icon-128.png`, mimeType: "image/png", sizes: ["128x128"] },
      { src: `${expectedBase}/icon.png`, mimeType: "image/png", sizes: ["512x512"] },
    ]);
  }, 15_000);
});
