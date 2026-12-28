import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../src/approval/popup.js";

class DenyPrompter implements ApprovalPrompter {
  async ask(_request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    return "deny";
  }
}

interface PairedClient {
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken: string;
}

const REDIRECT_URI = "https://oauth-redirect.googleusercontent.com/r/test";

function makePkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
  return { verifier, challenge };
}

function form(body: Record<string, string>) {
  return {
    method: "POST" as const,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  };
}

async function readReply(res: Response) {
  return { status: res.status, contentType: res.headers.get("content-type"), text: await res.text() };
}

async function completeOAuthFlow(baseUrl: string, pairingCode: string): Promise<PairedClient> {
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Google",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "client_secret_post",
    }),
  });
  expect(regRes.status).toBe(201);
  const regJson = (await regRes.json()) as { client_id: string; client_secret: string };
  const { verifier, challenge } = makePkce();
  const authUrl = new URL(`${baseUrl}/oauth/authorize`);
  authUrl.searchParams.set("client_id", regJson.client_id);
  authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", "mcp.tools offline_access");
  const pageRes = await fetch(authUrl);
  const html = await pageRes.text();
  const requestId = html.match(/name="request_id" value="([^"]+)"/)![1];
  const submitRes = await fetch(`${baseUrl}/oauth/authorize`, {
    ...form({ request_id: requestId, pairing_code: pairingCode }),
    redirect: "manual",
  });
  expect(submitRes.status).toBe(302);
  const code = new URL(submitRes.headers.get("location")!).searchParams.get("code")!;
  const tokenRes = await fetch(`${baseUrl}/oauth/token`, form({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: regJson.client_id,
    client_secret: regJson.client_secret,
    redirect_uri: REDIRECT_URI,
  }));
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string; refresh_token?: string };
  return {
    clientId: regJson.client_id,
    clientSecret: regJson.client_secret,
    accessToken: tokenJson.access_token,
    refreshToken: tokenJson.refresh_token!,
  };
}

function revoke(baseUrl: string, token: string): Promise<Reply> {
  return fetch(`${baseUrl}/oauth/revoke`, form({ token })).then(readReply);
}

async function refresh(baseUrl: string, client: PairedClient, refreshToken: string) {
  const res = await fetch(`${baseUrl}/oauth/token`, form({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: client.clientId,
    client_secret: client.clientSecret,
  }));
  return {
    status: res.status,
    body: (await res.json()) as { error?: string; access_token?: string; refresh_token?: string },
  };
}

async function listTools(baseUrl: string, accessToken: string) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  return res.status;
}

type Reply = { status: number; contentType: string | null; text: string };

describe("Token revocation through the public OAuth endpoints", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-hub-revoke-"));
    tempDirs.push(dir);
    return dir;
  }

  // Boots a hub on a fresh port over `stateDir`; nothing here reaches a real pairing or popup.
  async function bootHub(
    stateDir: string,
    log: (event: string, meta?: Record<string, unknown>) => void = () => undefined
  ) {
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: new DenyPrompter(),
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      log,
    });
    hubs.push(hub);
    return { hub, baseUrl: `http://127.0.0.1:${await hub.start()}` };
  }

  // Closing and rebooting over the same state directory stands in for a service restart.
  async function restart(hub: HubService, stateDir: string) {
    hubs.splice(hubs.indexOf(hub), 1);
    await hub.close();
    return bootHub(stateDir);
  }

  afterEach(async () => {
    for (const hub of hubs.splice(0)) await hub.close();
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("stops a revoked refresh token from renewing, before and after a restart", async () => {
    const stateDir = makeTempDir();
    let { hub, baseUrl } = await bootHub(stateDir);
    const revoked = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    // A refresh token is single-use, so a second pairing shows that renewal works on this hub.
    const kept = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const keptRenewed = await refresh(baseUrl, kept, kept.refreshToken);
    expect(keptRenewed.status).toBe(200);

    expect((await revoke(baseUrl, revoked.refreshToken)).status).toBe(200);
    expect(await refresh(baseUrl, revoked, revoked.refreshToken)).toMatchObject({
      status: 400,
      body: { error: "invalid_grant" },
    });

    ({ hub, baseUrl } = await restart(hub, stateDir));
    expect(await refresh(baseUrl, revoked, revoked.refreshToken)).toMatchObject({
      status: 400,
      body: { error: "invalid_grant" },
    });
    expect((await refresh(baseUrl, kept, keptRenewed.body.refresh_token!)).status).toBe(200);
  });

  it("stops a revoked access token from calling tools, before and after a restart", async () => {
    const stateDir = makeTempDir();
    let { hub, baseUrl } = await bootHub(stateDir);
    const client = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    expect(await listTools(baseUrl, client.accessToken)).toBe(200);

    expect((await revoke(baseUrl, client.accessToken)).status).toBe(200);
    expect(await listTools(baseUrl, client.accessToken)).toBe(401);

    ({ hub, baseUrl } = await restart(hub, stateDir));
    expect(await listTools(baseUrl, client.accessToken)).toBe(401);
  });

  it("answers repeated and unknown revocations alike without touching other pairings", async () => {
    const { hub, baseUrl } = await bootHub(makeTempDir());
    const revoked = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const other = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    const first = await revoke(baseUrl, revoked.accessToken);
    expect(await revoke(baseUrl, revoked.accessToken)).toEqual(first);
    expect(await revoke(baseUrl, "gemrt_never-issued")).toEqual(first);
    expect(await revoke(baseUrl, revoked.refreshToken)).toEqual(first);

    expect(await listTools(baseUrl, revoked.accessToken)).toBe(401);
    expect(await refresh(baseUrl, revoked, revoked.refreshToken)).toMatchObject({
      status: 400,
      body: { error: "invalid_grant" },
    });
    expect(await listTools(baseUrl, other.accessToken)).toBe(200);
    expect((await refresh(baseUrl, other, other.refreshToken)).status).toBe(200);
  });

  it("answers a malformed token field like an unknown token", async () => {
    const { hub, baseUrl } = await bootHub(makeTempDir());
    const client = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const unknown = await revoke(baseUrl, "gemrt_never-issued");

    // Form and JSON bodies can both deliver a token field that is not a string.
    const malformed = [
      { headers: { "content-type": "application/json" }, body: JSON.stringify({ token: { hash: "x" } }) },
      { headers: { "content-type": "application/x-www-form-urlencoded" }, body: "token=a&token=b" },
    ];
    for (const request of malformed) {
      const res = await fetch(`${baseUrl}/oauth/revoke`, { method: "POST", ...request });
      expect(await readReply(res)).toEqual(unknown);
    }
    expect(await listTools(baseUrl, client.accessToken)).toBe(200);
  });

  it("disables every access and refresh token on revoke-all, across a restart", async () => {
    const stateDir = makeTempDir();
    let { hub, baseUrl } = await bootHub(stateDir);
    const first = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const second = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    // The desktop "revoke all" action clears the store directly.
    hub.authStore.revokeAllTokens();
    for (const client of [first, second]) {
      expect(await listTools(baseUrl, client.accessToken)).toBe(401);
      expect((await refresh(baseUrl, client, client.refreshToken)).status).toBe(400);
    }

    ({ hub, baseUrl } = await restart(hub, stateDir));
    expect(await listTools(baseUrl, first.accessToken)).toBe(401);
    expect((await refresh(baseUrl, second, second.refreshToken)).status).toBe(400);
  });

  it("retires the replaced refresh token when a renewal rotates it", async () => {
    const { hub, baseUrl } = await bootHub(makeTempDir());
    const client = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    const renewed = await refresh(baseUrl, client, client.refreshToken);
    expect(renewed.status).toBe(200);
    expect(renewed.body.refresh_token).toBeTruthy();
    expect(renewed.body.refresh_token).not.toBe(client.refreshToken);
    expect((await refresh(baseUrl, client, client.refreshToken)).status).toBe(400);
  });

  it("reflects a public revocation in the snapshot pushed to the desktop", async () => {
    const { hub, baseUrl } = await bootHub(makeTempDir());
    const client = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const counts = () => {
      const { tokenCount, refreshTokenCount } = hub.getSnapshot(false);
      return { tokenCount, refreshTokenCount };
    };
    expect(counts()).toEqual({ tokenCount: 1, refreshTokenCount: 1 });

    // The shell re-reads the snapshot whenever the service announces a change.
    const pushed: ReturnType<typeof counts>[] = [];
    hub.on("state-changed", () => pushed.push(counts()));

    await revoke(baseUrl, "gemrt_never-issued");
    await revoke(baseUrl, client.refreshToken);
    expect(pushed).toEqual([{ tokenCount: 1, refreshTokenCount: 0 }]);
  });

  it("records which kind of token a public revocation removed, never the token itself", async () => {
    const events: Array<[string, Record<string, unknown> | undefined]> = [];
    const { hub, baseUrl } = await bootHub(makeTempDir(), (event, meta) => events.push([event, meta]));
    const client = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    await revoke(baseUrl, client.refreshToken);
    await revoke(baseUrl, client.accessToken);
    await revoke(baseUrl, "gemrt_never-issued");

    const revocations = events.filter(([event]) => event === "oauth.token.revoked");
    expect(revocations.map(([, meta]) => meta)).toEqual([
      { tokenType: "refresh", clientId: client.clientId },
      { tokenType: "access", clientId: client.clientId },
    ]);
    const logged = JSON.stringify(revocations);
    expect(logged).not.toContain(client.refreshToken);
    expect(logged).not.toContain(client.accessToken);
  });
});
