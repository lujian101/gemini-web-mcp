import { translate, type ResolvedLocale, type TranslationKey } from "./i18n.js";
import type { PromptModuleScope } from "./prompt-modules.js";
import type { SectionSelectionIssue, SectionSelector } from "./markdown-sections.js";

/**
 * 规范模块页动态文案的渲染层本地化纯映射：核心与持久化数据保持语言无关的稳定判别字段
 * （枚举、ID、标题原文），桌面界面按当前语言组装展示文案。少数生成器写死的中文展示值
 * （草稿冲突原因、启停/不限字段值）按生成器字面量精确匹配翻译，各函数 docstring 已注明；
 * 所有函数仅做纯映射，不做 IO。
 */

type Translate = (key: TranslationKey, vars?: Record<string, string | number>) => string;

export function createPromptViewTranslator(locale: ResolvedLocale): Translate {
  return (key, vars) => translate(locale, key, vars);
}

/** 规范模块来源类别的展示名（来源正文与标题按用户数据原样保留）。 */
export function formatModuleSourceKindLabel(
  sourceKind: string | undefined,
  t: Translate
): string {
  const key: TranslationKey =
    sourceKind === "global_prompt"
      ? "prompts.sourceKind.global_prompt"
      : sourceKind === "project_prompt"
        ? "prompts.sourceKind.project_prompt"
        : sourceKind === "file_copy"
          ? "prompts.sourceKind.file_copy"
          : sourceKind === "file_reference"
            ? "prompts.sourceKind.file_reference"
            : "prompts.sourceKind.custom";
  return t(key);
}

/** 作用范围的展示名；project 范围按项目清单解析名称，缺失时回退项目 ID。 */
export function formatPromptModuleScopeLabel(
  scope: PromptModuleScope,
  projectId: string | null | undefined,
  resolveProject: (id: string) => { name: string; rootPath: string } | undefined,
  t: Translate
): string {
  if (scope === "global") return t("prompts.scope.global.label");
  if (scope === "projects") return t("prompts.scope.projects.label");
  const project = projectId ? resolveProject(projectId) : undefined;
  return project
    ? t("prompts.scopeProjectNamed", { name: project.name, path: project.rootPath })
    : t("prompts.scopeProjectMissing", { id: projectId ?? "" });
}

/**
 * 来源健康告警的展示文案：按稳定 state 组装，路径等细节取自模块自身来源绑定；
 * 缺少参数时回退通用文案。
 */
export function formatSourceHealthWarning(
  state: "ok" | "missing" | "link_changed" | "blocked",
  source: { selectedPath: string; approvedRealPath: string } | null | undefined,
  realPath: string | undefined,
  t: Translate
): string | null {
  const path = source?.selectedPath ?? "";
  switch (state) {
    case "blocked":
      return t("sourceReview.health.blocked", { path });
    case "missing":
      return path
        ? t("sourceReview.health.missing", { path })
        : t("sourceReview.detail.generic");
    case "link_changed":
      return source && realPath && source.approvedRealPath
        ? t("sourceReview.health.linkChangedRealpath", {
            approved: source.approvedRealPath,
            current: realPath,
          })
        : t("sourceReview.health.linkChangedSymAttr", { path });
    default:
      return null;
  }
}

/** 章节选择问题（缺失/歧义）的展示名。 */
export function formatSectionIssueLabel(issue: SectionSelectionIssue, t: Translate): string {
  return issue.kind === "ambiguous"
    ? t("sourceReview.issue.ambiguous", { count: issue.matchCount })
    : t("sourceReview.issue.missing");
}

/** extractSectionsBySelectors 失败原因的本地化重组（按 issues 的稳定 kind 重新计数）。 */
export function formatSectionIssuesSummary(issues: SectionSelectionIssue[], t: Translate): string {
  const missing = issues.filter((i) => i.kind === "missing").length;
  const ambiguous = issues.filter((i) => i.kind === "ambiguous").length;
  const parts: string[] = [];
  if (missing > 0) parts.push(t("sourceReview.selectionIssue.missingCount", { count: missing }));
  if (ambiguous > 0) {
    parts.push(t("sourceReview.selectionIssue.ambiguousCount", { count: ambiguous }));
  }
  return parts.join(t("sourceReview.selectionIssue.join"));
}

/** 检查结果中嵌入细节文案的本地化（按稳定 status 组装；未知细节回退通用文案）。 */
export function formatInspectionDetail(
  status: string,
  sizeBytes: number | undefined,
  t: Translate,
  sourcePath?: string
): string {
  switch (status) {
    case "too_large":
      return t("sourceReview.detail.tooLarge", { bytes: sizeBytes ?? 0 });
    case "not_file":
      return t("sourceReview.detail.notFile");
    case "binary":
      return t("sourceReview.detail.binary");
    case "blocked":
      return t("sourceReview.detail.blockedRead");
    case "link_changed":
      return t("sourceReview.detail.linkChanged", { path: sourcePath ?? "" });
    default:
      return t("sourceReview.detail.generic");
  }
}

/** 章节范围变更预览失败原因的本地化（selection_issue 依据 issues 重组，其余按状态）。 */
export function formatSectionPreviewReason(
  status: string,
  issues: SectionSelectionIssue[] | undefined,
  t: Translate
): string {
  if (status === "selection_issue" && issues && issues.length > 0) {
    return `${formatSectionIssuesSummary(issues, t)}${t("sourceReview.selectionIssue.tail")}`;
  }
  return formatInspectionDetail(status, undefined, t);
}

/** 草稿目标标签：由稳定 target.kind 与基线/提议标题重组，替代持久化中文串。 */
export function formatDraftTargetLabel(
  target: { kind: string },
  baseTitle: string,
  resultingTitle: string,
  t: Translate
): string {
  return target.kind === "new_module"
    ? t("drafts.target.new", { title: resultingTitle })
    : t("drafts.target.modify", { title: baseTitle });
}

/** 草稿目标范围说明：由 resultingPreview 的稳定 scope/projectId 组装。 */
export function formatDraftScopeDescription(
  scope: PromptModuleScope,
  projectId: string | null,
  resolveProject: (id: string) => { name: string } | undefined,
  t: Translate
): string {
  if (scope === "global") return t("prompts.scope.global.label");
  if (scope === "projects") return t("prompts.scope.projectsOnly");
  const project = projectId ? resolveProject(projectId) : undefined;
  return project
    ? t("versionHistory.scope.projectNamed", { name: project.name })
    : t("versionHistory.scope.projectMissing", { id: projectId ?? "" });
}

/** 字段变化展示：标签按稳定 field 枚举翻译，布尔与空值展示值同步翻译，正文/名称按用户数据原样保留。 */
export function formatDraftFieldChangeLabel(field: string, t: Translate): string {
  switch (field) {
    case "title":
      return t("drafts.field.title");
    case "content":
      return t("drafts.field.content");
    case "enabled":
      return t("drafts.field.enabled");
    case "order":
      return t("drafts.field.order");
    case "maxChars":
      return t("drafts.field.maxChars");
    default:
      return field;
  }
}

/**
 * 字段变化展示值的本地化：启停与不限两个布尔/空值展示由草稿生成器写死为中文字面量
 * （与 prompt-drafts.ts 的 computeFieldChanges 输出逐字对应，持久化字段不变），此处按
 * 该生成器字面量精确匹配翻译；其余值（标题、正文截断、数字）为用户数据，原样保留。
 */
export function formatDraftFieldValue(field: string, value: string, t: Translate): string {
  if (field === "enabled") {
    if (value === "启用") return t("drafts.value.enabled");
    if (value === "停用") return t("drafts.value.disabled");
    return value;
  }
  if (field === "maxChars" && value === "（不限/空）") return t("drafts.value.unlimited");
  return value;
}

/**
 * 草稿基线冲突原因的本地化：逐条按生成器原文精确匹配（evaluateFreshness 的四条固定文案，
 * 版本变化一条内插基线/当前版本号，用正则提取），未识别文案按原样兜底。
 * 必须逐条匹配而非按 facts 统一推导：多条原因可并存，统一推导会把范围/指纹变化误标为版本变化。
 */
export function formatDraftConflictReason(reason: string, t: Translate): string {
  if (reason === "目标规范模块已被删除，草稿绑定的对象不存在") {
    return t("drafts.conflict.targetDeleted");
  }
  if (reason === "目标模块作用范围已发生变化，不再属于草稿原绑定范围") {
    return t("drafts.conflict.scopeChanged");
  }
  if (
    reason ===
    "目标作用范围内的其他模块或排序/启停配置发生并行变化，原差异基准环境已失效，需重新比较"
  ) {
    return t("drafts.conflict.fingerprintChanged");
  }
  const revisionMatch = /目标模块版本已从草稿基线\s*(\d+)\s*变为当前\s*(\d+)/.exec(reason);
  if (revisionMatch) {
    return t("drafts.conflict.revisionChanged", {
      base: revisionMatch[1],
      current: revisionMatch[2],
    });
  }
  return reason;
}

/** 草稿批准/重比对/拒绝失败码的本地化；未知错误回退调用方给定的通用兜底文案。 */
export function formatDraftActionError(
  code: string | undefined,
  genericFallback: string,
  t: Translate
): string {
  switch (code) {
    case "draft_not_found":
      return t("drafts.error.draftNotFound");
    case "draft_not_pending":
      return t("drafts.error.draftNotPending");
    case "draft_save_failed":
      return t("drafts.error.draftSaveFailed");
    case "draft_stale":
      return t("drafts.error.draftStale");
    case "invalid_expected_revision":
      return t("drafts.error.invalidExpectedRevision");
    case "invalid_target":
      return t("drafts.error.invalidTarget");
    case "invalid_target_scope":
      return t("drafts.error.invalidTargetScope");
    case "module_deleted":
      return t("drafts.error.moduleDeleted");
    case "project_deleted":
      return t("drafts.error.projectDeleted");
    case "scope_changed":
      return t("drafts.error.scopeChanged");
    default:
      return genericFallback;
  }
}

/** 版本回滚失败码的本地化；未知错误回退原始错误文本。 */
export function formatRollbackError(code: string | undefined, fallback: string, t: Translate): string {
  switch (code) {
    case "version_not_found":
      return t("versionHistory.error.versionNotFound");
    case "module_deleted":
      return t("versionHistory.error.moduleDeleted");
    case "invalid_target":
      return t("versionHistory.error.invalidTarget");
    case "version_corrupted":
      return t("versionHistory.error.corrupted");
    case "no_content_change":
      return t("versionHistory.error.noChange");
    default:
      return fallback || t("versionHistory.error.generic");
  }
}
