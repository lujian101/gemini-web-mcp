import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "../config.js";
import { isPathInside, isSensitiveEntryName, resolveCanonicalPath } from "../approval/store.js";
import type { ProjectRecord, ProjectStore } from "./projects.js";
import { readTextFileSafe } from "./tools.js";

export type SkillScope = "global" | "project";
export type SkillRootKind = "default" | "extra" | "project";

export type SkillWarningKind =
  | "broken_link"
  | "redline"
  | "cycle"
  | "name_conflict"
  | "parse_error"
  | "scan_error";

export interface SkillWarning {
  path: string;
  kind: SkillWarningKind;
  reason: string;
  projectName?: string;
}

export interface SkillRootStatus {
  path: string;
  kind: SkillRootKind;
  exists: boolean;
  projectId?: string;
  projectName?: string;
}

export interface SkillItem {
  /** Stable unique identifier: global:<dirName>[:hash] or project:<projectId>:<dirName>. */
  key: string;
  name: string;
  dirName: string;
  description: string;
  scope: SkillScope;
  rootDir: string;
  /** Directory entry path under the scan root (may itself be a symlink / junction). */
  path: string;
  /** Canonical real directory path after following links. */
  realPath: string;
  isSymlinkOrJunction: boolean;
  linkTarget?: string;
  skillFileName: string;
  /** POSIX-style relative paths of readable non-sensitive attachment files. */
  attachments: string[];
  /** Tool-level enable switch (new skills default to false). */
  enabled: boolean;
  /** Raw frontmatter `disable-model-invocation: true` declaration from SKILL.md. */
  disableModelInvocation: boolean;
  /** Metadata default for model proactive invocation (`!disableModelInvocation`). */
  metadataModelInvocable: boolean;
  /** Effective setting after applying any local desktop override. */
  modelInvocable: boolean;
  /** True when a local override exists and differs from metadataModelInvocable. */
  modelInvocableOverridden: boolean;
  /** True absolute path to the SKILL.md file (realPath + skillFileName). */
  filePath: string;
  projectId?: string;
  projectName?: string;
}

export interface SkillSnapshot {
  defaultGlobalRoot: string;
  extraSkillRoots: string[];
  roots: SkillRootStatus[];
  scannedAt: number;
  items: SkillItem[];
  warnings: SkillWarning[];
  enabledCount: number;
  autoVisibleCount: number;
  manualEnabledCount: number;
  totalCount: number;
}

export interface SkillPreviewResult {
  skill: SkillItem;
  relativePath: string;
  sizeBytes: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  content: string;
}

export interface SkillReadResult extends SkillPreviewResult {
  sha256: string;
  truncatedReason?: "lines" | "bytes";
  nextPage?: { startLine: number; startColumn?: number };
}

export interface SkillFullTextResult {
  skill: SkillItem;
  filePath: string;
  relativePath: string;
  sizeBytes: number;
  totalLines: number;
  content: string;
}

export interface SkillStoreOptions {
  stateDir: string;
  projectStore: ProjectStore;
  /** Test override to avoid touching the real user home directory. */
  defaultGlobalRoot?: string;
}

export interface ListEnabledSkillsOptions {
  project?: ProjectRecord;
  /** 设为 false 时排除全部项目级技能（用于普通授权目录加载通用上下文）。 */
  includeProjectSkills?: boolean;
  query?: string;
}

export interface ReadSkillContentOptions {
  project?: ProjectRecord;
  relativePath?: string;
  startLine?: number;
  endLine?: number;
  startColumn?: number;
}

interface PersistedSkillStateV3 {
  version: 3;
  extraSkillRoots: string[];
  enabledSkills: string[];
  modelInvocableOverrides?: Record<string, boolean>;
}

export class SkillNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillNotFoundError";
  }
}

export class SkillBlockedError extends Error {
  constructor(
    message: string,
    public readonly code: "disabled" | "blocked" = "blocked"
  ) {
    super(message);
    this.name = "SkillBlockedError";
  }
}

const SKIP_SCAN_ENTRIES = new Set([".git", "node_modules", ".hg", ".svn"]);
const MAX_ATTACHMENT_DEPTH = 4;
const MAX_ATTACHMENTS_PER_SKILL = 100;
const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024;
const MAX_METADATA_BYTES = 256 * 1024;
const MAX_DESCRIPTION_CHARS = 180;

function normalizeCompare(p: string): string {
  const cleaned = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" || process.platform === "darwin"
    ? cleaned.toLowerCase()
    : cleaned;
}

function truncateSummary(text: string, maxChars = MAX_DESCRIPTION_CHARS): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

function unquoteYamlScalar(raw: string): string {
  const value = raw.trim();
  const doubleQuoted = /^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/.exec(value);
  if (doubleQuoted) {
    return doubleQuoted[1]
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  const singleQuoted = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(value);
  if (singleQuoted) {
    return singleQuoted[1].replace(/''/g, "'");
  }
  // Strip trailing unquoted YAML comments (preceded by whitespace).
  return value.replace(/\s+#.*$/, "").trim();
}

function parseYamlBoolean(raw: string): boolean | undefined {
  const unquoted = unquoteYamlScalar(raw).toLowerCase();
  if (unquoted === "true") return true;
  if (unquoted === "false") return false;
  return undefined;
}

function parseFrontmatterFields(lines: string[]): Record<string, string> {
  const fields: Record<string, string> = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i++;
      continue;
    }
    // Only top-level keys (no leading indentation).
    const match = /^([A-Za-z0-9_-]+):(?:\s+(.*))?$/.exec(line);
    if (!match) {
      i++;
      continue;
    }
    const key = match[1];
    const rawValue = (match[2] ?? "").trim();
    if (
      key !== "name" &&
      key !== "description" &&
      key !== "disable-model-invocation" &&
      key !== "disable_model_invocation"
    ) {
      i++;
      continue;
    }

    const blockMatch = /^([|>])([+-]?)\s*(?:#.*)?$/.exec(rawValue);
    if (blockMatch) {
      const style = blockMatch[1];
      const collected: string[] = [];
      i++;
      while (i < lines.length) {
        const next = lines[i];
        if (next.trim() === "") {
          collected.push("");
          i++;
          continue;
        }
        if (!/^[ \t]/.test(next)) break;
        collected.push(next);
        i++;
      }
      const nonEmptyIndents = collected
        .filter((l) => l.trim().length > 0)
        .map((l) => /^[ \t]*/.exec(l)![0].length);
      const minIndent = nonEmptyIndents.length > 0 ? Math.min(...nonEmptyIndents) : 0;
      const dedented = collected.map((l) => (l.trim() ? l.slice(minIndent) : ""));
      // Drop trailing blank lines introduced before the next top-level key.
      while (dedented.length > 0 && dedented[dedented.length - 1] === "") {
        dedented.pop();
      }
      if (style === "|") {
        fields[key] = dedented.join("\n").trim();
      } else {
        // Folded block: single newlines become spaces, blank lines keep paragraph breaks.
        const paragraphs: string[] = [];
        let current: string[] = [];
        for (const l of dedented) {
          if (l === "") {
            if (current.length > 0) {
              paragraphs.push(current.join(" "));
              current = [];
            }
          } else {
            current.push(l.trim());
          }
        }
        if (current.length > 0) paragraphs.push(current.join(" "));
        fields[key] = paragraphs.join("\n").trim();
      }
      continue;
    }

    fields[key] = unquoteYamlScalar(rawValue);
    i++;
  }
  return fields;
}

function stripMarkdownInline(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .trim();
}

function extractFallbackDescription(body: string): string {
  const lines = body.split(/\r?\n/);
  const blocks: Array<{ text: string; isHeading: boolean }> = [];
  let current: string[] = [];
  let currentIsHeading = false;
  let inFence = false;
  let inComment = false;

  const flush = () => {
    if (current.length > 0) {
      const joined = stripMarkdownInline(current.join(" "));
      if (joined) blocks.push({ text: joined, isHeading: currentIsHeading });
      current = [];
      currentIsHeading = false;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith("<!--")) inComment = true;
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    if (/^(```|~~~)/.test(line)) {
      flush();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!line) {
      flush();
      continue;
    }
    // Skip standalone badge / image / HTML blocks.
    if (/^(!\[|<img\b|<p\b|<div\b|<a\b)/i.test(line)) continue;

    const headingMatch = /^#{1,6}\s+(.+)$/.exec(line);
    if (headingMatch) {
      flush();
      const headingText = stripMarkdownInline(headingMatch[1].replace(/\s+#+\s*$/, ""));
      if (headingText) blocks.push({ text: headingText, isHeading: true });
      continue;
    }

    const cleaned = line
      .replace(/^>\s?/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+\.\s+/, "");
    if (current.length > 0 && currentIsHeading) flush();
    current.push(cleaned);
  }
  flush();

  const paragraph = blocks.find((b) => !b.isHeading);
  if (paragraph) return truncateSummary(paragraph.text);
  return blocks.length > 0 ? truncateSummary(blocks[0].text) : "";
}

export function parseSkillMarkdown(
  raw: string,
  fallbackName: string
): { name: string; description: string; disableModelInvocation: boolean } {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const lines = text.split(/\r?\n/);
  let name = "";
  let description = "";
  let disableModelInvocation = false;
  let body = text;

  if (lines[0]?.trim() === "---") {
    let endIdx = -1;
    for (let i = 1; i < lines.length; i++) {
      const t = lines[i].trim();
      if (t === "---" || t === "...") {
        endIdx = i;
        break;
      }
    }
    if (endIdx > 0) {
      const fields = parseFrontmatterFields(lines.slice(1, endIdx));
      name = (fields.name ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
      description = truncateSummary(fields.description ?? "");
      const rawDisable = fields["disable-model-invocation"] ?? fields["disable_model_invocation"];
      if (rawDisable !== undefined) {
        disableModelInvocation = parseYamlBoolean(rawDisable) ?? false;
      }
      body = lines.slice(endIdx + 1).join("\n");
    }
  }

  if (!description) {
    description = extractFallbackDescription(body);
  }

  return {
    name: name || fallbackName,
    description,
    disableModelInvocation,
  };
}

function isProbablyTextFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(1024);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export class SkillStore {
  private readonly filePath: string;
  private readonly projectStore: ProjectStore;
  private readonly defaultGlobalRoot: string;
  private extraSkillRoots: string[] = [];
  private enabledSkills = new Set<string>();
  private modelInvocableOverrides = new Map<string, boolean>();
  private snapshot: SkillSnapshot;

  constructor(opts: SkillStoreOptions) {
    this.filePath = path.join(opts.stateDir, "skills-state.json");
    this.projectStore = opts.projectStore;
    this.defaultGlobalRoot = path.resolve(
      opts.defaultGlobalRoot ?? path.join(os.homedir(), ".agents", "skills")
    );
    this.load();
    this.snapshot = this.scan();
    // Keep the skill index consistent with project registrations and custom redlines
    // even when SkillStore is used standalone without HubService.
    this.projectStore.onDidChange(() => {
      this.refresh();
    });
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as {
        version?: number;
        extraSkillRoots?: string[];
        enabledSkills?: string[];
        skillModes?: Record<string, unknown>;
        modelInvocableOverrides?: Record<string, unknown>;
      };

      if (parsed.version === 1 && Array.isArray(parsed.enabledSkills)) {
        // v1 whitelist had no local invocable override; follow SKILL.md metadata.
        for (const key of parsed.enabledSkills) {
          if (typeof key === "string" && key.trim()) this.enabledSkills.add(key.trim());
        }
      } else if (parsed.version === 2 && parsed.skillModes && typeof parsed.skillModes === "object") {
        // Migrate v2 modes into orthogonal enabled + override attributes:
        // "auto" -> enabled only (respect SKILL.md metadata);
        // "manual" -> enabled + explicit modelInvocable=false override so manual skills stay hidden.
        for (const [rawKey, mode] of Object.entries(parsed.skillModes)) {
          const key = rawKey.trim();
          if (!key) continue;
          if (mode === "auto") {
            this.enabledSkills.add(key);
          } else if (mode === "manual") {
            this.enabledSkills.add(key);
            this.modelInvocableOverrides.set(key, false);
          }
        }
      } else if (parsed.version === 3) {
        if (Array.isArray(parsed.enabledSkills)) {
          for (const key of parsed.enabledSkills) {
            if (typeof key === "string" && key.trim()) this.enabledSkills.add(key.trim());
          }
        }
        if (parsed.modelInvocableOverrides && typeof parsed.modelInvocableOverrides === "object") {
          for (const [rawKey, val] of Object.entries(parsed.modelInvocableOverrides)) {
            const key = rawKey.trim();
            if (key && typeof val === "boolean") {
              this.modelInvocableOverrides.set(key, val);
            }
          }
        }
      }
      if (Array.isArray(parsed.extraSkillRoots)) {
        const seen = new Set<string>([normalizeCompare(this.defaultGlobalRoot)]);
        for (const entry of parsed.extraSkillRoots) {
          if (typeof entry !== "string" || !entry.trim() || !path.isAbsolute(entry.trim())) continue;
          try {
            const canonical = resolveCanonicalPath(entry.trim());
            if (seen.has(normalizeCompare(canonical))) continue;
            if (this.projectStore.checkCombinedRedline(canonical).blocked) continue;
            seen.add(normalizeCompare(canonical));
            this.extraSkillRoots.push(canonical);
          } catch {
            // Skip malformed persisted entries.
          }
        }
      }
    } catch {
      // Corrupt skills-state.json falls back to safe defaults (all skills disabled).
      this.extraSkillRoots = [];
      this.enabledSkills = new Set();
      this.modelInvocableOverrides = new Map();
    }
  }

  private save(): void {
    const modelInvocableOverrides: Record<string, boolean> = {};
    for (const [key, val] of [...this.modelInvocableOverrides.entries()].sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      modelInvocableOverrides[key] = val;
    }
    const payload: PersistedSkillStateV3 = {
      version: 3,
      extraSkillRoots: [...this.extraSkillRoots],
      enabledSkills: [...this.enabledSkills].sort(),
      modelInvocableOverrides,
    };
    writeFileAtomic(this.filePath, JSON.stringify(payload, null, 2));
  }

  getSnapshot(): SkillSnapshot {
    return this.snapshot;
  }

  refresh(): SkillSnapshot {
    this.snapshot = this.scan();
    return this.snapshot;
  }

  addExtraSkillRoot(dirPath: string): SkillSnapshot {
    const trimmed = dirPath.trim();
    if (!trimmed) throw new Error("技能扫描目录不能为空");
    if (!path.isAbsolute(trimmed)) throw new Error("请提供技能扫描目录的绝对路径");
    const canonical = resolveCanonicalPath(trimmed);
    const redline = this.projectStore.checkCombinedRedline(canonical);
    if (redline.blocked) throw new Error(redline.reason ?? "目录命中敏感红线");
    if (!fs.existsSync(canonical) || !fs.statSync(canonical).isDirectory()) {
      throw new Error(`目录不存在或不是有效文件夹：${canonical}`);
    }
    const targetKey = normalizeCompare(canonical);
    if (
      targetKey === normalizeCompare(this.defaultGlobalRoot) ||
      this.extraSkillRoots.some((r) => normalizeCompare(r) === targetKey)
    ) {
      throw new Error("该目录已在技能扫描根目录列表中");
    }
    this.extraSkillRoots.push(canonical);
    this.save();
    return this.refresh();
  }

  removeExtraSkillRoot(dirPath: string): SkillSnapshot {
    const targetKey = normalizeCompare(dirPath.trim());
    const next = this.extraSkillRoots.filter((r) => normalizeCompare(r) !== targetKey);
    if (next.length === this.extraSkillRoots.length) {
      throw new Error(`未找到自定义技能扫描目录：${dirPath}`);
    }
    this.extraSkillRoots = next;
    this.save();
    return this.refresh();
  }

  setSkillEnabled(key: string, enabled: boolean): SkillSnapshot {
    const target = this.snapshot.items.find((item) => item.key === key);
    if (!target) throw new SkillNotFoundError(`未找到已扫描的技能：${key}`);
    if (enabled) {
      this.enabledSkills.add(key);
    } else {
      this.enabledSkills.delete(key);
    }
    return this.commitState();
  }

  setAllSkills(
    enabled: boolean,
    scope?: SkillScope,
    keys?: readonly string[]
  ): SkillSnapshot {
    const keyFilter = keys ? new Set(keys) : null;
    for (const item of this.snapshot.items) {
      if (scope && item.scope !== scope) continue;
      if (keyFilter && !keyFilter.has(item.key)) continue;
      if (enabled) {
        this.enabledSkills.add(item.key);
      } else {
        this.enabledSkills.delete(item.key);
      }
    }
    return this.commitState();
  }

  setSkillModelInvocable(key: string, value: boolean | null): SkillSnapshot {
    if (value !== null && typeof value !== "boolean") {
      throw new Error(`无效的模型调用属性取值：${String(value)}`);
    }
    const target = this.snapshot.items.find((item) => item.key === key);
    if (!target) throw new SkillNotFoundError(`未找到已扫描的技能：${key}`);
    if (value === null || value === target.metadataModelInvocable) {
      this.modelInvocableOverrides.delete(key);
    } else {
      this.modelInvocableOverrides.set(key, value);
    }
    return this.commitState();
  }

  private commitState(): SkillSnapshot {
    this.save();
    const items = this.snapshot.items.map((item) => {
      const enabled = this.enabledSkills.has(item.key);
      const override = this.modelInvocableOverrides.get(item.key);
      const modelInvocableOverridden =
        override !== undefined && override !== item.metadataModelInvocable;
      const modelInvocable = modelInvocableOverridden ? override : item.metadataModelInvocable;
      return {
        ...item,
        enabled,
        modelInvocable,
        modelInvocableOverridden,
      };
    });
    const enabledCount = items.filter((item) => item.enabled).length;
    const autoVisibleCount = items.filter((item) => item.enabled && item.modelInvocable).length;
    const manualEnabledCount = items.filter((item) => item.enabled && !item.modelInvocable).length;
    this.snapshot = {
      ...this.snapshot,
      items,
      enabledCount,
      autoVisibleCount,
      manualEnabledCount,
    };
    return this.snapshot;
  }

  listDiscoverableSkills(opts: ListEnabledSkillsOptions = {}): SkillItem[] {
    const query = opts.query?.trim().toLowerCase();
    return this.snapshot.items.filter((item) => {
      if (!item.enabled || !item.modelInvocable) return false;
      if (opts.includeProjectSkills === false && item.scope === "project") {
        return false;
      }
      if (opts.project && item.scope === "project" && item.projectId !== opts.project.id) {
        return false;
      }
      if (query) {
        const haystack = [item.name, item.dirName, item.key, item.description, item.projectName ?? ""]
          .join("\n")
          .toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    });
  }

  listEnabledSkills(opts: ListEnabledSkillsOptions = {}): SkillItem[] {
    return this.listDiscoverableSkills(opts);
  }

  resolveReadableSkill(nameOrKey: string, project?: ProjectRecord): SkillItem {
    const trimmed = nameOrKey.trim();
    if (!trimmed) throw new SkillNotFoundError("技能名称不能为空");
    const readable = this.snapshot.items.filter((item) => item.enabled);
    const lower = trimmed.toLowerCase();

    // 1. Explicit key match is unambiguous across scopes and projects.
    const byKey = readable.find((item) => item.key === trimmed);
    if (byKey) return byKey;

    // 2. When a project context is given, its readable project-level skill shadows global ones.
    if (project) {
      const projectSkills = readable.filter(
        (item) => item.scope === "project" && item.projectId === project.id
      );
      const projectMatch =
        projectSkills.find((item) => item.dirName.toLowerCase() === lower) ??
        projectSkills.find((item) => item.name.toLowerCase() === lower);
      if (projectMatch) return projectMatch;
    }

    // 3. Fall back to readable global skills (first configured scan root wins on duplicates).
    const globalSkills = readable.filter((item) => item.scope === "global");
    const globalMatch =
      globalSkills.find((item) => item.dirName.toLowerCase() === lower) ??
      globalSkills.find((item) => item.name.toLowerCase() === lower);
    if (globalMatch) return globalMatch;

    const knownByKey = this.snapshot.items.find((item) => item.key === trimmed);
    const knownInProject = project
      ? this.snapshot.items.find(
          (item) =>
            item.scope === "project" &&
            item.projectId === project.id &&
            (item.dirName.toLowerCase() === lower || item.name.toLowerCase() === lower)
        )
      : undefined;
    const knownGlobal = this.snapshot.items.find(
      (item) =>
        item.scope === "global" &&
        (item.dirName.toLowerCase() === lower || item.name.toLowerCase() === lower)
    );
    const known = knownByKey ?? knownInProject ?? knownGlobal;
    if (known) {
      throw new SkillBlockedError(
        `技能「${trimmed}」当前处于停用状态，请先在桌面技能库开启后再读取。`,
        "disabled"
      );
    }
    throw new SkillNotFoundError(
      `未找到可读取的技能「${trimmed}」，请先在桌面技能库开启对应技能或调用 list_skills 查看可主动发现的技能。`
    );
  }

  /** @deprecated Use resolveReadableSkill; kept for backwards compatibility. */
  resolveEnabledSkill(nameOrKey: string, project?: ProjectRecord): SkillItem {
    return this.resolveReadableSkill(nameOrKey, project);
  }

  readSkillContent(nameOrKey: string, opts: ReadSkillContentOptions = {}): SkillReadResult {
    const skill = this.resolveReadableSkill(nameOrKey, opts.project);
    return this.readSkillFileSafe(skill, opts.relativePath, {
      startLine: opts.startLine,
      endLine: opts.endLine,
      startColumn: opts.startColumn,
    });
  }

  /** Desktop-only preview: allows inspecting any scanned skill before enabling it. */
  readSkillPreview(key: string): SkillPreviewResult {
    const skill = this.snapshot.items.find((item) => item.key === key);
    if (!skill) throw new SkillNotFoundError(`未找到已扫描的技能：${key}`);
    const result = this.readSkillFileSafe(skill, skill.skillFileName);
    return {
      skill: result.skill,
      relativePath: result.relativePath,
      sizeBytes: result.sizeBytes,
      totalLines: result.totalLines,
      startLine: result.startLine,
      endLine: result.endLine,
      truncated: result.truncated,
      content: result.content,
    };
  }

  /** Desktop-only full-text read without the 400-line pagination cap (still enforces 2 MiB / NUL / redline). */
  readSkillFullText(key: string): SkillFullTextResult {
    const skill = this.snapshot.items.find((item) => item.key === key);
    if (!skill) throw new SkillNotFoundError(`未找到已扫描的技能：${key}`);
    const { targetCanonical, relativePath } = this.resolveSkillFilePath(skill, skill.skillFileName);

    const stat = fs.statSync(targetCanonical);
    if (!stat.isFile()) {
      throw new SkillBlockedError("目标路径不是普通文件");
    }
    if (stat.size > MAX_SKILL_FILE_BYTES) {
      throw new SkillBlockedError(`文件体积超过读取上限（${MAX_SKILL_FILE_BYTES} 字节）`);
    }
    const buf = fs.readFileSync(targetCanonical);
    if (buf.byteLength > MAX_SKILL_FILE_BYTES) {
      throw new SkillBlockedError(`文件体积超过读取上限（${MAX_SKILL_FILE_BYTES} 字节）`);
    }
    if (buf.includes(0)) {
      throw new SkillBlockedError("检测到二进制文件（含 NUL 字节），已拒绝读取");
    }

    const content = buf.toString("utf8");
    return {
      skill,
      filePath: skill.filePath,
      relativePath,
      sizeBytes: buf.byteLength,
      totalLines: content.split(/\r?\n/).length,
      content,
    };
  }

  private readSkillFileSafe(
    skill: SkillItem,
    relativePath: string | undefined,
    paging: { startLine?: number; endLine?: number; startColumn?: number } = {}
  ): SkillReadResult & { absolutePath: string } {
    const { targetCanonical, relativePath: normalizedRelative } = this.resolveSkillFilePath(
      skill,
      relativePath
    );

    let result: ReturnType<typeof readTextFileSafe>;
    try {
      result = readTextFileSafe(targetCanonical, paging);
    } catch (err) {
      throw new SkillBlockedError((err as Error).message);
    }

    return {
      skill,
      absolutePath: targetCanonical,
      relativePath: normalizedRelative,
      sizeBytes: result.sizeBytes,
      sha256: result.sha256,
      totalLines: result.totalLines,
      startLine: result.startLine,
      endLine: result.endLine,
      truncated: result.truncated,
      truncatedReason: result.truncatedReason,
      nextPage: result.nextPage,
      content: result.content,
    };
  }

  private resolveSkillFilePath(
    skill: SkillItem,
    relativePath: string | undefined
  ): { targetCanonical: string; relativePath: string } {
    let requested = relativePath?.trim();
    if (!requested || requested === ".") {
      requested = skill.skillFileName;
    } else if (
      requested.toLowerCase() === "skill.md" &&
      !requested.includes("/") &&
      !requested.includes("\\")
    ) {
      requested = skill.skillFileName;
    }

    if (requested.includes("\0")) {
      throw new SkillBlockedError("非法的文件路径");
    }
    if (
      path.isAbsolute(requested) ||
      /^[A-Za-z]:[\\/]/.test(requested) ||
      requested.startsWith("\\\\") ||
      requested.startsWith("/")
    ) {
      throw new SkillBlockedError("仅允许读取技能目录内的相对路径，禁止绝对路径");
    }

    const segments = requested.split(/[\\/]+/).filter((seg) => seg !== "" && seg !== ".");
    if (
      segments.length === 0 ||
      segments.some((seg) => seg === ".." || SKIP_SCAN_ENTRIES.has(seg) || isSensitiveEntryName(seg))
    ) {
      throw new SkillBlockedError("禁止路径逃逸（../）或访问敏感/忽略目录");
    }

    const skillRootCanonical = resolveCanonicalPath(skill.realPath);
    const targetCanonical = resolveCanonicalPath(path.resolve(skillRootCanonical, ...segments));
    if (
      !isPathInside(targetCanonical, skillRootCanonical) ||
      normalizeCompare(targetCanonical) === normalizeCompare(skillRootCanonical)
    ) {
      throw new SkillBlockedError(`路径逃逸拦截：目标路径不在技能「${skill.name}」根目录内`);
    }

    const redline = this.projectStore.checkCombinedRedline(targetCanonical);
    if (redline.blocked) {
      throw new SkillBlockedError(redline.reason ?? "目标路径命中敏感红线");
    }

    if (!fs.existsSync(targetCanonical)) {
      throw new SkillNotFoundError(`技能文件不存在：${segments.join("/")}`);
    }

    return { targetCanonical, relativePath: segments.join("/") };
  }

  private scan(): SkillSnapshot {
    const items: SkillItem[] = [];
    const warnings: SkillWarning[] = [];
    const roots: SkillRootStatus[] = [];
    const usedKeys = new Set<string>();
    const globalDirOwners = new Map<string, string>();

    const scanGlobalRoot = (rootPath: string, kind: "default" | "extra") => {
      const status: SkillRootStatus = { path: rootPath, kind, exists: false };
      roots.push(status);
      let canonicalRoot: string;
      try {
        canonicalRoot = resolveCanonicalPath(rootPath);
      } catch (err) {
        warnings.push({
          path: rootPath,
          kind: "scan_error",
          reason: `无法解析技能根目录：${(err as Error).message}`,
        });
        return;
      }
      const redline = this.projectStore.checkCombinedRedline(canonicalRoot);
      if (redline.blocked) {
        warnings.push({
          path: canonicalRoot,
          kind: "redline",
          reason: redline.reason ?? "技能根目录命中敏感红线",
        });
        return;
      }
      let rootStat: fs.Stats;
      try {
        rootStat = fs.statSync(canonicalRoot);
      } catch {
        // Missing default/extra root is normal (e.g. no global skills installed yet).
        return;
      }
      if (!rootStat.isDirectory()) {
        warnings.push({
          path: canonicalRoot,
          kind: "scan_error",
          reason: "技能扫描根路径不是文件夹",
        });
        return;
      }
      status.exists = true;
      status.path = canonicalRoot;
      this.scanSkillsRoot({
        canonicalRoot,
        scope: "global",
        rootDir: canonicalRoot,
        items,
        warnings,
        usedKeys,
        globalDirOwners,
      });
    };

    scanGlobalRoot(this.defaultGlobalRoot, "default");
    for (const extra of this.extraSkillRoots) {
      scanGlobalRoot(extra, "extra");
    }

    for (const project of this.projectStore.listProjectsWithStatus()) {
      const projectSkillsRoot = path.join(project.rootPath, ".agents", "skills");
      if (!fs.existsSync(projectSkillsRoot)) continue;
      const status: SkillRootStatus = {
        path: projectSkillsRoot,
        kind: "project",
        exists: false,
        projectId: project.id,
        projectName: project.name,
      };
      roots.push(status);
      try {
        const canonicalRoot = resolveCanonicalPath(projectSkillsRoot);
        const redline = this.projectStore.checkCombinedRedline(canonicalRoot);
        if (redline.blocked) {
          warnings.push({
            path: canonicalRoot,
            kind: "redline",
            reason: redline.reason ?? "项目技能目录命中敏感红线",
            projectName: project.name,
          });
          continue;
        }
        if (!fs.statSync(canonicalRoot).isDirectory()) continue;
        status.exists = true;
        status.path = canonicalRoot;
        this.scanSkillsRoot({
          canonicalRoot,
          scope: "project",
          project: { id: project.id, name: project.name },
          rootDir: canonicalRoot,
          items,
          warnings,
          usedKeys,
          globalDirOwners,
        });
      } catch (err) {
        warnings.push({
          path: projectSkillsRoot,
          kind: "scan_error",
          reason: `扫描项目技能目录失败：${(err as Error).message}`,
          projectName: project.name,
        });
      }
    }

    items.sort((a, b) => {
      if (a.scope !== b.scope) return a.scope === "global" ? -1 : 1;
      const pa = a.projectName ?? "";
      const pb = b.projectName ?? "";
      if (pa !== pb) return pa.localeCompare(pb);
      return a.dirName.localeCompare(b.dirName);
    });

    const enabledCount = items.filter((item) => item.enabled).length;
    const autoVisibleCount = items.filter((item) => item.enabled && item.modelInvocable).length;
    const manualEnabledCount = items.filter((item) => item.enabled && !item.modelInvocable).length;
    return {
      defaultGlobalRoot: this.defaultGlobalRoot,
      extraSkillRoots: [...this.extraSkillRoots],
      roots,
      scannedAt: Date.now(),
      items,
      warnings,
      enabledCount,
      autoVisibleCount,
      manualEnabledCount,
      totalCount: items.length,
    };
  }

  private scanSkillsRoot(params: {
    canonicalRoot: string;
    scope: SkillScope;
    project?: { id: string; name: string };
    rootDir: string;
    items: SkillItem[];
    warnings: SkillWarning[];
    usedKeys: Set<string>;
    globalDirOwners: Map<string, string>;
  }): void {
    const { canonicalRoot, scope, project, rootDir, items, warnings, usedKeys, globalDirOwners } =
      params;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(canonicalRoot, { withFileTypes: true });
    } catch (err) {
      warnings.push({
        path: canonicalRoot,
        kind: "scan_error",
        reason: `无法读取技能目录：${(err as Error).message}`,
        projectName: project?.name,
      });
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    const visitedRealPaths = new Set<string>();

    for (const dirent of dirents) {
      if (SKIP_SCAN_ENTRIES.has(dirent.name) || isSensitiveEntryName(dirent.name)) continue;
      const entryPath = path.join(canonicalRoot, dirent.name);

      let isLink = false;
      let linkTarget: string | undefined;
      try {
        const lst = fs.lstatSync(entryPath);
        isLink = lst.isSymbolicLink();
        if (isLink) {
          try {
            linkTarget = fs.readlinkSync(entryPath);
          } catch {
            // readlink may fail on some reparse points; stat below still decides.
          }
        }
      } catch (err) {
        warnings.push({
          path: entryPath,
          kind: "scan_error",
          reason: `无法读取目录项属性：${(err as Error).message}`,
          projectName: project?.name,
        });
        continue;
      }

      // Critical for Windows Directory Junctions: dirent.isDirectory() is false for junctions,
      // so we must follow the target via fs.statSync after inspecting lstatSync.
      let stat: fs.Stats;
      try {
        stat = fs.statSync(entryPath);
      } catch {
        if (isLink) {
          warnings.push({
            path: entryPath,
            kind: "broken_link",
            reason: `失效的符号链接/Junction（目标不存在或不可访问${linkTarget ? `：${linkTarget}` : ""}）`,
            projectName: project?.name,
          });
        }
        continue;
      }
      if (!stat.isDirectory()) continue;

      let realPath: string;
      try {
        realPath = fs.realpathSync(entryPath);
      } catch (err) {
        warnings.push({
          path: entryPath,
          kind: isLink ? "broken_link" : "scan_error",
          reason: `无法解析真实路径：${(err as Error).message}`,
          projectName: project?.name,
        });
        continue;
      }

      const realKey = normalizeCompare(realPath);
      if (visitedRealPaths.has(realKey)) {
        warnings.push({
          path: entryPath,
          kind: "cycle",
          reason: `跳过同一扫描根下重复或循环引用的技能目录（${realPath}）`,
          projectName: project?.name,
        });
        continue;
      }
      visitedRealPaths.add(realKey);

      const redline = this.projectStore.checkCombinedRedline(realPath);
      if (redline.blocked) {
        warnings.push({
          path: realPath,
          kind: "redline",
          reason: redline.reason ?? "技能目录命中敏感红线",
          projectName: project?.name,
        });
        continue;
      }

      const skillFileName = this.findSkillFileName(entryPath);
      if (!skillFileName) continue;

      const parsed = this.parseSkillFile(
        path.join(entryPath, skillFileName),
        dirent.name,
        entryPath,
        warnings,
        project?.name
      );
      const attachments = this.collectAttachments(entryPath, realPath, skillFileName);

      let key: string;
      if (scope === "project" && project) {
        key = `project:${project.id}:${dirent.name}`;
      } else {
        const baseKey = `global:${dirent.name}`;
        const dirLower = dirent.name.toLowerCase();
        const existingOwner = globalDirOwners.get(dirLower);
        if (!existingOwner) {
          globalDirOwners.set(dirLower, rootDir);
          key = baseKey;
        } else {
          const suffix = createHash("sha256")
            .update(normalizeCompare(rootDir))
            .digest("hex")
            .slice(0, 8);
          key = `${baseKey}:${suffix}`;
          warnings.push({
            path: entryPath,
            kind: "name_conflict",
            reason: `技能目录名「${dirent.name}」与 ${existingOwner} 下的技能重名，已分配独立标识（按名称读取优先命中先扫描到的目录）`,
            projectName: project?.name,
          });
        }
      }
      if (usedKeys.has(key)) {
        key = `${key}:${createHash("sha256").update(normalizeCompare(realPath)).digest("hex").slice(0, 6)}`;
      }
      usedKeys.add(key);

      const enabled = this.enabledSkills.has(key);
      const metadataModelInvocable = !parsed.disableModelInvocation;
      const override = this.modelInvocableOverrides.get(key);
      const modelInvocableOverridden =
        override !== undefined && override !== metadataModelInvocable;
      const modelInvocable = modelInvocableOverridden ? override : metadataModelInvocable;
      items.push({
        key,
        name: parsed.name,
        dirName: dirent.name,
        description: parsed.description,
        scope,
        rootDir,
        path: entryPath,
        realPath,
        filePath: path.join(realPath, skillFileName),
        isSymlinkOrJunction: isLink,
        linkTarget,
        skillFileName,
        attachments,
        enabled,
        disableModelInvocation: parsed.disableModelInvocation,
        metadataModelInvocable,
        modelInvocable,
        modelInvocableOverridden,
        projectId: project?.id,
        projectName: project?.name,
      });
    }
  }

  private findSkillFileName(dirPath: string): string | null {
    try {
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      const candidates = entries.filter((entry) => entry.name.toLowerCase() === "skill.md");
      const match =
        candidates.find((entry) => entry.name === "SKILL.md") ?? candidates[0];
      if (!match) return null;
      return fs.statSync(path.join(dirPath, match.name)).isFile() ? match.name : null;
    } catch {
      return null;
    }
  }

  private parseSkillFile(
    filePath: string,
    fallbackName: string,
    entryPath: string,
    warnings: SkillWarning[],
    projectName?: string
  ): { name: string; description: string; disableModelInvocation: boolean } {
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > MAX_METADATA_BYTES) {
        const fd = fs.openSync(filePath, "r");
        try {
          const buf = Buffer.alloc(MAX_METADATA_BYTES);
          const read = fs.readSync(fd, buf, 0, buf.length, 0);
          return parseSkillMarkdown(buf.subarray(0, read).toString("utf8"), fallbackName);
        } finally {
          fs.closeSync(fd);
        }
      }
      const buf = fs.readFileSync(filePath);
      if (buf.includes(0)) {
        return { name: fallbackName, description: "", disableModelInvocation: false };
      }
      return parseSkillMarkdown(buf.toString("utf8"), fallbackName);
    } catch (err) {
      warnings.push({
        path: entryPath,
        kind: "parse_error",
        reason: `解析 SKILL.md 失败，已回退目录名：${(err as Error).message}`,
        projectName,
      });
      return { name: fallbackName, description: "", disableModelInvocation: false };
    }
  }

  private collectAttachments(
    entryPath: string,
    skillRealRoot: string,
    skillFileName: string
  ): string[] {
    const results: string[] = [];
    const visited = new Set<string>([normalizeCompare(skillRealRoot)]);
    const skillFileLower = skillFileName.toLowerCase();

    const walk = (currentDir: string, relPrefix: string, depth: number): void => {
      if (depth > MAX_ATTACHMENT_DEPTH || results.length >= MAX_ATTACHMENTS_PER_SKILL) return;
      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const dirent of dirents) {
        if (results.length >= MAX_ATTACHMENTS_PER_SKILL) return;
        if (SKIP_SCAN_ENTRIES.has(dirent.name) || isSensitiveEntryName(dirent.name)) continue;
        if (depth === 1 && dirent.name.toLowerCase() === skillFileLower) continue;

        const fullPath = path.join(currentDir, dirent.name);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          // Tolerate broken nested symlinks.
          continue;
        }
        let realTarget: string;
        try {
          realTarget = fs.realpathSync(fullPath);
        } catch {
          continue;
        }
        // Nested links escaping the skill root are never exposed as attachments.
        if (!isPathInside(realTarget, skillRealRoot)) continue;
        if (this.projectStore.checkCombinedRedline(realTarget).blocked) continue;

        const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
        if (stat.isDirectory()) {
          const realKey = normalizeCompare(realTarget);
          if (visited.has(realKey)) continue;
          visited.add(realKey);
          walk(fullPath, relPath, depth + 1);
        } else if (stat.isFile()) {
          if (stat.size > MAX_SKILL_FILE_BYTES) continue;
          if (!isProbablyTextFile(fullPath)) continue;
          results.push(relPath);
        }
      }
    };

    walk(entryPath, "", 1);
    return results;
  }
}
