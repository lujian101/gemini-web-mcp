import express, { type NextFunction, type Request, type Response } from "express";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import os from "node:os";
import {
  SERVICE_NAME,
  detectTailscaleHostname,
  getTailscaleFunnelStatus,
  inspectTailscaleEnvironment,
  isLoopbackHost,
  probePublicHealth,
  resolveStateDir,
  setTailscaleFunnel443,
  type PublicProbeResult,
  type TailscaleDiagnostics,
  type TailscaleFunnelToggleResult,
} from "../config.js";
import {
  AuthStore,
  PairingManager,
  safeEqual,
  type AuthConnectionsSnapshot,
  type AuthStoreOptions,
  type RevokedConnectionSummary,
  type RevokedTokenSummary,
} from "../auth/store.js";
import { bearerAuth, createOAuthRouter, type AuthorizedRequest } from "../auth/oauth.js";
import { WindowsPopupPrompter, type ApprovalPrompter } from "../approval/popup.js";
import { ProjectStore, type ActivityEntry } from "./projects.js";
import { SkillStore, type SkillSnapshot } from "./skills.js";
import { UserConfigStore, type UserConfig, type UserConfigPatch } from "./user-config.js";
import {
  McpBridgeManager,
  type McpBridgeManagerOptions,
  type McpBridgeSnapshot,
} from "./mcp-bridge.js";
import { createHubMcpServer, createMcpHttpHandler } from "./mcp-server.js";
import type { DesktopPermissionsView, DesktopWindowInspector } from "./desktop-control.js";
import {
  buildMcpServerCard,
  getAppFaviconIco,
  getAppIcon128Png,
  getAppIconPng,
  renderRootMetadataHtml,
} from "./app-icon.js";
import {
  GeminiQuotaService,
  type GeminiQuotaAdapter,
  type GeminiQuotaSnapshot,
} from "./gemini-quota.js";
import {
  createUnprobedRuntimeEnvironmentSnapshot,
  sharedRuntimeEnvironmentProbe,
  type RuntimeEnvironmentProvider,
  type RuntimeEnvironmentSnapshot,
} from "./runtime-environment.js";
import {
  createFailedToolchainSnapshot,
  createUnprobedToolchainSnapshot,
  filterToolchainSnapshot,
  sharedToolchainProbe,
  type ToolchainProvider,
  type ToolchainSnapshot,
  type ToolchainToolId,
} from "./toolchain.js";
import {
  buildContextPreview,
  type ContextPreviewResult,
  type ContextPreviewTarget,
} from "./context-preview.js";
import {
  LocalManagementAuthStore,
  type CreateManagementTokenInput,
  type ManagementTokenSummary,
} from "./local-management-auth.js";
import { ManagementQueryService, redactManagementText } from "./management-query.js";
import {
  closeHttpServer,
  createManagementExpressApp,
  startManagementHttpServer,
} from "./management-server.js";
import {
  PromptDraftService,
  type PromptDraftRebasePreviewResult,
  type PromptDraftRebaseResult,
  type PromptDraftView,
} from "./prompt-drafts.js";
import {
  PromptVersionStore,
  sanitizeDesktopActorLabel,
  sha256TextHex,
  type PromptVersionRecord,
  type PromptVersionSummary,
} from "./prompt-versions.js";
import {
  validatePromptModuleContent,
  validatePromptModuleMaxChars,
  validatePromptModuleOrder,
  validatePromptModuleTitle,
  type PromptModule,
} from "./prompt-modules.js";
import { diffLines, type TextDiffResult } from "./text-diff.js";
import { translate, detectSystemLocale, resolveLocale, type ResolvedLocale } from "./i18n.js";

export interface HubServiceOptions {
  host?: string;
  port?: number;
  stateDir?: string;
  configPath?: string;
  publicBaseUrl?: string | null;
  pairingTtlMs?: number;
  prompter?: ApprovalPrompter;
  desktopImageDecoder?: import("./desktop-images.js").DesktopImageDecoder;
  desktopWindowInspector?: DesktopWindowInspector;
  desktopControlNow?: () => number;
  /** Optional Gemini Web quota adapter (Electron provides the embedded-session adapter). */
  quotaAdapter?: GeminiQuotaAdapter;
  /** Optional override for tests to isolate global skill scanning from the real home directory. */
  defaultGlobalRoot?: string;
  /** Optional discovery directory overrides so tests never read real user Agent configs. */
  mcpBridgeOptions?: Pick<McpBridgeManagerOptions, "discoveryHomeDir" | "discoveryAppDataDir">;
  /** Optional runtime environment probe override for tests. */
  runtimeEnvironment?: RuntimeEnvironmentProvider;
  /** Optional development toolchain probe override for tests. */
  toolchainProbe?: ToolchainProvider;
  /** Optional auth token lifetime overrides for tests. */
  authStoreOptions?: Pick<AuthStoreOptions, "accessTokenTtlMs" | "refreshTokenTtlMs" | "authCodeTtlMs">;
  /** 本机管理令牌时钟注入（供隔离到期测试），默认 Date.now。 */
  managementNow?: () => number;
  /** 本机管理监听端口覆盖（测试可传 0 取随机回环端口）。 */
  managementPort?: number;
  /** 系统语言覆盖（测试可固定“跟随系统”解析结果）；默认读取运行环境 Intl 语言。 */
  systemLocale?: string;
  log?: (event: string, meta?: Record<string, unknown>) => void;
}

export interface ManagementStatusSnapshot {
  enabled: boolean;
  configuredPort: number;
  listening: boolean;
  activePort: number | null;
  loopbackHost: "127.0.0.1";
  tokens: ManagementTokenSummary[];
}

export type PublishPromptDraftResult =
  | {
      ok: true;
      draft: PromptDraftView;
      version: PromptVersionRecord;
      module: PromptModule;
    }
  | { ok: false; code: string; error: string };

export type RollbackPromptVersionResult =
  | {
      ok: true;
      module: PromptModule;
      version: PromptVersionRecord;
      keptDisabled: boolean;
      message: string;
    }
  | { ok: false; code: string; error: string };

export type PromptVersionDetailResult =
  | {
      ok: true;
      version: PromptVersionRecord;
      /** 该版本记录的正文变化（contentBefore → contentAfter）。 */
      diff: TextDiffResult;
      currentModuleExists: boolean;
      /** 若现在回滚到该版本，对当前生效正文产生的差异（当前正文 → 该版本 contentAfter）。 */
      rollbackDiff: TextDiffResult | null;
      /** 若现在回滚，模块是否因当前已停用而保持停用。 */
      keptDisabledIfRollback: boolean;
    }
  | { ok: false; code: string; error: string };

export interface HubSnapshot {
  /** 本次快照生成时刻（毫秒时间戳），供纯映射模块作为统一观测基准而不自行读取系统时钟。 */
  generatedAt?: number;
  /** 最近一次在本进程内发起的公网 /health 探测结果（只存内存、不落盘；应用重启后回到未探测 null）。 */
  lastPublicProbe?: (PublicProbeResult & { observedAt: number }) | null;
  device: string;
  host: string;
  port: number;
  stateDir: string;
  configPath: string;
  config: UserConfig;
  /** 当前生效的界面语言（已按语言偏好与系统语言解析）。 */
  resolvedLocale: ResolvedLocale;
  publicBaseUrl: string | null;
  mcpUrl: string;
  paused: boolean;
  pairingActive: boolean;
  activePairing: { code: string; expiresAt: number } | null;
  tokenCount: number;
  refreshTokenCount: number;
  clientCount: number;
  authConnections: AuthConnectionsSnapshot;
  funnel: { available: boolean; funnelOn443: boolean; publicUrl: string | null };
  tailscale: TailscaleDiagnostics | null;
  globalPrompt: { prompt: string; enabled: boolean };
  promptModules: ReturnType<ProjectStore["listPromptModules"]>;
  /** 文件来源模块的轻量健康状态（仅元数据与链接身份核对，不读取源正文）。 */
  promptModuleSourceHealth: Record<string, import("./prompt-source-files.js").PromptModuleSourceHealth>;
  customRedlines: string[];
  projects: ReturnType<ProjectStore["listProjectsWithStatus"]>;
  directoryGrants: ReturnType<ProjectStore["listDirectoryGrantsWithStatus"]>;
  /** ask 项目根的配对会话读取放行明细，与普通目录会话授权分开呈现。 */
  projectSessionReadGrants: ReturnType<ProjectStore["listProjectSessionReadGrants"]>;
  sessionProjectReadGrantCount: number;
  /** 全部限时写入授权明细（按锚定目录与配对区分，含没有授权目录可锚定的普通路径）。 */
  timedWriteGrants: ReturnType<ProjectStore["listTimedWriteGrants"]>;
  skills: SkillSnapshot;
  mcpBridges: McpBridgeSnapshot;
  desktopPermissions: DesktopPermissionsView;
  activities: ActivityEntry[];
  quota: GeminiQuotaSnapshot | null;
  runtimeEnvironment: RuntimeEnvironmentSnapshot | null;
  toolchain: ToolchainSnapshot | null;
  management: ManagementStatusSnapshot;
  /** 桌面全部规范草稿（含过期状态计算）；管理入口只能看到自己提议的草稿。 */
  promptDrafts: PromptDraftView[];
  /** 规范发布/回滚版本历史轻量摘要（不含整段正文快照；详情经 getPromptVersionDetail 按需读取）。 */
  promptVersionSummaries: PromptVersionSummary[];
}

function defaultLog(event: string, meta?: Record<string, unknown>): void {
  const ts = new Date().toISOString();
  const extra = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";
  console.log(`[${ts}] ${event}${extra}`);
}

export class HubService extends EventEmitter {
  public readonly host: string;
  public readonly stateDir: string;
  public readonly adminToken: string;
  public readonly configStore: UserConfigStore;
  public readonly authStore: AuthStore;
  public readonly pairing: PairingManager;
  public readonly projectStore: ProjectStore;
  public readonly skillStore: SkillStore;
  public readonly mcpBridge: McpBridgeManager;
  public readonly managementAuthStore: LocalManagementAuthStore;
  public readonly managementQuery: ManagementQueryService;
  public readonly promptDrafts: PromptDraftService;
  public readonly promptVersions: PromptVersionStore;
  public readonly quota: GeminiQuotaService | null = null;
  public readonly app: express.Express;

  private readonly explicitPublicBaseUrl: string | null | undefined;
  private readonly systemLocale: string;
  private readonly prompter: ApprovalPrompter;
  private readonly log: (event: string, meta?: Record<string, unknown>) => void;
  private readonly runtimeEnvironmentProbe: RuntimeEnvironmentProvider;
  private runtimeEnvironmentCache: RuntimeEnvironmentSnapshot | null = null;
  /** Stable static fallback used until the first probe completes, shared by tool and preview. */
  private readonly unprobedRuntimeEnvironment: RuntimeEnvironmentSnapshot;
  private readonly toolchainProbe: ToolchainProvider;
  private toolchainCache: ToolchainSnapshot | null = null;
  private toolchainProbeSequence = 0;
  private server: Server | null = null;
  private activePort: number;
  private paused = false;
  private tokenExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastCreatedPairing: { code: string; expiresAt: number } | null = null;
  private cachedDetectedTailscaleUrl: string | null;
  private lastDiagnostics: TailscaleDiagnostics | null = null;
  /** 最近一次公网探测结果仅保存在进程内存（时效观测，跨重启保留旧值容易误导为当前连通事实，故不落盘）。 */
  private lastPublicProbe: (PublicProbeResult & { observedAt: number }) | null = null;
  /** 公网探测发起序号：并发连续点击时仅最新一次发起的探测可写入快照并推送，防止慢旧响应覆盖新结果。 */
  private publicProbeSeq = 0;
  private managementServer: Server | null = null;
  private managementActivePort: number | null = null;
  /** 进行中的管理端口绑定 Promise：并发开启共享同一单飞实例，避免重复创建 http.Server 或固定端口 EADDRINUSE 伪失败。 */
  private managementServerStarting: Promise<void> | null = null;
  /** 管理入口开关串行链：按提交顺序依次执行，单次失败经拒绝分支吞掉不污染后续排队任务。 */
  private managementToggleChain: Promise<void> = Promise.resolve();
  /** close() 发起后置 true：阻止迟到监听回写 managementServer 或在关闭过程中重新拉起管理监听。 */
  private closing = false;
  private readonly managementPortOverride: number | undefined;

  private readonly desktopImageDecoder: HubServiceOptions["desktopImageDecoder"];

  constructor(opts: HubServiceOptions = {}) {
    super();
    this.stateDir = resolveStateDir(opts.stateDir);
    this.configStore = new UserConfigStore(this.stateDir, opts.configPath);
    this.systemLocale = opts.systemLocale ?? detectSystemLocale();
    const cfg = this.configStore.get();

    this.host = opts.host ?? cfg.host;
    if (!isLoopbackHost(this.host)) {
      throw new Error("HubService must bind to loopback only (127.0.0.1 / ::1 / localhost).");
    }

    this.activePort = opts.port !== undefined ? opts.port : cfg.port;
    this.log = opts.log ?? defaultLog;
    this.authStore = new AuthStore({ stateDir: this.stateDir, ...opts.authStoreOptions });
    this.pairing = new PairingManager({
      ttlMs: opts.pairingTtlMs ?? cfg.pairingTtlMinutes * 60_000,
    });
    this.projectStore = new ProjectStore(this.stateDir);
    this.skillStore = new SkillStore({
      stateDir: this.stateDir,
      projectStore: this.projectStore,
      defaultGlobalRoot: opts.defaultGlobalRoot,
    });
    this.desktopImageDecoder = opts.desktopImageDecoder;
    this.prompter = opts.prompter ?? new WindowsPopupPrompter(undefined, () => this.getResolvedLocale());
    this.mcpBridge = new McpBridgeManager({
      stateDir: this.stateDir,
      discoveryHomeDir: opts.mcpBridgeOptions?.discoveryHomeDir,
      discoveryAppDataDir: opts.mcpBridgeOptions?.discoveryAppDataDir,
      desktopWindowInspector: opts.desktopWindowInspector,
      desktopControlNow: opts.desktopControlNow,
      log: this.log,
    });
    this.mcpBridge.on("state-changed", () => {
      this.emit("state-changed");
    });
    this.runtimeEnvironmentProbe = opts.runtimeEnvironment ?? sharedRuntimeEnvironmentProbe;
    this.runtimeEnvironmentCache = this.runtimeEnvironmentProbe.peek?.() ?? null;
    this.unprobedRuntimeEnvironment = createUnprobedRuntimeEnvironmentSnapshot();
    this.toolchainProbe = opts.toolchainProbe ?? sharedToolchainProbe;
    const initialToolchainTools = cfg.toolchainTools;
    this.toolchainCache = this.toolchainProbe.peek?.(initialToolchainTools) ?? null;
    this.managementPortOverride = opts.managementPort;
    this.managementAuthStore = new LocalManagementAuthStore({
      stateDir: this.stateDir,
      hasProject: (id) => Boolean(this.projectStore.getProject(id)),
      now: opts.managementNow,
    });
    this.managementQuery = new ManagementQueryService({
      projectStore: this.projectStore,
      getRuntimeEnvironmentSnapshot: () => this.getRuntimeEnvironmentSnapshot(),
      getRuntimeEnvironmentFields: () => this.configStore.get().runtimeEnvironmentFields,
      getToolchainSnapshot: () => this.getToolchainSnapshot({ backgroundRefresh: false }),
      getToolchainSuggestions: () => this.configStore.get().toolchainSuggestions,
      previewContext: (target) => this.previewContext(target),
      now: opts.managementNow,
    });
    this.promptDrafts = new PromptDraftService({
      stateDir: this.stateDir,
      projectStore: this.projectStore,
      getVisibleActivityEntries: (identity, ids) =>
        this.managementQuery.getVisibleActivitiesForIds(identity, ids),
      isEnabled: () => this.isManagementEnabled(),
      now: opts.managementNow,
      onChanged: () => this.emit("state-changed"),
    });
    this.promptVersions = new PromptVersionStore({
      stateDir: this.stateDir,
      now: opts.managementNow,
    });
    if (opts.quotaAdapter) {
      this.quota = new GeminiQuotaService(opts.quotaAdapter);
      this.quota.on("changed", () => this.emit("state-changed"));
    }
    this.adminToken = `gemadmin_${randomBytes(24).toString("base64url")}`;

    this.explicitPublicBaseUrl = opts.publicBaseUrl;
    this.cachedDetectedTailscaleUrl =
      opts.publicBaseUrl !== undefined ? opts.publicBaseUrl : detectTailscaleHostname();

    this.app = this.buildApp();
    this.scheduleTokenExpiryNotification();
  }

  get port(): number {
    return this.activePort;
  }

  get publicBaseUrl(): string | null {
    if (this.explicitPublicBaseUrl !== undefined) {
      return this.explicitPublicBaseUrl;
    }
    const envOverride = process.env.PUBLIC_BASE_URL?.trim();
    if (envOverride) {
      return envOverride.replace(/\/+$/, "");
    }
    const cfg = this.configStore.get();
    if (cfg.domainMode === "custom" && cfg.customPublicUrl) {
      return cfg.customPublicUrl;
    }
    return this.cachedDetectedTailscaleUrl;
  }

  isPaused(): boolean {
    return this.paused;
  }

  isManagementEnabled(): boolean {
    return this.configStore.get().managementEnabled;
  }

  /**
   * 开启或关闭本机管理入口（所有调用串行执行）：
   * 开启在 127.0.0.1 独立端口监听；关闭后所有管理请求立即返回 503。
   * 多次并发调用按提交顺序串行落定，最终状态等于最后一个调用；单次失败不影响后续排队调用。
   */
  setManagementEnabled(enabled: boolean, portOverride?: number): Promise<number> {
    if (typeof enabled !== "boolean") {
      return Promise.reject(new Error("管理入口开关必须是布尔值"));
    }
    const next = this.managementToggleChain.then(() =>
      this.applyManagementEnabled(enabled, portOverride)
    );
    this.managementToggleChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async applyManagementEnabled(enabled: boolean, portOverride?: number): Promise<number> {
    try {
      if (enabled) {
        if (this.closing) {
          throw new Error("服务正在关闭，无法开启本机管理入口");
        }
        // 先绑定监听（此时 managementEnabled 仍为 false，门禁 fail-closed 返回 503），绑定成功后再落启用配置；
        // 若绑定失败（如 EADDRINUSE），内存与 config.json 均保持 managementEnabled: false，不留半状态。
        await this.ensureManagementServerStarted(
          portOverride ?? this.managementPortOverride ?? this.configStore.get().managementPort
        );
        if (this.closing) {
          throw new Error("服务正在关闭，本机管理入口未启用");
        }
        this.configStore.update({ managementEnabled: true });
      } else {
        // 停用先落 false 让门禁立即 503；保留已绑定回环监听套接字（与主服务 /mcp 暂停开关模型一致），避免端口释放/重绑抖动。
        this.configStore.update({ managementEnabled: false });
      }
      return this.managementActivePort ?? 0;
    } finally {
      // 成功或失败都只在此推送一次最终真实快照，不推送中间态。
      this.emit("state-changed");
    }
  }

  private ensureManagementServerStarted(port: number): Promise<void> {
    if (this.managementServer && this.managementServer.listening) {
      return Promise.resolve();
    }
    if (this.managementServerStarting) {
      return this.managementServerStarting;
    }
    if (this.closing) {
      return Promise.reject(new Error("服务正在关闭，无法启动本机管理监听"));
    }

    // 非空但未监听属异常关闭残留：清引用后随单飞任务一并尽力关闭，避免与新监听重叠。
    const staleServer = this.managementServer;
    if (staleServer) {
      this.managementServer = null;
      this.managementActivePort = null;
    }

    const starting = (async () => {
      if (staleServer) {
        await closeHttpServer(staleServer).catch(() => undefined);
      }
      if (this.closing) {
        throw new Error("服务正在关闭，无法启动本机管理监听");
      }
      const app = createManagementExpressApp({
        query: this.managementQuery,
        authStore: this.managementAuthStore,
        drafts: this.promptDrafts,
        isEnabled: () => this.isManagementEnabled(),
        log: this.log,
      });
      const { server, port: boundPort } = await startManagementHttpServer(app, port);
      if (this.closing) {
        // close() 在绑定完成前已发起：直接关闭新建 server，绝不赋给实例字段造成关闭后泄漏。
        await closeHttpServer(server).catch(() => undefined);
        throw new Error("服务正在关闭，本机管理监听已取消");
      }
      this.managementServer = server;
      this.managementActivePort = boundPort;
      this.log("management.http.listening", { port: boundPort, host: "127.0.0.1" });
    })();

    this.managementServerStarting = starting;
    const clearStarting = () => {
      if (this.managementServerStarting === starting) {
        this.managementServerStarting = null;
      }
    };
    // 双分支清理返回恒 fulfilled 的派生 Promise，避免 finally 派生 Promise 产生未处理拒绝。
    void starting.then(clearStarting, clearStarting);
    return starting;
  }

  createManagementToken(input: CreateManagementTokenInput): {
    token: string;
    summary: ManagementTokenSummary;
  } {
    const created = this.managementAuthStore.createToken(input);
    // 日志绝不记录明文令牌。
    this.log("management.token.created", {
      tokenId: created.summary.id,
      label: created.summary.label,
      capabilities: created.summary.capabilities,
      allowedProjectIds: created.summary.allowedProjectIds,
    });
    this.emit("state-changed");
    return created;
  }

  revokeManagementToken(tokenId: string): ManagementTokenSummary | null {
    const summary = this.managementAuthStore.revokeToken(tokenId);
    if (summary) {
      this.log("management.token.revoked", { tokenId: summary.id });
      this.emit("state-changed");
    }
    return summary;
  }

  revokeAllManagementTokens(): number {
    const count = this.managementAuthStore.revokeAllTokens();
    this.log("management.token.revoked_all", { count });
    this.emit("state-changed");
    return count;
  }

  /** 桌面拒绝草稿：只改草稿状态，绝不触碰任何生效模块正文。 */
  rejectPromptDraftOnDesktop(draftId: string, options?: { note?: string }) {
    const view = this.promptDrafts.rejectDraftOnDesktop(draftId, {
      ...options,
      actorLabel: "桌面维护者",
    });
    this.log("draft.rejected_on_desktop", { draftId: view.id });
    this.emit("state-changed");
    return view;
  }

  /** 桌面删除草稿记录：只删草稿记录，绝不触碰模块正文或目录权限。 */
  deletePromptDraftOnDesktop(draftId: string): boolean {
    const removed = this.promptDrafts.deleteDraftOnDesktop(draftId);
    if (removed) {
      this.log("draft.deleted_on_desktop", { draftId });
      this.emit("state-changed");
    }
    return removed;
  }

  /** 桌面纯读取：获取过期草稿重新比对确认区所需的当前正文、提议正文与差异预览。 */
  previewPromptDraftRebaseOnDesktop(draftId: string): PromptDraftRebasePreviewResult {
    return this.promptDrafts.previewRebaseOnDesktop(draftId);
  }

  /** 桌面重新比对并更新草稿基线：只写草稿记录，绝不修改生效模块正文或权限。 */
  rebasePromptDraftOnDesktop(
    draftId: string,
    options?: { expectedCurrentRevision?: number | null; note?: string }
  ): PromptDraftRebaseResult {
    const res = this.promptDrafts.rebaseDraftOnDesktop(draftId, {
      ...(options?.expectedCurrentRevision !== undefined
        ? { expectedCurrentRevision: options.expectedCurrentRevision }
        : {}),
      ...(options?.note !== undefined ? { note: options.note } : {}),
      actorLabel: "桌面维护者",
    });
    if (res.ok) {
      this.log("draft.rebased_on_desktop", { draftId: res.draft.id });
    }
    return res;
  }

  /**
   * 桌面独立批准发布（仅经桌面 IPC 调用，管理 HTTP 无对应端点）。
   * 全程同步无 await 临界区：先集中完成状态/基线/范围/字段前置校验，再依次写入模块、版本历史、草稿；
   * 任一步抛错即对三份状态做同步补偿恢复（模块正文与 revision、草稿 pending、版本历史与序号），
   * 保证不出现「草稿仍 pending 但正文已被改」或「模块已改但无历史可回滚」。
   */
  approvePromptDraftOnDesktop(
    draftId: string,
    options?: {
      note?: string | null;
      expectedCurrentRevision?: number | null;
      actorLabel?: string;
    }
  ): PublishPromptDraftResult {
    const record = this.promptDrafts.getRecordById(draftId);
    if (!record) return { ok: false, code: "draft_not_found", error: "未找到该草稿" };
    if (record.status === "published") {
      return {
        ok: false,
        code: "draft_already_published",
        error: "该草稿已发布生效，不能重复发布；如需恢复历史内容请在版本历史中回滚",
      };
    }
    if (record.status !== "pending") {
      return { ok: false, code: "draft_not_pending", error: "只有待审状态的草稿可以批准发布" };
    }

    // 实时重算基线与作用范围指纹：过期草稿强制重新比对后才能批准。
    const freshness = this.promptDrafts.evaluateFreshnessFor(record);
    if (!freshness.fresh) {
      return {
        ok: false,
        code: "draft_stale",
        error:
          freshness.conflictReasons.join("；") ||
          "草稿基线已过期，请先重新比对当前差异并更新基线",
      };
    }

    if (options?.expectedCurrentRevision !== undefined && options?.expectedCurrentRevision !== null) {
      if (
        typeof options.expectedCurrentRevision !== "number" ||
        !Number.isInteger(options.expectedCurrentRevision) ||
        options.expectedCurrentRevision < 1
      ) {
        return {
          ok: false,
          code: "invalid_expected_revision",
          error: "expectedCurrentRevision 必须是正整数或省略",
        };
      }
      if (freshness.currentRevision !== options.expectedCurrentRevision) {
        return {
          ok: false,
          code: "draft_stale",
          error: `目标当前版本（${freshness.currentRevision ?? "无既有模块"}）与桌面审阅时版本（${options.expectedCurrentRevision}）不一致，请刷新核对最新差异后再批准`,
        };
      }
    }

    // 模块字段前置校验（在写任何文件前完成）。
    const p = record.resultingPreview;
    let validated: {
      title: string;
      content: string;
      enabled: boolean;
      order: number;
      maxChars: number | null;
    };
    try {
      if (typeof p.enabled !== "boolean") throw new Error("模块启停必须是布尔值");
      validated = {
        title: validatePromptModuleTitle(p.title),
        content: validatePromptModuleContent(p.content),
        enabled: p.enabled,
        order: validatePromptModuleOrder(p.order),
        maxChars: validatePromptModuleMaxChars(p.maxChars),
      };
    } catch (err) {
      return { ok: false, code: "invalid_module_fields", error: redactManagementText((err as Error).message) };
    }

    let revisionBefore: number | null = null;
    let contentBefore = "";
    if (record.target.kind === "existing_module") {
      const current = this.projectStore.getPromptModule(record.target.moduleId);
      if (!current) {
        return { ok: false, code: "module_deleted", error: "目标规范模块已被删除，不能批准发布" };
      }
      if (current.sourceKind === "file_reference") {
        return {
          ok: false,
          code: "invalid_target",
          error: "受控文件引用模块正文由获批来源快照决定，草稿不能直接覆盖其正文",
        };
      }
      if (current.scope !== p.scope || current.projectId !== p.projectId) {
        return {
          ok: false,
          code: "draft_stale",
          error: "目标模块当前作用范围与草稿锁定范围不一致，已拒绝发布",
        };
      }
      if (
        current.title === validated.title &&
        current.content === validated.content &&
        current.enabled === validated.enabled &&
        current.order === validated.order &&
        current.maxChars === validated.maxChars
      ) {
        return {
          ok: false,
          code: "no_effective_change",
          error: "提议后的模块配置与当前生效内容完全一致，没有需要发布的变更",
        };
      }
      revisionBefore = current.revision;
      contentBefore = current.content;
    } else {
      const targetScope = record.target.scope;
      const targetProjectId = record.target.projectId;
      if (targetScope !== "project" && targetScope !== "projects") {
        return { ok: false, code: "invalid_target_scope", error: "新建模块草稿作用范围不合法，不能发布" };
      }
      if (p.scope !== targetScope || p.projectId !== targetProjectId) {
        return { ok: false, code: "scope_changed", error: "新建草稿范围与锁定目标不一致，已拒绝发布" };
      }
      if (targetScope === "project" && (!targetProjectId || !this.projectStore.getProject(targetProjectId))) {
        return { ok: false, code: "project_deleted", error: "目标已登记项目已被移除，不能在其中新建模块" };
      }
      if (!validated.title.trim() || !validated.content.trim()) {
        return { ok: false, code: "invalid_module_fields", error: "新建模块标题与正文不能为空" };
      }
    }

    // 前置快照：三处落盘点（hub-state.json、prompt-versions.json、management-drafts.json）的补偿基准。
    const projectSnapshot = this.projectStore.capturePromptModulesSnapshot();
    const versionsSnapshot = this.promptVersions.captureSnapshot();
    const draftsSnapshot = this.promptDrafts.captureRecordsSnapshot();

    const actorLabel = sanitizeDesktopActorLabel(options?.actorLabel);
    const publishNote =
      typeof options?.note === "string" && options.note.trim()
        ? redactManagementText(options.note.trim()).slice(0, 500)
        : redactManagementText(record.rationale).slice(0, 500) || null;

    try {
      let module: PromptModule | undefined;
      if (record.target.kind === "existing_module") {
        // 只应用已审阅的文本与展示字段；scope/projectId/source/sourceKind/sectionSelection 保持目标当前值。
        module = this.projectStore.updatePromptModule(record.target.moduleId, {
          title: validated.title,
          content: validated.content,
          enabled: validated.enabled,
          order: validated.order,
          maxChars: validated.maxChars,
        });
        if (!module) throw new Error("目标规范模块在写入时不存在");
      } else {
        const targetScope: "project" | "projects" =
          record.target.scope === "projects" ? "projects" : "project";
        module = this.projectStore.addPromptModule({
          title: validated.title,
          scope: targetScope,
          projectId: record.target.projectId,
          content: validated.content,
          enabled: validated.enabled,
          order: validated.order,
          maxChars: validated.maxChars,
        });
      }

      const version = this.promptVersions.appendVersion({
        action: "publish",
        moduleId: module.id,
        moduleTitle: module.title,
        targetKind: record.target.kind,
        scope: module.scope,
        projectId: module.projectId,
        draftId: record.id,
        rollbackOfVersionId: null,
        actorLabel,
        note: publishNote,
        revisionBefore,
        revisionAfter: module.revision,
        contentBefore,
        contentAfter: module.content,
        contentHashBefore: sha256TextHex(contentBefore),
        contentHashAfter: sha256TextHex(module.content),
      });

      this.promptDrafts.markPublishedOnDesktop(draftId, actorLabel, {
        note: options?.note !== undefined ? publishNote : record.note,
        appliedModuleId: module.id,
        publishVersionId: version.versionId,
      });

      this.log("draft.published_on_desktop", {
        draftId: record.id,
        moduleId: module.id,
        versionId: version.versionId,
        sequence: version.sequence,
        scope: module.scope,
      });
      const draftView = this.promptDrafts.getViewById(draftId)!;
      return { ok: true, draft: draftView, version, module };
    } catch (err) {
      const compensationErrors = this.compensatePublishFailure({
        projectSnapshot,
        versionsSnapshot,
        draftsSnapshot,
      });
      const reason = redactManagementText((err as Error).message || String(err));
      const suffix =
        compensationErrors.length > 0 ? `（补偿告警：${compensationErrors.join("；")}）` : "";
      return {
        ok: false,
        code: "publish_transaction_failed",
        error: redactManagementText(
          `发布未完成，已回滚本次模块、草稿与版本写入（生效正文未变）：${reason}${suffix}`
        ),
      };
    }
  }

  private compensatePublishFailure(snapshots: {
    projectSnapshot: PromptModule[];
    versionsSnapshot: { records: PromptVersionRecord[]; nextSequence: number };
    draftsSnapshot: Map<string, import("./prompt-drafts.js").PromptDraftRecord>;
  }): string[] {
    const errors: string[] = [];
    // 三处内存与落盘同步恢复；每个独立 try 防止一处异常阻断其余补偿。
    try {
      this.promptDrafts.restoreRecordsSnapshot(snapshots.draftsSnapshot, true);
    } catch (e) {
      errors.push(redactManagementText(`草稿状态补偿写盘异常：${(e as Error).message}`));
    }
    try {
      this.promptVersions.restoreSnapshot(snapshots.versionsSnapshot);
    } catch (e) {
      errors.push(redactManagementText(`版本历史补偿写盘异常：${(e as Error).message}`));
    }
    try {
      this.projectStore.restorePromptModulesSnapshot(snapshots.projectSnapshot);
    } catch (e) {
      errors.push(redactManagementText(`模块状态补偿写盘异常：${(e as Error).message}`));
    }
    try {
      this.emit("state-changed");
    } catch {
      // 监听器异常不影响状态一致性
    }
    return errors;
  }

  /**
   * 桌面回滚历史版本正文（仅经桌面 IPC 调用）：
   * 只把指定版本记录的 contentAfter 写回当前模块 content，不恢复 enabled/scope/projectId/order/maxChars，
   * 绝不触碰目录授权、项目三级权限、临时写入许可或桥接放行；不重置已发布草稿状态；
   * 成功后在 prompt-versions.json 追加一条 action="rollback" 记录（append-only，旧发布记录原样保留）。
   */
  rollbackPromptVersionOnDesktop(
    versionId: string,
    options?: { reason?: string | null; actorLabel?: string }
  ): RollbackPromptVersionResult {
    const cleanId = typeof versionId === "string" ? versionId.trim() : "";
    if (!cleanId) return { ok: false, code: "version_not_found", error: "未提供有效的历史版本 ID" };
    const entry = this.promptVersions.getRecord(cleanId);
    if (!entry) return { ok: false, code: "version_not_found", error: "未找到指定的历史版本记录" };

    const current = this.projectStore.getPromptModule(entry.moduleId);
    if (!current) {
      return {
        ok: false,
        code: "module_deleted",
        error: "目标规范模块已被删除，回滚不会自动重建模块或扩大授权范围",
      };
    }
    if (current.sourceKind === "file_reference") {
      return {
        ok: false,
        code: "invalid_target",
        error: "该模块为受控文件引用模块，请经来源审阅恢复获批快照，版本回滚不改写引用正文",
      };
    }
    const targetContent = entry.contentAfter;
    if (sha256TextHex(targetContent) !== entry.contentHashAfter) {
      return {
        ok: false,
        code: "version_corrupted",
        error: "所选历史版本正文哈希校验不一致，已拒绝回滚",
      };
    }
    if (current.content === targetContent) {
      return {
        ok: false,
        code: "no_content_change",
        error: "模块当前正文与所选历史版本正文一致，无需回滚",
      };
    }

    const projectSnapshot = this.projectStore.capturePromptModulesSnapshot();
    const versionsSnapshot = this.promptVersions.captureSnapshot();
    const actorLabel = sanitizeDesktopActorLabel(options?.actorLabel);
    const note =
      typeof options?.reason === "string" && options.reason.trim()
        ? redactManagementText(options.reason.trim()).slice(0, 500)
        : `回滚恢复历史版本 #${entry.sequence} 的正文`;

    try {
      // 只传 content 字段：updatePromptModule 保持 enabled/scope/projectId/order/maxChars 等现状并递增 revision。
      const updated = this.projectStore.updatePromptModule(current.id, { content: targetContent });
      if (!updated) throw new Error("回滚目标模块在写入时已被删除");

      const version = this.promptVersions.appendVersion({
        action: "rollback",
        moduleId: updated.id,
        moduleTitle: updated.title,
        targetKind: entry.targetKind,
        scope: updated.scope,
        projectId: updated.projectId,
        draftId: entry.draftId,
        rollbackOfVersionId: entry.versionId,
        actorLabel,
        note,
        revisionBefore: current.revision,
        revisionAfter: updated.revision,
        contentBefore: current.content,
        contentAfter: updated.content,
        contentHashBefore: sha256TextHex(current.content),
        contentHashAfter: sha256TextHex(updated.content),
      });

      const keptDisabled = !updated.enabled;
      const message = keptDisabled
        ? "模块当前处于停用状态，正文已回滚但未自动重新启用"
        : "已恢复所选历史版本的正文内容；文件访问与写入许可保持当前状态未变";

      this.log("prompt.version.rollback", {
        moduleId: updated.id,
        sourceVersionId: entry.versionId,
        rollbackVersionId: version.versionId,
        keptDisabled,
      });
      this.emit("state-changed");
      return { ok: true, module: updated, version, keptDisabled, message };
    } catch (err) {
      const compensationErrors: string[] = [];
      try {
        this.promptVersions.restoreSnapshot(versionsSnapshot);
      } catch (e) {
        compensationErrors.push(redactManagementText(`版本历史补偿写盘异常：${(e as Error).message}`));
      }
      try {
        this.projectStore.restorePromptModulesSnapshot(projectSnapshot);
      } catch (e) {
        compensationErrors.push(redactManagementText(`模块状态补偿写盘异常：${(e as Error).message}`));
      }
      try {
        this.emit("state-changed");
      } catch {
        // ignore listener errors
      }
      const reason = redactManagementText((err as Error).message || String(err));
      const suffix =
        compensationErrors.length > 0 ? `（补偿告警：${compensationErrors.join("；")}）` : "";
      return {
        ok: false,
        code: "rollback_transaction_failed",
        error: redactManagementText(`回滚未完成，已恢复回滚前正文与版本历史：${reason}${suffix}`),
      };
    }
  }

  /** 按需读取单条版本详情与差异（供展开查看与回滚前确认，不进入常规快照正文负载）。 */
  getPromptVersionDetail(versionId: string): PromptVersionDetailResult {
    const entry = this.promptVersions.getRecord(versionId);
    if (!entry) return { ok: false, code: "version_not_found", error: "未找到指定的历史版本记录" };
    const current = this.projectStore.getPromptModule(entry.moduleId);
    const diff = diffLines(entry.contentBefore, entry.contentAfter, { contextLines: 3 });
    const rollbackDiff = current
      ? diffLines(current.content, entry.contentAfter, { contextLines: 3 })
      : null;
    return {
      ok: true,
      version: entry,
      diff,
      currentModuleExists: Boolean(current),
      rollbackDiff,
      keptDisabledIfRollback: current ? !current.enabled : false,
    };
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) this.stopDesktopControl();
    this.log(paused ? "hub.paused" : "hub.resumed");
    this.emit("state-changed");
  }

  createPairingWindow(ttlMs?: number): { code: string; expiresAt: number } {
    const minutes = this.configStore.get().pairingTtlMinutes;
    const session = this.pairing.create(ttlMs ?? minutes * 60_000);
    this.lastCreatedPairing = { code: session.code, expiresAt: session.expiresAt };
    this.log("hub.pairing.created", { expiresAt: new Date(session.expiresAt).toISOString() });
    this.emit("state-changed");
    return { code: session.code, expiresAt: session.expiresAt };
  }

  updateConfig(patch: UserConfigPatch): UserConfig {
    const updated = this.configStore.update(patch);
    this.log("hub.config.updated", {
      domainMode: updated.domainMode,
      approvalTimeoutSeconds: updated.approvalTimeoutSeconds,
      writeGrantMinutes: updated.writeGrantMinutes,
      launchAtLogin: updated.launchAtLogin,
      toolchainTools: updated.toolchainTools,
      locale: updated.locale,
    });
    this.emit("state-changed");
    return updated;
  }

  /** 当前生效界面语言：按配置偏好与系统语言解析，切换语言后立即反映新值。 */
  getResolvedLocale(): ResolvedLocale {
    return resolveLocale(this.configStore.get().locale, this.systemLocale);
  }

  refreshTailscaleDomain(): TailscaleDiagnostics {
    const diagnostics = inspectTailscaleEnvironment();
    this.lastDiagnostics = diagnostics;
    if (diagnostics.detectedPublicUrl) {
      this.cachedDetectedTailscaleUrl = diagnostics.detectedPublicUrl;
    }
    this.log("hub.tailscale.inspected", {
      cliInstalled: diagnostics.cliInstalled,
      online: diagnostics.online,
      detectedPublicUrl: diagnostics.detectedPublicUrl,
      funnelOn443: diagnostics.funnelOn443,
      issuesCount: diagnostics.issues.length,
    });
    this.emit("state-changed");
    return diagnostics;
  }

  async probePublicUrl(): Promise<PublicProbeResult & { observedAt: number }> {
    const seq = ++this.publicProbeSeq;
    // 固定本次探测使用的公网入口，避免 await 期间配置变化导致探测目标与记录来源不一致。
    const targetPublicBaseUrl = this.publicBaseUrl;
    const result = await probePublicHealth(targetPublicBaseUrl);
    const withTime = { ...result, observedAt: Date.now() };
    if (seq === this.publicProbeSeq) {
      this.lastPublicProbe = withTime;
      this.log("hub.public.probe", { ok: result.ok, url: result.url, status: result.status });
      this.emit("state-changed");
    } else {
      // 过期晚到的响应：仍把本次真实探测结果返回给当次调用者，但不覆盖快照、不推送旧状态。
      this.log("hub.public.probe_stale_ignored", { seq, latestSeq: this.publicProbeSeq, ok: result.ok, url: result.url });
    }
    return { ...withTime };
  }

  async probeRuntimeEnvironment(refresh = false): Promise<RuntimeEnvironmentSnapshot> {
    let snapshot: RuntimeEnvironmentSnapshot;
    try {
      snapshot = await this.runtimeEnvironmentProbe.getSnapshot(refresh);
    } catch {
      snapshot = createUnprobedRuntimeEnvironmentSnapshot();
    }
    this.runtimeEnvironmentCache = snapshot;
    this.log("hub.runtime-environment.probed", {
      interpreter: snapshot.interpreter.program,
      interpreterVersion: snapshot.interpreter.version,
      status: snapshot.interpreter.status,
    });
    this.emit("state-changed");
    return snapshot;
  }

  /**
   * Context requests read the latest cached probe result (the hub prewarms it on
   * startup and the desktop can refresh it). Before the first probe completes, return
   * static facts with an unknown interpreter version instead of waiting on a child process.
   */
  getRuntimeEnvironmentSnapshot(): RuntimeEnvironmentSnapshot {
    return this.runtimeEnvironmentCache ?? this.unprobedRuntimeEnvironment;
  }

  async probeToolchain(refresh = false): Promise<ToolchainSnapshot> {
    const sequence = ++this.toolchainProbeSequence;
    const selected = this.configStore.get().toolchainTools;
    let snapshot: ToolchainSnapshot;
    try {
      snapshot = await this.toolchainProbe.getSnapshot(selected, refresh);
    } catch {
      snapshot = createFailedToolchainSnapshot(selected);
    }
    const filtered = this.fitToolchainToSelection(snapshot, selected);
    if (sequence !== this.toolchainProbeSequence) {
      return this.getToolchainSnapshot() ?? filtered;
    }
    this.toolchainCache = filtered;
    this.log("hub.toolchain.probed", {
      refresh,
      tools: this.toolchainCache.tools.map((tool) => ({
        id: tool.id,
        status: tool.status,
        version: tool.version,
        observedAt: tool.observedAt,
      })),
    });
    this.emit("state-changed");
    return this.toolchainCache;
  }

  /**
   * Returns only the tools currently selected in config so a deselected tool's
   * cached result can never re-enter context responses.
   */
  getToolchainSnapshot(options: { backgroundRefresh?: boolean } = {}): ToolchainSnapshot | null {
    const selected = this.configStore.get().toolchainTools;
    if (selected.length === 0) return null;
    const fresh = this.toolchainProbe.peek?.(selected) ?? null;
    const base = fresh ?? this.toolchainCache;
    const snapshot = this.fitToolchainToSelection(base, selected);
    if (
      options.backgroundRefresh !== false &&
      snapshot.tools.some((tool) => tool.status === "unknown")
    ) {
      // Keep context responses non-blocking; stale or newly selected tools refresh in background.
      void this.probeToolchain(false).catch(() => undefined);
    }
    return snapshot;
  }

  /**
   * Desktop-only final context preview. Pure read: it never calls a tool, never issues
   * a project bridge context, never prompts and never writes activity or grants.
   */
  previewContext(target: ContextPreviewTarget): ContextPreviewResult {
    const cfg = this.configStore.get();
    return buildContextPreview(
      {
        projectStore: this.projectStore,
        skillStore: this.skillStore,
        mcpBridge: this.mcpBridge,
        runtimeEnvironment: this.getRuntimeEnvironmentSnapshot(),
        runtimeEnvironmentFields: cfg.runtimeEnvironmentFields,
        toolchain: this.getToolchainSnapshot({ backgroundRefresh: false }),
        toolchainSuggestions: cfg.toolchainSuggestions,
      },
      target,
      this.getResolvedLocale()
    );
  }

  private fitToolchainToSelection(
    snapshot: ToolchainSnapshot | null,
    selected: readonly ToolchainToolId[]
  ): ToolchainSnapshot {
    const filtered = snapshot ? filterToolchainSnapshot(snapshot, selected) : null;
    return filtered ?? createUnprobedToolchainSnapshot(selected);
  }

  getSnapshot(includeFunnelProbe = false): HubSnapshot {
    const pairingActive = this.pairing.hasActiveSession();
    if (!pairingActive) {
      this.lastCreatedPairing = null;
    }
    if (includeFunnelProbe) {
      this.lastDiagnostics = inspectTailscaleEnvironment();
      if (this.lastDiagnostics.detectedPublicUrl) {
        this.cachedDetectedTailscaleUrl = this.lastDiagnostics.detectedPublicUrl;
      }
    }
    const funnel = includeFunnelProbe
      ? getTailscaleFunnelStatus()
      : {
          available: Boolean(this.lastDiagnostics?.cliInstalled ?? this.cachedDetectedTailscaleUrl),
          funnelOn443: Boolean(this.lastDiagnostics?.funnelOn443),
          publicUrl: this.publicBaseUrl,
        };
    const localBase = `http://${this.host}:${this.activePort}`;
    const mcpUrl = `${this.publicBaseUrl ?? localBase}/mcp`;
    const authConnections = this.authStore.getConnectionsSnapshot();

    return {
      generatedAt: Date.now(),
      lastPublicProbe: this.lastPublicProbe ? { ...this.lastPublicProbe } : null,
      device: os.hostname(),
      host: this.host,
      port: this.activePort,
      stateDir: this.stateDir,
      configPath: this.configStore.getConfigPath(),
      config: this.configStore.get(),
      resolvedLocale: this.getResolvedLocale(),
      publicBaseUrl: this.publicBaseUrl,
      mcpUrl,
      paused: this.paused,
      pairingActive,
      activePairing: pairingActive ? this.lastCreatedPairing : null,
      tokenCount: authConnections.tokenCount,
      refreshTokenCount: authConnections.refreshTokenCount,
      clientCount: authConnections.clientCount,
      authConnections,
      funnel: {
        available: funnel.available,
        funnelOn443: funnel.funnelOn443,
        publicUrl: funnel.publicUrl,
      },
      tailscale: this.lastDiagnostics,
      globalPrompt: this.projectStore.getGlobalPrompt(),
      promptModules: this.projectStore.listPromptModules(),
      promptModuleSourceHealth: Object.fromEntries(
        this.projectStore
          .listPromptModules()
          .filter((m) => m.source)
          .map((m) => [m.id, this.projectStore.getPromptModuleSourceHealth(m)!])
      ),
      customRedlines: this.projectStore.getCustomRedlines(),
      projects: this.projectStore.listProjectsWithStatus(),
      directoryGrants: this.projectStore.listDirectoryGrantsWithStatus(),
      projectSessionReadGrants: this.projectStore.listProjectSessionReadGrants(),
      sessionProjectReadGrantCount: this.projectStore.getSessionProjectReadGrantCount(),
      timedWriteGrants: this.projectStore.listTimedWriteGrants(),
      skills: this.skillStore.getSnapshot(),
      mcpBridges: this.mcpBridge.getSnapshot(),
      desktopPermissions: this.getDesktopPermissions(),
      activities: this.projectStore.getActivityLog(),
      quota: this.quota?.getSnapshot() ?? null,
      runtimeEnvironment: this.runtimeEnvironmentCache,
      toolchain: this.getToolchainSnapshot(),
      management: {
        enabled: this.isManagementEnabled(),
        configuredPort: this.configStore.get().managementPort,
        listening: this.managementServer?.listening ?? false,
        activePort: this.managementActivePort,
        loopbackHost: "127.0.0.1",
        tokens: this.managementAuthStore.listSummaries(),
      },
      promptDrafts: this.promptDrafts.listDraftsForDesktop(),
      promptVersionSummaries: this.promptVersions.listSummaries(),
    };
  }

  refreshSkills(): SkillSnapshot {
    const snapshot = this.skillStore.refresh();
    this.emit("state-changed");
    return snapshot;
  }

  toggleTailscaleFunnel(enable: boolean): TailscaleFunnelToggleResult {
    const res = setTailscaleFunnel443(enable, this.activePort);
    this.lastDiagnostics = inspectTailscaleEnvironment();
    if (this.lastDiagnostics.detectedPublicUrl) {
      this.cachedDetectedTailscaleUrl = this.lastDiagnostics.detectedPublicUrl;
    }
    this.emit("state-changed");
    return res;
  }

  private announceAuthChange(): void {
    this.mcpBridge.retainDesktopPairings(this.authStore.activePairingIds());
    this.scheduleTokenExpiryNotification();
    this.emit("state-changed");
  }

  getDesktopPermissions(): DesktopPermissionsView {
    const pairings = this.authStore.activePairingIds();
    this.mcpBridge.retainDesktopPairings(pairings);
    return {
      ...this.mcpBridge.getDesktopPermissions(),
      pairings: [...pairings].map(id => ({ id, tag: id.slice(0, 8) })),
    };
  }

  setDesktopObservation(serverId: string, pairingId: string, enabled: boolean): boolean {
    if (this.paused || this.closing || !this.authStore.activePairingIds().has(pairingId)) return false;
    return this.mcpBridge.setDesktopObservation(serverId, pairingId, enabled);
  }

  revokeDesktopGrant(id: string): boolean {
    return this.mcpBridge.revokeDesktopGrant(id);
  }

  emergencyStopDesktop(): void {
    this.stopDesktopControl();
    const locale = this.getResolvedLocale();
    const entry = this.projectStore.recordActivity({
      tool: "desktop_emergency_stop", operationType: "mcp_bridge",
      target: translate(locale, "desktop.capsule.title"), waitMs: 0,
      status: "allowed", execution: "succeeded", approvalSource: "desktop_stopped",
      summary: translate(locale, "desktop.capsule.stopped"),
    });
    this.emit("activity", entry);
    this.emit("state-changed");
  }

  stopDesktopControl(): void {
    this.mcpBridge.stopDesktopControl();
  }

  /** Desktop-only single-token revocation; matches RFC 7009 single-token semantics. */
  revokeAuthTokenById(tokenId: string): RevokedTokenSummary | null {
    const removed = this.authStore.revokeTokenById(tokenId);
    if (!removed) return null;
    this.log("oauth.token.revoked", { ...removed, via: "desktop" });
    this.announceAuthChange();
    return removed;
  }

  /** Desktop-only connection revocation: all access and refresh tokens of one pairing. */
  revokeAuthConnection(connectionId: string): RevokedConnectionSummary | null {
    const removed = this.authStore.revokeConnectionById(connectionId);
    if (!removed) return null;
    this.log("oauth.connection.revoked", {
      clientId: removed.clientId,
      accessTokens: removed.accessTokens,
      refreshTokens: removed.refreshTokens,
    });
    this.announceAuthChange();
    return removed;
  }

  revokeAllTokens(): void {
    const tokenCount = this.authStore.tokenCount();
    const refreshTokenCount = this.authStore.refreshTokenCount();
    this.authStore.revokeAllTokens();
    this.log("oauth.tokens.revoked_all", { tokenCount, refreshTokenCount });
    this.announceAuthChange();
  }

  /**
   * Notifies the desktop when the earliest active token expires so the
   * connection list stays current even without any incoming request.
   */
  private scheduleTokenExpiryNotification(): void {
    if (this.tokenExpiryTimer) {
      clearTimeout(this.tokenExpiryTimer);
      this.tokenExpiryTimer = null;
    }
    const next = this.authStore.nextTokenExpiryAt();
    if (next === null) return;
    // Long-lived refresh tokens exceed Node's 32-bit timer range; wake early and reschedule.
    const delay = Math.min(Math.max(next - Date.now() + 1, 0), 2_147_483_647);
    this.tokenExpiryTimer = setTimeout(() => {
      this.tokenExpiryTimer = null;
      const expired = this.authStore.pruneExpiredTokens() > 0;
      this.mcpBridge.retainDesktopPairings(this.authStore.activePairingIds());
      this.scheduleTokenExpiryNotification();
      // The 32-bit cap can wake early; only announce when a token actually expired.
      if (expired) this.emit("state-changed");
    }, delay);
    this.tokenExpiryTimer.unref?.();
  }

  private buildApp(): express.Express {
    const app = express();
    app.set("trust proxy", true);
    app.disable("x-powered-by");

    const getBaseUrl = (req: Request): string => {
      const effective = this.publicBaseUrl;
      if (effective) return effective;
      const proto = req.protocol || "http";
      const hostHeader = req.get("host") ?? `${this.host}:${this.activePort}`;
      return `${proto}://${hostHeader}`;
    };

    app.use((req, res, next) => {
      const start = Date.now();
      res.on("finish", () => {
        if (req.path !== "/health") {
          this.log("http.request", {
            method: req.method,
            path: req.path,
            status: res.statusCode,
            ms: Date.now() - start,
          });
        }
      });
      next();
    });

    app.get("/health", (_req, res) => {
      res.json({
        ok: !this.paused,
        service: SERVICE_NAME,
        mode: "hub",
        paused: this.paused,
        device: os.hostname(),
        publicBaseUrl: this.publicBaseUrl,
        pairingActive: this.pairing.hasActiveSession(),
        tokenCount: this.authStore.tokenCount(),
      });
    });

    const setPublicAssetHeaders = (res: Response, contentType: string, maxAgeSeconds = 3600): void => {
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", `public, max-age=${maxAgeSeconds}`);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    };

    const serveIconPng = (buf: Buffer | null) => (_req: Request, res: Response): void => {
      if (!buf) {
        res.status(404).end();
        return;
      }
      setPublicAssetHeaders(res, "image/png");
      res.send(buf);
    };

    app.get("/", (_req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.send(renderRootMetadataHtml());
    });

    app.get("/icon.png", serveIconPng(getAppIconPng()));
    app.get("/apple-touch-icon.png", serveIconPng(getAppIconPng()));
    app.get("/icon-128.png", serveIconPng(getAppIcon128Png()));
    app.get("/favicon.png", serveIconPng(getAppIcon128Png()));

    app.get("/favicon.ico", (_req, res) => {
      const ico = getAppFaviconIco();
      if (!ico) {
        res.status(404).end();
        return;
      }
      setPublicAssetHeaders(res, "image/x-icon");
      res.send(ico);
    });

    app.get("/.well-known/mcp/server-card.json", (req, res) => {
      res.setHeader("Cache-Control", "public, max-age=300");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.json(buildMcpServerCard(getBaseUrl(req)));
    });

    app.use(
      createOAuthRouter({
        store: this.authStore,
        pairing: this.pairing,
        deviceLabel: os.hostname(),
        getBaseUrl,
        getLocale: () => this.getResolvedLocale(),
        isPaused: () => this.paused,
        log: (event, meta) => {
          this.log(event, meta);
          if (
            event === "oauth.token.issued" ||
            event === "oauth.token.refreshed" ||
            event === "oauth.token.revoked" ||
            event === "oauth.authorize.code_issued"
          ) {
            if (event !== "oauth.authorize.code_issued") this.announceAuthChange();
            else this.emit("state-changed");
          }
        },
      })
    );

    const mcpHandler = createMcpHttpHandler(
      (req) => {
        const { pairingId, auth } = req as AuthorizedRequest;
        return createHubMcpServer({
          pairingId,
          desktopImageDecoder: this.desktopImageDecoder,
          isCurrentDesktopCaller: () => {
            if (this.paused || this.closing || !auth || !pairingId) return false;
            const access = this.authStore.verifyAccessToken(auth.token);
            return access.ok && access.record.expiresAt > Date.now() && access.record.pairingId === pairingId;
          },
          serverBaseUrl: getBaseUrl(req),
          getResolvedLocale: () => this.getResolvedLocale(),
          projectStore: this.projectStore,
          skillStore: this.skillStore,
          mcpBridge: this.mcpBridge,
          prompter: this.prompter,
          getApprovalTimeoutSeconds: () => this.configStore.get().approvalTimeoutSeconds,
          getWriteGrantMinutes: () => this.configStore.get().writeGrantMinutes,
          shouldRecordPayloadPreview: () => this.configStore.get().recordPayloadPreview,
          getRuntimeEnvironment: () => this.getRuntimeEnvironmentSnapshot(),
          getRuntimeEnvironmentFields: () => this.configStore.get().runtimeEnvironmentFields,
          getToolchain: () => this.getToolchainSnapshot(),
          getToolchainSuggestions: () => this.configStore.get().toolchainSuggestions,
          onActivity: (entry) => {
            this.emit("activity", entry);
            this.emit("state-changed");
          },
          onActivityResult: () => {
            this.emit("state-changed");
          },
          onProjectsChanged: () => {
            this.emit("state-changed");
          },
          log: this.log,
        });
      },
      this.log
    );

    app.all(
      "/mcp",
      (req, res, next) => {
        if (this.paused) {
          res.status(503).json({
            error: "service_paused",
            error_description: "Gemini Web MCP service is currently paused from the desktop hub.",
          });
          return;
        }
        next();
      },
      express.json({ limit: "4mb" }),
      bearerAuth({ store: this.authStore, getBaseUrl, log: this.log }),
      (req, res) => {
        void mcpHandler(req, res);
      }
    );

    // ---- Loopback-only admin control ---------------------------------------

    const adminGuard = (req: Request, res: Response, next: NextFunction): void => {
      const remote = req.socket.remoteAddress ?? "";
      const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
      const viaProxy = Boolean(
        req.headers["x-forwarded-for"] ||
          req.headers["cf-connecting-ip"] ||
          req.headers["tailscale-user-login"]
      );
      const header = req.headers.authorization ?? "";
      const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
      if (!isLoopback || viaProxy || !safeEqual(token, this.adminToken)) {
        res.status(404).end();
        return;
      }
      next();
    };

    app.post("/admin/pair", adminGuard, (_req, res) => {
      res.json(this.createPairingWindow());
    });

    app.post("/admin/approvals/clear", adminGuard, (_req, res) => {
      // 语义收敛：仅清空普通授权目录与 30 分钟临时写入，保留全部正式项目及项目提示词。
      this.projectStore.clearAllDirectoryGrants();
      this.mcpBridge.clearSessionGrants();
      this.emit("state-changed");
      res.json({ ok: true });
    });

    app.get("/admin/status", adminGuard, (_req, res) => {
      res.json(this.getSnapshot(false));
    });

    return app;
  }

  async start(): Promise<number> {
    if (this.server) return this.activePort;
    const server = await new Promise<Server>((resolve, reject) => {
      const s = this.app.listen(this.activePort, this.host);
      s.once("listening", () => resolve(s));
      s.once("error", reject);
    });
    this.server = server;
    const addr = server.address();
    this.activePort = typeof addr === "object" && addr ? addr.port : this.activePort;
    this.mcpBridge.setSelfPort(this.activePort);
    void this.mcpBridge.restoreEnabledServers();
    this.quota?.start();
    // 开机自启恢复已保存的开启意图：端口暂被占用时记日志降级并保留 managementEnabled: true（区别于交互式开启失败不落 true）；
    // 请求门禁在未监听端口上本就不可达，后续端口释放后仍可经 setManagementEnabled 或重启恢复绑定。
    if (this.configStore.get().managementEnabled) {
      try {
        await this.ensureManagementServerStarted(
          this.managementPortOverride ?? this.configStore.get().managementPort
        );
      } catch (err) {
        this.log("management.http.start_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return this.activePort;
  }

  async close(): Promise<void> {
    this.closing = true;
    this.stopDesktopControl();
    // 先等待进行中的管理端口绑定落定（closing 守卫使其自行关闭新建套接字），再统一关闭剩余管理监听，杜绝晚到赋值泄漏。
    if (this.managementServerStarting) {
      try {
        await this.managementServerStarting;
      } catch {
        // 关闭过程中取消启动或绑定失败均正常收敛
      }
    }
    if (this.managementServer) {
      const server = this.managementServer;
      this.managementServer = null;
      await closeHttpServer(server);
    }
    this.managementActivePort = null;
    this.managementAuthStore.flush();
    if (this.tokenExpiryTimer) {
      clearTimeout(this.tokenExpiryTimer);
      this.tokenExpiryTimer = null;
    }
    this.projectStore.flushActivities();
    this.quota?.dispose();
    await this.mcpBridge.closeAll();
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    await new Promise<void>((resolve, reject) => {
      s.close((err) => (err ? reject(err) : resolve()));
    });
    this.projectStore.flushActivities();
  }
}
