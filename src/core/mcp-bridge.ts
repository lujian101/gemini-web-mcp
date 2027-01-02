import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { DEFAULT_PORT, SERVICE_NAME, writeFileAtomic } from "../config.js";
import { translate } from "./i18n.js";
import {
  classifyDesktopControlTool, DESKTOP_CONTROL_PRESET, type DesktopControlConfig,
} from "./desktop-control-preset.js";
import {
  DesktopControl, DesktopControlBlock,
  type DesktopApproval, type DesktopCallOutcome, type DesktopOperation, type DesktopWindowInspector,
} from "./desktop-control.js";
import { guardDesktopWindow } from "./desktop-window-guard.js";

export const MASKED_SECRET_VALUE = "••••••••";
export const SECRET_KEY_PATTERN = /token|secret|key|pass|auth|cookie|credential/i;

const STDERR_TAIL_MAX_LINES = 30;
const STDERR_LINE_MAX_CHARS = 2000;
const ARGS_PREVIEW_MAX_CHARS = 1200;
const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 2_000;
const MAX_TIMEOUT_MS = 18_000;
const FLAT_TOOL_NAME_MAX_CHARS = 64;
const CLOSE_TIMEOUT_MS = 4_000;

export type McpBridgeTransport = "stdio" | "streamable-http" | "sse";
export type McpBridgeApprovalPolicy = "auto" | "read_auto_write_ask" | "ask";
export type McpBridgeConcurrencyMode = "serialized" | "parallel";
export type McpBridgeServerStatus = "stopped" | "connecting" | "connected" | "error";
export type McpBridgeScope = { kind: "global" } | { kind: "project"; root: string };

export interface McpBridgeServerConfig {
  id: string;
  name: string;
  transport: McpBridgeTransport;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** Values entered through the importer's secret prompt, including nonstandard names. */
  protectedFields?: string[];
  enabled: boolean;
  exposeFlat: boolean;
  approvalPolicy: McpBridgeApprovalPolicy;
  readOnlyTools: string[];
  disabledTools: string[];
  desktopControl?: DesktopControlConfig;
  concurrencyMode: McpBridgeConcurrencyMode;
  timeoutMs: number;
  scope?: McpBridgeScope;
  source?: string;
  createdAt: number;
  updatedAt: number;
}

export type McpBridgeServerInput = Omit<
  McpBridgeServerConfig,
  "createdAt" | "updatedAt" | "enabled" | "exposeFlat" | "approvalPolicy" | "readOnlyTools" | "disabledTools" | "concurrencyMode" | "timeoutMs"
> & {
  enabled?: boolean;
  exposeFlat?: boolean;
  approvalPolicy?: McpBridgeApprovalPolicy;
  readOnlyTools?: string[];
  disabledTools?: string[];
  concurrencyMode?: McpBridgeConcurrencyMode;
  timeoutMs?: number;
};

export type McpBridgeServerPatch = Partial<Omit<McpBridgeServerConfig, "id" | "createdAt" | "updatedAt">>;

export interface McpBridgedToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpBridgedToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpBridgedToolAnnotations;
  readOnlyHint: boolean;
  effectiveReadOnly: boolean;
}

export interface McpBridgeServerView extends McpBridgeServerConfig {
  status: McpBridgeServerStatus;
  lastError?: string;
  stderrTail: string[];
  tools: McpBridgedToolInfo[];
  maskedEnvKeys: string[];
  maskedHeaderKeys: string[];
  pid?: number | null;
  connectedAt?: number;
}

export interface McpBridgeSessionGrant {
  serverId: string;
  toolName: string;
}

/** 桥接会话放行明细：按服务、工具、配对（及可选项目作用域）逐条列出。 */
export interface McpBridgeSessionGrantDetail {
  serverId: string;
  serverName: string;
  toolName: string;
  /** 收回此条放行时使用的精确所有者键。 */
  ownerKey: string;
  pairingId: string;
  /** 在某个项目上下文内获得放行时记录项目标识，否则为全局作用域。 */
  projectId?: string;
}

export interface McpBridgeSnapshot {
  servers: McpBridgeServerView[];
  connectedCount: number;
  enabledCount: number;
  totalToolsCount: number;
  sessionGrantsCount: number;
  sessionGrants: McpBridgeSessionGrant[];
  sessionGrantDetails: McpBridgeSessionGrantDetail[];
}

/**
 * 项目上下文内的桥接放行以 JSON.stringify([pairingId, projectId]) 作为所有者键。
 * 拆开供界面分别显示配对与项目作用域，普通全局放行则直接是配对标识。
 */
export function parseBridgeGrantOwnerKey(ownerKey: string): {
  pairingId: string;
  projectId?: string;
} {
  if (ownerKey.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(ownerKey);
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[0] === "string" &&
        typeof parsed[1] === "string"
      ) {
        return { pairingId: parsed[0], projectId: parsed[1] };
      }
    } catch {
      // Not a structured owner key; treat the raw string as the pairing identity.
    }
  }
  return { pairingId: ownerKey };
}

export interface McpBridgeManagerOptions {
  desktopWindowInspector?: DesktopWindowInspector;
  desktopControlNow?: () => number;
  stateDir: string;
  discoveryHomeDir?: string;
  discoveryAppDataDir?: string;
  selfPort?: number;
  log?: (event: string, meta?: Record<string, unknown>) => void;
}

export interface McpBridgeTestResult {
  ok: boolean;
  status: McpBridgeServerStatus;
  toolsCount: number;
  error?: string;
  stderrTail?: string[];
  latencyMs: number;
}

export interface ParsedMcpBridgeServer {
  config: McpBridgeServerConfig;
  alreadyImported: boolean;
}

export interface DiscoveredMcpBridgeServer extends ParsedMcpBridgeServer {
  source: string;
  sourcePath: string;
  scope: McpBridgeScope;
}

export interface McpBridgeDiscoveryWarning {
  source: string;
  filePath: string;
  reason: string;
}

export interface McpBridgeDiscoveryResult {
  servers: DiscoveredMcpBridgeServer[];
  warnings: McpBridgeDiscoveryWarning[];
  filteredSelfCount: number;
}

export interface McpBridgeImportResult {
  imported: McpBridgeServerConfig[];
  skipped: Array<{ name: string; reason: string }>;
}

export interface FlatBridgedToolEntry {
  flatName: string;
  serverId: string;
  serverName: string;
  tool: McpBridgedToolInfo;
}

export class McpBridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class McpBridgeNotFoundError extends McpBridgeError {}
export class McpBridgeDisabledError extends McpBridgeError {}
export class McpBridgeToolDisabledError extends McpBridgeDisabledError {}
export class McpBridgeDesktopControlUnavailableError extends McpBridgeDisabledError {}
export class McpBridgeBusyError extends McpBridgeError {}
export class McpBridgeTimeoutError extends McpBridgeError {}

interface PersistedMcpBridgeState {
  version: 1;
  servers: McpBridgeServerConfig[];
}

interface BridgeRuntime {
  status: McpBridgeServerStatus;
  client?: Client;
  transport?: Transport;
  stdioTransport?: StdioClientTransport;
  tools: McpBridgedToolInfo[];
  lastError?: string;
  stderrTail: string[];
  connectPromise?: Promise<void>;
  intentionalClose: boolean;
  generation: number;
  approvalRevision: symbol;
  queue: Promise<void>;
  connectedAt?: number;
}

interface UpstreamToolLike {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: McpBridgedToolAnnotations;
}

function createRuntime(): BridgeRuntime {
  return {
    status: "stopped",
    tools: [],
    stderrTail: [],
    intentionalClose: false,
    generation: 0,
    approvalRevision: Symbol(),
    queue: Promise.resolve(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
    else if (typeof entry === "number" || typeof entry === "boolean") out[key] = String(entry);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeMcpBridgeId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 48)
    .replace(/[-_]+$/g, "");
  return slug || "server";
}

export function allocateServerId(base: string, taken: ReadonlySet<string>): string {
  const normalized = normalizeMcpBridgeId(base);
  if (!taken.has(normalized)) return normalized;
  for (let index = 2; index < 10_000; index++) {
    const suffix = `-${index}`;
    const candidate = `${normalized.slice(0, 48 - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${normalized.slice(0, 36)}-${Date.now().toString(36)}`;
}

export function clampMcpBridgeTimeout(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(value)));
}

export function validateMcpBridgeHttpUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的桥接服务地址：${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("桥接服务地址仅允许 http:// 或 https:// 协议");
  }
  return parsed.toString();
}

function normalizeTransport(raw: unknown, hasUrl: boolean): McpBridgeTransport {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "sse") return "sse";
  if (value === "streamable-http" || value === "streamablehttp" || value === "http" || value === "remote") {
    return "streamable-http";
  }
  if (value === "stdio" || value === "local") return "stdio";
  return hasUrl ? "streamable-http" : "stdio";
}

function normalizeApprovalPolicy(value: unknown): McpBridgeApprovalPolicy {
  if (value === "auto" || value === "ask" || value === "read_auto_write_ask") return value;
  return "read_auto_write_ask";
}

function normalizeConcurrencyMode(value: unknown, transport: McpBridgeTransport): McpBridgeConcurrencyMode {
  if (value === "serialized" || value === "parallel") return value;
  return transport === "stdio" ? "serialized" : "parallel";
}

function normalizeStringList(value: unknown): string[] {
  const items = stringArray(value) ?? [];
  return [...new Set(items.map((item) => item.trim()).filter(Boolean))];
}

export function normalizeScopeRoot(root: string): string {
  const resolved = path.resolve(root.trim());
  const parsedRoot = path.parse(resolved).root;
  if (resolved === parsedRoot) return resolved;
  return resolved.replace(/[\\/]+$/, "");
}

export function normalizeMcpBridgeScope(raw: unknown): McpBridgeScope | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.kind === "global") return { kind: "global" };
  if (raw.kind === "project" && typeof raw.root === "string" && raw.root.trim()) {
    return { kind: "project", root: normalizeScopeRoot(raw.root) };
  }
  return undefined;
}

export function getScopeGroupKey(scope?: McpBridgeScope): string {
  if (!scope || scope.kind === "global") return "global";
  const normalized = normalizeScopeRoot(scope.root);
  return `project:${process.platform === "win32" ? normalized.toLowerCase() : normalized}`;
}

export function resolveEffectiveBridgeCwd(
  config: Pick<McpBridgeServerConfig, "cwd" | "scope">
): string | undefined {
  if (config.cwd && config.cwd.trim()) return config.cwd.trim();
  if (config.scope?.kind === "project" && config.scope.root.trim()) {
    return normalizeScopeRoot(config.scope.root);
  }
  return undefined;
}

function normalizeFsPathKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Normalize raw user or imported JSON into a validated server config.
 * Imported configs default to disabled unless explicitly enabled.
 */
export function normalizeMcpBridgeServerConfig(
  input: Record<string, unknown>,
  options: { id?: string; now?: number; forceDisabled?: boolean } = {}
): McpBridgeServerConfig {
  const now = options.now ?? Date.now();
  const rawCommand = input.command;
  let command: string | undefined;
  let commandArgsPrefix: string[] = [];
  if (typeof rawCommand === "string" && rawCommand.trim()) {
    command = rawCommand.trim();
  } else if (Array.isArray(rawCommand)) {
    const parts = stringArray(rawCommand) ?? [];
    if (parts.length > 0 && parts[0].trim()) {
      command = parts[0].trim();
      commandArgsPrefix = parts.slice(1);
    }
  }

  const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
  const transport = normalizeTransport(input.transport ?? input.type, Boolean(rawUrl));
  const explicitArgs = stringArray(input.args) ?? [];
  const env = stringRecord(input.env ?? input.environment);
  const headers = stringRecord(input.headers);
  const readOnlyTools = normalizeStringList(input.readOnlyTools);
  const managed = input.desktopControl !== undefined;
  const minutes = isRecord(input.desktopControl) ? input.desktopControl.defaultMinutes : undefined;
  const desktopControl = managed ? {
    defaultMinutes: typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 1 && minutes <= 30
      ? minutes : DESKTOP_CONTROL_PRESET.defaultMinutes,
  } : undefined;
  const disabledTools = normalizeStringList(input.disabledTools);
  if (desktopControl) {
    // Keep the preset spelling for the mandatory entries and coalesce case variants.
    const mandatory = new Map<string, string>(DESKTOP_CONTROL_PRESET.disabledTools.map(name => [name.toLowerCase(), name]));
    const unique = new Map<string, string>();
    for (const tool of [...disabledTools, ...DESKTOP_CONTROL_PRESET.disabledTools]) {
      const key = tool.toLowerCase();
      unique.set(key, mandatory.get(key) ?? unique.get(key) ?? tool);
    }
    disabledTools.splice(0, disabledTools.length, ...unique.values());
  }
  const scope = normalizeMcpBridgeScope(input.scope);
  if (input.scope !== undefined && !scope) {
    throw new McpBridgeError("服务归属无效，请明确选择全局或项目目录");
  }
  const name =
    (typeof input.name === "string" && input.name.trim()) ||
    options.id ||
    (typeof input.id === "string" && input.id.trim()) ||
    command ||
    rawUrl ||
    "未命名桥接服务";
  const id = normalizeMcpBridgeId(options.id ?? (typeof input.id === "string" ? input.id : name));
  const createdAt = typeof input.createdAt === "number" && Number.isFinite(input.createdAt) ? input.createdAt : now;
  const updatedAt = typeof input.updatedAt === "number" && Number.isFinite(input.updatedAt) ? input.updatedAt : now;

  const base: McpBridgeServerConfig = {
    id,
    name: name.slice(0, 120),
    transport,
    enabled: options.forceDisabled ? false : input.enabled === true,
    exposeFlat: input.exposeFlat === true,
    ...(Array.isArray(input.protectedFields) ? { protectedFields: normalizeStringList(input.protectedFields) } : {}),
    approvalPolicy: desktopControl ? "ask" : normalizeApprovalPolicy(input.approvalPolicy),
    readOnlyTools,
    disabledTools,
    ...(desktopControl ? { desktopControl } : {}),
    concurrencyMode: desktopControl ? "serialized" : normalizeConcurrencyMode(input.concurrencyMode, transport),
    timeoutMs: clampMcpBridgeTimeout(input.timeoutMs),
    ...(scope?.kind === "project" ? { scope } : {}),
    source: typeof input.source === "string" && input.source.trim() ? input.source.trim() : undefined,
    createdAt,
    updatedAt,
  };

  if (transport === "stdio") {
    if (!command) {
      throw new Error(`桥接服务「${name}」缺少 stdio 启动命令 command`);
    }
    const args = [...commandArgsPrefix, ...explicitArgs];
    return {
      ...base,
      command,
      args: args.length > 0 ? args : undefined,
      cwd: typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : undefined,
      env,
    };
  }

  if (!rawUrl) {
    throw new Error(`桥接服务「${name}」缺少 ${transport} 服务地址 url`);
  }
  return {
    ...base,
    url: validateMcpBridgeHttpUrl(rawUrl),
    headers,
  };
}

export function isSensitiveBridgeKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

function maskSecretRecord(
  record?: Record<string, string>,
  protectedFields?: string[],
  prefix?: "env" | "headers"
): { masked?: Record<string, string>; maskedKeys: string[] } {
  if (!record) return { maskedKeys: [] };
  const masked: Record<string, string> = {};
  const maskedKeys: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (isSensitiveBridgeKey(key) || protectedFields?.includes(`${prefix}.${key}`)) {
      masked[key] = MASKED_SECRET_VALUE;
      maskedKeys.push(key);
    } else {
      masked[key] = value;
    }
  }
  return { masked, maskedKeys };
}

/**
 * Merge an edited secret map from the UI: masked placeholders keep the stored secret,
 * omitted keys are removed, and new non-placeholder values replace old secrets.
 */
export function mergeSecretRecordUpdate(
  existing: Record<string, string> | undefined,
  incoming: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (incoming === undefined) return existing;
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (typeof value !== "string") continue;
    if (value === MASKED_SECRET_VALUE) {
      if (existing && Object.prototype.hasOwnProperty.call(existing, key)) {
        next[key] = existing[key];
      }
      continue;
    }
    next[key] = value;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function maskSensitiveArguments(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => maskSensitiveArguments(item));
  }
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = isSensitiveBridgeKey(key) ? MASKED_SECRET_VALUE : maskSensitiveArguments(entry);
  }
  return out;
}

export function buildMaskedArgsPreview(args: Record<string, unknown> | undefined): string {
  if (!args || Object.keys(args).length === 0) return "{}";
  let text: string;
  try {
    text = JSON.stringify(maskSensitiveArguments(args), null, 2);
  } catch {
    text = String(args);
  }
  if (text.length > ARGS_PREVIEW_MAX_CHARS) {
    return `${text.slice(0, ARGS_PREVIEW_MAX_CHARS)} …（参数预览已截断，共 ${text.length} 字符）`;
  }
  return text;
}

function buildStdioEnvironment(extra?: Record<string, string>): Record<string, string> {
  const merged: Record<string, string> = { ...getDefaultEnvironment() };
  if (process.platform === "win32") {
    for (const key of ["COMSPEC", "ComSpec", "PATHEXT", "Pathext", "TMP", "TMPDIR", "SystemRoot", "SYSTEMROOT"]) {
      const value = process.env[key];
      if (value !== undefined && merged[key] === undefined) {
        merged[key] = value;
      }
    }
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (typeof value === "string") merged[key] = value;
    }
  }
  return merged;
}

function isBridgeToolDisabled(config: McpBridgeServerConfig, name: string): boolean {
  return config.desktopControl
    ? classifyDesktopControlTool(name, config.disabledTools) === "disabled"
    : config.disabledTools.includes(name);
}

function applyToolPolicy(config: McpBridgeServerConfig, tool: McpBridgedToolInfo): McpBridgedToolInfo {
  const effectiveReadOnly = config.desktopControl
    ? classifyDesktopControlTool(tool.name, config.disabledTools) === "observation"
    : config.readOnlyTools.includes(tool.name) || (tool.readOnlyHint && tool.annotations?.destructiveHint !== true);
  return {
    ...tool,
    effectiveReadOnly,
    ...(config.desktopControl ? { annotations: { ...tool.annotations, readOnlyHint: effectiveReadOnly } } : {}),
  };
}

function normalizeBridgedTool(tool: UpstreamToolLike): McpBridgedToolInfo {
  const annotations = tool.annotations
    ? {
        title: tool.annotations.title,
        readOnlyHint: tool.annotations.readOnlyHint,
        destructiveHint: tool.annotations.destructiveHint,
        idempotentHint: tool.annotations.idempotentHint,
        openWorldHint: tool.annotations.openWorldHint,
      }
    : undefined;
  const readOnlyHint = annotations?.readOnlyHint === true;
  const schema =
    tool.inputSchema && typeof tool.inputSchema === "object"
      ? { type: "object", ...tool.inputSchema }
      : { type: "object" };
  return {
    name: tool.name,
    title: tool.title ?? annotations?.title,
    description: tool.description,
    inputSchema: schema,
    annotations,
    readOnlyHint,
    effectiveReadOnly: readOnlyHint && annotations?.destructiveHint !== true,
  };
}

function appendStderrLines(runtime: BridgeRuntime, chunk: string): void {
  const lines = chunk.replace(/\r\n/g, "\n").split("\n");
  for (const line of lines) {
    if (!line) continue;
    runtime.stderrTail.push(line.slice(0, STDERR_LINE_MAX_CHARS));
  }
  if (runtime.stderrTail.length > STDERR_TAIL_MAX_LINES) {
    runtime.stderrTail.splice(0, runtime.stderrTail.length - STDERR_TAIL_MAX_LINES);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined as T), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined as T);
      }
    );
  });
}

export function connectionSignature(config: McpBridgeServerConfig): string {
  const configEntries = (record?: Record<string, string>, foldKeys = false) =>
    Object.entries(record ?? {})
      .map(([key, value]) => [foldKeys ? key.toLowerCase() : key, value])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  let connection: unknown[];
  if (config.transport === "stdio") {
    const effectiveCwd = resolveEffectiveBridgeCwd(config);
    const command = config.command ?? "";
    connection = [config.transport, process.platform === "win32" ? command.toLowerCase() : command,
      config.args ?? [], effectiveCwd ? normalizeFsPathKey(effectiveCwd) : "", configEntries(config.env)];
  } else {
    connection = [config.transport, config.url, configEntries(config.headers, true)];
  }
  return createHash("sha256").update(JSON.stringify(connection)).digest("hex");
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

/**
 * Detect entries that point back to this hub's own /mcp endpoint to prevent recursive bridge loops.
 */
export function isSelfLoopbackBridgeConfig(config: McpBridgeServerConfig, selfPort?: number): boolean {
  const label = `${config.id} ${config.name}`.toLowerCase();
  if (label.includes(SERVICE_NAME)) return true;
  if (!config.url) return false;
  try {
    const parsed = new URL(config.url);
    if (!isLoopbackHostname(parsed.hostname)) return false;
    if (!parsed.pathname.replace(/\/+$/, "").endsWith("/mcp")) return false;
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    const envPort = process.env.PORT ? Number(process.env.PORT) : NaN;
    return (
      port === DEFAULT_PORT ||
      (selfPort !== undefined && selfPort > 0 && port === selfPort) ||
      (Number.isFinite(envPort) && envPort > 0 && port === envPort)
    );
  } catch {
    return false;
  }
}

function extractServerMap(
  parsed: unknown,
  allowFlatRoot = true
): { map: Record<string, unknown>; sourceHint?: string } {
  if (!isRecord(parsed)) {
    throw new Error("JSON 根节点必须是对象");
  }
  if (isRecord(parsed.mcpServers)) {
    return { map: parsed.mcpServers, sourceHint: "mcpServers" };
  }
  if (isRecord(parsed.mcp)) {
    if (isRecord(parsed.mcp.servers)) {
      return { map: parsed.mcp.servers, sourceHint: "ZCode" };
    }
    return { map: parsed.mcp, sourceHint: "OpenCode" };
  }
  if (isRecord(parsed.servers)) {
    return { map: parsed.servers, sourceHint: "VS Code" };
  }
  if (!allowFlatRoot) {
    return { map: {} };
  }
  if (
    typeof parsed.command === "string" ||
    Array.isArray(parsed.command) ||
    typeof parsed.url === "string"
  ) {
    const inferredId =
      (typeof parsed.id === "string" && parsed.id.trim()) ||
      (typeof parsed.name === "string" && parsed.name.trim()) ||
      "imported-server";
    return { map: { [inferredId]: parsed }, sourceHint: "JSON" };
  }
  return { map: parsed };
}

function buildParsedServersFromMap(
  map: Record<string, unknown>,
  options: {
    existingServers?: readonly McpBridgeServerConfig[];
    source?: string;
    sourceHint?: string;
    selfPort?: number;
    scope?: McpBridgeScope;
  }
): { servers: ParsedMcpBridgeServer[]; warnings: string[]; filteredSelfCount: number } {
  const existing = options.existingServers ?? [];
  const existingSignatures = new Set(existing.map((item) => connectionSignature(item)));
  const warnings: string[] = [];
  const servers: ParsedMcpBridgeServer[] = [];
  const takenIds = new Set<string>();
  let filteredSelfCount = 0;

  for (const [rawId, rawEntry] of Object.entries(map)) {
    if (!isRecord(rawEntry)) {
      warnings.push(`已跳过「${rawId}」：配置项不是对象`);
      continue;
    }
    if (rawEntry.disabled === true || rawEntry.enabled === false) {
      continue;
    }
    const unsupportedReferences = ["bearer_token_env_var", "env_http_headers", "env_vars"]
      .filter((key) => Object.prototype.hasOwnProperty.call(rawEntry, key));
    if (unsupportedReferences.length > 0) {
      warnings.push(`已跳过「${rawId}」：不支持环境变量引用 ${unsupportedReferences.join(", ")}，请配置实际连接所需的值`);
      continue;
    }
    let config: McpBridgeServerConfig;
    try {
      config = normalizeMcpBridgeServerConfig(
        { ...rawEntry, ...(options.scope ? { scope: options.scope } : {}), source: options.source ?? options.sourceHint },
        { id: allocateServerId(rawId, takenIds), forceDisabled: true }
      );
    } catch {
      warnings.push(`已跳过「${rawId}」：连接配置无效，请检查启动命令或 HTTP 地址`);
      continue;
    }
    if (isSelfLoopbackBridgeConfig(config, options.selfPort)) {
      filteredSelfCount += 1;
      warnings.push(`已过滤指向本机 ${SERVICE_NAME} 自身的回环条目「${rawId}」，防止桥接死循环`);
      continue;
    }
    const signature = connectionSignature(config);
    const alreadyImported = existingSignatures.has(signature);
    existingSignatures.add(signature);
    takenIds.add(config.id);
    servers.push({ config, alreadyImported });
  }

  return { servers, warnings, filteredSelfCount };
}

/**
 * Parse Claude / Cursor / Gemini / Antigravity / ZCode / VS Code / OpenCode MCP JSON formats.
 * Entries pointing back to this hub itself are skipped to prevent recursive loops.
 */
export function parseMcpServersJson(
  rawText: string,
  options: {
    existingServers?: readonly McpBridgeServerConfig[];
    source?: string;
    selfPort?: number;
    allowFlatRoot?: boolean;
    scope?: McpBridgeScope;
  } = {}
): { servers: ParsedMcpBridgeServer[]; warnings: string[]; filteredSelfCount: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("JSON 解析失败：配置格式无效");
  }
  const { map, sourceHint } = extractServerMap(parsed, options.allowFlatRoot ?? true);
  return buildParsedServersFromMap(map, { ...options, sourceHint });
}

function stripJsonCommentsAndTrailingCommas(rawText: string): string {
  let noComments = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < rawText.length; i++) {
    const ch = rawText[i];
    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }
    if (ch === "/" && rawText[i + 1] === "/") {
      i += 2;
      while (i < rawText.length && rawText[i] !== "\n" && rawText[i] !== "\r") {
        i += 1;
      }
      if (i < rawText.length) noComments += rawText[i];
      continue;
    }
    if (ch === "/" && rawText[i + 1] === "*") {
      i += 2;
      while (i < rawText.length && !(rawText[i] === "*" && rawText[i + 1] === "/")) {
        i += 1;
      }
      i += 1;
      continue;
    }
    noComments += ch;
  }

  let out = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) {
        j += 1;
      }
      if (j < noComments.length && (noComments[j] === "}" || noComments[j] === "]")) {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * Tolerant parser for pasted MCP configuration snippets:
 * supports standard `mcpServers` / ZCode / VS Code / OpenCode JSON, single-server JSON objects,
 * unwrapped `"id": { ... }` property fragments, JSONC comments / trailing commas, and Codex TOML.
 */
export function parseMcpImportText(
  rawText: string,
  options: {
    existingServers?: readonly McpBridgeServerConfig[];
    source?: string;
    selfPort?: number;
    scope?: McpBridgeScope;
  } = {}
): { servers: ParsedMcpBridgeServer[]; warnings: string[]; filteredSelfCount: number } {
  const { map, sourceHint } = extractMcpImportMap(rawText);
  return buildParsedServersFromMap(map, { ...options, sourceHint });
}

/** Preserve invalid and incomplete rows for the import planner. */
export function extractMcpImportMap(
  rawText: string, options: { format?: "json" | "toml"; allowFlatRoot?: boolean } = {}
): { map: Record<string, unknown>; sourceHint?: string } {
  const trimmed = rawText.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    throw new Error("导入内容为空");
  }
  if (options.format === "toml" || (!options.format && /^\s*\[mcp_servers\./m.test(trimmed))) {
    return { map: extractCodexTomlMap(trimmed), sourceHint: "Codex" };
  }

  const cleaned = stripJsonCommentsAndTrailingCommas(trimmed).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    if (cleaned.startsWith('"')) {
      const withoutTrailingComma = cleaned.replace(/,\s*$/, "");
      try {
        parsed = JSON.parse(`{${withoutTrailingComma}}`);
      } catch {
        throw new Error("JSON 解析失败：配置格式无效");
      }
    } else {
      throw new Error("JSON 解析失败：配置格式无效");
    }
  }
  return extractServerMap(parsed, options.allowFlatRoot ?? true);
}

function stripTomlCommentAndCountDelimiters(line: string): {
  cleaned: string;
  bracketDelta: number;
  braceDelta: number;
} {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let endIndex = line.length;
  let bracketDelta = 0;
  let braceDelta = 0;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      endIndex = i;
      break;
    } else if (ch === "[") {
      bracketDelta += 1;
    } else if (ch === "]") {
      bracketDelta -= 1;
    } else if (ch === "{") {
      braceDelta += 1;
    } else if (ch === "}") {
      braceDelta -= 1;
    }
  }

  return { cleaned: line.slice(0, endIndex), bracketDelta, braceDelta };
}

function findCharOutsideQuotes(text: string, target: string): number {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
    } else if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      braceDepth -= 1;
    } else if (bracketDepth === 0 && braceDepth === 0 && ch === target) {
      return i;
    }
  }
  return -1;
}

function unescapeTomlBasicString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const esc = raw[i];
    if (esc === "\\") out += "\\";
    else if (esc === '"') out += '"';
    else if (esc === "n") out += "\n";
    else if (esc === "r") out += "\r";
    else if (esc === "t") out += "\t";
    else if (esc === "b") out += "\b";
    else if (esc === "f") out += "\f";
    else if (esc === "u" && i + 4 < raw.length) {
      const code = Number.parseInt(raw.slice(i + 1, i + 5), 16);
      out += Number.isNaN(code) ? `\\u${raw.slice(i + 1, i + 5)}` : String.fromCodePoint(code);
      i += 4;
    } else if (esc === "U" && i + 8 < raw.length) {
      const code = Number.parseInt(raw.slice(i + 1, i + 9), 16);
      out += Number.isNaN(code) ? `\\U${raw.slice(i + 1, i + 9)}` : String.fromCodePoint(code);
      i += 8;
    } else {
      out += esc;
    }
  }
  return out;
}

function parseTomlKeyToken(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("TOML 键名不能为空");
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return unescapeTomlBasicString(trimmed.slice(1, -1));
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseTomlDottedPath(headerBody: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < headerBody.length; i++) {
    const ch = headerBody[i];
    if (quote === '"') {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ".") {
      parts.push(parseTomlKeyToken(current));
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) {
    parts.push(parseTomlKeyToken(current));
  }
  return parts;
}

function splitTomlTopLevel(text: string, delimiter: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"') {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === "[") {
      bracketDepth += 1;
      current += ch;
    } else if (ch === "]") {
      bracketDepth -= 1;
      current += ch;
    } else if (ch === "{") {
      braceDepth += 1;
      current += ch;
    } else if (ch === "}") {
      braceDepth -= 1;
      current += ch;
    } else if (bracketDepth === 0 && braceDepth === 0 && ch === delimiter) {
      if (current.trim()) items.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function parseTomlValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("TOML 值为空");
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return unescapeTomlBasicString(trimmed.slice(1, -1));
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return splitTomlTopLevel(inner, ",").map((item) => parseTomlValue(item));
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    const out: Record<string, unknown> = Object.create(null);
    if (!inner) return out;
    for (const pair of splitTomlTopLevel(inner, ",")) {
      const eqIdx = findCharOutsideQuotes(pair, "=");
      if (eqIdx === -1) throw new Error("TOML 内联表格式无效");
      const key = parseTomlKeyToken(pair.slice(0, eqIdx));
      const val = parseTomlValue(pair.slice(eqIdx + 1));
      out[key] = val;
    }
    return out;
  }
  const numCandidate = trimmed.replace(/_/g, "");
  if (/^[+-]?(\d+(\.\d+)?|\.\d+)$/.test(numCandidate)) {
    const num = Number(numCandidate);
    if (Number.isFinite(num)) return num;
  }
  throw new Error("不支持的 TOML 值格式");
}

/**
 * Parse Codex TOML configuration (`~/.codex/config.toml` or `<project>/.codex/config.toml`).
 * Reads only `[mcp_servers.*]` sections and ignores unrelated Codex settings cleanly.
 */
export function parseCodexTomlMcpServers(
  rawText: string,
  options: {
    existingServers?: readonly McpBridgeServerConfig[];
    source?: string;
    selfPort?: number;
    scope?: McpBridgeScope;
  } = {}
): { servers: ParsedMcpBridgeServer[]; warnings: string[]; filteredSelfCount: number } {
  return buildParsedServersFromMap(extractCodexTomlMap(rawText), {
    ...options,
    sourceHint: "Codex",
  });
}

function extractCodexTomlMap(rawText: string): Record<string, unknown> {
  const normalizedText = rawText.replace(/^\uFEFF/, "");
  const lines = normalizedText.split(/\r?\n/);
  const entries = new Map<string, Record<string, unknown>>();
  let activeSection: { id: string; subkey?: "env" | "headers" | "env_http_headers" } | null = null;
  let buffer = "";
  let bracketDepth = 0;
  let braceDepth = 0;

  const ensureEntry = (id: string): Record<string, unknown> => {
    let entry = entries.get(id);
    if (!entry) {
      entry = Object.create(null) as Record<string, unknown>;
      entries.set(id, entry);
    }
    return entry;
  };

  for (const rawLine of lines) {
    const { cleaned, bracketDelta, braceDelta } = stripTomlCommentAndCountDelimiters(rawLine);
    const trimmed = cleaned.trim();
    if (!buffer && !trimmed) continue;

    buffer = buffer ? `${buffer} ${trimmed}` : trimmed;
    bracketDepth += bracketDelta;
    braceDepth += braceDelta;

    if (bracketDepth > 0 || braceDepth > 0) {
      continue;
    }

    const statement = buffer.trim();
    buffer = "";
    bracketDepth = 0;
    braceDepth = 0;
    if (!statement) continue;

    if (statement.startsWith("[[") && statement.endsWith("]]")) {
      activeSection = null;
      continue;
    }
    if (statement.startsWith("[") && statement.endsWith("]")) {
      const pathSegments = parseTomlDottedPath(statement.slice(1, -1));
      if (pathSegments[0] === "mcp_servers" && pathSegments.length >= 2 && pathSegments[1]) {
        const id = pathSegments[1];
        if (pathSegments.length === 2) {
          ensureEntry(id);
          activeSection = { id };
        } else if (pathSegments.length === 3 && pathSegments[2] === "env") {
          ensureEntry(id);
          activeSection = { id, subkey: "env" };
        } else if (
          pathSegments.length === 3 &&
          (pathSegments[2] === "http_headers" || pathSegments[2] === "headers")
        ) {
          ensureEntry(id);
          activeSection = { id, subkey: "headers" };
        } else if (pathSegments[2] === "env_http_headers") {
          ensureEntry(id).env_http_headers = Object.create(null);
          activeSection = { id, subkey: "env_http_headers" };
        } else {
          activeSection = null;
        }
      } else {
        activeSection = null;
      }
      continue;
    }

    if (!activeSection) continue;
    const eqIdx = findCharOutsideQuotes(statement, "=");
    if (eqIdx === -1) {
      throw new Error("TOML 赋值语法无效");
    }
    const key = parseTomlKeyToken(statement.slice(0, eqIdx));
    const targetEntry = ensureEntry(activeSection.id);
    if (!activeSection.subkey) {
      const fieldPath = parseTomlDottedPath(statement.slice(0, eqIdx));
      const rootKey = fieldPath[0];
      if (["bearer_token_env_var", "env_http_headers", "env_vars"].includes(rootKey)) {
        const value = parseTomlValue(statement.slice(eqIdx + 1));
        if (rootKey === "env_http_headers" && fieldPath.length === 2) {
          const refs = isRecord(targetEntry[rootKey]) ? targetEntry[rootKey] : Object.create(null);
          refs[fieldPath[1]] = value;
          targetEntry[rootKey] = refs;
        } else {
          targetEntry[rootKey] = value;
        }
        continue;
      }
    }
    const value = parseTomlValue(statement.slice(eqIdx + 1));

    if (activeSection.subkey === "env_http_headers") {
      const refs = isRecord(targetEntry.env_http_headers) ? targetEntry.env_http_headers : Object.create(null);
      refs[key] = value;
      targetEntry.env_http_headers = refs;
    } else if (activeSection.subkey === "env") {
      const envObj = isRecord(targetEntry.env) ? targetEntry.env : Object.create(null);
      envObj[key] = typeof value === "string" ? value : String(value);
      targetEntry.env = envObj;
    } else if (activeSection.subkey === "headers") {
      const headersObj = isRecord(targetEntry.headers) ? targetEntry.headers : Object.create(null);
      headersObj[key] = typeof value === "string" ? value : String(value);
      targetEntry.headers = headersObj;
    } else if (key === "http_headers" || key === "headers") {
      if (isRecord(value)) {
        const headersObj = isRecord(targetEntry.headers) ? targetEntry.headers : Object.create(null);
        for (const [hk, hv] of Object.entries(value)) {
          headersObj[hk] = typeof hv === "string" ? hv : String(hv);
        }
        targetEntry.headers = headersObj;
      }
    } else {
      targetEntry[key] = value;
    }
  }

  if (buffer.trim()) {
    throw new Error("Codex TOML 配置文件存在未闭合的多行结构");
  }

  const map: Record<string, unknown> = Object.create(null);
  for (const [id, entry] of entries) {
    map[id] = entry;
  }
  return map;
}

/**
 * Serialize a server config into clean standard `{ mcpServers: { [id]: ... } }` JSON
 * without hub-internal governance metadata.
 */
export function formatStandardMcpServersJson(
  config: McpBridgeServerConfig,
  options: { masked: boolean }
): string {
  let serialized: Record<string, unknown>;
  if (config.transport === "stdio") {
    const env = options.masked ? maskSecretRecord(config.env, config.protectedFields, "env").masked : config.env;
    const effectiveCwd = resolveEffectiveBridgeCwd(config);
    serialized = {
      command: config.command,
      ...(config.args && config.args.length > 0 ? { args: [...config.args] } : {}),
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
    };
  } else {
    const headers = options.masked ? maskSecretRecord(config.headers, config.protectedFields, "headers").masked : config.headers;
    serialized = {
      type: config.transport === "sse" ? "sse" : "http",
      url: config.url,
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    };
  }
  return JSON.stringify({ mcpServers: { [config.id]: serialized } }, null, 2);
}

/**
 * Read-only re-read of a discovered config file to export one server entry as standard
 * `mcpServers` JSON. `masked=true` is safe for UI preview; `masked=false` is for main-process copy.
 */
export function buildDiscoveredEntryJson(
  sourcePath: string,
  id: string,
  options: { masked: boolean; selfPort?: number; defaultCwd?: string }
): string {
  if (!fs.existsSync(sourcePath)) {
    throw new McpBridgeError(`未找到配置文件：${sourcePath}`);
  }
  const rawText = fs.readFileSync(sourcePath, "utf8");
  const parsed = sourcePath.toLowerCase().endsWith(".toml")
    ? parseCodexTomlMcpServers(rawText, { selfPort: options.selfPort })
    : parseMcpServersJson(rawText, { selfPort: options.selfPort, allowFlatRoot: true });
  const targetId = normalizeMcpBridgeId(id);
  const matched = parsed.servers.find((item) => item.config.id === targetId);
  if (!matched) {
    throw new McpBridgeNotFoundError(`在配置文件中未找到服务条目：${id}`);
  }
  let config = matched.config;
  if (options.defaultCwd && config.transport === "stdio" && !config.cwd) {
    config = { ...config, cwd: options.defaultCwd };
  }
  return formatStandardMcpServersJson(config, { masked: options.masked });
}

/**
 * Manages downstream MCP server configurations, transports, tool caches,
 * session approvals, serialized queues, and read-only local config discovery.
 */
export class McpBridgeManager extends EventEmitter {
  private readonly desktopControl: DesktopControl;
  private readonly desktopWindowInspector?: DesktopWindowInspector;
  private readonly filePath: string;
  private readonly discoveryHomeDir: string;
  private readonly discoveryAppDataDir: string;
  private selfPort?: number;
  private readonly log?: (event: string, meta?: Record<string, unknown>) => void;
  private readonly servers = new Map<string, McpBridgeServerConfig>();
  private readonly runtimes = new Map<string, BridgeRuntime>();
  private readonly sessionGrants = new Map<string, Map<string, Set<string>>>();
  private readonly allowedDiscoveryPaths = new Map<string, McpBridgeScope>();
  private closing = false;

  constructor(options: McpBridgeManagerOptions) {
    super();
    this.filePath = path.join(options.stateDir, "mcp-bridges.json");
    this.discoveryHomeDir = options.discoveryHomeDir ?? os.homedir();
    this.discoveryAppDataDir =
      options.discoveryAppDataDir ??
      process.env.APPDATA ??
      path.join(this.discoveryHomeDir, "AppData", "Roaming");
    this.selfPort = options.selfPort;
    this.log = options.log;
    this.desktopWindowInspector = options.desktopWindowInspector;
    this.desktopControl = new DesktopControl(() => this.emit("state-changed"), options.desktopControlNow);
    this.load();
  }

  setSelfPort(port: number): void {
    this.selfPort = port;
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedMcpBridgeState>;
      if (parsed.version !== 1 || !Array.isArray(parsed.servers)) return;
      for (const entry of parsed.servers) {
        if (!isRecord(entry) || typeof entry.id !== "string") continue;
        try {
          const normalized = normalizeMcpBridgeServerConfig(entry, { id: entry.id });
          this.logPolicyFallback(normalized, entry.approvalPolicy);
          this.servers.set(normalized.id, normalized);
          this.runtimes.set(normalized.id, createRuntime());
        } catch (err) {
          this.log?.("mcp_bridge.config_skip", {
            id: entry.id,
            reason: (err as Error).message,
          });
        }
      }
    } catch (err) {
      this.log?.("mcp_bridge.config_load_error", { reason: (err as Error).message });
    }
  }

  private save(servers = [...this.servers.values()]): void {
    const payload: PersistedMcpBridgeState = {
      version: 1,
      servers,
    };
    writeFileAtomic(this.filePath, JSON.stringify(payload, null, 2));
  }

  private logPolicyFallback(config: McpBridgeServerConfig, requested: unknown): void {
    if (config.desktopControl && (requested === "auto" || requested === "read_auto_write_ask")) {
      this.log?.("mcp_bridge.desktop_policy_fallback", { id: config.id, requested, effective: config.approvalPolicy });
    }
  }

  private getRuntime(id: string): BridgeRuntime {
    let runtime = this.runtimes.get(id);
    if (!runtime) {
      runtime = createRuntime();
      this.runtimes.set(id, runtime);
    }
    return runtime;
  }

  private requireServer(id: string): McpBridgeServerConfig {
    const config = this.servers.get(id);
    if (!config) {
      throw new McpBridgeNotFoundError(`未找到桥接服务：${id}`);
    }
    return config;
  }

  getServerConfig(id: string): McpBridgeServerConfig | undefined {
    return this.servers.get(id);
  }

  getServerStatus(id: string): McpBridgeServerStatus {
    return this.runtimes.get(id)?.status ?? "stopped";
  }

  getToolInfo(serverId: string, toolName: string): McpBridgedToolInfo | undefined {
    const config = this.servers.get(serverId);
    const tool = this.runtimes.get(serverId)?.tools.find(item => item.name === toolName);
    return config && tool && !isBridgeToolDisabled(config, toolName) ? applyToolPolicy(config, tool) : undefined;
  }

  private availableTools(config: McpBridgeServerConfig, runtime: BridgeRuntime): McpBridgedToolInfo[] {
    return runtime.tools.filter(tool => !isBridgeToolDisabled(config, tool.name));
  }

  listConfigs(): McpBridgeServerConfig[] {
    return [...this.servers.values()].map((config) => ({ ...config }));
  }

  addServer(input: McpBridgeServerInput): McpBridgeServerConfig {
    const normalized = normalizeMcpBridgeServerConfig(input as unknown as Record<string, unknown>, {
      id: input.id,
    });
    if (this.servers.has(normalized.id)) {
      throw new McpBridgeError(`桥接服务标识「${normalized.id}」已存在，请更换标识`);
    }
    if (isSelfLoopbackBridgeConfig(normalized, this.selfPort)) {
      throw new McpBridgeError(`禁止桥接指向本机 ${SERVICE_NAME} 自身的地址，以免产生递归调用`);
    }
    this.save([...this.servers.values(), normalized]);
    this.servers.set(normalized.id, normalized);
    this.runtimes.set(normalized.id, createRuntime());
    this.logPolicyFallback(normalized, input.approvalPolicy);
    this.log?.("mcp_bridge.added", { id: normalized.id, transport: normalized.transport });
    this.emit("state-changed");
    return { ...normalized };
  }

  async updateServer(id: string, patch: McpBridgeServerPatch): Promise<McpBridgeServerConfig> {
    const existing = this.requireServer(id);
    const hasScopePatch = Object.prototype.hasOwnProperty.call(patch, "scope");
    const mergedInput: Record<string, unknown> = {
      ...existing,
      ...patch,
      id: existing.id,
      scope: hasScopePatch ? patch.scope : existing.scope,
      protectedFields: existing.protectedFields,
      desktopControl: patch.desktopControl ?? existing.desktopControl,
      env: patch.env !== undefined ? mergeSecretRecordUpdate(existing.env, patch.env) : existing.env,
      headers:
        patch.headers !== undefined
          ? mergeSecretRecordUpdate(existing.headers, patch.headers)
          : existing.headers,
      updatedAt: Date.now(),
    };
    const next = normalizeMcpBridgeServerConfig(mergedInput, { id: existing.id });
    if (isSelfLoopbackBridgeConfig(next, this.selfPort)) {
      throw new McpBridgeError(`禁止桥接指向本机 ${SERVICE_NAME} 自身的地址，以免产生递归调用`);
    }
    // A failed write must not move a live service across project boundaries.
    this.save([...this.servers.values()].map(config => config.id === id ? next : config));
    this.servers.set(id, next);
    this.logPolicyFallback(next, patch.approvalPolicy);

    const runtime = this.getRuntime(id);

    const connectionChanged =
      getScopeGroupKey(existing.scope) !== getScopeGroupKey(next.scope) ||
      existing.transport !== next.transport ||
      existing.command !== next.command ||
      JSON.stringify(existing.args ?? []) !== JSON.stringify(next.args ?? []) ||
      resolveEffectiveBridgeCwd(existing) !== resolveEffectiveBridgeCwd(next) ||
      JSON.stringify(existing.env ?? {}) !== JSON.stringify(next.env ?? {}) ||
      existing.url !== next.url ||
      JSON.stringify(existing.headers ?? {}) !== JSON.stringify(next.headers ?? {}) ||
      existing.timeoutMs !== next.timeoutMs ||
      existing.concurrencyMode !== next.concurrencyMode;

    const restart = connectionChanged || existing.enabled !== next.enabled;
    if (existing.desktopControl || next.desktopControl || restart || existing.approvalPolicy !== next.approvalPolicy ||
        existing.exposeFlat !== next.exposeFlat ||
        JSON.stringify(existing.readOnlyTools) !== JSON.stringify(next.readOnlyTools) ||
        JSON.stringify(existing.disabledTools) !== JSON.stringify(next.disabledTools)) {
      this.invalidateApprovals(id);
    }
    if (restart) {
      const shouldConnect = next.enabled && (!existing.enabled || runtime.status !== "stopped");
      // Retire the previous generation before publishing the new target.
      await this.disconnectRuntime(id, { clearTools: true, clearGrants: false });
      if (shouldConnect && this.servers.get(id)?.enabled && !this.closing) {
        await this.connectServer(id).catch(() => undefined);
      }
    } else {
      this.emit("state-changed");
    }
    return { ...next };
  }

  async removeServer(id: string): Promise<boolean> {
    const existing = this.servers.get(id);
    if (!existing) return false;
    existing.enabled = false;
    const stopped = this.disconnectRuntime(id, { clearTools: true, clearGrants: true });
    this.servers.delete(id);
    this.runtimes.delete(id);
    this.save();
    await stopped;
    this.log?.("mcp_bridge.removed", { id });
    this.emit("state-changed");
    return true;
  }

  async setServerEnabled(id: string, enabled: boolean): Promise<void> {
    const config = this.requireServer(id);
    const next = { ...config, enabled: Boolean(enabled), updatedAt: Date.now() };
    this.save([...this.servers.values()].map(item => item === config ? next : item));
    Object.assign(config, next);
    if (!config.enabled && config.desktopControl) this.desktopControl.invalidateServer(id);
    this.emit("state-changed");

    if (config.enabled) {
      await this.connectServer(id).catch(() => undefined);
    } else {
      await this.disconnectRuntime(id, { clearTools: true, clearGrants: true });
    }
  }

  async setServersEnabled(
    ids: readonly string[],
    enabled: boolean
  ): Promise<{ changedIds: string[]; failed: Array<{ id: string; error: string }> }> {
    const targetEnabled = Boolean(enabled);
    const seen = new Set<string>();
    const targets: McpBridgeServerConfig[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const config = this.servers.get(id);
      if (!config || config.enabled === targetEnabled) continue;
      targets.push(config);
    }
    if (targets.length === 0) {
      return { changedIds: [], failed: [] };
    }

    const now = Date.now();
    const changed = new Set(targets);
    this.save([...this.servers.values()].map(config => changed.has(config)
      ? { ...config, enabled: targetEnabled, updatedAt: now }
      : config));
    for (const config of targets) {
      config.enabled = targetEnabled;
      config.updatedAt = now;
      if (!targetEnabled && config.desktopControl) this.desktopControl.invalidateServer(config.id);
    }
    this.emit("state-changed");

    const failed: Array<{ id: string; error: string }> = [];
    await Promise.allSettled(
      targets.map(async (config) => {
        try {
          if (targetEnabled) {
            await this.connectServer(config.id);
          } else {
            await this.disconnectRuntime(config.id, { clearTools: true, clearGrants: true });
          }
        } catch (err) {
          failed.push({ id: config.id, error: (err as Error).message });
        }
      })
    );
    this.emit("state-changed");
    return { changedIds: targets.map((item) => item.id), failed };
  }

  approvalRevision(id: string): symbol {
    this.requireServer(id);
    return this.getRuntime(id).approvalRevision;
  }

  assertCurrentApproval(id: string, revision: symbol): void {
    if (this.closing || this.runtimes.get(id)?.approvalRevision !== revision) {
      throw new McpBridgeError("桥接配置或授权已变更，请重新发起调用");
    }
  }

  private invalidateApprovals(id: string): void {
    const runtime = this.runtimes.get(id);
    if (runtime) runtime.approvalRevision = Symbol();
    this.sessionGrants.delete(id);
    this.desktopControl.invalidateServer(id);
  }

  getDesktopPermissions() {
    return {
      ...this.desktopControl.snapshot(),
      inspectionConfigured: Boolean(this.desktopWindowInspector),
    };
  }

  setDesktopObservation(serverId: string, pairingId: string, enabled: boolean): boolean {
    const service = this.servers.get(serverId);
    if (this.closing || !service?.enabled || !service.desktopControl) return false;
    if (enabled && !this.desktopWindowInspector) return false;
    this.desktopControl.setObservation({ serverId, pairingId }, enabled);
    return true;
  }

  revokeDesktopGrant(id: string): boolean {
    return this.desktopControl.revoke(id);
  }

  retainDesktopPairings(pairings: ReadonlySet<string>): void {
    this.desktopControl.retainPairings(pairings);
  }

  stopDesktopControl(): void {
    this.desktopControl.stop();
  }

  get pendingDesktopDispatch(): Promise<void> | undefined {
    return this.desktopControl.pendingDispatch;
  }

  async invokeDesktopTool(request: {
    serverId: string;
    tool: string;
    args: Record<string, unknown>;
    pairingId: string;
    signal: AbortSignal;
    isCurrentCaller: () => boolean;
    approve: (operation: DesktopOperation, minutes: number, prepare: () => boolean) => Promise<DesktopApproval | undefined>;
  }): Promise<DesktopCallOutcome> {
    const { serverId, tool, args } = request;
    const config = this.servers.get(serverId);
    if (!config?.enabled || !config.desktopControl) return { block: "changed", forwarded: false };
    const category = classifyDesktopControlTool(tool, config.disabledTools);
    if (category === "disabled") return { block: "tool_disabled", forwarded: false };
    const operation = category === "observation" ? "desktop_observe" : "desktop_control";
    const revision = this.approvalRevision(serverId);
    const minutes = config.desktopControl.defaultMinutes;
    const validateConfig = () => {
      const current = this.servers.get(serverId);
      if (current && isBridgeToolDisabled(current, tool)) throw new DesktopControlBlock("tool_disabled");
      if (this.closing || current !== config || !current.enabled ||
          this.runtimes.get(serverId)?.approvalRevision !== revision) {
        throw new DesktopControlBlock("changed");
      }
    };
    const inspect = (stage: Parameters<DesktopWindowInspector>[0]["stage"]) =>
      this.desktopWindowInspector?.({ stage, operation, serverId, tool, args });
    const validateAdmission = (stage: Parameters<DesktopWindowInspector>[0]["stage"]) => {
      validateConfig();
      let inspection;
      try {
        inspection = inspect("before_enqueue");
      } catch {
        throw new DesktopControlBlock("unavailable", stage);
      }
      if (inspection instanceof Promise) void inspection.catch(() => undefined);
      if (!inspection || !("approvalVisible" in inspection) || typeof inspection.approvalVisible !== "boolean") {
        throw new DesktopControlBlock("unavailable", stage);
      }
      if (inspection.approvalVisible) throw new DesktopControlBlock("frozen", stage);
    };
    const outcome = await this.desktopControl.run({
      ...request,
      operation,
      minutes,
      validateAdmission,
      validate: async (stage) => {
        validateConfig();
        let inspection;
        try {
          inspection = await inspect(stage);
        } catch {
          throw new DesktopControlBlock("unavailable", stage);
        }
        if (!inspection || typeof inspection.approvalVisible !== "boolean") throw new DesktopControlBlock("unavailable", stage);
        guardDesktopWindow(inspection, args, operation === "desktop_control", stage, tool);
      },
      approve: (prepare) => request.approve(operation, minutes, prepare),
      forward: async (signal, validateForward, beforeSend) => {
        const runtime = this.getRuntime(serverId);
        if (runtime.status !== "connected" || !runtime.client) await this.connectServer(serverId);
        signal.throwIfAborted();
        if (!runtime.tools.some(entry => entry.name === tool)) throw new DesktopControlBlock("changed");
        return this.executeCallTool(serverId, config, runtime, tool, args, signal, {
          validate: validateForward, commit: beforeSend,
        });
      },
    });
    const current = this.servers.get(serverId);
    if (!outcome.forwarded && outcome.block === "changed" && current && isBridgeToolDisabled(current, tool)) {
      return { ...outcome, block: "tool_disabled", blockDetail: undefined };
    }
    return outcome;
  }

  isToolSessionApproved(serverId: string, toolName: string, pairingId: string): boolean {
    const config = this.servers.get(serverId);
    if (!config || config.desktopControl || isBridgeToolDisabled(config, toolName)) return false;
    return this.sessionGrants.get(serverId)?.get(toolName)?.has(pairingId) ?? false;
  }

  grantToolSessionApproval(serverId: string, toolName: string, pairingId: string): void {
    const config = this.servers.get(serverId);
    if (!config || config.desktopControl || isBridgeToolDisabled(config, toolName)) return;
    const grants = this.sessionGrants.get(serverId) ?? new Map<string, Set<string>>();
    const owners = grants.get(toolName) ?? new Set<string>();
    owners.add(pairingId);
    grants.set(toolName, owners);
    this.sessionGrants.set(serverId, grants);
    this.emit("state-changed");
  }

  clearSessionGrants(serverId?: string): void {
    if (serverId !== undefined) {
      if (!this.servers.get(serverId)?.desktopControl) this.invalidateApprovals(serverId);
    } else {
      for (const config of this.servers.values()) {
        if (!config.desktopControl) this.invalidateApprovals(config.id);
      }
    }
    this.emit("state-changed");
  }

  getSessionGrantsCount(): number {
    let count = 0;
    for (const grants of this.sessionGrants.values()) {
      for (const owners of grants.values()) count += owners.size;
    }
    return count;
  }

  /** 只收回某个服务、工具与配对（含项目作用域）的会话放行，不动同服务其他工具或其他配对。 */
  revokeToolSessionGrant(serverId: string, toolName: string, ownerKey: string): boolean {
    const grants = this.sessionGrants.get(serverId);
    const owners = grants?.get(toolName);
    if (!grants || !owners || !owners.delete(ownerKey)) return false;
    if (!owners.size) grants.delete(toolName);
    if (!grants.size) this.sessionGrants.delete(serverId);
    const runtime = this.runtimes.get(serverId);
    if (runtime) runtime.approvalRevision = Symbol();
    this.emit("state-changed");
    return true;
  }

  /**
   * Connect all enabled servers sequentially at startup. Individual failures
   * are isolated to that server's error state and never reject startup.
   */
  async restoreEnabledServers(): Promise<void> {
    if (this.closing) return;
    for (const config of this.servers.values()) {
      if (this.closing) break;
      if (!config.enabled) continue;
      await this.connectServer(config.id).catch(() => undefined);
    }
  }

  async reconnectServer(id: string): Promise<void> {
    const config = this.requireServer(id);
    const runtime = this.getRuntime(id);
    if (runtime.connectPromise) {
      return runtime.connectPromise;
    }
    if (config.desktopControl) this.invalidateApprovals(id);
    const revision = runtime.approvalRevision;
    if (runtime.client || runtime.transport) {
      await this.disconnectRuntime(id, { clearTools: false, clearGrants: false });
    }
    this.assertCurrentApproval(id, revision);
    return this.connectServer(id);
  }

  async connectServer(id: string): Promise<void> {
    const config = this.requireServer(id);
    if (this.closing) {
      throw new McpBridgeError("桥接管理器正在关闭，无法建立新连接");
    }
    const runtime = this.getRuntime(id);
    if (runtime.status === "connected" && runtime.client) {
      return;
    }
    if (runtime.connectPromise) {
      return runtime.connectPromise;
    }
    if (runtime.client || runtime.transport) {
      const revision = runtime.approvalRevision;
      await this.disconnectRuntime(id, { clearTools: false, clearGrants: false });
      this.assertCurrentApproval(id, revision);
      // A concurrent caller may already have created the replacement client.
      return this.connectServer(id);
    }

    const generation = ++runtime.generation;
    runtime.status = "connecting";
    runtime.lastError = undefined;
    runtime.intentionalClose = false;
    this.emit("state-changed");

    const promise = (async () => {
      let client: Client | undefined;
      let transport: Transport | undefined;
      try {
        const built = this.buildTransport(config, runtime);
        client = built.client;
        transport = built.transport;
        runtime.client = client;
        runtime.transport = transport;
        runtime.stdioTransport = built.stdioTransport;

        client.onclose = () => {
          if (generation !== runtime.generation || runtime.intentionalClose || this.closing) return;
          runtime.client = undefined;
          runtime.transport = undefined;
          runtime.stdioTransport = undefined;
          runtime.status = "error";
          runtime.lastError = "上游连接已断开（进程退出或网络流关闭）";
          if (config.desktopControl) this.invalidateApprovals(id);
          this.log?.("mcp_bridge.disconnected", { id, reason: runtime.lastError });
          this.emit("state-changed");
        };
        client.onerror = (err: Error) => {
          if (generation !== runtime.generation || runtime.intentionalClose || this.closing) return;
          runtime.lastError = err.message;
          this.log?.("mcp_bridge.transport_error", { id, error: err.message });
          if (runtime.status === "connected") {
            runtime.status = "error";
            this.emit("state-changed");
          }
        };

        await client.connect(transport, { timeout: config.timeoutMs });
        if (generation !== runtime.generation || this.closing) return;

        const tools = await this.fetchToolList(client, config, runtime, generation);
        if (generation !== runtime.generation || this.closing) return;
        runtime.tools = tools;
        runtime.status = "connected";
        runtime.lastError = undefined;
        runtime.connectedAt = Date.now();
        this.log?.("mcp_bridge.connected", { id, transport: config.transport, toolsCount: tools.length });
        this.emit("state-changed");
      } catch (err) {
        const message = formatBridgeError(err, config);
        if (generation === runtime.generation) {
          runtime.status = "error";
          runtime.lastError = message;
          runtime.client = undefined;
          runtime.transport = undefined;
          runtime.stdioTransport = undefined;
          runtime.intentionalClose = true;
          runtime.generation += 1;
          this.log?.("mcp_bridge.connect_failed", { id, error: message });
          this.emit("state-changed");
          await this.closeUpstream(client, transport);
        }
        throw new McpBridgeError(message);
      }
    })();

    runtime.connectPromise = promise;
    try {
      await promise;
    } finally {
      if (runtime.connectPromise === promise) {
        runtime.connectPromise = undefined;
      }
    }
  }

  private async fetchToolList(
    client: Client, config: McpBridgeServerConfig, runtime: BridgeRuntime, generation: number
  ): Promise<McpBridgedToolInfo[]> {
    const tools: McpBridgedToolInfo[] = [];
    const cursors = new Set<string>();
    const deadline = Date.now() + config.timeoutMs;
    let cursor: string | undefined;
    do {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new McpBridgeTimeoutError("读取上游工具清单超时");
      const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: remaining });
      if (generation !== runtime.generation || this.closing || runtime.client !== client) {
        throw new McpBridgeError("上游连接已变更");
      }
      for (const tool of page.tools) tools.push(normalizeBridgedTool(tool));
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new McpBridgeError("上游工具清单返回重复分页游标");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return tools;
  }

  private buildTransport(
    config: McpBridgeServerConfig,
    runtime: BridgeRuntime
  ): { client: Client; transport: Transport; stdioTransport?: StdioClientTransport } {
    let transport: Transport;
    let stdioTransport: StdioClientTransport | undefined;

    if (config.transport === "stdio") {
      stdioTransport = new StdioClientTransport({
        command: config.command!,
        args: config.args,
        cwd: resolveEffectiveBridgeCwd(config),
        env: buildStdioEnvironment(config.env),
        stderr: "pipe",
      });
      stdioTransport.stderr?.on("data", (chunk: Buffer | string) => {
        if (runtime.stdioTransport === stdioTransport) appendStderrLines(runtime, chunk.toString());
      });
      transport = stdioTransport;
    } else if (config.transport === "streamable-http") {
      const headers = config.headers && Object.keys(config.headers).length > 0 ? config.headers : undefined;
      transport = new StreamableHTTPClientTransport(new URL(config.url!), {
        requestInit: headers ? { headers } : undefined,
      });
    } else {
      const headers = config.headers && Object.keys(config.headers).length > 0 ? config.headers : undefined;
      const headerFetch: typeof fetch | undefined = headers
        ? async (input, init) => {
            const merged = new Headers(init?.headers);
            for (const [key, value] of Object.entries(headers)) {
              if (!merged.has(key)) merged.set(key, value);
            }
            return fetch(input, { ...init, headers: merged });
          }
        : undefined;
      transport = new SSEClientTransport(new URL(config.url!), {
        requestInit: headers ? { headers } : undefined,
        eventSourceInit: headerFetch
          ? {
              fetch: (input, init) => headerFetch(input, init as RequestInit | undefined),
            }
          : undefined,
      });
    }

    const client = new Client(
      { name: "gemini-web-mcp-bridge", version: "1.0.0" },
      { capabilities: {} }
    );
    return { client, transport, stdioTransport };
  }

  private async disconnectRuntime(
    id: string,
    options: { clearTools: boolean; clearGrants: boolean }
  ): Promise<void> {
    const runtime = this.getRuntime(id);
    runtime.generation += 1;
    runtime.intentionalClose = true;
    const client = runtime.client;
    const transport = runtime.transport;
    runtime.client = undefined;
    runtime.transport = undefined;
    runtime.stdioTransport = undefined;
    runtime.connectPromise = undefined;
    runtime.status = "stopped";
    runtime.lastError = undefined;
    runtime.connectedAt = undefined;
    if (options.clearTools) runtime.tools = [];
    if (options.clearGrants) this.invalidateApprovals(id);
    this.emit("state-changed");

    await this.closeUpstream(client, transport);
  }

  private async closeUpstream(client?: Client, transport?: Transport): Promise<void> {
    if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
      // Closing the local stream alone leaves a stateful upstream session alive.
      await withTimeout(transport.terminateSession(), CLOSE_TIMEOUT_MS);
    }
    if (client) {
      await withTimeout(client.close(), CLOSE_TIMEOUT_MS);
    } else if (transport) {
      await withTimeout(transport.close(), CLOSE_TIMEOUT_MS);
    }
  }

  async testServerConnection(id: string): Promise<McpBridgeTestResult> {
    const config = this.requireServer(id);
    const runtime = this.getRuntime(id);
    const wasEnabled = config.enabled;
    const started = Date.now();

    if (runtime.status === "connected" && runtime.client) {
      const generation = runtime.generation;
      try {
        const tools = await this.fetchToolList(runtime.client, config, runtime, generation);
        if (generation !== runtime.generation) throw new McpBridgeError("测试期间连接已变更");
        runtime.tools = tools;
        runtime.lastError = undefined;
        this.emit("state-changed");
        return {
          ok: true,
          status: "connected",
          toolsCount: this.availableTools(this.requireServer(id), runtime).length,
          stderrTail: [...runtime.stderrTail],
          latencyMs: Date.now() - started,
        };
      } catch (err) {
        if (generation !== runtime.generation) {
          return { ok: false, status: runtime.status, error: "测试期间连接已变更",
            toolsCount: 0, stderrTail: [], latencyMs: Date.now() - started };
        }
        runtime.status = "error";
        runtime.lastError = formatBridgeError(err, config);
        this.emit("state-changed");
        return {
          ok: false,
          status: "error",
          toolsCount: this.availableTools(this.requireServer(id), runtime).length,
          error: runtime.lastError,
          stderrTail: [...runtime.stderrTail],
          latencyMs: Date.now() - started,
        };
      }
    }

    try {
      await this.connectServer(id);
      if (runtime.status !== "connected" || !runtime.client || this.servers.get(id) !== config) {
        throw new McpBridgeError("测试期间连接已变更");
      }
      return {
        ok: true,
        status: "connected",
        toolsCount: this.availableTools(config, runtime).length,
        stderrTail: [...runtime.stderrTail],
        latencyMs: Date.now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        status: runtime.status,
        toolsCount: this.servers.has(id) ? this.availableTools(this.requireServer(id), runtime).length : 0,
        error: runtime.lastError ?? (err as Error).message,
        stderrTail: [...runtime.stderrTail],
        latencyMs: Date.now() - started,
      };
    } finally {
      if (!wasEnabled && !this.servers.get(id)?.enabled && runtime.status === "connected") {
        // Keep the fetched tool snapshot for read-only whitelist editing, but stop the temporary process.
        await this.disconnectRuntime(id, { clearTools: false, clearGrants: false });
      }
    }
  }

  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown> = {},
    revision = this.approvalRevision(serverId),
    signal?: AbortSignal,
    assertAccess?: () => void
  ): Promise<CallToolResult> {
    signal?.throwIfAborted();
    this.assertToolForwardable(serverId, toolName);
    this.assertCurrentApproval(serverId, revision);
    const config = this.requireServer(serverId);
    if (!config.enabled) {
      throw new McpBridgeDisabledError(`桥接服务「${config.name}」当前未启用`);
    }
    const runtime = this.getRuntime(serverId);
    if (runtime.status !== "connected" || !runtime.client) {
      await this.connectServer(serverId);
    }

    this.assertToolForwardable(serverId, toolName);
    this.assertCurrentApproval(serverId, revision);
    signal?.throwIfAborted();
    if (config.concurrencyMode === "parallel") {
      assertAccess?.();
      return this.executeCallTool(serverId, config, runtime, toolName, args, signal);
    }

    const queueWaitLimitMs = Math.min(5000, Math.floor(config.timeoutMs / 2));
    const previous = runtime.queue;
    let release!: () => void;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.queue = previous.then(() => turn);

    let timer: NodeJS.Timeout | undefined;
    let acquired = false;
    let cancelWait: (() => void) | undefined;
    try {
      await Promise.race([
        previous,
        new Promise<never>((_, reject) => {
          cancelWait = () => reject(new McpBridgeError("排队中的调用已取消"));
          signal?.addEventListener("abort", cancelWait, { once: true });
          timer = setTimeout(() => {
            reject(
              new McpBridgeBusyError(
                `桥接服务「${config.name}」当前串行队列忙碌（排队超过 ${queueWaitLimitMs}ms），请稍后重试或调大超时时间`
              )
            );
          }, queueWaitLimitMs);
        }),
      ]);
      acquired = true;
    } finally {
      if (timer) clearTimeout(timer);
      if (cancelWait) signal?.removeEventListener("abort", cancelWait);
      if (!acquired) release();
    }

    try {
      signal?.throwIfAborted();
      this.assertToolForwardable(serverId, toolName);
      this.assertCurrentApproval(serverId, revision);
      if (!config.enabled) {
        throw new McpBridgeDisabledError(`桥接服务「${config.name}」已停用`);
      }
      if (runtime.status !== "connected" || !runtime.client) {
        await this.connectServer(serverId);
      }
      this.assertToolForwardable(serverId, toolName);
      this.assertCurrentApproval(serverId, revision);
      assertAccess?.();
      return await this.executeCallTool(serverId, config, runtime, toolName, args, signal);
    } finally {
      release();
    }
  }

  private async executeCallTool(
    serverId: string,
    config: McpBridgeServerConfig,
    runtime: BridgeRuntime,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    desktopSend?: { validate: () => Promise<void>; commit: () => void }
  ): Promise<CallToolResult> {
    signal?.throwIfAborted();
    if (desktopSend) await desktopSend.validate();
    else this.assertToolForwardable(serverId, toolName);
    signal?.throwIfAborted();
    const client = runtime.client;
    if (!client || runtime.status !== "connected") {
      throw new McpBridgeError(`桥接服务「${config.name}」未处于已连接状态`);
    }
    desktopSend?.commit();
    const controller = new AbortController();
    const cancel = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => {
      controller.abort(new Error(`调用超过 ${config.timeoutMs}ms 未返回`));
    }, config.timeoutMs);
    try {
      const result = await client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { timeout: config.timeoutMs, signal: controller.signal }
      );
      return result as CallToolResult;
    } catch (err) {
      if (signal?.aborted) throw new McpBridgeError("调用已取消，上游执行结果未知");
      if (
        controller.signal.aborted ||
        (err as { code?: number }).code === -32001 ||
        (err as Error).name === "AbortError"
      ) {
        throw new McpBridgeTimeoutError(
          `桥接工具「${config.name} > ${toolName}」调用超时（${config.timeoutMs}ms），已中断等待，上游操作可能仍在执行，请核对结果后再重试`
        );
      }
      if (this.getServerStatus(serverId) === "error" || /connection closed/i.test((err as Error).message)) {
        throw new McpBridgeError(
          `桥接服务「${config.name}」连接已断开：${runtime.lastError ?? (err as Error).message}`
        );
      }
      throw new McpBridgeError(`桥接工具「${config.name} > ${toolName}」调用失败：${(err as Error).message}`);
    } finally {
      signal?.removeEventListener("abort", cancel);
      clearTimeout(timer);
    }
  }

  /**
   * Compute deterministic, collision-free flat tool names for all connected
   * servers with exposeFlat=true. Names stay within 64 chars for Gemini/OpenAI compatibility.
   */
  assertToolForwardable(serverId: string, toolName: string): void {
    const config = this.requireServer(serverId);
    if (isBridgeToolDisabled(config, toolName)) {
      throw new McpBridgeToolDisabledError(translate("zh-CN", "bridge.disabledTools.blocked", {
        server: config.name, tool: toolName,
      }));
    }
    if (config.desktopControl) {
      throw new McpBridgeDesktopControlUnavailableError(translate("zh-CN", "bridge.desktop.unavailable"));
    }
  }

  collectFlatTools(
    reservedNames: ReadonlySet<string> = new Set(),
    includeDisabled = false
  ): FlatBridgedToolEntry[] {
    const used = new Set<string>(reservedNames);
    const entries: FlatBridgedToolEntry[] = [];
    for (const config of this.servers.values()) {
      // tools/list has no per-conversation project context.
      if (!config.enabled || !config.exposeFlat || config.scope?.kind === "project") continue;
      const runtime = this.runtimes.get(config.id);
      if (!runtime || runtime.status !== "connected") continue;
      for (const tool of runtime.tools) {
        const flatName = allocateFlatToolName(config.id, tool.name, used);
        used.add(flatName);
        if (!includeDisabled && isBridgeToolDisabled(config, tool.name)) continue;
        const policyTool = applyToolPolicy(config, tool);
        // Expose effective read-only classification to clients like Gemini Web (read-only allowlists included),
        // while keeping policyTool.readOnlyHint as the untouched upstream declaration.
        entries.push({
          flatName,
          serverId: config.id,
          serverName: config.name,
          tool: {
            ...policyTool,
            annotations: { ...policyTool.annotations, readOnlyHint: policyTool.effectiveReadOnly },
          },
        });
      }
    }
    return entries;
  }

  getSnapshot(): McpBridgeSnapshot {
    const sessionGrants: McpBridgeSessionGrant[] = [];
    const sessionGrantDetails: McpBridgeSessionGrantDetail[] = [];
    for (const [serverId, grants] of this.sessionGrants) {
      const serverName = this.servers.get(serverId)?.name ?? serverId;
      for (const [toolName, owners] of grants) {
        if (owners.size === 0) continue;
        sessionGrants.push({ serverId, toolName });
        for (const ownerKey of owners) {
          const owner = parseBridgeGrantOwnerKey(ownerKey);
          sessionGrantDetails.push({
            serverId,
            serverName,
            toolName,
            ownerKey,
            pairingId: owner.pairingId,
            ...(owner.projectId ? { projectId: owner.projectId } : {}),
          });
        }
      }
    }
    sessionGrantDetails.sort(
      (a, b) =>
        a.serverId.localeCompare(b.serverId) ||
        a.toolName.localeCompare(b.toolName) ||
        a.pairingId.localeCompare(b.pairingId) ||
        (a.projectId ?? "").localeCompare(b.projectId ?? "")
    );
    const servers = [...this.servers.values()].map((config) => {
      const runtime = this.runtimes.get(config.id) ?? createRuntime();
      const envView = maskSecretRecord(config.env, config.protectedFields, "env");
      const headerView = maskSecretRecord(config.headers, config.protectedFields, "headers");
      const view: McpBridgeServerView = {
        ...config,
        args: config.args ? [...config.args] : undefined,
        env: envView.masked,
        headers: headerView.masked,
        maskedEnvKeys: envView.maskedKeys,
        maskedHeaderKeys: headerView.maskedKeys,
        status: runtime.status,
        lastError: runtime.lastError,
        stderrTail: [...runtime.stderrTail],
        disabledTools: [...config.disabledTools],
        ...(config.desktopControl ? { desktopControl: { ...config.desktopControl } } : {}),
        tools: this.availableTools(config, runtime).map((tool) => ({
          ...applyToolPolicy(config, tool),
          inputSchema: { ...tool.inputSchema },
        })),
        pid: runtime.stdioTransport?.pid ?? null,
        connectedAt: runtime.connectedAt,
      };
      return view;
    });
    return {
      servers,
      connectedCount: servers.filter((item) => item.status === "connected").length,
      enabledCount: servers.filter((item) => item.enabled).length,
      totalToolsCount: servers.reduce((sum, item) => sum + item.tools.length, 0),
      sessionGrantsCount: sessionGrantDetails.length,
      sessionGrants,
      sessionGrantDetails,
    };
  }

  importFromJson(rawText: string, options?: { scope?: McpBridgeScope }): McpBridgeImportResult {
    const scope = normalizeMcpBridgeScope(options?.scope);
    const parsed = parseMcpImportText(rawText, {
      existingServers: [...this.servers.values()],
      selfPort: this.selfPort,
      scope,
    });
    const imported: McpBridgeServerConfig[] = [];
    const skipped: Array<{ name: string; reason: string }> = parsed.warnings.map((reason) => ({
      name: "配置解析",
      reason,
    }));
    for (const entry of parsed.servers) {
      if (entry.alreadyImported) {
        skipped.push({ name: entry.config.name, reason: "已存在相同连接配置，跳过重复导入" });
        continue;
      }
      const taken = new Set(this.servers.keys());
      const config: McpBridgeServerConfig = {
        ...entry.config,
        id: allocateServerId(entry.config.id, taken),
        enabled: false,
      };
      this.servers.set(config.id, config);
      this.runtimes.set(config.id, createRuntime());
      imported.push({ ...config });
    }
    if (imported.length > 0) {
      this.save();
      this.log?.("mcp_bridge.imported_json", { count: imported.length });
      this.emit("state-changed");
    }
    return { imported, skipped };
  }

  getDiscoveredEntryJson(sourcePath: string, id: string, options: { masked: boolean }): string {
    const scope = this.allowedDiscoveryPaths.get(normalizeFsPathKey(sourcePath));
    if (!scope) {
      throw new McpBridgeError("来源路径未经过本地扫描授权，已拒绝读取");
    }
    return buildDiscoveredEntryJson(sourcePath, id, {
      masked: options.masked,
      selfPort: this.selfPort,
      defaultCwd: scope.kind === "project" ? scope.root : undefined,
    });
  }

  buildServerConfigJson(id: string, options: { masked: boolean }): string {
    const config = this.requireServer(id);
    return formatStandardMcpServersJson(config, options);
  }

  /**
   * Read-only scan of well-known local Agent MCP configuration files across global
   * and optional project root scopes. Never writes to or mutates any discovered source file.
   */
  discoverLocalAgentMcps(options?: { projectRoot?: string }): McpBridgeDiscoveryResult {
    const targets = this.getImportDiscoveryTargets(options?.projectRoot);
    return this.discoverTargets(targets);
  }

  getImportDiscoveryTargets(projectRoot?: string): Array<{ source: string; filePath: string; format: "json" | "toml"; scope: McpBridgeScope }> {
    const home = this.discoveryHomeDir;
    const appData = this.discoveryAppDataDir;
    const globalScope: McpBridgeScope = { kind: "global" };
    const targets: Array<{ source: string; filePath: string; format: "json" | "toml"; scope: McpBridgeScope }> = [
      { source: "Gemini", filePath: path.join(home, ".gemini", "config", "mcp_config.json"), format: "json", scope: globalScope },
      { source: "Antigravity", filePath: path.join(home, ".gemini", "antigravity", "mcp_config.json"), format: "json", scope: globalScope },
      { source: "Claude", filePath: path.join(home, ".claude.json"), format: "json", scope: globalScope },
      { source: "Claude Desktop", filePath: path.join(appData, "Claude", "claude_desktop_config.json"), format: "json", scope: globalScope },
      { source: "Codex", filePath: path.join(home, ".codex", "config.toml"), format: "toml", scope: globalScope },
      { source: "ZCode", filePath: path.join(home, ".zcode", "cli", "config.json"), format: "json", scope: globalScope },
      { source: "Cursor", filePath: path.join(home, ".cursor", "mcp.json"), format: "json", scope: globalScope },
      { source: "OpenCode", filePath: path.join(home, ".config", "opencode", "opencode.json"), format: "json", scope: globalScope },
    ];

    if (projectRoot && projectRoot.trim()) {
      const root = normalizeScopeRoot(projectRoot);
      const projectScope: McpBridgeScope = { kind: "project", root };
      targets.push(
        { source: "Gemini Web MCP", filePath: path.join(root, ".gemini-web-mcp", "mcp.json"), format: "json", scope: projectScope },
        { source: "Claude", filePath: path.join(root, ".mcp.json"), format: "json", scope: projectScope },
        { source: "Codex", filePath: path.join(root, ".codex", "config.toml"), format: "toml", scope: projectScope },
        { source: "ZCode", filePath: path.join(root, ".zcode", "config.json"), format: "json", scope: projectScope },
        { source: "Cursor", filePath: path.join(root, ".cursor", "mcp.json"), format: "json", scope: projectScope },
        { source: "Gemini", filePath: path.join(root, ".gemini", "settings.json"), format: "json", scope: projectScope },
        { source: "VS Code", filePath: path.join(root, ".vscode", "mcp.json"), format: "json", scope: projectScope },
        { source: "OpenCode", filePath: path.join(root, "opencode.json"), format: "json", scope: projectScope },
      );
    }
    return targets;
  }

  isImportSelf(config: McpBridgeServerConfig): boolean {
    return isSelfLoopbackBridgeConfig(config, this.selfPort);
  }

  private discoverTargets(targets: ReturnType<McpBridgeManager["getImportDiscoveryTargets"]>): McpBridgeDiscoveryResult {
    this.allowedDiscoveryPaths.clear();
    const warnings: McpBridgeDiscoveryWarning[] = [];
    const discovered: DiscoveredMcpBridgeServer[] = [];
    const existingServers = [...this.servers.values()];
    const existingSignatures = new Set(existingServers.map((item) => connectionSignature(item)));
    const seenSignatures = new Map<string, number>();
    let filteredSelfCount = 0;

    for (const target of targets) {
      if (!fs.existsSync(target.filePath)) continue;
      this.allowedDiscoveryPaths.set(normalizeFsPathKey(target.filePath), target.scope);
      let rawText: string;
      try {
        rawText = fs.readFileSync(target.filePath, "utf8");
      } catch (err) {
        warnings.push({ source: target.source, filePath: target.filePath, reason: (err as Error).message });
        continue;
      }
      try {
        const parsed =
          target.format === "toml"
            ? parseCodexTomlMcpServers(rawText, {
                existingServers,
                source: target.source,
                selfPort: this.selfPort,
              })
            : parseMcpServersJson(rawText, {
                existingServers,
                source: target.source,
                selfPort: this.selfPort,
                allowFlatRoot: false,
              });
        filteredSelfCount += parsed.filteredSelfCount;
        for (const warning of parsed.warnings) {
          warnings.push({ source: target.source, filePath: target.filePath, reason: warning });
        }
        for (const entry of parsed.servers) {
          let config = entry.config;
          if (target.scope.kind === "project" && config.transport === "stdio" && !config.cwd) {
            config = { ...config, cwd: target.scope.root };
          }
          if (target.scope.kind === "project") {
            config = { ...config, scope: target.scope };
          } else if (config.scope) {
            config = { ...config, scope: undefined };
          }
          const signature = connectionSignature(config);
          const alreadyImported = existingSignatures.has(signature);
          const scopeKey = getScopeGroupKey(target.scope);
          const dedupeKey = `${scopeKey}::${signature}`;
          const priorIndex = seenSignatures.get(dedupeKey);
          if (priorIndex !== undefined) {
            const prior = discovered[priorIndex];
            if (!prior.config.source?.includes(target.source)) {
              prior.config.source = prior.config.source
                ? `${prior.config.source}, ${target.source}`
                : target.source;
            }
            continue;
          }
          seenSignatures.set(dedupeKey, discovered.length);
          // Mask secrets before crossing IPC to the renderer; importDiscovered re-reads
          // the source file read-only so plaintext credentials never enter the UI process.
          const envView = maskSecretRecord(config.env);
          const headerView = maskSecretRecord(config.headers);
          discovered.push({
            config: {
              ...config,
              enabled: false,
              env: envView.masked,
              headers: headerView.masked,
            },
            alreadyImported,
            source: target.source,
            sourcePath: target.filePath,
            scope: target.scope,
          });
        }
      } catch (err) {
        warnings.push({ source: target.source, filePath: target.filePath, reason: (err as Error).message });
      }
    }

    return { servers: discovered, warnings, filteredSelfCount };
  }

  importDiscovered(entries: readonly DiscoveredMcpBridgeServer[]): McpBridgeImportResult {
    const imported: McpBridgeServerConfig[] = [];
    const skipped: Array<{ name: string; reason: string }> = [];
    const existing = [...this.servers.values()];
    const existingSignatures = new Set(existing.map((item) => connectionSignature(item)));
    const taken = new Set(existing.map((item) => item.id));
    const diskCache = new Map<string, Map<string, McpBridgeServerConfig>>();
    const readDiskEntry = (
      sourcePath: string,
      id: string
    ): McpBridgeServerConfig | undefined => {
      if (!diskCache.has(sourcePath)) {
        const byId = new Map<string, McpBridgeServerConfig>();
        try {
          if (fs.existsSync(sourcePath)) {
            const rawText = fs.readFileSync(sourcePath, "utf8");
            const parsed = sourcePath.toLowerCase().endsWith(".toml")
              ? parseCodexTomlMcpServers(rawText, { selfPort: this.selfPort })
              : parseMcpServersJson(rawText, { selfPort: this.selfPort, allowFlatRoot: false });
            for (const item of parsed.servers) byId.set(item.config.id, item.config);
          }
        } catch {
          // An unreadable source cannot provide the original connection configuration.
        }
        diskCache.set(sourcePath, byId);
      }
      return diskCache.get(sourcePath)?.get(id);
    };

    for (const entry of entries) {
      const resolvedScope = this.allowedDiscoveryPaths.get(normalizeFsPathKey(entry.sourcePath));
      if (!resolvedScope) {
        skipped.push({ name: entry.config.name, reason: "来源路径未经过本地扫描授权" });
        continue;
      }
      const diskEntry = readDiskEntry(entry.sourcePath, entry.config.id);
      if (!diskEntry) {
        skipped.push({ name: entry.config.name, reason: "来源配置已不存在、无法读取或不受支持，请重新扫描" });
        continue;
      }
      const mergedEntry: Record<string, unknown> = { ...diskEntry };
      if (resolvedScope?.kind === "project") {
        mergedEntry.scope = resolvedScope;
        if (mergedEntry.transport === "stdio" && !mergedEntry.cwd) {
          mergedEntry.cwd = resolvedScope.root;
        }
      } else {
        delete mergedEntry.scope;
      }
      const normalized = normalizeMcpBridgeServerConfig(
        { ...mergedEntry, enabled: false },
        { id: entry.config.id, forceDisabled: true }
      );
      if (isSelfLoopbackBridgeConfig(normalized, this.selfPort)) {
        skipped.push({ name: normalized.name, reason: "指向本机自身回环地址，已拦截" });
        continue;
      }
      const signature = connectionSignature(normalized);
      if (existingSignatures.has(signature)) {
        skipped.push({ name: normalized.name, reason: "相同连接已存在，跳过重复导入" });
        continue;
      }
      const config: McpBridgeServerConfig = {
        ...normalized,
        id: allocateServerId(normalized.id, taken),
        enabled: false,
        source: normalized.source ?? entry.source,
      };
      taken.add(config.id);
      existingSignatures.add(signature);
      this.servers.set(config.id, config);
      this.runtimes.set(config.id, createRuntime());
      imported.push({ ...config });
    }

    if (imported.length > 0) {
      this.save();
      this.log?.("mcp_bridge.imported_discovered", { count: imported.length });
      this.emit("state-changed");
    }
    return { imported, skipped };
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    this.stopDesktopControl();
    const ids = [...this.servers.keys()];
    await Promise.all(
      ids.map((id) => this.disconnectRuntime(id, { clearTools: false, clearGrants: true }))
    );
    this.sessionGrants.clear();
    this.emit("state-changed");
  }
}

function allocateFlatToolName(serverId: string, toolName: string, used: ReadonlySet<string>): string {
  const prefix = `mcp__${normalizeMcpBridgeId(serverId)}__`;
  const safeTool = toolName.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "tool";
  let candidate = `${prefix}${safeTool}`;
  if (candidate.length > FLAT_TOOL_NAME_MAX_CHARS) {
    const hash = createHash("sha256").update(`${serverId}\0${toolName}`).digest("hex").slice(0, 6);
    const toolBudget = Math.max(1, FLAT_TOOL_NAME_MAX_CHARS - prefix.length - hash.length - 1);
    candidate = `${prefix}${safeTool.slice(0, toolBudget)}_${hash}`;
  }
  if (used.has(candidate)) {
    const hash = createHash("sha256").update(`${serverId}\0${toolName}\0collision`).digest("hex").slice(0, 6);
    candidate = `${candidate.slice(0, FLAT_TOOL_NAME_MAX_CHARS - hash.length - 1)}_${hash}`;
  }
  return candidate;
}

function formatBridgeError(err: unknown, config: McpBridgeServerConfig): string {
  const raw = (err as Error)?.message ?? String(err);
  if (/timed out|timeout|RequestTimeout/i.test(raw)) {
    return `连接或初始化桥接服务「${config.name}」超时（${config.timeoutMs}ms）`;
  }
  return `桥接服务「${config.name}」连接失败：${raw}`;
}
