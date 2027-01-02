import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../config.js";
import {
  checkRedlinePath,
  isPathInside,
  normalizePathKey,
  resolveCanonicalPath,
  type RedlineCheck as BuiltinRedlineCheck,
} from "../approval/store.js";
import type { ActivityPromptSnapshot } from "./approval-explanation.js";
import { UserFacingError } from "./user-facing-errors.js";
import {
  DEFAULT_GLOBAL_MODULE_ORDER,
  DEFAULT_PROJECT_MODULE_ORDER,
  LEGACY_GLOBAL_MODULE_ID,
  buildNewPromptModule,
  clonePromptModule,
  isDeletablePromptModule,
  isFixedLegacyModule,
  legacyProjectModuleId,
  normalizePersistedPromptModule,
  sortPromptModules,
  validatePromptModuleContent,
  validatePromptModuleMaxChars,
  validatePromptModuleOrder,
  validatePromptModuleScopeAndTarget,
  validatePromptModuleTitle,
  type PromptModule,
  type PromptModuleInput,
  type PromptModulePatch,
} from "./prompt-modules.js";
import {
  EXTERNAL_SOURCE_EXCERPT_CHARS,
  checkBoundSourceHealth,
  readMarkdownSourceFile,
  sha256Text,
  type ApplySectionSelectionInput,
  type ExternalSourcePreview,
  type ImportPromptModuleSourceInput,
  type ModuleSourceInspection,
  type PromptModuleSourceHealth,
  type SectionChangePreview,
} from "./prompt-source-files.js";
import {
  extractSectionsBySelectors,
  parseMarkdownSections,
  validateSectionSelectors,
  type SectionSelector,
} from "./markdown-sections.js";
import { diffLines } from "./text-diff.js";

export type ProjectReadMode = "auto" | "ask" | "deny";
export type ProjectWriteMode = "ask" | "auto" | "deny";
export type ProjectCommandMode = "ask" | "deny";
export type ProjectGrantScope = "forever" | "session";
export type DirectoryGrantScope = "forever" | "session";

export const REPO_GUIDE_FILENAMES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", "README.md"] as const;
export type RepoGuideName = (typeof REPO_GUIDE_FILENAMES)[number];

export interface RepoGuideStatus {
  name: RepoGuideName;
  exists: boolean;
  sizeBytes: number | null;
  enabled: boolean;
}

export interface ProjectRecord {
  id: string;
  name: string;
  rootPath: string;
  /** 兼容旧字段：正式项目始终持久化，恒为 true */
  remembered: boolean;
  readMode: ProjectReadMode;
  writeMode: ProjectWriteMode;
  commandMode: ProjectCommandMode;
  projectPrompt: string;
  enabledRepoGuides: RepoGuideName[];
  createdAt: number;
  lastAccessedAt?: number;
}

/**
 * 授权目录（Directory Grant）：轻量文件系统读取放行许可。
 * 与正式项目同路径互斥（仅 forever 持久化；session 为内存态、重启清零、按 pairingId 隔离）。
 */
export interface DirectoryGrantRecord {
  id: string;
  rootPath: string;
  scope: DirectoryGrantScope;
  /** session 授权绑定的配对；forever 授权为 null（对所有已配对会话生效） */
  pairingId: string | null;
  createdAt: number;
  lastAccessedAt?: number;
}

/** 授权目录状态视图：在记录之上附加磁盘存在性与临时写入余量派生字段。 */
export interface DirectoryGrantStatus extends DirectoryGrantRecord {
  exists: boolean;
  /** 会话授权只展示该配对自己的余量；长期授权展示覆盖所有配对的最长余量。 */
  writeRemainingMs: number;
}

/** ask 项目根目录会话读取放行视图：按项目与配对区分，无时间期限。 */
export interface ProjectSessionReadGrantStatus {
  projectId: string;
  projectName: string;
  rootPath: string;
  pairingId: string;
}

/** 限时写入授权视图：按锚定目录与配对区分，附带到期时刻和锚定来源。 */
export interface TimedWriteGrantStatus extends TimedWriteGrant {
  pairingId: string;
  remainingMs: number;
  /** 锚定位置：项目根目录、普通授权目录，或没有授权目录可锚定时退回的实际目录。 */
  anchorKind: "project" | "directory" | "path";
  anchorId?: string;
  anchorName?: string;
  /** 当前因红线或项目写入策略而不会生效时为 true。 */
  blocked: boolean;
}

/** grantDirectoryRead 的返回契约：命中项目或授权目录至多其一。 */
export interface DirectoryGrantResult {
  project?: ProjectRecord;
  grant?: DirectoryGrantRecord;
}

export interface ProjectUpdatePatch {
  name?: string;
  projectPrompt?: string;
  readMode?: ProjectReadMode;
  writeMode?: ProjectWriteMode;
  commandMode?: ProjectCommandMode;
  enabledRepoGuides?: string[];
}

/**
 * 一项授权覆盖到哪里、何时失效，按请求裁决当时的状况记录，事后不随授权变化而改写。
 * `subject` 是目录路径，桥接工具则为「服务 id > 工具名」。
 */
export type ActivityEffect =
  | { kind: "single" }
  | { kind: "session"; subject: string; anchor?: "project" | "directory" }
  | { kind: "standing"; subject?: string; anchor?: "project" | "directory" }
  | { kind: "timed"; subject: string; minutes: number; expiresAt: number }
  | { kind: "exempt" };

/**
 * 一次请求的权限判定及其依据。旧版本写入的记录没有这组字段。
 * `effect` 是本次调用凭哪份授权放行，`issued` 是这次放行额外签发的授权。
 */
export interface ActivityDecision {
  verdict: "allowed" | "denied";
  /** 本次判定覆盖的范围；拒绝或未产生授权时省略。 */
  effect?: ActivityEffect;
  /** 弹出过桌面审批浮窗时记录浮窗的等待上限与当时展示的选项快照（不含配对标识）。 */
  prompt?: ActivityPromptSnapshot;
  /** 本次请求放行后新签发的授权。 */
  issued?: ActivityEffect;
  desktopBlock?: import("./desktop-control.js").DesktopControlBlockReason;
  desktopGuardStage?: import("./desktop-control.js").DesktopGuardStage;
}

/** 判定之后工具是否真的执行。 */
export type ActivityExecution = "succeeded" | "failed" | "not_run" | "unknown";

export interface ActivityEntry {
  id: string;
  timestamp: number;
  tool: string;
  operationType: "read" | "write" | "command" | "context" | "skill" | "mcp_bridge" | "unknown";
  target: string;
  projectName?: string;
  status: "allowed" | "denied" | "blocked" | "error";
  /** 裁决本次请求的依据代号；请求在进入权限判定前结束时为 not_decided。 */
  approvalSource: string;
  /** 等待桌面审批浮窗的毫秒数，未弹窗为 0。 */
  waitMs: number;
  summary: string;
  /** approvalSource 的判定证据（来源、作用范围与有效期）。 */
  decision?: ActivityDecision;
  /** 判定之后的执行结果。 */
  execution?: ActivityExecution;
  /** 脱敏后的调用参数预览（受 recordPayloadPreview 开关控制） */
  argsPreview?: string;
  /** 返回给 Gemini Web 的内容预览（至多 4 KB，受 recordPayloadPreview 开关控制） */
  responsePreview?: string;
  responseChars?: number;
  responseTruncated?: boolean;
  /** 从进入工具处理到产出结果的完整耗时（毫秒） */
  durationMs?: number;
  /** 退出码、行数、命中数等关键指标 */
  metrics?: Record<string, string | number>;
}

export interface ActivityResultPatch {
  responsePreview?: string;
  responseChars?: number;
  responseTruncated?: boolean;
  durationMs: number;
  metrics: Record<string, string | number>;
}

/** 读取请求由哪条规则放行；rootPath 一律是放行规则的根目录，便于核对范围。 */
export type ReadApprovalBasis =
  | { kind: "project_auto"; rootPath: string }
  | { kind: "project_session"; rootPath: string }
  | { kind: "directory_forever"; rootPath: string }
  | { kind: "directory_session"; rootPath: string };

/** 命中的限时写入授权：锚定目录保留原始大小写，到期时刻为绝对时间戳。 */
export interface TimedWriteGrant {
  rootPath: string;
  minutes: number;
  expiresAt: number;
}

type RedlineCheck = Omit<BuiltinRedlineCheck, "code"> & {
  origin?: "builtin" | "custom";
  code?: BuiltinRedlineCheck["code"] | "custom_rule";
  pattern?: string;
};

function redlineError(redline: RedlineCheck): UserFacingError {
  const detail = redline.detail ?? "";
  const reason = redline.reason ?? "路径命中敏感红线规则";
  switch (redline.code) {
    case "drive_root":
      return new UserFacingError("path.driveRoot", reason, { detail });
    case "system_dir":
      return new UserFacingError("path.systemDir", reason, { detail });
    case "credential_dir":
      return new UserFacingError("path.credentialDir", reason, { detail });
    case "sensitive_entry":
      return new UserFacingError("path.sensitiveEntry", reason, { detail });
    case "custom_rule":
      return new UserFacingError("path.customRule", reason, {
        pattern: redline.pattern ?? "",
        detail,
      });
    default:
      return new UserFacingError("path.blocked", reason, { detail });
  }
}

interface PersistedActivityLog {
  version: 1;
  entries: ActivityEntry[];
}

interface PersistedProjectEntry {
  id: string;
  name: string;
  rootPath: string;
  projectPrompt?: string;
  readMode?: ProjectReadMode;
  writeMode?: ProjectWriteMode;
  commandMode?: ProjectCommandMode;
  enabledRepoGuides?: string[];
  /** 旧版兼容字段 */
  includeRepoGuides?: boolean;
  createdAt: number;
  lastAccessedAt?: number;
}

interface PersistedDirectoryGrantEntry {
  id: string;
  rootPath: string;
  /** 仅 forever 授权目录持久化 */
  scope: "forever";
  pairingId: null;
  createdAt: number;
  lastAccessedAt?: number;
}

interface PersistedHubState {
  version: 3;
  globalPrompt: string;
  globalPromptEnabled: boolean;
  customRedlines: string[];
  projects: PersistedProjectEntry[];
  directoryGrants: PersistedDirectoryGrantEntry[];
  promptModules: PromptModule[];
}

interface LoadedHubState {
  globalPrompt: string;
  globalPromptEnabled: boolean;
  customRedlines: string[];
  projects: PersistedProjectEntry[];
  directoryGrants: PersistedDirectoryGrantEntry[];
  /** v3 存档中的原始模块列表；非 v3 或缺失字段时为 null，走兼容生成。 */
  rawPromptModules: unknown[] | null;
  /** 加载自旧版存档或发生旧版迁移时为 true，触发立即回写升级 */
  migrated: boolean;
}

// The global prompt each earlier release shipped as its default. A hub-state.json that still
// holds one of these verbatim was never customized, so it is upgraded on load; any other text
// was written by the user and is kept exactly as stored.
const LEGACY_DEFAULT_GLOBAL_PROMPTS: readonly string[] = [
  [
    "请遵守以下本地工作协作规范：",
    "1. 开始处理具体项目前，先调用 load_project_context 读取全局与项目提示词。",
    "2. 所有结论必须以通过 MCP 实测读取到的文件内容、搜索结果或 Git 信息为准，不凭记忆猜测。",
    "3. 写入修改或执行本机命令前，先用简洁中文说明目的和影响范围，再发起工具调用等待用户桌面确认。",
  ].join("\n"),
  [
    "请遵守以下本地工作协作规范：",
    "1. 当对话涉及本地项目或目录时，先调用 load_project_context 获取全局与项目专属规范，并严格遵守。",
    "2. 所有结论必须以通过 MCP 实测读取到的文件内容、搜索结果或 Git 信息为准，不凭记忆猜测文件结构或行号。",
    "3. 需要修改文件或执行本机命令前，先用简洁中文说明目的和影响范围，再调用 write_file 或 run_command 等待用户桌面确认；若用户拒绝，改为口头建议。",
  ].join("\n"),
];

const DEFAULT_GLOBAL_PROMPT = [
  "请遵守以下本地工作协作规范：",
  "1. 当对话涉及本地项目或目录时，先调用 load_project_context 获取全局与项目专属规范，并严格遵守。",
  "2. 所有结论必须以通过 MCP 实测读取到的文件内容、搜索结果或 Git 信息为准，不凭记忆猜测文件结构或行号：按路径模式定位文件用 glob，按内容查找用 grep_search，确认后再用 read_file 分页读取原文（输出带行号前缀，仅供阅读定位）。",
  "3. 修改已有文件优先用 edit_file 做局部精确替换（oldString 须与原文精确一致且唯一匹配，不要带上行号）；新建文件或整体重写才用 write_file，父目录缺失会在用户批准后自动创建，无需先用命令建目录。",
  "4. 修改文件或执行本机命令前，先用简洁中文说明目的和影响范围，再发起工具调用等待用户桌面确认；run_command 每次执行都需用户单独确认，输出过长时只返回尾部，完整日志可用 read_file 按返回路径分页读取。若用户拒绝，改为口头建议。",
].join("\n");

function resolveGlobalPrompt(stored: unknown): string {
  if (typeof stored !== "string") return DEFAULT_GLOBAL_PROMPT;
  return LEGACY_DEFAULT_GLOBAL_PROMPTS.includes(stored) ? DEFAULT_GLOBAL_PROMPT : stored;
}

export const WRITE_GRANT_DURATION_MS = 30 * 60_000;
export const MAX_GUIDE_BYTES = 6 * 1024;

export interface RepoGuideContent {
  file: string;
  content: string;
  truncated: boolean;
  originalBytes: number;
  keptBytes: number;
  limitBytes: number;
  /** 1-based line in the original file where the read cap stopped, or null when not truncated. */
  cutAtLine: number | null;
}
const MAX_ACTIVITY_ENTRIES = 100;
const ACTIVITY_SAVE_DEBOUNCE_MS = 300;

function normalizeCompare(p: string): string {
  const cleaned = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" || process.platform === "darwin"
    ? cleaned.toLowerCase()
    : cleaned;
}

function normalizeReadMode(value: unknown): ProjectReadMode {
  return value === "ask" || value === "deny" ? value : "auto";
}

function normalizeWriteMode(value: unknown): ProjectWriteMode {
  return value === "auto" || value === "deny" ? value : "ask";
}

function normalizeCommandMode(value: unknown): ProjectCommandMode {
  return value === "deny" ? value : "ask";
}

function normalizeEnabledGuides(entry: {
  enabledRepoGuides?: unknown;
  includeRepoGuides?: unknown;
}): RepoGuideName[] {
  if (Array.isArray(entry.enabledRepoGuides)) {
    const raw = entry.enabledRepoGuides;
    return REPO_GUIDE_FILENAMES.filter((name) => raw.includes(name));
  }
  return entry.includeRepoGuides === false ? [] : [...REPO_GUIDE_FILENAMES];
}

export function inspectRepoGuides(
  rootPath: string,
  enabledGuides: readonly string[] = REPO_GUIDE_FILENAMES
): RepoGuideStatus[] {
  return REPO_GUIDE_FILENAMES.map((name) => {
    let exists = false;
    let sizeBytes: number | null = null;
    try {
      const stat = fs.statSync(path.join(rootPath, name));
      if (stat.isFile()) {
        exists = true;
        sizeBytes = stat.size;
      }
    } catch {
      // Missing or unreadable guide file.
    }
    return { name, exists, sizeBytes, enabled: enabledGuides.includes(name) };
  });
}

export class ProjectStore {
  private readonly filePath: string;
  private readonly legacyApprovalsPath: string;
  private readonly activityFilePath: string;
  private globalPrompt: string;
  private globalPromptEnabled: boolean;
  private promptModules: PromptModule[] = [];
  private customRedlines: string[];
  private projects: Map<string, ProjectRecord> = new Map();
  /** 授权目录表：session 为内存态（按 pairingId 隔离），forever 持久化到 hub-state.json v2。
   * 与正式项目 100% 同路径互斥（session 与 forever 均不与项目同路径共存）。 */
  private directoryGrants: Map<string, DirectoryGrantRecord> = new Map();
  /** ask 项目根目录的会话级读取放行（内存态，按 pairingId 隔离）：projectId -> Set<pairingId>。 */
  private projectSessionReadGrants = new Map<string, Set<string>>();
  private writeGrants = new Map<string, Map<string, TimedWriteGrant>>();
  private activityLog: ActivityEntry[] = [];
  private activitySaveTimer: ReturnType<typeof setTimeout> | null = null;
  private activityDirty = false;
  private changeListeners = new Set<() => void>();

  // The HTTP transport is stateless. Each context is carried by its caller,
  // never inferred from the last project used by a pairing.
  private readonly bridgeContexts = new Map<string, {
    projectId: string;
    pairingId: string;
    expiresAt: number;
  }>();

  issueBridgeContext(project: ProjectRecord, pairingId: string): string | undefined {
    if (this.projects.get(project.id) !== project || !this.isReadApproved(project.rootPath, pairingId)) {
      return undefined;
    }
    const now = Date.now();
    for (const [key, ctx] of this.bridgeContexts) {
      if (ctx.expiresAt <= now) this.bridgeContexts.delete(key);
    }
    if (this.bridgeContexts.size >= 2048) {
      const oldest = this.bridgeContexts.keys().next().value;
      if (oldest) this.bridgeContexts.delete(oldest);
    }
    const key = randomUUID();
    this.bridgeContexts.set(key, { projectId: project.id, pairingId, expiresAt: now + 30 * 60_000 });
    return key;
  }

  resolveBridgeContext(key: string, pairingId: string): ProjectRecord | undefined {
    const ctx = this.bridgeContexts.get(key);
    if (!ctx || ctx.pairingId !== pairingId || ctx.expiresAt <= Date.now()) return undefined;
    const project = this.projects.get(ctx.projectId);
    return project && this.isReadApproved(project.rootPath, pairingId) ? project : undefined;
  }

  private revokeBridgeContexts(projectId: string): void {
    for (const [key, ctx] of this.bridgeContexts) {
      if (ctx.projectId === projectId) this.bridgeContexts.delete(key);
    }
  }
  constructor(stateDir: string) {
    this.filePath = path.join(stateDir, "hub-state.json");
    this.legacyApprovalsPath = path.join(stateDir, "approvals.json");
    this.activityFilePath = path.join(stateDir, "activity-log.json");
    const loaded = this.load();
    this.activityLog = this.loadActivities();
    this.globalPrompt = loaded.globalPrompt;
    this.globalPromptEnabled = loaded.globalPromptEnabled;
    this.customRedlines = loaded.customRedlines;
    for (const entry of loaded.projects) {
      if (!entry || typeof entry.id !== "string" || typeof entry.rootPath !== "string") continue;
      this.projects.set(entry.id, {
        id: entry.id,
        name: entry.name || path.basename(entry.rootPath) || entry.rootPath,
        rootPath: entry.rootPath,
        remembered: true,
        readMode: normalizeReadMode(entry.readMode),
        writeMode: normalizeWriteMode(entry.writeMode),
        commandMode: normalizeCommandMode(entry.commandMode),
        projectPrompt: typeof entry.projectPrompt === "string" ? entry.projectPrompt : "",
        enabledRepoGuides: normalizeEnabledGuides(entry),
        createdAt: entry.createdAt ?? Date.now(),
        lastAccessedAt: entry.lastAccessedAt,
      });
    }
    for (const entry of loaded.directoryGrants) {
      if (!entry || typeof entry.id !== "string" || typeof entry.rootPath !== "string") continue;
      if (this.findExactProject(entry.rootPath)) continue;
      if (this.checkCombinedRedline(entry.rootPath).blocked) continue;
      this.directoryGrants.set(entry.id, {
        id: entry.id,
        rootPath: entry.rootPath,
        scope: "forever",
        pairingId: null,
        createdAt: entry.createdAt ?? Date.now(),
        lastAccessedAt: entry.lastAccessedAt,
      });
    }
    this.promptModules = this.buildLoadedPromptModules(loaded);
    this.syncLegacyFieldsFromModules();
    const legacyMigrated = this.migrateLegacyApprovals();
    if (loaded.migrated || legacyMigrated) {
      // 加载自旧版存档或刚完成旧版迁移时立即回写当前版本，避免下次启动重复迁移。
      this.save();
    }
  }

  private createLegacyGlobalModule(content: string, enabled: boolean, now: number): PromptModule {
    return {
      id: LEGACY_GLOBAL_MODULE_ID,
      title: "全局提示词",
      sourceKind: "global_prompt",
      scope: "global",
      projectId: null,
      content,
      enabled,
      order: DEFAULT_GLOBAL_MODULE_ORDER,
      maxChars: null,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
  }

  private createLegacyProjectModule(
    projectId: string,
    content: string,
    now: number
  ): PromptModule {
    return {
      id: legacyProjectModuleId(projectId),
      title: "项目专属提示词",
      sourceKind: "project_prompt",
      scope: "project",
      projectId,
      content,
      enabled: true,
      order: DEFAULT_PROJECT_MODULE_ORDER,
      maxChars: null,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
  }

  private buildLoadedPromptModules(loaded: LoadedHubState): PromptModule[] {
    const now = Date.now();
    const rawList = loaded.rawPromptModules;
    const candidates: PromptModule[] = [];
    const seenIds = new Set<string>();
    if (rawList) {
      for (let i = 0; i < rawList.length; i++) {
        const normalized = normalizePersistedPromptModule(rawList[i], i, now);
        if (!normalized) continue;
        if (seenIds.has(normalized.id)) continue;
        // 目标项目已不存在的项目级模块不保留，避免陈旧配置跨项目串用。
        if (
          normalized.scope === "project" &&
          (!normalized.projectId || !this.projects.has(normalized.projectId))
        ) {
          continue;
        }
        seenIds.add(normalized.id);
        candidates.push(normalized);
      }
    }

    const result: PromptModule[] = [];
    // 旧全局模块唯一且固定作用于 global（与旧全局提示词一致，含普通授权目录）。
    const globalCandidates = candidates.filter((m) => m.sourceKind === "global_prompt");
    const globalMod =
      globalCandidates[0] ??
      this.createLegacyGlobalModule(
        rawList ? this.globalPrompt : this.globalPrompt,
        rawList ? this.globalPromptEnabled : this.globalPromptEnabled,
        now
      );
    const normalizedGlobal: PromptModule = {
      ...globalMod,
      id: LEGACY_GLOBAL_MODULE_ID,
      title: globalMod.title || "全局提示词",
      scope: "global",
      projectId: null,
    };
    result.push(normalizedGlobal);
    for (const m of candidates) {
      if (m.sourceKind === "global_prompt") continue;
      if (m.id === LEGACY_GLOBAL_MODULE_ID) continue;
      result.push(m);
    }
    // 每个已登记项目恰有一个旧项目提示词模块；project_prompt 模块必须锚定自身项目。
    for (const project of this.projects.values()) {
      const existing = result.find(
        (m) => m.sourceKind === "project_prompt" && m.projectId === project.id
      );
      const canonicalId = legacyProjectModuleId(project.id);
      if (existing) {
        const index = result.indexOf(existing);
        result[index] = {
          ...existing,
          id: result.some((other) => other !== existing && other.id === canonicalId)
            ? existing.id
            : canonicalId,
          scope: "project",
          projectId: project.id,
        };
      } else {
        result.push(this.createLegacyProjectModule(project.id, project.projectPrompt, now));
      }
    }
    // 移除与项目无关或重复锚定的其他旧项目模块。
    const seenProjectSources = new Set<string>();
    const deduped = result.filter((m) => {
      if (m.sourceKind !== "project_prompt") return true;
      const key = m.projectId ?? "";
      if (!this.projects.has(key) || seenProjectSources.has(key)) return false;
      seenProjectSources.add(key);
      return true;
    });
    return sortPromptModules(deduped);
  }

  private syncLegacyFieldsFromModules(): void {
    const globalMod = this.promptModules.find((m) => m.sourceKind === "global_prompt");
    if (globalMod) {
      this.globalPrompt = globalMod.content;
      this.globalPromptEnabled = globalMod.enabled;
    }
    for (const project of this.projects.values()) {
      const mod = this.getLegacyProjectModule(project.id);
      if (mod) project.projectPrompt = mod.content;
    }
  }

  private getLegacyProjectModule(projectId: string): PromptModule | undefined {
    return this.promptModules.find(
      (m) => m.sourceKind === "project_prompt" && m.projectId === projectId
    );
  }

  private load(): LoadedHubState {
    const fallback = (): LoadedHubState => ({
      globalPrompt: DEFAULT_GLOBAL_PROMPT,
      globalPromptEnabled: true,
      customRedlines: [],
      projects: [],
      directoryGrants: [],
      rawPromptModules: null,
      migrated: false,
    });
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, "utf8");
        const parsed = JSON.parse(raw) as {
          version?: unknown;
          globalPrompt?: unknown;
          globalPromptEnabled?: unknown;
          customRedlines?: unknown;
          projects?: unknown;
          directoryGrants?: unknown;
          promptModules?: unknown;
        };
        if (parsed.version === 1 || parsed.version === 2 || parsed.version === 3) {
          const migrated = parsed.version !== 3;
          return {
            globalPrompt: resolveGlobalPrompt(parsed.globalPrompt),
            globalPromptEnabled:
              typeof parsed.globalPromptEnabled === "boolean" ? parsed.globalPromptEnabled : true,
            customRedlines: Array.isArray(parsed.customRedlines)
              ? parsed.customRedlines.filter((s): s is string => typeof s === "string")
              : [],
            // v1/v2→v3 零破坏迁移：既有 projects 全量保留为正式项目，不做启发式降级。
            projects: Array.isArray(parsed.projects) ? parsed.projects : [],
            directoryGrants:
              (parsed.version === 2 || parsed.version === 3) && Array.isArray(parsed.directoryGrants)
                ? parsed.directoryGrants.filter(
                    (g): g is PersistedDirectoryGrantEntry =>
                      Boolean(g) && typeof g.id === "string" && typeof g.rootPath === "string"
                  )
                : [],
            rawPromptModules:
              parsed.version === 3 && Array.isArray(parsed.promptModules)
                ? parsed.promptModules
                : null,
            migrated,
          };
        }
      }
    } catch {
      // Fallback to defaults on corrupt hub-state.json.
    }
    return fallback();
  }

  /**
   * 兼容旧版 approvals.json：其中的 readRoots 迁入普通授权目录表（forever），
   * 不再创建项目记录；命中红线或既有项目的跳过。处理后归档原文件避免重复迁移。
   */
  private migrateLegacyApprovals(): boolean {
    try {
      if (!fs.existsSync(this.legacyApprovalsPath)) return false;
      const raw = fs.readFileSync(this.legacyApprovalsPath, "utf8");
      const parsed = JSON.parse(raw) as { version?: number; readRoots?: unknown };
      if (parsed.version !== 1 || !Array.isArray(parsed.readRoots)) return false;
      let changed = false;
      for (const root of parsed.readRoots) {
        if (typeof root !== "string" || !root.trim()) continue;
        const canonical = resolveCanonicalPath(root);
        if (this.checkCombinedRedline(canonical).blocked) continue;
        if (this.findExactProject(canonical)) continue;
        if (this.findExactGrant(canonical, "forever")) continue;
        const id = randomUUID();
        this.directoryGrants.set(id, {
          id,
          rootPath: canonical,
          scope: "forever",
          pairingId: null,
          createdAt: Date.now(),
        });
        changed = true;
      }
      try {
        fs.renameSync(this.legacyApprovalsPath, this.legacyApprovalsPath.replace(/\.json$/, ".migrated.json"));
      } catch {
        // 归档失败不阻断启动；精确路径去重保证下次加载不会重复迁移。
      }
      return changed;
    } catch {
      // Ignore corrupt legacy approvals file.
      return false;
    }
  }

  private save(): void {
    this.syncLegacyFieldsFromModules();
    const persistentProjects: PersistedProjectEntry[] = [...this.projects.values()]
      .filter((p) => p.remembered)
      .map((p) => ({
        id: p.id,
        name: p.name,
        rootPath: p.rootPath,
        projectPrompt: p.projectPrompt,
        readMode: p.readMode,
        writeMode: p.writeMode,
        commandMode: p.commandMode,
        enabledRepoGuides: [...p.enabledRepoGuides],
        createdAt: p.createdAt,
        lastAccessedAt: p.lastAccessedAt,
      }));
    const payload: PersistedHubState = {
      version: 3,
      globalPrompt: this.globalPrompt,
      globalPromptEnabled: this.globalPromptEnabled,
      customRedlines: this.customRedlines,
      projects: persistentProjects,
      directoryGrants: [...this.directoryGrants.values()]
        .filter((g) => g.scope === "forever")
        .map((g) => ({
          id: g.id,
          rootPath: g.rootPath,
          scope: "forever" as const,
          pairingId: null,
          createdAt: g.createdAt,
          lastAccessedAt: g.lastAccessedAt,
        })),
      promptModules: this.promptModules.map((m) => ({ ...m })),
    };
    writeFileAtomic(this.filePath, JSON.stringify(payload, null, 2));
  }

  /**
   * Subscribe to project list / permission / custom redline mutations so dependent
   * indexes (such as SkillStore) can refresh synchronously regardless of caller.
   */
  onDidChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private notifyChanged(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch {
        // Listener failures must never break project state mutations.
      }
    }
  }

  checkCombinedRedline(canonicalPath: string): RedlineCheck {
    const base = checkRedlinePath(canonicalPath);
    if (base.blocked) return { ...base, origin: "builtin" };

    const lower = canonicalPath.toLowerCase();
    for (const rawPattern of this.customRedlines) {
      const pattern = rawPattern.trim().toLowerCase();
      if (!pattern) continue;
      if (lower.includes(pattern)) {
        return {
          blocked: true,
          code: "custom_rule",
          pattern: rawPattern,
          detail: canonicalPath,
          reason: `路径命中自定义敏感屏蔽规则（${rawPattern}）：${canonicalPath}`,
          origin: "custom",
        };
      }
    }
    return { blocked: false };
  }

  findExactProject(canonicalPath: string): ProjectRecord | undefined {
    const target = normalizeCompare(canonicalPath);
    for (const project of this.projects.values()) {
      if (normalizeCompare(project.rootPath) === target) {
        return project;
      }
    }
    return undefined;
  }

  getProject(projectId: string): ProjectRecord | undefined {
    return this.projects.get(projectId);
  }

  private findExactGrant(
    canonicalPath: string,
    scope: DirectoryGrantScope,
    pairingId?: string
  ): DirectoryGrantRecord | undefined {
    const target = normalizeCompare(canonicalPath);
    for (const grant of this.directoryGrants.values()) {
      if (grant.scope !== scope) continue;
      if (normalizeCompare(grant.rootPath) !== target) continue;
      if (scope === "session" && grant.pairingId !== (pairingId ?? "local")) continue;
      return grant;
    }
    return undefined;
  }

  /** 覆盖目标路径的最深授权目录：forever 不限配对，session 仅匹配给定 pairingId。 */
  private findDeepestDirectoryGrant(
    canonicalPath: string,
    pairingId: string
  ): DirectoryGrantRecord | undefined {
    let best: DirectoryGrantRecord | undefined;
    let bestLength = -1;
    for (const grant of this.directoryGrants.values()) {
      if (grant.scope === "session" && grant.pairingId !== pairingId) continue;
      if (!isPathInside(canonicalPath, grant.rootPath)) continue;
      const length = normalizeCompare(grant.rootPath).length;
      if (length > bestLength) {
        bestLength = length;
        best = grant;
      }
    }
    return best;
  }

  private removeGrantsAtExactPath(canonicalPath: string): number {
    const target = normalizeCompare(canonicalPath);
    let removed = 0;
    for (const grant of [...this.directoryGrants.values()]) {
      if (normalizeCompare(grant.rootPath) === target) {
        this.directoryGrants.delete(grant.id);
        removed++;
      }
    }
    return removed;
  }

  /**
   * 收回挂在一份授权目录上的临时写入。会话授权只收回该配对的写入，
   * 不牵连同一路径上其他配对的会话授权与临时写入；长期授权覆盖所有配对。
   */
  private removeWriteGrantsForGrant(grant: DirectoryGrantRecord): boolean {
    const key = normalizeCompare(grant.rootPath);
    if (grant.scope === "session" && grant.pairingId) {
      const grants = this.writeGrants.get(key);
      if (!grants || !grants.delete(grant.pairingId)) return false;
      if (!grants.size) this.writeGrants.delete(key);
      return true;
    }
    return this.writeGrants.delete(key);
  }

  /**
   * 清空会话授权目录时收回挂在其上的配对写入：包括直接锚定该目录的写入，
   * 以及先于会话授权目录发放、锚定在普通路径但已被该会话目录覆盖的配对写入。
   * 锚定在项目或更深的其他目录授权上的写入不由本会话授权目录回收。
   */
  private removeWriteGrantsCoveredBySessionGrant(grant: DirectoryGrantRecord): boolean {
    if (!grant.pairingId) return this.removeWriteGrantsForGrant(grant);
    let removedAny = false;
    for (const [key, grants] of [...this.writeGrants]) {
      const write = grants.get(grant.pairingId);
      if (!write) continue;
      const exact = normalizeCompare(write.rootPath) === normalizeCompare(grant.rootPath);
      if (!exact && !isPathInside(write.rootPath, grant.rootPath)) continue;
      if (this.findProjectForPath(write.rootPath)) continue;
      const exactGrant = this.findDirectoryGrantAtExactPath(write.rootPath, grant.pairingId);
      if (exactGrant && exactGrant.id !== grant.id) continue;
      grants.delete(grant.pairingId);
      if (!grants.size) this.writeGrants.delete(key);
      removedAny = true;
    }
    return removedAny;
  }

  private findDirectoryGrantAtExactPath(
    canonicalPath: string,
    pairingId: string
  ): DirectoryGrantRecord | undefined {
    const target = normalizeCompare(canonicalPath);
    for (const grant of this.directoryGrants.values()) {
      if (normalizeCompare(grant.rootPath) !== target) continue;
      if (grant.scope === "session" && grant.pairingId !== pairingId) continue;
      return grant;
    }
    return undefined;
  }

  /**
   * 冗余子目录自动合并：新增 forever 父级授权目录时，清理被其覆盖的 forever
   * 普通子授权目录。绝不删除正式项目；位于 ask/deny 子项目之下的子授权目录受
   * 项目策略隔断保护而保留（auto 项目之下的授权目录纯属冗余，一并清理）。
   */
  private mergeCoveredForeverGrants(parentCanonical: string): boolean {
    let changed = false;
    const parentKey = normalizeCompare(parentCanonical);
    for (const grant of [...this.directoryGrants.values()]) {
      if (grant.scope !== "forever") continue;
      const grantKey = normalizeCompare(grant.rootPath);
      if (grantKey === parentKey) continue;
      if (!isPathInside(grant.rootPath, parentCanonical)) continue;
      // 隔断几何：仅当 ask/deny 项目严格位于新父目录之下、且覆盖该授权目录时才构成保护；
      // 位于 parentCanonical 之外（或等于 parentCanonical）的项目不构成隔断。
      const shielded = [...this.projects.values()].some(
        (project) =>
          (project.readMode === "ask" || project.readMode === "deny") &&
          normalizeCompare(project.rootPath) !== parentKey &&
          isPathInside(project.rootPath, parentCanonical) &&
          isPathInside(grant.rootPath, project.rootPath)
      );
      if (shielded) continue;
      this.directoryGrants.delete(grant.id);
      // 同步清理被合并子授权目录上的临时写入，避免遗留不可见且无法单收的孤儿授权。
      this.writeGrants.delete(grantKey);
      changed = true;
    }
    return changed;
  }

  /**
   * Find the most specific registered project containing `canonicalPath`.
   */
  findProjectForPath(canonicalPath: string): ProjectRecord | undefined {
    let best: ProjectRecord | undefined;
    let bestLength = -1;
    for (const project of this.projects.values()) {
      if (isPathInside(canonicalPath, project.rootPath)) {
        const length = normalizeCompare(project.rootPath).length;
        if (length > bestLength) {
          bestLength = length;
          best = project;
        }
      }
    }
    return best;
  }

  hasAmbiguousProjectName(query: string): boolean {
    const name = query.trim().toLowerCase();
    let found = false;
    for (const project of this.projects.values()) {
      if (project.name.toLowerCase() !== name) continue;
      if (found) return true;
      found = true;
    }
    return false;
  }

  findProjectByQuery(query: string): ProjectRecord | undefined {
    const trimmed = query.trim();
    if (!trimmed) return undefined;
    const byId = this.projects.get(trimmed);
    if (byId) return byId;

    const lower = trimmed.toLowerCase();
    for (const project of this.projects.values()) {
      if (project.name.toLowerCase() === lower) {
        return project;
      }
    }
    try {
      const canonical = resolveCanonicalPath(trimmed);
      const exact = this.findExactProject(canonical);
      if (exact) return exact;
      return this.findProjectForPath(canonical);
    } catch {
      return undefined;
    }
  }

  private findReadDenyProject(canonicalPath: string): ProjectRecord | undefined {
    for (const project of this.projects.values()) {
      if (project.readMode === "deny" && isPathInside(canonicalPath, project.rootPath)) {
        return project;
      }
    }
    return undefined;
  }

  getProjectPermissionDenial(
    canonicalPath: string,
    operation: "read" | "write" | "command"
  ): string | null {
    if (operation === "read") {
      // 读取禁止对整棵子树绝对生效：任何覆盖该路径的 deny 项目都不可被更深的授权目录绕过。
      const denied = this.findReadDenyProject(canonicalPath);
      return denied ? `项目「${denied.name}」已在桌面中枢设为「禁止读取」` : null;
    }
    const project = this.findProjectForPath(canonicalPath);
    if (!project) return null;
    if (operation === "write" && project.writeMode === "deny") {
      return `项目「${project.name}」已在桌面中枢设为「禁止写入」`;
    }
    if (operation === "command" && project.commandMode === "deny") {
      return `项目「${project.name}」已在桌面中枢设为「禁止执行命令」`;
    }
    return null;
  }

  /**
   * Why a write to `canonicalFile` is forbidden: a redline, or the owning project's write
   * mode. Decided from the path alone, so it can run before anything on disk is probed.
   */
  getWriteDenial(
    canonicalFile: string
  ): { approvalSource: "redline" | "redline_custom" | "project_policy"; reason: string } | null {
    const redline = this.checkCombinedRedline(canonicalFile);
    if (redline.blocked) {
      return {
        approvalSource: redline.origin === "custom" ? "redline_custom" : "redline",
        reason: redline.reason ?? "命中敏感红线",
      };
    }
    const denial = this.getProjectPermissionDenial(path.dirname(canonicalFile), "write");
    return denial ? { approvalSource: "project_policy", reason: denial } : null;
  }

  /**
   * 跨双表最深路径优先裁决：
   * 1. 红线始终最高优先级；
   * 2. 任何覆盖该路径的 deny 项目使读取绝对禁止（不可被子授权目录绕过）；
   * 3. 在「项目」与「授权目录」两表（forever 全配对 + 本配对 session）中取覆盖目标
   *    路径的最深匹配项（按规范化路径长度比较，不受历史尾斜杠影响）；
   * 4. 最深匹配项是授权目录则放行；是项目则 readMode=auto 放行、ask 仅在本配对已获
   *    会话放行时通过（projectSessionReadGrants，不进入授权目录表）。
   * 返回实际放行的规则供活动记录解释来源与范围；仅在真正放行时更新 lastAccessedAt，
   * 未放行的探测不污染项目的最近访问时间。
   */
  resolveReadApproval(
    canonicalPath: string,
    pairingId = "local",
    options?: { touch?: boolean }
  ): ReadApprovalBasis | null {
    if (this.checkCombinedRedline(canonicalPath).blocked) return null;
    if (this.findReadDenyProject(canonicalPath)) return null;

    let bestProject: ProjectRecord | undefined;
    let bestGrant: DirectoryGrantRecord | undefined;
    let bestRootLength = -1;
    const consider = (root: string, project?: ProjectRecord, grant?: DirectoryGrantRecord) => {
      const length = normalizeCompare(root).length;
      if (bestRootLength > length) return;
      if (bestRootLength === length && bestGrant) return;
      bestRootLength = length;
      bestProject = project;
      bestGrant = grant;
    };
    for (const project of this.projects.values()) {
      if (isPathInside(canonicalPath, project.rootPath)) {
        consider(project.rootPath, project, undefined);
      }
    }
    for (const grant of this.directoryGrants.values()) {
      if (grant.scope === "session" && grant.pairingId !== pairingId) continue;
      if (isPathInside(canonicalPath, grant.rootPath)) {
        consider(grant.rootPath, undefined, grant);
      }
    }

    if (bestGrant) {
      if (options?.touch !== false) bestGrant.lastAccessedAt = Date.now();
      return {
        kind: bestGrant.scope === "forever" ? "directory_forever" : "directory_session",
        rootPath: bestGrant.rootPath,
      };
    }
    const project = bestProject;
    if (!project) return null;
    const sessionOnly = project.readMode !== "auto";
    if (sessionOnly && !this.projectSessionReadGrants.get(project.id)?.has(pairingId)) return null;
    if (options?.touch !== false) project.lastAccessedAt = Date.now();
    return { kind: sessionOnly ? "project_session" : "project_auto", rootPath: project.rootPath };
  }

  isReadApproved(canonicalPath: string, pairingId = "local"): boolean {
    return this.resolveReadApproval(canonicalPath, pairingId) !== null;
  }

  isWriteAutoApproved(canonicalPath: string): boolean {
    if (this.checkCombinedRedline(canonicalPath).blocked) return false;
    if (this.getProjectPermissionDenial(canonicalPath, "write")) return false;
    return this.findProjectForPath(canonicalPath)?.writeMode === "auto";
  }

  private createProjectRecord(canonical: string): ProjectRecord {
    const record: ProjectRecord = {
      id: randomUUID(),
      name: path.basename(canonical) || canonical,
      rootPath: canonical,
      remembered: true,
      readMode: "auto",
      writeMode: "ask",
      commandMode: "ask",
      projectPrompt: "",
      enabledRepoGuides: [...REPO_GUIDE_FILENAMES],
      createdAt: Date.now(),
      lastAccessedAt: Date.now(),
    };
    this.projects.set(record.id, record);
    this.promptModules.push(
      this.createLegacyProjectModule(record.id, "", Date.now())
    );
    this.promptModules = sortPromptModules(this.promptModules);
    return record;
  }

  /**
   * 主动登记（或由授权目录升格）正式项目。与授权目录同路径互斥：命中已有授权目录时
   * 自动移除该精确路径上的授权目录记录（session 与 forever 均回收）。
   */
  addProject(dirPath: string): ProjectRecord {
    const canonical = resolveCanonicalPath(dirPath);
    const redline = this.checkCombinedRedline(canonical);
    if (redline.blocked) {
      throw redlineError(redline);
    }
    const existing = this.findExactProject(canonical);
    if (existing) return existing;
    this.removeGrantsAtExactPath(canonical);
    const record = this.createProjectRecord(canonical);
    this.save();
    this.notifyChanged();
    return record;
  }

  /**
   * 审批弹窗 / MCP 读取授权入口。不再隐式新建 ProjectRecord：
   * - 命中 deny 项目：拒绝授权（红线优先，不可经直接调用绕过）；
   * - 命中项目根目录且 scope="forever"：该项目 readMode 切 "auto"；
   * - 命中项目根目录且 scope="session"：会话放行记入 projectSessionReadGrants（按
   *   pairingId 隔离，不进入授权目录表，保持两表严格互斥），不修改项目策略；
   * - 其他情况写入授权目录表（forever 时自动合并被覆盖的普通子授权目录）。
   */
  /** 创建或刷新 forever 授权目录，并自动合并清理被其覆盖的冗余子授权目录。 */
  private upsertForeverDirectoryGrant(canonical: string): DirectoryGrantRecord {
    const exactForever = this.findExactGrant(canonical, "forever");
    if (exactForever) {
      exactForever.lastAccessedAt = Date.now();
      return exactForever;
    }
    this.removeGrantsAtExactPath(canonical);
    const id = randomUUID();
    const grant: DirectoryGrantRecord = {
      id,
      rootPath: canonical,
      scope: "forever",
      pairingId: null,
      createdAt: Date.now(),
      lastAccessedAt: Date.now(),
    };
    this.directoryGrants.set(id, grant);
    this.mergeCoveredForeverGrants(canonical);
    this.save();
    this.notifyChanged();
    return grant;
  }

  grantDirectoryRead(
    dirPath: string,
    scope: DirectoryGrantScope,
    pairingId = "local"
  ): DirectoryGrantResult {
    const canonical = resolveCanonicalPath(dirPath);
    const redline = this.checkCombinedRedline(canonical);
    if (redline.blocked) {
      throw redlineError(redline);
    }

    const exactProject = this.findExactProject(canonical);
    if (exactProject) {
      if (exactProject.readMode === "deny") {
        throw new Error(`项目「${exactProject.name}」已在桌面中枢设为「禁止读取」，拒绝授权`);
      }
      exactProject.lastAccessedAt = Date.now();
      if (scope === "forever") {
        exactProject.remembered = true;
        exactProject.readMode = "auto";
        this.projectSessionReadGrants.delete(exactProject.id);
        this.removeGrantsAtExactPath(canonical);
        this.save();
        this.notifyChanged();
        return { project: exactProject };
      }
      // 会话授权不修改项目持久化策略，也不进入授权目录表；auto 项目无需再记会话授权。
      if (exactProject.readMode === "auto") {
        return { project: exactProject };
      }
      const owners =
        this.projectSessionReadGrants.get(exactProject.id) ?? new Set<string>();
      owners.add(pairingId);
      this.projectSessionReadGrants.set(exactProject.id, owners);
      this.notifyChanged();
      return { project: exactProject };
    }

    const exactForever = this.findExactGrant(canonical, "forever");
    if (scope === "forever") {
      return { grant: this.upsertForeverDirectoryGrant(canonical) };
    }

    if (exactForever) {
      exactForever.lastAccessedAt = Date.now();
      return { grant: exactForever };
    }
    const existing = this.findExactGrant(canonical, "session", pairingId);
    if (existing) {
      existing.lastAccessedAt = Date.now();
      return { grant: existing };
    }
    const id = randomUUID();
    const grant: DirectoryGrantRecord = {
      id,
      rootPath: canonical,
      scope: "session",
      pairingId,
      createdAt: Date.now(),
      lastAccessedAt: Date.now(),
    };
    this.directoryGrants.set(id, grant);
    this.notifyChanged();
    return { grant };
  }

  /**
   * 安全页手动「添加授权目录」（forever）。与 grantDirectoryRead 不同：精确命中已登记
   * 项目时明确报错，绝不静默把 deny/ask 项目的权限翻成 auto；请用户前往「项目」页管理。
   */
  addDirectoryGrant(dirPath: string): DirectoryGrantRecord {
    const canonical = resolveCanonicalPath(dirPath);
    const redline = this.checkCombinedRedline(canonical);
    if (redline.blocked) {
      throw redlineError(redline);
    }
    const existingProject = this.findExactProject(canonical);
    if (existingProject) {
      throw new UserFacingError(
        "project.alreadyProject",
        `该目录已是已登记项目「${existingProject.name}」，请前往「项目」页管理其权限`,
        { name: existingProject.name }
      );
    }
    return this.upsertForeverDirectoryGrant(canonical);
  }

  listDirectoryGrantsWithStatus(): DirectoryGrantStatus[] {
    this.pruneExpiredWriteGrants();
    return [...this.directoryGrants.values()]
      .sort((a, b) => (b.lastAccessedAt ?? b.createdAt) - (a.lastAccessedAt ?? a.createdAt))
      .map((g) => ({
        ...g,
        exists: fs.existsSync(g.rootPath),
        writeRemainingMs:
          g.scope === "session" && g.pairingId
            ? this.getExactWriteRemainingMs(g.rootPath, g.pairingId)
            : this.getExactWriteRemainingMs(g.rootPath),
      }));
  }

  revokeDirectoryGrant(id: string): boolean {
    const grant = this.directoryGrants.get(id);
    if (!grant) return false;
    this.directoryGrants.delete(id);
    this.removeWriteGrantsForGrant(grant);
    if (grant.scope === "forever") {
      this.save();
    }
    this.notifyChanged();
    return true;
  }

  /** 一键升格：授权目录转为正式项目（同路径互斥，自动回收该路径上的授权目录记录）。
   * 升格前校验红线：授权目录落盘后被自定义红线覆盖时拒绝升格并保留原授权目录记录。 */
  promoteDirectoryGrantToProject(id: string): ProjectRecord | undefined {
    const grant = this.directoryGrants.get(id);
    if (!grant) return undefined;
    const canonical = grant.rootPath;
    const redline = this.checkCombinedRedline(canonical);
    if (redline.blocked) {
      throw redlineError(redline);
    }
    this.directoryGrants.delete(id);
    const existing = this.findExactProject(canonical);
    const project = existing ?? this.createProjectRecord(canonical);
    this.removeGrantsAtExactPath(canonical);
    this.projectSessionReadGrants.delete(project.id);
    this.save();
    this.notifyChanged();
    return project;
  }

  /** 统计当前 ask 项目根的会话级读取放行条目数（供安全页与清空按钮计数对齐）。 */
  getSessionProjectReadGrantCount(): number {
    let count = 0;
    for (const owners of this.projectSessionReadGrants.values()) {
      count += owners.size;
    }
    return count;
  }

  /** 按项目与配对列出 ask 项目根的会话读取放行，供授权中心逐条查看和收回。 */
  listProjectSessionReadGrants(): ProjectSessionReadGrantStatus[] {
    const result: ProjectSessionReadGrantStatus[] = [];
    for (const [projectId, owners] of this.projectSessionReadGrants) {
      const project = this.projects.get(projectId);
      if (!project) continue;
      for (const pairingId of owners) {
        result.push({
          projectId,
          projectName: project.name,
          rootPath: project.rootPath,
          pairingId,
        });
      }
    }
    return result.sort(
      (a, b) =>
        normalizeCompare(a.rootPath).localeCompare(normalizeCompare(b.rootPath)) ||
        a.pairingId.localeCompare(b.pairingId)
    );
  }

  /** 只收回指定项目根上指定配对的会话读取放行，不影响其他配对或项目策略。 */
  revokeProjectSessionReadGrant(projectId: string, pairingId: string): boolean {
    const owners = this.projectSessionReadGrants.get(projectId);
    if (!owners || !owners.delete(pairingId)) return false;
    if (!owners.size) this.projectSessionReadGrants.delete(projectId);
    this.notifyChanged();
    return true;
  }

  /**
   * 仅清空全部 session 授权目录与 ask 项目根的会话放行，不动 forever 与正式项目。
   * 同时清理挂在被清掉会话授权目录上的、属于该会话配对的临时写入，
   * 避免留下界面上无法收回的授权，也不牵连同目录其他配对的写入。
   */
  clearSessionDirectoryGrants(): number {
    let removed = 0;
    let writesTouched = false;
    const clearedSessionGrants: DirectoryGrantRecord[] = [];
    for (const grant of [...this.directoryGrants.values()]) {
      if (grant.scope === "session") {
        this.directoryGrants.delete(grant.id);
        clearedSessionGrants.push(grant);
        removed++;
      }
    }
    for (const grant of clearedSessionGrants) {
      if (this.removeWriteGrantsCoveredBySessionGrant(grant)) writesTouched = true;
    }
    for (const owners of this.projectSessionReadGrants.values()) {
      removed += owners.size;
    }
    this.projectSessionReadGrants.clear();
    if (removed > 0 || writesTouched) this.notifyChanged();
    return removed;
  }

  /** 清理磁盘上已不存在的普通授权目录（session 与 forever 均清理，不动正式项目）。 */
  pruneMissingDirectoryGrants(): number {
    let removed = 0;
    let foreverRemoved = false;
    for (const grant of [...this.directoryGrants.values()]) {
      if (fs.existsSync(grant.rootPath)) continue;
      this.directoryGrants.delete(grant.id);
      this.writeGrants.delete(normalizeCompare(grant.rootPath));
      removed++;
      if (grant.scope === "forever") foreverRemoved = true;
    }
    if (foreverRemoved) this.save();
    if (removed > 0) this.notifyChanged();
    return removed;
  }

  /** 清空全部普通授权目录、ask 项目根的会话放行与所有 30 分钟临时写入授权；保留全部正式项目及项目提示词。 */
  clearAllDirectoryGrants(): void {
    this.directoryGrants.clear();
    this.projectSessionReadGrants.clear();
    this.writeGrants.clear();
    this.save();
    this.notifyChanged();
  }

  touchProject(projectId: string): void {
    const p = this.projects.get(projectId);
    if (!p) return;
    p.lastAccessedAt = Date.now();
    if (p.remembered) {
      this.save();
    }
  }

  updateProject(projectId: string, patch: ProjectUpdatePatch): ProjectRecord | undefined {
    const project = this.projects.get(projectId);
    if (!project) return undefined;
    if (typeof patch.name === "string" && patch.name.trim()) {
      project.name = patch.name.trim().slice(0, 80);
    }
    if (typeof patch.projectPrompt === "string") {
      project.projectPrompt = patch.projectPrompt;
      const legacyMod = this.getLegacyProjectModule(projectId);
      if (legacyMod && legacyMod.content !== patch.projectPrompt) {
        legacyMod.content = patch.projectPrompt;
        legacyMod.revision += 1;
        legacyMod.updatedAt = Date.now();
        this.promptModules = sortPromptModules(this.promptModules);
      }
    }
    if (patch.readMode === "auto" || patch.readMode === "ask" || patch.readMode === "deny") {
      if (project.readMode !== patch.readMode || patch.readMode !== "auto") this.revokeBridgeContexts(projectId);
      project.readMode = patch.readMode;
      project.remembered = true;
      // 读取策略变化后，项目根目录上的会话放行不再可信，一并回收。
      this.projectSessionReadGrants.delete(projectId);
      this.removeGrantsAtExactPath(project.rootPath);
    }
    if (patch.writeMode === "ask" || patch.writeMode === "auto" || patch.writeMode === "deny") {
      project.writeMode = patch.writeMode;
      project.remembered = true;
      this.writeGrants.delete(normalizeCompare(project.rootPath));
    }
    if (patch.commandMode === "ask" || patch.commandMode === "deny") {
      project.commandMode = patch.commandMode;
      project.remembered = true;
    }
    if (Array.isArray(patch.enabledRepoGuides)) {
      const selected = patch.enabledRepoGuides;
      project.enabledRepoGuides = REPO_GUIDE_FILENAMES.filter((name) => selected.includes(name));
    }
    if (project.remembered) {
      this.save();
    }
    this.notifyChanged();
    return project;
  }

  /**
   * 移除项目工作区。默认同时收回该路径上的授权目录（session 与 forever）与临时写入；
   * keepReadGrant=true 时仅移出项目配置，并将该路径降级为 forever 普通授权目录。
   */
  removeProject(projectId: string, options?: { keepReadGrant?: boolean }): boolean {
    const existing = this.projects.get(projectId);
    if (!existing) return false;
    this.projects.delete(projectId);
    this.promptModules = this.promptModules.filter(
      (m) => !(m.scope === "project" && m.projectId === projectId)
    );
    this.revokeBridgeContexts(projectId);
    this.projectSessionReadGrants.delete(projectId);
    this.removeGrantsAtExactPath(existing.rootPath);
    this.writeGrants.delete(normalizeCompare(existing.rootPath));
    if (options?.keepReadGrant === true) {
      const canonical = existing.rootPath;
      if (!this.checkCombinedRedline(canonical).blocked) {
        // 降级产生的父级 forever 授权目录同样合并清理被覆盖的冗余子授权目录。
        this.upsertForeverDirectoryGrant(canonical);
        return true;
      }
    }
    this.save();
    this.notifyChanged();
    return true;
  }

  // ---- Timed write grants ---------------------------------------------------

  private pruneExpiredWriteGrants(): void {
    const now = Date.now();
    for (const [key, grants] of this.writeGrants) {
      for (const [owner, grant] of grants) {
        if (now >= grant.expiresAt) grants.delete(owner);
      }
      if (!grants.size) this.writeGrants.delete(key);
    }
  }

  /** 只读计算限时写入授权的锚定目录与对应界面行类型，规则与 `grantWrite30m` 实际签发一致。 */
  resolveWriteGrantAnchor(
    dirPath: string,
    pairingId = "local"
  ): { rootPath: string; kind: "project" | "directory" | "bare" } {
    const canonical = resolveCanonicalPath(dirPath);
    const project = this.findProjectForPath(canonical);
    if (project) return { rootPath: project.rootPath, kind: "project" };
    // 项目外优先锚定对该配对有效的最深授权目录（session 仅本配对），便于随授权目录行展示并收回。
    const grant = this.findDeepestDirectoryGrant(canonical, pairingId);
    if (grant) return { rootPath: grant.rootPath, kind: "directory" };
    return { rootPath: canonical, kind: "bare" };
  }

  /** 只读计算限时写入授权的锚定目录，规则与 `grantWrite30m` 实际签发完全一致。 */
  resolveWriteGrantRoot(dirPath: string, pairingId = "local"): string {
    return this.resolveWriteGrantAnchor(dirPath, pairingId).rootPath;
  }

  /**
   * 签发限时写入授权，返回实际签发的锚定目录与到期时刻。
   * `pinnedRootPath` 为审批浮窗已向用户展示并获同意的锚定目录：签发时优先沿用该目录（钉死承诺），
   * 且必须是目标目录的祖先/本身、不命中红线与禁止写入；若已失效则退回更小的目标父目录，绝不扩大范围。
   */
  grantWrite30m(
    dirPath: string,
    durationMinutes = 30,
    pairingId = "local",
    pinnedRootPath?: string
  ): TimedWriteGrant {
    const canonical = resolveCanonicalPath(dirPath);
    const redline = this.checkCombinedRedline(canonical);
    if (redline.blocked) {
      throw redlineError(redline);
    }
    const denial = this.getProjectPermissionDenial(canonical, "write");
    if (denial) {
      throw new Error(denial);
    }
    let rootToGrant: string;
    if (pinnedRootPath !== undefined) {
      const pinned = resolveCanonicalPath(pinnedRootPath);
      const pinnedUsable =
        isPathInside(canonical, pinned) &&
        !this.checkCombinedRedline(pinned).blocked &&
        !this.getProjectPermissionDenial(pinned, "write");
      rootToGrant = pinnedUsable ? pinned : canonical;
    } else {
      rootToGrant = this.resolveWriteGrantRoot(canonical, pairingId);
    }
    const minutes = Math.max(1, durationMinutes);
    const issued: TimedWriteGrant = {
      rootPath: rootToGrant,
      minutes,
      expiresAt: Date.now() + minutes * 60_000,
    };
    const key = normalizeCompare(rootToGrant);
    const grants = this.writeGrants.get(key) ?? new Map<string, TimedWriteGrant>();
    grants.set(pairingId, issued);
    this.writeGrants.set(key, grants);
    return issued;
  }

  getWriteRemainingMs(canonicalPath: string, pairingId?: string): number {
    if (this.checkCombinedRedline(canonicalPath).blocked) return 0;
    this.pruneExpiredWriteGrants();
    const now = Date.now();
    let maxRemaining = 0;
    for (const [rootLower, grants] of this.writeGrants) {
      if (isPathInside(canonicalPath, rootLower)) {
        // Only the desktop status view aggregates across pairings.
        const expiresAt =
          pairingId === undefined
            ? Math.max(...[...grants.values()].map((grant) => grant.expiresAt))
            : grants.get(pairingId)?.expiresAt ?? 0;
        const remaining = expiresAt - now;
        if (remaining > maxRemaining) {
          maxRemaining = remaining;
        }
      }
    }
    return maxRemaining;
  }

  /** 仅查看直接锚定在该目录上的临时写入余量，供目录授权行展示与逐条收回对齐。 */
  private getExactWriteRemainingMs(canonicalPath: string, pairingId?: string): number {
    if (this.checkCombinedRedline(canonicalPath).blocked) return 0;
    this.pruneExpiredWriteGrants();
    const grants = this.writeGrants.get(normalizeCompare(canonicalPath));
    if (!grants) return 0;
    const now = Date.now();
    const expiresAt =
      pairingId === undefined
        ? Math.max(0, ...[...grants.values()].map((grant) => grant.expiresAt))
        : grants.get(pairingId)?.expiresAt ?? 0;
    return Math.max(0, expiresAt - now);
  }

  /** 命中的限时写入授权中剩余最久的一条；没有则返回 null，供活动记录解释免弹窗原因。 */
  resolveTimedWriteGrant(canonicalPath: string, pairingId = "local"): TimedWriteGrant | null {
    if (this.checkCombinedRedline(canonicalPath).blocked) return null;
    this.pruneExpiredWriteGrants();
    const now = Date.now();
    let best: TimedWriteGrant | null = null;
    for (const [rootLower, grants] of this.writeGrants) {
      const grant = grants.get(pairingId);
      if (!grant || !isPathInside(canonicalPath, rootLower) || grant.expiresAt <= now) continue;
      if (!best || grant.expiresAt > best.expiresAt) best = grant;
    }
    return best;
  }

  /**
   * 列出全部仍在有效期内的临时写入授权，按锚定目录和配对逐条展示。
   * 包括没有项目或授权目录可锚定、只挂在目标目录本身上的写入许可。
   */
  listTimedWriteGrants(): TimedWriteGrantStatus[] {
    this.pruneExpiredWriteGrants();
    const now = Date.now();
    const result: TimedWriteGrantStatus[] = [];
    for (const grants of this.writeGrants.values()) {
      for (const [pairingId, grant] of grants) {
        if (grant.expiresAt <= now) continue;
        const project = this.findExactProject(grant.rootPath);
        const directory = project
          ? undefined
          : this.findDirectoryGrantAtExactPath(grant.rootPath, pairingId);
        const blocked =
          this.checkCombinedRedline(grant.rootPath).blocked ||
          this.getProjectPermissionDenial(grant.rootPath, "write") !== null;
        result.push({
          ...grant,
          pairingId,
          remainingMs: grant.expiresAt - now,
          anchorKind: project ? "project" : directory ? "directory" : "path",
          anchorId: project?.id ?? directory?.id,
          anchorName: project?.name ?? (directory ? (directory.scope === "session" ? "本次会话授权目录" : "长期授权目录") : "普通路径"),
          blocked,
        });
      }
    }
    return result.sort(
      (a, b) =>
        a.expiresAt - b.expiresAt ||
        normalizeCompare(a.rootPath).localeCompare(normalizeCompare(b.rootPath)) ||
        a.pairingId.localeCompare(b.pairingId)
    );
  }

  /** 只收回指定锚定目录上指定配对的临时写入，不动其他配对或读取授权本身。 */
  revokeTimedWriteGrant(rootPath: string, pairingId: string): boolean {
    const key = normalizeCompare(rootPath);
    const grants = this.writeGrants.get(key);
    if (!grants || !grants.delete(pairingId)) return false;
    if (!grants.size) this.writeGrants.delete(key);
    this.notifyChanged();
    return true;
  }

  isWriteApproved(canonicalPath: string, pairingId = "local"): boolean {
    return this.getWriteRemainingMs(canonicalPath, pairingId) > 0;
  }

  revokeWriteForProject(projectId: string): boolean {
    const project = this.projects.get(projectId);
    if (!project) return false;
    const removed = this.writeGrants.delete(normalizeCompare(project.rootPath));
    if (removed) this.notifyChanged();
    return removed;
  }

  revokeWriteForDirectoryGrant(id: string): boolean {
    const grant = this.directoryGrants.get(id);
    if (!grant) return false;
    const removed = this.removeWriteGrantsForGrant(grant);
    if (removed) this.notifyChanged();
    return removed;
  }

  // ---- Prompts & merged context --------------------------------------------

  getGlobalPrompt(): { prompt: string; enabled: boolean } {
    return { prompt: this.globalPrompt, enabled: this.globalPromptEnabled };
  }

  setGlobalPrompt(prompt: string, enabled: boolean): void {
    const validatedContent = validatePromptModuleContent(prompt);
    if (typeof enabled !== "boolean") throw new Error("启用状态必须是布尔值");
    const globalMod = this.promptModules.find((m) => m.sourceKind === "global_prompt");
    if (globalMod) {
      if (globalMod.content !== validatedContent || globalMod.enabled !== enabled) {
        globalMod.content = validatedContent;
        globalMod.enabled = enabled;
        globalMod.revision += 1;
        globalMod.updatedAt = Date.now();
        this.promptModules = sortPromptModules(this.promptModules);
      }
    } else {
      this.promptModules.push(this.createLegacyGlobalModule(validatedContent, enabled, Date.now()));
    }
    this.globalPrompt = validatedContent;
    this.globalPromptEnabled = enabled;
    this.save();
    this.notifyChanged();
  }

  // ---- Prompt modules ------------------------------------------------------

  listPromptModules(): PromptModule[] {
    return sortPromptModules(this.promptModules).map((m) => clonePromptModule(m));
  }

  getPromptModule(id: string): PromptModule | undefined {
    const found = this.promptModules.find((m) => m.id === id);
    return found ? clonePromptModule(found) : undefined;
  }

  addPromptModule(input: PromptModuleInput): PromptModule {
    if (!input || typeof input !== "object") throw new Error("模块参数无效");
    const scopeTarget = validatePromptModuleScopeAndTarget(
      input.scope ?? "global",
      input.projectId ?? null,
      (id) => this.projects.has(id)
    );
    const created = buildNewPromptModule(input, scopeTarget, Date.now());
    this.promptModules = sortPromptModules([...this.promptModules, created]);
    this.save();
    this.notifyChanged();
    return clonePromptModule(created);
  }

  updatePromptModule(id: string, patch: PromptModulePatch): PromptModule | undefined {
    const index = this.promptModules.findIndex((m) => m.id === id);
    if (index === -1) return undefined;
    if (!patch || typeof patch !== "object") throw new Error("模块修改参数无效");
    const current = this.promptModules[index];

    let title = current.title;
    if (patch.title !== undefined) title = validatePromptModuleTitle(patch.title);
    let content = current.content;
    if (patch.content !== undefined) {
      if (current.sourceKind === "file_reference" && patch.content !== current.content) {
        throw new Error(
          "文件引用模块的正文来自获批快照，不能直接编辑；请点击「检查来源差异」确认更新，或停用/删除撤销引用"
        );
      }
      content = validatePromptModuleContent(patch.content);
    }
    let maxChars = current.maxChars;
    if (patch.maxChars !== undefined) maxChars = validatePromptModuleMaxChars(patch.maxChars);
    let order = current.order;
    if (patch.order !== undefined) order = validatePromptModuleOrder(patch.order);
    let enabled = current.enabled;
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== "boolean") throw new Error("模块启停必须是布尔值");
      enabled = patch.enabled;
    }

    let scope = current.scope;
    let projectId = current.projectId;
    if (isFixedLegacyModule(current)) {
      const targetScope = patch.scope ?? current.scope;
      const targetProjectId =
        patch.projectId !== undefined ? patch.projectId : current.projectId;
      if (
        targetScope !== current.scope ||
        targetProjectId !== current.projectId
      ) {
        throw new Error(
          "旧全局/项目提示词模块的作用范围固定以保持兼容；可修改启停、排序、限长和正文，其他作用范围请新建模块"
        );
      }
    } else if (patch.scope !== undefined || patch.projectId !== undefined) {
      const nextScope = patch.scope ?? current.scope;
      const nextProjectId =
        patch.projectId !== undefined
          ? patch.projectId
          : patch.scope !== undefined && patch.scope !== "project"
            ? null
            : current.projectId;
      const resolved = validatePromptModuleScopeAndTarget(
        nextScope,
        nextProjectId,
        (pid) => this.projects.has(pid)
      );
      scope = resolved.scope;
      projectId = resolved.projectId;
    }

    const changed =
      title !== current.title ||
      content !== current.content ||
      maxChars !== current.maxChars ||
      order !== current.order ||
      enabled !== current.enabled ||
      scope !== current.scope ||
      projectId !== current.projectId;
    if (!changed) return clonePromptModule(current);

    const next: PromptModule = {
      ...current,
      title,
      content,
      maxChars,
      order,
      enabled,
      scope,
      projectId,
      revision: current.revision + 1,
      updatedAt: Date.now(),
    };
    const nextModules = [...this.promptModules];
    nextModules[index] = next;
    this.promptModules = sortPromptModules(nextModules);
    this.save();
    this.notifyChanged();
    return clonePromptModule(next);
  }

  deletePromptModule(id: string): boolean {
    const target = this.promptModules.find((m) => m.id === id);
    if (!target || !isDeletablePromptModule(target)) return false;
    this.promptModules = this.promptModules.filter((m) => m.id !== id);
    this.save();
    this.notifyChanged();
    return true;
  }

  /**
   * 捕获规范模块数组的内存快照（含正文、展示字段、revision 与来源配置），
   * 仅供桌面发布/回滚多文件事务的同步补偿恢复使用；不包含目录授权、项目权限或临时写入许可。
   */
  capturePromptModulesSnapshot(): PromptModule[] {
    return this.promptModules.map((m) => clonePromptModule(m));
  }

  /**
   * 把规范模块数组恢复至事务前快照并原子写回 hub-state.json（全程同步）。
   * 内部 save() 会先同步 globalPrompt 与各项目 projectPrompt 旧字段镜像，确保旧镜像一并还原。
   */
  restorePromptModulesSnapshot(modules: PromptModule[]): void {
    this.promptModules = modules.map((m) => clonePromptModule(m));
    this.save();
    this.notifyChanged();
  }

  /**
   * 在按 (order, 原数组位置) 排序后的模块序列中移动一位。
   * 通过交换数组位置并令移动项 order 等于相邻项 order，依靠稳定数组次序决胜，
   * 精确交换两项而不意外跨过中间的其他模块或固定锚点。
   */
  movePromptModule(id: string, direction: "up" | "down"): boolean {
    if (direction !== "up" && direction !== "down") throw new Error("移动方向必须是 up 或 down");
    const sorted = sortPromptModules(this.promptModules);
    const index = sorted.findIndex((m) => m.id === id);
    if (index === -1) return false;
    const target = direction === "up" ? index - 1 : index + 1;
    if (target < 0 || target >= sorted.length) return false;
    const neighbor = sorted[target];
    const moved: PromptModule = {
      ...sorted[index],
      order: neighbor.order,
      revision: sorted[index].revision + 1,
      updatedAt: Date.now(),
    };
    const reordered = [...sorted];
    reordered[index] = reordered[target];
    reordered[target] = moved;
    this.promptModules = sortPromptModules(reordered);
    this.save();
    this.notifyChanged();
    return true;
  }

  // ---- Controlled local Markdown source import / reference ----------------

  private getSourceRedlineReason(targetPath: string): string | null {
    const result = this.checkCombinedRedline(targetPath);
    return result.blocked ? result.reason ?? "路径命中红线规则" : null;
  }

  /** 读取来源文件元数据与摘录供导入前预览（不含完整正文），返回 SHA-256 与 realpath 供绑定确认。 */
  previewExternalSourceFile(filePath: string): ExternalSourcePreview {
    const result = readMarkdownSourceFile(filePath, (p) => this.getSourceRedlineReason(p));
    if (!result.ok) throw new Error(result.reason);
    const snap = result.snapshot;
    return {
      selectedPath: snap.selectedPath,
      realPath: snap.realPath,
      sizeBytes: snap.sizeBytes,
      charCount: [...snap.content].length,
      sha256: snap.sha256,
      excerpt:
        snap.content.length > EXTERNAL_SOURCE_EXCERPT_CHARS
          ? snap.content.slice(0, EXTERNAL_SOURCE_EXCERPT_CHARS)
          : snap.content,
      excerptTruncated: snap.content.length > EXTERNAL_SOURCE_EXCERPT_CHARS,
      headings: parseMarkdownSections(snap.content),
    };
  }

  /**
   * 从已预览核验的本机 Markdown 建立独立副本或受控文件引用。
   * 必须携带预览返回的 expectedSha256 与 expectedRealPath；重新读盘核对一致才创建模块。
   */
  importPromptModuleFromFile(input: ImportPromptModuleSourceInput): PromptModule {
    if (!input || typeof input !== "object") throw new Error("导入参数无效");
    if (input.mode !== "copy" && input.mode !== "reference") {
      throw new Error("导入方式必须是 copy（独立副本）或 reference（受控引用）");
    }
    if (
      typeof input.expectedSha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(input.expectedSha256) ||
      typeof input.expectedRealPath !== "string" ||
      !input.expectedRealPath
    ) {
      throw new Error("导入必须提供预览返回的 expectedSha256 与 expectedRealPath");
    }
    const result = readMarkdownSourceFile(input.sourcePath, (p) => this.getSourceRedlineReason(p));
    if (!result.ok) throw new Error(result.reason);
    const snap = result.snapshot;
    if (
      snap.sha256 !== input.expectedSha256 ||
      normalizePathKey(snap.realPath) !== normalizePathKey(input.expectedRealPath)
    ) {
      throw new Error("源文件在预览后已再次变化或路径已改指，已取消导入未审内容，请重新预览核对");
    }

    const defaultTitle = path.basename(
      snap.selectedPath,
      path.extname(snap.selectedPath)
    );
    const created = buildNewPromptModule(
      {
        title: input.title !== undefined && input.title.trim() ? input.title : defaultTitle,
        scope: input.scope ?? "projects",
        projectId: input.projectId ?? null,
        content: snap.content,
        enabled: true,
        ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
        ...(input.order !== undefined ? { order: input.order } : {}),
      },
      validatePromptModuleScopeAndTarget(
        input.scope ?? "projects",
        input.projectId ?? null,
        (id) => this.projects.has(id)
      ),
      Date.now()
    );
    const now = Date.now();
    const binding = {
      kind: input.mode === "copy" ? "file_copy" : "file_reference",
      selectedPath: snap.selectedPath,
      approvedRealPath: snap.realPath,
      selectedWasSymlink: snap.selectedWasSymlink,
      approvedSourceHash: snap.sha256,
      approvedContentHash: sha256Text(snap.content),
      approvedAt: now,
      approvedSourceMtimeMs: snap.mtimeMs,
    } as const;
    let initialContent = snap.content;
    let sectionSelection: PromptModule["sectionSelection"];
    if (input.selectors !== undefined) {
      const normalized = validateSectionSelectors(input.selectors);
      const ex = extractSectionsBySelectors(snap.content, normalized);
      if (!ex.ok) throw new Error(ex.reason);
      initialContent = validatePromptModuleContent(ex.text);
      sectionSelection = { selectors: normalized };
    }
    const withSource: PromptModule = {
      ...created,
      content: initialContent,
      sourceKind: input.mode === "copy" ? "file_copy" : "file_reference",
      source: {
        ...binding,
        kind: input.mode === "copy" ? "file_copy" : "file_reference",
        approvedContentHash: sha256Text(initialContent),
      },
      ...(sectionSelection ? { sectionSelection } : {}),
    };
    this.promptModules = sortPromptModules([...this.promptModules, withSource]);
    this.save();
    this.notifyChanged();
    return clonePromptModule(withSource);
  }

  /** 返回来源健康状态（只核对路径、链接身份与红线元数据，绝不读取源文件正文）。 */
  getPromptModuleSourceHealth(moduleOrId: string | PromptModule): PromptModuleSourceHealth | null {
    const module =
      typeof moduleOrId === "string"
        ? this.promptModules.find((m) => m.id === moduleOrId)
        : moduleOrId;
    if (!module || !module.source) return null;
    return checkBoundSourceHealth(module.source, (p) => this.getSourceRedlineReason(p));
  }

  /**
   * 检查模块来源差异：先做身份/链接/红线健康门禁，门禁通过才读取源文件并产出与
   * 当前获批正文的差异。异常状态只返回原获批正文与告警，绝不返回异常源内容。
   */
  inspectPromptModuleSource(moduleId: string): ModuleSourceInspection {
    const module = this.promptModules.find((m) => m.id === moduleId);
    if (!module) throw new Error("未找到该规范模块");
    if (!module.source) throw new Error("该模块不是文件副本或引用模块，没有外部来源");
    const source = module.source;
    const base = {
      moduleId: module.id,
      sourceKind: source.kind,
      selectedPath: source.selectedPath,
      approvedSourceHash: source.approvedSourceHash,
      approvedContent: module.content,
    };

    const health = checkBoundSourceHealth(source, (p) => this.getSourceRedlineReason(p));
    if (health.state !== "ok") {
      return {
        ...base,
        status: health.state,
        warning: health.warning,
        reason: health.warning,
      };
    }

    const read = readMarkdownSourceFile(source.selectedPath, (p) => this.getSourceRedlineReason(p));
    if (!read.ok) {
      const status =
        read.code === "not_absolute"
          ? "blocked"
          : read.code === "bad_extension"
            ? "blocked"
            : read.code;
      const warning =
        status === "blocked"
          ? `来源路径越界或命中红线/扩展名规则（${read.reason}），已停止读取；当前仍仅发送上次获批版本。`
          : `读取来源文件失败（${read.reason}）；已停止读取，当前仍仅发送上次获批版本。`;
      return {
        ...base,
        status,
        warning,
        reason: warning,
      };
    }
    const snap = read.snapshot;
    // 绑定目标 realpath 复核：与首次批准时的真实目标不一致视同改指。
    if (normalizePathKey(snap.realPath) !== normalizePathKey(source.approvedRealPath)) {
      const warning = `来源真实路径与获批目标不一致（${snap.realPath}），已停止读取来源正文，继续使用原获批版本。`;
      return { ...base, status: "link_changed", warning, reason: warning };
    }

    if (module.sectionSelection) {
      const ex = extractSectionsBySelectors(snap.content, module.sectionSelection.selectors);
      if (!ex.ok) {
        const sectionStatus =
          ex.status === "ambiguous"
            ? "section_ambiguous"
            : ex.status === "missing"
              ? "section_missing"
              : "section_missing";
        const warning = `${ex.reason} 当前仍仅发送上次获批正文。`;
        return {
          ...base,
          status: sectionStatus,
          warning,
          reason: warning,
          currentSourceHash: snap.sha256,
          candidateRealPath: snap.realPath,
          sizeBytes: snap.sizeBytes,
          ...(ex.issues.length > 0 ? { sectionIssues: ex.issues } : {}),
          headings: parseMarkdownSections(snap.content),
        };
      }
      const extractedChanged = ex.text !== module.content;
      const sourceFileChanged = snap.sha256 !== source.approvedSourceHash;
      return {
        ...base,
        status: extractedChanged ? "changed" : "ok",
        currentSourceHash: snap.sha256,
        candidateRealPath: snap.realPath,
        candidateContent: ex.text,
        sizeBytes: snap.sizeBytes,
        diff: diffLines(module.content, ex.text, { contextLines: 3 }),
        sourceChangedOutsideSelection: sourceFileChanged && !extractedChanged,
        ...(!extractedChanged && sourceFileChanged
          ? { note: "源文件有修改，但变化位于未选择的章节；所选章节获批正文无变化，不触发更新。" }
          : {}),
      };
    }

    const changed = snap.content !== module.content;
    return {
      ...base,
      status: changed ? "changed" : "ok",
      currentSourceHash: snap.sha256,
      candidateRealPath: snap.realPath,
      candidateContent: snap.content,
      sizeBytes: snap.sizeBytes,
      diff: diffLines(module.content, snap.content, { contextLines: 3 }),
    };
  }

  /**
   * 确认采用已审阅的来源候选版本：重新安全读盘，校验 realpath 与当前绑定一致且内容
   * 哈希严格等于审阅时看到的候选哈希后才写入模块正文；二次改源一律拒绝。
   */
  confirmPromptModuleSourceUpdate(
    moduleId: string,
    input: { expectedCandidateHash: string; expectedCandidateRealPath: string }
  ): PromptModule {
    const index = this.promptModules.findIndex((m) => m.id === moduleId);
    if (index === -1) throw new Error("未找到该规范模块");
    const current = this.promptModules[index];
    if (!current.source) throw new Error("该模块不是文件副本或引用模块");
    if (
      !input ||
      typeof input.expectedCandidateHash !== "string" ||
      typeof input.expectedCandidateRealPath !== "string"
    ) {
      throw new Error("确认更新必须提供审阅时的候选哈希与真实路径");
    }
    const source = current.source;
    const health = checkBoundSourceHealth(source, (p) => this.getSourceRedlineReason(p));
    if (health.state !== "ok") {
      throw new Error(health.warning ?? "来源当前异常，无法确认更新");
    }
    const read = readMarkdownSourceFile(source.selectedPath, (p) => this.getSourceRedlineReason(p));
    if (!read.ok) throw new Error(read.reason);
    const snap = read.snapshot;
    if (
      snap.sha256 !== input.expectedCandidateHash ||
      normalizePathKey(snap.realPath) !== normalizePathKey(input.expectedCandidateRealPath) ||
      normalizePathKey(snap.realPath) !== normalizePathKey(source.approvedRealPath)
    ) {
      throw new Error("源文件在差异审阅后再次变化或路径改指，已拒绝写入未审正文，请重新查看差异后再确认");
    }

    const now = Date.now();
    let nextContent = snap.content;
    if (current.sectionSelection) {
      const ex = extractSectionsBySelectors(snap.content, current.sectionSelection.selectors);
      if (!ex.ok) {
        // 绝不回退全文或写入部分章节候选：要求重新选择章节。
        throw new Error(ex.reason);
      }
      nextContent = ex.text;
    }
    const nextSource: PromptModule["source"] = {
      kind: source.kind,
      selectedPath: source.selectedPath,
      approvedRealPath: source.approvedRealPath,
      selectedWasSymlink: source.selectedWasSymlink,
      approvedSourceHash: snap.sha256,
      approvedContentHash: sha256Text(nextContent),
      approvedAt: now,
      approvedSourceMtimeMs: snap.mtimeMs,
    };
    const next: PromptModule = {
      ...current,
      content: nextContent,
      source: nextSource,
      revision: current.revision + 1,
      updatedAt: now,
    };
    const modules = [...this.promptModules];
    modules[index] = next;
    this.promptModules = sortPromptModules(modules);
    this.save();
    this.notifyChanged();
    return clonePromptModule(next);
  }

  /** 拒绝来源更新：只记录被拒绝候选哈希，绝不修改当前获批正文或模块版本号。 */
  rejectPromptModuleSourceUpdate(moduleId: string, rejectedHash?: string): PromptModule {
    const index = this.promptModules.findIndex((m) => m.id === moduleId);
    if (index === -1) throw new Error("未找到该规范模块");
    const current = this.promptModules[index];
    if (!current.source) throw new Error("该模块不是文件副本或引用模块");
    if (
      rejectedHash !== undefined &&
      (typeof rejectedHash !== "string" || !/^[0-9a-f]{64}$/.test(rejectedHash))
    ) {
      throw new Error("被拒绝的来源哈希格式无效");
    }
    const source: PromptModule["source"] = {
      ...current.source,
      ...(rejectedHash ? { lastRejectedHash: rejectedHash, lastRejectedAt: Date.now() } : {}),
    };
    const next: PromptModule = { ...current, source };
    const modules = [...this.promptModules];
    modules[index] = next;
    this.promptModules = sortPromptModules(modules);
    this.save();
    this.notifyChanged();
    return clonePromptModule(next);
  }

  // ---- Section selection / re-selection ------------------------------------

  /** 预览/快照用：仅当模块配置了章节选择时检查所选章节在当前源中是否缺失或歧义（不返回源正文）。 */
  getPromptModuleSectionWarning(module: PromptModule): string | null {
    if (!module.source || !module.sectionSelection) return null;
    const health = checkBoundSourceHealth(module.source, (p) => this.getSourceRedlineReason(p));
    if (health.state !== "ok") return null; // 文件级告警已由来源健康路径给出
    const read = readMarkdownSourceFile(module.source.selectedPath, (p) => this.getSourceRedlineReason(p));
    if (!read.ok) return null;
    const ex = extractSectionsBySelectors(read.snapshot.content, module.sectionSelection.selectors);
    if (ex.ok) return null;
    return `${ex.reason} 当前仍仅发送上次获批正文。`;
  }

  private mapSourceReadFailureToPreview(code: string): "missing" | "blocked" | "too_large" | "not_file" | "binary" {
    if (code === "missing") return "missing";
    if (code === "too_large") return "too_large";
    if (code === "not_file") return "not_file";
    if (code === "binary") return "binary";
    return "blocked";
  }

  /**
   * 预览章节范围变更（selectors 为 null 表示显式恢复整文件）：解析当前源并计算与模块当前正文的
   * 差异，返回哈希绑定供 applyPromptModuleSectionChange 确认；章节缺失/歧义时只返回标题树与问题列表。
   */
  previewPromptModuleSectionChange(
    moduleId: string,
    selectors: SectionSelector[] | null
  ): SectionChangePreview {
    const module = this.promptModules.find((m) => m.id === moduleId);
    if (!module) throw new Error("未找到该规范模块");
    if (!module.source) throw new Error("该模块不是文件来源模块，无法按来源章节选择");
    const source = module.source;
    const health = checkBoundSourceHealth(source, (p) => this.getSourceRedlineReason(p));
    if (health.state !== "ok") {
      return { status: health.state, reason: health.warning ?? "来源文件当前不可用" };
    }
    const read = readMarkdownSourceFile(source.selectedPath, (p) => this.getSourceRedlineReason(p));
    if (!read.ok) {
      return { status: this.mapSourceReadFailureToPreview(read.code), reason: read.reason };
    }
    const snap = read.snapshot;
    if (normalizePathKey(snap.realPath) !== normalizePathKey(source.approvedRealPath)) {
      return { status: "link_changed", reason: "来源链接或真实路径已改指，请重新导入或核对路径" };
    }
    const headings = parseMarkdownSections(snap.content);

    let normalized: SectionSelector[] | null = null;
    let nextContent = snap.content;
    if (selectors !== null) {
      try {
        normalized = validateSectionSelectors(selectors);
      } catch (err) {
        return {
          status: "selection_issue",
          reason: (err as Error).message,
          headings,
          sourceHash: snap.sha256,
        };
      }
      const ex = extractSectionsBySelectors(snap.content, normalized);
      if (!ex.ok) {
        return {
          status: "selection_issue",
          reason: ex.reason,
          issues: ex.issues,
          headings,
          sourceHash: snap.sha256,
        };
      }
      nextContent = ex.text;
    }

    return {
      status: "ready",
      selectors: normalized,
      sourceHash: snap.sha256,
      realPath: snap.realPath,
      nextContentHash: sha256Text(nextContent),
      nextContent,
      diff: diffLines(module.content, nextContent, { contextLines: 3 }),
      previousSelectors: module.sectionSelection?.selectors ? module.sectionSelection.selectors : null,
      headings,
    };
  }

  /**
   * 应用已预览确认过的章节选择：重新读盘并同时核对源文件哈希与提取后正文哈希，
   * 任一变化均拒绝写入；成功后更新 module.content 与 sectionSelection。
   */
  applyPromptModuleSectionChange(
    moduleId: string,
    input: ApplySectionSelectionInput
  ): PromptModule {
    const index = this.promptModules.findIndex((m) => m.id === moduleId);
    if (index === -1) throw new Error("未找到该规范模块");
    const current = this.promptModules[index];
    if (!current.source) throw new Error("该模块不是文件来源模块");
    if (
      !input ||
      typeof input.expectedSourceHash !== "string" ||
      !/^[0-9a-f]{64}$/.test(input.expectedSourceHash) ||
      typeof input.expectedNextContentHash !== "string" ||
      !/^[0-9a-f]{64}$/.test(input.expectedNextContentHash)
    ) {
      throw new Error("应用章节选择必须提供源哈希与预览正文哈希");
    }
    const source = current.source;
    const health = checkBoundSourceHealth(source, (p) => this.getSourceRedlineReason(p));
    if (health.state !== "ok") throw new Error(health.warning ?? "来源文件当前不可用");
    const read = readMarkdownSourceFile(source.selectedPath, (p) => this.getSourceRedlineReason(p));
    if (!read.ok) throw new Error(read.reason);
    const snap = read.snapshot;
    if (
      snap.sha256 !== input.expectedSourceHash ||
      normalizePathKey(snap.realPath) !== normalizePathKey(source.approvedRealPath)
    ) {
      throw new Error("源文件在章节差异预览后再次变化或路径已改指，请重新预览后再确认");
    }

    let nextContent = snap.content;
    let nextSelection: PromptModule["sectionSelection"] | undefined;
    if (input.selectors !== null) {
      const normalized = validateSectionSelectors(input.selectors);
      const ex = extractSectionsBySelectors(snap.content, normalized);
      if (!ex.ok) throw new Error(ex.reason);
      nextContent = ex.text;
      nextSelection = { selectors: normalized };
    }
    nextContent = validatePromptModuleContent(nextContent);
    if (sha256Text(nextContent) !== input.expectedNextContentHash) {
      throw new Error("提取后章节正文哈希与预览不一致，已拒绝写入");
    }

    const now = Date.now();
    const next: PromptModule = {
      ...current,
      content: nextContent,
      source: {
        ...source,
        approvedSourceHash: snap.sha256,
        approvedContentHash: sha256Text(nextContent),
        approvedAt: now,
        approvedSourceMtimeMs: snap.mtimeMs,
        lastRejectedHash: undefined,
        lastRejectedAt: undefined,
      },
      revision: current.revision + 1,
      updatedAt: now,
    };
    // 清理可选字段避免写入 undefined。
    const cleanedSource: NonNullable<PromptModule["source"]> = {
      kind: next.source!.kind,
      selectedPath: next.source!.selectedPath,
      approvedRealPath: next.source!.approvedRealPath,
      selectedWasSymlink: next.source!.selectedWasSymlink,
      approvedSourceHash: next.source!.approvedSourceHash,
      approvedContentHash: next.source!.approvedContentHash,
      approvedAt: next.source!.approvedAt,
      approvedSourceMtimeMs: next.source!.approvedSourceMtimeMs,
    };
    next.source = cleanedSource;
    if (nextSelection) next.sectionSelection = nextSelection;
    else delete next.sectionSelection;

    const modules = [...this.promptModules];
    modules[index] = next;
    this.promptModules = sortPromptModules(modules);
    this.save();
    this.notifyChanged();
    return clonePromptModule(next);
  }

  getCustomRedlines(): string[] {
    return [...this.customRedlines];
  }

  setCustomRedlines(patterns: string[]): void {
    this.customRedlines = patterns.map((p) => p.trim()).filter(Boolean);
    for (const project of this.projects.values()) {
      if (this.checkCombinedRedline(project.rootPath).blocked) this.revokeBridgeContexts(project.id);
    }
    this.save();
    this.notifyChanged();
  }

  buildMergedContext(project?: ProjectRecord, fallbackDir?: string): {
    globalPrompt: string | null;
    projectPrompt: string | null;
    repoGuides: RepoGuideContent[];
    mergedText: string;
  } {
    const globalPrompt =
      this.globalPromptEnabled && this.globalPrompt.trim() ? this.globalPrompt.trim() : null;
    const legacyProjectMod = project ? this.getLegacyProjectModule(project.id) : undefined;
    const projectPrompt =
      project &&
      (!legacyProjectMod || legacyProjectMod.enabled) &&
      project.projectPrompt.trim()
        ? project.projectPrompt.trim()
        : null;
    const targetRoot = project?.rootPath ?? fallbackDir;
    const enabledGuides = project ? project.enabledRepoGuides : [...REPO_GUIDE_FILENAMES];

    const repoGuides: RepoGuideContent[] = [];
    if (targetRoot && fs.existsSync(targetRoot)) {
      for (const name of enabledGuides) {
        const candidate = path.join(targetRoot, name);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            const raw = fs.readFileSync(candidate);
            const originalBytes = raw.byteLength;
            const truncated = originalBytes > MAX_GUIDE_BYTES;
            const kept = raw.subarray(0, MAX_GUIDE_BYTES);
            let cutAtLine: number | null = null;
            if (truncated) {
              cutAtLine = 1;
              for (const byte of kept) {
                if (byte === 0x0a) cutAtLine++;
              }
            }
            const text = kept.toString("utf8").trim();
            if (text) {
              repoGuides.push({
                file: name,
                content: text,
                truncated,
                originalBytes,
                keptBytes: kept.byteLength,
                limitBytes: MAX_GUIDE_BYTES,
                cutAtLine,
              });
            }
          }
        } catch {
          // Skip unreadable repo guide files.
        }
      }
    }

    const sections: string[] = [];
    if (globalPrompt) {
      sections.push(`## 全局提示词\n${globalPrompt}`);
    }
    if (project) {
      sections.push(`## 当前项目\n名称: ${project.name}\n路径: ${project.rootPath}`);
    } else if (fallbackDir) {
      sections.push(`## 当前目录\n路径: ${fallbackDir}`);
    }
    if (projectPrompt) {
      sections.push(`## 项目专属提示词\n${projectPrompt}`);
    }
    for (const guide of repoGuides) {
      sections.push(
        `## 仓库规范文件 (${guide.file}${guide.truncated ? "，已截断" : ""})\n${guide.content}`
      );
    }

    return {
      globalPrompt,
      projectPrompt,
      repoGuides,
      mergedText: sections.join("\n\n"),
    };
  }

  // ---- Snapshots & Activity Log --------------------------------------------

  listProjectsWithStatus(): Array<
    ProjectRecord & { writeRemainingMs: number; repoGuides: RepoGuideStatus[] }
  > {
    this.pruneExpiredWriteGrants();
    return [...this.projects.values()]
      .sort((a, b) => (b.lastAccessedAt ?? b.createdAt) - (a.lastAccessedAt ?? a.createdAt))
      .map((p) => ({
        ...p,
        writeRemainingMs: p.writeMode === "ask" ? this.getWriteRemainingMs(p.rootPath) : 0,
        repoGuides: inspectRepoGuides(p.rootPath, p.enabledRepoGuides),
      }));
  }

  recordActivity(entry: Omit<ActivityEntry, "id" | "timestamp">): ActivityEntry {
    const full: ActivityEntry = {
      id: randomUUID(),
      timestamp: Date.now(),
      ...entry,
    };
    this.activityLog.unshift(full);
    if (this.activityLog.length > MAX_ACTIVITY_ENTRIES) {
      this.activityLog.length = MAX_ACTIVITY_ENTRIES;
    }
    this.scheduleActivitySave();
    return full;
  }

  attachActivityResult(ids: readonly string[], patch: ActivityResultPatch): void {
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    let changed = false;
    for (const entry of this.activityLog) {
      if (!idSet.has(entry.id)) continue;
      if (patch.responsePreview !== undefined) entry.responsePreview = patch.responsePreview;
      if (patch.responseChars !== undefined) entry.responseChars = patch.responseChars;
      if (patch.responseTruncated !== undefined) entry.responseTruncated = patch.responseTruncated;
      entry.durationMs = patch.durationMs;
      entry.metrics = patch.metrics;
      changed = true;
    }
    if (changed) this.scheduleActivitySave();
  }

  getActivityLog(): ActivityEntry[] {
    return [...this.activityLog];
  }

  private loadActivities(): ActivityEntry[] {
    try {
      if (!fs.existsSync(this.activityFilePath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.activityFilePath, "utf8")) as Partial<PersistedActivityLog>;
      if (parsed.version !== 1 || !Array.isArray(parsed.entries)) return [];
      return parsed.entries
        .filter(
          (entry): entry is ActivityEntry =>
            Boolean(entry) &&
            typeof entry.id === "string" &&
            typeof entry.timestamp === "number" &&
            typeof entry.tool === "string" &&
            typeof entry.target === "string" &&
            typeof entry.summary === "string"
        )
        .slice(0, MAX_ACTIVITY_ENTRIES);
    } catch {
      // Corrupt activity-log.json must never block hub startup.
      return [];
    }
  }

  private scheduleActivitySave(): void {
    this.activityDirty = true;
    if (this.activitySaveTimer) return;
    this.activitySaveTimer = setTimeout(() => {
      this.activitySaveTimer = null;
      this.flushActivities();
    }, ACTIVITY_SAVE_DEBOUNCE_MS);
    this.activitySaveTimer.unref?.();
  }

  flushActivities(): void {
    if (this.activitySaveTimer) {
      clearTimeout(this.activitySaveTimer);
      this.activitySaveTimer = null;
    }
    if (!this.activityDirty) return;
    this.activityDirty = false;
    const payload: PersistedActivityLog = {
      version: 1,
      entries: this.activityLog.slice(0, MAX_ACTIVITY_ENTRIES),
    };
    try {
      writeFileAtomic(this.activityFilePath, JSON.stringify(payload, null, 2));
    } catch {
      // Disk write failures must never break an in-flight MCP tool response.
    }
  }
}
