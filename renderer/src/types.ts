import type { DesktopControlConfig } from "../../src/core/desktop-control-preset.js";

export type ProjectReadMode = "auto" | "ask" | "deny";
export type ProjectWriteMode = "ask" | "auto" | "deny";
export type ProjectCommandMode = "ask" | "deny";
export type DirectoryGrantScope = "forever" | "session";

import type {
  PromptModule,
  PromptModuleInput,
  PromptModulePatch,
  PromptModuleScope,
  PromptModuleSectionSelection,
  PromptModuleSourceBinding,
  PromptModuleSourceKind,
} from "../../src/core/prompt-modules";
export type { PromptModuleSectionSelection };

import type {
  MarkdownSectionInfo,
  SectionSelectionIssue,
  SectionSelector,
  SectionSelectorItem,
} from "../../src/core/markdown-sections";
export type { MarkdownSectionInfo, SectionSelectionIssue, SectionSelector, SectionSelectorItem };
import type { PromptModuleSourceHealth } from "../../src/core/prompt-source-files";
import type {
  ApplySectionSelectionInput,
  ExternalSourcePreview,
  ImportPromptModuleSourceInput,
  ModuleSourceInspection,
  SectionChangePreview,
} from "../../src/core/prompt-source-files";
export type {
  ApplySectionSelectionInput,
  SectionChangePreview,
};
export type {
  PromptModule,
  PromptModuleInput,
  PromptModulePatch,
  PromptModuleScope,
  PromptModuleSourceBinding,
  PromptModuleSourceKind,
  PromptModuleSourceHealth,
  ExternalSourcePreview,
  ImportPromptModuleSourceInput,
  ModuleSourceInspection,
};

import type { DiffLine, TextDiffResult, TextDiffSummary } from "../../src/core/text-diff";
export type { DiffLine, TextDiffResult, TextDiffSummary };

import type {
  ManagementCapability,
  ManagementTokenSummary,
  CreateManagementTokenInput,
} from "../../src/core/local-management-auth";
import type { ManagementStatusSnapshot } from "../../src/core/hub-service";
export type {
  ManagementCapability,
  ManagementTokenSummary,
  CreateManagementTokenInput,
  ManagementStatusSnapshot,
};

import type {
  PromptDraftChanges,
  PromptDraftFieldChange,
  PromptDraftFieldsSnapshot,
  PromptDraftFreshness,
  PromptDraftRebasePreview,
  PromptDraftRecord,
  PromptDraftStatus,
  PromptDraftTarget,
  PromptDraftView,
} from "../../src/core/prompt-drafts";
export type {
  PromptDraftChanges,
  PromptDraftFieldChange,
  PromptDraftFieldsSnapshot,
  PromptDraftFreshness,
  PromptDraftRebasePreview,
  PromptDraftRecord,
  PromptDraftStatus,
  PromptDraftTarget,
  PromptDraftView,
};

import type {
  PromptVersionRecord,
  PromptVersionSummary,
} from "../../src/core/prompt-versions";
export type { PromptVersionRecord, PromptVersionSummary };

import type {
  PromptVersionDetailResult,
  PublishPromptDraftResult,
  RollbackPromptVersionResult,
} from "../../src/core/hub-service";
export type {
  PromptVersionDetailResult,
  PublishPromptDraftResult,
  RollbackPromptVersionResult,
};

import type { ContextSectionNature } from "../../src/core/context-assembly";
import type { ContextConflictItem, ContextConflictLocation } from "../../src/core/context-conflicts";
export type { ContextSectionNature, ContextConflictItem, ContextConflictLocation };

import type { LocalePreference, ResolvedLocale } from "../../src/core/i18n";
export type { LocalePreference, ResolvedLocale };

export type RepoGuideName = "AGENTS.md" | "CLAUDE.md" | "GEMINI.md" | "README.md";

export interface RepoGuideStatus {
  name: RepoGuideName;
  exists: boolean;
  sizeBytes: number | null;
  enabled: boolean;
}

export interface ProjectUpdatePatch {
  name?: string;
  projectPrompt?: string;
  readMode?: ProjectReadMode;
  writeMode?: ProjectWriteMode;
  commandMode?: ProjectCommandMode;
  enabledRepoGuides?: string[];
}

export type RuntimeEnvironmentFieldId =
  | "system"
  | "architecture"
  | "interpreter"
  | "encoding"
  | "limits";

export interface RuntimeEnvironmentSnapshot {
  observedAt: number;
  system: string;
  architecture: string;
  interpreter: {
    program: string;
    version: string | null;
    flavor: string | null;
    status: "ok" | "unknown";
  };
  encoding: string;
  limits: string;
  facts?: {
    platform: string;
    commandTimeoutMinSeconds: number;
    commandTimeoutMaxSeconds: number;
    commandTimeoutDefaultSeconds: number;
    outputPreviewKiB: number;
    logMaxMiB: number;
  };
}

export type ToolchainToolId = "git" | "python" | "node" | "pnpm" | "uv";

export type ToolProbeStatus = "ok" | "missing" | "timeout" | "error" | "unknown";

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

export type ContextPreviewTarget =
  | { kind: "global" }
  | { kind: "project"; projectId: string }
  | { kind: "directory"; rootPath: string };

export type ContextSectionKind =
  | "global_prompt"
  | "project_identity"
  | "directory_identity"
  | "project_prompt"
  | "prompt_module"
  | "file_copy"
  | "file_reference"
  | "repo_guide"
  | "skill_index"
  | "bridge_summary"
  | "runtime_environment"
  | "toolchain";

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
  line: number;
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
  recorded: boolean;
  returnedBody: boolean;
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
    kind: "global" | "project" | "directory";
    requestedKind: ContextPreviewTarget["kind"];
    label: string;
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

export interface UserConfig {
  version: 2;
  host: string;
  port: number;
  domainMode: "tailscale-auto" | "custom";
  customPublicUrl: string;
  approvalTimeoutSeconds: number;
  writeGrantMinutes: number;
  pairingTtlMinutes: number;
  launchAtLogin: boolean;
  debugMode: boolean;
  recordPayloadPreview: boolean;
  runtimeEnvironmentFields: RuntimeEnvironmentFieldId[];
  toolchainTools: ToolchainToolId[];
  toolchainSuggestions: ToolchainSuggestionMap;
  managementEnabled: boolean;
  managementPort: number;
  locale: LocalePreference;
}

export type TailscaleIssueCode =
  | "cli_missing"
  | "offline"
  | "no_dns"
  | "no_https"
  | "no_funnel_acl"
  | "status_error";

export interface TailscaleDiagnostics {
  cliInstalled: boolean;
  cliPath: string | null;
  backendState: string | null;
  online: boolean;
  machineName: string | null;
  tailscaleIp: string | null;
  dnsName: string | null;
  detectedPublicUrl: string | null;
  hasHttpsCap: boolean;
  hasFunnelCap: boolean;
  funnelOn443: boolean;
  issues: string[];
  issueCodes: TailscaleIssueCode[];
  statusErrorDetail?: string | null;
}

export interface PublicProbeResult {
  ok: boolean;
  url: string;
  status?: number;
  latencyMs: number;
  error?: string;
  errorCode?: string;
  errorDetail?: string;
}

export interface ProjectRecord {
  id: string;
  name: string;
  rootPath: string;
  remembered: boolean;
  readMode: ProjectReadMode;
  writeMode: ProjectWriteMode;
  commandMode: ProjectCommandMode;
  projectPrompt: string;
  enabledRepoGuides: RepoGuideName[];
  repoGuides: RepoGuideStatus[];
  createdAt: number;
  lastAccessedAt?: number;
  writeRemainingMs: number;
}

/** 授权目录（普通目录读取放行许可）：不进入项目列表与项目级作用域。 */
export interface DirectoryGrantRecord {
  id: string;
  rootPath: string;
  scope: DirectoryGrantScope;
  pairingId: string | null;
  createdAt: number;
  lastAccessedAt?: number;
}

export interface DirectoryGrantStatus extends DirectoryGrantRecord {
  exists: boolean;
  writeRemainingMs: number;
}

export interface ProjectSessionReadGrantStatus {
  projectId: string;
  projectName: string;
  rootPath: string;
  pairingId: string;
}

export interface TimedWriteGrantStatus {
  rootPath: string;
  minutes: number;
  expiresAt: number;
  pairingId: string;
  remainingMs: number;
  anchorKind: "project" | "directory" | "path";
  anchorId?: string;
  anchorName?: string;
  blocked: boolean;
}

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
  key: string;
  name: string;
  dirName: string;
  description: string;
  scope: SkillScope;
  rootDir: string;
  path: string;
  realPath: string;
  isSymlinkOrJunction: boolean;
  linkTarget?: string;
  skillFileName: string;
  attachments: string[];
  enabled: boolean;
  disableModelInvocation: boolean;
  metadataModelInvocable: boolean;
  modelInvocable: boolean;
  modelInvocableOverridden: boolean;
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

export interface SkillFullTextResult {
  skill: SkillItem;
  filePath: string;
  relativePath: string;
  sizeBytes: number;
  totalLines: number;
  content: string;
}

/**
 * 一项授权覆盖到哪里、何时失效，按请求裁决当时的状况记录（与 src/core/projects.ts 保持一致）。
 * `subject` 是目录路径，桥接工具则为「服务 id > 工具名」。
 */
export type ActivityEffect =
  | { kind: "single" }
  | { kind: "session"; subject: string; anchor?: "project" | "directory" }
  | { kind: "standing"; subject?: string; anchor?: "project" | "directory" }
  | { kind: "timed"; subject: string; minutes: number; expiresAt: number }
  | { kind: "exempt" };

/**
 * 一次请求的权限判定及其依据。旧版本写入的记录没有这组字段。
 * `effect` 是本次调用凭哪份授权放行，`issued` 是这次放行额外签发的授权。
 */
export interface ActivityDecision {
  verdict: "allowed" | "denied";
  effect?: ActivityEffect;
  prompt?: import("../../src/core/approval-explanation").ActivityPromptSnapshot;
  issued?: ActivityEffect;
  desktopBlock?: import("../../src/core/desktop-control").DesktopControlBlockReason;
  desktopGuardStage?: import("../../src/core/desktop-control").DesktopGuardStage;
}

/** 判定之后工具是否真的执行。 */
export type ActivityExecution = "succeeded" | "failed" | "not_run" | "unknown";

export interface ActivityEntry {
  id: string;
  timestamp: number;
  tool: string;
  operationType: "read" | "write" | "command" | "context" | "skill" | "mcp_bridge" | "unknown";
  target: string;
  projectName?: string;
  status: "allowed" | "denied" | "blocked" | "error";
  approvalSource: string;
  waitMs: number;
  summary: string;
  decision?: ActivityDecision;
  execution?: ActivityExecution;
  argsPreview?: string;
  responsePreview?: string;
  responseChars?: number;
  responseTruncated?: boolean;
  durationMs?: number;
  metrics?: Record<string, string | number>;
}

export type McpBridgeTransport = "stdio" | "streamable-http" | "sse";
export type McpBridgeApprovalPolicy = "auto" | "read_auto_write_ask" | "ask";
export type McpBridgeConcurrencyMode = "serialized" | "parallel";
export type McpBridgeServerStatus = "stopped" | "connecting" | "connected" | "error";
export type McpBridgeScope = { kind: "global" } | { kind: "project"; root: string };

export type BridgePlanRequest = {
  source: "scan" | "paste";
  text?: string;
  scanRoot?: string;
  scope: McpBridgeScope;
  edits?: Record<string, { name?: string; secrets?: Record<string, string>; json?: string }>;
  commit?: string[];
};

export type BridgePlanRow = {
  key: string;
  name: string;
  source: string;
  status: "ready" | "duplicate" | "conflict" | "missing" | "invalid" | "imported" | "failed";
  detail: string;
  connection: string;
  existing?: string;
  fields?: string[];
  preview?: string;
};

export type BridgePlanResponse = { ok: boolean; error?: string; rows?: BridgePlanRow[] };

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
  | "createdAt"
  | "updatedAt"
  | "enabled"
  | "exposeFlat"
  | "approvalPolicy"
  | "readOnlyTools"
  | "disabledTools"
  | "concurrencyMode"
  | "timeoutMs"
> & {
  enabled?: boolean;
  exposeFlat?: boolean;
  approvalPolicy?: McpBridgeApprovalPolicy;
  readOnlyTools?: string[];
  disabledTools?: string[];
  concurrencyMode?: McpBridgeConcurrencyMode;
  timeoutMs?: number;
};

export type McpBridgeServerPatch = Partial<
  Omit<McpBridgeServerConfig, "id" | "createdAt" | "updatedAt">
>;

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

export interface McpBridgeSessionGrantDetail {
  serverId: string;
  serverName: string;
  toolName: string;
  ownerKey: string;
  pairingId: string;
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

export interface McpBridgeMutationResponse {
  ok: boolean;
  error?: string;
  server?: McpBridgeServerConfig;
  snapshot?: HubSnapshot;
}

export interface McpBridgeImportResponse extends McpBridgeMutationResponse, Partial<McpBridgeImportResult> {}

export type GeminiQuotaWindowKind = "five_hour" | "weekly";

export interface GeminiQuotaWindow {
  kind: GeminiQuotaWindowKind;
  remainingPercent: number;
  resetsAt: number | null;
}

export type GeminiQuotaStatus = "logged_out" | "loading" | "ready" | "stale" | "error";

export interface GeminiQuotaSnapshot {
  status: GeminiQuotaStatus;
  windows: GeminiQuotaWindow[];
  updatedAt: number | null;
  errorMessage: string | null;
  errorCode?: string | null;
  errorDetail?: string | null;
  errorAttempts?: number | null;
}

export type AuthTokenKind = "access" | "refresh";

export interface AuthTokenSummary {
  id: string;
  createdAt: number;
  expiresAt: number;
  scopes: string[];
}

export interface AuthConnectionSummary {
  id: string;
  clientId: string;
  clientName?: string;
  scopes: string[];
  createdAt: number;
  lastIssuedAt: number;
  accessTokens: AuthTokenSummary[];
  refreshTokens: AuthTokenSummary[];
}

export interface UnattributedAuthTokenSummary extends AuthTokenSummary {
  kind: AuthTokenKind;
  clientId: string;
  clientName?: string;
  reason: "missing_pairing_id";
}

export interface AuthConnectionsSnapshot {
  observedAt: number;
  connections: AuthConnectionSummary[];
  unattributedTokens: UnattributedAuthTokenSummary[];
  tokenCount: number;
  refreshTokenCount: number;
  clientCount: number;
}

export interface AuthRevokeTokenResponse {
  ok: boolean;
  error?: string;
  tokenType?: AuthTokenKind;
  snapshot?: HubSnapshot;
}

export interface AuthRevokeConnectionResponse {
  ok: boolean;
  error?: string;
  clientId?: string | null;
  accessTokens?: number;
  refreshTokens?: number;
  snapshot?: HubSnapshot;
}

export interface HubSnapshot {
  /** 本次快照生成时刻（毫秒时间戳），作为说明图等只读视图的统一观测基准。 */
  generatedAt?: number;
  /** 最近一次在本进程内发起的公网 /health 探测结果（仅存内存、不落盘；重启后为 null）。 */
  lastPublicProbe?: (PublicProbeResult & { observedAt: number }) | null;
  device: string;
  host: string;
  port: number;
  stateDir: string;
  configPath: string;
  config: UserConfig;
  /** 当前生效的界面语言（已按语言偏好与系统语言解析）。 */
  resolvedLocale: ResolvedLocale;
  publicBaseUrl: string | null;
  mcpUrl: string;
  paused: boolean;
  pairingActive: boolean;
  activePairing: { code: string; expiresAt: number } | null;
  tokenCount: number;
  refreshTokenCount: number;
  clientCount: number;
  authConnections: AuthConnectionsSnapshot;
  funnel: { available: boolean; funnelOn443: boolean; publicUrl: string | null };
  tailscale: TailscaleDiagnostics | null;
  globalPrompt: { prompt: string; enabled: boolean };
  promptModules: PromptModule[];
  promptModuleSourceHealth?: Record<string, PromptModuleSourceHealth>;
  customRedlines: string[];
  projects: ProjectRecord[];
  directoryGrants: DirectoryGrantStatus[];
  projectSessionReadGrants?: ProjectSessionReadGrantStatus[];
  sessionProjectReadGrantCount?: number;
  timedWriteGrants?: TimedWriteGrantStatus[];
  skills: SkillSnapshot;
  mcpBridges: McpBridgeSnapshot;
  desktopPermissions?: import("../../src/core/desktop-control").DesktopPermissionsView;
  activities: ActivityEntry[];
  quota: GeminiQuotaSnapshot | null;
  runtimeEnvironment: RuntimeEnvironmentSnapshot | null;
  toolchain: ToolchainSnapshot | null;
  management?: ManagementStatusSnapshot;
  promptDrafts?: PromptDraftView[];
  promptVersionSummaries?: PromptVersionSummary[];
}

import type { ApprovalUiPayload } from "../../src/approval/popup";
export type { ApprovalUiPayload };

export interface GeminiHubBridge {
  getSnapshot(): Promise<HubSnapshot>;
  setPaused(paused: boolean): Promise<HubSnapshot>;
  createPairingCode(): Promise<{ pairing: { code: string; expiresAt: number }; snapshot: HubSnapshot }>;
  setFunnel(enabled: boolean): Promise<{
    result: { ok: boolean; message: string; code?: string; detail?: string };
    snapshot: HubSnapshot;
  }>;
  detectTailscale(): Promise<{ diagnostics: TailscaleDiagnostics; snapshot: HubSnapshot }>;
  probePublicHealth(): Promise<PublicProbeResult>;
  probeRuntimeEnvironment(refresh?: boolean): Promise<HubSnapshot | null>;
  probeToolchain(refresh?: boolean): Promise<HubSnapshot | null>;
  getContextPreview(target: ContextPreviewTarget): Promise<ContextPreviewResult | null>;
  updateConfig(
    patch: Partial<Omit<UserConfig, "version">>
  ): Promise<{ ok: boolean; error?: string; config?: UserConfig; snapshot?: HubSnapshot }>;
  pickDirectory(title?: string): Promise<string | null>;
  addProject(dirPath: string): Promise<{ ok: boolean; error?: string; project?: ProjectRecord; snapshot?: HubSnapshot }>;
  addDirectoryGrant(
    dirPath: string
  ): Promise<{ ok: boolean; error?: string; grant?: DirectoryGrantRecord; snapshot?: HubSnapshot }>;
  revokeDirectoryGrant(id: string): Promise<{ ok: boolean; snapshot?: HubSnapshot }>;
  promoteDirectoryGrant(
    id: string
  ): Promise<{ ok: boolean; error?: string; project?: ProjectRecord; snapshot?: HubSnapshot }>;
  clearSessionDirectoryGrants(): Promise<{ ok: boolean; removed?: number; snapshot?: HubSnapshot }>;
  pruneMissingDirectoryGrants(): Promise<{ ok: boolean; removed?: number; snapshot?: HubSnapshot }>;
  revokeDirectoryGrantWrite(id: string): Promise<{ ok: boolean; snapshot?: HubSnapshot }>;
  revokeTimedWriteGrant(
    rootPath: string,
    pairingId: string
  ): Promise<{ ok: boolean; error?: string; snapshot?: HubSnapshot }>;
  revokeProjectSessionReadGrant(
    projectId: string,
    pairingId: string
  ): Promise<{ ok: boolean; error?: string; snapshot?: HubSnapshot }>;
  updateProject(
    id: string,
    patch: ProjectUpdatePatch
  ): Promise<{ updated?: ProjectRecord; snapshot: HubSnapshot }>;
  removeProject(id: string, options?: { keepReadGrant?: boolean }): Promise<HubSnapshot>;
  revokeWrite(id: string): Promise<HubSnapshot>;
  refreshSkills(): Promise<HubSnapshot>;
  toggleSkill(
    key: string,
    enabled: boolean
  ): Promise<{ ok: boolean; error?: string; snapshot?: HubSnapshot }>;
  setAllSkills(
    enabled: boolean,
    scope?: SkillScope,
    keys?: string[]
  ): Promise<{ ok: boolean; error?: string; snapshot?: HubSnapshot }>;
  addSkillRoot(dirPath: string): Promise<{ ok: boolean; error?: string; snapshot?: HubSnapshot }>;
  removeSkillRoot(dirPath: string): Promise<{ ok: boolean; error?: string; snapshot?: HubSnapshot }>;
  readSkillPreview(
    key: string
  ): Promise<{ ok: boolean; error?: string; preview?: SkillPreviewResult }>;
  setSkillModelInvocable(
    key: string,
    value: boolean | null
  ): Promise<{ ok: boolean; error?: string; snapshot?: HubSnapshot }>;
  readSkillFullText(
    key: string
  ): Promise<{ ok: boolean; error?: string; fullText?: SkillFullTextResult }>;
  updateGlobalPrompt(prompt: string, enabled: boolean): Promise<HubSnapshot>;
  addPromptModule(
    input: PromptModuleInput
  ): Promise<{ ok: boolean; error?: string; module?: PromptModule; snapshot?: HubSnapshot }>;
  updatePromptModule(
    id: string,
    patch: PromptModulePatch
  ): Promise<{ ok: boolean; error?: string; module?: PromptModule; snapshot?: HubSnapshot }>;
  deletePromptModule(
    id: string
  ): Promise<{ ok: boolean; error?: string; snapshot?: HubSnapshot }>;
  movePromptModule(
    id: string,
    direction: "up" | "down"
  ): Promise<{ ok: boolean; error?: string; snapshot?: HubSnapshot }>;
  pickMarkdownFile(): Promise<string | null>;
  previewPromptSourceFile(
    filePath: string
  ): Promise<{ ok: boolean; error?: string; preview?: ExternalSourcePreview }>;
  importPromptSource(
    input: ImportPromptModuleSourceInput
  ): Promise<{ ok: boolean; error?: string; module?: PromptModule; snapshot?: HubSnapshot }>;
  inspectPromptModuleSource(
    id: string
  ): Promise<{ ok: boolean; error?: string; inspection?: ModuleSourceInspection }>;
  confirmPromptModuleSource(
    id: string,
    input: { expectedCandidateHash: string; expectedCandidateRealPath: string }
  ): Promise<{ ok: boolean; error?: string; module?: PromptModule; snapshot?: HubSnapshot }>;
  rejectPromptModuleSource(
    id: string,
    rejectedHash?: string
  ): Promise<{ ok: boolean; error?: string; module?: PromptModule; snapshot?: HubSnapshot }>;
  previewModuleSectionChange(
    id: string,
    selectors: SectionSelector[] | null
  ): Promise<{ ok: boolean; error?: string; preview?: SectionChangePreview }>;
  applyModuleSectionChange(
    id: string,
    input: ApplySectionSelectionInput
  ): Promise<{ ok: boolean; error?: string; module?: PromptModule; snapshot?: HubSnapshot }>;
  setManagementEnabled(
    enabled: boolean
  ): Promise<{ ok: boolean; error?: string; snapshot?: HubSnapshot }>;
  createManagementToken(input: CreateManagementTokenInput): Promise<{
    ok: boolean;
    error?: string;
    token?: string;
    summary?: ManagementTokenSummary;
    snapshot?: HubSnapshot;
  }>;
  revokeManagementToken(
    tokenId: string
  ): Promise<{ ok: boolean; error?: string; snapshot?: HubSnapshot }>;
  revokeAllManagementTokens(): Promise<{
    ok: boolean;
    error?: string;
    count?: number;
    snapshot?: HubSnapshot;
  }>;
  rejectPromptDraft(
    draftId: string,
    note?: string
  ): Promise<{ ok: boolean; error?: string; draft?: PromptDraftView; snapshot?: HubSnapshot }>;
  deletePromptDraft(
    draftId: string
  ): Promise<{ ok: boolean; error?: string; snapshot?: HubSnapshot }>;
  approvePromptDraft(
    draftId: string,
    options?: { note?: string; expectedCurrentRevision?: number | null }
  ): Promise<{
    ok: boolean;
    code?: string;
    error?: string;
    draft?: PromptDraftView;
    version?: PromptVersionRecord;
    module?: PromptModule;
    snapshot?: HubSnapshot;
  }>;
  rebasePromptDraft(
    draftId: string,
    options?: { expectedCurrentRevision?: number | null }
  ): Promise<{
    ok: boolean;
    code?: string;
    error?: string;
    draft?: PromptDraftView;
    snapshot?: HubSnapshot;
  }>;
  previewPromptDraftRebase(
    draftId: string
  ): Promise<{ ok: boolean; code?: string; error?: string; preview?: PromptDraftRebasePreview }>;
  rollbackPromptVersion(
    versionId: string,
    reason?: string
  ): Promise<{
    ok: boolean;
    code?: string;
    error?: string;
    keptDisabled?: boolean;
    message?: string;
    module?: PromptModule;
    version?: PromptVersionRecord;
    snapshot?: HubSnapshot;
  }>;
  getPromptVersionDetail(versionId: string): Promise<PromptVersionDetailResult>;
  updateCustomRedlines(patterns: string[]): Promise<HubSnapshot>;
  clearApprovals(): Promise<HubSnapshot>;
  mcpBridgeAdd(input: McpBridgeServerInput): Promise<McpBridgeMutationResponse>;
  desktopControlProbe(): Promise<"available" | "unavailable" | "unsupported">;
  setDesktopObservation(serverId: string, pairingId: string, enabled: boolean): Promise<boolean>;
  revokeDesktopGrant(grantId: string): Promise<boolean>;
  mcpBridgeUpdate(id: string, patch: McpBridgeServerPatch): Promise<McpBridgeMutationResponse>;
  mcpBridgeRemove(id: string): Promise<McpBridgeMutationResponse>;
  mcpBridgeToggle(id: string, enabled: boolean): Promise<McpBridgeMutationResponse>;
  mcpBridgeReconnect(id: string): Promise<McpBridgeMutationResponse>;
  mcpBridgeTest(
    id: string
  ): Promise<McpBridgeMutationResponse & { result?: McpBridgeTestResult }>;
  mcpBridgeImportJson(rawText: string, scope?: McpBridgeScope): Promise<McpBridgeImportResponse>;
  mcpBridgePlan(request: BridgePlanRequest): Promise<BridgePlanResponse>;
  copyReviewedScan(request: BridgePlanRequest, key: string): Promise<boolean>;
  mcpBridgeDiscoverLocal(projectRoot?: string): Promise<
    { ok: boolean; error?: string } & Partial<McpBridgeDiscoveryResult>
  >;
  mcpBridgeEntryJson(
    sourcePath: string,
    id: string
  ): Promise<{ ok: boolean; error?: string; json?: string }>;
  mcpBridgeCopyEntry(sourcePath: string, id: string): Promise<{ ok: boolean; error?: string }>;
  mcpBridgeCopyServer(id: string): Promise<{ ok: boolean; error?: string }>;
  mcpBridgeBatchToggle(
    ids: string[],
    enabled: boolean
  ): Promise<{
    ok: boolean;
    error?: string;
    changedIds?: string[];
    failed?: Array<{ id: string; error: string }>;
    snapshot?: HubSnapshot;
  }>;
  mcpBridgeImportDiscovered(
    entries: DiscoveredMcpBridgeServer[]
  ): Promise<McpBridgeImportResponse>;
  mcpBridgeClearSessionGrants(): Promise<McpBridgeMutationResponse>;
  mcpBridgeRevokeSessionGrant(
    serverId: string,
    toolName: string,
    ownerKey: string
  ): Promise<McpBridgeMutationResponse>;
  revokeAuthToken(tokenId: string): Promise<AuthRevokeTokenResponse>;
  revokeAuthConnection(connectionId: string): Promise<AuthRevokeConnectionResponse>;
  revokeAllTokens(): Promise<HubSnapshot>;
  copyText(text: string): Promise<boolean>;
  readClipboard(): Promise<string>;
  openExternal(url: string): Promise<boolean>;
  openStateDir(): Promise<boolean>;
  testApprovalPopup(scenario?: "read" | "write" | "command" | "mcp_bridge"): Promise<{
    decision: string;
    scenario?: "read" | "write" | "command" | "mcp_bridge";
  }>;
  minimizeToTray(): Promise<boolean>;
  saveGeminiQuotaCookie(
    rawInput: string
  ): Promise<{
    ok: boolean;
    error?: string;
    errorCode?: string | null;
    errorDetail?: string | null;
    snapshot?: HubSnapshot;
  }>;
  refreshGeminiQuota(): Promise<HubSnapshot | null>;
  logoutGeminiQuota(): Promise<HubSnapshot | null>;
  getLocale(): Promise<ResolvedLocale>;
  onSnapshot(cb: (snapshot: HubSnapshot) => void): () => void;
  onActivity(cb: (entry: ActivityEntry) => void): () => void;
  onLocale(cb: (locale: ResolvedLocale) => void): () => void;
  onApprovalPrompt(cb: (payload: ApprovalUiPayload) => void): () => void;
  submitApprovalDecision(requestId: string, decision: string): Promise<boolean>;
  resizeApprovalWindow?(requestId: string, height: number): Promise<boolean>;
}

declare global {
  interface Window {
    geminiHub: GeminiHubBridge;
  }
}
