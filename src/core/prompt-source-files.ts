import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizePathKey } from "../approval/store.js";
import type { PromptModuleScope, PromptModuleSourceBinding } from "./prompt-modules.js";
import type {
  MarkdownSectionInfo,
  SectionSelectionIssue,
  SectionSelector,
} from "./markdown-sections.js";
import type { TextDiffResult } from "./text-diff.js";

export const MAX_SOURCE_FILE_BYTES = 512 * 1024;
export const EXTERNAL_SOURCE_EXCERPT_CHARS = 6000;

export type SourceReadErrorCode =
  | "missing"
  | "blocked"
  | "not_absolute"
  | "bad_extension"
  | "too_large"
  | "not_file"
  | "binary";

export interface SourceFileSnapshot {
  selectedPath: string;
  realPath: string;
  selectedWasSymlink: boolean;
  content: string;
  sha256: string;
  sizeBytes: number;
  mtimeMs: number;
}

export type SourceReadOutcome =
  | { ok: true; snapshot: SourceFileSnapshot }
  | { ok: false; code: SourceReadErrorCode; reason: string };

export type SourceHealthState = "ok" | "missing" | "link_changed" | "blocked";

export interface PromptModuleSourceHealth {
  state: SourceHealthState;
  warning?: string;
  checkedAt: number;
  /** 本次健康检查解析到的真实路径；供桌面界面按当前语言重组告警文案，不参与协议返回。 */
  realPath?: string;
}

export interface ExternalSourcePreview {
  selectedPath: string;
  realPath: string;
  sizeBytes: number;
  charCount: number;
  sha256: string;
  excerpt: string;
  excerptTruncated: boolean;
  /** 供按章节导入选择标题；只含标题元数据，不含正文。 */
  headings: MarkdownSectionInfo[];
}

export type PromptModuleImportMode = "copy" | "reference";

export interface ImportPromptModuleSourceInput {
  sourcePath: string;
  expectedSha256: string;
  expectedRealPath: string;
  mode: PromptModuleImportMode;
  title?: string;
  scope?: PromptModuleScope;
  projectId?: string | null;
  maxChars?: number | null;
  order?: number;
  /** 指定时只导入这些章节（含其子节），未选章节绝不进入模块正文。 */
  selectors?: SectionSelector[];
}

export type ModuleSourceInspectionStatus =
  | "ok"
  | "changed"
  | "missing"
  | "link_changed"
  | "blocked"
  | "too_large"
  | "not_file"
  | "binary"
  | "section_missing"
  | "section_ambiguous";

export interface ModuleSourceInspection {
  status: ModuleSourceInspectionStatus;
  moduleId: string;
  sourceKind: "file_copy" | "file_reference";
  selectedPath: string;
  approvedSourceHash: string;
  approvedContent: string;
  warning?: string;
  reason?: string;
  note?: string;
  /** 仅在候选内容安全可用时提供（所选章节正文或无章节选择时的全文）；章节失配/歧义时省略。 */
  currentSourceHash?: string;
  candidateRealPath?: string;
  candidateContent?: string;
  sizeBytes?: number;
  diff?: TextDiffResult;
  /** 文件来源哈希有变化，但所选章节正文无变化时为 true。 */
  sourceChangedOutsideSelection?: boolean;
  sectionIssues?: SectionSelectionIssue[];
  headings?: MarkdownSectionInfo[];
}

export type SectionChangePreview =
  | {
      status: "ready";
      selectors: SectionSelector[] | null;
      sourceHash: string;
      realPath: string;
      nextContentHash: string;
      nextContent: string;
      diff: TextDiffResult;
      previousSelectors: SectionSelector[] | null;
      headings: MarkdownSectionInfo[];
    }
  | {
      status: "selection_issue" | "missing" | "link_changed" | "blocked" | "too_large" | "not_file" | "binary";
      reason: string;
      issues?: SectionSelectionIssue[];
      headings?: MarkdownSectionInfo[];
      sourceHash?: string;
    };

export interface ApplySectionSelectionInput {
  /** null 表示明确选择恢复整文件（须预览确认，绝不自动回退）；数组表示只复用这些章节。 */
  selectors: SectionSelector[] | null;
  expectedSourceHash: string;
  expectedNextContentHash: string;
}

export type RedlineReasonLookup = (canonicalOrSelectedPath: string) => string | null;

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function normalizeSourceText(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

export function isMarkdownFilename(filePath: string): boolean {
  return /\.(md|markdown)$/i.test(filePath);
}

/**
 * 来源身份与异常健康检查：只做 lstat / realpath / stat 元数据核对与红线检查，
 * 绝不打开或读取源文件正文。组装器与状态快照用它发现文件丢失、链接改指或红线命中。
 */
export function checkBoundSourceHealth(
  source: PromptModuleSourceBinding,
  getRedlineReason: RedlineReasonLookup
): PromptModuleSourceHealth {
  const checkedAt = Date.now();
  const selectedRedline = getRedlineReason(source.selectedPath);
  if (selectedRedline) {
    return {
      state: "blocked",
      checkedAt,
      warning: `来源路径命中红线或敏感拦截规则（${selectedRedline}），已停止读取来源文件；当前仍仅发送上次获批版本，撤销引用后立即不再发送。`,
    };
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(source.selectedPath);
  } catch {
    return {
      state: "missing",
      checkedAt,
      warning: `来源文件已丢失或不可访问（${source.selectedPath}），已停止读取来源文件；当前仍仅发送上次获批版本，可撤销引用。`,
    };
  }
  if (lstat.isSymbolicLink() !== source.selectedWasSymlink) {
    return {
      state: "link_changed",
      checkedAt,
      warning: `来源路径的符号链接属性与绑定时不同（链接结构已改指，${source.selectedPath}），已停止读取来源文件；当前仍仅发送上次获批版本。`,
    };
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(source.selectedPath);
  } catch {
    return {
      state: "missing",
      checkedAt,
      warning: `来源真实路径解析失败（链接失效或文件已移走，${source.selectedPath}），已停止读取来源文件；当前仍仅发送上次获批版本。`,
    };
  }
  if (normalizePathKey(realPath) !== normalizePathKey(source.approvedRealPath)) {
    return {
      state: "link_changed",
      checkedAt,
      realPath,
      warning: `来源链接或目录联接已改指到其他路径（realpath 由批准时的 ${source.approvedRealPath} 变为 ${realPath}），已停止读取来源文件；当前仍仅发送上次获批版本，绝不把改指目标正文发出。`,
    };
  }
  const realRedline = getRedlineReason(realPath);
  if (realRedline) {
    return {
      state: "blocked",
      checkedAt,
      realPath,
      warning: `来源真实路径命中红线或敏感拦截规则（${realRedline}），已停止读取来源文件；当前仍仅发送上次获批版本。`,
    };
  }
  return { state: "ok", checkedAt, realPath };
}

/**
 * 安全读取明确选定的本机 Markdown 文件快照。严格顺序：
 * 1) 绝对路径与 .md/.markdown 扩展名校验 -> 2) 红线字符串检查（不读盘） ->
 * 3) lstat/realpath 链接目标与红线复核 -> 4) stat 大小上限（超限绝不 readFileSync） ->
 * 5) 读取字节、NUL 检查、BOM 归一化与 SHA-256 -> 6) 读后再核 realpath 未改指。
 */
export function readMarkdownSourceFile(
  filePath: unknown,
  getRedlineReason: RedlineReasonLookup
): SourceReadOutcome {
  if (typeof filePath !== "string" || !filePath.trim()) {
    return { ok: false, code: "missing", reason: "必须提供非空的源文件绝对路径" };
  }
  if (!path.isAbsolute(filePath)) {
    return {
      ok: false,
      code: "not_absolute",
      reason: "源文件路径必须是本机绝对路径，拒绝相对路径以防路径越界",
    };
  }
  const selectedPath = path.resolve(filePath);
  if (!isMarkdownFilename(selectedPath)) {
    return {
      ok: false,
      code: "bad_extension",
      reason: "仅允许导入 Markdown 文件（扩展名 .md 或 .markdown）",
    };
  }
  const selectedRedline = getRedlineReason(selectedPath);
  if (selectedRedline) {
    return { ok: false, code: "blocked", reason: selectedRedline };
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(selectedPath);
  } catch {
    return { ok: false, code: "missing", reason: `源文件不存在或不可访问：${selectedPath}` };
  }
  const selectedWasSymlink = lstat.isSymbolicLink();

  let realPath: string;
  try {
    realPath = fs.realpathSync(selectedPath);
  } catch {
    return { ok: false, code: "missing", reason: `源文件真实路径解析失败（链接失效）：${selectedPath}` };
  }
  const realRedline = getRedlineReason(realPath);
  if (realRedline) {
    return { ok: false, code: "blocked", reason: realRedline };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return { ok: false, code: "missing", reason: `源文件状态读取失败：${selectedPath}` };
  }
  if (!stat.isFile()) {
    return { ok: false, code: "not_file", reason: "所选路径不是普通文件，拒绝读取" };
  }
  if (stat.size > MAX_SOURCE_FILE_BYTES) {
    return {
      ok: false,
      code: "too_large",
      reason: `源文件大小 ${stat.size} 字节超过 ${MAX_SOURCE_FILE_BYTES} 字节（512 KiB）上限，拒绝读取`,
    };
  }

  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(realPath);
  } catch {
    return { ok: false, code: "missing", reason: `源文件读取失败或权限不足：${selectedPath}` };
  }
  if (buffer.includes(0)) {
    return { ok: false, code: "binary", reason: "源文件包含 NUL 字节（疑似二进制文件），拒绝作为规范文本读取" };
  }
  if (buffer.byteLength > MAX_SOURCE_FILE_BYTES) {
    return {
      ok: false,
      code: "too_large",
      reason: `源文件读取后大小超过 ${MAX_SOURCE_FILE_BYTES} 字节上限，已丢弃`,
    };
  }

  // Post-read identity check: refuse snapshots taken across a concurrent link swap.
  try {
    const afterRealPath = fs.realpathSync(selectedPath);
    if (normalizePathKey(afterRealPath) !== normalizePathKey(realPath)) {
      return {
        ok: false,
        code: "blocked",
        reason: "读取过程中源文件链接目标发生变化，已丢弃本次读取内容",
      };
    }
  } catch {
    return { ok: false, code: "missing", reason: "读取后源文件已消失或不可访问，本次读取内容作废" };
  }

  const content = normalizeSourceText(buffer.toString("utf8"));
  return {
    ok: true,
    snapshot: {
      selectedPath,
      realPath,
      selectedWasSymlink,
      content,
      sha256: sha256Text(content),
      sizeBytes: buffer.byteLength,
      mtimeMs: stat.mtimeMs,
    },
  };
}
