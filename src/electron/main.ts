import { attachDesktopCapsule } from "./desktop-capsule.js";
import { execFile } from "node:child_process";
import { DESKTOP_CONTROL_PRESET } from "../core/desktop-control-preset.js";
import {
  app,
  BrowserWindow,
  nativeImage,
  Menu,
  Tray,
  clipboard,
  dialog,
  ipcMain,
  screen,
  shell,
} from "electron";
import inspector from "node:inspector";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveStateDir } from "../config.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../approval/popup.js";
import {
  allowedApprovalOptions,
  normalizeApprovalDecision,
} from "../core/approval-explanation.js";
import {
  buildApprovalPreviewRequest,
  normalizeApprovalPreviewScenario,
} from "../core/approval-preview.js";
import { HubService } from "../core/hub-service.js";
import { exportReviewedScan, planBridgeImport, type BridgePlanRequest } from "../core/bridge-import.js";
import type {
  DiscoveredMcpBridgeServer,
  McpBridgeScope,
  McpBridgeImportResult,
  McpBridgeServerInput,
  McpBridgeServerPatch,
} from "../core/mcp-bridge.js";
import { UserConfigStore, type UserConfigPatch } from "../core/user-config.js";
import type { ProjectUpdatePatch } from "../core/projects.js";
import type {
  ApplySectionSelectionInput,
  ImportPromptModuleSourceInput,
  ModuleSourceInspection,
} from "../core/prompt-source-files.js";
import type { SectionSelector } from "../core/markdown-sections.js";
import type { CreateManagementTokenInput } from "../core/local-management-auth.js";
import type { PromptModuleInput, PromptModulePatch } from "../core/prompt-modules.js";
import type { ContextPreviewTarget } from "../core/context-preview.js";
import { createTrayIcon } from "./tray-icon.js";
import {
  MAIN_WINDOW_MIN_HEIGHT,
  MAIN_WINDOW_MIN_WIDTH,
  loadWindowState,
  resolveWindowBounds,
  saveWindowState,
} from "./window-state.js";
import {
  buildTrayDebugNote,
  buildTrayMenuTexts,
  buildTrayQuotaContent,
  buildTrayTooltip,
} from "./tray-content.js";
import { ElectronGeminiQuotaAdapter } from "./gemini-quota-session.js";
import { createDesktopWindowInspector } from "./desktop-window-inspector.js";
import { DEFAULT_RESOLVED_LOCALE, translate, type ResolvedLocale } from "../core/i18n.js";
import { GeminiQuotaError } from "../core/gemini-quota.js";
import { SkillNotFoundError } from "../core/skills.js";
import { localizeUserFacingError } from "../core/user-facing-errors.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ICON = path.resolve(__dirname, "../../build/icon.png");
const PRELOAD_PATH = path.join(__dirname, "preload.cjs");
const RENDERER_DIST = path.resolve(__dirname, "..", "..", "dist-renderer");

const DEBUG_CDP_PORT = 9222;
const DEBUG_INSPECT_PORT = 9229;
// 调试开关持久化在配置里；CDP 是 Chromium 启动参数，只能在 app ready 前追加。
const bootDebugMode = new UserConfigStore(resolveStateDir()).get().debugMode;
if (bootDebugMode) {
  app.commandLine.appendSwitch("remote-debugging-port", String(DEBUG_CDP_PORT));
}
let debugCdpReachable = false;

let mainWindow: BrowserWindow | null = null;
let approvalWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let disposeCapsule: (() => void) | undefined;
let hub: HubService | null = null;
let electronPrompter: ElectronPopupPrompter | null = null;
let isQuitting = false;
let isPrompting = false;
let lastSentLocale: ResolvedLocale | null = null;
let flushWindowState: (() => void) | null = null;

interface PendingApproval {
  resolve: (decision: ApprovalDecision) => void;
  timer: ReturnType<typeof setTimeout> | null;
  allowedDecisions: ReadonlySet<ApprovalDecision>;
  isTestPreview?: boolean;
  applyResize?: (height: number) => void;
}

const pendingApprovals = new Map<string, PendingApproval>();

function cancelActivePreviewApprovals(): void {
  for (const [reqId, pending] of [...pendingApprovals.entries()]) {
    if (!pending.isTestPreview) continue;
    if (pending.timer) clearTimeout(pending.timer);
    pendingApprovals.delete(reqId);
    pending.resolve("deny");
  }
}

function currentResolvedLocale(): ResolvedLocale {
  return hub?.getResolvedLocale() ?? DEFAULT_RESOLVED_LOCALE;
}

function mainWindowTitle(locale: ResolvedLocale): string {
  return translate(locale, hub?.isPaused() ? "app.windowTitlePaused" : "app.windowTitle");
}

function sendLocaleToWindows(locale: ResolvedLocale): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("hub:locale", locale);
  }
  if (approvalWindow && !approvalWindow.isDestroyed()) {
    approvalWindow.webContents.send("hub:locale", locale);
  }
}

function refreshWindowChrome(): void {
  const locale = currentResolvedLocale();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setTitle(mainWindowTitle(locale));
  }
  if (approvalWindow && !approvalWindow.isDestroyed()) {
    approvalWindow.setTitle(translate(locale, "window.approvalTitle"));
  }
  if (locale !== lastSentLocale) {
    lastSentLocale = locale;
    sendLocaleToWindows(locale);
  }
}

function loadWindowEntry(win: BrowserWindow, htmlFile: "index.html" | "approval.html"): void {
  const devUrl = process.env.VITE_DEV_SERVER_URL?.trim();
  if (devUrl) {
    const clean = devUrl.replace(/\/+$/, "");
    void win.loadURL(`${clean}/${htmlFile}`);
    return;
  }
  void win.loadFile(path.join(RENDERER_DIST, htmlFile));
}

function createPrewarmedApprovalWindow(): BrowserWindow {
  const win = new BrowserWindow({
    icon: APP_ICON,
    width: 660,
    height: 580,
    minWidth: 540,
    minHeight: 440,
    frame: false,
    transparent: false,
    resizable: true,
    maximizable: false,
    minimizable: false,
    alwaysOnTop: true,
    skipTaskbar: false,
    show: false,
    backgroundColor: "#11151d",
    title: translate(currentResolvedLocale(), "window.approvalTitle"),
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.setMenuBarVisibility(false);
  loadWindowEntry(win, "approval.html");
  win.webContents.once("did-finish-load", () => {
    win.webContents.send("hub:locale", currentResolvedLocale());
  });

  win.on("close", (evt) => {
    if (!isQuitting) {
      evt.preventDefault();
      // Closing the popup manually counts as deny for any active request.
      for (const [reqId, pending] of pendingApprovals) {
        if (pending.timer) clearTimeout(pending.timer);
        pendingApprovals.delete(reqId);
        pending.resolve("deny");
      }
      isPrompting = false;
      refreshTray();
      win.hide();
    }
  });

  return win;
}

class ElectronPopupPrompter implements ApprovalPrompter {
  private queue: Promise<unknown> = Promise.resolve();

  ask(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    if (!request.isTestPreview) {
      cancelActivePreviewApprovals();
    }
    return this.runSerialized((askImmediate) => askImmediate(request));
  }

  runSerialized<T>(
    task: (askImmediate: (request: ApprovalPromptRequest) => Promise<ApprovalDecision>) => Promise<T>
  ): Promise<T> {
    cancelActivePreviewApprovals();
    const next = this.queue.then(() => task((request) => this.askNow(request)));
    this.queue = next.catch(() => undefined);
    return next;
  }

  askPreview(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    // 若已有预览窗在展示，直接替换，避免重复排队；若正在进行真实审批，则排队等待其结束。
    cancelActivePreviewApprovals();
    const next = this.queue.then(() => this.askNow(request));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async askNow(request: ApprovalPromptRequest): Promise<ApprovalDecision> {
    if (!approvalWindow || approvalWindow.isDestroyed()) {
      approvalWindow = createPrewarmedApprovalWindow();
    }
    const win = approvalWindow;
    if (win.webContents.isLoading()) {
      // 兜底超时：渲染进程异常时 did-finish-load 可能永不到达，
      // 不能让审批请求无限挂起（后续 timeoutSeconds 定时器仍会兜底拒绝）。
      await new Promise<void>((resolve) => {
        const fallback = setTimeout(resolve, 3000);
        win.webContents.once("did-finish-load", () => {
          clearTimeout(fallback);
          resolve();
        });
      });
    }

    const requestId = randomUUID();
    const isPreview = Boolean(request.isTestPreview);
    const timeoutSeconds = request.timeoutSeconds ?? 15;
    const allowedDecisions = new Set<ApprovalDecision>(
      isPreview
        ? ["allow_once", "allow_session", "allow_forever", "allow_write_30m", "deny"]
        : [...allowedApprovalOptions(request.operationType, request), "timeout"]
    );
    const settleDecision = (decision: ApprovalDecision): ApprovalDecision =>
      isPreview
        ? allowedDecisions.has(decision)
          ? decision
          : "deny"
        : normalizeApprovalDecision(decision, request.operationType, request);

    const workArea = screen.getPrimaryDisplay().workArea;
    const width = Math.min(680, workArea.width - 24);
    const maxHeight = Math.max(320, workArea.height - 32);
    const fallbackHeight = Math.max(
      280,
      Math.min(
        isPreview ? 460 : request.operationType === "read" || request.operationType === "command" ? 360 : 440,
        maxHeight
      )
    );

    // Claim the approval slot in the same turn that observes dispatch idle.
    let dispatch: Promise<void> | undefined;
    while ((dispatch = hub?.mcpBridge.pendingDesktopDispatch)) await dispatch;
    if (isQuitting || win.isDestroyed()) return "deny";
    isPrompting = true;
    refreshTray();

    return new Promise<ApprovalDecision>((resolve) => {
      let shown = false;
      let settled = false;

      const positionAndResize = (rawHeight: number, centerVertically: boolean) => {
        if (win.isDestroyed()) return;
        const clampedHeight = Math.max(240, Math.min(Math.ceil(rawHeight), maxHeight));
        const x = Math.round(workArea.x + (workArea.width - width) / 2);
        let y: number;
        if (centerVertically) {
          y = Math.round(workArea.y + (workArea.height - clampedHeight) / 2);
        } else {
          const current = win.getBounds();
          const minY = workArea.y + 16;
          const maxY = Math.max(minY, workArea.y + workArea.height - clampedHeight - 16);
          y = Math.max(minY, Math.min(current.y, maxY));
        }
        win.setBounds({ x, y, width, height: clampedHeight });
      };

      const revealPopup = (height: number) => {
        if (settled || win.isDestroyed()) return;
        if (!shown) {
          shown = true;
          clearTimeout(revealFallbackTimer);
          positionAndResize(height, true);
          win.setAlwaysOnTop(true, "screen-saver");
          win.show();
          win.moveTop();
          win.focus();
          win.flashFrame(true);
          shell.beep();
        } else {
          positionAndResize(height, false);
        }
      };

      const revealFallbackTimer = setTimeout(() => {
        revealPopup(fallbackHeight);
      }, 220);

      const timer = isPreview
        ? null
        : setTimeout(() => {
            settled = true;
            clearTimeout(revealFallbackTimer);
            pendingApprovals.delete(requestId);
            isPrompting = false;
            refreshTray();
            if (!win.isDestroyed()) win.hide();
            resolve(settleDecision("timeout"));
          }, (timeoutSeconds + 2) * 1000);

      pendingApprovals.set(requestId, {
        timer,
        allowedDecisions,
        isTestPreview: isPreview,
        applyResize: (height: number) => {
          revealPopup(height);
        },
        resolve: (decision) => {
          settled = true;
          clearTimeout(revealFallbackTimer);
          isPrompting = false;
          refreshTray();
          if (!win.isDestroyed()) win.hide();
          resolve(settleDecision(decision));
        },
      });

      // 先预设目标宽度以便渲染进程按准确宽度折行并测量真实内容高度。
      positionAndResize(fallbackHeight, true);

      win.webContents.send("approval:prompt", {
        ...request,
        requestId,
        timeoutSeconds,
        allowForever: Boolean(request.allowForever),
        allowWrite30m: Boolean(request.allowWrite30m),
      });
    });
  }
}

function createMainWindow(): BrowserWindow {
  const stateDir = resolveStateDir();
  const primaryDisplay = screen.getPrimaryDisplay();
  const displays = [
    primaryDisplay.workArea,
    ...screen
      .getAllDisplays()
      .filter((d) => d.id !== primaryDisplay.id)
      .map((d) => d.workArea),
  ];
  const initialBounds = resolveWindowBounds(loadWindowState(stateDir), displays);

  const win = new BrowserWindow({
    width: initialBounds.width,
    height: initialBounds.height,
    ...(initialBounds.x !== undefined && initialBounds.y !== undefined
      ? { x: initialBounds.x, y: initialBounds.y }
      : {}),
    minWidth: MAIN_WINDOW_MIN_WIDTH,
    minHeight: MAIN_WINDOW_MIN_HEIGHT,
    backgroundColor: "#0d1017",
    autoHideMenuBar: true,
    title: mainWindowTitle(currentResolvedLocale()),
    icon: APP_ICON,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (initialBounds.maximized) {
    win.maximize();
  }

  let saveBoundsTimer: ReturnType<typeof setTimeout> | null = null;
  const writeBoundsNow = () => {
    if (saveBoundsTimer) {
      clearTimeout(saveBoundsTimer);
      saveBoundsTimer = null;
    }
    if (win.isDestroyed()) return;
    const maximized = win.isMaximized();
    const bounds = win.getNormalBounds();
    saveWindowState(stateDir, {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      ...(maximized ? { maximized: true } : {}),
    });
  };
  const scheduleBoundsSave = () => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
    saveBoundsTimer = setTimeout(writeBoundsNow, 250);
  };
  flushWindowState = writeBoundsNow;

  win.on("resize", scheduleBoundsSave);
  win.on("move", scheduleBoundsSave);
  win.on("maximize", scheduleBoundsSave);
  win.on("unmaximize", scheduleBoundsSave);

  win.setMenuBarVisibility(false);
  loadWindowEntry(win, "index.html");
  win.webContents.once("did-finish-load", () => {
    win.webContents.send("hub:locale", currentResolvedLocale());
  });

  win.on("close", (evt) => {
    writeBoundsNow();
    if (!isQuitting) {
      evt.preventDefault();
      win.hide();
    }
  });

  // Quota auto-refresh only runs while the hub window is visible in the foreground;
  // hiding or minimizing to the tray pauses polling completely.
  win.on("show", () => hub?.quota?.setForeground(true));
  win.on("restore", () => hub?.quota?.setForeground(true));
  win.on("focus", () => hub?.quota?.setForeground(true));
  win.on("hide", () => hub?.quota?.setForeground(false));
  win.on("minimize", () => hub?.quota?.setForeground(false));
  if (win.isVisible() && !win.isMinimized()) {
    hub?.quota?.setForeground(true);
  }

  return win;
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

async function probeDebugCdp(): Promise<void> {
  try {
    const res = await fetch(`http://127.0.0.1:${DEBUG_CDP_PORT}/json/version`, {
      signal: AbortSignal.timeout(1500),
    });
    debugCdpReachable = res.ok;
  } catch {
    debugCdpReachable = false;
  }
  refreshTray();
}

function refreshTray(): void {
  if (!tray || !hub) return;
  const locale = hub.getResolvedLocale();
  const paused = hub.isPaused();
  const state = isPrompting ? "prompting" : paused ? "paused" : "running";
  tray.setImage(createTrayIcon(state));
  const debugNote = buildTrayDebugNote(locale, bootDebugMode, DEBUG_CDP_PORT, debugCdpReachable);
  const snapshot = hub.getSnapshot(false);
  const quotaContent = buildTrayQuotaContent(snapshot, locale);
  tray.setToolTip(
    buildTrayTooltip(locale, {
      isPrompting,
      paused,
      publicBaseUrl: hub.publicBaseUrl ?? null,
      port: hub.port,
      quotaSuffix: quotaContent.tooltipSuffix,
      debugNote,
    })
  );

  const funnel = snapshot.funnel;
  const pairingMinutes = snapshot.config.pairingTtlMinutes;
  const texts = buildTrayMenuTexts(locale, {
    paused,
    pairingMinutes,
    funnelOn443: funnel.funnelOn443,
    cdpPort: DEBUG_CDP_PORT,
    inspectPort: DEBUG_INSPECT_PORT,
  });
  const quotaMenuItems: Electron.MenuItemConstructorOptions[] = quotaContent.items.map((item) => {
    if (item.id === "open") {
      return { label: item.label, click: () => showMainWindow() };
    }
    if (item.id === "retry" || item.id === "refresh") {
      return {
        label: item.label,
        enabled: item.enabled,
        click: () => void hub?.quota?.refresh(),
      };
    }
    return { label: item.label, enabled: false };
  });
  const menu = Menu.buildFromTemplate([
    { label: texts.openHub, click: () => showMainWindow() },
    ...quotaMenuItems,
    { type: "separator" },
    {
      label: texts.togglePause,
      click: () => {
        hub?.setPaused(!paused);
      },
    },
    {
      label: texts.pairingWindow,
      click: () => {
        hub?.createPairingWindow();
        showMainWindow();
      },
    },
    {
      label: texts.funnel,
      click: () => {
        hub?.toggleTailscaleFunnel(!funnel.funnelOn443);
      },
    },
    { type: "separator" },
    {
      label: texts.debugMode,
      type: "checkbox",
      checked: bootDebugMode,
      click: () => {
        if (!hub) return;
        try {
          hub.updateConfig({ debugMode: !bootDebugMode });
        } catch {
          return;
        }
        // Chromium 调试开关只能在启动前生效，保存后整体重启。
        app.relaunch();
        app.quit();
      },
    },
    { type: "separator" },
    {
      label: texts.quit,
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function pushSnapshotToMain(includeFunnelProbe = false): void {
  if (!hub || !mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("hub:snapshot", hub.getSnapshot(includeFunnelProbe));
}

function bridgeImportResponse(service: HubService, result: McpBridgeImportResult) {
  // Only return the masked views across IPC, never the raw imported configurations.
  const snapshot = service.getSnapshot(false);
  const ids = new Set(result.imported.map((item) => item.id));
  const imported = snapshot.mcpBridges.servers.filter((item) => ids.has(item.id));
  return { ok: true, imported, skipped: result.skipped, snapshot };
}

function registerIpcHandlers(): void {
  ipcMain.handle("hub:get-snapshot", () => {
    hub?.skillStore.refresh();
    return hub?.getSnapshot(true);
  });

  ipcMain.handle("hub:get-locale", () => currentResolvedLocale());

  ipcMain.handle("hub:set-paused", (_evt, paused: boolean) => {
    hub?.setPaused(Boolean(paused));
    return hub?.getSnapshot(false);
  });

  ipcMain.handle("hub:create-pairing", () => {
    const res = hub?.createPairingWindow();
    return { pairing: res, snapshot: hub?.getSnapshot(false) };
  });

  ipcMain.handle("hub:set-funnel", (_evt, enabled: boolean) => {
    const res = hub?.toggleTailscaleFunnel(Boolean(enabled));
    return { result: res, snapshot: hub?.getSnapshot(true) };
  });

  ipcMain.handle("hub:detect-tailscale", () => {
    const diagnostics = hub?.refreshTailscaleDomain();
    return { diagnostics, snapshot: hub?.getSnapshot(false) };
  });

  ipcMain.handle("hub:probe-public-health", async () => {
    return await hub?.probePublicUrl();
  });

  ipcMain.handle("hub:probe-runtime-environment", async (_evt, refresh?: boolean) => {
    if (!hub) return null;
    await hub.probeRuntimeEnvironment(Boolean(refresh));
    return hub.getSnapshot(false);
  });

  ipcMain.handle("hub:probe-toolchain", async (_evt, refresh?: boolean) => {
    if (!hub) return null;
    await hub.probeToolchain(Boolean(refresh));
    return hub.getSnapshot(false);
  });

  ipcMain.handle("hub:get-context-preview", (_evt, target: ContextPreviewTarget) => {
    if (!hub) return null;
    if (!target || typeof target !== "object" || typeof (target as { kind?: unknown }).kind !== "string") {
      return null;
    }
    if (target.kind === "global") {
      return hub.previewContext({ kind: "global" });
    }
    if (target.kind === "project" && typeof target.projectId === "string" && target.projectId.trim()) {
      return hub.previewContext({ kind: "project", projectId: target.projectId });
    }
    if (target.kind === "directory" && typeof target.rootPath === "string" && target.rootPath.trim()) {
      return hub.previewContext({ kind: "directory", rootPath: target.rootPath });
    }
    return null;
  });

  ipcMain.handle("hub:update-config", (_evt, patch: UserConfigPatch) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const updated = hub.updateConfig(patch);
      if (typeof patch.launchAtLogin === "boolean") {
        try {
          app.setLoginItemSettings({ openAtLogin: updated.launchAtLogin });
        } catch {
          // Ignore login-item registration errors in unpackaged dev mode.
        }
      }
      return { ok: true, config: updated, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      const locale = currentResolvedLocale();
      return {
        ok: false,
        error: localizeUserFacingError(err, locale, translate(locale, "toast.invalidParameter")),
      };
    }
  });

  ipcMain.handle("hub:pick-directory", async (_evt, title?: string) => {
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const opts: Electron.OpenDialogOptions = {
      title:
        typeof title === "string" && title.trim()
          ? title.trim()
          : translate(currentResolvedLocale(), "dialog.pickDirectoryTitle"),
      properties: ["openDirectory"],
    };
    const res = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle("hub:add-project", (_evt, dirPath: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const project = hub.projectStore.addProject(dirPath);
      hub.emit("state-changed");
      return { ok: true, project, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      const locale = currentResolvedLocale();
      return {
        ok: false,
        error: localizeUserFacingError(err, locale, translate(locale, "toast.directoryInvalid")),
      };
    }
  });

  ipcMain.handle("hub:add-directory-grant", (_evt, dirPath: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const grant = hub.projectStore.addDirectoryGrant(dirPath);
      hub.emit("state-changed");
      return { ok: true, grant, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      const locale = currentResolvedLocale();
      return {
        ok: false,
        error: localizeUserFacingError(err, locale, translate(locale, "toast.directoryInvalid")),
      };
    }
  });

  ipcMain.handle("hub:revoke-directory-grant", (_evt, id: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    const removed = hub.projectStore.revokeDirectoryGrant(id);
    hub.emit("state-changed");
    return { ok: removed, snapshot: hub.getSnapshot(false) };
  });

  ipcMain.handle("hub:promote-directory-grant", (_evt, id: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const project = hub.projectStore.promoteDirectoryGrantToProject(id);
      if (!project) {
        return {
          ok: false,
          error: translate(currentResolvedLocale(), "toast.directoryGrantMissing"),
        };
      }
      hub.emit("state-changed");
      return { ok: true, project, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      // 例如授权目录落盘路径已命中自定义红线：拒绝升格并保留原授权目录记录。
      const locale = currentResolvedLocale();
      return {
        ok: false,
        error: localizeUserFacingError(err, locale, translate(locale, "toast.directoryGrantMissing")),
      };
    }
  });

  ipcMain.handle("hub:clear-session-directory-grants", () => {
    if (!hub) return { ok: false, error: "Service not ready" };
    const removed = hub.projectStore.clearSessionDirectoryGrants();
    hub.emit("state-changed");
    return { ok: true, removed, snapshot: hub.getSnapshot(false) };
  });

  ipcMain.handle("hub:prune-missing-directory-grants", () => {
    if (!hub) return { ok: false, error: "Service not ready" };
    const removed = hub.projectStore.pruneMissingDirectoryGrants();
    hub.emit("state-changed");
    return { ok: true, removed, snapshot: hub.getSnapshot(false) };
  });

  ipcMain.handle("hub:revoke-directory-grant-write", (_evt, id: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    const removed = hub.projectStore.revokeWriteForDirectoryGrant(id);
    hub.emit("state-changed");
    return { ok: removed, snapshot: hub.getSnapshot(false) };
  });

  ipcMain.handle("hub:revoke-timed-write", (_evt, rootPath: string, pairingId: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    if (typeof rootPath !== "string" || typeof pairingId !== "string") {
      return { ok: false, error: "无效的临时写入授权参数", snapshot: hub.getSnapshot(false) };
    }
    const removed = hub.projectStore.revokeTimedWriteGrant(rootPath, pairingId);
    if (removed) hub.emit("state-changed");
    return { ok: removed, snapshot: hub.getSnapshot(false) };
  });

  ipcMain.handle("hub:revoke-project-session-read", (_evt, projectId: string, pairingId: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    if (typeof projectId !== "string" || typeof pairingId !== "string") {
      return { ok: false, error: "无效的会话读取授权参数", snapshot: hub.getSnapshot(false) };
    }
    const removed = hub.projectStore.revokeProjectSessionReadGrant(projectId, pairingId);
    if (removed) hub.emit("state-changed");
    return { ok: removed, snapshot: hub.getSnapshot(false) };
  });

  ipcMain.handle(
    "hub:update-project",
    (_evt, id: string, patch: ProjectUpdatePatch) => {
      if (!hub) return null;
      const updated = hub.projectStore.updateProject(id, patch);
      hub.emit("state-changed");
      return { updated, snapshot: hub.getSnapshot(false) };
    }
  );

  ipcMain.handle("hub:remove-project", (_evt, id: string, options?: { keepReadGrant?: boolean }) => {
    if (!hub) return null;
    hub.projectStore.removeProject(id, options);
    hub.emit("state-changed");
    return hub.getSnapshot(false);
  });

  ipcMain.handle("hub:revoke-write", (_evt, id: string) => {
    if (!hub) return null;
    hub.projectStore.revokeWriteForProject(id);
    hub.emit("state-changed");
    return hub.getSnapshot(false);
  });

  ipcMain.handle("hub:refresh-skills", () => {
    if (!hub) return null;
    hub.skillStore.refresh();
    hub.emit("state-changed");
    return hub.getSnapshot(false);
  });

  ipcMain.handle("hub:toggle-skill", (_evt, key: string, enabled: boolean) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      hub.skillStore.setSkillEnabled(key, Boolean(enabled));
      hub.emit("state-changed");
      return { ok: true, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      const locale = currentResolvedLocale();
      const message =
        err instanceof SkillNotFoundError
          ? translate(locale, "error.skill.notFound", { key })
          : localizeUserFacingError(err, locale, translate(locale, "toast.skillToggleFailedDefault"));
      return { ok: false, error: message };
    }
  });

  ipcMain.handle(
    "hub:set-all-skills",
    (_evt, enabled: boolean, scope?: "global" | "project", keys?: string[]) => {
      if (!hub) return { ok: false, error: "Service not ready" };
      try {
        const normalizedScope = scope === "global" || scope === "project" ? scope : undefined;
        hub.skillStore.setAllSkills(Boolean(enabled), normalizedScope, keys);
        hub.emit("state-changed");
        return { ok: true, snapshot: hub.getSnapshot(false) };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    }
  );

  ipcMain.handle("hub:add-skill-root", (_evt, dirPath: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      hub.skillStore.addExtraSkillRoot(dirPath);
      hub.emit("state-changed");
      return { ok: true, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("hub:remove-skill-root", (_evt, dirPath: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      hub.skillStore.removeExtraSkillRoot(dirPath);
      hub.emit("state-changed");
      return { ok: true, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("hub:read-skill-preview", (_evt, key: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const preview = hub.skillStore.readSkillPreview(key);
      return { ok: true, preview };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle(
    "hub:set-skill-model-invocable",
    (_evt, key: string, value: boolean | null) => {
      if (!hub) return { ok: false, error: "Service not ready" };
      if (value !== null && typeof value !== "boolean") {
        return { ok: false, error: "无效的模型主动调用属性取值" };
      }
      try {
        hub.skillStore.setSkillModelInvocable(key, value);
        hub.emit("state-changed");
        return { ok: true, snapshot: hub.getSnapshot(false) };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    }
  );

  ipcMain.handle("hub:read-skill-full-text", (_evt, key: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const fullText = hub.skillStore.readSkillFullText(key);
      return { ok: true, fullText };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("hub:update-global-prompt", (_evt, prompt: string, enabled: boolean) => {
    if (!hub) return null;
    hub.projectStore.setGlobalPrompt(prompt, enabled);
    hub.emit("state-changed");
    return hub.getSnapshot(false);
  });

  ipcMain.handle("hub:add-prompt-module", (_evt, input: PromptModuleInput) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const module = hub.projectStore.addPromptModule(input);
      hub.emit("state-changed");
      return { ok: true, module, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      return { ok: false, error: (err as Error).message, snapshot: hub.getSnapshot(false) };
    }
  });

  ipcMain.handle("hub:update-prompt-module", (_evt, id: string, patch: PromptModulePatch) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const module = hub.projectStore.updatePromptModule(id, patch);
      if (!module) {
        return { ok: false, error: "未找到该规范模块", snapshot: hub.getSnapshot(false) };
      }
      hub.emit("state-changed");
      return { ok: true, module, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      return { ok: false, error: (err as Error).message, snapshot: hub.getSnapshot(false) };
    }
  });

  ipcMain.handle("hub:delete-prompt-module", (_evt, id: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    const removed = hub.projectStore.deletePromptModule(id);
    if (removed) hub.emit("state-changed");
    return {
      ok: removed,
      ...(removed ? {} : { error: "旧全局/项目提示词模块不可删除（可停用），或模块已不存在" }),
      snapshot: hub.getSnapshot(false),
    };
  });

  ipcMain.handle("hub:move-prompt-module", (_evt, id: string, direction: "up" | "down") => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const moved = hub.projectStore.movePromptModule(id, direction);
      if (moved) hub.emit("state-changed");
      return { ok: moved, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      return { ok: false, error: (err as Error).message, snapshot: hub.getSnapshot(false) };
    }
  });

  ipcMain.handle("hub:pick-markdown-file", async () => {
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const opts: Electron.OpenDialogOptions = {
      title: "选择要导入或引用的本机 Markdown 规范文件",
      properties: ["openFile"],
      filters: [{ name: "Markdown 规范文件", extensions: ["md", "markdown"] }],
    };
    const res = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle("hub:preview-prompt-source-file", (_evt, filePath: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      return { ok: true, preview: hub.projectStore.previewExternalSourceFile(filePath) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("hub:import-prompt-source", (_evt, input: ImportPromptModuleSourceInput) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const module = hub.projectStore.importPromptModuleFromFile(input);
      hub.emit("state-changed");
      return { ok: true, module, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      return { ok: false, error: (err as Error).message, snapshot: hub.getSnapshot(false) };
    }
  });

  ipcMain.handle("hub:inspect-prompt-module-source", (_evt, id: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const inspection: ModuleSourceInspection = hub.projectStore.inspectPromptModuleSource(id);
      return { ok: true, inspection };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle(
    "hub:confirm-prompt-module-source",
    (_evt, id: string, input: { expectedCandidateHash: string; expectedCandidateRealPath: string }) => {
      if (!hub) return { ok: false, error: "Service not ready" };
      try {
        const module = hub.projectStore.confirmPromptModuleSourceUpdate(id, input);
        hub.emit("state-changed");
        return { ok: true, module, snapshot: hub.getSnapshot(false) };
      } catch (err) {
        return { ok: false, error: (err as Error).message, snapshot: hub.getSnapshot(false) };
      }
    }
  );

  ipcMain.handle("hub:reject-prompt-module-source", (_evt, id: string, rejectedHash?: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const module = hub.projectStore.rejectPromptModuleSourceUpdate(id, rejectedHash);
      hub.emit("state-changed");
      return { ok: true, module, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      return { ok: false, error: (err as Error).message, snapshot: hub.getSnapshot(false) };
    }
  });

  ipcMain.handle(
    "hub:preview-module-section-change",
    (_evt, id: string, selectors: SectionSelector[] | null) => {
      if (!hub) return { ok: false, error: "Service not ready" };
      try {
        return { ok: true, preview: hub.projectStore.previewPromptModuleSectionChange(id, selectors) };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    }
  );

  ipcMain.handle(
    "hub:apply-module-section-change",
    (_evt, id: string, input: ApplySectionSelectionInput) => {
      if (!hub) return { ok: false, error: "Service not ready" };
      try {
        const module = hub.projectStore.applyPromptModuleSectionChange(id, input);
        hub.emit("state-changed");
        return { ok: true, module, snapshot: hub.getSnapshot(false) };
      } catch (err) {
        return { ok: false, error: (err as Error).message, snapshot: hub.getSnapshot(false) };
      }
    }
  );

  ipcMain.handle("hub:set-management-enabled", async (_evt, enabled: boolean) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      await hub.setManagementEnabled(Boolean(enabled));
      return { ok: true, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      return { ok: false, error: (err as Error).message, snapshot: hub.getSnapshot(false) };
    }
  });

  ipcMain.handle("hub:create-management-token", (_evt, input: CreateManagementTokenInput) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const created = hub.createManagementToken(input);
      return {
        ok: true,
        token: created.token,
        summary: created.summary,
        snapshot: hub.getSnapshot(false),
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message, snapshot: hub.getSnapshot(false) };
    }
  });

  ipcMain.handle("hub:revoke-management-token", (_evt, tokenId: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    const summary = hub.revokeManagementToken(tokenId);
    return {
      ok: Boolean(summary),
      ...(summary ? {} : { error: "未找到该管理令牌" }),
      snapshot: hub.getSnapshot(false),
    };
  });

  ipcMain.handle("hub:revoke-all-management-tokens", () => {
    if (!hub) return { ok: false, error: "Service not ready" };
    const count = hub.revokeAllManagementTokens();
    return { ok: true, count, snapshot: hub.getSnapshot(false) };
  });

  ipcMain.handle("hub:reject-prompt-draft", (_evt, draftId: string, note?: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const draft = hub.rejectPromptDraftOnDesktop(draftId, {
        ...(typeof note === "string" && note.trim() ? { note } : {}),
      });
      return { ok: true, draft, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      return { ok: false, error: (err as Error).message, snapshot: hub.getSnapshot(false) };
    }
  });

  ipcMain.handle("hub:delete-prompt-draft", (_evt, draftId: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    const removed = hub.deletePromptDraftOnDesktop(draftId);
    return { ok: removed, snapshot: hub.getSnapshot(false) };
  });

  // 批准发布、重新比对基线、版本详情与回滚只在本机桌面主进程 IPC 提供；
  // 操作者固定注入「桌面维护者」，绝不接受管理令牌身份或管理 HTTP 请求调用。
  ipcMain.handle(
    "hub:approve-prompt-draft",
    (_evt, draftId: string, options?: { note?: string; expectedCurrentRevision?: number | null }) => {
      if (!hub) return { ok: false, error: "Service not ready" };
      const res = hub.approvePromptDraftOnDesktop(String(draftId ?? ""), {
        note: typeof options?.note === "string" ? options.note : undefined,
        expectedCurrentRevision:
          typeof options?.expectedCurrentRevision === "number"
            ? options.expectedCurrentRevision
            : options?.expectedCurrentRevision === null
              ? null
              : undefined,
        actorLabel: "桌面维护者",
      });
      return { ...res, snapshot: hub.getSnapshot(false) };
    }
  );

  ipcMain.handle(
    "hub:rebase-prompt-draft",
    (_evt, draftId: string, options?: { expectedCurrentRevision?: number | null }) => {
      if (!hub) return { ok: false, error: "Service not ready" };
      const res = hub.rebasePromptDraftOnDesktop(String(draftId ?? ""), {
        expectedCurrentRevision:
          typeof options?.expectedCurrentRevision === "number"
            ? options.expectedCurrentRevision
            : options?.expectedCurrentRevision === null
              ? null
              : undefined,
      });
      return { ...res, snapshot: hub.getSnapshot(false) };
    }
  );

  ipcMain.handle("hub:preview-prompt-draft-rebase", (_evt, draftId: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    return hub.previewPromptDraftRebaseOnDesktop(String(draftId ?? ""));
  });

  ipcMain.handle("hub:rollback-prompt-version", (_evt, versionId: string, reason?: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    const res = hub.rollbackPromptVersionOnDesktop(String(versionId ?? ""), {
      reason: typeof reason === "string" ? reason : undefined,
      actorLabel: "桌面维护者",
    });
    return { ...res, snapshot: hub.getSnapshot(false) };
  });

  ipcMain.handle("hub:get-prompt-version-detail", (_evt, versionId: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    return hub.getPromptVersionDetail(String(versionId ?? ""));
  });

  ipcMain.handle("hub:update-custom-redlines", (_evt, patterns: string[]) => {
    if (!hub) return null;
    hub.projectStore.setCustomRedlines(patterns);
    hub.emit("state-changed");
    return hub.getSnapshot(false);
  });

  ipcMain.handle("hub:clear-approvals", () => {
    if (!hub) return null;
    // 语义收敛为「清空所有普通目录授权」：保留全部正式项目及项目提示词。
    hub.projectStore.clearAllDirectoryGrants();
    hub.mcpBridge.clearSessionGrants();
    hub.emit("state-changed");
    return hub.getSnapshot(false);
  });

  ipcMain.handle("hub:desktop-control-probe", () => {
    if (process.platform !== "win32") return "unsupported";
    return new Promise<"available" | "unavailable">((resolve) => {
      execFile(DESKTOP_CONTROL_PRESET.command, ["--version"], {
        windowsHide: true,
        timeout: 3000,
        maxBuffer: 4096,
      }, (error) => resolve(error ? "unavailable" : "available"));
    });
  });

  ipcMain.handle("hub:desktop-observation-set", (_evt, serverId: unknown, pairingId: unknown, enabled: unknown) =>
    typeof serverId === "string" && typeof pairingId === "string" && typeof enabled === "boolean" &&
    (hub?.setDesktopObservation(serverId, pairingId, enabled) ?? false)
  );

  ipcMain.handle("hub:desktop-control-revoke", (_evt, grantId: unknown) =>
    typeof grantId === "string" && (hub?.revokeDesktopGrant(grantId) ?? false)
  );

  ipcMain.handle("hub:mcp-bridge-add", (_evt, input: McpBridgeServerInput) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const server = hub.mcpBridge.addServer(input);
      hub.emit("state-changed");
      const snapshot = hub.getSnapshot(false);
      return { ok: true, server: snapshot.mcpBridges.servers.find((item) => item.id === server.id), snapshot };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("hub:mcp-bridge-update", async (_evt, id: string, patch: McpBridgeServerPatch) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const server = await hub.mcpBridge.updateServer(id, patch);
      hub.emit("state-changed");
      const snapshot = hub.getSnapshot(false);
      return { ok: true, server: snapshot.mcpBridges.servers.find((item) => item.id === server.id), snapshot };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("hub:mcp-bridge-remove", async (_evt, id: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      await hub.mcpBridge.removeServer(id);
      hub.emit("state-changed");
      return { ok: true, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("hub:mcp-bridge-toggle", async (_evt, id: string, enabled: boolean) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      await hub.mcpBridge.setServerEnabled(id, Boolean(enabled));
      hub.emit("state-changed");
      return { ok: true, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("hub:mcp-bridge-reconnect", async (_evt, id: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      await hub.mcpBridge.reconnectServer(id);
      hub.emit("state-changed");
      return { ok: true, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      hub.emit("state-changed");
      return { ok: false, error: (err as Error).message, snapshot: hub.getSnapshot(false) };
    }
  });

  ipcMain.handle("hub:mcp-bridge-test", async (_evt, id: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const result = await hub.mcpBridge.testServerConnection(id);
      hub.emit("state-changed");
      return { ok: result.ok, result, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("hub:copy-reviewed-scan", (_evt, request: BridgePlanRequest, key: string) => {
    if (!hub) return false;
    try {
      if (request.scanRoot && !hub.projectStore.listProjectsWithStatus().some(p => p.rootPath === request.scanRoot)) return false;
      clipboard.writeText(exportReviewedScan(hub.mcpBridge, request, key));
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle("hub:mcp-bridge-plan", (_evt, request: BridgePlanRequest) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const roots = hub.projectStore.listProjectsWithStatus().map((project) => project.rootPath);
      return planBridgeImport(hub.mcpBridge, request, roots);
    } catch {
      return { ok: false, error: "导入计划处理失败" };
    }
  });

  ipcMain.handle("hub:mcp-bridge-import-json", (_evt, rawText: string, scope?: McpBridgeScope) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const result = hub.mcpBridge.importFromJson(String(rawText ?? ""), { scope });
      hub.emit("state-changed");
      return bridgeImportResponse(hub, result);
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("hub:mcp-bridge-discover-local", (_evt, projectRoot?: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const root = typeof projectRoot === "string" && projectRoot.trim() ? projectRoot.trim() : undefined;
      const result = hub.mcpBridge.discoverLocalAgentMcps(root ? { projectRoot: root } : undefined);
      return { ok: true, ...result };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("hub:mcp-bridge-entry-json", (_evt, sourcePath: string, id: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const json = hub.mcpBridge.getDiscoveredEntryJson(String(sourcePath ?? ""), String(id ?? ""), {
        masked: true,
      });
      return { ok: true, json };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("hub:mcp-bridge-copy-entry", (_evt, sourcePath: string, id: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const json = hub.mcpBridge.getDiscoveredEntryJson(String(sourcePath ?? ""), String(id ?? ""), {
        masked: false,
      });
      clipboard.writeText(json);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("hub:mcp-bridge-copy-server", (_evt, id: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const json = hub.mcpBridge.buildServerConfigJson(String(id ?? ""), { masked: false });
      clipboard.writeText(json);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("hub:mcp-bridge-batch-toggle", async (_evt, ids: string[], enabled: boolean) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    try {
      const list = Array.isArray(ids) ? ids.map((item) => String(item)) : [];
      const result = await hub.mcpBridge.setServersEnabled(list, Boolean(enabled));
      hub.emit("state-changed");
      return { ok: true, ...result, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle(
    "hub:mcp-bridge-import-discovered",
    (_evt, entries: DiscoveredMcpBridgeServer[]) => {
      if (!hub) return { ok: false, error: "Service not ready" };
      try {
        const list = Array.isArray(entries) ? entries : [];
        const result = hub.mcpBridge.importDiscovered(list);
        hub.emit("state-changed");
        return bridgeImportResponse(hub, result);
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    }
  );

  ipcMain.handle("hub:mcp-bridge-clear-session-grants", () => {
    if (!hub) return { ok: false, error: "Service not ready" };
    hub.mcpBridge.clearSessionGrants();
    hub.emit("state-changed");
    return { ok: true, snapshot: hub.getSnapshot(false) };
  });

  ipcMain.handle(
    "hub:mcp-bridge-revoke-session-grant",
    (_evt, serverId: string, toolName: string, ownerKey: string) => {
      if (!hub) return { ok: false, error: "Service not ready" };
      if (
        typeof serverId !== "string" ||
        typeof toolName !== "string" ||
        typeof ownerKey !== "string"
      ) {
        return { ok: false, error: "无效的桥接会话放行参数", snapshot: hub.getSnapshot(false) };
      }
      const removed = hub.mcpBridge.revokeToolSessionGrant(serverId, toolName, ownerKey);
      if (!removed) {
        return { ok: false, error: "桥接会话放行不存在或已失效", snapshot: hub.getSnapshot(false) };
      }
      hub.emit("state-changed");
      return { ok: true, snapshot: hub.getSnapshot(false) };
    }
  );

  ipcMain.handle("hub:revoke-auth-token", (_evt, tokenId: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    const removed = typeof tokenId === "string" ? hub.revokeAuthTokenById(tokenId) : null;
    if (!removed) {
      return { ok: false, error: "令牌不存在或已到期", snapshot: hub.getSnapshot(false) };
    }
    return { ok: true, tokenType: removed.tokenType, snapshot: hub.getSnapshot(false) };
  });

  ipcMain.handle("hub:revoke-auth-connection", (_evt, connectionId: string) => {
    if (!hub) return { ok: false, error: "Service not ready" };
    const removed = typeof connectionId === "string" ? hub.revokeAuthConnection(connectionId) : null;
    if (!removed) {
      return { ok: false, error: "连接不存在或已被撤销", snapshot: hub.getSnapshot(false) };
    }
    return {
      ok: true,
      clientId: removed.clientId,
      accessTokens: removed.accessTokens,
      refreshTokens: removed.refreshTokens,
      snapshot: hub.getSnapshot(false),
    };
  });

  ipcMain.handle("hub:revoke-all-tokens", () => {
    if (!hub) return null;
    hub.revokeAllTokens();
    return hub.getSnapshot(false);
  });

  ipcMain.handle("hub:copy-text", (_evt, text: string) => {
    clipboard.writeText(text);
    return true;
  });

  ipcMain.handle("hub:read-clipboard", () => {
    return clipboard.readText();
  });

  ipcMain.handle("hub:open-external", async (_evt, rawUrl: string) => {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "https:") return false;
      await shell.openExternal(parsed.toString());
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle("hub:open-state-dir", async () => {
    if (!hub) return false;
    const err = await shell.openPath(hub.stateDir);
    return err === "";
  });

  ipcMain.handle("hub:test-approval-popup", async (_evt, rawScenario?: unknown) => {
    if (!hub || !electronPrompter) return { decision: "deny", scenario: "read" };
    const cfg = hub.configStore.get();
    const locale = currentResolvedLocale();
    const scenario = normalizeApprovalPreviewScenario(rawScenario);
    const request = buildApprovalPreviewRequest(scenario, {
      locale,
      timeoutSeconds: cfg.approvalTimeoutSeconds,
      writeGrantMinutes: cfg.writeGrantMinutes,
      sampleRootPath: path.join(hub.stateDir, "example-workspace"),
    });
    const decision = await electronPrompter.askPreview(request);
    return { decision, scenario };
  });

  ipcMain.handle("hub:hide-main", () => {
    mainWindow?.hide();
    return true;
  });

  ipcMain.handle("hub:gemini-quota-save-cookie", async (_evt, rawInput: string) => {
    if (!hub?.quota) return { ok: false, error: "Service not ready" };
    try {
      await hub.quota.saveCookie(String(rawInput ?? ""));
      return { ok: true, snapshot: hub.getSnapshot(false) };
    } catch (err) {
      return {
        ok: false,
        error: (err as Error).message,
        errorCode: err instanceof GeminiQuotaError ? err.code : null,
        errorDetail: err instanceof GeminiQuotaError ? err.detail : null,
        snapshot: hub.getSnapshot(false),
      };
    }
  });

  ipcMain.handle("hub:gemini-quota-refresh", async () => {
    if (!hub?.quota) return null;
    await hub.quota.refresh();
    return hub.getSnapshot(false);
  });

  ipcMain.handle("hub:gemini-quota-logout", async () => {
    if (!hub?.quota) return null;
    await hub.quota.logout();
    return hub.getSnapshot(false);
  });

  ipcMain.handle("approval:resize", (_evt, requestId: unknown, height: unknown) => {
    if (typeof requestId !== "string" || typeof height !== "number" || !Number.isFinite(height)) {
      return false;
    }
    const pending = pendingApprovals.get(requestId);
    if (!pending?.applyResize) return false;
    pending.applyResize(height);
    return true;
  });

  ipcMain.handle("approval:decision", (_evt, requestId: unknown, decision: unknown) => {
    if (typeof requestId !== "string") return false;
    const pending = pendingApprovals.get(requestId);
    if (!pending) return false;
    // Ignore unknown decisions or buttons this prompt never offered, leaving the prompt open.
    if (typeof decision !== "string" || !pending.allowedDecisions.has(decision as ApprovalDecision)) {
      return false;
    }
    if (pending.timer) clearTimeout(pending.timer);
    pendingApprovals.delete(requestId);
    pending.resolve(decision as ApprovalDecision);
    return true;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showMainWindow();
  });

  app.whenReady().then(async () => {
    const rawPort = process.env.PORT ? Number(process.env.PORT) : undefined;
    const port = rawPort !== undefined && Number.isFinite(rawPort) && rawPort >= 0 ? rawPort : undefined;

    electronPrompter = new ElectronPopupPrompter();
    const quotaAdapter = new ElectronGeminiQuotaAdapter(resolveStateDir());
    hub = new HubService({
      port,
      systemLocale: app.getLocale(),
      prompter: electronPrompter,
      quotaAdapter,
      desktopImageDecoder: buffer => nativeImage.createFromBuffer(buffer),
      desktopWindowInspector: process.platform === "win32" ? createDesktopWindowInspector(() =>
        isPrompting || Boolean(approvalWindow && !approvalWindow.isDestroyed() && approvalWindow.isVisible())
      ) : undefined,
    });

    disposeCapsule = attachDesktopCapsule(hub);
    await hub.start();

    hub.on("state-changed", () => {
      refreshTray();
      refreshWindowChrome();
      pushSnapshotToMain(false);
    });
    hub.on("activity", (entry) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("hub:activity", entry);
      }
    });

    // Prewarm the interpreter probe so the first context request does not wait on PowerShell.
    void hub.probeRuntimeEnvironment().catch(() => undefined);
    void hub.probeToolchain().catch(() => undefined);
    registerIpcHandlers();
    approvalWindow = createPrewarmedApprovalWindow();
    mainWindow = createMainWindow();

    tray = new Tray(createTrayIcon("running"));
    tray.on("click", () => showMainWindow());
    refreshTray();
    refreshWindowChrome();

    if (bootDebugMode) {
      try {
        inspector.open(DEBUG_INSPECT_PORT);
      } catch {
        // 主进程调试端口被占用时跳过 9229，仅影响主进程调试，不影响应用运行。
      }
      void probeDebugCdp();
    }
  });

  let quitCleanupStarted = false;
  let quitCleanupFinished = false;
  app.on("before-quit", (evt) => {
    disposeCapsule?.();
    disposeCapsule = undefined;
    isQuitting = true;
    flushWindowState?.();
    if (!hub || quitCleanupFinished) return;
    evt.preventDefault();
    if (quitCleanupStarted) return;
    quitCleanupStarted = true;
    const activeHub = hub;
    // Bound shutdown wait so lingering stdio children or SSE streams never hang app exit.
    void Promise.race([
      activeHub.close(),
      new Promise<void>((resolve) => setTimeout(resolve, 3000)),
    ]).finally(() => {
      quitCleanupFinished = true;
      app.exit(0);
    });
  });

  app.on("window-all-closed", () => {
    // Keep background service & tray alive even if windows are closed.
  });
}
