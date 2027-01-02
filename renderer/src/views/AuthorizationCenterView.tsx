import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Clock,
  ExternalLink,
  KeyRound,
  Link2,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import type {
  AuthConnectionSummary,
  AuthConnectionsSnapshot,
  AuthTokenKind,
  AuthTokenSummary,
  HubSnapshot,
  UnattributedAuthTokenSummary,
} from "../types";
import { useI18n } from "../i18n";
import type { TranslateFn, TranslationKey } from "../../../src/core/i18n";
import { AuthorizationGrantsPanel } from "./AuthorizationGrantsPanel";
import { TimedDesktopGrantPanel } from "./DesktopPermissionsPanel";

const GOOGLE_CONNECTIONS_URL = "https://myaccount.google.com/connections";

const SCOPE_LABEL_KEYS: Record<string, TranslationKey> = {
  "mcp.tools": "authCenter.scope.mcpTools",
  offline_access: "authCenter.scope.offlineAccess",
};

function formatScope(scope: string, t: TranslateFn): string {
  const key = SCOPE_LABEL_KEYS[scope];
  return key ? t(key) : scope;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  );
}

function formatRemaining(expiresAt: number, now: number, t: TranslateFn): string {
  const ms = expiresAt - now;
  if (ms <= 0) return t("authCenter.remaining.soon");
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return t("authCenter.remaining.seconds", { seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("authCenter.remaining.minutes", { minutes });
  const hours = Math.floor(minutes / 60);
  const remainMinutes = minutes % 60;
  if (hours < 24) {
    return remainMinutes > 0
      ? t("authCenter.remaining.hoursMinutes", { hours, minutes: remainMinutes })
      : t("authCenter.remaining.hours", { hours });
  }
  const days = Math.floor(hours / 24);
  const remainHours = hours % 24;
  return remainHours > 0
    ? t("authCenter.remaining.daysHours", { days, hours: remainHours })
    : t("authCenter.remaining.days", { days });
}

type PendingConfirm =
  | { scope: "token"; tokenId: string }
  | { scope: "connection"; connectionId: string }
  | { scope: "all" };

interface Props {
  snapshot: HubSnapshot;
  onRevokeToken: (tokenId: string, tokenKind: AuthTokenKind) => Promise<boolean>;
  onRevokeConnection: (connectionId: string) => Promise<boolean>;
  onRevokeAllTokens: () => Promise<void>;
  onOpenExternal: (url: string) => void;
  onRevokeDirectoryGrant: (id: string) => Promise<void>;
  onRevokeDirectoryGrantWrite: (id: string) => Promise<void>;
  onRevokeTimedWriteGrant: (rootPath: string, pairingId: string) => Promise<void>;
  onRevokeProjectSessionReadGrant: (projectId: string, pairingId: string) => Promise<void>;
  onRevokeBridgeSessionGrant: (
    serverId: string,
    toolName: string,
    ownerKey: string
  ) => Promise<void>;
  onClearSessionDirectoryGrants: () => Promise<void>;
  onClearApprovals: () => Promise<void>;
  onClearBridgeSessionGrants: () => Promise<void>;
  onOpenProjects: () => void;
}

export const AuthorizationCenterView: React.FC<Props> = ({
  snapshot,
  onRevokeToken,
  onRevokeConnection,
  onRevokeAllTokens,
  onOpenExternal,
  onRevokeDirectoryGrant,
  onRevokeDirectoryGrantWrite,
  onRevokeTimedWriteGrant,
  onRevokeProjectSessionReadGrant,
  onRevokeBridgeSessionGrant,
  onClearSessionDirectoryGrants,
  onClearApprovals,
  onClearBridgeSessionGrants,
  onOpenProjects,
}) => {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(Date.now());
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [expandedConnections, setExpandedConnections] = useState<Record<string, boolean>>({});
  const [revokeAllExpanded, setRevokeAllExpanded] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const auth: AuthConnectionsSnapshot = snapshot.authConnections;
  const connections = auth.connections;
  const unattributed = auth.unattributedTokens;
  const scopeJoiner = locale === "zh-CN" ? "、" : ", ";

  const confirmToken = async (tokenId: string, tokenKind: AuthTokenKind) => {
    const key = `token:${tokenId}`;
    setBusyKey(key);
    try {
      await onRevokeToken(tokenId, tokenKind);
    } finally {
      setBusyKey(null);
      setPending(null);
    }
  };

  const confirmConnection = async (connectionId: string) => {
    const key = `connection:${connectionId}`;
    setBusyKey(key);
    try {
      await onRevokeConnection(connectionId);
    } finally {
      setBusyKey(null);
      setPending(null);
    }
  };

  const confirmAll = async () => {
    setBusyKey("all");
    try {
      await onRevokeAllTokens();
    } finally {
      setBusyKey(null);
      setPending(null);
    }
  };

  const renderTokenRow = (
    token: AuthTokenSummary,
    kind: AuthTokenKind,
    connection: AuthConnectionSummary | null,
    unattributedToken?: UnattributedAuthTokenSummary
  ) => {
    const tokenLabel =
      kind === "access" ? t("authCenter.token.access") : t("authCenter.token.refresh");
    const key = `token:${token.id}`;
    const isPending = pending?.scope === "token" && pending.tokenId === token.id;
    const remaining = token.expiresAt - now;
    const impact = unattributedToken
      ? t("authCenter.token.impactUnattributed", { tokenLabel, id: token.id })
      : kind === "access"
        ? t("authCenter.token.impactAccess", { id: token.id })
        : t("authCenter.token.impactRefresh", {
            id: token.id,
            count: connection?.accessTokens.length ?? 0,
          });

    return (
      <div
        key={`${kind}:${token.id}`}
        className={`auth-token-row ${kind === "refresh" ? "is-refresh" : ""}`}
      >
        <div className="auth-token-main">
          <div className="auth-token-line">
            <span className={`pill ${kind === "access" ? "pill-blue" : "pill-emerald"}`}>
              {tokenLabel}
            </span>
            <code className="auth-token-id">{token.id}</code>
            <span
              className={`pill ${
                remaining <= 0
                  ? "pill-rose"
                  : remaining < 10 * 60_000
                    ? "pill-amber"
                    : "pill-muted"
              }`}
            >
              <Clock size={11} />{" "}
              {t("authCenter.token.remaining", {
                remaining: formatRemaining(token.expiresAt, now, t),
              })}
            </span>
          </div>
          <div className="auth-token-times">
            {t("authCenter.token.times", {
              created: formatDateTime(token.createdAt),
              expires: formatDateTime(token.expiresAt),
            })}
            {unattributedToken
              ? t("authCenter.token.clientSuffix", {
                  name: unattributedToken.clientName?.trim() || t("authCenter.connections.unnamed"),
                  clientId: unattributedToken.clientId,
                })
              : ""}
          </div>
          {kind === "access" && (
            <div className="auth-token-hint">{t("authCenter.token.accessHint")}</div>
          )}
          {kind === "refresh" && (
            <div className="auth-token-hint">{t("authCenter.token.refreshHint")}</div>
          )}
        </div>
        <div className="auth-token-actions">
          {isPending ? (
            <div className="auth-confirm-bar">
              <div className="auth-confirm-impact">{impact}</div>
              <div className="auth-confirm-actions">
                <button
                  className="btn btn-sm btn-danger"
                  disabled={busyKey === key}
                  onClick={() => void confirmToken(token.id, kind)}
                >
                  {busyKey === key
                    ? t("authCenter.connections.revoking")
                    : t("authCenter.token.confirmRevoke", { tokenLabel })}
                </button>
                <button
                  className="btn btn-sm"
                  disabled={busyKey === key}
                  onClick={() => setPending(null)}
                >
                  {t("authCenter.connections.cancel")}
                </button>
              </div>
            </div>
          ) : (
            <button
              className="btn btn-sm btn-ghost auth-revoke-btn"
              onClick={() => setPending({ scope: "token", tokenId: token.id })}
            >
              <Trash2 size={12} /> {t("authCenter.token.revokeOnly", { tokenLabel })}
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t("authCenter.title")}</h1>
          <p className="page-desc">{t("authCenter.desc")}</p>
        </div>
        <span className="pill pill-muted">
          <Clock size={12} />{" "}
          {t("authCenter.syncedAt", { time: formatDateTime(auth.observedAt) })}
        </span>
      </div>

      <div className="inline-notice auth-local-notice">
        <div>
          <strong>{t("authCenter.localNotice.title")}</strong>
          {t("authCenter.localNotice.body")}
        </div>
        <button className="btn btn-sm" onClick={() => onOpenExternal(GOOGLE_CONNECTIONS_URL)}>
          <ExternalLink size={13} /> {t("authCenter.localNotice.openGoogle")}
        </button>
      </div>

      <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="card-header" style={{ marginBottom: 0 }}>
          <h2 className="card-title">
            <KeyRound size={16} /> {t("authCenter.connections.title")}
            <span className="pill pill-muted">
              {t("authCenter.connections.count", { count: connections.length })}
            </span>
          </h2>
          <div className="grant-meta">
            <span className="pill pill-blue">
              {t("authCenter.connections.accessCount", { count: auth.tokenCount })}
            </span>
            <span className="pill pill-emerald">
              {t("authCenter.connections.refreshCount", { count: auth.refreshTokenCount })}
            </span>
          </div>
        </div>

        <p className="auth-card-note">{t("authCenter.connections.note")}</p>

        {connections.length === 0 ? (
          <div className="grant-empty">{t("authCenter.connections.empty")}</div>
        ) : (
          <div className="auth-connection-list">
            {connections.map((connection) => {
              const clientLabel =
                connection.clientName?.trim() || t("authCenter.connections.unnamedClient");
              const scopeLabel =
                connection.scopes.length > 0
                  ? connection.scopes.map((s) => formatScope(s, t)).join(scopeJoiner)
                  : t("authCenter.scope.undeclared");
              const accessCount = connection.accessTokens.length;
              const refreshCount = connection.refreshTokens.length;
              const connectionKey = `connection:${connection.id}`;
              const isPendingConnection =
                pending?.scope === "connection" && pending.connectionId === connection.id;
              const connectionExpanded =
                Boolean(expandedConnections[connection.id]) || isPendingConnection;
              const connectionImpact = t("authCenter.connections.revokeImpact", {
                id: connection.id,
                access: accessCount,
                refresh: refreshCount,
              });

              return (
                <div key={connection.id} className="auth-connection">
                  <div className="auth-connection-head">
                    <div className="auth-connection-heading">
                      <div className="auth-connection-title">
                        <Link2 size={14} /> {clientLabel}
                      </div>
                      <div className="auth-connection-id">
                        {t("authCenter.connections.ids", {
                          clientId: connection.clientId,
                          connectionId: connection.id,
                        })}
                      </div>
                    </div>
                    <div className="grant-meta">
                      <span className="pill pill-emerald">
                        <CheckCircle2 size={11} /> {t("authCenter.connections.valid")}
                      </span>
                      <span className="pill pill-muted">
                        {t("authCenter.connections.accessCount", { count: accessCount })}
                      </span>
                      <span className="pill pill-muted">
                        {t("authCenter.connections.refreshCount", { count: refreshCount })}
                      </span>
                    </div>
                  </div>

                  <div className="auth-connection-footer">
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      aria-expanded={connectionExpanded}
                      onClick={() =>
                        setExpandedConnections((prev) => ({
                          ...prev,
                          [connection.id]: !prev[connection.id],
                        }))
                      }
                    >
                      <ChevronRight
                        size={13}
                        style={{
                          transform: connectionExpanded ? "rotate(90deg)" : undefined,
                          transition: "transform 0.15s",
                        }}
                      />
                      {connectionExpanded
                        ? t("authCenter.connections.collapse")
                        : t("authCenter.connections.expand")}
                    </button>
                    {isPendingConnection ? (
                      <div className="auth-confirm-bar">
                        <div className="auth-confirm-impact">{connectionImpact}</div>
                        <div className="auth-confirm-actions">
                          <button
                            className="btn btn-sm btn-danger"
                            disabled={busyKey === connectionKey}
                            onClick={() => void confirmConnection(connection.id)}
                          >
                            {busyKey === connectionKey
                              ? t("authCenter.connections.revoking")
                              : t("authCenter.connections.confirmRevoke")}
                          </button>
                          <button
                            className="btn btn-sm"
                            disabled={busyKey === connectionKey}
                            onClick={() => setPending(null)}
                          >
                            {t("authCenter.connections.cancel")}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        className="btn btn-sm btn-danger"
                        onClick={() =>
                          setPending({ scope: "connection", connectionId: connection.id })
                        }
                      >
                        <Trash2 size={12} /> {t("authCenter.connections.revoke")}
                      </button>
                    )}
                  </div>

                  {connectionExpanded && (
                    <>
                      <div className="auth-facts">
                        <div>
                          <span>{t("authCenter.facts.source")}</span>
                          <em>{t("authCenter.facts.sourceValue")}</em>
                        </div>
                        <div>
                          <span>{t("authCenter.facts.target")}</span>
                          <em>{t("authCenter.facts.targetValue")}</em>
                        </div>
                        <div>
                          <span>{t("authCenter.facts.scopes")}</span>
                          <em>{scopeLabel}</em>
                        </div>
                        <div>
                          <span>{t("authCenter.facts.createdAt")}</span>
                          <em>{formatDateTime(connection.createdAt)}</em>
                        </div>
                        <div>
                          <span>{t("authCenter.facts.lastIssuedAt")}</span>
                          <em>{formatDateTime(connection.lastIssuedAt)}</em>
                        </div>
                        <div>
                          <span>{t("authCenter.facts.expiry")}</span>
                          <em>{t("authCenter.facts.expiryValue")}</em>
                        </div>
                      </div>

                      <div className="auth-token-group">
                        <div className="auth-token-group-head">
                          <span>
                            {t("authCenter.token.accessGroupTitle", { count: accessCount })}
                          </span>
                          <small>{t("authCenter.token.accessGroupHint")}</small>
                        </div>
                        {accessCount === 0 ? (
                          <div className="auth-token-empty">
                            {t("authCenter.token.accessGroupEmpty")}
                          </div>
                        ) : (
                          connection.accessTokens.map((token) =>
                            renderTokenRow(token, "access", connection)
                          )
                        )}
                      </div>

                      <div className="auth-token-group">
                        <div className="auth-token-group-head">
                          <span>
                            {t("authCenter.token.refreshGroupTitle", { count: refreshCount })}
                          </span>
                          <small>{t("authCenter.token.refreshGroupHint")}</small>
                        </div>
                        {refreshCount === 0 ? (
                          <div className="auth-token-empty">
                            {t("authCenter.token.refreshGroupEmpty")}
                          </div>
                        ) : (
                          connection.refreshTokens.map((token) =>
                            renderTokenRow(token, "refresh", connection)
                          )
                        )}
                      </div>

                      <div className="auth-scope-note">
                        {t("authCenter.connections.scopeNote", {
                          access: accessCount,
                          refresh: refreshCount,
                        })}
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {unattributed.length > 0 && (
        <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="card-header" style={{ marginBottom: 0 }}>
            <h2 className="card-title">
              <AlertTriangle size={16} /> {t("authCenter.unattributed.title")}
              <span className="pill pill-amber">
                {t("authCenter.unattributed.count", { count: unattributed.length })}
              </span>
            </h2>
          </div>
          <p className="auth-card-note auth-warning-note">
            {t("authCenter.unattributed.note")}
          </p>
          <div className="auth-token-list">
            {unattributed.map((token) =>
              renderTokenRow(token, token.kind, null, token)
            )}
          </div>
        </div>
      )}

      <div
        className={`card collapse-card ${revokeAllExpanded || pending?.scope === "all" ? "is-expanded" : ""}`}
      >
        <div
          className="collapse-card-bar"
          role="button"
          tabIndex={0}
          aria-expanded={revokeAllExpanded || pending?.scope === "all"}
          onClick={() => setRevokeAllExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setRevokeAllExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="collapse-card-chevron" />
          <h2 className="collapse-card-title">
            <ShieldAlert size={16} /> {t("authCenter.all.title")}
          </h2>
          <div className="collapse-card-right">
            <span className="pill pill-rose">
              {t("authCenter.all.totalCount", {
                count: auth.tokenCount + auth.refreshTokenCount,
              })}
            </span>
          </div>
        </div>

        {(revokeAllExpanded || pending?.scope === "all") && (
          <div className="collapse-card-body">
            <div className="auth-all-stats">
              <div>
                <span>{t("authCenter.all.statConnections")}</span>
                <strong>{connections.length}</strong>
              </div>
              <div>
                <span>{t("authCenter.all.statAccess")}</span>
                <strong>{auth.tokenCount}</strong>
              </div>
              <div>
                <span>{t("authCenter.all.statRefresh")}</span>
                <strong>{auth.refreshTokenCount}</strong>
              </div>
              <div>
                <span>{t("authCenter.all.statClients")}</span>
                <strong>{auth.clientCount}</strong>
              </div>
            </div>

            <div className="auth-scope-note">
              {t("authCenter.all.scopeNote", {
                access: auth.tokenCount,
                refresh: auth.refreshTokenCount,
              })}
            </div>

            {pending?.scope === "all" ? (
              <div className="auth-confirm-bar">
                <div className="auth-confirm-impact">
                  {t("authCenter.all.impact", {
                    access: auth.tokenCount,
                    refresh: auth.refreshTokenCount,
                  })}
                </div>
                <div className="auth-confirm-actions">
                  <button
                    className="btn btn-sm btn-danger"
                    disabled={busyKey === "all"}
                    onClick={() => void confirmAll()}
                  >
                    {busyKey === "all"
                      ? t("authCenter.all.revoking")
                      : t("authCenter.all.confirmLabel", {
                          count: auth.tokenCount + auth.refreshTokenCount,
                        })}
                  </button>
                  <button
                    className="btn btn-sm"
                    disabled={busyKey === "all"}
                    onClick={() => setPending(null)}
                  >
                    {t("authCenter.connections.cancel")}
                  </button>
                </div>
              </div>
            ) : (
              <div>
                <button className="btn" onClick={() => setPending({ scope: "all" })}>
                  {t("authCenter.all.button")}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <TimedDesktopGrantPanel snapshot={snapshot} />
      <AuthorizationGrantsPanel
        snapshot={snapshot}
        onRevokeDirectoryGrant={onRevokeDirectoryGrant}
        onRevokeDirectoryGrantWrite={onRevokeDirectoryGrantWrite}
        onRevokeTimedWriteGrant={onRevokeTimedWriteGrant}
        onRevokeProjectSessionReadGrant={onRevokeProjectSessionReadGrant}
        onRevokeBridgeSessionGrant={onRevokeBridgeSessionGrant}
        onClearSessionDirectoryGrants={onClearSessionDirectoryGrants}
        onClearApprovals={onClearApprovals}
        onClearBridgeSessionGrants={onClearBridgeSessionGrants}
        onOpenProjects={onOpenProjects}
      />
    </>
  );
};
