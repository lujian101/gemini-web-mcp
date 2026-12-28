import { randomUUID } from "node:crypto";
import {
  validateSectionSelectors,
  type SectionSelector,
} from "./markdown-sections.js";

/**
 * 规范模块作用范围：
 * - `global`：全局范围（与旧全局提示词一致，作用于不传参数调用、所有已登记项目和普通授权目录）；
 * - `projects`：全部已登记项目（不含不传参数的全局调用与普通授权目录）；
 * - `project`：指定已登记项目（仅该项目上下文，绝不进入其他项目或普通授权目录）。
 */
export type PromptModuleScope = "global" | "projects" | "project";

/** 模块来源类别：旧全局提示词、旧项目专属提示词、自定义模块、独立文件副本或受控文件引用。 */
export type PromptModuleSourceKind =
  | "global_prompt"
  | "project_prompt"
  | "custom"
  | "file_copy"
  | "file_reference";

/** 文件副本/引用的来源绑定；文件读取只在外部显式检查/确认流程发生，组装器永不按此路径读盘。 */
export interface PromptModuleSourceBinding {
  kind: "file_copy" | "file_reference";
  /** 导入时选定的绝对路径字符串。 */
  selectedPath: string;
  /** 获批时 realpath 解析得到的真实目标路径。 */
  approvedRealPath: string;
  /** 获批时 selectedPath 自身是否为符号链接（目录联接不影响文件项自身 lstat）。 */
  selectedWasSymlink: boolean;
  /** 最近一次获批的源文件归一化正文 SHA-256。 */
  approvedSourceHash: string;
  /** 当前模块正文（副本或引用获批正文）的 SHA-256。 */
  approvedContentHash: string;
  approvedAt: number;
  approvedSourceMtimeMs: number;
  /** 最近一次被拒绝更新的源候选哈希，仅用于界面展示，绝不参与正文发送。 */
  lastRejectedHash?: string;
  lastRejectedAt?: number;
}

export interface PromptModuleSectionSelection {
  /** 跨版本章节定位选择器（祖先层级+标题链，不含行号或同名序号），不重叠。 */
  selectors: SectionSelector[];
}

export interface PromptModule {
  id: string;
  title: string;
  sourceKind: PromptModuleSourceKind;
  scope: PromptModuleScope;
  projectId: string | null;
  content: string;
  enabled: boolean;
  /** 相对非模块章节的排序值：100 位于「当前项目/目录」前，300 位于其后、仓库规范文件前。 */
  order: number;
  /** 字符上限（按 Unicode 码点计）；null 表示不限长。 */
  maxChars: number | null;
  /** 内容或配置每次变更递增，供后续草稿与发布绑定基线版本。 */
  revision: number;
  createdAt: number;
  updatedAt: number;
  source?: PromptModuleSourceBinding;
  /** 文件来源模块仅复用指定章节时的选择器配置；content 为所选章节已获批提取正文。 */
  sectionSelection?: PromptModuleSectionSelection;
}

export interface PromptModuleInput {
  title: string;
  scope?: PromptModuleScope;
  projectId?: string | null;
  content?: string;
  enabled?: boolean;
  order?: number;
  maxChars?: number | null;
}

export interface PromptModulePatch {
  title?: string;
  scope?: PromptModuleScope;
  projectId?: string | null;
  content?: string;
  enabled?: boolean;
  order?: number;
  maxChars?: number | null;
}

/** 非模块章节的固定锚点排序值。 */
export const CONTEXT_ANCHOR_ORDER = {
  identity: 200,
  repoGuides: 400,
  skillIndex: 500,
  bridgeSummary: 600,
  runtimeEnvironment: 700,
  toolchain: 800,
} as const;

export const DEFAULT_GLOBAL_MODULE_ORDER = 100;
export const DEFAULT_PROJECT_MODULE_ORDER = 300;
export const LEGACY_GLOBAL_MODULE_ID = "legacy:global_prompt";

export const PROMPT_MODULE_TITLE_MAX_CHARS = 80;
export const PROMPT_MODULE_MAX_CONTENT_CHARS = 200_000;
export const PROMPT_MODULE_MIN_MAX_CHARS = 1;
export const PROMPT_MODULE_MAX_MAX_CHARS = 100_000;

export function legacyProjectModuleId(projectId: string): string {
  return `legacy:project_prompt:${projectId}`;
}

export function isPromptModuleScope(value: unknown): value is PromptModuleScope {
  return value === "global" || value === "projects" || value === "project";
}

export function isFixedLegacyModule(
  module: Pick<PromptModule, "sourceKind">
): boolean {
  return module.sourceKind === "global_prompt" || module.sourceKind === "project_prompt";
}

export function isDeletablePromptModule(
  module: Pick<PromptModule, "sourceKind">
): boolean {
  return !isFixedLegacyModule(module);
}

export function isFileSourcedModule(
  module: Pick<PromptModule, "sourceKind">
): module is Pick<PromptModule, "sourceKind"> & { sourceKind: "file_copy" | "file_reference" } {
  return module.sourceKind === "file_copy" || module.sourceKind === "file_reference";
}

export function clonePromptModule(module: PromptModule): PromptModule {
  return {
    ...module,
    ...(module.source ? { source: { ...module.source } } : {}),
    ...(module.sectionSelection
      ? {
          sectionSelection: {
            selectors: module.sectionSelection.selectors.map((s) => ({
              path: s.path.map((seg) => ({ ...seg })),
            })),
          },
        }
      : {}),
  };
}

function normalizeSourceBinding(
  raw: unknown,
  expectedKind: "file_copy" | "file_reference"
): PromptModuleSourceBinding | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (item.kind !== expectedKind) return null;
  if (
    typeof item.selectedPath !== "string" ||
    !item.selectedPath ||
    typeof item.approvedRealPath !== "string" ||
    !item.approvedRealPath ||
    typeof item.approvedSourceHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(item.approvedSourceHash) ||
    typeof item.approvedContentHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(item.approvedContentHash)
  ) {
    return null;
  }
  const now = Date.now();
  const binding: PromptModuleSourceBinding = {
    kind: expectedKind,
    selectedPath: item.selectedPath,
    approvedRealPath: item.approvedRealPath,
    selectedWasSymlink: Boolean(item.selectedWasSymlink),
    approvedSourceHash: item.approvedSourceHash,
    approvedContentHash: item.approvedContentHash,
    approvedAt: typeof item.approvedAt === "number" && Number.isFinite(item.approvedAt) ? item.approvedAt : now,
    approvedSourceMtimeMs:
      typeof item.approvedSourceMtimeMs === "number" && Number.isFinite(item.approvedSourceMtimeMs)
        ? item.approvedSourceMtimeMs
        : 0,
  };
  if (typeof item.lastRejectedHash === "string" && /^[0-9a-f]{64}$/.test(item.lastRejectedHash)) {
    binding.lastRejectedHash = item.lastRejectedHash;
    binding.lastRejectedAt =
      typeof item.lastRejectedAt === "number" && Number.isFinite(item.lastRejectedAt)
        ? item.lastRejectedAt
        : now;
  }
  return binding;
}

export function isPromptModuleApplicable(
  module: Pick<PromptModule, "scope" | "projectId" | "enabled" | "content">,
  scope: "global" | "project" | "directory",
  projectId?: string
): boolean {
  if (!module.enabled) return false;
  if (module.scope === "global") return true;
  if (scope !== "project" || !projectId) return false;
  if (module.scope === "projects") return true;
  return module.projectId === projectId;
}

export function validatePromptModuleTitle(value: unknown): string {
  if (typeof value !== "string") throw new Error("模块名称必须是字符串");
  const title = value.trim();
  if (!title) throw new Error("模块名称不能为空");
  if ([...title].length > PROMPT_MODULE_TITLE_MAX_CHARS) {
    throw new Error(`模块名称不能超过 ${PROMPT_MODULE_TITLE_MAX_CHARS} 个字符`);
  }
  return title;
}

export function validatePromptModuleContent(value: unknown): string {
  if (typeof value !== "string") throw new Error("模块正文必须是字符串");
  if ([...value].length > PROMPT_MODULE_MAX_CONTENT_CHARS) {
    throw new Error(`模块正文不能超过 ${PROMPT_MODULE_MAX_CONTENT_CHARS} 字符`);
  }
  if (value.includes("\0")) throw new Error("模块正文不能包含 NUL 字节");
  return value;
}

export function validatePromptModuleMaxChars(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error("模块限长必须是整数或空（不限长）");
  }
  if (
    value < PROMPT_MODULE_MIN_MAX_CHARS ||
    value > PROMPT_MODULE_MAX_MAX_CHARS
  ) {
    throw new Error(
      `模块限长必须在 ${PROMPT_MODULE_MIN_MAX_CHARS} 到 ${PROMPT_MODULE_MAX_MAX_CHARS} 字符之间`
    );
  }
  return value;
}

export function validatePromptModuleOrder(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error("模块排序值必须是整数");
  }
  if (value < 0 || value > 100_000) {
    throw new Error("模块排序值必须在 0 到 100000 之间");
  }
  return value;
}

export function validatePromptModuleScopeAndTarget(
  scope: unknown,
  projectId: unknown,
  hasProject: (id: string) => boolean
): { scope: PromptModuleScope; projectId: string | null } {
  if (!isPromptModuleScope(scope)) {
    throw new Error("模块作用范围必须是 global、projects 或 project");
  }
  if (scope === "project") {
    if (typeof projectId !== "string" || !projectId.trim() || !hasProject(projectId)) {
      throw new Error("指定项目范围的规范模块必须指向一个已存在的已登记项目");
    }
    return { scope, projectId };
  }
  return { scope, projectId: null };
}

export interface ModuleTextTruncation {
  keptText: string;
  truncated: boolean;
  originalChars: number;
  keptChars: number;
  omittedChars: number;
  cutAtLine: number | null;
}

/** 按 Unicode 码点截断，不切开代理对；切点行号与原文字节截断口径一致（保留文本换行数 + 1）。 */
export function truncatePromptModuleText(
  text: string,
  maxChars: number | null
): ModuleTextTruncation {
  let total = 0;
  let kept = 0;
  let utf16End = 0;
  let newlinesInKept = 0;
  const limit = maxChars;
  for (const ch of text) {
    total++;
    if (limit !== null && kept >= limit) continue;
    kept++;
    utf16End += ch.length;
    if (ch === "\n") newlinesInKept++;
  }
  const truncated = limit !== null && total > kept;
  return {
    keptText: truncated ? text.slice(0, utf16End) : text,
    truncated,
    originalChars: total,
    keptChars: kept,
    omittedChars: Math.max(0, total - kept),
    cutAtLine: truncated ? newlinesInKept + 1 : null,
  };
}

/** 宽松读取落盘字段：用于 hub-state.json 加载，坏数据不阻断启动。 */
export function normalizePersistedPromptModule(
  raw: unknown,
  index: number,
  now: number
): PromptModule | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== "string" || !item.id.trim()) return null;
  if (typeof item.title !== "string" || !item.title.trim()) return null;
  if (!isPromptModuleScope(item.scope)) return null;
  const content = typeof item.content === "string" ? item.content.slice(0, PROMPT_MODULE_MAX_CONTENT_CHARS) : "";
  const projectId = item.scope === "project" && typeof item.projectId === "string" ? item.projectId : null;
  if (item.scope === "project" && !projectId) return null;
  const sourceKind: PromptModuleSourceKind =
    item.sourceKind === "global_prompt" ||
    item.sourceKind === "project_prompt" ||
    item.sourceKind === "file_copy" ||
    item.sourceKind === "file_reference"
      ? item.sourceKind
      : "custom";
  let sourceBinding: PromptModuleSourceBinding | undefined;
  if (sourceKind === "file_copy" || sourceKind === "file_reference") {
    const normalizedSource = normalizeSourceBinding(item.source, sourceKind);
    if (!normalizedSource) return null; // 引用/副本缺少有效来源绑定时不加载，绝不退化为未受控全文
    sourceBinding = normalizedSource;
  }
  let sectionSelection: PromptModuleSectionSelection | undefined;
  if (item.sectionSelection !== undefined) {
    if (!sourceBinding) return null;
    const rawSel = item.sectionSelection as { selectors?: unknown } | null;
    try {
      const selectors = validateSectionSelectors(rawSel?.selectors);
      sectionSelection = { selectors };
    } catch {
      return null; // 章节选择器损坏时不加载该模块，防止误发全文或未审内容
    }
  }
  const order =
    typeof item.order === "number" && Number.isInteger(item.order) && item.order >= 0 && item.order <= 100_000
      ? item.order
      : item.scope === "global"
        ? DEFAULT_GLOBAL_MODULE_ORDER
        : DEFAULT_PROJECT_MODULE_ORDER;
  let maxChars: number | null = null;
  if (typeof item.maxChars === "number" && Number.isInteger(item.maxChars)) {
    if (item.maxChars >= PROMPT_MODULE_MIN_MAX_CHARS && item.maxChars <= PROMPT_MODULE_MAX_MAX_CHARS) {
      maxChars = item.maxChars;
    }
  }
  const createdAt = typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : now;
  const updatedAt = typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) ? item.updatedAt : createdAt;
  const revision =
    typeof item.revision === "number" && Number.isInteger(item.revision) && item.revision >= 1 ? item.revision : 1;
  return {
    id: item.id,
    title: item.title.trim().slice(0, PROMPT_MODULE_TITLE_MAX_CHARS) || `模块 ${index + 1}`,
    sourceKind,
    scope: sourceKind === "global_prompt" ? "global" : item.scope,
    projectId: sourceKind === "global_prompt" ? null : projectId,
    content,
    enabled: typeof item.enabled === "boolean" ? item.enabled : true,
    order,
    maxChars,
    revision,
    createdAt,
    updatedAt,
    ...(sourceBinding ? { source: sourceBinding } : {}),
    ...(sectionSelection ? { sectionSelection } : {}),
  };
}

export function sortPromptModules(modules: readonly PromptModule[]): PromptModule[] {
  return modules
    .map((module, index) => ({ module, index }))
    .sort((a, b) => a.module.order - b.module.order || a.index - b.index)
    .map(({ module }) => module);
}

export function buildNewPromptModule(
  input: PromptModuleInput,
  scopeTarget: { scope: PromptModuleScope; projectId: string | null },
  now: number
): PromptModule {
  const title = validatePromptModuleTitle(input.title);
  const content = validatePromptModuleContent(input.content ?? "");
  const maxChars = validatePromptModuleMaxChars(input.maxChars ?? null);
  const order =
    input.order !== undefined
      ? validatePromptModuleOrder(input.order)
      : scopeTarget.scope === "global"
        ? DEFAULT_GLOBAL_MODULE_ORDER
        : DEFAULT_PROJECT_MODULE_ORDER;
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    throw new Error("模块启停必须是布尔值");
  }
  return {
    id: randomUUID(),
    title,
    sourceKind: "custom",
    scope: scopeTarget.scope,
    projectId: scopeTarget.projectId,
    content,
    enabled: input.enabled ?? true,
    order,
    maxChars,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
}
