import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { isSensitiveEntryName, normalizePathKey } from "../approval/store.js";
import type { ProjectStore } from "./projects.js";
import { COMMAND_LOG_MAX_BYTES } from "./command-output.js";

export { executeShellCommandSafe } from "./command-output.js";

const execFileAsync = promisify(execFile);

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_WRITE_BYTES = 1024 * 1024;
const MAX_READ_LINES_PER_CALL = 400;
const MAX_READ_PAGE_BYTES = 32 * 1024;
const SKIP_DIRS_RECURSIVE = new Set([".git", "node_modules", "dist", "dist-renderer", ".next", ".venv"]);

export interface DirectoryEntryItem {
  path: string;
  type: "dir" | "file";
  sizeBytes?: number;
}

export function listDirectorySafe(
  canonicalDir: string,
  projectStore: ProjectStore,
  opts: { depth?: number; limit?: number } = {}
): { entries: DirectoryEntryItem[]; truncated: boolean; filteredSensitive: number } {
  const maxDepth = Math.min(Math.max(opts.depth ?? 1, 1), 4);
  const limit = Math.min(Math.max(opts.limit ?? 150, 1), 500);
  const entries: DirectoryEntryItem[] = [];
  let filteredSensitive = 0;
  let truncated = false;

  const walk = (dir: string, relPrefix: string, currentDepth: number): void => {
    if (truncated) return;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    dirents.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const dirent of dirents) {
      if (isSensitiveEntryName(dirent.name)) {
        filteredSensitive++;
        continue;
      }
      const fullPath = path.join(dir, dirent.name);
      if (projectStore.checkCombinedRedline(fullPath).blocked) {
        filteredSensitive++;
        continue;
      }
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const isDir = dirent.isDirectory();
      if (entries.length >= limit) {
        truncated = true;
        return;
      }
      let sizeBytes: number | undefined;
      if (!isDir) {
        try {
          sizeBytes = fs.statSync(fullPath).size;
        } catch {
          // Ignore stat failures.
        }
      }
      entries.push({
        path: relPath,
        type: isDir ? "dir" : "file",
        sizeBytes,
      });

      if (isDir && currentDepth < maxDepth && !SKIP_DIRS_RECURSIVE.has(dirent.name)) {
        walk(fullPath, relPath, currentDepth + 1);
      }
    }
  };

  walk(canonicalDir, "", 1);
  return { entries, truncated, filteredSensitive };
}

export function readTextFileSafe(
  canonicalFile: string,
  opts: {
    startLine?: number;
    endLine?: number;
    startColumn?: number;
    includeLineNumbers?: boolean;
    commandLog?: boolean;
  } = {}
): {
  file: string;
  sizeBytes: number;
  sha256: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  truncatedReason?: "lines" | "bytes";
  nextPage?: { startLine: number; startColumn?: number };
  content: string;
} {
  const stat = fs.statSync(canonicalFile);
  if (!stat.isFile()) {
    throw new Error("目标路径不是普通文件");
  }
  const maxBytes = opts.commandLog ? COMMAND_LOG_MAX_BYTES : MAX_READ_BYTES;
  if (stat.size > maxBytes) {
    throw new Error(`文件体积超过读取上限（${maxBytes} 字节）`);
  }
  const buf = fs.readFileSync(canonicalFile);
  if (buf.byteLength > maxBytes) {
    throw new Error(`文件体积超过读取上限（${maxBytes} 字节）`);
  }
  if (buf.includes(0)) {
    throw new Error("检测到二进制文件（含 NUL 字节），已拒绝读取");
  }

  const sha256 = createHash("sha256").update(buf).digest("hex");
  const text = buf.toString("utf8").replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;
  const start = Math.max(1, opts.startLine ?? 1);
  if (start > totalLines) throw new Error(`起始行 ${start} 超出文件总行数 ${totalLines}`);
  const requestedEnd = opts.endLine ?? start + MAX_READ_LINES_PER_CALL - 1;
  const clampedEnd = Math.min(totalLines, Math.max(start, Math.min(requestedEnd, start + MAX_READ_LINES_PER_CALL - 1)));
  const page: string[] = [];
  let bytes = 0;
  let end = start;
  let truncatedReason: "lines" | "bytes" | undefined;
  let nextPage: { startLine: number; startColumn?: number } | undefined;
  for (let line = start; line <= clampedEnd; line++) {
    const column = line === start ? (opts.startColumn ?? 1) : 1;
    const source = lines[line - 1];
    let remaining = column - 1;
    let offset = 0;
    for (const character of source) {
      if (!remaining) break;
      offset += character.length;
      remaining--;
    }
    if (remaining) throw new Error("起始列超出行长度");
    const body = source.slice(offset);
    const prefix = opts.includeLineNumbers ? `${line}: ` : "";
    const rendered = prefix + body;
    const size = Buffer.byteLength(rendered) + (page.length ? 1 : 0);
    if (bytes + size > MAX_READ_PAGE_BYTES) {
      truncatedReason = "bytes";
      nextPage = { startLine: line, startColumn: column };
      if (!page.length) {
        let used = Buffer.byteLength(prefix);
        const partial: string[] = [];
        for (const character of body) {
          const length = Buffer.byteLength(character);
          if (used + length > MAX_READ_PAGE_BYTES) break;
          partial.push(character);
          used += length;
        }
        page.push(prefix + partial.join(""));
        nextPage.startColumn = column + partial.length;
      }
      break;
    }
    page.push(rendered);
    bytes += size;
    end = line;
  }
  if (!nextPage && end < totalLines) {
    truncatedReason = "lines";
    nextPage = { startLine: end + 1 };
  }

  return {
    file: canonicalFile,
    sizeBytes: buf.byteLength,
    sha256,
    totalLines,
    startLine: start,
    endLine: end,
    truncated: Boolean(nextPage),
    truncatedReason,
    nextPage,
    content: page.join("\n"),
  };
}

// ---------------------------------------------------------------------------
// glob + grep_search: streaming ripgrep with a zero-dependency Node fallback.
// ---------------------------------------------------------------------------

const GLOB_DEFAULT_MAX_RESULTS = 100;
const GLOB_MAX_RESULTS_CAP = 1000;
const GLOB_RESULT_BYTES_CAP = 64 * 1024;
const GREP_DEFAULT_MAX_MATCHES = 60;
const GREP_MAX_MATCHES_CAP = 200;
const GREP_RESULT_BYTES_CAP = 256 * 1024;
/** Matching lines kept per file; mirrors `rg --max-count` so both engines agree. */
const GREP_PER_FILE_MATCH_CAP = 20;
/** Files larger than this are skipped by both engines. */
const GREP_MAX_FILE_BYTES = 1024 * 1024;
const RG_STREAM_TIMEOUT_MS = 10_000;
/** Byte overhead charged per returned match so the byte cap matches across engines. */
const GREP_MATCH_ACCOUNTING_OVERHEAD = 8;
/** Excludes appended after every user pattern so they can never be overridden. */
const FORCED_EXCLUDE_GLOBS = ["!.git", "!node_modules", "!.env*"] as const;
/** Directory names the Node fallback must skip to mirror the rg forced excludes. */
const FORCED_EXCLUDE_DIR_NAMES = new Set([".git", "node_modules"]);

export interface GlobResult {
  engine: "ripgrep" | "node";
  /** Relative paths in deterministic (lexicographic) order, forward slashes. */
  files: string[];
  truncated: boolean;
  truncatedReason?: "count" | "bytes";
  /** Entries dropped because they were sensitive or hit a redline. */
  filteredSensitive: number;
}

export interface GrepMatchItem {
  file: string;
  line: number;
  text: string;
}

export interface GrepSearchResult {
  engine: "ripgrep" | "node";
  matches: GrepMatchItem[];
  truncated: boolean;
  truncatedReason?: "count" | "bytes";
  filteredSensitive: number;
}

interface SearchEngineOptions {
  /** Test-only override: force one engine to verify both paths stay consistent. */
  forceEngine?: "ripgrep" | "node";
}

function escapeRegExpChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/** Translate a glob pattern into an anchored regex source. Supports *, **, ?, {a,b}. */
function compileGlobSource(pattern: string): string {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const after = i + 2;
        if (pattern[after] === "/") {
          // "**/" spans zero or more whole directory segments.
          out += "(?:[^/]+/)*";
          i = after + 1;
        } else {
          out += ".*";
          i = after;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      out += "[^/]";
      i += 1;
    } else if (ch === "{") {
      const close = pattern.indexOf("}", i + 1);
      if (close === -1) {
        out += "\\{";
        i += 1;
      } else {
        const alternatives = pattern
          .slice(i + 1, close)
          .split(",")
          .map((part) => compileGlobSource(part));
        out += `(?:${alternatives.join("|")})`;
        i = close + 1;
      }
    } else {
      out += escapeRegExpChar(ch);
      i += 1;
    }
  }
  return out;
}

/**
 * Zero-dependency glob matcher shared by the Node fallback engines. Follows
 * ripgrep/gitignore semantics: a pattern without "/" matches the basename at
 * any depth; a pattern with "/" matches the whole relative path.
 */
export function matchGlobPattern(pattern: string, relPath: string): boolean {
  const normalized = pattern.replace(/\\/g, "/");
  const target = relPath.replace(/\\/g, "/");
  const source = compileGlobSource(normalized);
  if (!normalized.includes("/")) {
    const basename = target.slice(target.lastIndexOf("/") + 1);
    return new RegExp(`^${source}$`).test(basename);
  }
  return new RegExp(`^${source}$`).test(target);
}

/**
 * Patterns cross engine boundaries: the Node fallback matches them literally and
 * ripgrep receives them as a single argv element. Anything that could escape the
 * search root or be reinterpreted as a flag is rejected up front.
 */
function assertSafeSearchPattern(pattern: string): string {
  const trimmed = pattern.trim();
  if (!trimmed) {
    throw new Error("路径模式不能为空");
  }
  if (trimmed.startsWith("-")) {
    throw new Error("路径模式不允许以 - 开头（防止被当作命令行参数注入）");
  }
  const normalized = trimmed.replace(/\\/g, "/");
  if (normalized.split("/").some((segment) => segment === "..")) {
    throw new Error("路径模式不允许包含 .. 目录穿越");
  }
  if (normalized.startsWith("/") || normalized.startsWith("//") || /^[A-Za-z]:\//.test(normalized)) {
    throw new Error("路径模式不允许使用绝对路径");
  }
  return trimmed;
}

/**
 * Run rg with streamed stdout lines; `onLine` returns false once the caller hit a
 * result cap, which kills the process instead of letting output overflow a buffer.
 * Exit code 1 (zero matches) is a success; spawn failures report ok: false so the
 * caller can fall back to the Node engine.
 */
function runRipgrepStream(
  args: string[],
  cwd: string,
  onLine: (line: string) => boolean
): Promise<{ ok: boolean; stoppedByLimit: boolean; zeroMatches: boolean }> {
  return new Promise((resolve) => {
    const child = spawn("rg", args, { cwd, windowsHide: true });
    let settled = false;
    let stoppedByLimit = false;
    let pending = "";

    const done = (result: { ok: boolean; stoppedByLimit: boolean; zeroMatches: boolean }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      done({ ok: false, stoppedByLimit: false, zeroMatches: false });
    }, RG_STREAM_TIMEOUT_MS);

    child.on("error", () => done({ ok: false, stoppedByLimit: false, zeroMatches: false }));
    child.on("close", (code) => {
      if (stoppedByLimit) {
        done({ ok: true, stoppedByLimit: true, zeroMatches: false });
      } else if (code === 0) {
        done({ ok: true, stoppedByLimit: false, zeroMatches: false });
      } else if (code === 1) {
        done({ ok: true, stoppedByLimit: false, zeroMatches: true });
      } else {
        done({ ok: false, stoppedByLimit: false, zeroMatches: false });
      }
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      // After the kill, pipe backlog can still deliver data; ignore it so the
      // recorded truncation reason can never be overwritten.
      if (stoppedByLimit) return;
      pending += chunk;
      for (;;) {
        const newline = pending.indexOf("\n");
        if (newline === -1) break;
        const raw = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (onLine(line)) continue;
        stoppedByLimit = true;
        child.kill();
        return;
      }
    });
    // Drain stderr so a noisy error message can never fill the pipe and stall rg.
    child.stderr.resume();
  });
}

function isSensitiveSearchHit(absPath: string, projectStore: ProjectStore): boolean {
  return isSensitiveEntryName(path.basename(absPath)) || projectStore.checkCombinedRedline(absPath).blocked;
}

/** rg reports "./x" for results under the "." search root; strip it for parity with the Node walks. */
function normalizeSearchRelPath(rel: string): string {
  return rel.replaceAll("\\", "/").replace(/^\.\//, "");
}

interface CapState {
  truncated: boolean;
  truncatedReason?: "count" | "bytes";
}

/** Record a truncation reason and report "stop" to the streaming caller. */
function hitCap(state: CapState, reason: "count" | "bytes"): false {
  state.truncated = true;
  state.truncatedReason = reason;
  return false;
}

/**
 * Shared traversal gate for the Node fallback engines: never follow links, skip the
 * forced-exclude directories that the rg path drops via --glob, and flag entries the
 * sensitive/redline filters remove (the caller counts those).
 */
function classifySearchEntry(
  dirent: fs.Dirent,
  full: string,
  projectStore: ProjectStore
): "enter" | "sensitive" | "skip" {
  if (dirent.isSymbolicLink() || FORCED_EXCLUDE_DIR_NAMES.has(dirent.name)) return "skip";
  if (isSensitiveEntryName(dirent.name) || projectStore.checkCombinedRedline(full).blocked) return "sensitive";
  return "enter";
}

async function globWithRipgrep(
  canonicalDir: string,
  projectStore: ProjectStore,
  pattern: string,
  maxResults: number,
  maxBytes: number
): Promise<GlobResult | null> {
  const files: string[] = [];
  let filteredSensitive = 0;
  const cap: CapState = { truncated: false };
  let bytes = 0;

  // Every pattern rides in its own "--glob=..." argv element: rg can never parse
  // the pattern as a flag, and forced excludes come last so they always win.
  const args = ["--files", `--glob=${pattern}`, ...FORCED_EXCLUDE_GLOBS.map((g) => `--glob=${g}`)];
  const outcome = await runRipgrepStream(args, canonicalDir, (line) => {
    if (!line) return true;
    const rel = normalizeSearchRelPath(line);
    const abs = path.resolve(canonicalDir, rel);
    if (isSensitiveSearchHit(abs, projectStore)) {
      filteredSensitive++;
      return true;
    }
    bytes += Buffer.byteLength(rel, "utf8") + 1;
    if (bytes > maxBytes) return hitCap(cap, "bytes");
    // Cap before pushing: data buffered in the pipe can still arrive after kill().
    if (files.length >= maxResults) return hitCap(cap, "count");
    files.push(rel);
    return true;
  });
  if (!outcome.ok) return null;

  files.sort();
  return { engine: "ripgrep", files, ...cap, filteredSensitive };
}

function globWithNode(
  canonicalDir: string,
  projectStore: ProjectStore,
  pattern: string,
  maxResults: number,
  maxBytes: number
): GlobResult {
  const collected: string[] = [];
  let filteredSensitive = 0;

  const walk = (dir: string, relPrefix: string): void => {
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of dirents) {
      const full = path.join(dir, dirent.name);
      const verdict = classifySearchEntry(dirent, full, projectStore);
      if (verdict === "skip") continue;
      if (verdict === "sensitive") {
        filteredSensitive++;
        continue;
      }
      const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        walk(full, rel);
      } else if (dirent.isFile() && matchGlobPattern(pattern, rel)) {
        collected.push(rel);
      }
    }
  };
  walk(canonicalDir, "");

  collected.sort();
  const cap: CapState = { truncated: false };
  const files: string[] = [];
  let bytes = 0;
  for (const rel of collected) {
    bytes += Buffer.byteLength(rel, "utf8") + 1;
    if (bytes > maxBytes) {
      hitCap(cap, "bytes");
      break;
    }
    if (files.length >= maxResults) {
      hitCap(cap, "count");
      break;
    }
    files.push(rel);
  }
  return { engine: "node", files, ...cap, filteredSensitive };
}

/** Find file paths by pattern inside an authorized directory. */
export async function globFilesSafe(
  canonicalDir: string,
  projectStore: ProjectStore,
  opts: { pattern: string; maxResults?: number } & SearchEngineOptions
): Promise<GlobResult> {
  const pattern = assertSafeSearchPattern(opts.pattern);
  const maxResults = Math.min(Math.max(opts.maxResults ?? GLOB_DEFAULT_MAX_RESULTS, 1), GLOB_MAX_RESULTS_CAP);
  const maxBytes = GLOB_RESULT_BYTES_CAP;

  if (opts.forceEngine !== "node") {
    const rgResult = await globWithRipgrep(canonicalDir, projectStore, pattern, maxResults, maxBytes);
    if (rgResult) return rgResult;
  }
  return globWithNode(canonicalDir, projectStore, pattern, maxResults, maxBytes);
}

interface RipgrepJsonMatch {
  type?: string;
  data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } };
}

/** Options both grep engines share after grepSearchSafe has normalized them. */
interface GrepEngineOptions {
  query: string;
  isRegex?: boolean;
  glob?: string;
  caseSensitive: boolean;
  maxMatches: number;
}

async function grepWithRipgrep(
  canonicalDir: string,
  projectStore: ProjectStore,
  opts: GrepEngineOptions
): Promise<GrepSearchResult | null> {
  const matches: GrepMatchItem[] = [];
  let filteredSensitive = 0;
  const cap: CapState = { truncated: false };
  let bytes = 0;

  const args = [
    "--json",
    "--max-count",
    String(GREP_PER_FILE_MATCH_CAP),
    "--max-filesize",
    "1M",
    ...(opts.caseSensitive ? ["--case-sensitive"] : ["-i"]),
  ];
  if (!opts.isRegex) args.push("--fixed-strings");
  if (opts.glob) args.push(`--glob=${opts.glob}`);
  for (const g of FORCED_EXCLUDE_GLOBS) args.push(`--glob=${g}`);
  args.push("--", opts.query, ".");

  const outcome = await runRipgrepStream(args, canonicalDir, (line) => {
    if (!line) return true;
    let evt: RipgrepJsonMatch;
    try {
      evt = JSON.parse(line) as RipgrepJsonMatch;
    } catch {
      return true;
    }
    if (evt.type !== "match") return true;
    const relRaw = evt.data?.path?.text;
    const lineNumber = evt.data?.line_number;
    if (!relRaw || !lineNumber) return true;
    const rel = normalizeSearchRelPath(relRaw);
    const abs = path.resolve(canonicalDir, rel);
    if (isSensitiveSearchHit(abs, projectStore)) {
      filteredSensitive++;
      return true;
    }
    const text = (evt.data?.lines?.text ?? "").replace(/\r?\n$/, "").slice(0, 300);
    bytes += Buffer.byteLength(rel, "utf8") + Buffer.byteLength(text, "utf8") + GREP_MATCH_ACCOUNTING_OVERHEAD;
    if (bytes > GREP_RESULT_BYTES_CAP) return hitCap(cap, "bytes");
    // Cap before pushing: data buffered in the pipe can still arrive after kill().
    if (matches.length >= opts.maxMatches) return hitCap(cap, "count");
    matches.push({ file: rel, line: lineNumber, text });
    return true;
  });
  if (!outcome.ok) return null;

  matches.sort(compareMatches);
  return { engine: "ripgrep", matches, ...cap, filteredSensitive };
}

function compareMatches(a: GrepMatchItem, b: GrepMatchItem): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  return a.line - b.line;
}

function grepWithNode(
  canonicalDir: string,
  projectStore: ProjectStore,
  opts: GrepEngineOptions
): GrepSearchResult {
  const matches: GrepMatchItem[] = [];
  let filteredSensitive = 0;
  const cap: CapState = { truncated: false };
  let bytes = 0;

  let regex: RegExp | null = null;
  let needleLower = "";
  if (opts.isRegex) {
    regex = new RegExp(opts.query, opts.caseSensitive ? "" : "i");
  } else {
    needleLower = opts.caseSensitive ? opts.query : opts.query.toLowerCase();
  }

  const walk = (dir: string, relPrefix: string): boolean => {
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const dirent of dirents) {
      const full = path.join(dir, dirent.name);
      const verdict = classifySearchEntry(dirent, full, projectStore);
      if (verdict === "skip") continue;
      if (verdict === "sensitive") {
        filteredSensitive++;
        continue;
      }
      const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        if (!walk(full, rel)) return false;
        continue;
      }
      if (!dirent.isFile()) continue;
      if (opts.glob && !matchGlobPattern(opts.glob, rel)) continue;
      try {
        const stat = fs.statSync(full);
        if (stat.size > GREP_MAX_FILE_BYTES) continue;
        const buf = fs.readFileSync(full);
        if (buf.includes(0)) continue;
        const lines = buf.toString("utf8").split(/\r?\n/);
        let perFile = 0;
        for (let i = 0; i < lines.length && perFile < GREP_PER_FILE_MATCH_CAP; i++) {
          const lineText = lines[i];
          const hit = regex
            ? regex.test(lineText)
            : opts.caseSensitive
              ? lineText.includes(opts.query)
              : lineText.toLowerCase().includes(needleLower);
          if (!hit) continue;
          perFile++;
          const text = lineText.slice(0, 300);
          bytes += Buffer.byteLength(rel, "utf8") + Buffer.byteLength(text, "utf8") + GREP_MATCH_ACCOUNTING_OVERHEAD;
          if (bytes > GREP_RESULT_BYTES_CAP) return hitCap(cap, "bytes");
          if (matches.length >= opts.maxMatches) return hitCap(cap, "count");
          matches.push({ file: rel, line: i + 1, text });
        }
      } catch {
        // Skip unreadable files.
      }
    }
    return true;
  };
  walk(canonicalDir, "");

  matches.sort(compareMatches);
  return { engine: "node", matches, ...cap, filteredSensitive };
}

/** Search file contents by literal text or regex with consistent semantics in both engines. */
export async function grepSearchSafe(
  canonicalDir: string,
  projectStore: ProjectStore,
  opts: {
    query: string;
    isRegex?: boolean;
    glob?: string;
    caseSensitive?: boolean;
    maxMatches?: number;
  } & SearchEngineOptions
): Promise<GrepSearchResult> {
  if (!opts.query) {
    throw new Error("搜索关键词不能为空");
  }
  const globFilter = opts.glob?.trim() ? assertSafeSearchPattern(opts.glob) : undefined;
  if (opts.isRegex) {
    try {
      new RegExp(opts.query);
    } catch (err) {
      throw new Error(`正则表达式无效：${(err as Error).message}`);
    }
  }
  const maxMatches = Math.min(Math.max(opts.maxMatches ?? GREP_DEFAULT_MAX_MATCHES, 1), GREP_MAX_MATCHES_CAP);
  const engineOpts = {
    query: opts.query,
    isRegex: opts.isRegex,
    glob: globFilter,
    caseSensitive: opts.caseSensitive ?? false,
    maxMatches,
  };

  if (opts.forceEngine !== "node") {
    const rgResult = await grepWithRipgrep(canonicalDir, projectStore, engineOpts);
    if (rgResult) return rgResult;
  }
  return grepWithNode(canonicalDir, projectStore, engineOpts);
}

export async function runGitInfoSafe(
  canonicalDir: string,
  opts: { mode: "status" | "diff" | "log"; targetPath?: string; maxLines?: number }
): Promise<{ mode: string; output: string; truncated: boolean }> {
  const maxLines = Math.min(Math.max(opts.maxLines ?? 200, 10), 800);
  const args: string[] = [];
  if (opts.mode === "status") {
    args.push("status", "--short", "--branch");
  } else if (opts.mode === "diff") {
    args.push("diff", "--no-color");
  } else {
    args.push("log", "-n", "15", "--oneline", "--decorate");
  }
  if (opts.targetPath?.trim()) {
    args.push("--", opts.targetPath.trim());
  }

  const { stdout, stderr } = await execFileAsync("git", args, {
    cwd: canonicalDir,
    timeout: 10000,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });

  const combined = (stdout || stderr || "").trimEnd();
  const lines = combined ? combined.split(/\r?\n/) : [];
  const truncated = lines.length > maxLines;
  const output = (truncated ? lines.slice(0, maxLines) : lines).join("\n");
  return { mode: opts.mode, output: output || "(无输出)", truncated };
}

/** Whole-file write: creates the file, or overwrites the existing one. */
export interface WriteOperationInput {
  content: string;
  expectedSha256?: string;
}

/** Targeted replacement inside an existing text file. */
export interface EditOperationInput {
  oldString: string;
  newString: string;
  replaceAll?: boolean;
  expectedSha256?: string;
}

export type EditMatchMode = "exact" | "trailing-whitespace";

export interface PreparedWriteOperation {
  canonicalFile: string;
  parentDir: string;
  /** Ancestors of parentDir that do not exist yet, outermost first. Created only after approval. */
  willCreateDirs: string[];
  /** True when the file did not exist at prepare time. */
  isNewFile: boolean;
  nextContent: Buffer;
  diffPreview: string;
  addedLines: number;
  removedLines: number;
  /** sha256 of the on-disk content at prepare time; absent for a new file. */
  expectedSha256Before?: string;
  /** Edit only: how many occurrences were replaced, and how they were matched. */
  replacedCount?: number;
  matchMode?: EditMatchMode;
}

function buildCompactDiffPreview(beforeText: string | null, afterText: string): {
  preview: string;
  added: number;
  removed: number;
} {
  const afterLines = afterText.split(/\r?\n/);
  if (beforeText === null) {
    const shown = afterLines.slice(0, 35).map((l) => `+ ${l}`);
    if (afterLines.length > 35) {
      shown.push(`... (+${afterLines.length - 35} more lines)`);
    }
    return { preview: shown.join("\n"), added: afterLines.length, removed: 0 };
  }

  const beforeLines = beforeText.split(/\r?\n/);
  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const removedSlice = beforeLines.slice(prefix, beforeLines.length - suffix);
  const addedSlice = afterLines.slice(prefix, afterLines.length - suffix);
  const ctxBefore = beforeLines.slice(Math.max(0, prefix - 2), prefix).map((l) => `  ${l}`);
  const ctxAfter = afterLines
    .slice(afterLines.length - suffix, afterLines.length - suffix + 2)
    .map((l) => `  ${l}`);

  const body = [
    `@@ line ${prefix + 1} @@`,
    ...ctxBefore,
    ...removedSlice.slice(0, 18).map((l) => `- ${l}`),
    ...(removedSlice.length > 18 ? [`- ... (${removedSlice.length - 18} more removed)`] : []),
    ...addedSlice.slice(0, 18).map((l) => `+ ${l}`),
    ...(addedSlice.length > 18 ? [`+ ... (${addedSlice.length - 18} more added)`] : []),
    ...ctxAfter,
  ];
  return {
    preview: body.join("\n"),
    added: addedSlice.length,
    removed: removedSlice.length,
  };
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function assertWritableBytes(buf: Buffer): void {
  if (buf.includes(0)) {
    throw new Error("不允许写入含 NUL 字节的内容");
  }
  if (buf.byteLength > MAX_WRITE_BYTES) {
    throw new Error(`写入内容超过 1 MiB 上限（当前 ${buf.byteLength} 字节）`);
  }
}

/** Read the current text file, or return undefined when it does not exist yet. */
function readExistingTextFile(canonicalFile: string): { buf: Buffer; sha256: string; text: string } | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(canonicalFile);
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return undefined;
    throw err;
  }
  if (!stat.isFile()) {
    throw new Error(`目标路径不是普通文件：${canonicalFile}`);
  }
  if (stat.size > MAX_WRITE_BYTES) {
    throw new Error(`现有文件体积超过 1 MiB 写入上限`);
  }
  const buf = fs.readFileSync(canonicalFile);
  if (buf.includes(0)) {
    throw new Error("目标文件为二进制文件，拒绝修改");
  }
  return { buf, sha256: sha256Hex(buf), text: buf.toString("utf8") };
}

function assertExpectedVersion(
  existing: { sha256: string } | undefined,
  expectedSha256: string | undefined
): void {
  if (existing && expectedSha256 && expectedSha256 !== existing.sha256) {
    throw new Error("文件版本冲突（expectedSha256 与磁盘最新内容不一致），请先重新 read_file");
  }
}

/**
 * Walk up from `dir` to its deepest existing ancestor without creating anything.
 * Returns the missing directories outermost first. lstat is used on purpose: a
 * regular file, symlink or junction in the way can never hold the target.
 */
function findMissingAncestorDirs(dir: string): string[] {
  const missing: string[] = [];
  let cursor = dir;
  for (;;) {
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") throw err;
    }
    if (stat) {
      if (!stat.isDirectory()) {
        throw new Error(`路径中途存在同名非目录项（普通文件、符号链接或目录联接），无法创建目录：${cursor}`);
      }
      return missing;
    }
    missing.unshift(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) throw new Error(`无法定位已存在的祖先目录：${dir}`);
    cursor = parent;
  }
}

export function prepareWriteOperation(
  canonicalFile: string,
  input: WriteOperationInput
): PreparedWriteOperation {
  const parentDir = path.dirname(canonicalFile);
  const willCreateDirs = findMissingAncestorDirs(parentDir);

  const existing = readExistingTextFile(canonicalFile);
  assertExpectedVersion(existing, input.expectedSha256);
  const nextContent = Buffer.from(input.content, "utf8");
  assertWritableBytes(nextContent);

  const diff = buildCompactDiffPreview(existing?.text ?? null, input.content);
  return {
    canonicalFile,
    parentDir,
    willCreateDirs,
    isNewFile: !existing,
    nextContent,
    diffPreview: diff.preview,
    addedLines: diff.added,
    removedLines: diff.removed,
    expectedSha256Before: existing?.sha256,
  };
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** A file split into line bodies and their terminators, so untouched lines can be copied verbatim. */
interface TextLines {
  bodies: string[];
  /** "\r\n", "\n", or "" after a final line that has no terminator. */
  endings: string[];
}

function splitTextLines(text: string): TextLines {
  const rawLines = text.split("\n");
  const last = rawLines.length - 1;
  return {
    bodies: rawLines.map((line, i) => (i < last && line.endsWith("\r") ? line.slice(0, -1) : line)),
    endings: rawLines.map((line, i) => (i === last ? "" : line.endsWith("\r") ? "\r\n" : "\n")),
  };
}

/** Rebuild the text with every terminator reduced to "\n". */
function joinNormalized(lines: TextLines): string {
  return lines.bodies.map((body, i) => body + (lines.endings[i] ? "\n" : "")).join("");
}

function detectLineEnding(text: string): "\r\n" | "\n" {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 10) continue;
    if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
    else lf++;
  }
  return crlf > lf ? "\r\n" : "\n";
}

interface TextPosition {
  line: number;
  column: number;
}

/** Offset in the normalized text at which each line starts. */
function lineStarts(lines: TextLines): number[] {
  const starts: number[] = [];
  let offset = 0;
  for (let i = 0; i < lines.bodies.length; i++) {
    starts.push(offset);
    offset += lines.bodies[i].length + (lines.endings[i] ? 1 : 0);
  }
  return starts;
}

/** Offset in the normalized text -> (line, column). A terminator belongs to the line it ends. */
function toPosition(starts: number[], offset: number): TextPosition {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return { line: low, column: offset - starts[low] };
}

/** Copy the original text between two positions in the normalized text, terminators included. */
function copyRange(lines: TextLines, from: TextPosition, to: TextPosition, out: string[]): void {
  if (from.line === to.line) {
    out.push(lines.bodies[from.line].slice(from.column, to.column));
    return;
  }
  out.push(lines.bodies[from.line].slice(from.column) + lines.endings[from.line]);
  for (let i = from.line + 1; i < to.line; i++) out.push(lines.bodies[i] + lines.endings[i]);
  out.push(lines.bodies[to.line].slice(0, to.column));
}

/** Non-overlapping occurrences of `needle`, as [start, end) offsets. */
function findAll(haystack: string, needle: string): Array<[number, number]> {
  const hits: Array<[number, number]> = [];
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return hits;
    hits.push([at, at + needle.length]);
    from = at + needle.length;
  }
}

const NO_CHANGE_REASON = "未产生任何修改；请在 newString 中提供改动后的内容";

/**
 * Replace text in a decoded file while preserving what was not replaced: the BOM, each
 * line's own terminator, and the trailing whitespace of lines outside the match. Matching
 * runs on the LF-normalized text; only the matched line range is rewritten.
 */
function applyTextEdit(buf: Buffer, input: EditOperationInput): {
  nextText: string;
  hasBom: boolean;
  matchMode: EditMatchMode;
  replacedCount: number;
} {
  const hasBom = buf.subarray(0, 3).equals(UTF8_BOM);
  const body = hasBom ? buf.subarray(3) : buf;
  const text = body.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(body)) {
    throw new Error("目标文件不是有效的 UTF-8 文本，拒绝修改以免损坏原有内容");
  }

  // The BOM is managed here, so a caller that copied it out of read_file neither drops nor duplicates it.
  const normalizeSnippet = (snippet: string) => snippet.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const needle = normalizeSnippet(input.oldString);
  const replacement = normalizeSnippet(input.newString);
  if (!needle) throw new Error(`oldString 不能为空，${NO_CHANGE_REASON}`);
  if (needle === replacement) throw new Error(`oldString 与 newString 相同，${NO_CHANGE_REASON}`);

  const lines = splitTextLines(text);
  let hits = findAll(joinNormalized(lines), needle);
  // The text the hit offsets are expressed in: the file itself, or its trimmed form.
  let hitLines = lines;
  let matchMode: EditMatchMode = "exact";
  if (hits.length === 0) {
    // Fallback: compare line by line with trailing whitespace removed. Only a single hit is safe,
    // because the trimmed text no longer shows where in the original line the match sits.
    // Trimming only shortens line ends, so a position in the trimmed text is valid in the original.
    const trimmed: TextLines = { bodies: lines.bodies.map((line) => line.trimEnd()), endings: lines.endings };
    const trimmedNeedle = needle.split("\n").map((line) => line.trimEnd()).join("\n");
    hits = findAll(joinNormalized(trimmed), trimmedNeedle);
    if (hits.length !== 1) {
      throw new Error(
        hits.length === 0
          ? "未在文件中找到匹配的 oldString（已尝试忽略行尾空白）"
          : "忽略行尾空白后 oldString 仍命中多处，请提供更多上下文"
      );
    }
    hitLines = trimmed;
    matchMode = "trailing-whitespace";
  } else if (!input.replaceAll && hits.length > 1) {
    throw new Error("oldString 在文件中出现多次，请提供更多上下文或显式指定 replaceAll: true");
  }

  const starts = lineStarts(hitLines);
  const replacementWithEol = replacement.replace(/\n/g, detectLineEnding(text));
  const out: string[] = [];
  let cursor: TextPosition = { line: 0, column: 0 };
  for (const [from, to] of hits) {
    copyRange(lines, cursor, toPosition(starts, from), out);
    out.push(replacementWithEol);
    cursor = toPosition(starts, to);
  }
  const last = lines.bodies.length - 1;
  copyRange(lines, cursor, { line: last, column: lines.bodies[last].length }, out);
  return { nextText: out.join(""), hasBom, matchMode, replacedCount: hits.length };
}

export function prepareEditOperation(
  canonicalFile: string,
  input: EditOperationInput
): PreparedWriteOperation {
  const existing = readExistingTextFile(canonicalFile);
  if (!existing) {
    throw new Error(`目标文件不存在：${canonicalFile}`);
  }
  assertExpectedVersion(existing, input.expectedSha256);

  const edit = applyTextEdit(existing.buf, input);
  const nextContent = Buffer.concat([
    edit.hasBom ? UTF8_BOM : Buffer.alloc(0),
    Buffer.from(edit.nextText, "utf8"),
  ]);
  if (nextContent.equals(existing.buf)) {
    throw new Error(`替换后内容与原文件完全相同，${NO_CHANGE_REASON}`);
  }
  assertWritableBytes(nextContent);

  const beforeText = edit.hasBom ? existing.text.slice(1) : existing.text;
  const diff = buildCompactDiffPreview(beforeText, edit.nextText);
  return {
    canonicalFile,
    parentDir: path.dirname(canonicalFile),
    willCreateDirs: [],
    isNewFile: false,
    nextContent,
    diffPreview: diff.preview,
    addedLines: diff.added,
    removedLines: diff.removed,
    expectedSha256Before: existing.sha256,
    replacedCount: edit.replacedCount,
    matchMode: edit.matchMode,
  };
}

/**
 * Make sure `dir` is a real directory at exactly this location. lstat does not follow
 * links, so a symlink or junction planted here is never a directory, and realpath only
 * differs from `dir` when one of its ancestors was redirected.
 */
function assertRealDirectory(dir: string, inaccessibleReason: string): void {
  let stat: fs.Stats;
  let real: string;
  try {
    stat = fs.lstatSync(dir);
    real = fs.realpathSync(dir);
  } catch {
    throw new Error(`${inaccessibleReason}，已取消写入：${dir}`);
  }
  if (!stat.isDirectory() || normalizePathKey(real) !== normalizePathKey(dir)) {
    throw new Error(`目录在等待确认期间被替换为符号链接或目录联接，已取消写入以防越界：${dir}`);
  }
}

function assertWriteAllowed(prepared: PreparedWriteOperation, projectStore: ProjectStore): void {
  const denial = projectStore.getWriteDenial(prepared.canonicalFile);
  if (denial) throw new Error(denial.reason);
}

function materializeParentDirs(prepared: PreparedWriteOperation): void {
  if (prepared.willCreateDirs.length === 0) return;
  // The ancestor that already existed at prepare time must still be the same directory.
  assertRealDirectory(
    path.dirname(prepared.willCreateDirs[0]),
    "准备写入后祖先目录已被移除或无法访问"
  );
  for (const dir of prepared.willCreateDirs) {
    try {
      fs.mkdirSync(dir);
    } catch (err) {
      // Another process may have created this level while the approval was pending.
      if ((err as { code?: string }).code !== "EEXIST") throw err;
    }
    assertRealDirectory(dir, "新建目录后无法访问");
  }
}

function assertContentUnchanged(prepared: PreparedWriteOperation): void {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(prepared.canonicalFile);
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") throw err;
  }
  if (prepared.expectedSha256Before === undefined) {
    if (stat) throw new Error("目标文件在等待确认期间已被外部创建，取消写入");
    return;
  }
  if (!stat) throw new Error("目标文件在等待确认期间已被外部移除，取消写入");
  if (stat.isSymbolicLink()) {
    throw new Error("目标文件在等待确认期间被替换为符号链接，取消写入");
  }
  const latestSha = sha256Hex(fs.readFileSync(prepared.canonicalFile));
  if (latestSha !== prepared.expectedSha256Before) {
    throw new Error("目标文件在等待确认期间已被外部修改，取消写入以防覆盖");
  }
}

const RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200];

/** Windows antivirus scanners briefly hold freshly written files; wait them out. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (process.platform !== "win32" || (code !== "EPERM" && code !== "EBUSY") || delay === undefined) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function writeAtomically(prepared: PreparedWriteOperation): Promise<{
  file: string;
  bytesWritten: number;
  sha256: string;
}> {
  const tmpPath = `${prepared.canonicalFile}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, prepared.nextContent);
    await renameWithRetry(tmpPath, prepared.canonicalFile);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // The temporary file was never created or is already gone.
    }
    throw err;
  }
  // Reported from the bytes just renamed into place: reading the file back could hit a
  // scanner's lock and turn a successful write into a reported failure.
  return {
    file: prepared.canonicalFile,
    bytesWritten: prepared.nextContent.byteLength,
    sha256: sha256Hex(prepared.nextContent),
  };
}

/**
 * Land a prepared write. Everything the approval window could have invalidated is checked
 * again here: policy first, so a target that became forbidden gets no directories created;
 * then the identity of every parent directory and the policy once more; then the content
 * the caller actually saw.
 */
export async function applyWriteOperation(
  prepared: PreparedWriteOperation,
  projectStore: ProjectStore
): Promise<{
  file: string;
  bytesWritten: number;
  sha256: string;
}> {
  assertWriteAllowed(prepared, projectStore);
  materializeParentDirs(prepared);
  assertRealDirectory(prepared.parentDir, "父目录在等待确认期间已被移除或无法访问");
  assertWriteAllowed(prepared, projectStore);
  assertContentUnchanged(prepared);
  return writeAtomically(prepared);
}
