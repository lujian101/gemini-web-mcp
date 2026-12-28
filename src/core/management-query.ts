import path from "node:path";
import type { HubService } from "./hub-service.js";
import { MANAGEMENT_CAPABILITIES, type ManagementCapability, type ManagementIdentity } from "./local-management-auth.js";
import { isPromptModuleApplicable, type PromptModule } from "./prompt-modules.js";
import {
  buildRuntimeEnvironmentContext,
  type RuntimeEnvironmentFieldId,
  type RuntimeEnvironmentSnapshot,
} from "./runtime-environment.js";
import { buildToolchainContext, type ToolchainSnapshot, type ToolchainSuggestionMap } from "./toolchain.js";
import type { ActivityEntry, ProjectRecord, ProjectStore } from "./projects.js";
import { redactActivityCredentials } from "./activity-preview.js";
import type { ContextPreviewTarget } from "./context-preview.js";
import { HUB_VERSION } from "../version.js";

export class ManagementQueryError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly extra?: Record<string, unknown>
  ) {
    super(message);
    this.name = "ManagementQueryError";
  }
}

export interface ManagementActivityFilter {
  projectId?: string;
  tool?: string;
  execution?: string;
  status?: string;
  limit?: number;
}

export interface ManagementDeps {
  projectStore: ProjectStore;
  getRuntimeEnvironmentSnapshot: () => RuntimeEnvironmentSnapshot;
  getRuntimeEnvironmentFields: () => RuntimeEnvironmentFieldId[];
  getToolchainSnapshot: () => ToolchainSnapshot | null;
  getToolchainSuggestions: () => ToolchainSuggestionMap;
  previewContext: (target: ContextPreviewTarget) => ReturnType<HubService["previewContext"]>;
  now?: () => number;
}

const CAPABILITY_DESCRIPTIONS: Record<ManagementCapability, string> = {
  "environment:read": "读取按桌面勾选过滤后的执行环境摘要、开发工具探测版本与人工建议（不含环境变量或令牌）",
  "modules:read": "读取作用范围内规范模块的正文、版本号与来源元数据（模块正文能力）",
  "context:read": "读取指定全局或获准项目的最终上下文预览正文与章节分析（最终上下文正文能力；未同时授予 activities:read 时不含活动返回预览）",
  "activities:read": "读取按项目范围裁剪并二次脱敏的活动记录（活动能力，不含模块或项目提示词正文）",
  "drafts:propose": "提交与查看本令牌自己提出的规范草稿（不含批准、发布、回滚或修改生效正文能力）",
};

const CREDENTIAL_KV_PATTERN =
  /([A-Za-z0-9_-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|AUTHORIZATION|COOKIE|CREDENTIAL|PRIVATE_KEY)[A-Za-z0-9_-]*)(["']?\s*[:=]\s*["']?)([^\s"',;\\}]{3,})/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const GOOGLE_COOKIE_PATTERN = /(__Secure-[A-Za-z0-9_-]+\s*=\s*)[^\s;"']+/gi;
const KNOWN_SECRET_TOKEN_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|gwm_local_[A-Za-z0-9_-]{10,}|gemadmin_[A-Za-z0-9_-]{10,})\b/g;
const SENSITIVE_KEY_PATTERN = /pairing|token|secret|cookie|credential|password|adminToken|privateKey/i;

/** 管理出口二次凭据脱敏：即使活动或正文片段里出现凭据样式字符串，也先遮蔽再返回。 */
export function redactManagementText(text: string): string {
  if (!text) return text;
  return redactActivityCredentials(text)
    .replace(BEARER_PATTERN, "Bearer ••••••••")
    .replace(GOOGLE_COOKIE_PATTERN, "$1••••••••")
    .replace(CREDENTIAL_KV_PATTERN, "$1$2••••••••")
    .replace(KNOWN_SECRET_TOKEN_PATTERN, "••••••••");
}

/** 递归白名单式脱敏 JSON 值：删除敏感键名并脱敏字符串值，防止意外字段带出令牌或 Cookie。 */
export function sanitizeManagementJson(value: unknown, depth = 0): unknown {
  if (depth > 10) return "[层级过深已省略]";
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return redactManagementText(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeManagementJson(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) continue;
      out[key] = sanitizeManagementJson(entry, depth + 1);
    }
    return out;
  }
  return String(value);
}

function sanitizeActivityEntry(entry: ActivityEntry, inferredProjectId: string | null) {
  return {
    id: entry.id,
    timestamp: entry.timestamp,
    tool: entry.tool,
    operationType: entry.operationType,
    target: redactManagementText(entry.target),
    ...(entry.projectName ? { projectName: redactManagementText(entry.projectName) } : {}),
    inferredProjectId,
    status: entry.status,
    approvalSource: entry.approvalSource,
    waitMs: entry.waitMs,
    summary: redactManagementText(entry.summary),
    ...(entry.decision !== undefined
      ? { decision: sanitizeManagementJson(entry.decision) as Record<string, unknown> }
      : {}),
    ...(entry.execution ? { execution: entry.execution } : {}),
    ...(entry.argsPreview !== undefined ? { argsPreview: redactManagementText(entry.argsPreview) } : {}),
    ...(entry.responsePreview !== undefined
      ? { responsePreview: redactManagementText(entry.responsePreview) }
      : {}),
    ...(entry.responseChars !== undefined ? { responseChars: entry.responseChars } : {}),
    ...(entry.responseTruncated !== undefined ? { responseTruncated: entry.responseTruncated } : {}),
    ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
    ...(entry.metrics !== undefined
      ? { metrics: sanitizeManagementJson(entry.metrics) as Record<string, string | number> }
      : {}),
  };
}

const SYNTAX_ERROR_PATTERN =
  /SyntaxError|unexpected token|ParseError|Invalid syntax|CommandNotFoundException|not recognized|无法识别|无法加载|Unexpected token/i;

/**
 * 管理只读查询服务：承载全部能力裁剪、项目作用域隔离与脱敏逻辑。
 * HTTP 管理路由与后续管理 MCP 工具都调用本服务，保证两端权限与返回内容一致。
 */
export class ManagementQueryService {
  private readonly now: () => number;

  constructor(private readonly deps: ManagementDeps) {
    this.now = deps.now ?? Date.now;
  }

  private requireCap(identity: ManagementIdentity, capability: ManagementCapability): void {
    if (!identity.capabilities.includes(capability)) {
      throw new ManagementQueryError(
        403,
        "insufficient_capability",
        `该管理身份未授予所需能力：${capability}`,
        {
          requiredCapability: capability,
          grantedCapabilities: [...identity.capabilities],
        }
      );
    }
  }

  private getScopedProject(identity: ManagementIdentity, projectId: string): ProjectRecord {
    const project = this.deps.projectStore.getProject(projectId);
    if (!project) {
      throw new ManagementQueryError(404, "project_not_found", "未找到指定的已登记项目");
    }
    if (identity.allowedProjectIds !== null && !identity.allowedProjectIds.includes(projectId)) {
      throw new ManagementQueryError(
        403,
        "project_out_of_scope",
        "目标项目不在该管理身份获准的项目范围内，已拒绝读取且不返回项目内容"
      );
    }
    return project;
  }

  private resolveOptionalProject(identity: ManagementIdentity, projectId?: string): ProjectRecord | undefined {
    if (projectId === undefined || projectId === null) return undefined;
    if (typeof projectId !== "string" || !projectId.trim()) {
      throw new ManagementQueryError(400, "invalid_project_id", "projectId 必须是非空字符串");
    }
    return this.getScopedProject(identity, projectId.trim());
  }

  private toPublicProject(project: ProjectRecord) {
    return {
      id: project.id,
      name: project.name,
      rootPath: project.rootPath,
      readMode: project.readMode,
      writeMode: project.writeMode,
      commandMode: project.commandMode,
    };
  }

  private versionInfo(extra: Record<string, unknown> = {}) {
    return { apiVersion: "1", hubVersion: HUB_VERSION, ...extra };
  }

  private computeEnvironmentGaps(
    fields: readonly RuntimeEnvironmentFieldId[],
    runtimeSnapshot: RuntimeEnvironmentSnapshot,
    toolchainSnapshot: ToolchainSnapshot | null,
    sampleFailureText?: string
  ): string[] {
    const gaps: string[] = [];
    if (!fields.includes("interpreter")) {
      gaps.push(
        "「解释器及版本」字段未勾选启用（当前未启用）：模型调用 load_project_context 时无法获知实际命令解释器及版本，可能写出其他解释器语法的命令"
      );
    } else if (runtimeSnapshot.interpreter.status !== "ok" || !runtimeSnapshot.interpreter.version) {
      gaps.push(
        `解释器 ${runtimeSnapshot.interpreter.program} 的版本探测结果为未知（status=${runtimeSnapshot.interpreter.status}）：建议在桌面「安全与权限」刷新执行环境探测，并在规范中补充非交互兼容写法`
      );
    }
    if (!fields.includes("encoding")) {
      gaps.push("「编码」字段未勾选启用（当前未启用）：模型无法从上下文获知输出与 Python UTF-8 编码限制");
    }
    if (!fields.includes("limits")) {
      gaps.push("「执行限制」字段未勾选启用（当前未启用）：模型无法从上下文获知非交互、超时与输出截断限制");
    }
    if (toolchainSnapshot) {
      for (const tool of toolchainSnapshot.tools) {
        if (tool.status !== "ok" || !tool.version) {
          gaps.push(
            `开发工具 ${tool.label} 当前勾选发送但探测状态为 ${tool.status}（版本 ${tool.version ?? "未知"}）：模型若按已安装该工具特定版本编写命令会失败`
          );
        }
      }
    }
    if (sampleFailureText && SYNTAX_ERROR_PATTERN.test(sampleFailureText)) {
      gaps.push(
        "失败命令返回中含语法错误或命令无法识别的特征文本：建议对照本机实际命令解释器版本核对命令语法，并在对应项目规范模块中补充适配当前解释器版本的写法"
      );
    }
    return gaps;
  }

  getOverview(identity: ManagementIdentity) {
    const projects = this.deps.projectStore
      .listProjectsWithStatus()
      .filter(
        (p) => identity.allowedProjectIds === null || identity.allowedProjectIds.includes(p.id)
      )
      .map((p) => this.toPublicProject(p));
    return {
      version: this.versionInfo({ generatedAt: this.now() }),
      principal: { ...identity },
      projects,
      capabilityCatalog: MANAGEMENT_CAPABILITIES.map((id) => ({
        id,
        description: CAPABILITY_DESCRIPTIONS[id],
        granted: identity.capabilities.includes(id),
      })),
    };
  }

  getEnvironment(identity: ManagementIdentity, projectId?: string) {
    this.requireCap(identity, "environment:read");
    const project = this.resolveOptionalProject(identity, projectId);
    const fields = this.deps.getRuntimeEnvironmentFields();
    const runtimeSnapshot = this.deps.getRuntimeEnvironmentSnapshot();
    const runtimeEnvironment = buildRuntimeEnvironmentContext(runtimeSnapshot, fields);
    const toolchainSnapshot = this.deps.getToolchainSnapshot();
    const toolchain = toolchainSnapshot
      ? buildToolchainContext(toolchainSnapshot, this.deps.getToolchainSuggestions())
      : null;
    return {
      version: this.versionInfo({
        runtimeObservedAt: runtimeSnapshot.observedAt,
        toolchainObservedAt: toolchainSnapshot?.observedAt ?? null,
      }),
      project: project ? this.toPublicProject(project) : null,
      environmentFieldsEnabled: [...fields],
      runtimeEnvironment: runtimeEnvironment
        ? {
            observedAt: runtimeEnvironment.observedAt,
            source: runtimeEnvironment.source,
            status: runtimeEnvironment.status,
            fields: runtimeEnvironment.fields,
            sectionText: runtimeEnvironment.sectionText,
          }
        : null,
      toolchain: toolchain
        ? {
            observedAt: toolchain.observedAt,
            source: toolchain.source,
            tools: toolchain.tools.map((t) => ({
              id: t.id,
              label: t.label,
              status: t.status,
              version: t.version,
              source: t.source,
              observedAt: t.observedAt,
              ...(t.suggestion ? { suggestion: { text: redactManagementText(t.suggestion.text), source: "manual", updatedAt: t.suggestion.updatedAt } } : {}),
            })),
            sectionText: redactManagementText(toolchain.sectionText),
          }
        : null,
      gaps: this.computeEnvironmentGaps(fields, runtimeSnapshot, toolchainSnapshot),
    };
  }

  private mapModuleForRead(module: PromptModule) {
    return {
      id: module.id,
      title: module.title,
      sourceKind: module.sourceKind,
      scope: module.scope,
      projectId: module.projectId,
      content: module.content,
      enabled: module.enabled,
      order: module.order,
      maxChars: module.maxChars,
      revision: module.revision,
      createdAt: module.createdAt,
      updatedAt: module.updatedAt,
      ...(module.sectionSelection
        ? { sectionSelection: sanitizeManagementJson(module.sectionSelection) }
        : {}),
      ...(module.source
        ? {
            source: {
              kind: module.source.kind,
              selectedPath: module.source.selectedPath,
              approvedSourceHash: module.source.approvedSourceHash,
              approvedAt: module.source.approvedAt,
            },
          }
        : {}),
    };
  }

  listModules(identity: ManagementIdentity, projectId?: string) {
    this.requireCap(identity, "modules:read");
    const project = this.resolveOptionalProject(identity, projectId);
    const scope = project ? "project" : "global";
    const modules = this.deps.projectStore
      .listPromptModules()
      .filter((m) => isPromptModuleApplicable(m, scope, project?.id))
      .filter(
        (m) =>
          m.scope !== "project" ||
          (m.projectId !== null &&
            (identity.allowedProjectIds === null || identity.allowedProjectIds.includes(m.projectId)))
      )
      .map((m) => this.mapModuleForRead(m));
    return {
      version: this.versionInfo({
        revisions: Object.fromEntries(modules.map((m) => [m.id, m.revision])),
      }),
      project: project ? this.toPublicProject(project) : null,
      modules,
    };
  }

  getContext(identity: ManagementIdentity, projectId?: string) {
    this.requireCap(identity, "context:read");
    const target: ContextPreviewTarget = projectId
      ? { kind: "project", projectId: this.getScopedProject(identity, projectId).id }
      : { kind: "global" };
    // previewContext 为纯只读：不弹审批、不写活动、不签发项目或桥接会话上下文。
    const preview = this.deps.previewContext(target);
    const canReadActivities = identity.capabilities.includes("activities:read");
    const lastActual = preview.lastActualReturn;
    return {
      version: this.versionInfo({ generatedAt: preview.generatedAt }),
      target: preview.target,
      status: preview.status,
      ...(preview.reason ? { reason: preview.reason } : {}),
      access: preview.access,
      warnings: preview.warnings.map(redactManagementText),
      sections: preview.sections.map((s) => ({
        order: s.order,
        kind: s.kind,
        label: s.label,
        source: s.source,
        nature: s.nature,
        ...(s.sourcePath ? { sourcePath: s.sourcePath } : {}),
        ...(s.moduleId ? { moduleId: s.moduleId } : {}),
        text: s.text,
        chars: s.chars,
        bytes: s.bytes,
        lines: s.lines,
        estimatedTokens: s.estimatedTokens,
        truncated: s.truncated,
        ...(s.truncation ? { truncation: s.truncation } : {}),
        mergedStartLine: s.mergedStartLine,
      })),
      mergedText: preview.mergedText,
      usage: preview.usage,
      truncations: preview.truncations,
      duplicates: preview.duplicates,
      conflicts: preview.conflicts,
      duplicateSummary: preview.duplicateSummary,
      observability: preview.observability,
      ...(canReadActivities
        ? {
            lastActualReturn: {
              ...lastActual,
              ...(lastActual.target ? { target: redactManagementText(lastActual.target) } : {}),
              ...(lastActual.summary ? { summary: redactManagementText(lastActual.summary) } : {}),
              ...(lastActual.responsePreview
                ? { responsePreview: redactManagementText(lastActual.responsePreview) }
                : {}),
            },
          }
        : {}),
      ...(canReadActivities
        ? {}
        : {
            activityEvidenceOmitted:
              "当前身份未授予 activities:read 能力，已省略最近一次实际调用记录与返回预览。",
          }),
    };
  }

  /**
   * 活动归属到唯一项目 ID：优先按 target 绝对路径落在哪个已登记项目根内（最深匹配），
   * 否则在 projectName 全局唯一时按唯一名称归属；无法唯一归属返回 null（视为全局/未归属）。
   */
  private inferActivityProjectId(
    entry: ActivityEntry,
    allProjects: ProjectRecord[]
  ): string | null {
    if (entry.target && path.isAbsolute(entry.target)) {
      const owner = this.deps.projectStore.findProjectForPath(entry.target);
      if (owner) return owner.id;
    }
    if (entry.projectName) {
      const named = allProjects.filter((p) => p.name === entry.projectName);
      if (named.length === 1) return named[0].id;
    }
    return null;
  }

  private filterActivitiesForIdentity(
    identity: ManagementIdentity,
    options: ManagementActivityFilter
  ): { project: ProjectRecord | undefined; inferredIds: Array<{ entry: ActivityEntry; inferredProjectId: string | null }> } {
    this.requireCap(identity, "activities:read");
    const project = this.resolveOptionalProject(identity, options.projectId);
    const allProjects = this.deps.projectStore.listProjectsWithStatus();
    const nonAllowedRoots = allProjects
      .filter((p) => identity.allowedProjectIds !== null && !identity.allowedProjectIds.includes(p.id))
      .map((p) => p.rootPath);
    const nonAllowedNames = new Set(
      allProjects
        .filter((p) => identity.allowedProjectIds !== null && !identity.allowedProjectIds.includes(p.id))
        .map((p) => p.name)
    );

    const matched: Array<{ entry: ActivityEntry; inferredProjectId: string | null }> = [];
    for (const entry of this.deps.projectStore.getActivityLog()) {
      const inferredProjectId = this.inferActivityProjectId(entry, allProjects);
      if (project) {
        if (inferredProjectId !== project.id) continue;
      } else {
        const isAllowedProjectEntry =
          inferredProjectId !== null &&
          (identity.allowedProjectIds === null || identity.allowedProjectIds.includes(inferredProjectId));
        if (!isAllowedProjectEntry) {
          if (!identity.includeGlobalActivities || inferredProjectId !== null) continue;
          // 未归属活动只有在明确允许全局活动且不提及未授权项目路径/名称时才放行。
          if (entry.projectName && nonAllowedNames.has(entry.projectName)) continue;
          const blob = `${entry.target}\n${entry.argsPreview ?? ""}`;
          if (nonAllowedRoots.some((root) => blob.includes(root))) continue;
        }
      }
      if (options.tool && entry.tool !== options.tool) continue;
      if (options.execution && (entry.execution ?? "unknown") !== options.execution) continue;
      if (options.status && entry.status !== options.status) continue;
      matched.push({ entry, inferredProjectId });
    }
    return { project, inferredIds: matched };
  }

  /**
   * 供草稿引用依据校验：返回给定 ID 中确实存在且对该身份可见（具备 activities:read 且在项目范围内）的活动条目。
   * 调用方比对返回数量与请求 ID 数量即可识别不存在的或越权的 ID。
   */
  getVisibleActivitiesForIds(identity: ManagementIdentity, ids: readonly string[]): ActivityEntry[] {
    this.requireCap(identity, "activities:read");
    const wanted = new Set(ids);
    const allProjects = this.deps.projectStore.listProjectsWithStatus();
    const nonAllowedRoots = allProjects
      .filter((p) => identity.allowedProjectIds !== null && !identity.allowedProjectIds.includes(p.id))
      .map((p) => p.rootPath);
    const nonAllowedNames = new Set(
      allProjects
        .filter((p) => identity.allowedProjectIds !== null && !identity.allowedProjectIds.includes(p.id))
        .map((p) => p.name)
    );
    const found = new Map<string, ActivityEntry>();
    for (const entry of this.deps.projectStore.getActivityLog()) {
      if (!wanted.has(entry.id) || found.has(entry.id)) continue;
      const inferredProjectId = this.inferActivityProjectId(entry, allProjects);
      const isAllowedProjectEntry =
        inferredProjectId !== null &&
        (identity.allowedProjectIds === null || identity.allowedProjectIds.includes(inferredProjectId));
      if (!isAllowedProjectEntry) {
        if (!identity.includeGlobalActivities || inferredProjectId !== null) continue;
        if (entry.projectName && nonAllowedNames.has(entry.projectName)) continue;
        const blob = `${entry.target}\n${entry.argsPreview ?? ""}`;
        if (nonAllowedRoots.some((root) => blob.includes(root))) continue;
      }
      found.set(entry.id, entry);
    }
    const result: ActivityEntry[] = [];
    for (const id of ids) {
      const entry = found.get(id);
      if (entry) result.push(entry);
    }
    return result;
  }

  listActivities(identity: ManagementIdentity, options: ManagementActivityFilter = {}) {
    const rawLimit = options.limit ?? 30;
    const limit = Number.isInteger(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 30;
    const { project, inferredIds } = this.filterActivitiesForIdentity(identity, options);
    const shown = inferredIds.slice(0, limit);
    return {
      version: this.versionInfo({
        returned: shown.length,
        totalMatched: inferredIds.length,
      }),
      project: project ? this.toPublicProject(project) : null,
      activities: shown.map(({ entry, inferredProjectId }) => sanitizeActivityEntry(entry, inferredProjectId)),
    };
  }

  getCommandFailureDiagnostics(identity: ManagementIdentity, options: ManagementActivityFilter = {}) {
    const rawLimit = options.limit ?? 20;
    const limit = Number.isInteger(rawLimit) ? Math.min(50, Math.max(1, rawLimit)) : 20;
    const { project, inferredIds } = this.filterActivitiesForIdentity(identity, {
      ...options,
      tool: "run_command",
    });
    const failures = inferredIds
      .filter(
        ({ entry }) =>
          entry.execution === "failed" ||
          (entry.status === "allowed" &&
            typeof entry.metrics?.exitCode === "number" &&
            entry.metrics.exitCode !== 0)
      )
      .slice(0, limit);

    const canReadEnvironment = identity.capabilities.includes("environment:read");
    let environmentAnalysis: Record<string, unknown> | null = null;
    if (canReadEnvironment) {
      const fields = this.deps.getRuntimeEnvironmentFields();
      const runtimeSnapshot = this.deps.getRuntimeEnvironmentSnapshot();
      const toolchainSnapshot = this.deps.getToolchainSnapshot();
      const sampleText = failures
        .slice(0, 3)
        .map(({ entry }) => `${entry.summary}\n${entry.responsePreview ?? ""}`)
        .join("\n");
      environmentAnalysis = {
        environmentFieldsEnabled: [...fields],
        interpreter: {
          program: runtimeSnapshot.interpreter.program,
          status: runtimeSnapshot.interpreter.status,
          version: runtimeSnapshot.interpreter.version,
          fieldEnabledInContext: fields.includes("interpreter"),
        },
        toolchain: toolchainSnapshot
          ? toolchainSnapshot.tools.map((t) => ({
              id: t.id,
              label: t.label,
              status: t.status,
              version: t.version,
            }))
          : [],
        gaps: this.computeEnvironmentGaps(fields, runtimeSnapshot, toolchainSnapshot, sampleText),
      };
    }

    return {
      version: this.versionInfo({
        generatedAt: this.now(),
        failureCount: failures.length,
      }),
      project: project ? this.toPublicProject(project) : null,
      environmentReadIncluded: canReadEnvironment,
      ...(canReadEnvironment
        ? {}
        : {
            environmentOmissionReason:
              "当前身份未授予 environment:read 能力，活动记录可读但不会附带环境探测分析；请由桌面另行授予环境能力。",
          }),
      environmentAnalysis,
      failures: failures.map(({ entry, inferredProjectId }) => ({
        ...sanitizeActivityEntry(entry, inferredProjectId),
        exitCode:
          typeof entry.metrics?.exitCode === "number" ? entry.metrics.exitCode : null,
      })),
    };
  }
}
