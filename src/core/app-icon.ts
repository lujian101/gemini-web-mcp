import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { SERVICE_NAME } from "../config.js";
import { HUB_VERSION } from "../version.js";

export const HUB_SERVER_TITLE = "Gemini Web MCP";
export const HUB_SERVER_DESCRIPTION =
  "Local-first OAuth 2.1 MCP hub connecting authorized local workspaces, skills, and bridged MCP servers to Google Gemini Web with real-time desktop approvals.";

const ICON_PNG_PATH = fileURLToPath(new URL("../../build/icon.png", import.meta.url));
const ICON_128_PNG_PATH = fileURLToPath(new URL("../../build/icon-128.png", import.meta.url));
const FAVICON_ICO_PATH = fileURLToPath(new URL("../../build/favicon.ico", import.meta.url));

let cachedIconPng: Buffer | null | undefined;
let cachedIcon128Png: Buffer | null | undefined;
let cachedFaviconIco: Buffer | null | undefined;

function readAsset(filePath: string): Buffer | null {
  try {
    return fs.readFileSync(filePath);
  } catch {
    return null;
  }
}

export function getAppIconPng(): Buffer | null {
  if (cachedIconPng === undefined) {
    cachedIconPng = readAsset(ICON_PNG_PATH);
  }
  return cachedIconPng;
}

export function getAppIcon128Png(): Buffer | null {
  if (cachedIcon128Png === undefined) {
    cachedIcon128Png = readAsset(ICON_128_PNG_PATH) ?? getAppIconPng();
  }
  return cachedIcon128Png;
}

export function getAppFaviconIco(): Buffer | null {
  if (cachedFaviconIco === undefined) {
    cachedFaviconIco = readAsset(FAVICON_ICO_PATH);
  }
  return cachedFaviconIco;
}

export interface McpServerIcon {
  src: string;
  mimeType: string;
  sizes: string[];
}

export function buildMcpServerIcons(baseUrl?: string | null): McpServerIcon[] {
  const normalized = baseUrl?.trim().replace(/\/+$/, "");
  if (!normalized) return [];
  return [
    {
      src: `${normalized}/icon-128.png`,
      mimeType: "image/png",
      sizes: ["128x128"],
    },
    {
      src: `${normalized}/icon.png`,
      mimeType: "image/png",
      sizes: ["512x512"],
    },
  ];
}

export function renderRootMetadataHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${HUB_SERVER_TITLE}</title>
<meta name="description" content="${HUB_SERVER_DESCRIPTION}">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="shortcut icon" href="/favicon.ico">
<link rel="icon" type="image/png" sizes="128x128" href="/icon-128.png">
<link rel="icon" type="image/png" sizes="512x512" href="/icon.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
</head>
<body>
<main style="font-family:system-ui,sans-serif;max-width:480px;margin:64px auto;padding:0 20px;text-align:center">
  <img src="/icon-128.png" alt="${HUB_SERVER_TITLE}" width="72" height="72" style="border-radius:16px">
  <h1 style="font-size:20px;margin:16px 0 8px">${HUB_SERVER_TITLE}</h1>
  <p style="color:#555;font-size:14px;line-height:1.5">${HUB_SERVER_DESCRIPTION}</p>
</main>
</body>
</html>`;
}

export function buildMcpServerCard(baseUrl: string): Record<string, unknown> {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  return {
    serverInfo: {
      name: SERVICE_NAME,
      title: HUB_SERVER_TITLE,
      version: HUB_VERSION,
      description: HUB_SERVER_DESCRIPTION,
      icons: buildMcpServerIcons(normalized),
    },
    transport: {
      type: "streamable-http",
      endpoint: `${normalized}/mcp`,
    },
    authentication: {
      type: "oauth2",
      metadataUrl: `${normalized}/.well-known/oauth-protected-resource/mcp`,
    },
  };
}
