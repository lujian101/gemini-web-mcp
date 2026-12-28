import { execFile } from "node:child_process";
import os from "node:os";
import {
  COMMAND_LOG_MAX_BYTES,
  COMMAND_OUTPUT_PREVIEW_BYTES,
  COMMAND_TIMEOUT_DEFAULT_SECONDS,
  COMMAND_TIMEOUT_MAX_SECONDS,
  COMMAND_TIMEOUT_MIN_SECONDS,
  buildShellInvocation,
} from "./command-output.js";

export const RUNTIME_ENVIRONMENT_FIELD_IDS = [
  "system",
  "architecture",
  "interpreter",
  "encoding",
  "limits",
] as const;

export type RuntimeEnvironmentFieldId = (typeof RUNTIME_ENVIRONMENT_FIELD_IDS)[number];

export interface RuntimeEnvironmentFieldMeta {
  id: RuntimeEnvironmentFieldId;
  label: string;
  description: string;
}

export const RUNTIME_ENVIRONMENT_FIELDS: readonly RuntimeEnvironmentFieldMeta[] = [
  { id: "system", label: "系统", description: "操作系统平台与内核版本" },
  { id: "architecture", label: "架构", description: "处理器架构（如 x64、arm64）" },
  { id: "interpreter", label: "解释器及版本", description: "run_command 实际启动的命令程序与自报版本" },
  { id: "encoding", label: "编码", description: "命令执行时的文本与 Python 编码限制" },
  { id: "limits", label: "执行限制", description: "非交互、超时、输出截断与逐次确认限制" },
];

export interface InterpreterProbe {
  program: string;
  version: string | null;
  flavor: string | null;
  status: "ok" | "unknown";
}

export interface RuntimeEnvironmentFacts {
  platform: string;
  commandTimeoutMinSeconds: number;
  commandTimeoutMaxSeconds: number;
  commandTimeoutDefaultSeconds: number;
  outputPreviewKiB: number;
  logMaxMiB: number;
}

export interface RuntimeEnvironmentSnapshot {
  observedAt: number;
  system: string;
  architecture: string;
  interpreter: InterpreterProbe;
  encoding: string;
  limits: string;
  /** Structured facts so UI can render localized copy without parsing the Chinese strings above. */
  facts?: RuntimeEnvironmentFacts;
}

export interface RuntimeEnvironmentContextField {
  id: RuntimeEnvironmentFieldId;
  label: string;
  value: string;
}

export interface RuntimeEnvironmentContext {
  observedAt: number;
  source: "probe";
  status: "ok" | "unknown";
  fields: RuntimeEnvironmentContextField[];
  sectionText: string;
}

export interface ProbeInvocation {
  program: string;
  args: string[];
}

export interface ProbeRunResult {
  stdout: string;
  exitCode: number | null;
  failed: boolean;
}

export type ProbeRunner = (
  invocation: ProbeInvocation,
  timeoutMs: number
) => Promise<ProbeRunResult>;

export interface ProbeRuntimeEnvironmentOptions {
  platform?: NodeJS.Platform;
  release?: string;
  arch?: string;
  now?: () => number;
  runProbe?: ProbeRunner;
  ttlMs?: number;
  failureTtlMs?: number;
}

export interface RuntimeEnvironmentProvider {
  getSnapshot(force?: boolean): Promise<RuntimeEnvironmentSnapshot>;
  peek?(): RuntimeEnvironmentSnapshot | null;
}

// Windows PowerShell cold start can take ~2s and longer on a loaded machine; the
// probe runs in the background, so allow a generous bound before marking unknown.
const PROBE_TIMEOUT_MS = 8000;
const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_FAILURE_TTL_MS = 30_000;

const WINDOWS_PROBE_COMMAND = [
  'Write-Output ("PS_VERSION=" + $PSVersionTable.PSVersion.ToString())',
  'Write-Output ("PS_EDITION=" + $PSVersionTable.PSEdition)',
].join("; ");

const POSIX_PROBE_COMMAND = [
  'if [ -n "${BASH_VERSION:-}" ]; then printf "SHELL_FLAVOR=bash\\nSHELL_VERSION=%s\\n" "$BASH_VERSION";',
  'elif [ -n "${ZSH_VERSION:-}" ]; then printf "SHELL_FLAVOR=zsh\\nSHELL_VERSION=%s\\n" "$ZSH_VERSION";',
  'elif [ -n "${KSH_VERSION:-}" ]; then printf "SHELL_FLAVOR=ksh\\nSHELL_VERSION=%s\\n" "$KSH_VERSION";',
  'else printf "SHELL_FLAVOR=\\nSHELL_VERSION=\\n"; fi',
].join(" ");

export function normalizeRuntimeEnvironmentFields(
  value: unknown
): RuntimeEnvironmentFieldId[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const selected = new Set(value);
  return RUNTIME_ENVIRONMENT_FIELD_IDS.filter((id) => selected.has(id));
}

function getShellProgram(platform: NodeJS.Platform): string {
  return platform === "win32" ? "powershell.exe" : "sh";
}

function describeSystem(platform: NodeJS.Platform, release: string): string {
  const name =
    platform === "win32"
      ? "Windows"
      : platform === "darwin"
        ? "macOS"
        : platform === "linux"
          ? "Linux"
          : platform;
  return release ? `${name} ${release}` : name;
}

function describeEncoding(platform: NodeJS.Platform): string {
  return platform === "win32"
    ? "UTF-8（命令解释器输入/输出；Python 环境变量 PYTHONUTF8=1、PYTHONIOENCODING=utf-8）"
    : "未固定（沿用 sh 当前区域设置；未设置 Python UTF-8 环境变量）";
}

function describeLimits(platform: NodeJS.Platform): string {
  const timeout = `超时 ${COMMAND_TIMEOUT_MIN_SECONDS}-${COMMAND_TIMEOUT_MAX_SECONDS} 秒（默认 ${COMMAND_TIMEOUT_DEFAULT_SECONDS} 秒）`;
  const output = `输出仅返回末尾 ${COMMAND_OUTPUT_PREVIEW_BYTES / 1024} KiB 预览，完整日志上限 ${COMMAND_LOG_MAX_BYTES / (1024 * 1024)} MiB`;
  const common = `无标准输入；每条命令需桌面逐次确认；超时强制终止进程树；${timeout}；${output}`;
  return platform === "win32"
    ? `非交互（-NoProfile -NonInteractive -OutputFormat Text）；${common}`
    : `sh -lc 登录 shell；${common}`;
}

function formatInterpreter(interpreter: InterpreterProbe): string {
  if (!interpreter.version) return `${interpreter.program}（版本未知）`;
  return interpreter.flavor
    ? `${interpreter.program} ${interpreter.version}（${interpreter.flavor}）`
    : `${interpreter.program} ${interpreter.version}`;
}

function getRuntimeEnvironmentFieldValue(
  snapshot: RuntimeEnvironmentSnapshot,
  id: RuntimeEnvironmentFieldId
): string {
  switch (id) {
    case "system":
      return snapshot.system;
    case "architecture":
      return snapshot.architecture;
    case "interpreter":
      return formatInterpreter(snapshot.interpreter);
    case "encoding":
      return snapshot.encoding;
    case "limits":
      return snapshot.limits;
  }
}

export function buildRuntimeEnvironmentContext(
  snapshot: RuntimeEnvironmentSnapshot,
  enabledFields: readonly RuntimeEnvironmentFieldId[]
): RuntimeEnvironmentContext | null {
  const normalized = normalizeRuntimeEnvironmentFields(enabledFields) ?? [];
  if (normalized.length === 0) return null;
  const fields = normalized.map((id) => ({
    id,
    label: RUNTIME_ENVIRONMENT_FIELDS.find((field) => field.id === id)!.label,
    value: getRuntimeEnvironmentFieldValue(snapshot, id),
  }));
  const observed = new Date(snapshot.observedAt).toISOString();
  const sectionText = [
    `## 本机执行环境摘要（探测事实，观测时间：${observed}）`,
    ...fields.map((field) => `- ${field.label}：${field.value}`),
  ].join("\n");
  return {
    observedAt: snapshot.observedAt,
    source: "probe",
    status: snapshot.interpreter.status,
    fields,
    sectionText,
  };
}

const defaultProbeRunner: ProbeRunner = (invocation, timeoutMs) =>
  new Promise((resolve) => {
    execFile(
      invocation.program,
      invocation.args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        encoding: "utf8",
        maxBuffer: 256 * 1024,
      },
      (error, stdout) => {
        resolve({
          stdout: typeof stdout === "string" ? stdout : "",
          exitCode: error
            ? typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
              ? Number((error as NodeJS.ErrnoException & { code?: unknown }).code)
              : null
            : 0,
          failed: Boolean(error),
        });
      }
    );
  });

function parseInterpreterProbe(
  platform: NodeJS.Platform,
  invocation: ProbeInvocation,
  stdout: string
): InterpreterProbe {
  const program = invocation.program;
  if (platform === "win32") {
    const version = /^PS_VERSION=(.+)$/m.exec(stdout)?.[1]?.trim() || null;
    const flavor = /^PS_EDITION=(.+)$/m.exec(stdout)?.[1]?.trim() || null;
    const known = version !== null && /^\d+(?:\.\d+)+/.test(version);
    return {
      program,
      version: known ? version : null,
      flavor: known ? flavor : null,
      status: known ? "ok" : "unknown",
    };
  }
  const version = /^SHELL_VERSION=(.+)$/m.exec(stdout)?.[1]?.trim() || null;
  const flavor = /^SHELL_FLAVOR=(.+)$/m.exec(stdout)?.[1]?.trim() || null;
  return {
    program,
    version,
    flavor: version ? flavor : null,
    status: version ? "ok" : "unknown",
  };
}

export async function probeInterpreter(
  platform: NodeJS.Platform = process.platform,
  runProbe: ProbeRunner = defaultProbeRunner
): Promise<InterpreterProbe> {
  const probeCommand = platform === "win32" ? WINDOWS_PROBE_COMMAND : POSIX_PROBE_COMMAND;
  const invocation = buildShellInvocation(probeCommand, platform);
  try {
    const result = await runProbe(invocation, PROBE_TIMEOUT_MS);
    if (result.failed) {
      return { program: invocation.program, version: null, flavor: null, status: "unknown" };
    }
    return parseInterpreterProbe(platform, invocation, result.stdout);
  } catch {
    return { program: invocation.program, version: null, flavor: null, status: "unknown" };
  }
}

export function buildRuntimeEnvironmentSnapshot(
  interpreter: InterpreterProbe,
  options: ProbeRuntimeEnvironmentOptions = {}
): RuntimeEnvironmentSnapshot {
  const platform = options.platform ?? process.platform;
  return {
    observedAt: (options.now ?? Date.now)(),
    system: describeSystem(platform, options.release ?? os.release()),
    architecture: options.arch ?? process.arch,
    interpreter,
    encoding: describeEncoding(platform),
    limits: describeLimits(platform),
    facts: {
      platform,
      commandTimeoutMinSeconds: COMMAND_TIMEOUT_MIN_SECONDS,
      commandTimeoutMaxSeconds: COMMAND_TIMEOUT_MAX_SECONDS,
      commandTimeoutDefaultSeconds: COMMAND_TIMEOUT_DEFAULT_SECONDS,
      outputPreviewKiB: COMMAND_OUTPUT_PREVIEW_BYTES / 1024,
      logMaxMiB: COMMAND_LOG_MAX_BYTES / (1024 * 1024),
    },
  };
}

/**
 * Static snapshot available without spawning a probe process. Used when a caller
 * asks for context before the background interpreter probe has finished.
 */
export function createUnprobedRuntimeEnvironmentSnapshot(
  options: ProbeRuntimeEnvironmentOptions = {}
): RuntimeEnvironmentSnapshot {
  const platform = options.platform ?? process.platform;
  return buildRuntimeEnvironmentSnapshot(
    {
      program: getShellProgram(platform),
      version: null,
      flavor: null,
      status: "unknown",
    },
    options
  );
}

export async function probeRuntimeEnvironment(
  options: ProbeRuntimeEnvironmentOptions = {}
): Promise<RuntimeEnvironmentSnapshot> {
  const platform = options.platform ?? process.platform;
  const interpreter = await probeInterpreter(platform, options.runProbe);
  return buildRuntimeEnvironmentSnapshot(interpreter, options);
}

export class RuntimeEnvironmentProbe implements RuntimeEnvironmentProvider {
  private cached?: { snapshot: RuntimeEnvironmentSnapshot; expiresAt: number };
  private inFlight?: Promise<RuntimeEnvironmentSnapshot>;

  constructor(private readonly options: ProbeRuntimeEnvironmentOptions = {}) {}

  async getSnapshot(force = false): Promise<RuntimeEnvironmentSnapshot> {
    const now = (this.options.now ?? Date.now)();
    if (!force && this.cached && now < this.cached.expiresAt) {
      return this.cached.snapshot;
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = probeRuntimeEnvironment(this.options)
      .then((snapshot) => {
        const ttl =
          snapshot.interpreter.status === "ok"
            ? this.options.ttlMs ?? DEFAULT_TTL_MS
            : this.options.failureTtlMs ?? DEFAULT_FAILURE_TTL_MS;
        const current = (this.options.now ?? Date.now)();
        this.cached = { snapshot, expiresAt: current + ttl };
        return snapshot;
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  peek(): RuntimeEnvironmentSnapshot | null {
    return this.cached?.snapshot ?? null;
  }
}

export const sharedRuntimeEnvironmentProbe = new RuntimeEnvironmentProbe();
