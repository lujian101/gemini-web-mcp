import { BridgeImportCenter } from "./BridgeImportCenter";
import { DesktopObservationPanel } from "./DesktopPermissionsPanel";
import React, { useEffect, useMemo, useState } from "react";
import {
  Blocks,
  ChevronRight,
  Copy,
  Eraser,
  FolderOpen,
  Globe2,
  Plus,
  RefreshCw,
  Save,
  ScanSearch,
  Search,
  Stethoscope,
  Trash2,
  X,
} from "lucide-react";
import type {
  HubSnapshot,
  McpBridgeApprovalPolicy,
  McpBridgeConcurrencyMode,
  McpBridgeScope,
  McpBridgeServerPatch,
  McpBridgeServerView,
  McpBridgeTransport,
} from "../types";
import { useI18n } from "../i18n";
import type { TranslateFn, TranslationKey } from "../../../src/core/i18n";
import { DESKTOP_CONTROL_PRESET, type DesktopControlConfig } from "../../../src/core/desktop-control-preset";

interface Props {
  snapshot: HubSnapshot;
  onNotify: (msg: string) => void;
  onCopy: (text: string, label: string) => void;
}

interface KeyValueRow {
  key: string;
  value: string;
}

interface ServerDraft {
  id: string;
  name: string;
  scopeKind: "global" | "project";
  scopeRoot: string;
  transport: McpBridgeTransport;
  command: string;
  argsText: string;
  cwd: string;
  url: string;
  envRows: KeyValueRow[];
  headerRows: KeyValueRow[];
  enabled: boolean;
  exposeFlat: boolean;
  approvalPolicy: McpBridgeApprovalPolicy;
  concurrencyMode: McpBridgeConcurrencyMode;
  timeoutSeconds: number;
  readOnlyTools: string[];
  disabledToolsText: string;
  desktopControl?: DesktopControlConfig;
  maskedEnvKeys: string[];
  maskedHeaderKeys: string[];
}


function normalizeScopeRootDisplay(root: string): string {
  const trimmed = root.trim();
  if (/^[A-Za-z]:[\\/]?$/.test(trimmed)) return `${trimmed[0].toUpperCase()}:\\`;
  if (trimmed === "/") return "/";
  return trimmed.replace(/[\\/]+$/, "");
}

function getScopeGroupKey(scope?: McpBridgeScope): string {
  if (!scope || scope.kind === "global") return "global";
  const normalized = normalizeScopeRootDisplay(scope.root);
  const isWin = /^[A-Za-z]:/.test(normalized) || normalized.includes("\\");
  return `project:${isWin ? normalized.toLowerCase() : normalized}`;
}

function getFolderBaseName(root: string): string {
  const clean = normalizeScopeRootDisplay(root);
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? clean;
}

const STATUS_LABEL_KEYS: Record<McpBridgeServerView["status"], TranslationKey> = {
  connected: "bridge.status.connected",
  connecting: "bridge.status.connecting",
  stopped: "bridge.status.stopped",
  error: "bridge.status.error",
};

const TRANSPORT_LABEL: Record<McpBridgeTransport, string> = {
  stdio: "stdio",
  "streamable-http": "HTTP",
  sse: "SSE",
};

function toRows(record?: Record<string, string>): KeyValueRow[] {
  if (!record) return [];
  return Object.entries(record).map(([key, value]) => ({ key, value }));
}

function fromRows(rows: KeyValueRow[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (key) out[key] = row.value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseArgsText(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
        return parsed;
      }
    } catch {
      // Fall back to line-based arguments.
    }
  }
  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function draftFromServer(server: McpBridgeServerView): ServerDraft {
  return {
    id: server.id,
    name: server.name,
    scopeKind: server.scope?.kind === "project" ? "project" : "global",
    scopeRoot: server.scope?.kind === "project" ? server.scope.root : "",
    transport: server.transport,
    command: server.command ?? "",
    argsText: (server.args ?? []).join("\n"),
    cwd: server.cwd ?? "",
    url: server.url ?? "",
    envRows: toRows(server.env),
    headerRows: toRows(server.headers),
    enabled: server.enabled,
    exposeFlat: server.scope?.kind !== "project" && server.exposeFlat,
    approvalPolicy: server.approvalPolicy,
    concurrencyMode: server.concurrencyMode,
    timeoutSeconds: Math.round(server.timeoutMs / 1000),
    readOnlyTools: [...server.readOnlyTools],
    disabledToolsText: server.disabledTools.join("\n"),
    desktopControl: server.desktopControl,
    maskedEnvKeys: [...server.maskedEnvKeys],
    maskedHeaderKeys: [...server.maskedHeaderKeys],
  };
}

function createEmptyDraft(): ServerDraft {
  return {
    id: "",
    name: "",
    scopeKind: "global",
    scopeRoot: "",
    transport: "stdio",
    command: "",
    argsText: "",
    cwd: "",
    url: "",
    envRows: [],
    headerRows: [],
    enabled: false,
    exposeFlat: false,
    approvalPolicy: "read_auto_write_ask",
    concurrencyMode: "serialized",
    timeoutSeconds: 15,
    readOnlyTools: [],
    disabledToolsText: "",
    maskedEnvKeys: [],
    maskedHeaderKeys: [],
  };
}

function KeyValueEditor({
  label,
  rows,
  onChange,
  maskedKeys,
  keyPlaceholder,
  valuePlaceholder,
  t,
}: {
  label: string;
  rows: KeyValueRow[];
  onChange: (rows: KeyValueRow[]) => void;
  maskedKeys: string[];
  keyPlaceholder: string;
  valuePlaceholder: string;
  t: TranslateFn;
}): React.ReactElement {
  return (
    <div className="mcp-kv-editor">
      <div className="mcp-kv-head">
        <span className="mcp-field-label">{label}</span>
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          onClick={() => onChange([...rows, { key: "", value: "" }])}
        >
          <Plus size={12} /> {t("bridge.kv.addRow")}
        </button>
      </div>
      {rows.map((row, index) => {
        const isMasked = maskedKeys.includes(row.key.trim());
        return (
          <div className="mcp-kv-row" key={index}>
            <input
              className="input"
              value={row.key}
              placeholder={keyPlaceholder}
              onChange={(evt) => {
                const next = [...rows];
                next[index] = { ...row, key: evt.target.value };
                onChange(next);
              }}
            />
            <input
              className="input"
              type={isMasked ? "password" : "text"}
              value={row.value}
              placeholder={isMasked ? t("bridge.kv.maskedPlaceholder") : valuePlaceholder}
              onChange={(evt) => {
                const next = [...rows];
                next[index] = { ...row, value: evt.target.value };
                onChange(next);
              }}
            />
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              title={t("bridge.kv.removeRowTitle")}
              onClick={() => onChange(rows.filter((_, i) => i !== index))}
            >
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export const McpBridgeView: React.FC<Props> = ({ snapshot, onNotify, onCopy }) => {
  const { t } = useI18n();
  const bridge = snapshot.mcpBridges;
  const [keyword, setKeyword] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState<ServerDraft | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [desktopProbe, setDesktopProbe] = useState<
    "checking" | "available" | "unavailable" | "unsupported" | null
  >(null);

  const [importing, setImporting] = useState(false);
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const [stderrExpanded, setStderrExpanded] = useState(false);

  const selectedServer = useMemo(
    () => bridge.servers.find((item) => item.id === selectedId) ?? null,
    [bridge.servers, selectedId]
  );

  const isDirty = useMemo(() => {
    if (creating || !selectedServer || !draft) return false;
    const savedScopeKind = selectedServer.scope?.kind === "project" ? "project" : "global";
    const savedScopeRoot =
      selectedServer.scope?.kind === "project"
        ? normalizeScopeRootDisplay(selectedServer.scope.root)
        : "";
    if ((draft.name.trim() || selectedServer.name) !== selectedServer.name) return true;
    if (draft.scopeKind !== savedScopeKind) return true;
    if (
      draft.scopeKind === "project" &&
      normalizeScopeRootDisplay(draft.scopeRoot) !== savedScopeRoot
    ) {
      return true;
    }
    if (draft.transport !== selectedServer.transport) return true;
    if (draft.transport === "stdio") {
      if (draft.command.trim() !== (selectedServer.command ?? "")) return true;
      if (
        JSON.stringify(parseArgsText(draft.argsText)) !==
        JSON.stringify(selectedServer.args ?? [])
      ) {
        return true;
      }
      if (draft.cwd.trim() !== (selectedServer.cwd ?? "")) return true;
      if (
        JSON.stringify(fromRows(draft.envRows) ?? {}) !==
        JSON.stringify(selectedServer.env ?? {})
      ) {
        return true;
      }
    } else {
      if (draft.url.trim() !== (selectedServer.url ?? "")) return true;
      if (
        JSON.stringify(fromRows(draft.headerRows) ?? {}) !==
        JSON.stringify(selectedServer.headers ?? {})
      ) {
        return true;
      }
    }
    if (draft.exposeFlat !== (selectedServer.scope?.kind !== "project" && selectedServer.exposeFlat)) return true;
    if (draft.approvalPolicy !== selectedServer.approvalPolicy) return true;
    if (draft.disabledToolsText !== selectedServer.disabledTools.join("\n")) return true;
    if (draft.desktopControl?.defaultMinutes !== selectedServer.desktopControl?.defaultMinutes) return true;
    if (draft.concurrencyMode !== selectedServer.concurrencyMode) return true;
    const timeoutMs = Math.min(18000, Math.max(2000, Math.round(draft.timeoutSeconds * 1000)));
    if (timeoutMs !== selectedServer.timeoutMs) return true;
    return false;
  }, [creating, selectedServer, draft]);
  useEffect(() => {
    if (creating) return;
    if (selectedServer) {
      setDraft(draftFromServer(selectedServer));
    } else if (bridge.servers.length > 0 && !selectedId) {
      setSelectedId(bridge.servers[0].id);
    } else {
      setDraft(null);
    }
    // Only reload the form when switching selection; live snapshots must not clobber edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, creating]);

  const filteredServers = useMemo(() => {
    const query = keyword.trim().toLowerCase();
    if (!query) return bridge.servers;
    return bridge.servers.filter(
      (item) =>
        item.name.toLowerCase().includes(query) ||
        item.id.toLowerCase().includes(query) ||
        item.command?.toLowerCase().includes(query) ||
        item.url?.toLowerCase().includes(query) ||
        (item.scope?.kind === "project" && item.scope.root.toLowerCase().includes(query))
    );
  }, [bridge.servers, keyword]);

  const groupMetaByKey = useMemo(() => {
    const map = new Map<string, { allIds: string[]; enabledCount: number }>();
    for (const server of bridge.servers) {
      const key = getScopeGroupKey(server.scope);
      const bucket = map.get(key) ?? { allIds: [], enabledCount: 0 };
      bucket.allIds.push(server.id);
      if (server.enabled) bucket.enabledCount += 1;
      map.set(key, bucket);
    }
    return map;
  }, [bridge.servers]);

  const serverGroups = useMemo(() => {
    const groups = new Map<
      string,
      {
        key: string;
        kind: "global" | "project";
        root?: string;
        title: string;
        items: McpBridgeServerView[];
      }
    >();
    for (const server of filteredServers) {
      const key = getScopeGroupKey(server.scope);
      let group = groups.get(key);
      if (!group) {
        if (server.scope?.kind === "project") {
          const root = normalizeScopeRootDisplay(server.scope.root);
          group = {
            key,
            kind: "project",
            root,
            title: getFolderBaseName(root),
            items: [],
          };
        } else {
          group = {
            key: "global",
            kind: "global",
            title: t("bridge.group.global"),
            items: [],
          };
        }
        groups.set(key, group);
      }
      group.items.push(server);
    }
    const list = [...groups.values()];
    list.sort((a, b) => {
      if (a.kind === "global" && b.kind !== "global") return -1;
      if (a.kind !== "global" && b.kind === "global") return 1;
      return (a.root ?? a.title).localeCompare(b.root ?? b.title);
    });
    return list;
  }, [filteredServers, t]);

  const runAction = async (key: string, fn: () => Promise<void>): Promise<void> => {
    setBusy(key);
    try {
      await fn();
    } finally {
      setBusy(null);
    }
  };

  const handleToggle = async (server: McpBridgeServerView, enabled: boolean): Promise<void> => {
    await runAction(`toggle:${server.id}`, async () => {
      const res = await window.geminiHub.mcpBridgeToggle(server.id, enabled);
      if (!res.ok) {
        onNotify(
          t("bridge.notify.toggleFailed", {
            error: res.error ?? t("bridge.notify.unknownError"),
          })
        );
        return;
      }
      onNotify(
        t(enabled ? "bridge.notify.enabled" : "bridge.notify.disabled", { name: server.name })
      );
    });
  };

  const handleBatchToggleGroup = async (
    groupKey: string,
    groupTitle: string,
    ids: string[],
    enabled: boolean
  ): Promise<void> => {
    if (ids.length === 0) return;
    await runAction(`group:${groupKey}`, async () => {
      const res = await window.geminiHub.mcpBridgeBatchToggle(ids, enabled);
      if (!res.ok) {
        onNotify(
          t("bridge.notify.batchToggleFailed", {
            error: res.error ?? t("bridge.notify.unknownError"),
          })
        );
        return;
      }
      const changedCount = res.changedIds?.length ?? 0;
      const failedCount = res.failed?.length ?? 0;
      const action = t(enabled ? "bridge.notify.actionEnable" : "bridge.notify.actionDisable");
      if (failedCount > 0) {
        onNotify(
          t("bridge.notify.batchTogglePartial", {
            group: groupTitle,
            action,
            changed: changedCount,
            failed: failedCount,
          })
        );
      } else {
        onNotify(
          t("bridge.notify.batchToggleDone", {
            group: groupTitle,
            action,
            changed: changedCount,
          })
        );
      }
    });
  };

  const probeDesktopPreset = async () => {
    setDesktopProbe("checking");
    try {
      setDesktopProbe(await window.geminiHub.desktopControlProbe());
    } catch {
      setDesktopProbe("unavailable");
    }
  };

  const openDesktopPreset = () => {
    const existing = bridge.servers.find(server => server.desktopControl);
    setCreating(!existing);
    setSelectedId(existing?.id ?? null);
    if (!existing) {
      const id = bridge.servers.some(server => server.id === "windows-mcp") ? "" : "windows-mcp";
      setDraft({
        ...createEmptyDraft(),
        id,
        name: DESKTOP_CONTROL_PRESET.name,
        command: DESKTOP_CONTROL_PRESET.command,
        argsText: DESKTOP_CONTROL_PRESET.args.join("\n"),
        approvalPolicy: "ask",
        disabledToolsText: DESKTOP_CONTROL_PRESET.disabledTools.join("\n"),
        desktopControl: { defaultMinutes: DESKTOP_CONTROL_PRESET.defaultMinutes },
      });
    } else {
      setDraft(draftFromServer(existing));
    }
    if (desktopProbe !== "checking") void probeDesktopPreset();
  };

  const handleSave = async (): Promise<boolean> => {
    if (!draft) return false;
    if (draft.scopeKind === "project" && !draft.scopeRoot.trim()) {
      onNotify(t("bridge.notify.projectRootRequired"));
      return false;
    }
    const scope: McpBridgeScope =
      draft.scopeKind === "project"
        ? { kind: "project", root: draft.scopeRoot.trim() }
        : { kind: "global" };
    const timeoutMs = Math.min(18000, Math.max(2000, Math.round(draft.timeoutSeconds * 1000)));
    const minutes = draft.desktopControl?.defaultMinutes;
    if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1 || minutes > 30)) {
      onNotify(t("bridge.desktop.minutesInvalid"));
      return false;
    }
    const toolPolicy = {
      disabledTools: draft.disabledToolsText.split(/\r?\n/),
      ...(draft.desktopControl ? { desktopControl: draft.desktopControl } : {}),
    };
    if (creating) {
      if (!draft.id.trim() || !draft.name.trim()) {
        onNotify(t("bridge.notify.idAndNameRequired"));
        return false;
      }
      let ok = false;
      await runAction("save", async () => {
        const res = await window.geminiHub.mcpBridgeAdd({
          id: draft.id.trim(),
          name: draft.name.trim(),
          scope,
          transport: draft.transport,
          command: draft.transport === "stdio" ? draft.command.trim() : undefined,
          args: draft.transport === "stdio" ? parseArgsText(draft.argsText) : undefined,
          cwd: draft.transport === "stdio" && draft.cwd.trim() ? draft.cwd.trim() : undefined,
          env: draft.transport === "stdio" ? fromRows(draft.envRows) : undefined,
          url: draft.transport !== "stdio" ? draft.url.trim() : undefined,
          headers: draft.transport !== "stdio" ? fromRows(draft.headerRows) : undefined,
          enabled: draft.enabled,
          exposeFlat: draft.exposeFlat,
          approvalPolicy: draft.approvalPolicy,
          concurrencyMode: draft.concurrencyMode,
          timeoutMs,
          readOnlyTools: draft.readOnlyTools,
          ...toolPolicy,
        });
        if (!res.ok || !res.server) {
          onNotify(
            t("bridge.notify.createFailed", {
              error: res.error ?? t("bridge.notify.invalidConfig"),
            })
          );
          return;
        }
        setCreating(false);
        setSelectedId(res.server.id);
        onNotify(t("bridge.notify.created", { name: res.server.name }));
        ok = true;
      });
      return ok;
    }

    if (!selectedServer) return false;
    const patch: McpBridgeServerPatch = {
      name: draft.name.trim() || selectedServer.name,
      scope,
      transport: draft.transport,
      command: draft.transport === "stdio" ? draft.command.trim() : undefined,
      args: draft.transport === "stdio" ? parseArgsText(draft.argsText) : undefined,
      cwd: draft.transport === "stdio" && draft.cwd.trim() ? draft.cwd.trim() : undefined,
      env: draft.transport === "stdio" ? fromRows(draft.envRows) : undefined,
      url: draft.transport !== "stdio" ? draft.url.trim() : undefined,
      headers: draft.transport !== "stdio" ? fromRows(draft.headerRows) : undefined,
      exposeFlat: draft.exposeFlat,
      approvalPolicy: draft.approvalPolicy,
      concurrencyMode: draft.concurrencyMode,
      timeoutMs,
      ...toolPolicy,
    };
    let ok = false;
    await runAction("save", async () => {
      const res = await window.geminiHub.mcpBridgeUpdate(selectedServer.id, patch);
      if (!res.ok) {
        onNotify(
          t("bridge.notify.saveFailed", {
            error: res.error ?? t("bridge.notify.invalidConfig"),
          })
        );
        return;
      }
      const updatedView = res.snapshot?.mcpBridges.servers.find(
        (item) => item.id === selectedServer.id
      );
      if (updatedView) {
        setDraft(draftFromServer(updatedView));
      }
      onNotify(t("bridge.notify.saved", { name: res.server?.name ?? selectedServer.name }));
      ok = true;
    });
    return ok;
  };

  const handleRemove = async (): Promise<void> => {
    if (!selectedServer) return;
    if (!window.confirm(t("bridge.confirm.remove", { name: selectedServer.name }))) {
      return;
    }
    await runAction("remove", async () => {
      const res = await window.geminiHub.mcpBridgeRemove(selectedServer.id);
      if (!res.ok) {
        onNotify(
          t("bridge.notify.removeFailed", {
            error: res.error ?? t("bridge.notify.unknownError"),
          })
        );
        return;
      }
      setSelectedId(null);
      setDraft(null);
      onNotify(t("bridge.notify.removed", { name: selectedServer.name }));
    });
  };

  const handleTest = async (): Promise<void> => {
    if (!selectedServer) return;
    if (isDirty) {
      if (!window.confirm(t("bridge.confirm.saveBeforeTest"))) {
        return;
      }
      const saved = await handleSave();
      if (!saved) return;
    }
    await runAction("test", async () => {
      const res = await window.geminiHub.mcpBridgeTest(selectedServer.id);
      if (res.result?.ok) {
        onNotify(
          t("bridge.notify.testOk", {
            count: res.result.toolsCount,
            ms: res.result.latencyMs,
          })
        );
      } else {
        onNotify(
          t("bridge.notify.testFailed", {
            error: res.result?.error ?? res.error ?? t("bridge.notify.unknownError"),
          })
        );
      }
    });
  };

  const handleReconnect = async (): Promise<void> => {
    if (!selectedServer) return;
    if (isDirty) {
      if (!window.confirm(t("bridge.confirm.saveBeforeReconnect"))) {
        return;
      }
      const saved = await handleSave();
      if (!saved) return;
    }
    await runAction("reconnect", async () => {
      const res = await window.geminiHub.mcpBridgeReconnect(selectedServer.id);
      onNotify(
        res.ok
          ? t("bridge.notify.reconnected", { name: selectedServer.name })
          : t("bridge.notify.reconnectFailed", {
              error: res.error ?? t("bridge.notify.unknownError"),
            })
      );
    });
  };

  const handleToggleReadOnly = async (toolName: string, add: boolean): Promise<void> => {
    if (!selectedServer || !draft) return;
    const nextList = add
      ? [...new Set([...draft.readOnlyTools, toolName])]
      : draft.readOnlyTools.filter((name) => name !== toolName);
    setDraft({ ...draft, readOnlyTools: nextList });
    await runAction(`whitelist:${toolName}`, async () => {
      const res = await window.geminiHub.mcpBridgeUpdate(selectedServer.id, {
        readOnlyTools: nextList,
      });
      if (!res.ok) {
        onNotify(
          t("bridge.notify.whitelistFailed", {
            error: res.error ?? t("bridge.notify.unknownError"),
          })
        );
        return;
      }
      onNotify(
        t(add ? "bridge.notify.whitelistAdded" : "bridge.notify.whitelistRemoved", {
          name: toolName,
        })
      );
    });
  };

  const handleCopyServerJson = async (server: McpBridgeServerView): Promise<void> => {
    if (!window.confirm(t("bridge.confirm.copyJson", { name: server.name }))) {
      return;
    }
    const res = await window.geminiHub.mcpBridgeCopyServer(server.id);
    if (!res.ok) {
      onNotify(
        t("bridge.notify.copyFailed", {
          error: res.error ?? t("bridge.notify.unknownError"),
        })
      );
      return;
    }
    onNotify(t("bridge.notify.copiedJson", { name: server.name }));
  };

  const handleClearGrants = async (): Promise<void> => {
    await runAction("clear-grants", async () => {
      const res = await window.geminiHub.mcpBridgeClearSessionGrants();
      if (!res.ok) {
        onNotify(
          t("bridge.notify.clearGrantsFailed", {
            error: res.error ?? t("bridge.notify.unknownError"),
          })
        );
        return;
      }
      onNotify(t("bridge.notify.grantsCleared"));
    });
  };

  const hasMaskedSecrets =
    (draft?.maskedEnvKeys.length ?? 0) > 0 || (draft?.maskedHeaderKeys.length ?? 0) > 0;

  if (importing) {
    return <BridgeImportCenter projects={snapshot.projects} onClose={() => setImporting(false)} />;
  }
  return (
    <div className="mcp-bridge-page">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t("bridge.title")}</h1>
          <p className="page-desc">{t("bridge.desc")}</p>
        </div>
        <span className="pill pill-blue">
          {t("bridge.summary", {
            connected: bridge.connectedCount,
            enabled: bridge.enabledCount,
          })}
        </span>
      </div>

      <div className="card mcp-toolbar-card">
        <div className="mcp-toolbar">
          <div className="skill-search-wrap">
            <Search size={14} />
            <input
              className="input"
              value={keyword}
              placeholder={t("bridge.search.placeholder")}
              onChange={(evt) => setKeyword(evt.target.value)}
            />
            {keyword && (
              <button
                className="skill-search-clear"
                onClick={() => setKeyword("")}
                title={t("bridge.search.clear")}
              >
                <X size={13} />
              </button>
            )}
          </div>
          <button
            className="btn btn-sm btn-primary"
            onClick={() => {
              setCreating(true);
              setSelectedId(null);
              setDraft(createEmptyDraft());
            }}
          >
            <Plus size={13} /> {t("bridge.action.new")}
          </button>
          <button
            className="btn btn-sm btn-emerald"
            disabled={!!busy}
            onClick={() => setImporting(true)}
          >
            <ScanSearch size={14} /> {t("bridge.action.import")}
          </button>
          <button
            className="btn btn-sm"
            disabled={bridge.sessionGrantsCount === 0 || busy === "clear-grants"}
            title={t("bridge.action.clearGrantsTitle")}
            onClick={() => void handleClearGrants()}
          >
            <Eraser size={13} />{" "}
            {t("bridge.action.clearGrants", { count: bridge.sessionGrantsCount })}
          </button>
        </div>
      </div>

      <section className="card mcp-toolbar-card" aria-label={t("bridge.desktop.configure")}>
        <div className="mcp-toolbar">
          <button className="btn btn-sm" onClick={openDesktopPreset} disabled={!!busy}>
            {t("bridge.desktop.configure")}
          </button>
          <button className="btn btn-sm" onClick={() => void probeDesktopPreset()} disabled={desktopProbe === "checking"}>
            {t("bridge.desktop.probe")}
          </button>
          {desktopProbe && <span role="status">{t(`bridge.desktop.probe.${desktopProbe}`)}</span>}
          <code>{[DESKTOP_CONTROL_PRESET.command, ...DESKTOP_CONTROL_PRESET.args].join(" ")}</code>
        </div>
        <ul>
          <li>{t("bridge.desktop.mandatory", { tools: DESKTOP_CONTROL_PRESET.disabledTools.join(", ") })}</li>
          <li>{t("bridge.desktop.observation", { tools: DESKTOP_CONTROL_PRESET.observationTools.join(", ") })}</li>
          <li>{t("bridge.desktop.active")}</li>
        </ul>
        {!snapshot.desktopPermissions?.inspectionConfigured && <p>{t("bridge.desktop.unavailable")}</p>}
      </section>

      <DesktopObservationPanel snapshot={snapshot} onNotify={onNotify} />
      <div className="mcp-split">
        <div className="mcp-server-list">
          {serverGroups.length === 0 ? (
            <div className="mcp-empty-small">
              {bridge.servers.length === 0
                ? t("bridge.empty.noServers")
                : t("bridge.empty.noMatches")}
            </div>
          ) : (
            serverGroups.map((group) => {
              const meta = groupMetaByKey.get(group.key) ?? {
                allIds: group.items.map((i) => i.id),
                enabledCount: group.items.filter((i) => i.enabled).length,
              };
              const allEnabled = meta.allIds.length > 0 && meta.enabledCount === meta.allIds.length;
              return (
                <div className="mcp-scope-group" key={group.key}>
                  <div className="mcp-scope-header">
                    <div
                      className="mcp-scope-header-left"
                      title={group.root ?? t("bridge.group.globalTitle")}
                    >
                      {group.kind === "global" ? <Globe2 size={13} /> : <FolderOpen size={13} />}
                      <div className="mcp-scope-titles">
                        <span className="mcp-scope-title">{group.title}</span>
                        {group.root && <span className="mcp-scope-path">{group.root}</span>}
                      </div>
                    </div>
                    <div className="mcp-scope-header-right">
                      <span className="pill pill-muted">
                        {meta.enabledCount}/{meta.allIds.length}
                      </span>
                      {group.kind === "project" && (
                        <button
                          type="button"
                          className={`skill-enable-toggle ${allEnabled ? "on" : ""}`}
                          disabled={busy === `group:${group.key}`}
                          title={
                            allEnabled
                              ? t("bridge.group.batchDisableTitle")
                              : t("bridge.group.batchEnableTitle")
                          }
                          onClick={() =>
                            void handleBatchToggleGroup(
                              group.key,
                              group.title,
                              meta.allIds,
                              !allEnabled
                            )
                          }
                        >
                          {allEnabled ? t("bridge.group.allOn") : t("bridge.group.allOff")}
                        </button>
                      )}
                    </div>
                  </div>
                  {group.items.map((server) => (
                    <div
                      key={server.id}
                      className={`mcp-server-card ${!creating && selectedId === server.id ? "selected" : ""}`}
                      onClick={() => {
                        setCreating(false);
                        setSelectedId(server.id);
                      }}
                    >
                      <div className="mcp-server-card-head">
                        <span className={`mcp-status-dot dot-${server.status}`} />
                        <strong className="mcp-server-name" title={server.name}>
                          {server.name}
                        </strong>
                        <button
                          type="button"
                          className={`skill-enable-toggle ${server.enabled ? "on" : ""}`}
                          disabled={busy === `toggle:${server.id}`}
                          onClick={(evt) => {
                            evt.stopPropagation();
                            void handleToggle(server, !server.enabled);
                          }}
                        >
                          {server.enabled ? t("bridge.card.enabled") : t("bridge.card.disabled")}
                        </button>
                      </div>
                      <div className="mcp-server-card-meta">
                        <span className="pill pill-muted">{TRANSPORT_LABEL[server.transport]}</span>
                        <span className={`mcp-status-text text-${server.status}`}>
                          {t(STATUS_LABEL_KEYS[server.status])}
                        </span>
                        <span>{t("bridge.card.toolsCount", { count: server.tools.length })}</span>
                        {server.scope?.kind !== "project" && server.exposeFlat && (
                          <span className="pill pill-blue">{t("bridge.card.flatBadge")}</span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              );
            })
          )}
        </div>

        <div className="card mcp-detail-pane">
          {!draft ? (
            <div className="mcp-empty">
              <Blocks size={28} />
              <p>{t("bridge.empty.selectPrompt")}</p>
            </div>
          ) : (
            <>
              <div className="mcp-detail-head">
                <div>
                  <div className="mcp-detail-title">
                    {creating ? t("bridge.detail.newTitle") : draft.name}
                    {!creating && selectedServer && (
                      <span
                        className={`pill pill-${selectedServer.status === "connected" ? "emerald" : selectedServer.status === "error" ? "rose" : "muted"}`}
                      >
                        {t(STATUS_LABEL_KEYS[selectedServer.status])}
                      </span>
                    )}
                    {!creating && isDirty && (
                      <span className="pill pill-amber">{t("bridge.detail.dirtyBadge")}</span>
                    )}
                  </div>
                  {!creating && selectedServer?.source && (
                    <div className="mcp-detail-sub">
                      {t("bridge.detail.source", { source: selectedServer.source })}
                    </div>
                  )}
                </div>
                {!creating && selectedServer && (
                  <div className="mcp-detail-actions">
                    <button
                      className={`btn btn-sm ${isDirty ? "btn-primary" : ""}`}
                      disabled={!isDirty || busy === "save"}
                      onClick={() => void handleSave()}
                    >
                      <Save size={13} />{" "}
                      {busy === "save" ? t("bridge.action.saving") : t("bridge.action.save")}
                    </button>
                    <button
                      className="btn btn-sm"
                      disabled={busy === "test"}
                      onClick={() => void handleTest()}
                    >
                      <Stethoscope size={13} />{" "}
                      {busy === "test" ? t("bridge.action.testing") : t("bridge.action.test")}
                    </button>
                    <button
                      className="btn btn-sm"
                      disabled={busy === "reconnect"}
                      onClick={() => void handleReconnect()}
                    >
                      <RefreshCw size={13} /> {t("bridge.action.reconnect")}
                    </button>
                    <button
                      className="btn btn-sm"
                      title={t("bridge.action.copyJsonTitle")}
                      onClick={() => void handleCopyServerJson(selectedServer)}
                    >
                      <Copy size={13} /> {t("bridge.action.copyJson")}
                    </button>
                    <button
                      className="btn btn-sm btn-danger"
                      disabled={busy === "remove"}
                      onClick={() => void handleRemove()}
                    >
                      <Trash2 size={13} /> {t("bridge.action.delete")}
                    </button>
                  </div>
                )}
              </div>

              {selectedServer?.lastError && (
                <div className="inline-notice inline-notice-rose">{selectedServer.lastError}</div>
              )}

              <div className="mcp-section">
                <div className="mcp-section-title">{t("bridge.section.connection")}</div>
                <div className="mcp-form-grid">
                  <label className="mcp-field">
                    <span className="mcp-field-label">{t("bridge.field.id")}</span>
                    <input
                      className="input"
                      value={draft.id}
                      disabled={!creating}
                      placeholder={t("bridge.field.idPlaceholder")}
                      onChange={(evt) => setDraft({ ...draft, id: evt.target.value })}
                    />
                  </label>
                  <label className="mcp-field">
                    <span className="mcp-field-label">{t("bridge.field.name")}</span>
                    <input
                      className="input"
                      value={draft.name}
                      placeholder={t("bridge.field.namePlaceholder")}
                      onChange={(evt) => setDraft({ ...draft, name: evt.target.value })}
                    />
                  </label>
                  <label className="mcp-field">
                    <span className="mcp-field-label">{t("bridge.field.transport")}</span>
                    <select
                      className="input"
                      value={draft.transport}
                      onChange={(evt) => {
                        const transport = evt.target.value as McpBridgeTransport;
                        setDraft({
                          ...draft,
                          transport,
                          concurrencyMode:
                            transport === "stdio" ? "serialized" : draft.concurrencyMode,
                        });
                      }}
                    >
                      <option value="stdio">{t("bridge.transport.stdio")}</option>
                      <option value="streamable-http">{t("bridge.transport.http")}</option>
                      <option value="sse">{t("bridge.transport.sse")}</option>
                    </select>
                  </label>
                  <label className="mcp-field">
                    <span className="mcp-field-label">{t("bridge.field.timeout")}</span>
                    <input
                      className="input"
                      type="number"
                      min={2}
                      max={18}
                      value={draft.timeoutSeconds}
                      onChange={(evt) =>
                        setDraft({ ...draft, timeoutSeconds: Number(evt.target.value) || 15 })
                      }
                    />
                  </label>
                </div>

                <div className="mcp-scope-edit-row">
                  <span className="mcp-field-label">{t("bridge.field.scope")}</span>
                  <div className="mcp-discovery-project-bar">
                    <div className="segmented segmented-cols-2" style={{ width: 170 }}>
                      <button
                        type="button"
                        className={`segmented-item ${draft.scopeKind === "global" ? "active" : ""}`}
                        onClick={() => setDraft({ ...draft, scopeKind: "global" })}
                      >
                        {t("bridge.scope.global")}
                      </button>
                      <button
                        type="button"
                        className={`segmented-item ${draft.scopeKind === "project" ? "active" : ""}`}
                        onClick={() => setDraft({ ...draft, scopeKind: "project", exposeFlat: false })}
                      >
                        {t("bridge.scope.project")}
                      </button>
                    </div>
                    {draft.scopeKind === "project" && (
                      <>
                        {snapshot.projects.length > 0 && (
                          <select
                            className="input mcp-project-select"
                            value={
                              snapshot.projects.some((p) => p.rootPath === draft.scopeRoot)
                                ? draft.scopeRoot
                                : ""
                            }
                            onChange={(evt) => {
                              if (evt.target.value) {
                                setDraft({ ...draft, scopeRoot: evt.target.value });
                              }
                            }}
                          >
                            <option value="">{t("bridge.scope.pickProject")}</option>
                            {snapshot.projects.map((p) => (
                              <option key={p.id} value={p.rootPath}>
                                {p.name} ({p.rootPath})
                              </option>
                            ))}
                          </select>
                        )}
                        <input
                          className="input mcp-project-root-input"
                          value={draft.scopeRoot}
                          placeholder={t("bridge.scope.projectRootPlaceholder")}
                          onChange={(evt) => setDraft({ ...draft, scopeRoot: evt.target.value })}
                        />
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={async () => {
                            const picked = await window.geminiHub.pickDirectory(
                              t("bridge.scope.pickDirTitle")
                            );
                            if (picked) setDraft({ ...draft, scopeRoot: picked });
                          }}
                        >
                          <FolderOpen size={13} /> {t("bridge.scope.pickDir")}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {draft.transport === "stdio" ? (
                  <>
                    <div className="mcp-form-grid">
                      <label className="mcp-field">
                        <span className="mcp-field-label">{t("bridge.field.command")}</span>
                        <input
                          className="input"
                          value={draft.command}
                          placeholder={t("bridge.field.commandPlaceholder")}
                          onChange={(evt) => setDraft({ ...draft, command: evt.target.value })}
                        />
                      </label>
                      <label className="mcp-field">
                        <span className="mcp-field-label">{t("bridge.field.cwd")}</span>
                        <input
                          className="input"
                          value={draft.cwd}
                          placeholder={
                            draft.scopeKind === "project"
                              ? t("bridge.field.cwdProjectPlaceholder")
                              : t("bridge.field.cwdGlobalPlaceholder")
                          }
                          onChange={(evt) => setDraft({ ...draft, cwd: evt.target.value })}
                        />
                      </label>
                    </div>
                    <label className="mcp-field">
                      <span className="mcp-field-label">{t("bridge.field.args")}</span>
                      <textarea
                        className="textarea"
                        rows={3}
                        value={draft.argsText}
                        placeholder={t("bridge.field.argsPlaceholder")}
                        onChange={(evt) => setDraft({ ...draft, argsText: evt.target.value })}
                      />
                    </label>
                    <KeyValueEditor
                      label={t("bridge.field.env")}
                      rows={draft.envRows}
                      maskedKeys={draft.maskedEnvKeys}
                      keyPlaceholder={t("bridge.field.envKeyPlaceholder")}
                      valuePlaceholder={t("bridge.field.envValuePlaceholder")}
                      onChange={(envRows) => setDraft({ ...draft, envRows })}
                      t={t}
                    />
                  </>
                ) : (
                  <>
                    <label className="mcp-field">
                      <span className="mcp-field-label">{t("bridge.field.url")}</span>
                      <input
                        className="input"
                        value={draft.url}
                        placeholder="http://127.0.0.1:3000/mcp"
                        onChange={(evt) => setDraft({ ...draft, url: evt.target.value })}
                      />
                    </label>
                    <KeyValueEditor
                      label={t("bridge.field.headers")}
                      rows={draft.headerRows}
                      maskedKeys={draft.maskedHeaderKeys}
                      keyPlaceholder={t("bridge.field.headerKeyPlaceholder")}
                      valuePlaceholder={t("bridge.field.headerValuePlaceholder")}
                      onChange={(headerRows) => setDraft({ ...draft, headerRows })}
                      t={t}
                    />
                  </>
                )}

                {hasMaskedSecrets && (
                  <div className="inline-notice inline-notice-amber">
                    {t("bridge.secretMaskNotice")}
                  </div>
                )}
              </div>

              <div className="mcp-section">
                <div className="mcp-section-title">{t("bridge.section.governance")}</div>
                <div className="permission-panel">
                  <div className="permission-row">
                    <div className="permission-label">
                      {t("bridge.gov.enableTitle")}
                      <small>{t("bridge.gov.enableDesc")}</small>
                    </div>
                    <button
                      type="button"
                      className={`skill-enable-toggle ${(selectedServer?.enabled ?? draft.enabled) ? "on" : ""}`}
                      disabled={creating || busy?.startsWith("toggle:")}
                      onClick={() => {
                        if (!selectedServer) return;
                        const nextEnabled = !selectedServer.enabled;
                        setDraft({ ...draft, enabled: nextEnabled });
                        void handleToggle(selectedServer, nextEnabled);
                      }}
                    >
                      {(selectedServer?.enabled ?? draft.enabled)
                        ? t("bridge.card.enabled")
                        : t("bridge.card.disabled")}
                    </button>
                  </div>

                  <div className="permission-row">
                    <div className="permission-label">
                      {t("bridge.gov.policyTitle")}
                      <small>{t(draft.desktopControl ? "bridge.desktop.policy" : "bridge.gov.policyDesc")}</small>
                    </div>
                    <div className="segmented">
                      {(
                        [
                          ["read_auto_write_ask", "bridge.gov.policy.readAuto"],
                          ["ask", "bridge.gov.policy.ask"],
                          ["auto", "bridge.gov.policy.auto"],
                        ] as Array<[McpBridgeApprovalPolicy, TranslationKey]>
                      ).map(([value, labelKey]) => (
                        <button
                          key={value}
                          type="button"
                          className={`segmented-item ${draft.approvalPolicy === value ? "active" : ""}`}
                          disabled={!!draft.desktopControl && value !== "ask"}
                          onClick={() => setDraft({ ...draft, approvalPolicy: value })}
                        >
                          {t(labelKey)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="permission-row">
                    <div className="permission-label">
                      {t("bridge.gov.exposeTitle")}
                      <small>
                        {draft.scopeKind === "project"
                          ? t("bridge.gov.exposeProjectDesc")
                          : t("bridge.gov.exposeGlobalDesc")}
                      </small>
                    </div>
                    <div className="segmented segmented-cols-2">
                      <button
                        type="button"
                        className={`segmented-item ${!draft.exposeFlat ? "active" : ""}`}
                        onClick={() => setDraft({ ...draft, exposeFlat: false })}
                      >
                        {t("bridge.gov.exposeGateway")}
                      </button>
                      <button
                        type="button"
                        className={`segmented-item ${draft.exposeFlat ? "active" : ""}`}
                        disabled={draft.scopeKind === "project"}
                        onClick={() => setDraft({ ...draft, exposeFlat: true })}
                      >
                        {t("bridge.gov.exposeFlat")}
                      </button>
                    </div>
                  </div>

                  <div className="permission-row">
                    <div className="permission-label">
                      {t("bridge.gov.concurrencyTitle")}
                      <small>{t("bridge.gov.concurrencyDesc")}</small>
                    </div>
                    <div className="segmented segmented-cols-2">
                      <button
                        type="button"
                        className={`segmented-item ${draft.concurrencyMode === "serialized" ? "active" : ""}`}
                        onClick={() => setDraft({ ...draft, concurrencyMode: "serialized" })}
                      >
                        {t("bridge.gov.concurrencySerialized")}
                      </button>
                      <button
                        type="button"
                        className={`segmented-item ${draft.concurrencyMode === "parallel" ? "active" : ""}`}
                        disabled={!!draft.desktopControl}
                        onClick={() => setDraft({ ...draft, concurrencyMode: "parallel" })}
                      >
                        {t("bridge.gov.concurrencyParallel")}
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              <div className="mcp-section">
                <label>
                  {t("bridge.disabledTools.label")}
                  <textarea className="textarea" rows={4} value={draft.disabledToolsText}
                    onChange={event => setDraft({ ...draft, disabledToolsText: event.target.value })} />
                </label>
                <small>{t("bridge.disabledTools.help")}</small>
                {draft.desktopControl && (
                  <label>
                    {t("bridge.desktop.minutes")}
                    <input className="input" type="number" min={1} max={30}
                      value={draft.desktopControl.defaultMinutes || ""}
                      onChange={event => setDraft({ ...draft, desktopControl: { defaultMinutes: Number(event.target.value) } })} />
                  </label>
                )}
              </div>

              <div className="mcp-save-bar">
                <button
                  className="btn btn-primary btn-sm"
                  disabled={busy === "save"}
                  onClick={() => void handleSave()}
                >
                  <Save size={13} />{" "}
                  {busy === "save"
                    ? t("bridge.action.saving")
                    : creating
                      ? t("bridge.action.create")
                      : t("bridge.action.save")}
                </button>
              </div>

              {!creating && selectedServer && (
                <>
                  <div className="mcp-section">
                    <button
                      type="button"
                      className="skill-collapse-bar mcp-collapse-trigger"
                      aria-expanded={toolsExpanded}
                      onClick={() => setToolsExpanded((prev) => !prev)}
                    >
                      <ChevronRight size={14} className="skill-collapse-chevron" />
                      <span className="skill-collapse-title">
                        {t("bridge.tools.title", { count: selectedServer.tools.length })}
                      </span>
                      <span className="skill-collapse-meta">{t(draft.desktopControl ? "bridge.desktop.policy" : "bridge.tools.hint")}</span>
                    </button>
                    {toolsExpanded && (
                      <div className="mcp-tool-list">
                        {selectedServer.tools.length === 0 ? (
                          <div className="mcp-empty-small">{t("bridge.tools.empty")}</div>
                        ) : (
                          selectedServer.tools.map((tool) => {
                            const whitelisted = !draft.desktopControl && draft.readOnlyTools.includes(tool.name);
                            return (
                              <div className="mcp-tool-item" key={tool.name}>
                                <div className="mcp-tool-info">
                                  <div className="mcp-tool-name-row">
                                    <code className="mcp-tool-name">{tool.name}</code>
                                    <span
                                      className={`pill ${tool.effectiveReadOnly ? "pill-emerald" : "pill-amber"}`}
                                    >
                                      {tool.effectiveReadOnly
                                        ? t("bridge.tools.readOnly")
                                        : t("bridge.tools.writeOrUnknown")}
                                    </span>
                                    {whitelisted && (
                                      <span className="pill pill-blue">
                                        {t("bridge.tools.whitelisted")}
                                      </span>
                                    )}
                                    {tool.readOnlyHint && (
                                      <span className="pill pill-muted">
                                        {t("bridge.tools.upstreamHint")}
                                      </span>
                                    )}
                                  </div>
                                  {tool.description && (
                                    <div className="mcp-tool-desc">{tool.description}</div>
                                  )}
                                </div>
                                {!draft.desktopControl && <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={busy === `whitelist:${tool.name}`}
                                  onClick={() => void handleToggleReadOnly(tool.name, !whitelisted)}
                                >
                                  {whitelisted
                                    ? t("bridge.tools.removeWhitelist")
                                    : t("bridge.tools.addWhitelist")}
                                </button>}
                              </div>
                            );
                          })
                        )}
                      </div>
                    )}
                  </div>

                  <div className="mcp-section">
                    <button
                      type="button"
                      className="skill-collapse-bar mcp-collapse-trigger"
                      aria-expanded={stderrExpanded}
                      onClick={() => setStderrExpanded((prev) => !prev)}
                    >
                      <ChevronRight size={14} className="skill-collapse-chevron" />
                      <span className="skill-collapse-title">
                        {t("bridge.stderr.title", { count: selectedServer.stderrTail.length })}
                      </span>
                      <span className="skill-collapse-meta">
                        {selectedServer.pid
                          ? t("bridge.stderr.pid", { pid: selectedServer.pid })
                          : t("bridge.stderr.hint")}
                      </span>
                      {selectedServer.stderrTail.length > 0 && (
                        <span
                          role="button"
                          tabIndex={0}
                          className="skill-collapse-hint"
                          onClick={(evt) => {
                            evt.stopPropagation();
                            onCopy(
                              selectedServer.stderrTail.join("\n"),
                              t("bridge.stderr.copyLabel")
                            );
                          }}
                        >
                          {t("bridge.stderr.copy")}
                        </span>
                      )}
                    </button>
                    {stderrExpanded && (
                      <pre className="mcp-stderr-box">
                        {selectedServer.stderrTail.length > 0
                          ? selectedServer.stderrTail.join("\n")
                          : t("bridge.stderr.empty")}
                      </pre>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>

    </div>
  );
};

export default McpBridgeView;
