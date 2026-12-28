import fs from "node:fs";
import { resolveCanonicalPath } from "../approval/store.js";
import { translate, type ResolvedLocale, type TranslationKey } from "./i18n.js";
import {
  assembleContext,
  type ContextAssembly,
  type ContextAssemblySection,
  type ContextScopeKind,
  type ContextSectionKind,
  type ContextSectionNature,
  type ContextTruncationMetadata,
} from "./context-assembly.js";
import { findContextConflicts, type ContextConflictItem } from "./context-conflicts.js";
import { isPromptModuleApplicable } from "./prompt-modules.js";
import type { ActivityEntry, ProjectRecord, ProjectStore } from "./projects.js";
import type { SkillStore } from "./skills.js";
import type { McpBridgeManager } from "./mcp-bridge.js";
import {
  buildRuntimeEnvironmentContext,
  type RuntimeEnvironmentContext,
  type RuntimeEnvironmentFieldId,
  type RuntimeEnvironmentSnapshot,
} from "./runtime-environment.js";
import {
  buildToolchainContext,
  type ToolchainContext,
  type ToolchainSnapshot,
  type ToolchainSuggestionMap,
} from "./toolchain.js";

export type ContextPreviewTarget =
  | { kind: "global" }
  | { kind: "project"; projectId: string }
  | { kind: "directory"; rootPath: string };

export interface ContextPreviewDeps {
  projectStore: ProjectStore;
  skillStore: SkillStore;
  mcpBridge?: McpBridgeManager;
  runtimeEnvironment: RuntimeEnvironmentSnapshot;
  runtimeEnvironmentFields: readonly RuntimeEnvironmentFieldId[];
  toolchain: ToolchainSnapshot | null;
  toolchainSuggestions: ToolchainSuggestionMap;
  now?: () => number;
}

export interface ContextTruncationInfo {
  unit: "bytes" | "chars";
  sectionOrder: number;
  sectionLabel: string;
  moduleId?: string;
  file: string;
  sourcePath?: string;
  limitBytes?: number;
  originalBytes?: number;
  keptBytes?: number;
  omittedBytes?: number;
  limitChars?: number;
  originalChars?: number;
  keptChars?: number;
  omittedChars?: number;
  cutAtLine: number | null;
  mergedLine: number;
  message: string;
}

export interface ContextDuplicateOccurrence {
  sectionOrder: number;
  sectionLabel: string;
  /** 1-based line within the section text. */
  line: number;
  /** 1-based line within the full merged text. */
  mergedLine: number;
  charStart: number;
  charEnd: number;
}

export interface ContextDuplicateGroup {
  text: string;
  occurrences: ContextDuplicateOccurrence[];
}

export interface ContextPreviewSection {
  order: number;
  kind: ContextSectionKind;
  label: string;
  source: string;
  nature: ContextSectionNature;
  sourcePath?: string;
  moduleId?: string;
  text: string;
  chars: number;
  bytes: number;
  lines: number;
  estimatedTokens: number;
  truncated: boolean;
  truncation?: ContextTruncationInfo;
  mergedStart: number;
  mergedEnd: number;
  mergedStartLine: number;
}

export interface ContextUsageEstimate {
  chars: number;
  bytes: number;
  lines: number;
  estimatedTokens: number;
  label: string;
  note: string;
}

export interface ContextPreviewAccess {
  /** What the real tool would do with current grants and policies. */
  state: "allowed" | "needs_approval" | "blocked" | "unavailable";
  reason?: string;
  note: string;
}

export interface ContextPreviewObservability {
  preview: string;
  actualReturn: string;
  modelAdoption: string;
  modelAdoptionStatus: "unknown";
}

export interface ContextActualReturnSummary {
  /** An actual load_project_context call exists in the activity log. */
  recorded: boolean;
  /** The latest recorded call returned context text (allowed and executed). */
  returnedBody: boolean;
  /** Whether the latest call targeted the same scope as this preview; null when none. */
  targetMatches: boolean | null;
  timestamp?: number;
  target?: string;
  projectName?: string;
  summary?: string;
  status?: ActivityEntry["status"];
  responseChars?: number;
  responseTruncated?: boolean;
  responsePreview?: string;
  execution?: ActivityEntry["execution"];
  note: string;
}

export interface ContextPreviewResult {
  generatedAt: number;
  target: {
    kind: ContextScopeKind;
    requestedKind: ContextPreviewTarget["kind"];
    label: string;
    /** Exact argument for load_project_context; omitted for the no-argument global call. */
    query?: string;
    projectId?: string;
    projectName?: string;
    rootPath?: string;
  };
  status: "ok" | "not_found" | "blocked";
  reason?: string;
  access: ContextPreviewAccess;
  warnings: string[];
  sections: ContextPreviewSection[];
  mergedText: string;
  usage: ContextUsageEstimate;
  truncations: ContextTruncationInfo[];
  duplicates: ContextDuplicateGroup[];
  conflicts: ContextConflictItem[];
  duplicateSummary: {
    groups: number;
    occurrences: number;
    shownGroups: number;
    omittedGroups: number;
  };
  observability: ContextPreviewObservability;
  lastActualReturn: ContextActualReturnSummary;
}

const MAX_DUPLICATE_GROUPS = 60;
const DUPLICATE_MIN_CHARS = 8;
const DUPLICATE_TEXT_DISPLAY_CHARS = 140;

type PreviewTranslate = (key: TranslationKey, vars?: Record<string, string | number>) => string;

function countChars(text: string): number {
  return [...text].length;
}

/**
 * Deliberately coarse, clearly-labelled estimate: CJK characters count as roughly one
 * token each and everything else as roughly one token per four characters. It is for
 * relative size checks only and is never presented as billing.
 */
export function estimateContextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const isCjk =
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0x20000 && code <= 0x2fa1f);
    if (isCjk) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other / 4);
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.split("\n").length;
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  const limit = Math.max(0, Math.min(offset, text.length));
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 0x0a) line++;
  }
  return line;
}

function buildSectionsWithOffsets(sections: readonly ContextAssemblySection[]) {
  const mergedText = sections.map((section) => section.text).join("\n\n");
  const offsets = new Map<number, { start: number; end: number; startLine: number }>();
  let cursor = 0;
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    const start = cursor;
    const end = start + section.text.length;
    offsets.set(section.order, {
      start,
      end,
      startLine: lineNumberAtOffset(mergedText, start),
    });
    cursor = end + (i < sections.length - 1 ? 2 : 0);
  }
  return { mergedText, offsets };
}

/**
 * 章节展示标签的本地化：中文 label 面向 MCP 协议保持不变，桌面预览按
 * 稳定 kind 与结构化 meta 重组；模块标题等用户数据原样保留。
 */
function localizedSectionLabel(section: ContextAssemblySection, t: PreviewTranslate): string {
  switch (section.kind) {
    case "project_identity":
      return t("ctxPreview.section.projectIdentity");
    case "directory_identity":
      return t("ctxPreview.section.directoryIdentity");
    case "repo_guide":
      return section.meta?.guideFile
        ? t("ctxPreview.section.repoGuideLabel", { file: section.meta.guideFile })
        : section.label;
    case "skill_index":
      return t("ctxPreview.section.skillIndexLabel");
    case "bridge_summary":
      return t("ctxPreview.section.bridgeSummaryLabel");
    case "runtime_environment":
      return t("ctxPreview.section.runtimeLabel");
    case "toolchain":
      return t("ctxPreview.section.toolchainLabel");
    default:
      // 仅当标题为核心生成的默认标题（标题为空的回落，或迁移种子写入的默认字面值）时按语言
      // 重组；预览标签与合并正文标题（协议原文）互不影响。用户自写标题一律原样保留。
      if (
        (section.kind === "global_prompt" &&
          (section.meta?.moduleTitleIsDefault || section.label === "全局提示词")) ||
        (section.kind === "project_prompt" &&
          (section.meta?.moduleTitleIsDefault || section.label === "项目专属提示词"))
      ) {
        return section.kind === "global_prompt"
          ? t("ctxPreview.section.defaultGlobalPromptTitle")
          : t("ctxPreview.section.defaultProjectPromptTitle");
      }
      return section.label;
  }
}

/** 章节来源说明的本地化：按 kind 与 meta 重组，无法判别时回退原文。 */
function localizedSectionSource(section: ContextAssemblySection, t: PreviewTranslate): string {
  const meta = section.meta;
  switch (section.kind) {
    case "project_identity":
      return meta?.projectName
        ? t("ctxPreview.section.projectIdentitySource", { name: meta.projectName })
        : section.source;
    case "directory_identity":
      return t("ctxPreview.section.directoryIdentitySource");
    case "repo_guide": {
      if (!meta?.guideFile) return section.source;
      const base = t("ctxPreview.section.repoGuideSource", { file: meta.guideFile });
      return meta.guideTruncated
        ? `${base}${t("ctxPreview.section.repoGuideTruncatedSuffix", { limit: meta.guideLimitBytes ?? 0 })}`
        : base;
    }
    case "skill_index": {
      const scope = meta?.scope;
      if (scope === "global") return t("ctxPreview.section.skillSource.global");
      if (scope === "directory") return t("ctxPreview.section.skillSource.directory");
      if (scope === "project") return t("ctxPreview.section.skillSource.project");
      return section.source;
    }
    case "bridge_summary":
      return meta?.bridgeHasProject
        ? t("ctxPreview.section.bridgeSource.project")
        : t("ctxPreview.section.bridgeSource.global");
    case "runtime_environment":
      return t("ctxPreview.section.runtimeSource");
    case "toolchain":
      return t("ctxPreview.section.toolchainSource");
    default: {
      const kind = meta?.moduleSourceKind;
      if (!kind) return section.source;
      const path = meta.moduleSourcePath ?? t("ctxPreview.moduleSource.unknownPath");
      if (kind === "global_prompt") return t("ctxPreview.moduleSource.global_prompt");
      if (kind === "project_prompt") {
        return meta.projectName
          ? t("ctxPreview.moduleSource.project_prompt.named", { name: meta.projectName })
          : t("ctxPreview.moduleSource.project_prompt.unnamed");
      }
      if (kind === "file_copy") {
        return meta.moduleSectionCount !== null && meta.moduleSectionCount !== undefined
          ? t("ctxPreview.moduleSource.file_copy.sections", { path, count: meta.moduleSectionCount })
          : t("ctxPreview.moduleSource.file_copy.whole", { path });
      }
      if (kind === "file_reference") {
        return meta.moduleSectionCount !== null && meta.moduleSectionCount !== undefined
          ? t("ctxPreview.moduleSource.file_reference.sections", { path, count: meta.moduleSectionCount })
          : t("ctxPreview.moduleSource.file_reference.whole", { path });
      }
      return t("ctxPreview.moduleSource.custom", { title: section.label });
    }
  }
}

function collectTruncations(
  sections: readonly ContextAssemblySection[],
  offsets: Map<number, { start: number; end: number; startLine: number }>,
  mergedText: string,
  t: PreviewTranslate
): ContextTruncationInfo[] {
  const truncations: ContextTruncationInfo[] = [];
  for (const section of sections) {
    const meta: ContextTruncationMetadata | undefined = section.truncation;
    if (!meta) continue;
    const offset = offsets.get(section.order);
    const cut =
      meta.cutAtLine !== null
        ? t("ctxPreview.truncation.cutAtLine", { line: meta.cutAtLine })
        : t("ctxPreview.truncation.cutAtCap");
    const mergedLine = offset ? offset.startLine : lineNumberAtOffset(mergedText, 0);
    const base = {
      unit: meta.unit,
      sectionOrder: section.order,
      sectionLabel: section.label,
      ...(section.moduleId ? { moduleId: section.moduleId } : {}),
      file: meta.file,
      ...(meta.sourcePath ? { sourcePath: meta.sourcePath } : {}),
      cutAtLine: meta.cutAtLine,
      mergedLine,
    };
    if (meta.unit === "chars") {
      truncations.push({
        ...base,
        limitChars: meta.limitChars,
        originalChars: meta.originalChars,
        keptChars: meta.keptChars,
        omittedChars: meta.omittedChars,
        message: t("ctxPreview.truncation.moduleMessage", {
          label: section.label,
          original: meta.originalChars ?? 0,
          limit: meta.limitChars ?? 0,
          cut,
          omitted: meta.omittedChars ?? 0,
        }),
      });
    } else {
      truncations.push({
        ...base,
        limitBytes: meta.limitBytes,
        originalBytes: meta.originalBytes,
        keptBytes: meta.keptBytes,
        omittedBytes: meta.omittedBytes,
        message: t("ctxPreview.truncation.fileMessage", {
          file: meta.file,
          original: meta.originalBytes ?? 0,
          limit: meta.limitBytes ?? 0,
          cut,
          omitted: meta.omittedBytes ?? 0,
        }),
      });
    }
  }
  return truncations;
}

function normalizeDuplicateText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function collectDuplicates(
  sections: readonly ContextAssemblySection[],
  offsets: Map<number, { start: number; end: number; startLine: number }>
): { duplicates: ContextDuplicateGroup[]; summary: ContextPreviewResult["duplicateSummary"] } {
  interface RawOccurrence extends ContextDuplicateOccurrence {
    normalized: string;
  }
  const byText = new Map<string, RawOccurrence[]>();
  const seen = new Set<string>();
  const addCandidate = (
    section: ContextAssemblySection,
    offset: { start: number; end: number; startLine: number },
    lineNumber: number,
    lineStartOffset: number,
    rawText: string
  ) => {
    const trimmed = rawText.trim();
    const normalized = normalizeDuplicateText(trimmed);
    if (normalized.length < DUPLICATE_MIN_CHARS) return;
    const leading = rawText.length - rawText.trimStart().length;
    const charStart = offset.start + lineStartOffset + leading;
    const charEnd = charStart + trimmed.length;
    const key = `${section.order}:${charStart}:${charEnd}:${normalized}`;
    if (seen.has(key)) return;
    seen.add(key);
    const occurrence: RawOccurrence = {
      normalized,
      sectionOrder: section.order,
      sectionLabel: section.label,
      line: lineNumber,
      mergedLine: offset.startLine + lineNumber - 1,
      charStart,
      charEnd,
    };
    const group = byText.get(normalized);
    if (group) group.push(occurrence);
    else byText.set(normalized, [occurrence]);
  };

  for (const section of sections) {
    const offset = offsets.get(section.order);
    if (!offset) continue;
    const lines = section.text.split("\n");
    let lineStart = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Whole lines catch duplicate files/sections; sentence segments catch
      // repeated text inside one long line as well.
      addCandidate(section, offset, i + 1, lineStart, line);
      let segmentStart = 0;
      for (let j = 0; j < line.length; j++) {
        if ("。！？!?；;".includes(line[j])) {
          addCandidate(
            section,
            offset,
            i + 1,
            lineStart + segmentStart,
            line.slice(segmentStart, j + 1)
          );
          segmentStart = j + 1;
        }
      }
      if (segmentStart < line.length) {
        addCandidate(section, offset, i + 1, lineStart + segmentStart, line.slice(segmentStart));
      }
      lineStart += line.length + 1;
    }
  }

  const duplicateEntries = [...byText.values()]
    .filter((occurrences) => occurrences.length > 1)
    .sort((a, b) => a[0].charStart - b[0].charStart);

  const totalOccurrences = duplicateEntries.reduce((sum, group) => sum + group.length, 0);
  const shown = duplicateEntries.slice(0, MAX_DUPLICATE_GROUPS);
  const duplicates: ContextDuplicateGroup[] = shown.map((occurrences) => {
    const first = occurrences[0];
    const display =
      first.normalized.length > DUPLICATE_TEXT_DISPLAY_CHARS
        ? `${first.normalized.slice(0, DUPLICATE_TEXT_DISPLAY_CHARS)}…`
        : first.normalized;
    return {
      text: display,
      occurrences: occurrences.map(({ normalized: _normalized, ...rest }) => rest),
    };
  });

  return {
    duplicates,
    summary: {
      groups: duplicateEntries.length,
      occurrences: totalOccurrences,
      shownGroups: duplicates.length,
      omittedGroups: duplicateEntries.length - duplicates.length,
    },
  };
}

function buildObservability(t: PreviewTranslate): ContextPreviewObservability {
  return {
    preview: t("ctxPreview.obs.preview"),
    actualReturn: t("ctxPreview.obs.actualReturn"),
    modelAdoption: t("ctxPreview.obs.modelAdoption"),
    modelAdoptionStatus: "unknown",
  };
}

function normalizeCompareTarget(value: string): string {
  const trimmed = value.trim().replace(/[\\/]+$/, "");
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function expectedActivityTarget(target: ContextPreviewResult["target"]): string {
  if (target.kind === "global") return "(global)";
  return target.rootPath ?? target.query ?? "";
}

function buildLastActualReturn(
  deps: ContextPreviewDeps,
  target: ContextPreviewResult["target"],
  t: PreviewTranslate
): ContextActualReturnSummary {
  const latest = deps.projectStore
    .getActivityLog()
    .find((entry) => entry.tool === "load_project_context");
  if (!latest) {
    return {
      recorded: false,
      returnedBody: false,
      targetMatches: null,
      note: t("ctxPreview.lastReturn.noteNone"),
    };
  }
  const returnedBody =
    latest.status === "allowed" &&
    latest.execution !== "failed" &&
    latest.execution !== "not_run";
  const targetMatches =
    normalizeCompareTarget(latest.target) ===
    normalizeCompareTarget(expectedActivityTarget(target));
  const note = returnedBody
    ? targetMatches
      ? t("ctxPreview.lastReturn.noteMatched")
      : t("ctxPreview.lastReturn.noteOtherTarget", { target: latest.target })
    : t("ctxPreview.lastReturn.noteNoBody");
  return {
    recorded: true,
    returnedBody,
    targetMatches,
    timestamp: latest.timestamp,
    target: latest.target,
    projectName: latest.projectName,
    summary: latest.summary,
    status: latest.status,
    responseChars: latest.responseChars,
    responseTruncated: latest.responseTruncated,
    responsePreview: latest.responsePreview,
    execution: latest.execution,
    note,
  };
}

function buildUsage(mergedText: string, t: PreviewTranslate): ContextUsageEstimate {
  const chars = countChars(mergedText);
  const bytes = Buffer.byteLength(mergedText, "utf8");
  const lines = countLines(mergedText);
  const estimatedTokens = estimateContextTokens(mergedText);
  return {
    chars,
    bytes,
    lines,
    estimatedTokens,
    label: t("ctxPreview.usage.label"),
    note: t("ctxPreview.usage.note"),
  };
}

function buildSectionPreview(
  section: ContextAssemblySection,
  offset: { start: number; end: number; startLine: number },
  truncation: ContextTruncationInfo | undefined,
  t: PreviewTranslate
): ContextPreviewSection {
  return {
    order: section.order,
    kind: section.kind,
    label: localizedSectionLabel(section, t),
    source: localizedSectionSource(section, t),
    nature: section.nature,
    ...(section.sourcePath ? { sourcePath: section.sourcePath } : {}),
    ...(section.moduleId ? { moduleId: section.moduleId } : {}),
    text: section.text,
    chars: countChars(section.text),
    bytes: Buffer.byteLength(section.text, "utf8"),
    lines: countLines(section.text),
    estimatedTokens: estimateContextTokens(section.text),
    truncated: Boolean(truncation),
    ...(truncation ? { truncation } : {}),
    mergedStart: offset.start,
    mergedEnd: offset.end,
    mergedStartLine: offset.startLine,
  };
}

/**
 * 红线拦截原因的本地化：内置红线带稳定 code/detail（error.path.* 词典键），
 * 自定义规则带 code/pattern/detail；未知形态回退原始中文 reason。
 */
function localizedRedlineReason(
  redline: { code?: string; pattern?: string; detail?: string; reason?: string },
  t: PreviewTranslate
): string {
  switch (redline.code) {
    case "drive_root":
      return t("error.path.driveRoot");
    case "system_dir":
      return t("error.path.systemDir", { detail: redline.detail ?? "" });
    case "credential_dir":
      return t("error.path.credentialDir", { detail: redline.detail ?? "" });
    case "sensitive_entry":
      return t("error.path.sensitiveEntry", { detail: redline.detail ?? "" });
    case "custom_rule":
      return t("error.path.customRule", {
        pattern: redline.pattern ?? "",
        detail: redline.detail ?? "",
      });
    default:
      return redline.reason ?? t("ctxPreview.access.redlineFallback");
  }
}

function buildAccess(
  deps: ContextPreviewDeps,
  scope: "global" | "project" | "directory",
  project: ProjectRecord | undefined,
  rootPath: string | undefined,
  t: PreviewTranslate
): ContextPreviewAccess {
  if (scope === "global") {
    return {
      state: "allowed",
      note: t("ctxPreview.access.globalNote"),
    };
  }
  if (rootPath) {
    const redline = deps.projectStore.checkCombinedRedline(rootPath);
    if (redline.blocked) {
      return {
        state: "blocked",
        reason: localizedRedlineReason(redline, t),
        note: t("ctxPreview.access.redlineNote"),
      };
    }
    const denial = deps.projectStore.getProjectPermissionDenial(rootPath, "read");
    if (denial) {
      return {
        state: "blocked",
        reason: denial,
        note: t("ctxPreview.access.policyNote"),
      };
    }
    const basis = deps.projectStore.resolveReadApproval(rootPath, "local", { touch: false });
    if (basis) {
      return {
        state: "allowed",
        note: t("ctxPreview.access.grantedNote"),
      };
    }
  }
  const reason =
    scope === "project" && project?.readMode === "ask"
      ? t("ctxPreview.access.askReason")
      : t("ctxPreview.access.plainReason");
  return {
    state: "needs_approval",
    reason,
    note: t("ctxPreview.access.needsApprovalNote"),
  };
}

function buildEmptyPreview(
  deps: ContextPreviewDeps,
  target: ContextPreviewResult["target"],
  status: "not_found" | "blocked",
  reason: string,
  access: ContextPreviewAccess,
  warnings: string[] = [],
  t: PreviewTranslate
): ContextPreviewResult {
  const mergedText = "";
  return {
    generatedAt: (deps.now ?? Date.now)(),
    target,
    status,
    reason,
    access,
    warnings,
    sections: [],
    mergedText,
    usage: buildUsage(mergedText, t),
    truncations: [],
    duplicates: [],
    conflicts: [],
    duplicateSummary: { groups: 0, occurrences: 0, shownGroups: 0, omittedGroups: 0 },
    observability: buildObservability(t),
    lastActualReturn: buildLastActualReturn(deps, target, t),
  };
}

function finishPreview(
  deps: ContextPreviewDeps,
  input: {
    target: ContextPreviewResult["target"];
    access: ContextPreviewAccess;
    warnings: string[];
    assembled: ContextAssembly;
    runtimeEnvironmentContext: RuntimeEnvironmentContext | null;
    toolchainContext: ToolchainContext | null;
  },
  locale: ResolvedLocale,
  t: PreviewTranslate
): ContextPreviewResult {
  // 章节中文 label/source 面向 MCP 协议保持不变；预览输出先按当前语言重组展示字段。
  const localizedSections: ContextAssemblySection[] = input.assembled.sections.map((section) => ({
    ...section,
    label: localizedSectionLabel(section, t),
    source: localizedSectionSource(section, t),
  }));
  const { mergedText, offsets } = buildSectionsWithOffsets(localizedSections);
  const truncations = collectTruncations(localizedSections, offsets, mergedText, t);
  const truncationByOrder = new Map(truncations.map((item) => [item.sectionOrder, item]));
  const sections = localizedSections.map((section) =>
    buildSectionPreview(
      section,
      offsets.get(section.order)!,
      truncationByOrder.get(section.order),
      t
    )
  );
  const { duplicates, summary } = collectDuplicates(localizedSections, offsets);
  const hasToolchainSection = input.assembled.sections.some((s) => s.kind === "toolchain");
  const interpreterFieldSent = input.runtimeEnvironmentContext?.fields.some(
    (f) => f.id === "interpreter"
  );
  const conflicts = findContextConflicts({
    sections,
    toolchainTools:
      hasToolchainSection && input.toolchainContext ? input.toolchainContext.tools : [],
    interpreter:
      interpreterFieldSent && input.runtimeEnvironmentContext
        ? {
            program: deps.runtimeEnvironment.interpreter.program,
            status: deps.runtimeEnvironment.interpreter.status,
            version: deps.runtimeEnvironment.interpreter.version,
          }
        : null,
  }, locale);
  return {
    generatedAt: (deps.now ?? Date.now)(),
    target: input.target,
    status: "ok",
    access: input.access,
    warnings: input.warnings,
    sections,
    mergedText,
    usage: buildUsage(mergedText, t),
    truncations,
    duplicates,
    conflicts,
    duplicateSummary: summary,
    observability: buildObservability(t),
    lastActualReturn: buildLastActualReturn(deps, input.target, t),
  };
}

function collectSourceWarnings(
  deps: ContextPreviewDeps,
  scope: "global" | "project" | "directory",
  projectId: string | undefined,
  t: PreviewTranslate
): string[] {
  const warnings: string[] = [];
  for (const module of deps.projectStore.listPromptModules()) {
    if (!module.source) continue;
    if (!isPromptModuleApplicable(module, scope, projectId)) continue;
    const health = deps.projectStore.getPromptModuleSourceHealth(module);
    if (health && health.state !== "ok" && health.warning) {
      warnings.push(
        t("ctxPreview.warning.sourceHealth", { title: module.title, warning: health.warning })
      );
      continue;
    }
    const sectionWarning = deps.projectStore.getPromptModuleSectionWarning(module);
    if (sectionWarning) {
      warnings.push(t("ctxPreview.warning.section", { title: module.title, warning: sectionWarning }));
    }
  }
  return warnings;
}

function buildProjectPreview(
  deps: ContextPreviewDeps,
  project: ProjectRecord,
  target: ContextPreviewResult["target"],
  runtimeEnvironment: RuntimeEnvironmentContext | null,
  toolchain: ToolchainContext | null,
  extraWarnings: string[],
  locale: ResolvedLocale,
  t: PreviewTranslate
): ContextPreviewResult {
  const warnings = [...collectSourceWarnings(deps, "project", project.id, t), ...extraWarnings];
  const access = buildAccess(deps, "project", project, project.rootPath, t);
  if (access.state === "blocked") {
    return buildEmptyPreview(
      deps,
      target,
      "blocked",
      access.reason ?? t("ctxPreview.empty.pathBlocked"),
      access,
      warnings,
      t
    );
  }
  const ctx = deps.projectStore.buildMergedContext(project, project.rootPath);
  const skills = deps.skillStore.listDiscoverableSkills({ project });
  const assembled = assembleContext({
    scope: "project",
    project,
    promptModules: deps.projectStore.listPromptModules(),
    repoGuides: ctx.repoGuides,
    skills,
    mcpBridge: deps.mcpBridge,
    bridgeProject: project,
    runtimeEnvironment,
    toolchain,
  });
  return finishPreview(deps, {
    target,
    access,
    warnings,
    assembled,
    runtimeEnvironmentContext: runtimeEnvironment,
    toolchainContext: toolchain,
  }, locale, t);
}

/**
 * Produces the desktop preview without calling any MCP tool, without issuing a project
 * bridge context, and without touching grants, activity records or last-accessed times.
 * 展示文案按传入语言输出（缺省 zh-CN 兼容既有调用方）；mergedText 与 MCP 协议无关且不变。
 */
export function buildContextPreview(
  deps: ContextPreviewDeps,
  target: ContextPreviewTarget,
  locale: ResolvedLocale = "zh-CN"
): ContextPreviewResult {
  const t: PreviewTranslate = (key, vars) => translate(locale, key, vars);
  const runtimeEnvironment = buildRuntimeEnvironmentContext(
    deps.runtimeEnvironment,
    deps.runtimeEnvironmentFields
  );
  const toolchain = deps.toolchain
    ? buildToolchainContext(deps.toolchain, deps.toolchainSuggestions)
    : null;

  if (target.kind === "global") {
    const ctx = deps.projectStore.buildMergedContext(undefined, undefined);
    const skills = deps.skillStore.listDiscoverableSkills();
    const assembled = assembleContext({
      scope: "global",
      promptModules: deps.projectStore.listPromptModules(),
      repoGuides: ctx.repoGuides,
      skills,
      mcpBridge: deps.mcpBridge,
      runtimeEnvironment,
      toolchain,
    });
    return finishPreview(deps, {
      target: {
        kind: "global",
        requestedKind: "global",
        label: t("ctxPreview.target.global"),
      },
      access: buildAccess(deps, "global", undefined, undefined, t),
      warnings: collectSourceWarnings(deps, "global", undefined, t),
      assembled,
      runtimeEnvironmentContext: runtimeEnvironment,
      toolchainContext: toolchain,
    }, locale, t);
  }

  if (target.kind === "project") {
    const project = deps.projectStore.getProject(target.projectId);
    if (!project) {
      const reason = t("ctxPreview.empty.projectNotFound");
      return buildEmptyPreview(
        deps,
        {
          kind: "project",
          requestedKind: "project",
          label: target.projectId,
          query: target.projectId,
          projectId: target.projectId,
        },
        "not_found",
        reason,
        { state: "unavailable", reason, note: t("ctxPreview.empty.projectNote") },
        [],
        t
      );
    }
    return buildProjectPreview(
      deps,
      project,
      {
        kind: "project",
        requestedKind: "project",
        label: project.name,
        query: project.id,
        projectId: project.id,
        projectName: project.name,
        rootPath: project.rootPath,
      },
      runtimeEnvironment,
      toolchain,
      [],
      locale,
      t
    );
  }

  // Ordinary directory target: resolve exactly the way load_project_context does when
  // given a path (a path under a registered project still resolves to that project).
  let canonicalDir: string;
  try {
    canonicalDir = resolveCanonicalPath(target.rootPath);
  } catch {
    canonicalDir = target.rootPath;
  }
  if (!fs.existsSync(canonicalDir) || !fs.statSync(canonicalDir).isDirectory()) {
    const reason = t("ctxPreview.empty.dirNotFound");
    return buildEmptyPreview(
      deps,
      {
        kind: "directory",
        requestedKind: "directory",
        label: target.rootPath,
        query: canonicalDir,
        rootPath: canonicalDir,
      },
      "not_found",
      reason,
      { state: "unavailable", reason, note: t("ctxPreview.empty.dirNote") },
      [],
      t
    );
  }

  const matched = deps.projectStore.findProjectByQuery(canonicalDir);
  if (matched) {
    return buildProjectPreview(
      deps,
      matched,
      {
        kind: "project",
        requestedKind: "directory",
        label: matched.name,
        query: canonicalDir,
        projectId: matched.id,
        projectName: matched.name,
        rootPath: matched.rootPath,
      },
      runtimeEnvironment,
      toolchain,
      [t("ctxPreview.warning.projectScope", { name: matched.name })],
      locale,
      t
    );
  }

  const access = buildAccess(deps, "directory", undefined, canonicalDir, t);
  if (access.state === "blocked") {
    return buildEmptyPreview(
      deps,
      {
        kind: "directory",
        requestedKind: "directory",
        label: canonicalDir,
        query: canonicalDir,
        rootPath: canonicalDir,
      },
      "blocked",
      access.reason ?? t("ctxPreview.empty.dirBlocked"),
      access,
      [],
      t
    );
  }
  const ctx = deps.projectStore.buildMergedContext(undefined, canonicalDir);
  const skills = deps.skillStore.listDiscoverableSkills({ includeProjectSkills: false });
  const assembled = assembleContext({
    scope: "directory",
    directoryPath: canonicalDir,
    promptModules: deps.projectStore.listPromptModules(),
    repoGuides: ctx.repoGuides,
    skills,
    mcpBridge: deps.mcpBridge,
    bridgeProject: undefined,
    runtimeEnvironment,
    toolchain,
  });
  return finishPreview(deps, {
    target: {
      kind: "directory",
      requestedKind: "directory",
      label: canonicalDir,
      query: canonicalDir,
      rootPath: canonicalDir,
    },
    access,
    warnings: collectSourceWarnings(deps, "directory", undefined, t),
    assembled,
    runtimeEnvironmentContext: runtimeEnvironment,
    toolchainContext: toolchain,
  }, locale, t);
}
