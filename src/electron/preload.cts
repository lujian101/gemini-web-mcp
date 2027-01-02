import { contextBridge, ipcRenderer } from "electron";
import type { BridgePlanRequest } from "../core/bridge-import.js";
import type {
  DiscoveredMcpBridgeServer,
  McpBridgeScope,
  McpBridgeServerInput,
  McpBridgeServerPatch,
} from "../core/mcp-bridge.js";
import type { ProjectUpdatePatch } from "../core/projects.js";
import type { PromptModuleInput, PromptModulePatch } from "../core/prompt-modules.js";
import type {
  ApplySectionSelectionInput,
  ImportPromptModuleSourceInput,
} from "../core/prompt-source-files.js";
import type { SectionSelector } from "../core/markdown-sections.js";
import type { CreateManagementTokenInput } from "../core/local-management-auth.js";
import type {
  ContextPreviewResult,
  ContextPreviewTarget,
} from "../core/context-preview.js";

import type { ApprovalUiPayload } from "../approval/popup.js";
export type { ApprovalUiPayload } from "../approval/popup.js";

contextBridge.exposeInMainWorld("geminiHub", {
  getSnapshot: () => ipcRenderer.invoke("hub:get-snapshot"),
  getLocale: () => ipcRenderer.invoke("hub:get-locale"),
  setPaused: (paused: boolean) => ipcRenderer.invoke("hub:set-paused", paused),
  createPairingCode: () => ipcRenderer.invoke("hub:create-pairing"),
  setFunnel: (enabled: boolean) => ipcRenderer.invoke("hub:set-funnel", enabled),
  detectTailscale: () => ipcRenderer.invoke("hub:detect-tailscale"),
  probePublicHealth: () => ipcRenderer.invoke("hub:probe-public-health"),
  probeRuntimeEnvironment: (refresh?: boolean) =>
    ipcRenderer.invoke("hub:probe-runtime-environment", refresh),
  probeToolchain: (refresh?: boolean) => ipcRenderer.invoke("hub:probe-toolchain", refresh),
  getContextPreview: (target: ContextPreviewTarget): Promise<ContextPreviewResult | null> =>
    ipcRenderer.invoke("hub:get-context-preview", target),
  updateConfig: (patch: Record<string, unknown>) => ipcRenderer.invoke("hub:update-config", patch),
  pickDirectory: (title?: string) => ipcRenderer.invoke("hub:pick-directory", title),
  addProject: (dirPath: string) => ipcRenderer.invoke("hub:add-project", dirPath),
  addDirectoryGrant: (dirPath: string) => ipcRenderer.invoke("hub:add-directory-grant", dirPath),
  revokeDirectoryGrant: (id: string) => ipcRenderer.invoke("hub:revoke-directory-grant", id),
  promoteDirectoryGrant: (id: string) => ipcRenderer.invoke("hub:promote-directory-grant", id),
  clearSessionDirectoryGrants: () => ipcRenderer.invoke("hub:clear-session-directory-grants"),
  pruneMissingDirectoryGrants: () => ipcRenderer.invoke("hub:prune-missing-directory-grants"),
  revokeDirectoryGrantWrite: (id: string) => ipcRenderer.invoke("hub:revoke-directory-grant-write", id),
  revokeTimedWriteGrant: (rootPath: string, pairingId: string) =>
    ipcRenderer.invoke("hub:revoke-timed-write", rootPath, pairingId),
  revokeProjectSessionReadGrant: (projectId: string, pairingId: string) =>
    ipcRenderer.invoke("hub:revoke-project-session-read", projectId, pairingId),
  updateProject: (id: string, patch: ProjectUpdatePatch) =>
    ipcRenderer.invoke("hub:update-project", id, patch),
  removeProject: (id: string, options?: { keepReadGrant?: boolean }) =>
    ipcRenderer.invoke("hub:remove-project", id, options),
  revokeWrite: (id: string) => ipcRenderer.invoke("hub:revoke-write", id),
  refreshSkills: () => ipcRenderer.invoke("hub:refresh-skills"),
  toggleSkill: (key: string, enabled: boolean) =>
    ipcRenderer.invoke("hub:toggle-skill", key, enabled),
  setAllSkills: (enabled: boolean, scope?: "global" | "project", keys?: string[]) =>
    ipcRenderer.invoke("hub:set-all-skills", enabled, scope, keys),
  addSkillRoot: (dirPath: string) => ipcRenderer.invoke("hub:add-skill-root", dirPath),
  removeSkillRoot: (dirPath: string) => ipcRenderer.invoke("hub:remove-skill-root", dirPath),
  readSkillPreview: (key: string) => ipcRenderer.invoke("hub:read-skill-preview", key),
  setSkillModelInvocable: (key: string, value: boolean | null) =>
    ipcRenderer.invoke("hub:set-skill-model-invocable", key, value),
  readSkillFullText: (key: string) => ipcRenderer.invoke("hub:read-skill-full-text", key),
  updateGlobalPrompt: (prompt: string, enabled: boolean) =>
    ipcRenderer.invoke("hub:update-global-prompt", prompt, enabled),
  addPromptModule: (input: PromptModuleInput) =>
    ipcRenderer.invoke("hub:add-prompt-module", input),
  updatePromptModule: (id: string, patch: PromptModulePatch) =>
    ipcRenderer.invoke("hub:update-prompt-module", id, patch),
  deletePromptModule: (id: string) =>
    ipcRenderer.invoke("hub:delete-prompt-module", id),
  movePromptModule: (id: string, direction: "up" | "down") =>
    ipcRenderer.invoke("hub:move-prompt-module", id, direction),
  pickMarkdownFile: () => ipcRenderer.invoke("hub:pick-markdown-file"),
  previewPromptSourceFile: (filePath: string) =>
    ipcRenderer.invoke("hub:preview-prompt-source-file", filePath),
  importPromptSource: (input: ImportPromptModuleSourceInput) =>
    ipcRenderer.invoke("hub:import-prompt-source", input),
  inspectPromptModuleSource: (id: string) =>
    ipcRenderer.invoke("hub:inspect-prompt-module-source", id),
  confirmPromptModuleSource: (
    id: string,
    input: { expectedCandidateHash: string; expectedCandidateRealPath: string }
  ) => ipcRenderer.invoke("hub:confirm-prompt-module-source", id, input),
  rejectPromptModuleSource: (id: string, rejectedHash?: string) =>
    ipcRenderer.invoke("hub:reject-prompt-module-source", id, rejectedHash),
  previewModuleSectionChange: (id: string, selectors: SectionSelector[] | null) =>
    ipcRenderer.invoke("hub:preview-module-section-change", id, selectors),
  applyModuleSectionChange: (id: string, input: ApplySectionSelectionInput) =>
    ipcRenderer.invoke("hub:apply-module-section-change", id, input),
  setManagementEnabled: (enabled: boolean) =>
    ipcRenderer.invoke("hub:set-management-enabled", enabled),
  createManagementToken: (input: CreateManagementTokenInput) =>
    ipcRenderer.invoke("hub:create-management-token", input),
  revokeManagementToken: (tokenId: string) =>
    ipcRenderer.invoke("hub:revoke-management-token", tokenId),
  revokeAllManagementTokens: () =>
    ipcRenderer.invoke("hub:revoke-all-management-tokens"),
  rejectPromptDraft: (draftId: string, note?: string) =>
    ipcRenderer.invoke("hub:reject-prompt-draft", draftId, note),
  deletePromptDraft: (draftId: string) =>
    ipcRenderer.invoke("hub:delete-prompt-draft", draftId),
  approvePromptDraft: (
    draftId: string,
    options?: { note?: string; expectedCurrentRevision?: number | null }
  ) => ipcRenderer.invoke("hub:approve-prompt-draft", draftId, options),
  rebasePromptDraft: (
    draftId: string,
    options?: { expectedCurrentRevision?: number | null }
  ) => ipcRenderer.invoke("hub:rebase-prompt-draft", draftId, options),
  previewPromptDraftRebase: (draftId: string) =>
    ipcRenderer.invoke("hub:preview-prompt-draft-rebase", draftId),
  rollbackPromptVersion: (versionId: string, reason?: string) =>
    ipcRenderer.invoke("hub:rollback-prompt-version", versionId, reason),
  getPromptVersionDetail: (versionId: string) =>
    ipcRenderer.invoke("hub:get-prompt-version-detail", versionId),
  updateCustomRedlines: (patterns: string[]) =>
    ipcRenderer.invoke("hub:update-custom-redlines", patterns),
  clearApprovals: () => ipcRenderer.invoke("hub:clear-approvals"),
  mcpBridgeAdd: (input: McpBridgeServerInput) => ipcRenderer.invoke("hub:mcp-bridge-add", input),
  desktopControlProbe: () => ipcRenderer.invoke("hub:desktop-control-probe"),
  setDesktopObservation: (serverId: string, pairingId: string, enabled: boolean) =>
    ipcRenderer.invoke("hub:desktop-observation-set", serverId, pairingId, enabled),
  revokeDesktopGrant: (grantId: string) => ipcRenderer.invoke("hub:desktop-control-revoke", grantId),
  mcpBridgeUpdate: (id: string, patch: McpBridgeServerPatch) =>
    ipcRenderer.invoke("hub:mcp-bridge-update", id, patch),
  mcpBridgeRemove: (id: string) => ipcRenderer.invoke("hub:mcp-bridge-remove", id),
  mcpBridgeToggle: (id: string, enabled: boolean) =>
    ipcRenderer.invoke("hub:mcp-bridge-toggle", id, enabled),
  mcpBridgeReconnect: (id: string) => ipcRenderer.invoke("hub:mcp-bridge-reconnect", id),
  mcpBridgeTest: (id: string) => ipcRenderer.invoke("hub:mcp-bridge-test", id),
  mcpBridgeImportJson: (rawText: string, scope?: McpBridgeScope) =>
    ipcRenderer.invoke("hub:mcp-bridge-import-json", rawText, scope),
  mcpBridgePlan: (request: BridgePlanRequest) => ipcRenderer.invoke("hub:mcp-bridge-plan", request),
  copyReviewedScan: (request: BridgePlanRequest, key: string) => ipcRenderer.invoke("hub:copy-reviewed-scan", request, key),
  mcpBridgeDiscoverLocal: (projectRoot?: string) =>
    ipcRenderer.invoke("hub:mcp-bridge-discover-local", projectRoot),
  mcpBridgeEntryJson: (sourcePath: string, id: string) =>
    ipcRenderer.invoke("hub:mcp-bridge-entry-json", sourcePath, id),
  mcpBridgeCopyEntry: (sourcePath: string, id: string) =>
    ipcRenderer.invoke("hub:mcp-bridge-copy-entry", sourcePath, id),
  mcpBridgeCopyServer: (id: string) => ipcRenderer.invoke("hub:mcp-bridge-copy-server", id),
  mcpBridgeBatchToggle: (ids: string[], enabled: boolean) =>
    ipcRenderer.invoke("hub:mcp-bridge-batch-toggle", ids, enabled),
  mcpBridgeImportDiscovered: (entries: DiscoveredMcpBridgeServer[]) =>
    ipcRenderer.invoke("hub:mcp-bridge-import-discovered", entries),
  mcpBridgeClearSessionGrants: () => ipcRenderer.invoke("hub:mcp-bridge-clear-session-grants"),
  mcpBridgeRevokeSessionGrant: (serverId: string, toolName: string, ownerKey: string) =>
    ipcRenderer.invoke("hub:mcp-bridge-revoke-session-grant", serverId, toolName, ownerKey),
  revokeAuthToken: (tokenId: string) => ipcRenderer.invoke("hub:revoke-auth-token", tokenId),
  revokeAuthConnection: (connectionId: string) =>
    ipcRenderer.invoke("hub:revoke-auth-connection", connectionId),
  revokeAllTokens: () => ipcRenderer.invoke("hub:revoke-all-tokens"),
  copyText: (text: string) => ipcRenderer.invoke("hub:copy-text", text),
  readClipboard: () => ipcRenderer.invoke("hub:read-clipboard"),
  openExternal: (url: string) => ipcRenderer.invoke("hub:open-external", url),
  openStateDir: () => ipcRenderer.invoke("hub:open-state-dir"),
  testApprovalPopup: (scenario?: string) => ipcRenderer.invoke("hub:test-approval-popup", scenario),
  minimizeToTray: () => ipcRenderer.invoke("hub:hide-main"),
  saveGeminiQuotaCookie: (rawInput: string) => ipcRenderer.invoke("hub:gemini-quota-save-cookie", rawInput),
  refreshGeminiQuota: () => ipcRenderer.invoke("hub:gemini-quota-refresh"),
  logoutGeminiQuota: () => ipcRenderer.invoke("hub:gemini-quota-logout"),

  onSnapshot: (cb: (snapshot: unknown) => void) => {
    const listener = (_evt: unknown, snapshot: unknown) => cb(snapshot);
    ipcRenderer.on("hub:snapshot", listener);
    return () => ipcRenderer.removeListener("hub:snapshot", listener);
  },
  onActivity: (cb: (entry: unknown) => void) => {
    const listener = (_evt: unknown, entry: unknown) => cb(entry);
    ipcRenderer.on("hub:activity", listener);
    return () => ipcRenderer.removeListener("hub:activity", listener);
  },
  onLocale: (cb: (locale: unknown) => void) => {
    const listener = (_evt: unknown, locale: unknown) => cb(locale);
    ipcRenderer.on("hub:locale", listener);
    return () => ipcRenderer.removeListener("hub:locale", listener);
  },

  // Pre-warmed approval popup IPC
  onApprovalPrompt: (cb: (payload: ApprovalUiPayload) => void) => {
    const listener = (_evt: unknown, payload: ApprovalUiPayload) => cb(payload);
    ipcRenderer.on("approval:prompt", listener);
    return () => ipcRenderer.removeListener("approval:prompt", listener);
  },
  submitApprovalDecision: (requestId: string, decision: string) =>
    ipcRenderer.invoke("approval:decision", requestId, decision),
  resizeApprovalWindow: (requestId: string, height: number) =>
    ipcRenderer.invoke("approval:resize", requestId, height),
});
