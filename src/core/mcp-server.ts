import { compressDesktopImages, type DesktopImageDecoder } from "./desktop-images.js";
import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { HUB_VERSION } from "../version.js";
import {
  HUB_SERVER_DESCRIPTION,
  HUB_SERVER_TITLE,
  buildMcpServerIcons,
} from "./app-icon.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AnyObjectSchema, SchemaOutput } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type ListToolsResult,
  type Notification as McpNotification,
  type Request as McpRequest,
  type Result as McpResult,
  type ServerNotification,
  type ServerRequest,
  type ServerResult,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { SERVICE_NAME } from "../config.js";
import { resolveCanonicalPath } from "../approval/store.js";
import type { ApprovalDecision, ApprovalPromptRequest, ApprovalPrompter } from "../approval/popup.js";
import type {
  ActivityDecision,
  ActivityEffect,
  ActivityEntry,
  ActivityExecution,
  ProjectRecord,
  ProjectStore,
  ReadApprovalBasis,
  TimedWriteGrant,
} from "./projects.js";
import {
  SkillBlockedError,
  SkillNotFoundError,
  type SkillStore,
} from "./skills.js";
import {
  McpBridgeBusyError,
  McpBridgeDesktopControlUnavailableError,
  McpBridgeToolDisabledError,
  McpBridgeTimeoutError,
  buildMaskedArgsPreview,
  type FlatBridgedToolEntry,
  type McpBridgeManager,
} from "./mcp-bridge.js";
import type { DesktopPermission } from "./desktop-control.js";
import {
  BRIDGE_STATUS_LABEL,
  assembleContext,
  summarizeSkill,
  visibleInProject,
} from "./context-assembly.js";
import {
  applyWriteOperation,
  executeShellCommandSafe,
  globFilesSafe,
  grepSearchSafe,
  listDirectorySafe,
  prepareEditOperation,
  prepareWriteOperation,
  readTextFileSafe,
  runGitInfoSafe,
  type PreparedWriteOperation,
} from "./tools.js";
import {
  buildActivityArgsPreview,
  redactActivityCredentials,
  summarizeToolResult,
} from "./activity-preview.js";
import {
  buildApprovalPromptView,
  describePromptRefusalSummary,
  isApprovalAllowedForOperation,
  normalizeApprovalDecision,
  snapshotFromPromptView,
  type ActivityPromptSnapshot,
} from "./approval-explanation.js";
import { runExclusiveToFile } from "./file-write-queue.js";
import {
  DEFAULT_RESOLVED_LOCALE,
  createTranslator,
  type ResolvedLocale,
} from "./i18n.js";
import {
  COMMAND_TIMEOUT_DEFAULT_SECONDS,
  COMMAND_TIMEOUT_MAX_SECONDS,
  COMMAND_TIMEOUT_MIN_SECONDS,
  isCommandOutputFile,
} from "./command-output.js";
import {
  RUNTIME_ENVIRONMENT_FIELD_IDS,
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

interface ActiveToolAudit {
  toolName: string;
  /** Arguments exactly as the request carried them, for describing requests no handler recorded. */
  args?: Record<string, unknown>;
  entryIds: string[];
  argsPreview?: string;
  hideDesktopPayload?: boolean;
  startedAt: number;
}

export interface HubMcpDeps {
  desktopImageDecoder?: DesktopImageDecoder;
  pairingId?: string;
  isCurrentDesktopCaller?: () => boolean;
  serverBaseUrl?: string;
  projectStore: ProjectStore;
  skillStore: SkillStore;
  mcpBridge?: McpBridgeManager;
  prompter: ApprovalPrompter;
  /** 当前生效的界面语言：审批弹窗请求文案（actionLabel/detail/targetScope/askReason）按它构造。 */
  getResolvedLocale?: () => ResolvedLocale;
  getApprovalTimeoutSeconds?: () => number;
  getWriteGrantMinutes?: () => number;
  shouldRecordPayloadPreview?: () => boolean;
  getRuntimeEnvironment?: () =>
    | RuntimeEnvironmentSnapshot
    | Promise<RuntimeEnvironmentSnapshot>;
  getRuntimeEnvironmentFields?: () => readonly RuntimeEnvironmentFieldId[];
  getToolchain?: () => ToolchainSnapshot | null | Promise<ToolchainSnapshot | null>;
  getToolchainSuggestions?: () => ToolchainSuggestionMap;
  onActivity?: (entry: ActivityEntry) => void;
  onActivityResult?: () => void;
  onProjectsChanged?: () => void;
  log?: (event: string, meta?: Record<string, unknown>) => void;
}

function jsonTextResult(payload: unknown, isError = false) {
  return {
    isError,
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

const projectContextInput = z.string().uuid().optional().describe(
  "当前对话调用 load_project_context 后返回的 projectContext。省略时仅访问全局服务，失效后重新加载。"
);

const GLOBAL_SKILL_SUMMARY_MAX_ITEMS = 12;
const GLOBAL_SKILL_SUMMARY_MAX_CHARS = 1200;

/**
 * Builds a compact summary of global skills that are both enabled and allowed
 * for proactive model invocation, so Gemini Web sees resident skills in tool
 * descriptions even without load_project_context. Disabled or manual-only
 * skills are strictly excluded.
 */
function buildGlobalAutoSkillSummary(skillStore: SkillStore): string {
  const globalAuto = skillStore
    .getSnapshot()
    .items.filter((item) => item.scope === "global" && item.enabled && item.modelInvocable);
  if (globalAuto.length === 0) return "";

  const roots = [...new Set(globalAuto.map((item) => item.rootDir))];
  const joinedRoots = roots.join("、");
  const rootHint =
    roots.length === 0
      ? ""
      : joinedRoots.length <= 220
        ? `；扫描目录：${joinedRoots}`
        : `；扫描目录：${roots[0]} 等 ${roots.length} 个目录`;
  const header = `\n\n当前已开启且允许模型主动调用的全局技能（可直接用 read_skill 按名称读取${rootHint}）：`;
  const footer = "\n其余请调用 list_skills 查看";
  const lines: string[] = [];
  let used = header.length + footer.length;
  let truncated = false;

  for (let i = 0; i < globalAuto.length; i++) {
    if (i >= GLOBAL_SKILL_SUMMARY_MAX_ITEMS) {
      truncated = true;
      break;
    }
    const skill = globalAuto[i];
    const desc = skill.description.trim() || "（暂无描述）";
    const prefix = `\n- ${skill.name}：`;
    let line = `${prefix}${desc}`;
    if (used + line.length > GLOBAL_SKILL_SUMMARY_MAX_CHARS) {
      const remaining = GLOBAL_SKILL_SUMMARY_MAX_CHARS - used - prefix.length - 1;
      if (remaining >= 8) {
        line = `${prefix}${desc.slice(0, remaining)}…`;
        lines.push(line);
        used += line.length;
      }
      truncated = true;
      break;
    }
    lines.push(line);
    used += line.length;
  }

  if (lines.length < globalAuto.length) truncated = true;
  return `${header}${lines.join("")}${truncated ? footer : ""}`;
}

// Activity targets keep enough of the command for the desktop audit list to show the
// full text on expand; the cap bounds the in-memory log when a command is very long.
const ACTIVITY_COMMAND_CHARS = 4000;

function describeCommandTarget(cwd: string, command: string): string {
  const text =
    command.length > ACTIVITY_COMMAND_CHARS
      ? `${command.slice(0, ACTIVITY_COMMAND_CHARS)} …（已截断，共 ${command.length} 字符）`
      : command;
  return `${cwd} > ${text}`;
}

/** How a finished command counts: only a clean exit inside the time limit is a success. */
function executionOfCommand(result: {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
}): { execution: ActivityExecution } {
  // A run cut off by a lost connection may have acted before it ended, so its outcome is unknown.
  if (result.aborted) return { execution: "unknown" };
  return { execution: result.exitCode === 0 && !result.timedOut ? "succeeded" : "failed" };
}

/** Operation each built-in tool performs. The keys double as the names flat bridged tools must not use. */
const BUILTIN_TOOL_OPERATIONS: Record<string, ActivityEntry["operationType"]> = {
  load_project_context: "context",
  list_directory: "read",
  read_file: "read",
  glob: "read",
  grep_search: "read",
  git_info: "read",
  write_file: "write",
  edit_file: "write",
  run_command: "command",
  list_skills: "skill",
  read_skill: "skill",
  list_bridged_tools: "mcp_bridge",
  call_bridged_tool: "mcp_bridge",
};

const HUB_BUILTIN_TOOL_NAMES = new Set(Object.keys(BUILTIN_TOOL_OPERATIONS));

/** Recorded as the source when a request ends before any permission check runs. */
const NOT_DECIDED = "not_decided";

/** Which kind of red line refused a path; custom patterns are kept apart from the built-in ones. */
const redlineSource = (origin: "builtin" | "custom" | undefined) =>
  origin === "custom" ? "redline_custom" : "redline";

const READ_BASIS_SOURCE: Record<ReadApprovalBasis["kind"], string> = {
  project_auto: "project_read_auto",
  project_session: "project_read_session",
  directory_forever: "directory_read_forever",
  directory_session: "directory_read_session",
};

/**
 * One activity record before it is stored. A failed request must say whether the tool acted,
 * so that "it did not run" and "it ran and failed" can never be told apart only by guesswork.
 */
type ActivityRecord =
  | (Omit<ActivityEntry, "id" | "timestamp" | "execution"> & {
      status: "allowed" | "denied" | "blocked";
      execution?: ActivityExecution;
    })
  | (Omit<ActivityEntry, "id" | "timestamp" | "execution"> & {
      status: "error";
      execution: ActivityExecution;
    });

const UNRECORDED_SUMMARY_CHARS = 200;
const UNRECORDED_TARGET_CHARS = 400;

function operationTypeFor(toolName: string): ActivityEntry["operationType"] {
  const known = BUILTIN_TOOL_OPERATIONS[toolName];
  if (known) return known;
  return toolName.startsWith("mcp__") ? "mcp_bridge" : "unknown";
}

/** Names what a request was about from its raw arguments, for requests no handler described. */
function describeUnrecordedTarget(args: Record<string, unknown> | undefined): string {
  const parts: string[] = [];
  for (const key of ["cwd", "file", "directory", "server", "tool", "name", "project"]) {
    const value = args?.[key];
    if (typeof value !== "string" || !value.trim()) continue;
    parts.push(key === "server" ? `server:${value}` : key === "tool" ? `> ${value}` : value);
  }
  const text = parts.join(" ") || "(未记录目标)";
  return text.length > UNRECORDED_TARGET_CHARS
    ? `${text.slice(0, UNRECORDED_TARGET_CHARS)} …（已截断）`
    : text;
}

/** What an unrecorded result says: the JSON reason when there is one, else the SDK's own text. */
function describeUnrecordedResult(result: unknown): { isError: boolean; summary: string } {
  const item = result as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
  const text = (item.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
  let summary = text;
  try {
    const parsed = JSON.parse(text) as { status?: unknown; reason?: unknown };
    if (parsed && typeof parsed === "object") {
      summary =
        typeof parsed.reason === "string" && parsed.reason
          ? parsed.reason
          : String(parsed.status ?? "请求未成功");
    }
  } catch {
    // Plain text from the SDK, such as an unknown tool or rejected arguments.
  }
  const clipped = clipSummary(summary);
  return { isError: item.isError === true, summary: clipped || "请求未成功" };
}

/** Keeps an unrecorded failure to one short, credential-free line. */
function clipSummary(text: string): string {
  return redactActivityCredentials(text).slice(0, UNRECORDED_SUMMARY_CHARS);
}

export function createHubMcpServer(deps: HubMcpDeps): McpServer {
  const icons = buildMcpServerIcons(deps.serverBaseUrl);
  const server = new McpServer({
    name: SERVICE_NAME,
    title: HUB_SERVER_TITLE,
    version: HUB_VERSION,
    description: HUB_SERVER_DESCRIPTION,
    ...(icons.length > 0 ? { icons } : {}),
  });

  // Capture the high-level McpServer ListTools / CallTool handlers through the public
  // setRequestHandler API before any tool registration, so flat bridged tools can
  // forward their raw upstream JSON Schema without touching private SDK fields.
  type BridgeExtra = RequestHandlerExtra<
    ServerRequest | McpRequest,
    ServerNotification | McpNotification
  >;
  type ListToolsHandler = (
    request: SchemaOutput<typeof ListToolsRequestSchema>,
    extra: BridgeExtra
  ) => ServerResult | Promise<ServerResult>;
  type CallToolHandler = (
    request: SchemaOutput<typeof CallToolRequestSchema>,
    extra: BridgeExtra
  ) => ServerResult | Promise<ServerResult>;
  const lowLevel = server.server;
  const originalSetRequestHandler = lowLevel.setRequestHandler.bind(lowLevel);
  let nativeListTools: ListToolsHandler | undefined;
  let nativeCallTool: CallToolHandler | undefined;
  lowLevel.setRequestHandler = (<T extends AnyObjectSchema>(
    schema: T,
    handler: (
      request: SchemaOutput<T>,
      extra: BridgeExtra
    ) => ServerResult | McpResult | Promise<ServerResult | McpResult>
  ): void => {
    if ((schema as unknown) === ListToolsRequestSchema) {
      nativeListTools = handler as unknown as ListToolsHandler;
    } else if ((schema as unknown) === CallToolRequestSchema) {
      nativeCallTool = handler as unknown as CallToolHandler;
    }
    originalSetRequestHandler(schema, handler);
  }) as typeof lowLevel.setRequestHandler;

  const toolAuditStorage = new AsyncLocalStorage<ActiveToolAudit>();

  const buildArgsPreview = (args: Record<string, unknown> | undefined) =>
    (deps.shouldRecordPayloadPreview?.() ?? true) ? buildActivityArgsPreview(args) : undefined;

  /** Every tools/call runs inside one audit scope, which ties the request to exactly one activity record. */
  const runWithToolAudit = async <T>(
    toolName: string,
    args: Record<string, unknown> | undefined,
    fn: () => Promise<T>
  ): Promise<T> => {
    // A scope is already open: the tools/call wrapper made one before the arguments were validated.
    // Show what the handler received instead, unless a record has already copied the raw request.
    const outer = toolAuditStorage.getStore();
    if (outer) {
      if (outer.entryIds.length === 0) outer.argsPreview = buildArgsPreview(args);
      return fn();
    }
    const audit: ActiveToolAudit = {
      toolName,
      args,
      entryIds: [],
      startedAt: Date.now(),
      argsPreview: buildArgsPreview(args),
    };
    return toolAuditStorage.run(audit, async () => {
      let result: T;
      try {
        result = await fn();
      } catch (err) {
        // A handler that throws has bypassed its own bookkeeping; whether it acted first is not
        // known, except for an abort, which handlers only raise before doing anything.
        if (audit.entryIds.length === 0) {
          const aborted = err instanceof Error && err.name === "AbortError";
          recordAndEmit({
            tool: toolName,
            operationType: operationTypeFor(toolName),
            target: describeUnrecordedTarget(args),
            status: "error",
            approvalSource: NOT_DECIDED,
            waitMs: 0,
            summary: clipSummary(err instanceof Error ? err.message : String(err)),
            execution: aborted ? "not_run" : "unknown",
          });
        }
        throw err;
      }
      // Handlers record for themselves whenever a permission verdict was reached. Whatever is left
      // over ended before that (a missing target, arguments the schema rejected) and is described here.
      if (audit.entryIds.length === 0) {
        const unrecorded = describeUnrecordedResult(result);
        recordAndEmit({
          tool: toolName,
          operationType: operationTypeFor(toolName),
          target: describeUnrecordedTarget(args),
          status: unrecorded.isError ? "error" : "allowed",
          approvalSource: NOT_DECIDED,
          waitMs: 0,
          summary: unrecorded.isError ? unrecorded.summary : "工具已返回，但未报告权限判定",
          execution: unrecorded.isError ? "not_run" : "succeeded",
        });
      }
      const toolResult = result as Parameters<typeof summarizeToolResult>[0];
      const summary = summarizeToolResult(audit.hideDesktopPayload ? {
        isError: toolResult.isError,
        content: toolResult.content?.map(item => item.type === "image"
          ? { type: "image", mimeType: item.mimeType === "image/png" || item.mimeType === "image/jpeg" ? item.mimeType : undefined }
          : { type: "text", text: askTranslator()("desktop.audit.payloadHidden") }),
      } : toolResult);
      const recordPayload = deps.shouldRecordPayloadPreview?.() ?? true;
      deps.projectStore.attachActivityResult(audit.entryIds, {
        responsePreview: recordPayload ? summary.responsePreview : undefined,
        responseChars: recordPayload ? summary.responseChars : undefined,
        responseTruncated: recordPayload ? summary.responseTruncated : undefined,
        durationMs: Date.now() - audit.startedAt,
        metrics: summary.metrics,
      });
      if (audit.entryIds.length > 0) deps.onActivityResult?.();
      return result;
    });
  };

  const originalRegisterTool = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: unknown, handler: (...cbArgs: unknown[]) => unknown) => {
    const wrapped = (...cbArgs: unknown[]) => {
      const first = cbArgs[0];
      const hasInput =
        first !== null &&
        typeof first === "object" &&
        !(first instanceof AbortSignal) &&
        !("signal" in first && "requestId" in first);
      return runWithToolAudit(name, hasInput ? (first as Record<string, unknown>) : {}, () =>
        Promise.resolve(handler(...cbArgs))
      );
    };
    return (originalRegisterTool as (...regArgs: unknown[]) => unknown)(name, config, wrapped);
  }) as typeof server.registerTool;

  /** Stores one record; a verdict of allowed or refused implies whether the tool acted unless stated. */
  const recordAndEmit = (entry: ActivityRecord) => {
    const audit = toolAuditStorage.getStore();
    const execution: ActivityExecution =
      entry.execution ?? (entry.status === "allowed" ? "succeeded" : "not_run");
    const full = deps.projectStore.recordActivity({
      ...entry,
      execution,
      ...(audit?.argsPreview !== undefined ? { argsPreview: audit.argsPreview } : {}),
    });
    if (audit) audit.entryIds.push(full.id);
    deps.onActivity?.(full);
  };

  const owner = deps.pairingId ?? "local";
  const invalidContext = () => jsonTextResult({
    status: "denied", reason: "项目上下文无效或已过期，请重新调用 load_project_context。"
  }, true);

  const loadRuntimeEnvironment = async (): Promise<RuntimeEnvironmentContext | null> => {
    if (!deps.getRuntimeEnvironment) return null;
    const enabled = deps.getRuntimeEnvironmentFields?.();
    if (enabled && enabled.length === 0) return null;
    try {
      const snapshot = await deps.getRuntimeEnvironment();
      return buildRuntimeEnvironmentContext(snapshot, enabled ?? RUNTIME_ENVIRONMENT_FIELD_IDS);
    } catch {
      // A failed probe must never block returning the rest of the context.
      return null;
    }
  };

  const loadToolchain = async (): Promise<ToolchainContext | null> => {
    if (!deps.getToolchain) return null;
    try {
      const snapshot = await deps.getToolchain();
      if (!snapshot) return null;
      return buildToolchainContext(snapshot, deps.getToolchainSuggestions?.() ?? {});
    } catch {
      // Toolchain probing must never block returning the rest of the context.
      return null;
    }
  };

  /** Short on-screen pairing hint so a user with two pairings can tell them apart; never persisted. */
  const pairingTag = (): string | undefined =>
    deps.pairingId
      ? askTranslator()("ask.pairingTag", { tag: deps.pairingId.slice(0, 8) })
      : undefined;

  /** 当前生效语言：审批弹窗请求文案按它构造，缺省回退中文。 */
  const resolvedAskLocale = (): ResolvedLocale => deps.getResolvedLocale?.() ?? DEFAULT_RESOLVED_LOCALE;
  /** 各审批请求入口统一经此取翻译器，避免每分支内联重复创建。 */
  const askTranslator = () => createTranslator(resolvedAskLocale());

  /** 在串行弹窗队列内执行「二次检查授权 → 弹窗 → 签发授权」，避免并发请求重复弹窗。 */
  function withApprovalGate<T>(
    task: (askImmediate: (request: ApprovalPromptRequest) => Promise<ApprovalDecision>) => Promise<T>
  ): Promise<T> {
    if (deps.prompter.runSerialized) {
      return deps.prompter.runSerialized(task);
    }
    return task((request) => deps.prompter.ask(request));
  }

  /** Asks the desktop window and measures only the wait for its answer. */
  async function askForApproval(
    request: ApprovalPromptRequest,
    askFn: (request: ApprovalPromptRequest) => Promise<ApprovalDecision> = (req) => deps.prompter.ask(req)
  ): Promise<{ decision: ApprovalDecision; waitMs: number; prompt: ActivityPromptSnapshot }> {
    const snapshot = snapshotFromPromptView(buildApprovalPromptView(request, resolvedAskLocale()));
    const askedAt = Date.now();
    const rawDecision = await askFn(request);
    return {
      // Anything outside the options this prompt actually offered is treated as refusal,
      // so the recorded source and verdict never contradict the prompt's policy.
      decision: normalizeApprovalDecision(rawDecision, request.operationType, request),
      waitMs: Date.now() - askedAt,
      prompt: snapshot,
    };
  }

  /** The authorization a cached read went through, kept as it stood instead of being looked up again later. */
  const readEffect = (basis: ReadApprovalBasis): ActivityEffect => {
    const anchor = basis.kind.startsWith("project") ? "project" : "directory";
    return basis.kind === "project_auto" || basis.kind === "directory_forever"
      ? { kind: "standing", subject: basis.rootPath, anchor }
      : { kind: "session", subject: basis.rootPath, anchor };
  };

  const timedEffect = (grant: TimedWriteGrant): ActivityEffect => ({
    kind: "timed",
    subject: grant.rootPath,
    minutes: grant.minutes,
    expiresAt: grant.expiresAt,
  });

  const bridgeSubject = (serverId: string, toolName: string) => `${serverId} > ${toolName}`;

  async function invokeManagedDesktopTool(
    mcpBridge: McpBridgeManager, serverId: string, tool: string, args: Record<string, unknown>,
    label: string, target: string, signal: AbortSignal, hasProjectAccess: () => boolean
  ): Promise<CallToolResult> {
    const t = askTranslator();
    const result = await mcpBridge.invokeDesktopTool({
      serverId, tool, args, signal, pairingId: deps.pairingId ?? "",
      isCurrentCaller: () => hasProjectAccess() && deps.isCurrentDesktopCaller?.() === true,
      approve: (operationType, desktopControlGrantMinutes, prepare) => withApprovalGate(async (askImmediate) => {
        if (!prepare()) return undefined;
        return askForApproval({
          operationType, desktopControlGrantMinutes,
          title: t(operationType === "desktop_observe" ? "approval.desktop.observe.badge" : "approval.desktop.control.badge"),
          actionLabel: t("ask.bridge.actionLabel", { tool: label }),
          detail: operationType === "desktop_control"
            ? `${t("ask.bridge.detail.upstreamTool", { tool })}\n\n${t("approval.desktop.guardNotice")}`
            : t("ask.bridge.detail.upstreamTool", { tool }),
          targetPath: target, toolName: label, pairingTag: pairingTag(),
          timeoutSeconds: deps.getApprovalTimeoutSeconds?.() ?? 15,
          argsPreview: buildMaskedArgsPreview(args),
        }, askImmediate);
      }),
    });
    const { answer, used, issued, block, forwarded, failed } = result;
    const approvalSource = block && !forwarded
      ? `desktop_${block}`
      : used ? used.kind === "timed" ? "desktop_control_timed" : "desktop_observe_session"
        : answer?.decision ?? NOT_DECIDED;
    const effect = (permission: DesktopPermission): ActivityEffect => permission.kind === "timed"
      ? { kind: "timed", subject: serverId, minutes: permission.grant.minutes, expiresAt: permission.grant.expiresAt }
      : { kind: "session", subject: serverId };
    const decision: ActivityDecision = {
      verdict: forwarded ? "allowed" : "denied",
      ...(forwarded ? { effect: used ? effect(used) : { kind: "single" } } : {}),
      ...(issued ? { issued: effect(issued) } : {}),
      ...(answer ? { prompt: answer.prompt } : {}),
      ...(block ? { desktopBlock: block } : {}),
      ...(result.guardStage ? { desktopGuardStage: result.guardStage } : {}),
    };
    const upstream = result.result;
    const baseSummary = block ? t(`desktop.audit.${block}`)
      : failed || upstream?.isError ? t("desktop.audit.failed")
        : upstream ? t("desktop.audit.succeeded")
          : answer ? describePromptRefusalSummary(answer.decision, "desktop_control", resolvedAskLocale())
            : t("desktop.audit.denied");
    const summary = block === "protected" && result.blockDetail
      ? `${baseSummary} [${t(`desktop.blockDetail.${result.blockDetail}`)}]`
      : baseSummary;
    recordAndEmit({
      tool: label, operationType: "mcp_bridge", target, approvalSource,
      waitMs: answer?.waitMs ?? 0, summary, decision,
      status: block ? forwarded ? "error" : "blocked"
        : failed || upstream?.isError ? "error" : upstream ? "allowed" : "denied",
      execution: !forwarded ? "not_run" : block || failed ? "unknown" : upstream?.isError ? "failed" : "succeeded",
    });
    if (upstream && !block && !failed) {
      return deps.desktopImageDecoder
        ? compressDesktopImages(upstream, resolvedAskLocale(), deps.desktopImageDecoder)
        : upstream;
    }
    const guidance = block === "protected"
      ? result.blockDetail === "foreground_gemini" || result.blockDetail === "foreground_hub"
        ? t("desktop.guidance.protectedForeground")
        : t("desktop.guidance.protectedArgument")
      : block === "frozen" ? t("desktop.guidance.frozen")
        : block === "tool_disabled" ? t("desktop.guidance.toolDisabled")
          : block ? t("desktop.guidance.notRetryOther")
            : failed || upstream?.isError ? t("desktop.guidance.failed")
              : t("desktop.guidance.denied");
    // Non-forwarded safety blocks must read as "blocked" (never "disabled") so the model does not
    // confuse a window guard with a disabled bridge and blindly retry, re-triggering web prompts.
    return jsonTextResult({
      status: block
        ? forwarded ? "cancelled" : block === "tool_disabled" ? "disabled" : "blocked"
        : failed ? "error" : "denied",
      code: block ?? answer?.decision,
      reason: summary,
      serverId,
      tool,
      retryable: false,
      ...(result.blockDetail ? { blockDetail: result.blockDetail } : {}),
      ...(block === "protected" || block === "frozen" ? { approvalCannotOverride: true } : {}),
      guidance,
    }, true);
  }

  async function invokeBridgedToolInner(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    invokedToolLabel: string,
    signal: AbortSignal,
    projectContext?: string
  ): Promise<CallToolResult> {
    const mcpBridge = deps.mcpBridge;
    if (!mcpBridge) {
      return jsonTextResult({ status: "error", reason: "当前中枢未挂载 MCP 桥接管理器" }, true);
    }

    const project = projectContext ? deps.projectStore.resolveBridgeContext(projectContext, owner) : undefined;
    const server = mcpBridge.getServerConfig(serverId);
    const audit = toolAuditStorage.getStore();
    if (server?.desktopControl && audit) {
      audit.hideDesktopPayload = true;
      audit.argsPreview = undefined;
    }
    if (projectContext && !project) return invalidContext();
    if (!server || !visibleInProject(server.scope, project)) {
      recordAndEmit({
        tool: invokedToolLabel,
        operationType: "mcp_bridge",
        target: `${serverId} > ${toolName}`,
        status: "error",
        approvalSource: NOT_DECIDED,
        waitMs: 0,
        summary: `桥接服务不存在：${serverId}`,
        execution: "not_run",
      });
      return jsonTextResult({ status: "not_found", reason: `未找到桥接服务：${serverId}` }, true);
    }

    const target = `${server.name} (${server.id}) > ${toolName}`;
    if (server.desktopControl) {
      return invokeManagedDesktopTool(
        mcpBridge, server.id, toolName, args, invokedToolLabel, target, signal,
        () => !projectContext || deps.projectStore.resolveBridgeContext(projectContext, owner) === project
      );
    }
    const isToolBlocked = (error: unknown): error is Error =>
      error instanceof McpBridgeToolDisabledError || error instanceof McpBridgeDesktopControlUnavailableError;
    const blockedTool = (reason: string, waitMs = 0, prompt?: ActivityDecision["prompt"]) => {
      recordAndEmit({
        tool: invokedToolLabel,
        operationType: "mcp_bridge",
        target,
        status: "blocked",
        approvalSource: "mcp_bridge_tool_blocked",
        waitMs,
        summary: reason,
        decision: { verdict: "denied", ...(prompt ? { prompt } : {}) },
        execution: "not_run",
      });
      return jsonTextResult({ status: "disabled", serverId: server.id, tool: toolName, reason }, true);
    };
    try {
      mcpBridge.assertToolForwardable(server.id, toolName);
    } catch (err) {
      if (isToolBlocked(err)) return blockedTool(err.message);
      throw err;
    }
    if (!server.enabled) {
      recordAndEmit({
        tool: invokedToolLabel,
        operationType: "mcp_bridge",
        target,
        status: "blocked",
        approvalSource: "mcp_bridge_disabled",
        waitMs: 0,
        summary: `桥接服务「${server.name}」未启用，拒绝调用`,
        decision: { verdict: "denied" },
      });
      return jsonTextResult(
        {
          status: "disabled",
          serverId: server.id,
          tool: toolName,
          reason: `桥接服务「${server.name}」当前处于停用状态，请在桌面中枢「MCP 桥接」页开启后再调用。`,
        },
        true
      );
    }

    const revision = mcpBridge.approvalRevision(server.id);
    const pairingId = project ? JSON.stringify([owner, project.id]) : owner;
    const assertAccess = () => {
      if (projectContext && deps.projectStore.resolveBridgeContext(projectContext, owner) !== project) {
        throw new Error("项目授权已失效，未转发请求，请重新加载项目上下文。");
      }
    };
    let toolInfo = mcpBridge.getToolInfo(server.id, toolName);
    if (mcpBridge.getServerStatus(server.id) !== "connected" || !toolInfo) {
      try {
        await mcpBridge.connectServer(server.id);
        mcpBridge.assertToolForwardable(server.id, toolName);
        mcpBridge.assertCurrentApproval(server.id, revision);
        assertAccess();
        toolInfo = mcpBridge.getToolInfo(server.id, toolName);
      } catch (err) {
        if (isToolBlocked(err)) return blockedTool(err.message);
        const reason = (err as Error).message;
        recordAndEmit({
          tool: invokedToolLabel,
          operationType: "mcp_bridge",
          target,
          status: "error",
          approvalSource: NOT_DECIDED,
          waitMs: 0,
          summary: reason,
          execution: "not_run",
        });
        return jsonTextResult({ status: "error", serverId: server.id, tool: toolName, reason }, true);
      }
    }

    const subject = bridgeSubject(server.id, toolName);
    let approvalSource: string;
    let approvalWaitMs = 0;
    let decision: ActivityDecision;
    let sessionGrantedInGate = false;

    const resolveBridgeFastApproval = (): { approvalSource: string; decision: ActivityDecision } | null => {
      if (mcpBridge.isToolSessionApproved(server.id, toolName, pairingId)) {
        return {
          approvalSource: "mcp_bridge_session",
          decision: { verdict: "allowed", effect: { kind: "session", subject } },
        };
      }
      if (server.approvalPolicy === "auto") {
        return {
          approvalSource: "mcp_bridge_auto",
          decision: { verdict: "allowed", effect: { kind: "standing" } },
        };
      }
      if (server.approvalPolicy === "read_auto_write_ask" && toolInfo?.effectiveReadOnly === true) {
        return {
          approvalSource: "mcp_bridge_read_auto",
          decision: { verdict: "allowed", effect: { kind: "standing", subject } },
        };
      }
      return null;
    };

    const fastBridge = resolveBridgeFastApproval();
    if (fastBridge) {
      approvalSource = fastBridge.approvalSource;
      decision = fastBridge.decision;
    } else {
      const gateResult = await withApprovalGate(async (askImmediate) => {
        const rechecked = resolveBridgeFastApproval();
        if (rechecked) {
          return { kind: "allowed" as const, ...rechecked, waitMs: 0, grantedInGate: false };
        }
        const timeoutSeconds = deps.getApprovalTimeoutSeconds?.() ?? 15;
        const argsPreview = buildMaskedArgsPreview(args);
        const askT = createTranslator(resolvedAskLocale());
        const detail = [
          project
            ? askT("ask.bridge.detail.project", { name: project.name, path: project.rootPath })
            : askT("ask.bridge.detail.globalScope"),
          askT("ask.bridge.detail.server", { name: server.name, transport: server.transport }),
          askT("ask.bridge.detail.upstreamTool", { tool: toolName }),
          toolInfo?.description
            ? askT("ask.bridge.detail.toolDescription", { description: toolInfo.description.slice(0, 240) })
            : "",
          askT("ask.bridge.detail.footer"),
        ]
          .filter(Boolean)
          .join("\n");
        const askReason =
          server.approvalPolicy === "ask"
            ? askT("ask.bridge.reason.ask", { name: server.name })
            : askT("ask.bridge.reason.readAuto", { name: server.name });
        const answered = await askForApproval(
          {
            operationType: "mcp_bridge",
            title: askT("ask.bridge.title"),
            actionLabel: askT("ask.bridge.actionLabel", { tool: invokedToolLabel }),
            targetPath: target,
            detail,
            argsPreview,
            timeoutSeconds,
            allowForever: false,
            allowWrite30m: false,
            toolName: invokedToolLabel,
            originDetail: askT("ask.bridge.originDetail", {
              name: server.name,
              id: server.id,
              transport: server.transport,
            }),
            targetScope: project
              ? askT("ask.bridge.scope.withProject", {
                  target,
                  name: project.name,
                  path: project.rootPath,
                })
              : askT("ask.bridge.scope.noProject", { target }),
            askReason,
            pairingTag: pairingTag(),
          },
          askImmediate
        );

        if (!isApprovalAllowedForOperation(answered.decision, "mcp_bridge", { allowForever: false, allowWrite30m: false })) {
          recordAndEmit({
            tool: invokedToolLabel,
            operationType: "mcp_bridge",
            target,
            status: "denied",
            approvalSource: answered.decision,
            waitMs: answered.waitMs,
            summary: describePromptRefusalSummary(answered.decision, "mcp_bridge", resolvedAskLocale()),
            decision: { verdict: "denied", prompt: answered.prompt },
          });
          return {
            kind: "denied" as const,
            response: jsonTextResult({
              status: "denied",
              reason: answered.decision,
              waitMs: answered.waitMs,
              serverId: server.id,
              tool: toolName,
            }),
          };
        }

        let nextDecision: ActivityDecision = {
          verdict: "allowed",
          effect: { kind: "single" },
          prompt: answered.prompt,
        };
        let grantedInGate = false;
        if (answered.decision === "allow_session" && !signal.aborted) {
          try {
            mcpBridge.assertCurrentApproval(server.id, revision);
            assertAccess();
            mcpBridge.grantToolSessionApproval(server.id, toolName, pairingId);
            nextDecision = { ...nextDecision, issued: { kind: "session", subject } };
            grantedInGate = true;
          } catch {
            // 留给下方外层 try/catch 统一按既有错误路径记录和返回。
          }
        }
        return {
          kind: "allowed" as const,
          approvalSource: answered.decision,
          decision: nextDecision,
          waitMs: answered.waitMs,
          grantedInGate,
        };
      });

      if (gateResult.kind === "denied") {
        return gateResult.response;
      }
      approvalSource = gateResult.approvalSource;
      decision = gateResult.decision;
      approvalWaitMs = gateResult.waitMs;
      sessionGrantedInGate = gateResult.grantedInGate;
    }

    // Set once the request is on its way upstream: from then on a lost reply says nothing about
    // whether the upstream acted.
    let forwarded = false;
    try {
      signal.throwIfAborted();
      mcpBridge.assertToolForwardable(server.id, toolName);
      mcpBridge.assertCurrentApproval(server.id, revision);
      assertAccess();
      if (approvalSource === "allow_session" && !sessionGrantedInGate) {
        mcpBridge.grantToolSessionApproval(server.id, toolName, pairingId);
        decision = { ...decision, issued: { kind: "session", subject } };
      }
      forwarded = true;
      const upstream = await mcpBridge.callTool(server.id, toolName, args, revision, signal, assertAccess);
      const upstreamIsError = upstream.isError === true;
      const bridgeRecord = {
        tool: invokedToolLabel,
        operationType: "mcp_bridge" as const,
        target,
        approvalSource,
        waitMs: approvalWaitMs,
        decision,
      };
      if (upstreamIsError) {
        // The call went through and upstream reported a failure of its own.
        recordAndEmit({ ...bridgeRecord, status: "error", summary: "桥接上游工具返回错误", execution: "failed" });
      } else {
        recordAndEmit({ ...bridgeRecord, status: "allowed", summary: "桥接工具调用成功" });
      }

      const content =
        upstream.content && upstream.content.length > 0
          ? upstream.content
          : [
              {
                type: "text" as const,
                text:
                  upstream.structuredContent !== undefined
                    ? JSON.stringify(upstream.structuredContent, null, 2)
                    : upstreamIsError
                      ? "上游桥接工具返回错误（未附带文本内容）"
                      : "上游桥接工具执行完成（无返回内容）",
              },
            ];
      return {
        content,
        ...(upstream.structuredContent !== undefined
          ? { structuredContent: upstream.structuredContent }
          : {}),
        ...(upstreamIsError ? { isError: true } : {}),
      };
    } catch (err) {
      if (isToolBlocked(err)) return blockedTool(err.message, approvalWaitMs, decision.prompt);
      const isBusy = err instanceof McpBridgeBusyError;
      const isTimeout = err instanceof McpBridgeTimeoutError;
      const reason = (err as Error).message;
      // Nothing ran when the caller was gone or the queue was full before the call left. A reply
      // lost after that, to a timeout or a dropped connection, leaves the upstream outcome unknown.
      const execution: ActivityExecution =
        !forwarded || isBusy ? "not_run" : isTimeout || signal.aborted ? "unknown" : "failed";
      recordAndEmit({
        tool: invokedToolLabel,
        operationType: "mcp_bridge",
        target,
        status: "error",
        // The verdict stands even though the call failed; what failed is the call, not the permission.
        approvalSource,
        waitMs: approvalWaitMs,
        summary: reason,
        decision,
        execution,
      });
      return jsonTextResult(
        {
          status: isBusy ? "busy" : isTimeout ? "timeout" : "error",
          serverId: server.id,
          tool: toolName,
          reason,
        },
        true
      ) as CallToolResult;
    }
  }

  type ReadGate =
    | {
        ok: true;
        /** Reported back to the model; "cached" whenever no popup was needed. */
        approval: "cached" | "command_output" | ApprovalDecision;
        /** Source kept in the activity log. Finer than `approval` for cached reads. */
        approvalSource: string;
        decision: ActivityDecision;
        waitMs: number;
        project?: ProjectRecord;
      }
    | { ok: false; response: ReturnType<typeof jsonTextResult> };

  async function ensureReadApproval(
    canonicalDir: string,
    toolName: string,
    actionSummary: string
  ): Promise<ReadGate> {
    const redline = deps.projectStore.checkCombinedRedline(canonicalDir);
    if (redline.blocked) {
      recordAndEmit({
        tool: toolName,
        operationType: "read",
        target: canonicalDir,
        status: "blocked",
        approvalSource: redlineSource(redline.origin),
        waitMs: 0,
        summary: redline.reason ?? "命中敏感红线",
        decision: { verdict: "denied" },
      });
      return {
        ok: false,
        response: jsonTextResult(
          { status: "blocked", directory: canonicalDir, reason: redline.reason },
          true
        ),
      };
    }

    const permissionDenial = deps.projectStore.getProjectPermissionDenial(canonicalDir, "read");
    if (permissionDenial) {
      recordAndEmit({
        tool: toolName,
        operationType: "read",
        target: canonicalDir,
        status: "blocked",
        approvalSource: "project_policy",
        waitMs: 0,
        summary: permissionDenial,
        decision: { verdict: "denied" },
      });
      return {
        ok: false,
        response: jsonTextResult(
          { status: "blocked", directory: canonicalDir, reason: permissionDenial },
          true
        ),
      };
    }

    const basis = deps.projectStore.resolveReadApproval(canonicalDir, deps.pairingId);
    if (basis) {
      const proj = deps.projectStore.findProjectForPath(canonicalDir);
      if (proj) deps.projectStore.touchProject(proj.id);
      return {
        ok: true,
        approval: "cached",
        approvalSource: READ_BASIS_SOURCE[basis.kind],
        decision: { verdict: "allowed", effect: readEffect(basis) },
        waitMs: 0,
        project: proj,
      };
    }

    return withApprovalGate(async (askImmediate) => {
      const recheckedDenial = deps.projectStore.getProjectPermissionDenial(canonicalDir, "read");
      if (recheckedDenial) {
        recordAndEmit({
          tool: toolName,
          operationType: "read",
          target: canonicalDir,
          projectName: deps.projectStore.findProjectForPath(canonicalDir)?.name,
          status: "blocked",
          approvalSource: "project_read_deny",
          waitMs: 0,
          summary: recheckedDenial,
          decision: { verdict: "denied" },
        });
        return {
          ok: false as const,
          response: jsonTextResult(
            { status: "blocked", directory: canonicalDir, reason: recheckedDenial },
            true
          ),
        };
      }

      const recheckedBasis = deps.projectStore.resolveReadApproval(canonicalDir, deps.pairingId);
      if (recheckedBasis) {
        const proj = deps.projectStore.findProjectForPath(canonicalDir);
        if (proj) deps.projectStore.touchProject(proj.id);
        return {
          ok: true as const,
          approval: "cached" as const,
          approvalSource: READ_BASIS_SOURCE[recheckedBasis.kind],
          decision: { verdict: "allowed" as const, effect: readEffect(recheckedBasis) },
          waitMs: 0,
          project: proj,
        };
      }

      const timeoutSeconds = deps.getApprovalTimeoutSeconds?.() ?? 15;
      const matchedProject = deps.projectStore.findProjectForPath(canonicalDir);
      const exactProject = deps.projectStore.findExactProject(canonicalDir);
      const anchorKind = exactProject ? "project" : "directory";
      const askT = createTranslator(resolvedAskLocale());
      const targetScope = exactProject
        ? askT("ask.read.scope.exactProject", { name: exactProject.name, path: canonicalDir })
        : matchedProject
          ? askT("ask.read.scope.subDir", { name: matchedProject.name, path: canonicalDir })
          : askT("ask.read.scope.plain", { path: canonicalDir });
      const askReason = matchedProject
        ? askT("ask.read.reason.project", { name: matchedProject.name })
        : askT("ask.read.reason.plain");
      const answered = await askForApproval(
        {
          operationType: "read",
          title: askT("ask.read.title"),
          actionLabel: askT("ask.read.actionLabel", { tool: toolName }),
          targetPath: canonicalDir,
          detail: `${actionSummary}\n${askT("ask.read.detailFooter")}`,
          projectName: matchedProject?.name,
          timeoutSeconds,
          allowForever: true,
          toolName,
          grantRootPath: canonicalDir,
          grantAnchorKind: anchorKind,
          targetScope,
          askReason,
          pairingTag: pairingTag(),
        },
        askImmediate
      );
      const { decision, prompt, waitMs } = answered;

      if (!isApprovalAllowedForOperation(decision, "read", { allowForever: true })) {
        recordAndEmit({
          tool: toolName,
          operationType: "read",
          target: canonicalDir,
          projectName: matchedProject?.name,
          status: "denied",
          approvalSource: decision,
          waitMs,
          summary: describePromptRefusalSummary(decision, "read", resolvedAskLocale()),
          decision: { verdict: "denied", prompt },
        });
        return {
          ok: false as const,
          response: jsonTextResult({
            status: "denied",
            reason: decision,
            waitMs,
            directory: canonicalDir,
          }),
        };
      }

      // 弹窗放行只写入授权目录表（或切换已登记项目的 readMode），不再隐式新建项目：
      // 普通目录仅获得读取放行，不进入项目技能扫描、MCP 桥接作用域与 registeredProjects。
      let project: ProjectRecord | undefined;
      let issued: ActivityEffect | undefined;
      if (decision === "allow_session" || decision === "allow_forever") {
        const scope = decision === "allow_session" ? "session" : "forever";
        const granted = deps.projectStore.grantDirectoryRead(canonicalDir, scope, deps.pairingId);
        const anchor = granted.project ? "project" : "directory";
        issued =
          scope === "session"
            ? { kind: "session", subject: canonicalDir, anchor }
            : { kind: "standing", subject: canonicalDir, anchor };
        project = granted.project ?? deps.projectStore.findProjectForPath(canonicalDir);
        deps.onProjectsChanged?.();
      } else {
        project = deps.projectStore.findProjectForPath(canonicalDir);
      }

      return {
        ok: true as const,
        approval: decision,
        approvalSource: decision,
        decision: { verdict: "allowed" as const, effect: { kind: "single" as const }, prompt, ...(issued ? { issued } : {}) },
        waitMs,
        project,
      };
    });
  }

  /** Records a read that was allowed and then failed on the file system; the verdict stays on record. */
  const recordReadFailure = (
    toolName: string,
    target: string,
    gate: Extract<ReadGate, { ok: true }>,
    err: unknown
  ): string => {
    const reason = (err as Error).message;
    recordAndEmit({
      tool: toolName,
      operationType: "read",
      target,
      projectName: gate.project?.name,
      status: "error",
      approvalSource: gate.approvalSource,
      waitMs: gate.waitMs,
      summary: reason,
      decision: gate.decision,
      execution: "failed",
    });
    return reason;
  };

  function resolveProjectContext(
    projectQuery?: string
  ):
    | { ok: true; project?: ProjectRecord }
    | { ok: false; response: ReturnType<typeof jsonTextResult> } {
    const trimmed = projectQuery?.trim();
    if (!trimmed) return { ok: true, project: undefined };
    const matched = deps.projectStore.findProjectByQuery(trimmed);
    if (matched) return { ok: true, project: matched };
    return {
      ok: false,
      response: jsonTextResult(
        {
          status: "not_found",
          query: trimmed,
          reason:
            "未在桌面中枢找到该已登记项目，无法匹配项目级技能；可先调用 load_project_context 查看已登记项目。",
          registeredProjects: deps.projectStore
            .listProjectsWithStatus()
            .map((p) => ({ name: p.name, rootPath: p.rootPath })),
        },
        true
      ),
    };
  }

  // 1. load_project_context
  server.registerTool(
    "load_project_context",
    {
      title: "加载全局与项目提示词",
      description:
        "处理任何本地项目或目录任务前优先调用本工具。传入项目名称或本地绝对路径，返回用户在桌面中枢维护的全局协作规范、项目专属提示词、勾选的仓库规范文件（AGENTS.md / CLAUDE.md / GEMINI.md / README.md）、已启用本地技能索引（按需用 read_skill 读取详情）、桌面勾选的本机执行环境摘要（系统、架构、实际命令解释器与版本、编码与执行限制）及按需启用的开发工具版本（探测事实与人工建议分开标注），必须严格遵守返回的规范。不传参数时返回全局提示词、已登记项目列表、全部已启用技能索引以及已启用的执行环境摘要与开发工具版本。",
      annotations: { readOnlyHint: true },
      inputSchema: {
        project: z
          .string()
          .optional()
          .describe("可选：项目名称、项目 ID 或本地目录路径，例如 C:\\Projects\\my-app"),
      },
    },
    async ({ project: query }) => {
      if (!query || !query.trim()) {
        const ctx = deps.projectStore.buildMergedContext(undefined, undefined);
        const projects = deps.projectStore.listProjectsWithStatus().map((p) => ({
          id: p.id,
          name: p.name,
          rootPath: p.rootPath,
          hasProjectPrompt: Boolean(p.projectPrompt.trim()),
        }));
        const enabledSkills = deps.skillStore.listDiscoverableSkills();
        const runtimeEnvironment = await loadRuntimeEnvironment();
        const toolchain = await loadToolchain();
        const assembled = assembleContext({
          scope: "global",
          promptModules: deps.projectStore.listPromptModules(),
          repoGuides: ctx.repoGuides,
          skills: enabledSkills,
          mcpBridge: deps.mcpBridge,
          runtimeEnvironment,
          toolchain,
        });
        recordAndEmit({
          tool: "load_project_context",
          operationType: "context",
          target: "(global)",
          status: "allowed",
          approvalSource: "global_context",
          waitMs: 0,
          summary: `返回全局提示词、${projects.length} 个已登记项目与 ${enabledSkills.length} 个已启用技能`,
          decision: { verdict: "allowed", effect: { kind: "exempt" } },
        });
        return jsonTextResult({
          status: "ok",
          ...(runtimeEnvironment ? { runtimeEnvironment } : {}),
          ...(toolchain ? { toolchain } : {}),
          globalPrompt: ctx.globalPrompt,
          registeredProjects: projects,
          enabledSkills: enabledSkills.map(summarizeSkill),
          mergedText: assembled.mergedText,
        });
      }

      let matched = deps.projectStore.findProjectByQuery(query);
      // Folder basenames are not unique. Never guess which project to authorize.
      if (matched && matched.id !== query.trim() && deps.projectStore.hasAmbiguousProjectName(query)) {
        return jsonTextResult({
          status: "ambiguous", reason: "存在多个同名项目，请使用项目 ID 或完整目录路径。",
        }, true);
      }
      let targetDir = matched?.rootPath;
      let approval = "cached";
      let approvalSource = "cached";
      let decision: ActivityDecision = { verdict: "allowed", effect: { kind: "exempt" } };
      let waitMs = 0;

      /** Takes the gate's verdict as this request's own; returns the reply to send when it refused. */
      const passGate = (gate: ReadGate): ReturnType<typeof jsonTextResult> | undefined => {
        if (!gate.ok) return gate.response;
        approval = gate.approval;
        approvalSource = gate.approvalSource;
        decision = gate.decision;
        waitMs = gate.waitMs;
        return undefined;
      };

      if (matched) {
        const refused = passGate(
          await ensureReadApproval(
            matched.rootPath,
            "load_project_context",
            askTranslator()("ask.read.action.loadContext")
          )
        );
        if (refused) return refused;
      } else {
        // Check if query looks like a local directory path.
        if (query.includes("\\") || query.includes("/") || /^[A-Za-z]:/.test(query)) {
          const canonicalDir = resolveCanonicalPath(query);
          if (!fs.existsSync(canonicalDir) || !fs.statSync(canonicalDir).isDirectory()) {
            return jsonTextResult({ status: "not_found", query, reason: "目录不存在" }, true);
          }
          const gate = await ensureReadApproval(
            canonicalDir,
            "load_project_context",
            askTranslator()("ask.read.action.loadDirectory")
          );
          const refused = passGate(gate);
          if (refused) return refused;
          matched = gate.ok ? gate.project : undefined;
          targetDir = canonicalDir;
        } else {
          return jsonTextResult(
            {
              status: "not_found",
              query,
              reason: "未在桌面中枢找到该名称的项目，请改传项目本地绝对路径。",
              registeredProjects: deps.projectStore
                .listProjectsWithStatus()
                .map((p) => ({ name: p.name, rootPath: p.rootPath })),
            },
            true
          );
        }
      }

      const projectContext = matched && deps.projectStore.issueBridgeContext(matched, owner);
      const ctx = deps.projectStore.buildMergedContext(matched, targetDir);
      const enabledSkills = deps.skillStore.listDiscoverableSkills(
        matched ? { project: matched } : { includeProjectSkills: false }
      );
      const runtimeEnvironment = await loadRuntimeEnvironment();
      const toolchain = await loadToolchain();
      const assembled = assembleContext({
        scope: matched ? "project" : "directory",
        project: matched,
        directoryPath: matched ? undefined : targetDir,
        promptModules: deps.projectStore.listPromptModules(),
        repoGuides: ctx.repoGuides,
        skills: enabledSkills,
        mcpBridge: deps.mcpBridge,
        bridgeProject: projectContext ? matched : undefined,
        runtimeEnvironment,
        toolchain,
      });
      recordAndEmit({
        tool: "load_project_context",
        operationType: "context",
        target: targetDir ?? query,
        projectName: matched?.name,
        status: "allowed",
        approvalSource,
        waitMs,
        summary: `加载项目上下文（含 ${ctx.repoGuides.length} 个仓库规范文件、${enabledSkills.length} 个已启用技能）`,
        decision,
      });
      return jsonTextResult({
        status: "ok",
        approval,
        ...(runtimeEnvironment ? { runtimeEnvironment } : {}),
        ...(toolchain ? { toolchain } : {}),
        projectContext,
        bridgeHint: projectContext
          ? "列出和调用本项目桥接工具时，将 projectContext 作为顶层参数传入，勿转交上游。30 分钟后重新加载。"
          : "项目桥接服务需要已登记项目的会话或长期读取授权。",
        project: matched
          ? { id: matched.id, name: matched.name, rootPath: matched.rootPath }
          : { rootPath: targetDir },
        globalPrompt: ctx.globalPrompt,
        projectPrompt: ctx.projectPrompt,
        repoGuides: ctx.repoGuides.map((g) => ({ file: g.file, truncated: g.truncated })),
        enabledSkills: enabledSkills.map(summarizeSkill),
        mergedText: assembled.mergedText,
      });
    }
  );

  // 2. list_directory
  server.registerTool(
    "list_directory",
    {
      title: "列出本地目录",
      description:
        "列出本机指定目录下的子目录和文件（自动过滤敏感凭证文件）。若尚未加载该项目上下文，请先调用 load_project_context。未授权目录会弹窗等待用户确认。",
      annotations: { readOnlyHint: true },
      inputSchema: {
        directory: z.string().min(1).describe("本地目录绝对路径"),
        depth: z.number().int().min(1).max(4).optional().describe("遍历深度 1-4，默认 1"),
        limit: z.number().int().min(1).max(500).optional().describe("最多返回条目数，默认 150"),
      },
    },
    async ({ directory, depth, limit }) => {
      const canonicalDir = resolveCanonicalPath(directory);
      if (!fs.existsSync(canonicalDir) || !fs.statSync(canonicalDir).isDirectory()) {
        return jsonTextResult({ status: "not_found", directory: canonicalDir, reason: "目录不存在" }, true);
      }
      const gate = await ensureReadApproval(
        canonicalDir,
        "list_directory",
        askTranslator()("ask.read.action.listDirectory", { depth: depth ?? 1 })
      );
      if (!gate.ok) return gate.response;

      try {
        const listing = listDirectorySafe(canonicalDir, deps.projectStore, { depth, limit });
        recordAndEmit({
          tool: "list_directory",
          operationType: "read",
          target: canonicalDir,
          projectName: gate.project?.name,
          status: "allowed",
          approvalSource: gate.approvalSource,
          waitMs: gate.waitMs,
          summary: `列出 ${listing.entries.length} 项`,
          decision: gate.decision,
        });
        return jsonTextResult({
          status: "ok",
          approval: gate.approval,
          directory: canonicalDir,
          projectName: gate.project?.name,
          ...listing,
        });
      } catch (err) {
        const reason = recordReadFailure("list_directory", canonicalDir, gate, err);
        return jsonTextResult({ status: "error", directory: canonicalDir, reason }, true);
      }
    }
  );

  // 3. read_file
  server.registerTool(
    "read_file",
    {
      title: "读取本地文本文件",
      description: "按行号范围分页读取本地 UTF-8 文本文件，同时返回文件 sha256 版本号。行号仅用于阅读定位，编辑时请勿包含行号。截断时按 nextPage 续读。未授权目录会弹窗确认。",
      annotations: { readOnlyHint: true },
      inputSchema: {
        file: z.string().min(1).describe("文件绝对路径"),
        startLine: z.number().int().min(1).optional().describe("起始行号（从 1 开始）"),
        endLine: z.number().int().min(1).optional().describe("结束行号（单次最多 400 行）"),
        startColumn: z.number().int().min(1).optional().describe("超长单行续读时的起始字符位置（从 1 开始）"),
      },
    },
    async ({ file, startLine, endLine, startColumn }) => {
      const canonicalFile = resolveCanonicalPath(file);
      const redline = deps.projectStore.checkCombinedRedline(canonicalFile);
      if (redline.blocked) {
        recordAndEmit({
          tool: "read_file",
          operationType: "read",
          target: canonicalFile,
          status: "blocked",
          approvalSource: redlineSource(redline.origin),
          waitMs: 0,
          summary: redline.reason ?? "命中敏感红线",
          decision: { verdict: "denied" },
        });
        return jsonTextResult({ status: "blocked", file: canonicalFile, reason: redline.reason }, true);
      }
      if (!fs.existsSync(canonicalFile)) {
        return jsonTextResult({ status: "not_found", file: canonicalFile, reason: "文件不存在" }, true);
      }

      const commandLog = isCommandOutputFile(canonicalFile, deps.projectStore);
      const gate: ReadGate = commandLog && !deps.projectStore.getProjectPermissionDenial(canonicalFile, "read")
        ? {
            ok: true,
            approval: "command_output",
            approvalSource: "command_output",
            decision: { verdict: "allowed", effect: { kind: "exempt" } },
            waitMs: 0,
            project: undefined,
          }
        : await ensureReadApproval(
            path.dirname(canonicalFile),
            "read_file",
            `读取文件：${path.basename(canonicalFile)}`
          );
      if (!gate.ok) return gate.response;

      try {
        const result = readTextFileSafe(canonicalFile, {
          startLine, endLine, startColumn, includeLineNumbers: true, commandLog,
        });
        recordAndEmit({
          tool: "read_file",
          operationType: "read",
          target: canonicalFile,
          projectName: gate.project?.name,
          status: "allowed",
          approvalSource: gate.approvalSource,
          waitMs: gate.waitMs,
          summary: `读取第 ${result.startLine}-${result.endLine}/${result.totalLines} 行`,
          decision: gate.decision,
        });
        return jsonTextResult({ status: "ok", approval: gate.approval, ...result });
      } catch (err) {
        // The read was allowed and then failed on the file itself; the verdict stays on record.
        const reason = recordReadFailure("read_file", canonicalFile, gate, err);
        return jsonTextResult({ status: "error", file: canonicalFile, reason }, true);
      }
    }
  );

  // 4. glob
  server.registerTool(
    "glob",
    {
      title: "按路径模式查找文件",
      description:
        "按路径模式在指定本地目录内快速定位文件路径（支持 *、**、? 与 {a,b}，结果按字典序返回，超出条数或字节上限时标注截断原因）。自动过滤 .git、node_modules、.env* 与红线目录；模式不允许包含 .. 、绝对路径或以 - 开头的注入型参数。",
      annotations: { readOnlyHint: true },
      inputSchema: {
        directory: z.string().min(1).describe("查找根目录绝对路径"),
        pattern: z.string().min(1).describe("路径模式，例如 src/**/*.ts 或 *.{ts,md}"),
        maxResults: z.number().int().min(1).max(1000).optional().describe("最多返回条数，默认 100"),
      },
    },
    async ({ directory, pattern, maxResults }) => {
      const canonicalDir = resolveCanonicalPath(directory);
      if (!fs.existsSync(canonicalDir) || !fs.statSync(canonicalDir).isDirectory()) {
        return jsonTextResult({ status: "not_found", directory: canonicalDir, reason: "目录不存在" }, true);
      }
      const gate = await ensureReadApproval(
        canonicalDir,
        "glob",
        askTranslator()("ask.read.action.glob", { pattern })
      );
      if (!gate.ok) return gate.response;

      try {
        const res = await globFilesSafe(canonicalDir, deps.projectStore, { pattern, maxResults });
        recordAndEmit({
          tool: "glob",
          operationType: "read",
          target: canonicalDir,
          projectName: gate.project?.name,
          status: "allowed",
          approvalSource: gate.approvalSource,
          waitMs: gate.waitMs,
          summary: `模式 "${pattern}" 命中 ${res.files.length} 个文件${res.truncated ? "（已达上限，结果已截断）" : ""}`,
          decision: gate.decision,
        });
        return jsonTextResult({ status: "ok", approval: gate.approval, directory: canonicalDir, ...res });
      } catch (err) {
        const reason = recordReadFailure("glob", canonicalDir, gate, err);
        return jsonTextResult({ status: "error", directory: canonicalDir, reason }, true);
      }
    }
  );

  // 5. grep_search
  server.registerTool(
    "grep_search",
    {
      title: "搜索代码或文本",
      description:
        "在指定本地目录内按关键词或正则表达式搜索文件内容（默认不区分大小写，可用 caseSensitive 开启；自动跳过 .git、node_modules 与敏感文件，支持 glob 文件过滤）。无论本机是否安装 ripgrep，过滤与截断行为保持一致。",
      annotations: { readOnlyHint: true },
      inputSchema: {
        directory: z.string().min(1).describe("搜索根目录绝对路径"),
        query: z.string().min(1).describe("搜索文本或正则"),
        isRegex: z.boolean().optional().describe("是否按正则匹配，默认 false"),
        caseSensitive: z.boolean().optional().describe("是否区分大小写，默认 false"),
        glob: z.string().optional().describe("可选文件过滤 glob，例如 *.ts"),
        maxMatches: z.number().int().min(1).max(200).optional().describe("最多返回条数，默认 60"),
      },
    },
    async ({ directory, query, isRegex, caseSensitive, glob, maxMatches }) => {
      const canonicalDir = resolveCanonicalPath(directory);
      if (!fs.existsSync(canonicalDir) || !fs.statSync(canonicalDir).isDirectory()) {
        return jsonTextResult({ status: "not_found", directory: canonicalDir, reason: "目录不存在" }, true);
      }
      const gate = await ensureReadApproval(
        canonicalDir,
        "grep_search",
        askTranslator()("ask.read.action.grep", { query })
      );
      if (!gate.ok) return gate.response;

      try {
        const res = await grepSearchSafe(canonicalDir, deps.projectStore, {
          query,
          isRegex,
          caseSensitive,
          glob,
          maxMatches,
        });
        recordAndEmit({
          tool: "grep_search",
          operationType: "read",
          target: canonicalDir,
          projectName: gate.project?.name,
          status: "allowed",
          approvalSource: gate.approvalSource,
          waitMs: gate.waitMs,
          summary: `搜索 "${query}" 命中 ${res.matches.length} 处${res.truncated ? "（已达上限，结果已截断）" : ""}`,
          decision: gate.decision,
        });
        return jsonTextResult({
          status: "ok",
          approval: gate.approval,
          directory: canonicalDir,
          ...res,
        });
      } catch (err) {
        const reason = recordReadFailure("grep_search", canonicalDir, gate, err);
        return jsonTextResult({ status: "error", directory: canonicalDir, reason }, true);
      }
    }
  );

  // 6. git_info
  server.registerTool(
    "git_info",
    {
      title: "查看 Git 状态与 Diff",
      description: "只读查看指定 Git 仓库的 status、diff 或最近提交 log。",
      annotations: { readOnlyHint: true },
      inputSchema: {
        directory: z.string().min(1).describe("仓库目录绝对路径"),
        mode: z.enum(["status", "diff", "log"]).default("status").describe("查询类型"),
        targetPath: z.string().optional().describe("可选相对路径过滤"),
        maxLines: z.number().int().min(10).max(800).optional().describe("最多返回行数，默认 200"),
      },
    },
    async ({ directory, mode, targetPath, maxLines }) => {
      const canonicalDir = resolveCanonicalPath(directory);
      if (!fs.existsSync(canonicalDir) || !fs.statSync(canonicalDir).isDirectory()) {
        return jsonTextResult({ status: "not_found", directory: canonicalDir, reason: "目录不存在" }, true);
      }
      const gate = await ensureReadApproval(
        canonicalDir,
        "git_info",
        askTranslator()("ask.read.action.git", { mode })
      );
      if (!gate.ok) return gate.response;

      try {
        const res = await runGitInfoSafe(canonicalDir, { mode, targetPath, maxLines });
        recordAndEmit({
          tool: "git_info",
          operationType: "read",
          target: canonicalDir,
          projectName: gate.project?.name,
          status: "allowed",
          approvalSource: gate.approvalSource,
          waitMs: gate.waitMs,
          summary: `git ${mode}`,
          decision: gate.decision,
        });
        return jsonTextResult({ status: "ok", approval: gate.approval, directory: canonicalDir, ...res });
      } catch (err) {
        const reason = recordReadFailure("git_info", canonicalDir, gate, err);
        return jsonTextResult({ status: "error", directory: canonicalDir, reason }, true);
      }
    }
  );

  type WriteToolName = "write_file" | "edit_file";

  type WriteContext = {
    toolName: WriteToolName;
    canonicalFile: string;
    parentDir: string;
    matchedProject: ProjectRecord | undefined;
    signal: AbortSignal | undefined;
  };

  async function executeWriteTool(
    toolName: WriteToolName,
    file: string,
    signal: AbortSignal | undefined,
    prepare: (canonicalFile: string) => PreparedWriteOperation
  ) {
    const canonicalFile = resolveCanonicalPath(file);
    const ctx: WriteContext = {
      toolName,
      canonicalFile,
      parentDir: path.dirname(canonicalFile),
      matchedProject: deps.projectStore.findProjectForPath(path.dirname(canonicalFile)),
      signal,
    };

    // Redlines and the project write policy come before any disk probing, so a forbidden
    // target never reveals whether it exists and never reaches the approval window.
    const denial = deps.projectStore.getWriteDenial(canonicalFile);
    if (denial) {
      recordAndEmit({
        tool: toolName,
        operationType: "write",
        target: canonicalFile,
        projectName: ctx.matchedProject?.name,
        status: "blocked",
        approvalSource: denial.approvalSource,
        waitMs: 0,
        summary: denial.reason,
        decision: { verdict: "denied" },
      });
      return jsonTextResult({ status: "blocked", file: canonicalFile, reason: denial.reason }, true);
    }

    // Requests never share a McpServer instance, so the per-file queue lives at module level.
    return runExclusiveToFile(canonicalFile, signal, () => writeWhenNextInQueue(ctx, prepare));
  }

  async function writeWhenNextInQueue(
    ctx: WriteContext,
    prepare: (canonicalFile: string) => PreparedWriteOperation
  ) {
    const { toolName, canonicalFile, parentDir, matchedProject, signal } = ctx;

    let prepared: PreparedWriteOperation;
    try {
      prepared = prepare(canonicalFile);
    } catch (err) {
      return jsonTextResult({ status: "error", file: canonicalFile, reason: (err as Error).message }, true);
    }

    const askT = createTranslator(resolvedAskLocale());
    const actionLabel =
      toolName === "write_file"
        ? prepared.isNewFile
          ? askT("ask.write.actionLabel.create")
          : askT("ask.write.actionLabel.overwrite")
        : askT("ask.write.actionLabel.edit");
    const operationLabel =
      toolName === "write_file"
        ? prepared.isNewFile
          ? askT("ask.write.operationLabel.create")
          : askT("ask.write.operationLabel.overwrite")
        : askT("ask.write.operationLabel.edit");
    const detail = [
      askT("ask.write.detail.operation", {
        operation: operationLabel,
        added: prepared.addedLines,
        removed: prepared.removedLines,
      }),
      prepared.willCreateDirs.length > 0
        ? askT("ask.write.detail.createDirs", {
            count: prepared.willCreateDirs.length,
            list: prepared.willCreateDirs.map((dir) => `- ${dir}`).join("\n"),
          })
        : "",
    ]
      .filter(Boolean)
      .join("\n");
    const landWrite = async (
      approvalSource: string,
      decision: ActivityDecision,
      waitMs: number,
      approvedWriteGrant?: { minutes: number; rootPath: string }
    ) => {
      try {
        // The caller may have disconnected while its approval was open; nothing lands for it then.
        signal?.throwIfAborted();
        const applied = await applyWriteOperation(prepared, deps.projectStore);
        let finalDecision = decision;
        if (approvedWriteGrant) {
          // 写入落盘成功后才签发，且严格沿用浮窗承诺的分钟数与锚定根（不重读当时的配置或重算锚点）。
          const grant = deps.projectStore.grantWrite30m(
            parentDir,
            approvedWriteGrant.minutes,
            deps.pairingId,
            approvedWriteGrant.rootPath
          );
          finalDecision = { ...finalDecision, issued: timedEffect(grant) };
          deps.onProjectsChanged?.();
        }
        if (matchedProject) deps.projectStore.touchProject(matchedProject.id);
        recordAndEmit({
          tool: toolName,
          operationType: "write",
          target: canonicalFile,
          projectName: matchedProject?.name,
          status: "allowed",
          approvalSource,
          waitMs,
          summary:
            prepared.replacedCount === undefined
              ? `写入成功 (+${prepared.addedLines}/-${prepared.removedLines})`
              : `局部替换 ${prepared.replacedCount} 处（${
                  prepared.matchMode === "exact" ? "精确匹配" : "忽略行尾空白匹配"
                }，+${prepared.addedLines}/-${prepared.removedLines}）`,
          decision: finalDecision,
        });
        return jsonTextResult({
          status: "ok",
          approval: approvalSource,
          waitMs,
          ...applied,
          addedLines: prepared.addedLines,
          removedLines: prepared.removedLines,
          replacedCount: prepared.replacedCount,
          matchMode: prepared.matchMode,
        });
      } catch (err) {
        const reason = (err as Error).message;
        recordAndEmit({
          tool: toolName,
          operationType: "write",
          target: canonicalFile,
          projectName: matchedProject?.name,
          status: "error",
          approvalSource,
          waitMs,
          summary: reason,
          decision,
          // A disconnected caller never reached the disk; any other failure happened while landing the write.
          execution: signal?.aborted ? "not_run" : "failed",
        });
        return jsonTextResult({ status: "error", file: canonicalFile, reason }, true);
      }
    };

    const resolveWriteFastApproval = (): { approvalSource: string; decision: ActivityDecision } | null => {
      if (deps.projectStore.isWriteAutoApproved(parentDir)) {
        return {
          approvalSource: "project_write_auto",
          decision: {
            verdict: "allowed",
            effect: { kind: "standing", subject: matchedProject?.rootPath, anchor: "project" },
          },
        };
      }
      const timedGrant = deps.projectStore.resolveTimedWriteGrant(parentDir, deps.pairingId);
      if (timedGrant) {
        return {
          approvalSource: "write_30m_cached",
          decision: { verdict: "allowed", effect: timedEffect(timedGrant) },
        };
      }
      return null;
    };

    const fastWrite = resolveWriteFastApproval();
    if (fastWrite) {
      return landWrite(fastWrite.approvalSource, fastWrite.decision, 0);
    }

    const gateOutcome = await withApprovalGate(async (askImmediate) => {
      const recheckedDenial = deps.projectStore.getWriteDenial(canonicalFile);
      if (recheckedDenial) {
        recordAndEmit({
          tool: toolName,
          operationType: "write",
          target: canonicalFile,
          projectName: matchedProject?.name,
          status: "blocked",
          approvalSource: recheckedDenial.approvalSource,
          waitMs: 0,
          summary: recheckedDenial.reason,
          decision: { verdict: "denied" },
        });
        return {
          done: true as const,
          response: jsonTextResult({ status: "blocked", file: canonicalFile, reason: recheckedDenial.reason }, true),
        };
      }

      const recheckedFast = resolveWriteFastApproval();
      if (recheckedFast) {
        return {
          done: false as const,
          approvalSource: recheckedFast.approvalSource,
          decision: recheckedFast.decision,
          waitMs: 0,
        };
      }

      const timeoutSeconds = deps.getApprovalTimeoutSeconds?.() ?? 15;
      // 分钟数与锚定目录在弹窗前一次确定：用户同意什么就签发什么，等待期间的配置或授权变化不改写承诺。
      const writeGrantMinutes = deps.getWriteGrantMinutes?.() ?? 30;
      const writeAnchor = deps.projectStore.resolveWriteGrantAnchor(parentDir, deps.pairingId);
      const grantRootPath = writeAnchor.rootPath;
      const gateT = createTranslator(resolvedAskLocale());
      const targetScope = matchedProject
        ? gateT("ask.write.scope.project", { name: matchedProject.name, root: grantRootPath })
        : gateT("ask.write.scope.plain", { root: grantRootPath });
      const askReason = matchedProject
        ? gateT("ask.write.reason.project", { name: matchedProject.name, parent: parentDir })
        : gateT("ask.write.reason.plain", { parent: parentDir });
      const answered = await askForApproval(
        {
          operationType: "write",
          title: gateT("ask.write.title"),
          actionLabel,
          targetPath: canonicalFile,
          projectName: matchedProject?.name,
          diffPreview: prepared.diffPreview,
          detail,
          timeoutSeconds,
          allowForever: false,
          allowWrite30m: true,
          toolName,
          writeGrantMinutes,
          grantRootPath,
          parentDir,
          writeAnchorKind: writeAnchor.kind,
          targetScope,
          askReason,
          pairingTag: pairingTag(),
        },
        askImmediate
      );
      const { prompt } = answered;

      if (!isApprovalAllowedForOperation(answered.decision, "write", { allowWrite30m: true })) {
        recordAndEmit({
          tool: toolName,
          operationType: "write",
          target: canonicalFile,
          projectName: matchedProject?.name,
          status: "denied",
          approvalSource: answered.decision,
          waitMs: answered.waitMs,
          summary: describePromptRefusalSummary(answered.decision, "write", resolvedAskLocale()),
          decision: { verdict: "denied", prompt },
        });
        return {
          done: true as const,
          response: jsonTextResult({
            status: "denied",
            reason: answered.decision,
            waitMs: answered.waitMs,
            file: canonicalFile,
          }),
        };
      }

      const approvalSource = answered.decision;
      const decision: ActivityDecision = { verdict: "allowed", effect: { kind: "single" }, prompt };
      if (answered.decision === "allow_write_30m") {
        // 必须在释放弹窗串行队列前完成落盘与限时授权签发，
        // 这样队列中排在后面的同范围并发写入唤醒后即可直接命中 write_30m_cached，不再重复弹窗。
        const response = await landWrite(approvalSource, decision, answered.waitMs, {
          minutes: writeGrantMinutes,
          rootPath: grantRootPath,
        });
        return { done: true as const, response };
      }

      return { done: false as const, approvalSource, decision, waitMs: answered.waitMs };
    });

    if (gateOutcome.done) {
      return gateOutcome.response;
    }
    return landWrite(gateOutcome.approvalSource, gateOutcome.decision, gateOutcome.waitMs);
  }

  // 7. write_file
  server.registerTool(
    "write_file",
    {
      title: "新建或覆盖本地文本文件",
      description:
        "整文件写入 UTF-8 文本：文件不存在时新建，已存在时整体覆盖（可传 read_file 返回的 expectedSha256 防止覆盖他人改动）。目标父目录不存在时会在用户批准后自动逐级创建。修改已有文件的一小部分请改用 edit_file。修改前先用简洁中文说明改动目的；若项目未开启免确认写入，将在本机桌面弹出含 Diff 预览的确认窗。",
      annotations: { readOnlyHint: false, destructiveHint: true },
      inputSchema: {
        file: z.string().min(1).describe("目标文件绝对路径"),
        content: z.string().describe("写入的完整文本内容（不超过 1 MiB）"),
        expectedSha256: z.string().optional().describe("可选：来自 read_file 的 sha256 版本校验"),
      },
    },
    async ({ file, content, expectedSha256 }, extra) =>
      executeWriteTool(
        "write_file",
        file,
        extra.signal,
        (canonicalFile) => prepareWriteOperation(canonicalFile, { content, expectedSha256 })
      )
  );

  // 8. edit_file
  server.registerTool(
    "edit_file",
    {
      title: "局部修改本地文本文件",
      description:
        "在已有 UTF-8 文本文件中把 oldString 精确替换为 newString。oldString 必须在文件中唯一匹配（或显式传 replaceAll: true），请携带足够的上下文行；多行片段用 \\n 分隔即可，原文件的 BOM 与换行符风格保持不变。精确匹配失败时会在唯一命中的前提下忽略行尾空白差异并在 matchMode 中说明。oldString 与 newString 相同或替换后无实际变化会被直接拒绝。修改前先用简洁中文说明改动目的；若项目未开启免确认写入，将在本机桌面弹出含 Diff 预览的确认窗。",
      annotations: { readOnlyHint: false, destructiveHint: true },
      inputSchema: {
        file: z.string().min(1).describe("目标文件绝对路径"),
        oldString: z.string().min(1).describe("要被替换的原始片段（须与文件内容精确一致且唯一匹配）"),
        newString: z.string().describe("替换后的文本"),
        replaceAll: z.boolean().optional().describe("是否替换所有匹配，默认 false（要求唯一匹配）"),
        expectedSha256: z.string().optional().describe("可选：来自 read_file 的 sha256 版本校验"),
      },
    },
    async ({ file, oldString, newString, replaceAll, expectedSha256 }, extra) =>
      executeWriteTool("edit_file", file, extra.signal, (canonicalFile) =>
        prepareEditOperation(canonicalFile, { oldString, newString, replaceAll, expectedSha256 })
      )
  );

  // 9. run_command
  server.registerTool(
    "run_command",
    {
      title: "在本机执行受控命令",
      description:
        "在指定本地工作目录执行一条命令。每次执行都必须经过本机桌面弹窗人工确认，不提供永久免确认。超长输出保留尾部，完整日志在磁盘上限内保存，可用 read_file 分页读取返回的日志路径。",
      annotations: { readOnlyHint: false, destructiveHint: true },
      inputSchema: {
        cwd: z.string().min(1).describe("命令执行的工作目录绝对路径"),
        command: z.string().min(1).describe("要执行的完整命令文本"),
        timeoutSeconds: z
          .number()
          .int()
          .min(COMMAND_TIMEOUT_MIN_SECONDS)
          .max(COMMAND_TIMEOUT_MAX_SECONDS)
          .optional()
          .describe(`命令超时秒数，默认 ${COMMAND_TIMEOUT_DEFAULT_SECONDS}`),
      },
    },
    async ({ cwd, command, timeoutSeconds }, extra) => {
      const canonicalCwd = resolveCanonicalPath(cwd);
      const redline = deps.projectStore.checkCombinedRedline(canonicalCwd);
      if (redline.blocked) {
        recordAndEmit({
          tool: "run_command",
          operationType: "command",
          target: canonicalCwd,
          status: "blocked",
          approvalSource: redlineSource(redline.origin),
          waitMs: 0,
          summary: redline.reason ?? "工作目录命中敏感红线",
          decision: { verdict: "denied" },
        });
        return jsonTextResult({ status: "blocked", cwd: canonicalCwd, reason: redline.reason }, true);
      }
      if (!fs.existsSync(canonicalCwd) || !fs.statSync(canonicalCwd).isDirectory()) {
        return jsonTextResult({ status: "not_found", cwd: canonicalCwd, reason: "工作目录不存在" }, true);
      }

      const matchedProject = deps.projectStore.findProjectForPath(canonicalCwd);
      const commandDenial = deps.projectStore.getProjectPermissionDenial(canonicalCwd, "command");
      if (commandDenial) {
        recordAndEmit({
          tool: "run_command",
          operationType: "command",
          target: canonicalCwd,
          projectName: matchedProject?.name,
          status: "blocked",
          approvalSource: "project_policy",
          waitMs: 0,
          summary: commandDenial,
          decision: { verdict: "denied" },
        });
        return jsonTextResult({ status: "blocked", cwd: canonicalCwd, reason: commandDenial }, true);
      }

      const commandT = createTranslator(resolvedAskLocale());
      const answered = await askForApproval({
        operationType: "command",
        title: commandT("ask.command.title"),
        actionLabel: commandT("ask.command.actionLabel"),
        targetPath: canonicalCwd,
        projectName: matchedProject?.name,
        commandPreview: command,
        detail: commandT("ask.command.detail"),
        timeoutSeconds: deps.getApprovalTimeoutSeconds?.() ?? 15,
        allowForever: false,
        allowWrite30m: false,
        toolName: "run_command",
        targetScope: matchedProject
          ? commandT("ask.command.scope.project", { cwd: canonicalCwd, name: matchedProject.name })
          : commandT("ask.command.scope.plain", { cwd: canonicalCwd }),
        askReason: matchedProject
          ? commandT("ask.command.reason.project", { name: matchedProject.name })
          : commandT("ask.command.reason.plain"),
        pairingTag: pairingTag(),
      });
      const { decision, prompt, waitMs } = answered;

      if (decision !== "allow_once") {
        recordAndEmit({
          tool: "run_command",
          operationType: "command",
          target: describeCommandTarget(canonicalCwd, command),
          projectName: matchedProject?.name,
          status: "denied",
          approvalSource: decision,
          waitMs,
          summary: describePromptRefusalSummary(decision, "command", resolvedAskLocale()),
          decision: { verdict: "denied", prompt },
        });
        return jsonTextResult({
          status: "denied",
          reason: decision,
          waitMs,
          cwd: canonicalCwd,
          command,
        });
      }

      const execResult = await executeShellCommandSafe(
        canonicalCwd, command, timeoutSeconds ?? COMMAND_TIMEOUT_DEFAULT_SECONDS, extra.signal, deps.projectStore
      );
      if (matchedProject) deps.projectStore.touchProject(matchedProject.id);
      // Allowed is not the same as done: the verdict stands whatever the process returned.
      const endNote = execResult.timedOut
        ? "（超时后被终止）"
        : execResult.aborted
          ? "（连接中断后被终止）"
          : "";
      recordAndEmit({
        tool: "run_command",
        operationType: "command",
        target: describeCommandTarget(canonicalCwd, command),
        projectName: matchedProject?.name,
        status: "allowed",
        approvalSource: "allow_once",
        waitMs,
        summary: `exit=${execResult.exitCode ?? "null"} (${execResult.durationMs}ms)${endNote}`,
        decision: { verdict: "allowed", effect: { kind: "single" }, prompt },
        ...executionOfCommand(execResult),
      });
      return jsonTextResult({
        status: "ok",
        approval: "allow_once",
        waitMs,
        ...execResult,
      });
    }
  );

  // 10. list_skills
  server.registerTool(
    "list_skills",
    {
      title: "列出已启用的本地技能",
      description:
        "列出桌面中枢「技能库」中「已开启」且「允许模型主动调用」的本地技能（新发现的技能默认为停用；标记为 disable-model-invocation: true 或在桌面端设为「仅手动调用」的技能不会进入本列表与上下文，需用户显式给出名称后用 read_skill 读取）。可选按项目名称/ID/路径限定可见范围，或按关键词过滤。返回技能名称、标识、本地目录与真实路径、描述与附属文件相对路径清单；需要完整说明时请调用 read_skill。" +
        buildGlobalAutoSkillSummary(deps.skillStore),
      annotations: { readOnlyHint: true },
      inputSchema: {
        project: z
          .string()
          .optional()
          .describe("可选：已登记项目的名称、项目 ID 或本地目录路径，用于限定项目级技能范围"),
        query: z.string().optional().describe("可选：按技能名称、标识或描述关键词过滤"),
      },
    },
    async ({ project: projectQuery, query }) => {
      const resolved = resolveProjectContext(projectQuery);
      if (!resolved.ok) return resolved.response;
      const project = resolved.project;
      const matched = deps.skillStore.listDiscoverableSkills({ project, query });
      const skills = matched.map((skill) => ({
        name: skill.name,
        dirName: skill.dirName,
        key: skill.key,
        description: skill.description,
        scope: skill.scope,
        projectName: skill.projectName,
        rootDir: skill.rootDir,
        path: skill.path,
        realPath: skill.realPath,
        filePath: skill.filePath,
        isSymlinkOrJunction: skill.isSymlinkOrJunction,
        attachments: skill.attachments,
      }));
      recordAndEmit({
        tool: "list_skills",
        operationType: "skill",
        target: project ? `project:${project.name}` : "(all-enabled)",
        projectName: project?.name,
        status: "allowed",
        approvalSource: "skill_whitelist",
        waitMs: 0,
        summary: `列出 ${skills.length} 个已启用技能${query?.trim() ? `（关键词：${query.trim()}）` : ""}`,
        decision: { verdict: "allowed", effect: { kind: "exempt" } },
      });
      return jsonTextResult({
        status: "ok",
        approval: "skill_whitelist",
        project: project ? { id: project.id, name: project.name, rootPath: project.rootPath } : undefined,
        count: skills.length,
        skills,
      });
    }
  );

  // 11. read_skill
  server.registerTool(
    "read_skill",
    {
      title: "读取本地技能说明或附属文件",
      description:
        "按需读取桌面「技能库」中「已开启」的本地技能正文（SKILL.md）或技能目录内的附属参考文件（包括允许模型主动调用与仅手动调用两类已开启技能，均免弹窗）；「已停用」技能、路径逃逸（../）、外跳软链与敏感红线文件会被拒绝。传入 project 时优先命中该项目已开启的同名项目级技能，否则命中全局技能。" +
        buildGlobalAutoSkillSummary(deps.skillStore),
      annotations: { readOnlyHint: true },
      inputSchema: {
        name: z
          .string()
          .min(1)
          .describe("技能名称或 load_project_context / list_skills 返回的技能 key"),
        project: z
          .string()
          .optional()
          .describe("可选：已登记项目的名称、ID 或本地目录路径，用于优先匹配项目级同名技能"),
        relativePath: z
          .string()
          .optional()
          .describe("可选：技能目录内的附属文件相对路径（如 references/guide.md），默认读取 SKILL.md"),
        startLine: z.number().int().min(1).optional().describe("起始行号（从 1 开始）"),
        endLine: z.number().int().min(1).optional().describe("结束行号（单次最多 400 行）"),
        startColumn: z.number().int().min(1).optional().describe("超长单行续读时的起始字符位置（从 1 开始）"),
      },
    },
    async ({ name, project: projectQuery, relativePath, startLine, endLine, startColumn }) => {
      const resolved = resolveProjectContext(projectQuery);
      if (!resolved.ok) return resolved.response;
      const project = resolved.project;

      try {
        const result = deps.skillStore.readSkillContent(name, {
          project,
          relativePath,
          startLine,
          endLine,
          startColumn,
        });
        if (project) deps.projectStore.touchProject(project.id);
        const isMainFile = result.relativePath.toLowerCase() === "skill.md";
        const approvalSource = result.skill.modelInvocable ? "skill_whitelist" : "skill_manual";
        recordAndEmit({
          tool: "read_skill",
          operationType: "skill",
          target: isMainFile ? result.skill.key : `${result.skill.key}:${result.relativePath}`,
          projectName: project?.name ?? result.skill.projectName,
          status: "allowed",
          approvalSource,
          waitMs: 0,
          summary: `读取技能「${result.skill.name}」（${result.skill.modelInvocable ? "允许主动调用" : "仅手动调用"}）${isMainFile ? "正文" : result.relativePath} 第 ${result.startLine}-${result.endLine}/${result.totalLines} 行`,
          // Being enabled is what lets a skill be read without a popup, until it is switched off.
          decision: { verdict: "allowed", effect: { kind: "standing", subject: result.skill.key } },
        });
        return jsonTextResult({
          status: "ok",
          approval: approvalSource,
          modelInvocable: result.skill.modelInvocable,
          skill: {
            key: result.skill.key,
            name: result.skill.name,
            dirName: result.skill.dirName,
            scope: result.skill.scope,
            projectName: result.skill.projectName,
            rootDir: result.skill.rootDir,
            path: result.skill.path,
            realPath: result.skill.realPath,
            filePath: result.skill.filePath,
            isSymlinkOrJunction: result.skill.isSymlinkOrJunction,
            enabled: result.skill.enabled,
            modelInvocable: result.skill.modelInvocable,
            disableModelInvocation: result.skill.disableModelInvocation,
          },
          relativePath: result.relativePath,
          sizeBytes: result.sizeBytes,
          sha256: result.sha256,
          totalLines: result.totalLines,
          startLine: result.startLine,
          endLine: result.endLine,
          truncated: result.truncated,
          truncatedReason: result.truncatedReason,
          nextPage: result.nextPage,
          content: result.content,
        });
      } catch (err) {
        const isBlocked = err instanceof SkillBlockedError;
        const isMissing = err instanceof SkillNotFoundError;
        const skillRecord = {
          tool: "read_skill",
          operationType: "skill" as const,
          target: project ? `${project.name} > ${name}` : name,
          projectName: project?.name,
          waitMs: 0,
          summary: (err as Error).message,
        };
        if (isBlocked) {
          recordAndEmit({
            ...skillRecord,
            status: "blocked",
            approvalSource: err.code === "disabled" ? "skill_disabled" : "redline",
            decision: { verdict: "denied" },
          });
        } else if (isMissing) {
          // No such skill to let through: nothing was decided and nothing was read.
          recordAndEmit({ ...skillRecord, status: "error", approvalSource: NOT_DECIDED, execution: "not_run" });
        } else {
          // The skill was enabled; reading its file is what failed.
          recordAndEmit({
            ...skillRecord,
            status: "error",
            approvalSource: "skill_whitelist",
            decision: { verdict: "allowed", effect: { kind: "exempt" } },
            execution: "failed",
          });
        }
        return jsonTextResult(
          {
            status: isBlocked ? "blocked" : isMissing ? "not_found" : "error",
            skill: name,
            reason: skillRecord.summary,
          },
          true
        );
      }
    }
  );

  const resolveFlatEntries = (mcpBridge: McpBridgeManager): FlatBridgedToolEntry[] =>
    mcpBridge.collectFlatTools(HUB_BUILTIN_TOOL_NAMES);

  /** What list_bridged_tools answers with: the enabled services and their tools, none of them called. */
  const listBridgedTools = (
    project: ProjectRecord | undefined,
    serverQuery: string | undefined
  ): { status: string; count: number; servers: unknown[]; hint?: string } => {
    const mcpBridge = deps.mcpBridge;
    if (!mcpBridge) {
      return { status: "ok", count: 0, servers: [], hint: "当前中枢未挂载 MCP 桥接管理器。" };
    }
    const snapshot = mcpBridge.getSnapshot();
    const enabledServers = snapshot.servers.filter((item) => item.enabled && visibleInProject(item.scope, project));
    const flatEntries = resolveFlatEntries(mcpBridge);
    const flatNameByTool = new Map(
      flatEntries.map((entry) => [`${entry.serverId}\0${entry.tool.name}`, entry.flatName])
    );

    const trimmed = serverQuery?.trim();
    const matchesQuery = (item: (typeof enabledServers)[number]) =>
      item.id === trimmed || item.name.toLowerCase() === trimmed!.toLowerCase();
    if (trimmed && !enabledServers.some(matchesQuery)) {
      return {
        status: "ok",
        count: 0,
        servers: [],
        hint: `未找到名为「${trimmed}」的已启用桥接服务（未启用或不存在的服务不会在此列出）。可先不传 server 参数查看全部已启用桥接服务。`,
      };
    }

    const targetServers = trimmed ? enabledServers.filter(matchesQuery) : enabledServers;
    if (targetServers.length === 0) {
      return {
        status: "ok",
        count: 0,
        servers: [],
        hint: "当前没有已启用的桥接 MCP 服务。可在桌面中枢「MCP 桥接」页添加并开启服务后重试。",
      };
    }

    const servers = targetServers.map((item) => ({
      serverId: item.id,
      serverName: item.name,
      transport: item.transport,
      status: item.status,
      statusLabel: BRIDGE_STATUS_LABEL[item.status] ?? item.status,
      exposeFlat: item.scope?.kind !== "project" && item.exposeFlat,
      approvalPolicy: item.approvalPolicy,
      toolsCount: item.tools.length,
      lastError: item.status === "error" ? item.lastError : undefined,
      hint:
        item.status === "connected"
          ? undefined
          : item.status === "connecting"
            ? "服务正在连接中，可稍后重试。"
            : "服务尚未连接；调用 call_bridged_tool 时会自动尝试连接。",
      tools: item.tools.map((tool) => ({
        serverId: item.id,
        serverName: item.name,
        tool: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        effectiveReadOnly: tool.effectiveReadOnly,
        approvalPolicy: item.approvalPolicy,
        flatToolName: item.exposeFlat
          ? flatNameByTool.get(`${item.id}\0${tool.name}`)
          : undefined,
      })),
    }));

    return {
      status: "ok",
      count: servers.reduce((sum, item) => sum + item.tools.length, 0),
      servers,
    };
  };

  // 12. list_bridged_tools
  server.registerTool(
    "list_bridged_tools",
    {
      title: "列出已桥接的本地 MCP 工具",
      description:
        "查看桌面中枢「MCP 桥接」中已启用服务的连接状态与可用工具清单（含参数 JSON Schema、只读判定与审批策略）。可选传入 server 标识或名称过滤；查看后可使用 call_bridged_tool 按需调用。",
      annotations: { readOnlyHint: true },
      inputSchema: {
        projectContext: projectContextInput,
        server: z.string().optional().describe("可选：桥接服务 id 或服务名称，不传则列出当前范围已启用的服务"),
      },
    },
    async ({ server: serverQuery, projectContext }) => {
      const project = projectContext ? deps.projectStore.resolveBridgeContext(projectContext, owner) : undefined;
      if (projectContext && !project) return invalidContext();
      const listing = listBridgedTools(project, serverQuery);
      const trimmed = serverQuery?.trim();
      recordAndEmit({
        tool: "list_bridged_tools",
        operationType: "mcp_bridge",
        target: project
          ? `project:${project.name}`
          : trimmed
            ? `server:${trimmed}`
            : "(all-enabled)",
        projectName: project?.name,
        status: "allowed",
        approvalSource: "bridge_catalog",
        waitMs: 0,
        summary: `列出 ${listing.count} 个桥接工具`,
        // Listing reads the hub's own configuration; it neither touches the disk nor calls upstream.
        decision: { verdict: "allowed", effect: { kind: "exempt" } },
      });
      return jsonTextResult(listing);
    }
  );

  /** 13. call_bridged_tool */
  server.registerTool(
    "call_bridged_tool",
    {
      title: "调用已桥接的本地 MCP 工具",
      description:
        "按服务 id 与工具名调用桌面中枢「MCP 桥接」中已启用的下游 MCP 工具。调用前可先用 list_bridged_tools 查看参数 JSON Schema；审批策略由该桥接服务的桌面配置决定（只读自动放行或桌面弹窗确认）。",
      annotations: { readOnlyHint: false },
      inputSchema: {
        projectContext: projectContextInput,
        server: z.string().min(1).describe("桥接服务 id（list_bridged_tools 返回的 serverId）"),
        tool: z.string().min(1).describe("上游工具名称"),
        arguments: z.record(z.string(), z.unknown()).optional().describe("传给上游工具的参数对象，默认 {}"),
      },
    },
    async ({ server: serverId, tool: toolName, arguments: args, projectContext }, extra) => {
      return invokeBridgedToolInner(serverId, toolName, args ?? {}, `call_bridged_tool:${serverId}/${toolName}`, extra.signal, projectContext);
    }
  );

  // Every tools/call that reaches this server runs inside one audit scope, so a request leaves
  // exactly one activity record even when the SDK turns it away before a handler runs. Flat
  // bridged tools are composed onto tools/list and tools/call through the public low-level
  // setRequestHandler API, preserving raw upstream JSON Schema without Zod conversion.
  if (nativeCallTool) {
    const mcpBridge = deps.mcpBridge;
    const builtinListTools = nativeListTools;
    const builtinCallTool = nativeCallTool;
    lowLevel.setRequestHandler = originalSetRequestHandler;

    if (mcpBridge && builtinListTools) {
      originalSetRequestHandler(ListToolsRequestSchema, async (request, extra) => {
        const base = (await builtinListTools(request, extra)) as ListToolsResult;
        const flatEntries = resolveFlatEntries(mcpBridge);
        if (flatEntries.length === 0) return base;
        const flatTools = flatEntries.map((entry) => ({
          name: entry.flatName,
          title: entry.tool.title,
          description: entry.tool.description
            ? `[桥接:${entry.serverName}] ${entry.tool.description}`
            : `[桥接:${entry.serverName}] ${entry.tool.name}`,
          inputSchema: entry.tool.inputSchema as ListToolsResult["tools"][number]["inputSchema"],
          annotations: entry.tool.annotations,
        }));
        return { ...base, tools: [...base.tools, ...flatTools] } as ServerResult;
      });
    }

    originalSetRequestHandler(CallToolRequestSchema, (request, extra) =>
      runWithToolAudit(request.params.name, request.params.arguments, async () => {
        const requestedName = request.params.name;
        const flatMatch = mcpBridge
          ? mcpBridge.collectFlatTools(HUB_BUILTIN_TOOL_NAMES, true).find((entry) => entry.flatName === requestedName)
          : undefined;
        if (flatMatch) {
          return invokeBridgedToolInner(
            flatMatch.serverId,
            flatMatch.tool.name,
            request.params.arguments ?? {},
            requestedName,
            extra.signal
          );
        }
        return builtinCallTool(request, extra);
      })
    );
  }

  return server;
}

export function createMcpHttpHandler(
  makeServer: (req: Request) => McpServer,
  log?: (event: string, meta?: Record<string, unknown>) => void
) {
  return async (req: Request, res: Response): Promise<void> => {
    if (req.method === "GET" || req.method === "DELETE") {
      log?.("mcp.http.method_not_allowed", { method: req.method });
      res.status(405).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed. Use POST." },
        id: null,
      });
      return;
    }

    const server = makeServer(req);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on("close", () => {
      // A response that never completed means the caller went away mid-request.
      if (!res.writableEnded) {
        log?.("mcp.http.client_disconnected", { id: req.body?.id });
      }
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      log?.("mcp.http.error", { message: (err as Error).message });
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  };
}
