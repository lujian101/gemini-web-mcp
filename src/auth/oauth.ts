import { Router, json, urlencoded, type NextFunction, type Request, type Response } from "express";
import { randomBytes } from "node:crypto";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  AuthStore,
  PairingManager,
  SUPPORTED_SCOPES,
  base64UrlSha256,
  filterScopes,
  safeEqual,
  type TokenEndpointAuthMethod,
} from "./store.js";
import { SERVICE_NAME } from "../config.js";
import {
  DEFAULT_RESOLVED_LOCALE,
  createTranslator,
  type ResolvedLocale,
} from "../core/i18n.js";

export interface OAuthDeps {
  store: AuthStore;
  pairing: PairingManager;
  deviceLabel: string;
  getBaseUrl: (req: Request) => string;
  /** 每次请求读取当前生效语言，切换后无需重启即可刷新配对授权页文案。 */
  getLocale?: () => ResolvedLocale;
  isPaused?: () => boolean;
  log?: (event: string, meta?: Record<string, unknown>) => void;
}

interface PendingAuthRequest {
  id: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state?: string;
  codeChallenge: string;
  resource?: string;
  expiresAt: number;
}

export interface AuthorizedRequest extends Request {
  auth?: AuthInfo;
  pairingId?: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function setAuthSecurityHeaders(res: Response): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self' https:; base-uri 'none'; frame-ancestors 'none'"
  );
}

function isAllowedRedirectUri(uri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
    return true;
  }
  return false;
}

function parseTokenAuthMethod(raw: unknown): TokenEndpointAuthMethod | null {
  if (raw === undefined || raw === null) return "none";
  if (raw === "none" || raw === "client_secret_post" || raw === "client_secret_basic") {
    return raw;
  }
  return null;
}

function extractClientCredentials(req: Request): { clientId?: string; clientSecret?: string } {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.toLowerCase().startsWith("basic ")) {
    try {
      const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep !== -1) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, sep)),
          clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
        };
      }
    } catch {
      // Fall through to body credentials.
    }
  }
  const body = (req.body ?? {}) as Record<string, string | undefined>;
  return {
    clientId: body.client_id,
    clientSecret: body.client_secret,
  };
}

function authorizationServerMetadata(base: string): Record<string, unknown> {
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [...SUPPORTED_SCOPES],
    logo_uri: `${base}/icon.png`,
  };
}

function protectedResourceMetadata(base: string): Record<string, unknown> {
  return {
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: [...SUPPORTED_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: SERVICE_NAME,
  };
}

function renderPairingPage(opts: {
  requestId: string;
  deviceLabel: string;
  pairingActive: boolean;
  paused?: boolean;
  error?: string;
  locale: ResolvedLocale;
}): string {
  const t = createTranslator(opts.locale);
  const escapedDevice = escapeHtml(opts.deviceLabel);
  const escapedRequestId = escapeHtml(opts.requestId);
  const errorHtml = opts.error ? `<p class="error" role="alert">${escapeHtml(opts.error)}</p>` : "";
  const [beforeDevice, ...afterDevice] = t("oauth.requestLine").split("{device}");
  const requestLineHtml = `${escapeHtml(beforeDevice ?? "")}<strong>${escapedDevice}</strong>${escapeHtml(
    afterDevice.join("{device}")
  )}`;
  const bodyHtml = opts.paused
    ? `<p class="error" role="alert">${escapeHtml(t("oauth.pausedMessage"))}</p>`
    : opts.pairingActive
      ? `<form method="POST" action="/oauth/authorize">
           <input type="hidden" name="request_id" value="${escapedRequestId}">
           <input type="text" name="pairing_code" id="pairing_code" placeholder="XXXX-XXXX"
                  autocomplete="one-time-code" autofocus maxlength="9" required>
           ${errorHtml}
           <button type="submit">${escapeHtml(t("oauth.authorizeButton"))}</button>
         </form>
         <p class="hint">${escapeHtml(t("oauth.codeHint"))}</p>`
      : `<p class="error" role="alert">${escapeHtml(t("oauth.pairingInactiveMessage"))}</p>`;

  return `<!doctype html>
<html lang="${opts.locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" type="image/png" href="/icon.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>${escapeHtml(t("oauth.pageTitle"))}</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: "Segoe UI", -apple-system, sans-serif; display: flex; align-items: center;
         justify-content: center; min-height: 100vh; margin: 0; background: #f5f5f7; color: #1d1d1f; }
  @media (prefers-color-scheme: dark) { body { background: #111; color: #eee; } .card { background: #1c1c1e !important; } }
  .card { background: #fff; border-radius: 16px; padding: 36px; max-width: 420px; width: 90%;
          box-shadow: 0 4px 24px rgba(0,0,0,.08); }
  .brand-row { display: flex; align-items: center; gap: 12px; margin-bottom: 10px; }
  .brand-icon { width: 40px; height: 40px; border-radius: 10px; flex-shrink: 0; }
  h1 { font-size: 20px; margin: 0; }
  .sub { color: #6e6e73; font-size: 14px; margin: 0 0 20px; line-height: 1.5; }
  input[type=text] { width: 100%; box-sizing: border-box; font-size: 24px; letter-spacing: 4px;
          text-align: center; text-transform: uppercase; padding: 12px; border: 1.5px solid #d2d2d7;
          border-radius: 10px; font-family: ui-monospace, monospace; background: transparent; color: inherit; }
  input[type=text]:focus { outline: none; border-color: #1a73e8; }
  button { width: 100%; margin-top: 16px; padding: 12px; font-size: 16px; border: 0; border-radius: 10px;
           background: #1a73e8; color: #fff; cursor: pointer; }
  button:hover { background: #1558b0; }
  .error { color: #d93025; font-size: 13px; margin: 12px 0 0; line-height: 1.5; }
  .hint { color: #6e6e73; font-size: 12px; margin-top: 16px; text-align: center; line-height: 1.5; }
</style>
</head>
<body>
<div class="card">
  <div class="brand-row">
    <img class="brand-icon" src="/icon.png" alt="" width="40" height="40">
    <h1>${escapeHtml(t("oauth.heading"))}</h1>
  </div>
  <p class="sub">${requestLineHtml}<br>${escapeHtml(t("oauth.disclaimer"))}</p>
  ${bodyHtml}
</div>
</body>
</html>`;
}

export function createOAuthRouter(deps: OAuthDeps): Router {
  const router = Router();
  const pendingRequests = new Map<string, PendingAuthRequest>();

  const prunePending = (): void => {
    const now = Date.now();
    for (const [id, request] of pendingRequests) {
      if (now > request.expiresAt) pendingRequests.delete(id);
    }
  };

  // ---- Discovery metadata --------------------------------------------------

  const asMetadataHandler = (req: Request, res: Response): void => {
    deps.log?.("oauth.discovery.as", { path: req.path });
    res.json(authorizationServerMetadata(deps.getBaseUrl(req)));
  };

  const prMetadataHandler = (req: Request, res: Response): void => {
    deps.log?.("oauth.discovery.pr", { path: req.path });
    res.json(protectedResourceMetadata(deps.getBaseUrl(req)));
  };

  router.get("/.well-known/oauth-authorization-server", asMetadataHandler);
  router.get("/.well-known/oauth-authorization-server/mcp", asMetadataHandler);
  router.get("/.well-known/openid-configuration", asMetadataHandler);
  router.get("/.well-known/oauth-protected-resource", prMetadataHandler);
  router.get("/.well-known/oauth-protected-resource/mcp", prMetadataHandler);

  // ---- Dynamic Client Registration (RFC 7591) ------------------------------

  router.post("/oauth/register", json(), (req, res) => {
    const body = (req.body ?? {}) as {
      client_name?: string;
      redirect_uris?: unknown;
      token_endpoint_auth_method?: unknown;
    };
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (
      redirectUris.length === 0 ||
      !redirectUris.every((uri) => typeof uri === "string" && isAllowedRedirectUri(uri))
    ) {
      deps.log?.("oauth.register.rejected", { reason: "invalid_redirect_uri" });
      res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: "redirect_uris must be https URLs (or http://localhost for development)",
      });
      return;
    }
    const authMethod = parseTokenAuthMethod(body.token_endpoint_auth_method);
    if (!authMethod) {
      res.status(400).json({
        error: "invalid_client_metadata",
        error_description: "Unsupported token_endpoint_auth_method",
      });
      return;
    }

    const { client, clientSecret } = deps.store.registerClient({
      clientName: typeof body.client_name === "string" ? body.client_name.slice(0, 200) : undefined,
      redirectUris: redirectUris as string[],
      tokenEndpointAuthMethod: authMethod,
    });

    deps.log?.("oauth.register.ok", {
      clientId: client.clientId,
      clientName: client.clientName,
      authMethod,
      redirectUris: client.redirectUris,
    });

    const responseBody: Record<string, unknown> = {
      client_id: client.clientId,
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: client.tokenEndpointAuthMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    };
    if (clientSecret) {
      responseBody.client_secret = clientSecret;
      responseBody.client_secret_expires_at = 0;
    }
    res.status(201).json(responseBody);
  });

  // ---- Authorization endpoint ----------------------------------------------

  router.get("/oauth/authorize", (req, res) => {
    prunePending();
    const locale = deps.getLocale?.() ?? DEFAULT_RESOLVED_LOCALE;
    const t = createTranslator(locale);
    const query = req.query as Record<string, string | undefined>;
    const client = query.client_id ? deps.store.getClient(query.client_id) : undefined;
    if (!client) {
      deps.log?.("oauth.authorize.rejected", { reason: "unknown_client" });
      setAuthSecurityHeaders(res);
      res.status(400).send(t("oauth.error.unknownClient"));
      return;
    }
    const redirectUri = query.redirect_uri;
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
      deps.log?.("oauth.authorize.rejected", { reason: "invalid_redirect_uri" });
      setAuthSecurityHeaders(res);
      res.status(400).send(t("oauth.error.invalidRedirectUri"));
      return;
    }

    const fail = (error: string, description: string): void => {
      const url = new URL(redirectUri);
      url.searchParams.set("error", error);
      url.searchParams.set("error_description", description);
      if (query.state) url.searchParams.set("state", query.state);
      res.redirect(url.toString());
    };

    if (query.response_type !== "code") {
      fail("unsupported_response_type", "Only response_type=code is supported");
      return;
    }
    if (!query.code_challenge || query.code_challenge_method !== "S256") {
      fail("invalid_request", "PKCE with S256 is required");
      return;
    }

    const scopes = filterScopes(query.scope);
    const request: PendingAuthRequest = {
      id: randomBytes(16).toString("hex"),
      clientId: client.clientId,
      redirectUri,
      scopes,
      state: query.state,
      codeChallenge: query.code_challenge,
      resource: query.resource,
      expiresAt: Date.now() + 10 * 60_000,
    };
    pendingRequests.set(request.id, request);
    deps.log?.("oauth.authorize.page", {
      clientId: client.clientId,
      pairingActive: deps.pairing.hasActiveSession(),
    });

    setAuthSecurityHeaders(res);
    res
      .status(200)
      .type("html")
      .send(
        renderPairingPage({
          requestId: request.id,
          deviceLabel: deps.deviceLabel,
          pairingActive: deps.pairing.hasActiveSession(),
          paused: deps.isPaused?.(),
          locale,
        })
      );
  });

  router.post("/oauth/authorize", urlencoded({ extended: false }), (req, res) => {
    prunePending();
    const locale = deps.getLocale?.() ?? DEFAULT_RESOLVED_LOCALE;
    const t = createTranslator(locale);
    const body = (req.body ?? {}) as { request_id?: string; pairing_code?: string };
    const request = body.request_id ? pendingRequests.get(body.request_id) : undefined;
    if (!request) {
      setAuthSecurityHeaders(res);
      res.status(400).send(t("oauth.error.requestExpired"));
      return;
    }

    if (deps.isPaused?.()) {
      setAuthSecurityHeaders(res);
      res.status(503).send(t("oauth.error.pausedResponse"));
      return;
    }

    const verdict = deps.pairing.verify(body.pairing_code ?? "", req.ip);
    if (!verdict.ok) {
      const messages: Record<string, string> = {
        invalid: t("oauth.error.invalid", { attempts: verdict.attemptsLeft ?? 0 }),
        expired: t("oauth.error.expired"),
        too_many_attempts: t("oauth.error.tooManyAttempts"),
        rate_limited: t("oauth.error.rateLimited"),
        no_active_session: t("oauth.error.noActiveSession"),
      };
      deps.log?.("oauth.authorize.pairing_failed", { reason: verdict.reason });
      setAuthSecurityHeaders(res);
      res
        .status(verdict.reason === "invalid" ? 401 : 410)
        .type("html")
        .send(
          renderPairingPage({
            requestId: request.id,
            deviceLabel: deps.deviceLabel,
            pairingActive: deps.pairing.hasActiveSession(),
            error: messages[verdict.reason] ?? t("oauth.error.verificationFailed"),
            locale,
          })
        );
      return;
    }

    pendingRequests.delete(request.id);
    const code = deps.store.createAuthorizationCode({
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      scopes: request.scopes,
      resource: request.resource,
    });
    deps.log?.("oauth.authorize.code_issued", { clientId: request.clientId });

    const url = new URL(request.redirectUri);
    url.searchParams.set("code", code);
    if (request.state) url.searchParams.set("state", request.state);
    res.redirect(url.toString());
  });

  // ---- Token endpoint ------------------------------------------------------

  router.post("/oauth/token", urlencoded({ extended: false }), json(), (req, res) => {
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const grantType = body.grant_type;
    const { clientId, clientSecret } = extractClientCredentials(req);

    if (grantType === "authorization_code") {
      const { code, code_verifier: codeVerifier, redirect_uri: redirectUri } = body;
      if (!code || !codeVerifier || !clientId) {
        deps.log?.("oauth.token.rejected", { grantType, reason: "missing_params" });
        res.status(400).json({ error: "invalid_request" });
        return;
      }
      const client = deps.store.getClient(clientId);
      if (!client || !deps.store.verifyClientSecret(client, clientSecret)) {
        deps.log?.("oauth.token.rejected", { grantType, reason: "invalid_client" });
        res.status(401).json({ error: "invalid_client" });
        return;
      }
      const record = deps.store.consumeAuthorizationCode(code);
      if (!record || record.clientId !== clientId) {
        deps.log?.("oauth.token.rejected", { grantType, reason: "invalid_grant" });
        res.status(400).json({ error: "invalid_grant" });
        return;
      }
      if (redirectUri && redirectUri !== record.redirectUri) {
        deps.log?.("oauth.token.rejected", { grantType, reason: "redirect_uri_mismatch" });
        res.status(400).json({ error: "invalid_grant", error_description: "redirect_uri mismatch" });
        return;
      }
      if (!safeEqual(base64UrlSha256(codeVerifier), record.codeChallenge)) {
        deps.log?.("oauth.token.rejected", { grantType, reason: "pkce_mismatch" });
        res.status(400).json({ error: "invalid_grant", error_description: "PKCE verification failed" });
        return;
      }

      const tokens = deps.store.issueTokens({ clientId, scopes: record.scopes });
      deps.log?.("oauth.token.issued", { clientId, grantType });
      res.json({
        access_token: tokens.accessToken,
        token_type: "Bearer",
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
        scope: tokens.scopes.join(" "),
      });
      return;
    }

    if (grantType === "refresh_token") {
      const refreshToken = body.refresh_token;
      if (!refreshToken || !clientId) {
        res.status(400).json({ error: "invalid_request" });
        return;
      }
      const client = deps.store.getClient(clientId);
      if (!client || !deps.store.verifyClientSecret(client, clientSecret)) {
        res.status(401).json({ error: "invalid_client" });
        return;
      }
      const result = deps.store.refresh(refreshToken, clientId);
      if (!result.ok) {
        deps.log?.("oauth.token.rejected", { grantType, reason: result.reason });
        res.status(400).json({ error: result.reason });
        return;
      }
      deps.log?.("oauth.token.refreshed", { clientId });
      res.json({
        access_token: result.tokens.accessToken,
        token_type: "Bearer",
        expires_in: result.tokens.expiresIn,
        refresh_token: result.tokens.refreshToken,
        scope: result.tokens.scopes.join(" "),
      });
      return;
    }

    res.status(400).json({ error: "unsupported_grant_type" });
  });

  // ---- Revocation (RFC 7009) -----------------------------------------------

  router.post("/oauth/revoke", urlencoded({ extended: false }), json(), (req, res) => {
    const body = (req.body ?? {}) as { token?: unknown };
    // RFC 7009: the reply must not reveal whether the token was known, so only
    // a string is looked up and anything else is answered like an unknown token.
    const token = body.token;
    const removed = typeof token === "string" && token ? deps.store.revokeToken(token) : null;
    if (removed) {
      deps.log?.("oauth.token.revoked", removed);
    }
    res.status(200).json({});
  });

  return router;
}

export function bearerAuth(deps: {
  store: AuthStore;
  getBaseUrl: (req: Request) => string;
  log?: (event: string, meta?: Record<string, unknown>) => void;
}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const challenge = (error: string, description: string): string =>
      `Bearer realm="${SERVICE_NAME}", error="${error}", error_description="${description}", ` +
      `resource_metadata="${deps.getBaseUrl(req)}/.well-known/oauth-protected-resource/mcp"`;

    const header = req.headers.authorization;
    if (!header || !header.toLowerCase().startsWith("bearer ")) {
      deps.log?.("mcp.auth.missing", { method: req.method, path: req.path });
      res
        .status(401)
        .set("WWW-Authenticate", challenge("invalid_token", "Missing bearer token"))
        .json({ error: "unauthorized", error_description: "Authentication required" });
      return;
    }

    const token = header.slice(7).trim();
    const verdict = deps.store.verifyAccessToken(token);
    if (!verdict.ok) {
      deps.log?.("mcp.auth.rejected", { reason: verdict.reason });
      res
        .status(401)
        .set("WWW-Authenticate", challenge("invalid_token", `Token ${verdict.reason}`))
        .json({ error: "unauthorized", error_description: `Token ${verdict.reason}` });
      return;
    }

    // Old tokens lack a pairing identity. Keep their grants local to that token.
    (req as AuthorizedRequest).pairingId = verdict.record.pairingId ?? verdict.record.tokenHash;
    (req as AuthorizedRequest).auth = {
      token,
      clientId: verdict.record.clientId,
      scopes: verdict.record.scopes,
      expiresAt: Math.floor(verdict.record.expiresAt / 1000),
    };
    next();
  };
}
