import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const TOOLCHAIN_TOOL_IDS = ["git", "python", "node", "pnpm", "uv"] as const;

export type ToolchainToolId = (typeof TOOLCHAIN_TOOL_IDS)[number];

export type ToolProbeStatus = "ok" | "missing" | "timeout" | "error" | "unknown";

export interface ToolchainToolMeta {
  id: ToolchainToolId;
  label: string;
  description: string;
  program: string;
}

export const TOOLCHAIN_TOOLS: readonly ToolchainToolMeta[] = [
  { id: "git", label: "Git", description: "Git 版本控制命令行", program: "git" },
  { id: "python", label: "Python", description: "Python 解释器", program: "python" },
  { id: "node", label: "Node.js", description: "Node.js 运行时", program: "node" },
  { id: "pnpm", label: "pnpm", description: "pnpm 包管理器", program: "pnpm" },
  { id: "uv", label: "uv", description: "uv Python 包管理器", program: "uv" },
];

export interface ToolProbeResult {
  id: ToolchainToolId;
  label: string;
  program: string;
  status: ToolProbeStatus;
  version: string | null;
  source: "probe";
  observedAt: number | null;
}

export interface ToolchainSnapshot {
  observedAt: number | null;
  source: "probe";
  tools: ToolProbeResult[];
}

export interface ToolchainSuggestion {
  text: string;
  updatedAt: number;
}

export type ToolchainSuggestionMap = Partial<Record<ToolchainToolId, ToolchainSuggestion>>;

export interface ToolchainContextTool extends ToolProbeResult {
  suggestion?: {
    text: string;
    source: "manual";
    updatedAt: number;
  };
}

export interface ToolchainContext {
  observedAt: number | null;
  source: "probe";
  tools: ToolchainContextTool[];
  sectionText: string;
}

export interface ToolProbeInvocation {
  toolId: ToolchainToolId;
  program: string;
  args: string[];
}

export interface ToolProbeRunResult {
  stdout: string;
  stderr?: string;
  exitCode: number | null;
  timedOut?: boolean;
  missing?: boolean;
  failed?: boolean;
}

export type ToolProbeRunner = (
  invocation: ToolProbeInvocation,
  timeoutMs: number
) => Promise<ToolProbeRunResult>;

export interface ToolchainProbeOptions {
  platform?: NodeJS.Platform;
  now?: () => number;
  runProbe?: ToolProbeRunner;
  timeoutMs?: number;
  ttlMs?: number;
  failureTtlMs?: number;
}

export interface ToolchainProvider {
  getSnapshot(selectedIds: readonly ToolchainToolId[], force?: boolean): Promise<ToolchainSnapshot>;
  peek?(selectedIds: readonly ToolchainToolId[]): ToolchainSnapshot | null;
}

export const TOOLCHAIN_SUGGESTION_MAX_LENGTH = 500;

const TOOL_PROBE_TIMEOUT_MS = 5000;
const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_FAILURE_TTL_MS = 30_000;
const MAX_PROBE_OUTPUT_CHARS = 64 * 1024;
const WINDOWS_PATH_EXT_DEFAULT = ".COM;.EXE;.BAT;.CMD";

export function normalizeToolchainTools(value: unknown): ToolchainToolId[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const selected = new Set(value);
  return TOOLCHAIN_TOOL_IDS.filter((id) => selected.has(id));
}

export function normalizeToolchainSuggestions(
  value: unknown,
  now: () => number = Date.now
): ToolchainSuggestionMap {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  const normalized: ToolchainSuggestionMap = {};
  for (const id of TOOLCHAIN_TOOL_IDS) {
    const raw = source[id];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.text !== "string") continue;
    const text = entry.text.trim().slice(0, TOOLCHAIN_SUGGESTION_MAX_LENGTH);
    if (!text) continue;
    const updatedAt =
      typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
        ? entry.updatedAt
        : now();
    normalized[id] = { text, updatedAt };
  }
  return normalized;
}

const TOOLCHAIN_TOOLS_BY_ID = new Map<ToolchainToolId, ToolchainToolMeta>(
  TOOLCHAIN_TOOLS.map((tool) => [tool.id, tool])
);

function getToolchainToolMeta(id: ToolchainToolId): ToolchainToolMeta {
  const meta = TOOLCHAIN_TOOLS_BY_ID.get(id);
  if (!meta) throw new Error(`Unknown toolchain tool: ${id}`);
  return meta;
}

/**
 * Fixed allowlist only: every probe invocation is built from constants here and
 * never reads tool names or commands from a project, so project files cannot
 * introduce arbitrary probe commands.
 */
export function buildToolProbeInvocation(
  toolId: ToolchainToolId,
  platform: NodeJS.Platform = process.platform
): ToolProbeInvocation {
  const meta = getToolchainToolMeta(toolId);
  const program = toolId === "python" && platform !== "win32" ? "python3" : meta.program;
  return { toolId, program, args: ["--version"] };
}

function parseToolVersion(toolId: ToolchainToolId, stdout: string): string | null {
  const text = stdout.trim();
  if (!text) return null;
  switch (toolId) {
    case "git":
      return /^git version\s+([^\s]+)/im.exec(text)?.[1] ?? null;
    case "python":
      return /^Python\s+([^\s]+)/im.exec(text)?.[1] ?? null;
    case "node":
      return /^v?(\d+\.\d+\.\d+(?:[-+][^\s]+)?)/m.exec(text)?.[1] ?? null;
    case "pnpm":
      return /^(\d+\.\d+\.\d+(?:[-+][^\s]+)?)/m.exec(text)?.[1] ?? null;
    case "uv":
      return /^uv\s+([^\s]+)/im.exec(text)?.[1] ?? null;
  }
}

function resolveWindowsExecutable(program: string): string | null {
  const pathValue = process.env.PATH ?? process.env.Path ?? "";
  const pathExt = (process.env.PATHEXT ?? WINDOWS_PATH_EXT_DEFAULT)
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean);
  const directories = pathValue
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  for (const directory of directories) {
    for (const ext of pathExt) {
      const candidate = path.join(directory, `${program}${ext}`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Try the next extension or directory.
      }
    }
  }
  return null;
}

function killProcessTree(pid: number, windows: boolean): Promise<void> {
  if (windows) {
    return new Promise((resolve) => {
      execFile(
        "taskkill.exe",
        ["/T", "/F", "/PID", String(pid)],
        { windowsHide: true, timeout: 5000 },
        (error) => {
          if (error) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // Process already exited.
            }
          }
          resolve();
        }
      );
    });
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already exited.
    }
  }
  return Promise.resolve();
}

const defaultToolProbeRunner: ToolProbeRunner = (invocation, timeoutMs) =>
  new Promise<ToolProbeRunResult>((resolve) => {
    const windows = process.platform === "win32";
    let spawnProgram = invocation.program;
    let spawnArgs = invocation.args;
    let windowsVerbatimArguments = false;

    if (windows) {
      const resolved = resolveWindowsExecutable(invocation.program);
      if (!resolved) {
        resolve({ stdout: "", exitCode: null, missing: true, failed: true });
        return;
      }
      const ext = path.extname(resolved).toLowerCase();
      if (ext === ".cmd" || ext === ".bat") {
        spawnProgram = "cmd.exe";
        // Outer quotes keep cmd /s from stripping the quotes around a spaced path.
        spawnArgs = ["/d", "/s", "/c", `""${resolved}" ${invocation.args.join(" ")}"`];
        windowsVerbatimArguments = true;
      } else {
        spawnProgram = resolved;
      }
    }

    const child = spawn(spawnProgram, spawnArgs, {
      cwd: os.tmpdir(),
      windowsHide: true,
      detached: !windows,
      stdio: ["ignore", "pipe", "pipe"],
      windowsVerbatimArguments,
    });

    let stdout = "";
    let stderr = "";
    let exitCode: number | null = null;
    let timedOut = false;
    let missing = false;
    let spawnFailed = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let fallbackTimer: NodeJS.Timeout | undefined;

    const append = (current: string, chunk: Buffer): string => {
      if (current.length >= MAX_PROBE_OUTPUT_CHARS) return current;
      const next = current + chunk.toString("utf8");
      return next.slice(0, MAX_PROBE_OUTPUT_CHARS);
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        stdout,
        stderr,
        exitCode,
        timedOut,
        missing,
        failed: spawnFailed || exitCode !== 0,
      });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") missing = true;
      spawnFailed = true;
      exitCode = null;
      finish();
    });
    child.once("close", (code) => {
      exitCode = code;
      finish();
    });

    timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        void killProcessTree(child.pid, windows).then(() => {
          fallbackTimer = setTimeout(finish, 500);
        });
      } else {
        finish();
      }
    }, timeoutMs);
    timer.unref?.();
  });

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback());
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function createUnknownToolResult(
  id: ToolchainToolId,
  platform: NodeJS.Platform = process.platform
): ToolProbeResult {
  const meta = getToolchainToolMeta(id);
  return {
    id,
    label: meta.label,
    program: buildToolProbeInvocation(id, platform).program,
    status: "unknown",
    version: null,
    source: "probe",
    observedAt: null,
  };
}

function createToolResult(
  toolId: ToolchainToolId,
  raw: ToolProbeRunResult,
  observedAt: number,
  platform: NodeJS.Platform
): ToolProbeResult {
  const meta = getToolchainToolMeta(toolId);
  const program = buildToolProbeInvocation(toolId, platform).program;
  let status: ToolProbeStatus;
  let version: string | null = null;
  if (raw.timedOut) {
    status = "timeout";
  } else if (raw.missing) {
    status = "missing";
  } else if (raw.failed || raw.exitCode !== 0) {
    status = "error";
  } else {
    version = parseToolVersion(toolId, raw.stdout);
    status = version ? "ok" : "error";
  }
  return { id: toolId, label: meta.label, program, status, version, source: "probe", observedAt };
}

export async function probeToolchainTool(
  toolId: ToolchainToolId,
  options: ToolchainProbeOptions = {}
): Promise<ToolProbeResult> {
  const platform = options.platform ?? process.platform;
  const invocation = buildToolProbeInvocation(toolId, platform);
  const timeoutMs = options.timeoutMs ?? TOOL_PROBE_TIMEOUT_MS;
  const runner = options.runProbe ?? defaultToolProbeRunner;
  const now = options.now ?? Date.now;
  let raw: ToolProbeRunResult;
  try {
    const guardMs = timeoutMs + Math.max(50, Math.min(250, timeoutMs));
    raw = await withTimeout(runner(invocation, timeoutMs), guardMs, () => ({
      stdout: "",
      exitCode: null,
      timedOut: true,
      failed: true,
    }));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    raw =
      code === "ENOENT"
        ? { stdout: "", exitCode: null, missing: true, failed: true }
        : { stdout: "", exitCode: null, failed: true };
  }
  return createToolResult(toolId, raw, now(), platform);
}

export function buildToolchainSnapshot(results: readonly ToolProbeResult[]): ToolchainSnapshot {
  const order = new Map(TOOLCHAIN_TOOL_IDS.map((id, index) => [id, index]));
  const tools = [...results].sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  // Report a shared refresh time only when every included tool was actually probed.
  const allObserved =
    tools.length > 0 && tools.every((tool) => tool.observedAt !== null);
  return {
    observedAt: allObserved
      ? Math.max(...tools.map((tool) => tool.observedAt as number))
      : null,
    source: "probe",
    tools,
  };
}

export async function probeToolchain(
  toolIds: readonly ToolchainToolId[],
  options: ToolchainProbeOptions = {}
): Promise<ToolchainSnapshot> {
  const ids = normalizeToolchainTools(toolIds) ?? [];
  const results = await Promise.all(ids.map((id) => probeToolchainTool(id, options)));
  return buildToolchainSnapshot(results);
}

export function createUnprobedToolchainSnapshot(
  toolIds: readonly ToolchainToolId[],
  options: { platform?: NodeJS.Platform } = {}
): ToolchainSnapshot {
  const ids = normalizeToolchainTools(toolIds) ?? [];
  const platform = options.platform ?? process.platform;
  return {
    observedAt: null,
    source: "probe",
    tools: ids.map((id) => createUnknownToolResult(id, platform)),
  };
}

export function createFailedToolchainSnapshot(
  toolIds: readonly ToolchainToolId[],
  options: { platform?: NodeJS.Platform; now?: () => number } = {}
): ToolchainSnapshot {
  const ids = normalizeToolchainTools(toolIds) ?? [];
  const platform = options.platform ?? process.platform;
  const observedAt = (options.now ?? Date.now)();
  const tools = ids.map((id) => {
    const meta = getToolchainToolMeta(id);
    return {
      id,
      label: meta.label,
      program: buildToolProbeInvocation(id, platform).program,
      status: "error" as const,
      version: null,
      source: "probe" as const,
      observedAt,
    };
  });
  return buildToolchainSnapshot(tools);
}

export function filterToolchainSnapshot(
  snapshot: ToolchainSnapshot,
  selectedIds: readonly ToolchainToolId[],
  options: { platform?: NodeJS.Platform } = {}
): ToolchainSnapshot | null {
  const ids = normalizeToolchainTools(selectedIds) ?? [];
  if (ids.length === 0) return null;
  const platform = options.platform ?? process.platform;
  const byId = new Map(snapshot.tools.map((tool) => [tool.id, tool]));
  const tools = ids.map((id) => byId.get(id) ?? createUnknownToolResult(id, platform));
  return buildToolchainSnapshot(tools);
}

function formatToolProbeResult(tool: ToolProbeResult): string {
  switch (tool.status) {
    case "ok":
      return tool.version ?? "版本未知";
    case "missing":
      return "未安装";
    case "timeout":
      return "探测超时";
    case "error":
      return "探测失败";
    case "unknown":
      return "尚未探测";
  }
}

/**
 * Probe facts stay in their own fields and section lines; manual suggestions are
 * attached separately and never replace a probed version or failure status.
 */
export function buildToolchainContext(
  snapshot: ToolchainSnapshot,
  suggestions: ToolchainSuggestionMap = {}
): ToolchainContext | null {
  if (snapshot.tools.length === 0) return null;
  const tools: ToolchainContextTool[] = snapshot.tools.map((tool) => {
    const suggestion = suggestions[tool.id];
    if (!suggestion || !suggestion.text.trim()) return { ...tool };
    return {
      ...tool,
      suggestion: {
        text: suggestion.text.trim(),
        source: "manual",
        updatedAt: suggestion.updatedAt,
      },
    };
  });
  const observed = snapshot.observedAt;
  const anyProbed = tools.some((tool) => tool.status !== "unknown");
  const header =
    observed !== null
      ? `## 本机开发工具版本（探测事实，刷新时间：${new Date(observed).toISOString()}）`
      : anyProbed
        ? "## 本机开发工具版本（探测事实，部分工具尚未探测）"
        : "## 本机开发工具版本（尚未探测）";
  const lines = [
    header,
    ...tools.map((tool) => {
      if (tool.status === "unknown") {
        return `- ${tool.label}：尚未探测（尚未获得探测结果）`;
      }
      const refreshed =
        tool.observedAt !== null ? `，刷新于 ${new Date(tool.observedAt).toISOString()}` : "";
      return `- ${tool.label}：${formatToolProbeResult(tool)}（探测事实${refreshed}）`;
    }),
  ];
  const suggestedTools = tools.filter((tool) => tool.suggestion);
  if (suggestedTools.length > 0) {
    lines.push("", "人工建议（不覆盖探测事实）：");
    for (const tool of suggestedTools) {
      lines.push(
        `- ${tool.label}：${tool.suggestion!.text}（更新于 ${new Date(
          tool.suggestion!.updatedAt
        ).toISOString()}）`
      );
    }
  }
  return {
    observedAt: observed,
    source: "probe",
    tools,
    sectionText: lines.join("\n"),
  };
}

export class ToolchainProbe implements ToolchainProvider {
  private readonly cache = new Map<
    ToolchainToolId,
    { result: ToolProbeResult; expiresAt: number }
  >();
  private readonly inFlight = new Map<ToolchainToolId, Promise<ToolProbeResult>>();

  constructor(private readonly options: ToolchainProbeOptions = {}) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform;
  }

  async getSnapshot(
    selectedIds: readonly ToolchainToolId[],
    force = false
  ): Promise<ToolchainSnapshot> {
    const ids = normalizeToolchainTools(selectedIds) ?? [];
    const results = await Promise.all(ids.map((id) => this.getTool(id, force)));
    return buildToolchainSnapshot(results);
  }

  peek(selectedIds: readonly ToolchainToolId[]): ToolchainSnapshot | null {
    const ids = normalizeToolchainTools(selectedIds) ?? [];
    if (ids.length === 0) return null;
    const platform = this.platform();
    const now = this.now();
    const tools = ids.map((id) => {
      const cached = this.cache.get(id);
      return cached && now < cached.expiresAt
        ? cached.result
        : createUnknownToolResult(id, platform);
    });
    return buildToolchainSnapshot(tools);
  }

  private getTool(id: ToolchainToolId, force: boolean): Promise<ToolProbeResult> {
    const now = this.now();
    const cached = this.cache.get(id);
    if (!force && cached && now < cached.expiresAt) {
      return Promise.resolve(cached.result);
    }
    if (!force) {
      const flight = this.inFlight.get(id);
      if (flight) return flight;
    }
    const previous = force ? this.inFlight.get(id) : undefined;
    const start = () => probeToolchainTool(id, this.options);
    const pending = previous ? previous.catch(() => undefined).then(start) : start();
    const tracked = pending.then((result) => {
      const ttl =
        result.status === "ok"
          ? this.options.ttlMs ?? DEFAULT_TTL_MS
          : this.options.failureTtlMs ?? DEFAULT_FAILURE_TTL_MS;
      this.cache.set(id, { result, expiresAt: this.now() + ttl });
      return result;
    });
    this.inFlight.set(id, tracked);
    tracked
      .finally(() => {
        if (this.inFlight.get(id) === tracked) this.inFlight.delete(id);
      })
      .catch(() => undefined);
    return tracked;
  }
}

export const sharedToolchainProbe = new ToolchainProbe();
