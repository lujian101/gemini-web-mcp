import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../config.js";

export const SUPPORTED_SCOPES = ["mcp.tools", "offline_access"] as const;

export type TokenEndpointAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export interface RegisteredClient {
  clientId: string;
  clientName?: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: TokenEndpointAuthMethod;
  clientSecretHash?: string;
  createdAt: number;
}

export interface AccessTokenRecord {
  tokenHash: string;
  pairingId?: string;
  clientId: string;
  scopes: string[];
  expiresAt: number;
  createdAt: number;
}

export interface RefreshTokenRecord {
  tokenHash: string;
  pairingId?: string;
  clientId: string;
  scopes: string[];
  expiresAt: number;
  createdAt: number;
}

interface AuthStateFile {
  version: 1;
  clients: Record<string, RegisteredClient>;
  accessTokens: Record<string, AccessTokenRecord>;
  refreshTokens: Record<string, RefreshTokenRecord>;
}

export type AuthTokenKind = "access" | "refresh";

/** Non-secret token metadata shown in the desktop authorization center. */
export interface AuthTokenSummary {
  id: string;
  createdAt: number;
  expiresAt: number;
  scopes: string[];
}

export interface AuthConnectionSummary {
  id: string;
  clientId: string;
  clientName?: string;
  scopes: string[];
  createdAt: number;
  lastIssuedAt: number;
  accessTokens: AuthTokenSummary[];
  refreshTokens: AuthTokenSummary[];
}

export interface UnattributedAuthTokenSummary extends AuthTokenSummary {
  kind: AuthTokenKind;
  clientId: string;
  clientName?: string;
  reason: "missing_pairing_id";
}

export interface AuthConnectionsSnapshot {
  observedAt: number;
  connections: AuthConnectionSummary[];
  unattributedTokens: UnattributedAuthTokenSummary[];
  tokenCount: number;
  refreshTokenCount: number;
  clientCount: number;
}

export interface RevokedTokenSummary {
  tokenType: AuthTokenKind;
  clientId: string;
}

export interface RevokedConnectionSummary {
  clientId: string | null;
  accessTokens: number;
  refreshTokens: number;
}

function connectionSummaryId(pairingId: string): string {
  return `conn_${sha256Hex(`gemini-web-mcp:connection:${pairingId}`).slice(0, 12)}`;
}

function tokenSummaryId(kind: AuthTokenKind, tokenHash: string): string {
  const prefix = kind === "access" ? "at" : "rt";
  return `${prefix}_${sha256Hex(`gemini-web-mcp:token:${kind}:${tokenHash}`).slice(0, 12)}`;
}

function normalizePairingId(pairingId: string | undefined): string {
  return typeof pairingId === "string" ? pairingId.trim() : "";
}

interface AuthorizationCodeRecord {
  codeHash: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function base64UrlSha256(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function filterScopes(rawScope: string | undefined, supported: readonly string[] = SUPPORTED_SCOPES): string[] {
  if (!rawScope || !rawScope.trim()) {
    return [...supported];
  }
  const requested = rawScope
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const filtered = requested.filter((s) => supported.includes(s));
  return filtered.length > 0 ? filtered : [...supported];
}

export interface AuthStoreOptions {
  stateDir: string;
  accessTokenTtlMs?: number;
  refreshTokenTtlMs?: number;
  authCodeTtlMs?: number;
}

export class AuthStore {
  private readonly filePath: string;
  private readonly accessTokenTtlMs: number;
  private readonly refreshTokenTtlMs: number;
  private readonly authCodeTtlMs: number;
  private state: AuthStateFile;
  private authCodes = new Map<string, AuthorizationCodeRecord>();

  constructor(opts: AuthStoreOptions) {
    this.filePath = path.join(opts.stateDir, "auth-state.json");
    this.accessTokenTtlMs = opts.accessTokenTtlMs ?? 24 * 60 * 60_000;
    this.refreshTokenTtlMs = opts.refreshTokenTtlMs ?? 30 * 24 * 60 * 60_000;
    this.authCodeTtlMs = opts.authCodeTtlMs ?? 5 * 60_000;
    this.state = this.load();
  }

  private load(): AuthStateFile {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<AuthStateFile>;
        if (parsed.version === 1) {
          return {
            version: 1,
            clients: parsed.clients ?? {},
            accessTokens: parsed.accessTokens ?? {},
            refreshTokens: parsed.refreshTokens ?? {},
          };
        }
      }
    } catch {
      // Corrupt or unreadable state file falls back to clean store.
    }
    return { version: 1, clients: {}, accessTokens: {}, refreshTokens: {} };
  }

  private save(): void {
    this.pruneExpired();
    writeFileAtomic(this.filePath, JSON.stringify(this.state, null, 2));
  }

  private pruneExpired(now = Date.now()): number {
    let removed = 0;
    for (const [k, rec] of Object.entries(this.state.accessTokens)) {
      if (now > rec.expiresAt) {
        delete this.state.accessTokens[k];
        removed++;
      }
    }
    for (const [k, rec] of Object.entries(this.state.refreshTokens)) {
      if (now > rec.expiresAt) {
        delete this.state.refreshTokens[k];
        removed++;
      }
    }
    for (const [k, rec] of this.authCodes) {
      if (now > rec.expiresAt) this.authCodes.delete(k);
    }
    return removed;
  }

  registerClient(input: {
    clientName?: string;
    redirectUris: string[];
    tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
  }): { client: RegisteredClient; clientSecret?: string } {
    const clientId = `gem_${randomBytes(12).toString("base64url")}`;
    const method = input.tokenEndpointAuthMethod ?? "none";
    let clientSecret: string | undefined;
    let clientSecretHash: string | undefined;
    if (method === "client_secret_post" || method === "client_secret_basic") {
      clientSecret = `gemsec_${randomBytes(24).toString("base64url")}`;
      clientSecretHash = sha256Hex(clientSecret);
    }
    const client: RegisteredClient = {
      clientId,
      clientName: input.clientName,
      redirectUris: input.redirectUris,
      tokenEndpointAuthMethod: method,
      clientSecretHash,
      createdAt: Date.now(),
    };
    this.state.clients[clientId] = client;
    this.save();
    return { client, clientSecret };
  }

  getClient(clientId: string): RegisteredClient | undefined {
    return this.state.clients[clientId];
  }

  verifyClientSecret(client: RegisteredClient, providedSecret: string | undefined): boolean {
    if (client.tokenEndpointAuthMethod === "none" || !client.clientSecretHash) {
      return true;
    }
    if (!providedSecret) return false;
    return safeEqual(sha256Hex(providedSecret), client.clientSecretHash);
  }

  createAuthorizationCode(input: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    scopes: string[];
    resource?: string;
  }): string {
    this.pruneExpired();
    const raw = randomBytes(24).toString("base64url");
    const codeHash = sha256Hex(raw);
    this.authCodes.set(codeHash, {
      codeHash,
      clientId: input.clientId,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      scopes: input.scopes,
      resource: input.resource,
      expiresAt: Date.now() + this.authCodeTtlMs,
    });
    return raw;
  }

  consumeAuthorizationCode(code: string): AuthorizationCodeRecord | undefined {
    this.pruneExpired();
    const codeHash = sha256Hex(code);
    const record = this.authCodes.get(codeHash);
    if (!record) return undefined;
    this.authCodes.delete(codeHash);
    if (Date.now() > record.expiresAt) return undefined;
    return record;
  }

  issueTokens(input: { clientId: string; scopes: string[]; pairingId?: string }): {
    accessToken: string;
    refreshToken?: string;
    expiresIn: number;
    scopes: string[];
  } {
    const now = Date.now();
    const accessToken = `gemat_${randomBytes(32).toString("base64url")}`;
    const pairingId = input.pairingId ?? randomBytes(16).toString("hex");
    const accessHash = sha256Hex(accessToken);
    this.state.accessTokens[accessHash] = {
      tokenHash: accessHash,
      pairingId,
      clientId: input.clientId,
      scopes: input.scopes,
      createdAt: now,
      expiresAt: now + this.accessTokenTtlMs,
    };

    let refreshToken: string | undefined;
    if (input.scopes.includes("offline_access")) {
      refreshToken = `gemrt_${randomBytes(32).toString("base64url")}`;
      const refreshHash = sha256Hex(refreshToken);
      this.state.refreshTokens[refreshHash] = {
        tokenHash: refreshHash,
        pairingId,
        clientId: input.clientId,
        scopes: input.scopes,
        createdAt: now,
        expiresAt: now + this.refreshTokenTtlMs,
      };
    }
    this.save();
    return {
      accessToken,
      refreshToken,
      expiresIn: Math.floor(this.accessTokenTtlMs / 1000),
      scopes: input.scopes,
    };
  }

  verifyAccessToken(
    token: string
  ): { ok: true; record: AccessTokenRecord } | { ok: false; reason: "invalid" | "expired" } {
    const hash = sha256Hex(token);
    const record = this.state.accessTokens[hash];
    if (!record) return { ok: false, reason: "invalid" };
    if (Date.now() > record.expiresAt) {
      delete this.state.accessTokens[hash];
      this.save();
      return { ok: false, reason: "expired" };
    }
    return { ok: true, record };
  }

  refresh(
    refreshToken: string,
    clientId: string
  ):
    | { ok: true; tokens: { accessToken: string; refreshToken?: string; expiresIn: number; scopes: string[] } }
    | { ok: false; reason: "invalid_grant" } {
    const hash = sha256Hex(refreshToken);
    const existing = this.state.refreshTokens[hash];
    if (!existing || existing.clientId !== clientId || Date.now() > existing.expiresAt) {
      if (existing) {
        delete this.state.refreshTokens[hash];
        this.save();
      }
      return { ok: false, reason: "invalid_grant" };
    }
    // Rotate refresh token on use.
    delete this.state.refreshTokens[hash];
    const tokens = this.issueTokens({ clientId, scopes: existing.scopes, pairingId: existing.pairingId });
    return { ok: true, tokens };
  }

  revokeToken(token: string): { tokenType: "access" | "refresh"; clientId: string } | null {
    const hash = sha256Hex(token);
    // `delete` reports true even for a missing key, so each table is checked before removal.
    const tokenType: "access" | "refresh" | null = hash in this.state.accessTokens
      ? "access"
      : hash in this.state.refreshTokens
        ? "refresh"
        : null;
    if (!tokenType) return null;
    const record =
      tokenType === "access" ? this.state.accessTokens[hash] : this.state.refreshTokens[hash];
    delete this.state.accessTokens[hash];
    delete this.state.refreshTokens[hash];
    this.save();
    return { tokenType, clientId: record.clientId };
  }

  tokenCount(): number {
    this.pruneExpired();
    return Object.keys(this.state.accessTokens).length;
  }

  refreshTokenCount(): number {
    this.pruneExpired();
    return Object.keys(this.state.refreshTokens).length;
  }

  clientCount(): number {
    return Object.keys(this.state.clients).length;
  }

  /**
   * Lists every active token grouped by pairing identity. Tokens issued before
   * pairing identities were recorded are returned separately so callers never
   * mistake a full revocation for a per-connection one.
   */
  private pruneExpiredAndPersist(now = Date.now()): number {
    const removed = this.pruneExpired(now);
    if (removed > 0) this.save();
    return removed;
  }

  /** Removes expired tokens, persists the cleanup, and reports how many were removed. */
  pruneExpiredTokens(now = Date.now()): number {
    return this.pruneExpiredAndPersist(now);
  }

  /** Pairings with a live access or refresh token. Legacy unattributed tokens are excluded. */
  activePairingIds(now = Date.now()): Set<string> {
    const ids = new Set<string>();
    for (const records of [this.state.accessTokens, this.state.refreshTokens]) {
      for (const record of Object.values(records)) {
        if (record.expiresAt > now && record.pairingId) ids.add(record.pairingId);
      }
    }
    return ids;
  }

  getConnectionsSnapshot(): AuthConnectionsSnapshot {
    const now = Date.now();
    this.pruneExpiredAndPersist(now);

    interface ConnectionAccumulator {
      pairingId: string;
      clientId: string;
      clientName?: string;
      scopes: Set<string>;
      createdAt: number;
      lastIssuedAt: number;
      accessTokens: AuthTokenSummary[];
      refreshTokens: AuthTokenSummary[];
    }

    const byPairing = new Map<string, ConnectionAccumulator>();
    const unattributedTokens: UnattributedAuthTokenSummary[] = [];
    let tokenCount = 0;
    let refreshTokenCount = 0;

    const collect = (
      kind: AuthTokenKind,
      hash: string,
      record: AccessTokenRecord | RefreshTokenRecord
    ): void => {
      const summary: AuthTokenSummary = {
        id: tokenSummaryId(kind, hash),
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        scopes: [...record.scopes],
      };
      const client = this.state.clients[record.clientId];
      const pairingId = normalizePairingId(record.pairingId);
      if (!pairingId) {
        unattributedTokens.push({
          ...summary,
          kind,
          clientId: record.clientId,
          clientName: client?.clientName,
          reason: "missing_pairing_id",
        });
      } else {
        let connection = byPairing.get(pairingId);
        if (!connection) {
          connection = {
            pairingId,
            clientId: record.clientId,
            clientName: client?.clientName,
            scopes: new Set<string>(),
            createdAt: record.createdAt,
            lastIssuedAt: record.createdAt,
            accessTokens: [],
            refreshTokens: [],
          };
          byPairing.set(pairingId, connection);
        }
        for (const scope of record.scopes) connection.scopes.add(scope);
        connection.createdAt = Math.min(connection.createdAt, record.createdAt);
        connection.lastIssuedAt = Math.max(connection.lastIssuedAt, record.createdAt);
        if (kind === "access") connection.accessTokens.push(summary);
        else connection.refreshTokens.push(summary);
      }
      if (kind === "access") tokenCount++;
      else refreshTokenCount++;
    };

    for (const [hash, record] of Object.entries(this.state.accessTokens)) {
      collect("access", hash, record);
    }
    for (const [hash, record] of Object.entries(this.state.refreshTokens)) {
      collect("refresh", hash, record);
    }

    const connections: AuthConnectionSummary[] = [...byPairing.values()]
      .map((connection) => ({
        id: connectionSummaryId(connection.pairingId),
        clientId: connection.clientId,
        clientName: connection.clientName,
        scopes: [...connection.scopes],
        createdAt: connection.createdAt,
        lastIssuedAt: connection.lastIssuedAt,
        accessTokens: connection.accessTokens.sort(
          (a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)
        ),
        refreshTokens: connection.refreshTokens.sort(
          (a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)
        ),
      }))
      .sort((a, b) => b.lastIssuedAt - a.lastIssuedAt || a.id.localeCompare(b.id));

    unattributedTokens.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));

    return {
      observedAt: now,
      connections,
      unattributedTokens,
      tokenCount,
      refreshTokenCount,
      clientCount: this.clientCount(),
    };
  }

  /** Timestamp at which the next active token expires, or null when no token remains. */
  nextTokenExpiryAt(): number | null {
    this.pruneExpiredAndPersist();
    let next: number | null = null;
    for (const record of Object.values(this.state.accessTokens)) {
      if (next === null || record.expiresAt < next) next = record.expiresAt;
    }
    for (const record of Object.values(this.state.refreshTokens)) {
      if (next === null || record.expiresAt < next) next = record.expiresAt;
    }
    return next;
  }

  /** Revokes exactly one access or refresh token identified by its display-safe id. */
  revokeTokenById(tokenId: string): RevokedTokenSummary | null {
    this.pruneExpired();
    for (const [hash, record] of Object.entries(this.state.accessTokens)) {
      if (tokenSummaryId("access", hash) === tokenId) {
        delete this.state.accessTokens[hash];
        this.save();
        return { tokenType: "access", clientId: record.clientId };
      }
    }
    for (const [hash, record] of Object.entries(this.state.refreshTokens)) {
      if (tokenSummaryId("refresh", hash) === tokenId) {
        delete this.state.refreshTokens[hash];
        this.save();
        return { tokenType: "refresh", clientId: record.clientId };
      }
    }
    return null;
  }

  /**
   * Revokes every access and refresh token that shares one pairing identity.
   * Tokens without a pairing identity are never selected. Returns null when no
   * token belongs to the requested connection.
   */
  revokeConnectionById(connectionId: string): RevokedConnectionSummary | null {
    this.pruneExpired();
    const pairingIds = new Set<string>();
    for (const record of [
      ...Object.values(this.state.accessTokens),
      ...Object.values(this.state.refreshTokens),
    ]) {
      const pairingId = normalizePairingId(record.pairingId);
      if (pairingId && connectionSummaryId(pairingId) === connectionId) pairingIds.add(pairingId);
    }
    if (pairingIds.size === 0) return null;

    let accessTokens = 0;
    let refreshTokens = 0;
    let clientId: string | null = null;
    for (const [hash, record] of Object.entries(this.state.accessTokens)) {
      const pairingId = normalizePairingId(record.pairingId);
      if (pairingId && pairingIds.has(pairingId)) {
        delete this.state.accessTokens[hash];
        accessTokens++;
        clientId ??= record.clientId;
      }
    }
    for (const [hash, record] of Object.entries(this.state.refreshTokens)) {
      const pairingId = normalizePairingId(record.pairingId);
      if (pairingId && pairingIds.has(pairingId)) {
        delete this.state.refreshTokens[hash];
        refreshTokens++;
        clientId ??= record.clientId;
      }
    }
    if (accessTokens + refreshTokens === 0) return null;
    this.save();
    return { clientId, accessTokens, refreshTokens };
  }

  revokeAllTokens(): void {
    this.state.accessTokens = {};
    this.state.refreshTokens = {};
    this.authCodes.clear();
    this.save();
  }
}

// ---- One-time pairing session manager --------------------------------------

export interface PairingSession {
  id: string;
  codeHash: Buffer;
  createdAt: number;
  expiresAt: number;
  attemptsLeft: number;
  used: boolean;
}

export type PairingVerifyResult =
  | { ok: true; sessionId: string }
  | {
      ok: false;
      reason: "invalid" | "expired" | "too_many_attempts" | "rate_limited" | "no_active_session";
      attemptsLeft?: number;
    };

const PAIRING_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function generatePairingRaw(length = 8): string {
  const chars: string[] = [];
  const limit = Math.floor(256 / PAIRING_ALPHABET.length) * PAIRING_ALPHABET.length;
  while (chars.length < length) {
    const bytes = randomBytes(length * 2);
    for (const byte of bytes) {
      if (byte < limit) {
        chars.push(PAIRING_ALPHABET[byte % PAIRING_ALPHABET.length]);
        if (chars.length === length) break;
      }
    }
  }
  return chars.join("");
}

function hashPairing(code: string): Buffer {
  return createHash("sha256").update(code, "utf8").digest();
}

export function formatPairingCode(raw: string): string {
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

export function normalizePairingCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z2-9]/g, "");
}

export interface PairingManagerOptions {
  ttlMs?: number;
  maxAttempts?: number;
  ipRateLimit?: number;
  ipRateWindowMs?: number;
}

export class PairingManager {
  private current: PairingSession | null = null;
  private ipHits = new Map<string, { count: number; resetAt: number }>();
  private readonly ttlMs: number;
  private readonly maxAttempts: number;
  private readonly ipRateLimit: number;
  private readonly ipRateWindowMs: number;

  constructor(opts: PairingManagerOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 10 * 60_000;
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.ipRateLimit = opts.ipRateLimit ?? 15;
    this.ipRateWindowMs = opts.ipRateWindowMs ?? 60_000;
  }

  create(ttlOverrideMs?: number): { sessionId: string; code: string; expiresAt: number } {
    const raw = generatePairingRaw();
    const ttl = ttlOverrideMs ?? this.ttlMs;
    const session: PairingSession = {
      id: randomBytes(16).toString("hex"),
      codeHash: hashPairing(raw),
      createdAt: Date.now(),
      expiresAt: Date.now() + ttl,
      attemptsLeft: this.maxAttempts,
      used: false,
    };
    this.current = session;
    return { sessionId: session.id, code: formatPairingCode(raw), expiresAt: session.expiresAt };
  }

  hasActiveSession(): boolean {
    if (!this.current) return false;
    if (this.current.used || Date.now() > this.current.expiresAt || this.current.attemptsLeft <= 0) {
      this.current = null;
      return false;
    }
    return true;
  }

  invalidate(): void {
    this.current = null;
  }

  private checkIpRate(ip: string | undefined): boolean {
    if (!ip) return true;
    const now = Date.now();
    const entry = this.ipHits.get(ip);
    if (!entry || now > entry.resetAt) {
      this.ipHits.set(ip, { count: 1, resetAt: now + this.ipRateWindowMs });
      return true;
    }
    entry.count++;
    return entry.count <= this.ipRateLimit;
  }

  verify(codeInput: string, ip?: string): PairingVerifyResult {
    if (!this.checkIpRate(ip)) {
      return { ok: false, reason: "rate_limited" };
    }
    const session = this.current;
    if (!session || session.used) {
      return { ok: false, reason: "no_active_session" };
    }
    if (Date.now() > session.expiresAt) {
      this.current = null;
      return { ok: false, reason: "expired" };
    }
    if (session.attemptsLeft <= 0) {
      this.current = null;
      return { ok: false, reason: "too_many_attempts" };
    }
    const normalized = normalizePairingCode(codeInput);
    const inputHash = hashPairing(normalized);
    if (timingSafeEqual(inputHash, session.codeHash)) {
      session.used = true;
      this.current = null;
      return { ok: true, sessionId: session.id };
    }
    session.attemptsLeft--;
    if (session.attemptsLeft <= 0) {
      this.current = null;
      return { ok: false, reason: "too_many_attempts" };
    }
    return { ok: false, reason: "invalid", attemptsLeft: session.attemptsLeft };
  }
}
