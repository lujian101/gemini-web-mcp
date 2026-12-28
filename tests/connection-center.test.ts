import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HubService } from "../src/core/hub-service.js";
import type { AuthStoreOptions } from "../src/auth/store.js";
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
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 11, 24);

type AuthTokenLifetimeOptions = Pick<
  AuthStoreOptions,
  "accessTokenTtlMs" | "refreshTokenTtlMs" | "authCodeTtlMs"
>;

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

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function completeOAuthFlow(
  baseUrl: string,
  pairingCode: string,
  clientName = "Gemini Web"
): Promise<PairedClient> {
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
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

async function revoke(baseUrl: string, token: string) {
  const res = await fetch(`${baseUrl}/oauth/revoke`, form({ token }));
  return res.status;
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

describe("Authorization center connection display and revocation", () => {
  const tempDirs: string[] = [];
  const hubs: HubService[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-hub-connections-"));
    tempDirs.push(dir);
    return dir;
  }

  async function bootHub(
    stateDir: string,
    options: { authStoreOptions?: AuthTokenLifetimeOptions } = {}
  ) {
    const hub = new HubService({
      port: 0,
      stateDir,
      publicBaseUrl: null,
      prompter: new DenyPrompter(),
      defaultGlobalRoot: path.join(stateDir, "empty-global-skills"),
      authStoreOptions: options.authStoreOptions,
      log: () => undefined,
    });
    hubs.push(hub);
    return { hub, baseUrl: `http://127.0.0.1:${await hub.start()}` };
  }

  async function restart(
    hub: HubService,
    stateDir: string,
    options: { authStoreOptions?: AuthTokenLifetimeOptions } = {}
  ) {
    hubs.splice(hubs.indexOf(hub), 1);
    await hub.close();
    return bootHub(stateDir, options);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
  });

  afterEach(async () => {
    for (const hub of hubs.splice(0)) await hub.close();
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it("lists connections and token lifetimes without exposing token material", async () => {
    const { hub, baseUrl } = await bootHub(makeTempDir());
    const client = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code, "Google Gemini Web");

    const snapshot = hub.getSnapshot(false);
    const auth = snapshot.authConnections;
    expect(auth.connections).toHaveLength(1);
    expect(auth.unattributedTokens).toEqual([]);
    expect(snapshot).toMatchObject({ tokenCount: 1, refreshTokenCount: 1, clientCount: 1 });
    expect(auth).toMatchObject({ tokenCount: 1, refreshTokenCount: 1, clientCount: 1, observedAt: START });

    const connection = auth.connections[0];
    expect(connection.clientId).toBe(client.clientId);
    expect(connection.clientName).toBe("Google Gemini Web");
    expect(connection.scopes).toEqual(["mcp.tools", "offline_access"]);
    expect(connection.accessTokens).toHaveLength(1);
    expect(connection.refreshTokens).toHaveLength(1);
    expect(connection.createdAt).toBe(START);
    expect(connection.lastIssuedAt).toBe(START);

    const access = connection.accessTokens[0];
    const refreshToken = connection.refreshTokens[0];
    expect(access.createdAt).toBe(START);
    expect(access.expiresAt).toBe(START + DAY);
    expect(refreshToken.createdAt).toBe(START);
    expect(refreshToken.expiresAt).toBe(START + 30 * DAY);
    expect(access.scopes).toEqual(["mcp.tools", "offline_access"]);
    expect(access.id).toMatch(/^at_[0-9a-f]+$/);
    expect(refreshToken.id).toMatch(/^rt_[0-9a-f]+$/);
    expect(connection.id).toMatch(/^conn_/);

    // Token plaintext and stored verifier hashes must never cross the snapshot boundary.
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain(client.accessToken);
    expect(serialized).not.toContain(client.refreshToken);
    expect(serialized).not.toContain(sha256(client.accessToken));
    expect(serialized).not.toContain(sha256(client.refreshToken));
  });

  it("keeps the connection identity across refresh rotation and drops expired tokens", async () => {
    const { hub, baseUrl } = await bootHub(makeTempDir());
    const client = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const before = hub.getSnapshot(false).authConnections.connections[0];
    const originalAccessId = before.accessTokens[0].id;

    vi.setSystemTime(START + HOUR);
    const renewed = await refresh(baseUrl, client, client.refreshToken);
    expect(renewed.status).toBe(200);

    const rotated = hub.getSnapshot(false).authConnections;
    expect(rotated.connections).toHaveLength(1);
    const connection = rotated.connections[0];
    expect(connection.id).toBe(before.id);
    expect(connection.createdAt).toBe(START);
    expect(connection.lastIssuedAt).toBe(START + HOUR);
    expect(connection.accessTokens.map((token) => token.id)).toContain(originalAccessId);
    expect(connection.accessTokens).toHaveLength(2);
    expect(connection.accessTokens.map((token) => token.expiresAt).sort()).toEqual([
      START + DAY,
      START + HOUR + DAY,
    ]);
    expect(connection.refreshTokens).toHaveLength(1);
    expect(connection.refreshTokens[0].id).not.toBe(before.refreshTokens[0].id);
    expect(connection.refreshTokens[0].expiresAt).toBe(START + HOUR + 30 * DAY);

    // The original access token expires at START + 24h, the rotated one lasts until START + 25h.
    vi.setSystemTime(START + 25 * HOUR);
    const afterFirstExpiry = hub.getSnapshot(false).authConnections;
    expect(afterFirstExpiry.connections).toHaveLength(1);
    expect(afterFirstExpiry.connections[0].accessTokens).toHaveLength(1);
    expect(afterFirstExpiry.connections[0].accessTokens[0].id).not.toBe(originalAccessId);
    expect(afterFirstExpiry.tokenCount).toBe(1);

    // Access tokens all expire but the refresh token keeps the connection visible.
    vi.setSystemTime(START + 26 * HOUR);
    const refreshOnly = hub.getSnapshot(false).authConnections;
    expect(refreshOnly.connections).toHaveLength(1);
    expect(refreshOnly.connections[0].accessTokens).toEqual([]);
    expect(refreshOnly.connections[0].refreshTokens).toHaveLength(1);
    expect(refreshOnly.tokenCount).toBe(0);
    expect(refreshOnly.refreshTokenCount).toBe(1);

    // After the refresh lifetime from the last renewal, the connection disappears.
    vi.setSystemTime(START + HOUR + 30 * DAY + 1);
    const expired = hub.getSnapshot(false).authConnections;
    expect(expired.connections).toEqual([]);
    expect(expired.tokenCount).toBe(0);
    expect(expired.refreshTokenCount).toBe(0);
  });

  it("revokes one connection's tokens without touching other connections, before and after restart", async () => {
    const stateDir = makeTempDir();
    let { hub, baseUrl } = await bootHub(stateDir);
    const first = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code, "First client");
    const second = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code, "Second client");
    const before = hub.getSnapshot(false).authConnections;
    expect(before.connections).toHaveLength(2);
    const firstConnection = before.connections.find((item) => item.clientId === first.clientId)!;
    const secondConnection = before.connections.find((item) => item.clientId === second.clientId)!;
    expect(firstConnection.id).not.toBe(secondConnection.id);

    const removed = hub.revokeAuthConnection(firstConnection.id);
    expect(removed).toEqual({
      clientId: first.clientId,
      accessTokens: 1,
      refreshTokens: 1,
    });

    const after = hub.getSnapshot(false).authConnections;
    expect(after.connections.map((item) => item.clientId)).toEqual([second.clientId]);
    expect(after).toMatchObject({ tokenCount: 1, refreshTokenCount: 1 });
    expect(await listTools(baseUrl, first.accessToken)).toBe(401);
    expect(await refresh(baseUrl, first, first.refreshToken)).toMatchObject({
      status: 400,
      body: { error: "invalid_grant" },
    });
    expect(await listTools(baseUrl, second.accessToken)).toBe(200);
    const renewed = await refresh(baseUrl, second, second.refreshToken);
    expect(renewed.status).toBe(200);

    // Unknown or already revoked connection ids must never fall back to revoking everything.
    expect(hub.revokeAuthConnection("conn_never-issued")).toBeNull();
    expect(hub.revokeAuthConnection(firstConnection.id)).toBeNull();
    expect(await listTools(baseUrl, second.accessToken)).toBe(200);
    // The refreshed second connection keeps its old access token alongside the new pair.
    expect(hub.getSnapshot(false).authConnections).toMatchObject({
      tokenCount: 2,
      refreshTokenCount: 1,
    });

    ({ hub, baseUrl } = await restart(hub, stateDir));
    const restarted = hub.getSnapshot(false).authConnections;
    expect(restarted.connections).toHaveLength(1);
    expect(restarted.connections[0].id).toBe(secondConnection.id);
    expect(await listTools(baseUrl, first.accessToken)).toBe(401);
    expect((await refresh(baseUrl, first, first.refreshToken)).status).toBe(400);
    expect(await listTools(baseUrl, second.accessToken)).toBe(200);
    expect((await refresh(baseUrl, second, renewed.body.refresh_token!)).status).toBe(200);
  });

  it("revokes a single token with the exact scope shown to the user", async () => {
    const { hub, baseUrl } = await bootHub(makeTempDir());
    const client = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const initial = hub.getSnapshot(false).authConnections.connections[0];
    const accessId = initial.accessTokens[0].id;
    const refreshId = initial.refreshTokens[0].id;

    expect(hub.revokeAuthTokenById(accessId)).toEqual({
      tokenType: "access",
      clientId: client.clientId,
    });
    expect(await listTools(baseUrl, client.accessToken)).toBe(401);

    // Revoking an access token leaves the refresh token able to issue a new pair.
    const renewed = await refresh(baseUrl, client, client.refreshToken);
    expect(renewed.status).toBe(200);
    const afterRenewal = hub.getSnapshot(false).authConnections.connections[0];
    expect(afterRenewal.id).toBe(initial.id);
    expect(afterRenewal.accessTokens).toHaveLength(1);
    expect(afterRenewal.accessTokens[0].id).not.toBe(accessId);
    expect(afterRenewal.refreshTokens).toHaveLength(1);
    expect(afterRenewal.refreshTokens[0].id).not.toBe(refreshId);
    expect(await listTools(baseUrl, renewed.body.access_token!)).toBe(200);

    // Revoking a refresh token leaves already-issued access tokens usable until expiry.
    const rotatedRefreshId = afterRenewal.refreshTokens[0].id;
    expect(hub.revokeAuthTokenById(rotatedRefreshId)).toEqual({
      tokenType: "refresh",
      clientId: client.clientId,
    });
    expect(await refresh(baseUrl, client, renewed.body.refresh_token!)).toMatchObject({
      status: 400,
      body: { error: "invalid_grant" },
    });
    expect(await listTools(baseUrl, renewed.body.access_token!)).toBe(200);
    const refreshRevoked = hub.getSnapshot(false).authConnections;
    expect(refreshRevoked.connections).toHaveLength(1);
    expect(refreshRevoked.connections[0].accessTokens).toHaveLength(1);
    expect(refreshRevoked.connections[0].refreshTokens).toEqual([]);
    expect(refreshRevoked).toMatchObject({ tokenCount: 1, refreshTokenCount: 0 });

    // Unknown ids are a no-op.
    expect(hub.revokeAuthTokenById("at_never-issued")).toBeNull();
    expect(hub.revokeAuthTokenById("rt_never-issued")).toBeNull();
    expect(await listTools(baseUrl, renewed.body.access_token!)).toBe(200);

    // Once the remaining access token expires, the connection disappears.
    vi.setSystemTime(Date.now() + DAY + 1);
    const expired = hub.getSnapshot(false).authConnections;
    expect(expired.connections).toEqual([]);
    expect(expired.tokenCount).toBe(0);
  });

  it("keeps legacy tokens without pairing identity separate and never revokes them as a connection", async () => {
    const stateDir = makeTempDir();
    let running = await bootHub(stateDir);
    const client = await completeOAuthFlow(running.baseUrl, running.hub.createPairingWindow().code, "Legacy client");
    await running.hub.close();
    hubs.splice(hubs.indexOf(running.hub), 1);

    // Older versions stored tokens without a pairing identity.
    const stateFile = path.join(stateDir, "auth-state.json");
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
      accessTokens: Record<string, { pairingId?: string }>;
      refreshTokens: Record<string, { pairingId?: string }>;
    };
    for (const record of Object.values(state.accessTokens)) delete record.pairingId;
    for (const record of Object.values(state.refreshTokens)) delete record.pairingId;
    fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");

    running = await bootHub(stateDir);
    const legacy = running.hub.getSnapshot(false).authConnections;
    expect(legacy.connections).toEqual([]);
    expect(legacy.unattributedTokens).toHaveLength(2);
    const accessToken = legacy.unattributedTokens.find((token) => token.kind === "access")!;
    const refreshToken = legacy.unattributedTokens.find((token) => token.kind === "refresh")!;
    expect(accessToken).toMatchObject({
      kind: "access",
      clientId: client.clientId,
      clientName: "Legacy client",
      reason: "missing_pairing_id",
    });
    expect(refreshToken).toMatchObject({
      kind: "refresh",
      clientId: client.clientId,
      reason: "missing_pairing_id",
    });
    expect(accessToken.id).not.toBe(refreshToken.id);
    expect(legacy).toMatchObject({ tokenCount: 1, refreshTokenCount: 1 });

    // A connection-level revoke cannot select unattributed tokens, so nothing may happen.
    expect(running.hub.revokeAuthConnection("conn_anything")).toBeNull();
    expect(running.hub.getSnapshot(false).authConnections.unattributedTokens).toHaveLength(2);

    // Only the named legacy token is revoked; the other legacy token stays untouched.
    expect(running.hub.revokeAuthTokenById(accessToken.id)).toEqual({
      tokenType: "access",
      clientId: client.clientId,
    });
    const remaining = running.hub.getSnapshot(false).authConnections;
    expect(remaining.connections).toEqual([]);
    expect(remaining.unattributedTokens.map((token) => token.id)).toEqual([refreshToken.id]);
    expect(remaining).toMatchObject({ tokenCount: 0, refreshTokenCount: 1 });
    expect(await listTools(running.baseUrl, client.accessToken)).toBe(401);
    expect(running.hub.revokeAuthTokenById(refreshToken.id)).toEqual({
      tokenType: "refresh",
      clientId: client.clientId,
    });
    expect(await refresh(running.baseUrl, client, client.refreshToken)).toMatchObject({
      status: 400,
      body: { error: "invalid_grant" },
    });
    expect(running.hub.getSnapshot(false).authConnections.unattributedTokens).toEqual([]);
  });

  it("pushes updated connection lifetimes after rotation and single-token revocation", async () => {
    const { hub, baseUrl } = await bootHub(makeTempDir());
    const client = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);
    const pushed: Array<ReturnType<HubService["getSnapshot"]>["authConnections"]> = [];
    hub.on("state-changed", () => {
      pushed.push(hub.getSnapshot(false).authConnections);
    });

    const renewed = await refresh(baseUrl, client, client.refreshToken);
    expect(renewed.status).toBe(200);
    expect(pushed.at(-1)?.connections[0].accessTokens).toHaveLength(2);
    expect(pushed.at(-1)?.connections[0].refreshTokens).toHaveLength(1);

    // RFC 7009 single-token revoke still only removes the named token.
    await revoke(baseUrl, renewed.body.refresh_token!);
    expect(pushed.at(-1)?.connections[0].refreshTokens).toEqual([]);
    expect(pushed.at(-1)?.connections[0].accessTokens).toHaveLength(2);
    expect(await listTools(baseUrl, client.accessToken)).toBe(200);
    expect(await listTools(baseUrl, renewed.body.access_token!)).toBe(200);

    await revoke(baseUrl, renewed.body.access_token!);
    expect(pushed.at(-1)?.connections[0].accessTokens).toHaveLength(1);
    expect(await listTools(baseUrl, client.accessToken)).toBe(200);

    await revoke(baseUrl, client.accessToken);
    expect(pushed.at(-1)?.connections).toEqual([]);
    expect(pushed.at(-1)?.tokenCount).toBe(0);
  });

  it("announces token expiry to the desktop without a request or manual refresh", async () => {
    vi.useRealTimers();
    const stateDir = makeTempDir();
    const { hub, baseUrl } = await bootHub(stateDir, {
      authStoreOptions: { accessTokenTtlMs: 800, refreshTokenTtlMs: 1600 },
    });
    const client = await completeOAuthFlow(baseUrl, hub.createPairingWindow().code);

    const waitFor = (predicate: (auth: ReturnType<HubService["getSnapshot"]>["authConnections"]) => boolean) =>
      new Promise<ReturnType<HubService["getSnapshot"]>["authConnections"]>((resolve, reject) => {
        const timer = setTimeout(() => {
          hub.off("state-changed", check);
          reject(new Error("timed out waiting for expiry snapshot"));
        }, 4000);
        const check = () => {
          const auth = hub.getSnapshot(false).authConnections;
          if (!predicate(auth)) return;
          clearTimeout(timer);
          hub.off("state-changed", check);
          resolve(auth);
        };
        hub.on("state-changed", check);
        check();
      });

    const accessExpired = await waitFor((auth) => auth.tokenCount === 0 && auth.refreshTokenCount === 1);
    expect(accessExpired.connections).toHaveLength(1);
    expect(accessExpired.connections[0].accessTokens).toEqual([]);
    expect(accessExpired.connections[0].refreshTokens).toHaveLength(1);
    expect(await listTools(baseUrl, client.accessToken)).toBe(401);
    // The timer path persists the cleanup, not only the in-memory snapshot.
    const stateAfterAccessExpiry = JSON.parse(
      fs.readFileSync(path.join(stateDir, "auth-state.json"), "utf8")
    ) as { accessTokens: Record<string, unknown>; refreshTokens: Record<string, unknown> };
    expect(Object.keys(stateAfterAccessExpiry.accessTokens)).toHaveLength(0);
    expect(Object.keys(stateAfterAccessExpiry.refreshTokens)).toHaveLength(1);

    const refreshExpired = await waitFor((auth) => auth.refreshTokenCount === 0 && auth.connections.length === 0);
    expect(refreshExpired.tokenCount).toBe(0);
    expect(refreshExpired.refreshTokenCount).toBe(0);
    const stateAfterRefreshExpiry = JSON.parse(
      fs.readFileSync(path.join(stateDir, "auth-state.json"), "utf8")
    ) as { accessTokens: Record<string, unknown>; refreshTokens: Record<string, unknown> };
    expect(Object.keys(stateAfterRefreshExpiry.accessTokens)).toHaveLength(0);
    expect(Object.keys(stateAfterRefreshExpiry.refreshTokens)).toHaveLength(0);
  }, 10_000);
});
