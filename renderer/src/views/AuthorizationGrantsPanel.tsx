import React, { useEffect, useState } from "react";
import {
  ChevronRight,
  Clock,
  FolderKanban,
  FolderOpen,
  KeyRound,
  Plug,
  ShieldAlert,
  ShieldOff,
  Timer,
  Trash2,
} from "lucide-react";
import type { HubSnapshot, ProjectCommandMode, ProjectReadMode, ProjectWriteMode } from "../types";
import { useI18n } from "../i18n";
import type { TranslateFn, TranslationKey } from "../../../src/core/i18n";

interface Props {
  snapshot: HubSnapshot;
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

const READ_MODE_KEYS: Record<ProjectReadMode, TranslationKey> = {
  auto: "authGrants.readMode.auto",
  ask: "authGrants.readMode.ask",
  deny: "authGrants.readMode.deny",
};

const WRITE_MODE_KEYS: Record<ProjectWriteMode, TranslationKey> = {
  ask: "authGrants.writeMode.ask",
  auto: "authGrants.writeMode.auto",
  deny: "authGrants.writeMode.deny",
};

const COMMAND_MODE_KEYS: Record<ProjectCommandMode, TranslationKey> = {
  ask: "authGrants.commandMode.ask",
  deny: "authGrants.commandMode.deny",
};

const BRIDGE_POLICY_KEYS: Record<string, TranslationKey> = {
  ask: "authGrants.bridgePolicy.ask",
  read_auto_write_ask: "authGrants.bridgePolicy.read_auto_write_ask",
  auto: "authGrants.bridgePolicy.auto",
};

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

function formatRemaining(ms: number, t: TranslateFn): string {
  if (ms <= 0) return t("authGrants.remaining.expired");
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return t("authGrants.remaining.seconds", { seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    const remainSeconds = seconds % 60;
    return remainSeconds > 0
      ? t("authGrants.remaining.minutesSeconds", { minutes, seconds: remainSeconds })
      : t("authGrants.remaining.minutes", { minutes });
  }
  const hours = Math.floor(minutes / 60);
  const remainMinutes = minutes % 60;
  if (hours < 24) {
    return remainMinutes > 0
      ? t("authGrants.remaining.hoursMinutes", { hours, minutes: remainMinutes })
      : t("authGrants.remaining.hours", { hours });
  }
  const days = Math.floor(hours / 24);
  const remainHours = hours % 24;
  return remainHours > 0
    ? t("authGrants.remaining.daysHours", { days, hours: remainHours })
    : t("authGrants.remaining.days", { days });
}

/** 只显示稳定的短标识，避免在界面上展开完整随机配对键。 */
function pairingLabel(pairingId: string | null, t: TranslateFn): string {
  if (!pairingId) return t("authGrants.pairing.all");
  if (pairingId === "local") return t("authGrants.pairing.local");
  const short = pairingId.length > 10 ? `${pairingId.slice(0, 8)}…` : pairingId;
  return t("authGrants.pairing.short", { id: short });
}

function samePath(a: string, b: string): boolean {
  const norm = (value: string) => value.replace(/[\\/]+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

export const AuthorizationGrantsPanel: React.FC<Props> = ({
  snapshot,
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
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now());
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [projectsExpanded, setProjectsExpanded] = useState(false);
  const [dirGrantsExpanded, setDirGrantsExpanded] = useState(
    () => (snapshot.directoryGrants?.length ?? 0) > 0
  );
  const [sessionReadsExpanded, setSessionReadsExpanded] = useState(
    () => (snapshot.projectSessionReadGrants?.length ?? 0) > 0
  );
  const [timedWritesExpanded, setTimedWritesExpanded] = useState(
    () => (snapshot.timedWriteGrants ?? []).some((w) => w.expiresAt > Date.now())
  );
  const [bridgeGrantsExpanded, setBridgeGrantsExpanded] = useState(
    () => (snapshot.mcpBridges?.sessionGrantDetails?.length ?? 0) > 0
  );

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const runAction = async (key: string, action: () => Promise<void>) => {
    setBusyKey(key);
    try {
      await action();
    } finally {
      setBusyKey(null);
    }
  };

  const projects = snapshot.projects ?? [];
  const directoryGrants = snapshot.directoryGrants ?? [];
  const projectSessionReads = snapshot.projectSessionReadGrants ?? [];
  const timedWriteSource = snapshot.timedWriteGrants;
  const activeTimedWrites = (timedWriteSource ?? []).filter((write) => write.expiresAt > now);
  const timedWrites = [...activeTimedWrites].sort(
    (a, b) => a.expiresAt - b.expiresAt || a.rootPath.localeCompare(b.rootPath)
  );
  const bridge = snapshot.mcpBridges;
  const bridgeGrantDetails = bridge?.sessionGrantDetails ?? [];
  const projectNameById = new Map(projects.map((project) => [project.id, project.name]));

  const sessionDirectoryCount = directoryGrants.filter((g) => g.scope === "session").length;
  const totalSessionReadCount =
    sessionDirectoryCount + (snapshot.sessionProjectReadGrantCount ?? projectSessionReads.length);

  return (
    <>
      <div className="inline-notice">
        <div>
          <strong>{t("authGrants.notice.title")}</strong>
          {t("authGrants.notice.body")}
        </div>
      </div>

      <div className={`card collapse-card ${projectsExpanded ? "is-expanded" : ""}`}>
        <div
          className="collapse-card-bar"
          role="button"
          tabIndex={0}
          aria-expanded={projectsExpanded}
          onClick={() => setProjectsExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setProjectsExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="collapse-card-chevron" />
          <h2 className="collapse-card-title">
            <FolderKanban size={16} /> {t("authGrants.projects.title")}
          </h2>
          <span className="pill pill-muted">
            {t("authGrants.projects.count", { count: projects.length })}
          </span>
          <div
            className="collapse-card-right"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <button className="btn btn-sm" onClick={onOpenProjects}>
              {t("authGrants.projects.openButton")}
            </button>
          </div>
        </div>
        {projectsExpanded && (
          <div className="collapse-card-body">
            <p className="auth-card-note">{t("authGrants.projects.note")}</p>
            {projects.length === 0 ? (
              <div className="grant-empty">{t("authGrants.projects.empty")}</div>
            ) : (
              <div className="grant-list">
                {projects.map((project) => (
                  <div key={project.id} className="grant-item">
                    <div className="grant-info">
                      <div className="grant-path" title={project.rootPath}>
                        {project.name} · {project.rootPath}
                      </div>
                      <div className="grant-meta">
                        <span
                          className={`pill ${project.readMode === "deny" ? "pill-rose" : "pill-blue"}`}
                        >
                          {t("authGrants.projects.readPill", {
                            mode: t(READ_MODE_KEYS[project.readMode]),
                          })}
                        </span>
                        <span
                          className={`pill ${
                            project.writeMode === "deny"
                              ? "pill-rose"
                              : project.writeMode === "auto"
                                ? "pill-amber"
                                : "pill-muted"
                          }`}
                        >
                          {t("authGrants.projects.writePill", {
                            mode: t(WRITE_MODE_KEYS[project.writeMode]),
                          })}
                        </span>
                        <span
                          className={`pill ${project.commandMode === "deny" ? "pill-rose" : "pill-muted"}`}
                        >
                          {t("authGrants.projects.commandPill", {
                            mode: t(COMMAND_MODE_KEYS[project.commandMode]),
                          })}
                        </span>
                      </div>
                      <div className="grant-last-access">
                        {t("authGrants.projects.detail", { root: project.rootPath })}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div
        className={`card collapse-card ${dirGrantsExpanded || confirmClearAll ? "is-expanded" : ""}`}
      >
        <div
          className="collapse-card-bar"
          role="button"
          tabIndex={0}
          aria-expanded={dirGrantsExpanded || confirmClearAll}
          onClick={() => setDirGrantsExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setDirGrantsExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="collapse-card-chevron" />
          <h2 className="collapse-card-title">
            <FolderOpen size={16} /> {t("authGrants.dirs.title")}
          </h2>
          <span className="pill pill-muted">
            {t("authGrants.dirs.count", { count: directoryGrants.length })}
          </span>
          <div
            className="collapse-card-right"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <button
              className="btn btn-sm"
              disabled={totalSessionReadCount === 0 || busyKey === "clear-session"}
              onClick={() =>
                void runAction("clear-session", onClearSessionDirectoryGrants)
              }
            >
              {t("authGrants.dirs.clearSession", { count: totalSessionReadCount })}
            </button>
            {!confirmClearAll ? (
              <button className="btn btn-sm" onClick={() => setConfirmClearAll(true)}>
                {t("authGrants.dirs.clearAll")}
              </button>
            ) : (
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <button
                  className="btn btn-sm btn-danger"
                  disabled={busyKey === "clear-all"}
                  onClick={() =>
                    void runAction("clear-all", async () => {
                      await onClearApprovals();
                      setConfirmClearAll(false);
                    })
                  }
                >
                  {t("authGrants.dirs.confirmClearAll")}
                </button>
                <button className="btn btn-sm" onClick={() => setConfirmClearAll(false)}>
                  {t("authGrants.dirs.cancel")}
                </button>
              </div>
            )}
          </div>
        </div>
        {(dirGrantsExpanded || confirmClearAll) && (
          <div className="collapse-card-body">
            <p className="auth-card-note">{t("authGrants.dirs.note")}</p>
            {directoryGrants.length === 0 ? (
              <div className="grant-empty">{t("authGrants.dirs.empty")}</div>
            ) : (
              <div className="grant-list">
                {directoryGrants.map((grant) => {
                  const relatedWrites = activeTimedWrites.filter(
                    (write) =>
                      samePath(write.rootPath, grant.rootPath) &&
                      (grant.scope === "forever" || write.pairingId === grant.pairingId)
                  );
                  const latestWriteExpiry = relatedWrites.length
                    ? Math.max(...relatedWrites.map((write) => write.expiresAt))
                    : 0;
                  const writeRemaining =
                    latestWriteExpiry > 0
                      ? latestWriteExpiry - now
                      : timedWriteSource === undefined
                        ? grant.writeRemainingMs
                        : 0;
                  const writeKey = `dir-write:${grant.id}`;
                  const revokeKey = `dir-revoke:${grant.id}`;
                  return (
                    <div key={grant.id} className={`grant-item ${grant.exists ? "" : "is-missing"}`}>
                      <div className="grant-info">
                        <div className="grant-path" title={grant.rootPath}>
                          {grant.rootPath}
                        </div>
                        <div className="grant-meta">
                          {grant.scope === "session" ? (
                            <span
                              className="pill pill-blue"
                              title={
                                grant.pairingId
                                  ? t("authGrants.dirs.pairingTitle", { id: grant.pairingId })
                                  : undefined
                              }
                            >
                              {t("authGrants.dirs.sessionPill", {
                                pairing: pairingLabel(grant.pairingId, t),
                              })}
                            </span>
                          ) : (
                            <span className="pill pill-emerald">
                              {t("authGrants.dirs.foreverPill")}
                            </span>
                          )}
                          {!grant.exists && (
                            <span className="pill pill-rose">
                              {t("authGrants.dirs.missingPath")}
                            </span>
                          )}
                          {writeRemaining > 0 && (
                            <span
                              className="pill pill-amber"
                              title={
                                latestWriteExpiry
                                  ? t("authGrants.dirs.tempWriteExpires", {
                                      time: formatDateTime(latestWriteExpiry),
                                    })
                                  : undefined
                              }
                            >
                              <ShieldOff size={11} />{" "}
                              {t("authGrants.dirs.tempWriteRemaining", {
                                remaining: formatRemaining(writeRemaining, t),
                              })}
                            </span>
                          )}
                        </div>
                        <div className="grant-last-access">
                          {grant.scope === "forever"
                            ? t("authGrants.dirs.detailForever")
                            : t("authGrants.dirs.detailSession", {
                                pairing: pairingLabel(grant.pairingId, t),
                                id: grant.pairingId ?? t("authGrants.pairing.unknown"),
                              })}
                        </div>
                      </div>
                      <div className="grant-actions">
                        {writeRemaining > 0 && (
                          <button
                            className="btn btn-sm btn-amber"
                            title={
                              grant.scope === "session"
                                ? t("authGrants.dirs.revokeWriteSessionTitle")
                                : t("authGrants.dirs.revokeWriteForeverTitle")
                            }
                            disabled={busyKey === writeKey}
                            onClick={() =>
                              void runAction(writeKey, () => onRevokeDirectoryGrantWrite(grant.id))
                            }
                          >
                            <ShieldOff size={12} /> {t("authGrants.dirs.revokeWrite")}
                          </button>
                        )}
                        <button
                          className="btn btn-sm btn-ghost"
                          style={{ color: "#fda4af" }}
                          disabled={busyKey === revokeKey}
                          onClick={() =>
                            void runAction(revokeKey, () => onRevokeDirectoryGrant(grant.id))
                          }
                        >
                          <Trash2 size={12} /> {t("authGrants.dirs.revoke")}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      <div className={`card collapse-card ${sessionReadsExpanded ? "is-expanded" : ""}`}>
        <div
          className="collapse-card-bar"
          role="button"
          tabIndex={0}
          aria-expanded={sessionReadsExpanded}
          onClick={() => setSessionReadsExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setSessionReadsExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="collapse-card-chevron" />
          <h2 className="collapse-card-title">
            <KeyRound size={16} /> {t("authGrants.sessionReads.title")}
          </h2>
          <span className="pill pill-muted">
            {t("authGrants.sessionReads.count", { count: projectSessionReads.length })}
          </span>
        </div>
        {sessionReadsExpanded && (
          <div className="collapse-card-body">
            <p className="auth-card-note">{t("authGrants.sessionReads.note")}</p>
            {projectSessionReads.length === 0 ? (
              <div className="grant-empty">{t("authGrants.sessionReads.empty")}</div>
            ) : (
              <div className="grant-list">
                {projectSessionReads.map((grant) => {
                  const key = `project-read:${grant.projectId}:${grant.pairingId}`;
                  return (
                    <div key={key} className="grant-item">
                      <div className="grant-info">
                        <div className="grant-path" title={grant.rootPath}>
                          {grant.projectName} · {grant.rootPath}
                        </div>
                        <div className="grant-meta">
                          <span className="pill pill-blue">
                            {t("authGrants.dirs.sessionPill", {
                              pairing: pairingLabel(grant.pairingId, t),
                            })}
                          </span>
                          <span className="pill pill-muted">
                            {t("authGrants.sessionReads.projectRoot")}
                          </span>
                        </div>
                        <div className="grant-last-access">
                          {t("authGrants.sessionReads.detail", {
                            pairing: pairingLabel(grant.pairingId, t),
                            id: grant.pairingId,
                          })}
                        </div>
                      </div>
                      <div className="grant-actions">
                        <button
                          className="btn btn-sm btn-ghost"
                          style={{ color: "#fda4af" }}
                          disabled={busyKey === key}
                          onClick={() =>
                            void runAction(key, () =>
                              onRevokeProjectSessionReadGrant(grant.projectId, grant.pairingId)
                            )
                          }
                        >
                          <Trash2 size={12} /> {t("authGrants.sessionReads.revoke")}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      <div className={`card collapse-card ${timedWritesExpanded ? "is-expanded" : ""}`}>
        <div
          className="collapse-card-bar"
          role="button"
          tabIndex={0}
          aria-expanded={timedWritesExpanded}
          onClick={() => setTimedWritesExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setTimedWritesExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="collapse-card-chevron" />
          <h2 className="collapse-card-title">
            <Timer size={16} /> {t("authGrants.timedWrites.title")}
          </h2>
          <span className="pill pill-muted">
            {t("authGrants.timedWrites.count", { count: timedWrites.length })}
          </span>
        </div>
        {timedWritesExpanded && (
          <div className="collapse-card-body">
            <p className="auth-card-note">{t("authGrants.timedWrites.note")}</p>
            {timedWrites.length === 0 ? (
              <div className="grant-empty">{t("authGrants.timedWrites.empty")}</div>
            ) : (
              <div className="grant-list">
                {timedWrites.map((write) => {
                  const key = `timed:${write.rootPath}:${write.pairingId}`;
                  const remaining = write.expiresAt - now;
                  const anchorText =
                    write.anchorKind === "project"
                      ? t("authGrants.timedWrites.anchorProject", {
                          name:
                            write.anchorName ??
                            write.anchorId ??
                            t("authGrants.timedWrites.anchorProjectFallback"),
                        })
                      : write.anchorKind === "directory"
                        ? t("authGrants.timedWrites.anchorDir", {
                            name:
                              write.anchorName ?? t("authGrants.timedWrites.anchorDirFallback"),
                          })
                        : t("authGrants.timedWrites.anchorPlain");
                  return (
                    <div key={key} className="grant-item">
                      <div className="grant-info">
                        <div className="grant-path" title={write.rootPath}>
                          {write.rootPath}
                        </div>
                        <div className="grant-meta">
                          <span className="pill pill-amber">
                            <Clock size={11} />{" "}
                            {t("authGrants.timedWrites.remaining", {
                              remaining: formatRemaining(remaining, t),
                            })}
                          </span>
                          <span className="pill pill-muted">
                            {pairingLabel(write.pairingId, t)}
                          </span>
                          <span className="pill pill-muted">{anchorText}</span>
                          {write.blocked && (
                            <span className="pill pill-rose">
                              <ShieldAlert size={11} /> {t("authGrants.timedWrites.blocked")}
                            </span>
                          )}
                        </div>
                        <div className="grant-last-access">
                          {t("authGrants.timedWrites.detail", {
                            anchor: anchorText,
                            pairing: pairingLabel(write.pairingId, t),
                            id: write.pairingId,
                            minutes: write.minutes,
                            expires: formatDateTime(write.expiresAt),
                          })}
                        </div>
                      </div>
                      <div className="grant-actions">
                        <button
                          className="btn btn-sm btn-amber"
                          disabled={busyKey === key}
                          onClick={() =>
                            void runAction(key, () =>
                              onRevokeTimedWriteGrant(write.rootPath, write.pairingId)
                            )
                          }
                        >
                          <ShieldOff size={12} /> {t("authGrants.timedWrites.revoke")}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      <div className={`card collapse-card ${bridgeGrantsExpanded ? "is-expanded" : ""}`}>
        <div
          className="collapse-card-bar"
          role="button"
          tabIndex={0}
          aria-expanded={bridgeGrantsExpanded}
          onClick={() => setBridgeGrantsExpanded((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setBridgeGrantsExpanded((v) => !v);
            }
          }}
        >
          <ChevronRight size={14} className="collapse-card-chevron" />
          <h2 className="collapse-card-title">
            <Plug size={16} /> {t("authGrants.bridge.title")}
          </h2>
          <span className="pill pill-muted">
            {t("authGrants.bridge.count", { count: bridgeGrantDetails.length })}
          </span>
          <div
            className="collapse-card-right"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <button
              className="btn btn-sm"
              disabled={bridgeGrantDetails.length === 0 || busyKey === "clear-bridge"}
              onClick={() => void runAction("clear-bridge", onClearBridgeSessionGrants)}
            >
              {t("authGrants.bridge.clearAll")}
            </button>
          </div>
        </div>
        {bridgeGrantsExpanded && (
          <div className="collapse-card-body">
            <p className="auth-card-note">{t("authGrants.bridge.note")}</p>
            {bridge?.servers?.length > 0 && (
              <div className="grant-meta">
                {bridge.servers.map((server) => {
                  const serverScope =
                    server.scope?.kind === "project"
                      ? t("authGrants.bridge.serverScopeProject", { root: server.scope.root })
                      : t("authGrants.bridge.serverScopeGlobal");
                  const policyKey = BRIDGE_POLICY_KEYS[server.approvalPolicy];
                  return (
                    <span
                      key={server.id}
                      className="pill pill-muted"
                      title={t("authGrants.bridge.serverTitle", { scope: serverScope })}
                    >
                      {t("authGrants.bridge.serverLabel", {
                        name: server.name,
                        policy: policyKey ? t(policyKey) : server.approvalPolicy,
                        scopeKind:
                          server.scope?.kind === "project"
                            ? t("authGrants.bridge.serverScopeKindProject")
                            : t("authGrants.bridge.serverScopeKindGlobal"),
                      })}
                    </span>
                  );
                })}
              </div>
            )}
            {bridgeGrantDetails.length === 0 ? (
              <div className="grant-empty">{t("authGrants.bridge.empty")}</div>
            ) : (
              <div className="grant-list">
                {bridgeGrantDetails.map((grant) => {
                  const key = `bridge:${grant.serverId}:${grant.toolName}:${grant.ownerKey}`;
                  const projectLabel = grant.projectId
                    ? t("authGrants.bridge.projectLabel", {
                        name: projectNameById.get(grant.projectId) ?? grant.projectId,
                        id: grant.projectId,
                      })
                    : t("authGrants.bridge.serverScopeKindGlobal");
                  return (
                    <div key={key} className="grant-item">
                      <div className="grant-info">
                        <div className="grant-path" title={grant.ownerKey}>
                          {grant.serverName}（{grant.serverId}） &gt; {grant.toolName}
                        </div>
                        <div className="grant-meta">
                          <span className="pill pill-blue">
                            {pairingLabel(grant.pairingId, t)}
                          </span>
                          <span className="pill pill-muted">{projectLabel}</span>
                        </div>
                        <div className="grant-last-access">
                          {t("authGrants.bridge.detail", {
                            pairing: pairingLabel(grant.pairingId, t),
                            scope: projectLabel,
                            id: grant.pairingId,
                          })}
                        </div>
                      </div>
                      <div className="grant-actions">
                        <button
                          className="btn btn-sm btn-ghost"
                          style={{ color: "#fda4af" }}
                          disabled={busyKey === key}
                          onClick={() =>
                            void runAction(key, () =>
                              onRevokeBridgeSessionGrant(
                                grant.serverId,
                                grant.toolName,
                                grant.ownerKey
                              )
                            )
                          }
                        >
                          <Trash2 size={12} /> {t("authGrants.bridge.revoke")}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
};
